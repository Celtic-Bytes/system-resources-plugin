import { cpus as osCpus, freemem, totalmem } from "node:os";
import { readFile as fsReadFile } from "node:fs/promises";
import { realpath as fsRealpath, readdir as fsReaddir } from "node:fs/promises";
import { aggregateCpus, CpuDeltaTracker, normalizeCpuModel, type CpuCore } from "./cpu.ts";
import { createAppleSiliconDetector, readRam, readSwap, type MemoryDeps } from "./memory.ts";
import { readGpus, type GpuProbeDeps } from "./gpu.ts";
import { defaultExecFile, type ExecFileImpl } from "./exec.ts";
import type { GpuReading, SwapReading, SystemResourcesSnapshot } from "./metrics.ts";

/** Default CPU/RAM refresh cadence (ms). */
export const DEFAULT_CPU_INTERVAL_MS = 2000;
/** Default GPU discovery cadence (ms): discovery can be slow (CLI probes). */
export const DEFAULT_GPU_INTERVAL_MS = 6000;

/** Everything the sampler touches, injectable for offline tests. */
export interface SamplerDeps {
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly cpus: () => CpuCore[];
  /**
   * Optional CPU brand-name provider (e.g. `node:os` `cpus[].model`). Sampled
   * once per `start()`; when it is absent (or throws, or reports no genuine
   * model) the snapshot simply carries no `cpuName`. Optional so existing
   * fixtures keep working unchanged.
   */
  readonly cpuName?: () => string | undefined;
  readonly totalMemory: () => number;
  readonly freeMemory: () => number;
  readonly readFile: (path: string) => Promise<string>;
  readonly execFile: ExecFileImpl;
  readonly realPath: (path: string) => Promise<string>;
  readonly sysfsReaddir: (dir: string) => Promise<string[]>;
}

/**
 * Production CPU brand name: `node:os` `cpus()` model strings, normalized
 * (a clearly delimited integrated-GPU suffix trimmed) and reported ONLY in
 * the unique non-empty model case — heterogeneous physical models are never
 * arbitrarily selected. No subprocess is spawned (`os.cpus()` is a sync read
 * of the CPU info the OS already exposes). The model reader is injectable
 * for tests; the default is `node:os` `cpus()`.
 */
export function productionCpuName(
  readModels: () => ReadonlyArray<{ readonly model: string }> = osCpus,
): string | undefined {
  const models = new Set<string>();
  for (const core of readModels()) {
    const model = normalizeCpuModel(core.model);
    if (model !== undefined) models.add(model);
  }
  return models.size === 1 ? [...models][0] : undefined;
}

/** Production dependencies: node:os + node:fs + execFile. No polling at import. */
export function defaultSamplerDeps(): SamplerDeps {
  return {
    platform: process.platform,
    arch: process.arch,
    // `os.cpus()` reports the system field as `sys`; normalize to the model.
    cpus: () =>
      osCpus().map((core) => ({
        times: {
          user: core.times.user,
          nice: core.times.nice,
          system: core.times.sys,
          idle: core.times.idle,
          irq: core.times.irq,
        },
      })),
    cpuName: productionCpuName,
    totalMemory: () => totalmem(),
    freeMemory: () => freemem(),
    readFile: (path) => fsReadFile(path, "utf8"),
    execFile: defaultExecFile,
    realPath: (path) => fsRealpath(path),
    sysfsReaddir: (dir) => fsReaddir(dir),
  };
}

export interface SamplerOptions {
  /** CPU/RAM tick interval; default {@link DEFAULT_CPU_INTERVAL_MS}. */
  readonly cpuIntervalMs?: number;
  /** GPU discovery interval; default {@link DEFAULT_GPU_INTERVAL_MS}. */
  readonly gpuIntervalMs?: number;
  /** Injectable host boundary; default {@link defaultSamplerDeps}. */
  readonly deps?: SamplerDeps;
}

/** Receive one immutable snapshot per event. */
export type SnapshotListener = (snapshot: SystemResourcesSnapshot) => void;

/**
 * Orchestrates the CPU/RAM, GPU, and swap probes.
 *
 * Guarantees:
 * - no polling until `start()`; `stop()` clears both timers, aborts the
 *   in-flight GPU and swap probes, and suppresses any late event writes —
 *   including a CPU/RAM tick's pending RAM read, which a stop→restart
 *   discards by run generation instead of writing into the new run;
 * - two cadences: CPU/RAM every `cpuIntervalMs`, GPU discovery and the
 *   independent swap branch every `gpuIntervalMs`; the CPU/RAM path never
 *   awaits the GPU probe or the swap branch, and neither probe path awaits
 *   the other;
 * - GPU and swap probes are single-flight: a tick arriving while a probe is
 *   pending is skipped, and a probe that finishes after `stop()` (or a
 *   restart) is stale and discarded — stale-suppression and in-flight
 *   cleanup compare by controller identity (generation);
 * - the CPU brand name is sampled once per `start()` (safe catch: a failing
 *   provider is absence, never a crash and never a re-probe per tick);
 * - the first CPU delta exists only after the second valid sample; counter
 *   resets and core-count changes re-baseline instead of poisoning ticks;
 * - malformed values never reach the snapshot: a failed or invalid field is
 *   absent, a valid zero is kept.
 */
export class ResourceSampler {
  private readonly cpuIntervalMs: number;
  private readonly gpuIntervalMs: number;
  private readonly deps: SamplerDeps;
  private readonly listener: SnapshotListener;
  private readonly tracker = new CpuDeltaTracker();
  private readonly isAppleSilicon: () => Promise<boolean>;
  private readonly memoryDeps: MemoryDeps;
  private readonly gpuDeps: GpuProbeDeps;

  private running = false;
  /** Run generation: bumped on every start() and stop(). An async read that
   * settles against a different generation (after a stop, or after a
   * stop→restart) is stale and discarded — it must never write into a new
   * run's state. */
  private generation = 0;
  private cpuTimer: ReturnType<typeof setInterval> | null = null;
  private gpuTimer: ReturnType<typeof setInterval> | null = null;
  private gpuProbeActive = false;
  private gpuController: AbortController | null = null;
  private latestGpus: GpuReading[] = [];
  private swapProbeActive = false;
  private swapController: AbortController | null = null;
  private lastCpu: number | undefined;
  private lastRam: SystemResourcesSnapshot["ram"];
  private lastSwap: SwapReading | undefined;
  private cpuNameValue: string | undefined;

  constructor(listener: SnapshotListener, options: SamplerOptions = {}) {
    this.listener = listener;
    this.cpuIntervalMs = options.cpuIntervalMs ?? DEFAULT_CPU_INTERVAL_MS;
    this.gpuIntervalMs = options.gpuIntervalMs ?? DEFAULT_GPU_INTERVAL_MS;
    const deps = options.deps ?? defaultSamplerDeps();
    this.deps = deps;
    this.isAppleSilicon = createAppleSiliconDetector({
      execFile: deps.execFile,
      arch: deps.arch,
    });
    this.memoryDeps = {
      platform: deps.platform,
      totalMemory: deps.totalMemory,
      freeMemory: deps.freeMemory,
      readFile: deps.readFile,
      execFile: deps.execFile,
    };
    this.gpuDeps = {
      platform: deps.platform,
      execFile: deps.execFile,
      sysfs: {
        readdir: deps.sysfsReaddir,
        realPath: deps.realPath,
        readFile: deps.readFile,
      },
    };
  }

  /** Begin sampling (one immediate tick per cadence, then the intervals). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation += 1; // stale reads from a previous run are discarded
    this.tracker.reset();
    this.latestGpus = [];
    this.lastCpu = undefined;
    this.lastRam = undefined;
    this.lastSwap = undefined;
    // Sample the CPU brand name once per start, with a safe catch: a failing
    // provider is absence for this generation, never a crash or a per-tick
    // re-probe.
    try {
      this.cpuNameValue = this.deps.cpuName?.();
    } catch {
      this.cpuNameValue = undefined;
    }
    this.gpuProbeActive = false; // any probe left pending is stale
    this.swapProbeActive = false;
    this.swapController = null;
    this.cpuTimer = setInterval(() => this.tickCpuRam(), this.cpuIntervalMs);
    this.gpuTimer = setInterval(() => this.tickGpu(), this.gpuIntervalMs);
    this.tickCpuRam();
    this.tickGpu();
  }

  /** Stop sampling: clear timers, abort probes, suppress late writes. */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.generation += 1; // any in-flight read is now stale
    if (this.cpuTimer !== null) clearInterval(this.cpuTimer);
    if (this.gpuTimer !== null) clearInterval(this.gpuTimer);
    this.cpuTimer = null;
    this.gpuTimer = null;
    this.gpuController?.abort();
    this.gpuController = null;
    this.swapController?.abort();
    this.swapController = null;
    this.gpuProbeActive = false; // the aborted probes are stale; allow a restart
    this.swapProbeActive = false;
    this.tracker.reset();
    this.latestGpus = [];
    this.lastSwap = undefined;
  }

  /** True while sampling is active. */
  get isRunning(): boolean {
    return this.running;
  }

  /**
   * The ONLY place a snapshot is assembled, so every emitting path (CPU/RAM
   * tick, GPU tick, swap branch) carries the same optional fields from the
   * latest state of every source. Late writes after `stop()` are suppressed.
   */
  private emitSnapshot(): void {
    if (!this.running) return;
    this.listener({
      cpu: this.lastCpu,
      ...(this.cpuNameValue !== undefined ? { cpuName: this.cpuNameValue } : {}),
      ram: this.lastRam ?? undefined,
      ...(this.lastSwap !== undefined ? { swap: this.lastSwap } : {}),
      gpus: [...this.latestGpus],
    });
  }

  /** One CPU/RAM tick. Never awaits the GPU probe or the swap branch. */
  private tickCpuRam(): void {
    if (!this.running) return;
    const generation = this.generation;
    void (async () => {
      try {
        const aggregate = aggregateCpus(this.deps.cpus());
        const usage = this.tracker.update(aggregate);
        this.lastCpu = usage ?? undefined;
        const ram = await readRam(this.memoryDeps, this.isAppleSilicon);
        // Stale-safe across stop→restart by run generation: a plain
        // `running` check would let a read that settles AFTER a restart
        // write the OLD run's RAM into the NEW run's snapshots.
        if (generation !== this.generation) return;
        this.lastRam = ram ?? undefined;
        this.emitSnapshot();
      } catch {
        // A malformed tick must not kill the interval; the next tick retries.
      }
    })();
  }

  /** One GPU discovery tick: single-flight, abortable, stale-safe. Also
   * launches the independent swap branch (never awaited, never blocking). */
  private tickGpu(): void {
    if (!this.running) return;
    this.tickSwap();
    if (this.gpuProbeActive) return;
    this.gpuProbeActive = true;
    const controller = new AbortController();
    this.gpuController = controller;
    void (async () => {
      try {
        const gpus = await readGpus(this.gpuDeps, controller.signal);
        if (!this.running || this.gpuController !== controller) return; // stale
        this.latestGpus = gpus;
        this.emitSnapshot();
      } catch {
        // Discovery failure = absence for this pass; never keep stale data.
        if (this.running && this.gpuController === controller) this.latestGpus = [];
      } finally {
        // Cleanup compares by controller identity: a probe that finishes
        // after a stop/restart must not clear the NEW generation's flag.
        if (this.gpuController === controller) this.gpuProbeActive = false;
      }
    })();
  }

  /**
   * One swap poll: single-flight, abortable, stale-safe (responses after a
   * stop/restart are discarded by controller identity). Launched WITHOUT
   * awaiting from the GPU tick: it never blocks the GPU probe, and the GPU
   * probe never blocks it.
   */
  private tickSwap(): void {
    if (!this.running || this.swapProbeActive) return;
    this.swapProbeActive = true;
    const controller = new AbortController();
    this.swapController = controller;
    void (async () => {
      try {
        const swap = await readSwap(this.memoryDeps, controller.signal);
        if (!this.running || this.swapController !== controller) return; // stale
        this.lastSwap = swap ?? undefined;
        this.emitSnapshot();
      } catch {
        if (this.running && this.swapController === controller) this.lastSwap = undefined;
      } finally {
        if (this.swapController === controller) this.swapProbeActive = false;
      }
    })();
  }
}
