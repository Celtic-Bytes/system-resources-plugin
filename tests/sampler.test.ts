import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  DEFAULT_CPU_INTERVAL_MS,
  DEFAULT_GPU_INTERVAL_MS,
  ResourceSampler,
  productionCpuName,
  type SamplerDeps,
} from "../src/sampler.ts";
import { MEMINFO_PATH } from "../src/memory.ts";
import type { CpuCore } from "../src/cpu.ts";
import type { ExecOutcome } from "../src/exec.ts";
import type { SystemResourcesSnapshot } from "../src/metrics.ts";

const GB = 1024 ** 3;

function coreTimes(user: number, idle: number): CpuCore {
  return { times: { user, nice: 0, system: 0, idle, irq: 0 } };
}

function makeDeps(overrides: Partial<SamplerDeps> = {}): SamplerDeps {
  return {
    platform: "linux",
    arch: "x64",
    cpus: () => [coreTimes(0, 100)],
    totalMemory: () => 16 * GB,
    freeMemory: () => 8 * GB,
    readFile: async () => {
      throw new Error("no file");
    },
    execFile: async (): Promise<ExecOutcome> => ({ ok: false, reason: "spawn-error" }),
    realPath: async () => {
      throw new Error("no path");
    },
    sysfsReaddir: async () => {
      throw new Error("no dir");
    },
    ...overrides,
  };
}

let snapshots: SystemResourcesSnapshot[];
let sampler: ResourceSampler;

function startWith(
  deps: SamplerDeps,
  options: { cpuIntervalMs?: number; gpuIntervalMs?: number } = {},
): void {
  snapshots = [];
  sampler = new ResourceSampler((snapshot) => snapshots.push(snapshot), { deps, ...options });
  sampler.start();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  sampler?.stop();
  vi.useRealTimers();
});

it("defaults: CPU/RAM ~2 s and GPU ~6 s cadences", () => {
  expect(DEFAULT_CPU_INTERVAL_MS).toBe(2000);
  expect(DEFAULT_GPU_INTERVAL_MS).toBe(6000);
});

it("no polling at import or before start; first snapshot has no CPU delta but has RAM", async () => {
  startWith(makeDeps());
  expect(snapshots).toEqual([]);
  await vi.advanceTimersByTimeAsync(0);
  // One CPU/RAM tick + one GPU tick + one swap probe, all immediate: each
  // completing branch emits the latest state of every source.
  expect(snapshots).toHaveLength(3);
  const withRam = snapshots.find((s) => s.ram !== undefined);
  expect(withRam).toBeDefined();
  expect(withRam!.cpu).toBeUndefined(); // first delta only after the second sample
  expect(withRam!.ram).toEqual({ usedBytes: 8 * GB, totalBytes: 16 * GB, kind: "physical" });
  expect(snapshots.every((s) => s.gpus.length === 0)).toBe(true);
});

it("the second CPU sample produces a bounded delta", async () => {
  let user = 0;
  let idle = 100;
  startWith(makeDeps({ cpus: () => [coreTimes(user, idle)] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots[0].cpu).toBeUndefined();

  user = 50;
  idle = 150; // cumulative: dTotal = 100, dIdle = 50 → 50%
  await vi.advanceTimersByTimeAsync(2000);
  const last = snapshots[snapshots.length - 1];
  expect(last.cpu).toBe(50);
  expect(last.ram).toEqual({ usedBytes: 8 * GB, totalBytes: 16 * GB, kind: "physical" });
});

it("stop clears timers and suppresses late event writes", async () => {
  startWith(makeDeps());
  await vi.advanceTimersByTimeAsync(0);
  const countBefore = snapshots.length;
  sampler.stop();
  expect(sampler.isRunning).toBe(false);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(snapshots).toHaveLength(countBefore);
});

it("GPU probes are single-flight; CPU/RAM ticks never wait for a pending GPU probe", async () => {
  const readdirSpy = vi.fn(async () => ["card1"]);
  let samples = 0;
  const deps = makeDeps({
    // Cumulative counters so the CPU delta exists from the second tick on.
    cpus: () => {
      samples += 1;
      return [coreTimes(Math.min(samples, 100), 100 + samples)];
    },
    sysfsReaddir: readdirSpy,
    realPath: async () => "/sys/devices/pci/drm/card1",
    readFile: async (path) =>
      path.endsWith("uevent") ? "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:64:00.0\n" : "42\n",
    execFile: (file: string): Promise<ExecOutcome> => {
      if (file === "nvidia-smi") return new Promise<ExecOutcome>(() => {}); // never settles
      return Promise.resolve({ ok: false, reason: "spawn-error" });
    },
  });
  startWith(deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(readdirSpy).toHaveBeenCalledTimes(1); // immediate GPU tick

  // CPU/RAM ticks keep firing while the GPU probe is pending.
  await vi.advanceTimersByTimeAsync(2000);
  await vi.advanceTimersByTimeAsync(2000);
  const cpuTicks = snapshots.filter((s) => s.cpu !== undefined);
  expect(cpuTicks.length).toBeGreaterThanOrEqual(1);
  // The GPU ticks at 6 s (and 12 s) are skipped while the probe is in flight.
  await vi.advanceTimersByTimeAsync(6000);
  await vi.advanceTimersByTimeAsync(6000);
  expect(readdirSpy).toHaveBeenCalledTimes(1);
  // No GPU data ever arrived: absence, not stale or fabricated readings.
  expect(snapshots.every((s) => s.gpus.length === 0)).toBe(true);
});

it("stop aborts the in-flight GPU probe and suppresses its late write", async () => {
  const deps = makeDeps({
    execFile: (file: string, _args: readonly string[], _bounds: unknown, signal?: AbortSignal) => {
      if (file !== "nvidia-smi")
        return Promise.resolve<ExecOutcome>({ ok: false, reason: "spawn-error" });
      return new Promise<ExecOutcome>((resolve) => {
        const onAbort = (): void => resolve({ ok: false, reason: "aborted" });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  });
  startWith(deps);
  await vi.advanceTimersByTimeAsync(0);
  const countBefore = snapshots.length;
  sampler.stop();
  await vi.advanceTimersByTimeAsync(0); // let the aborted probe settle
  expect(snapshots).toHaveLength(countBefore);
});

it("a finished GPU probe emits a snapshot carrying the current CPU/RAM state", async () => {
  let user = 0;
  let idle = 100;
  const deps = makeDeps({
    cpus: () => [coreTimes(user, idle)],
    execFile: (file: string): Promise<ExecOutcome> =>
      file === "nvidia-smi"
        ? Promise.resolve({ ok: true, stdout: "GPU-abc,Test Card,0000:01:00.0,55,1024,4096" })
        : Promise.resolve({ ok: false, reason: "spawn-error" }),
  });
  startWith(deps);
  await vi.advanceTimersByTimeAsync(0);
  user = 18;
  idle = 142; // cumulative: dTotal = 60, dIdle = 42 → 30%
  await vi.advanceTimersByTimeAsync(2000);

  // The t=2 s CPU tick re-emits the cached GPU reading with the new CPU delta.
  const gpuSnapshot = snapshots.filter((s) => s.gpus.length > 0).pop();
  expect(gpuSnapshot).toBeDefined();
  expect(gpuSnapshot!.gpus[0]).toMatchObject({
    id: "nvidia:GPU-abc",
    name: "Test Card",
    activityPercent: 55,
    memory: { usedBytes: 1024 * 1024 ** 2, totalBytes: 4096 * 1024 ** 2 },
  });
  expect(gpuSnapshot!.cpu).toBe(30);
  expect(gpuSnapshot!.ram).toEqual({ usedBytes: 8 * GB, totalBytes: 16 * GB, kind: "physical" });
});

it("a core-count change re-baselines: no poisoned deltas on later ticks", async () => {
  const states: CpuCore[][] = [
    [coreTimes(0, 100)], // tick 1: prime (1 core)
    [coreTimes(0, 100), coreTimes(0, 100)], // tick 2: core added → no delta, re-baseline
    [coreTimes(10, 110), coreTimes(0, 100)], // tick 3: dTotal = 20, dIdle = 10 → 50%
  ];
  let i = 0;
  startWith(makeDeps({ cpus: () => states[Math.min(i++, states.length - 1)] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots[0].cpu).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(snapshots[snapshots.length - 1].cpu).toBeUndefined(); // core-count change
  await vi.advanceTimersByTimeAsync(2000);
  expect(snapshots[snapshots.length - 1].cpu).toBe(50); // recovered
});

it("restart after stop re-primed the CPU baseline and resumes emitting", async () => {
  startWith(makeDeps());
  await vi.advanceTimersByTimeAsync(0);
  sampler.stop();
  const countBefore = snapshots.length;
  sampler.start();
  expect(sampler.isRunning).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots.length).toBeGreaterThan(countBefore);
  expect(snapshots[snapshots.length - 1].cpu).toBeUndefined(); // re-primed
});

it("CPU/RAM: a RAM read settling after a stop→restart is discarded (run-generation guard)", async () => {
  const meminfo = "MemTotal:       16384000 kB\nMemAvailable:   12345000 kB\n";
  // One resolver per pending read, so the test can settle the OLD run's
  // reads while the restart's NEW reads stay pending.
  const resolvers: Array<(value: string) => void> = [];
  startWith(
    makeDeps({
      readFile: async (path: string): Promise<string> => {
        if (path !== MEMINFO_PATH) throw new Error("no file");
        return new Promise<string>((resolve) => {
          resolvers.push(resolve);
        });
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  // The first run's RAM read (and swap probe) are pending: no snapshot
  // carries RAM yet.
  const runOneReads = resolvers.length;
  expect(runOneReads).toBeGreaterThanOrEqual(1);
  expect(snapshots.every((s) => s.ram === undefined)).toBe(true);
  sampler.stop();
  sampler.start(); // restart while the OLD reads are still pending
  await vi.advanceTimersByTimeAsync(0); // let the restart's new reads launch
  expect(resolvers.length).toBeGreaterThan(runOneReads);
  for (const resolve of resolvers.slice(0, runOneReads)) resolve(meminfo); // OLD reads settle late
  await vi.advanceTimersByTimeAsync(0);
  // The stale value never reaches any snapshot — not the old run's
  // (stopped) and not the new run's: the generation guard discarded it. A
  // plain `running` check would have written it into the NEW run.
  expect(snapshots.every((s) => s.ram === undefined)).toBe(true);
  // The NEW reads still settle normally: the restart's own path is intact.
  for (const resolve of resolvers.slice(runOneReads)) resolve(meminfo);
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots[snapshots.length - 1].ram).toBeDefined();
});

it("default wiring: with default cadences, ticks land at 2 s (CPU) and 6 s (GPU)", async () => {
  startWith(makeDeps()); // no interval options
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots).toHaveLength(3); // t=0: cpu + gpu + swap branch
  await vi.advanceTimersByTimeAsync(2000);
  expect(snapshots).toHaveLength(4); // t=2s: cpu only
  await vi.advanceTimersByTimeAsync(4000);
  // t=4s: cpu; t=6s: cpu + gpu + swap branch.
  expect(snapshots).toHaveLength(8);
});

// ---------------------------------------------------------------------------
// CPU brand name: sampled once per start, absent unless genuine
// ---------------------------------------------------------------------------

it("cpuName: sampled once per start and carried by every emitted snapshot", async () => {
  const cpuNameSpy = vi.fn(() => "AMD RYZEN AI MAX+ 392");
  startWith(makeDeps({ cpuName: cpuNameSpy }));
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(2000);
  expect(cpuNameSpy).toHaveBeenCalledTimes(1); // once per start, never per tick
  expect(snapshots.length).toBeGreaterThan(0);
  expect(snapshots.every((s) => s.cpuName === "AMD RYZEN AI MAX+ 392")).toBe(true);
});

it("cpuName: a provider reporting no unique model leaves the field absent", async () => {
  startWith(makeDeps({ cpuName: () => undefined }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(snapshots.length).toBeGreaterThan(0);
  expect(snapshots.every((s) => s.cpuName === undefined)).toBe(true);
});

it("cpuName: a throwing provider is absence — never a crash, never a re-probe", async () => {
  const cpuNameSpy = vi.fn((): string => {
    throw new Error("boom");
  });
  startWith(makeDeps({ cpuName: cpuNameSpy }));
  expect(sampler.isRunning).toBe(true); // the safe catch keeps the sampler alive
  await vi.advanceTimersByTimeAsync(2000);
  expect(cpuNameSpy).toHaveBeenCalledTimes(1); // no per-tick re-probe
  expect(snapshots.length).toBeGreaterThan(0); // ticks continue normally
  expect(snapshots.every((s) => s.cpuName === undefined)).toBe(true);
});

it("productionCpuName: the unique normalized model only — heterogeneous is never a guess", () => {
  const apu = "AMD RYZEN AI MAX+ 392 w/ Radeon 8060S";
  // Unique model: reported with the clearly delimited integrated-GPU suffix
  // trimmed (the GPU is reported separately; the suffix duplicates it).
  expect(productionCpuName(() => [{ model: apu }, { model: apu }])).toBe("AMD RYZEN AI MAX+ 392");
  // Heterogeneous physical models: never arbitrarily selected.
  expect(productionCpuName(() => [{ model: "Model A" }, { model: "Model B" }])).toBeUndefined();
  // Empty/whitespace-only models carry no genuine information.
  expect(productionCpuName(() => [{ model: "" }, { model: "   " }])).toBeUndefined();
  expect(productionCpuName(() => [])).toBeUndefined();
  // Models that normalize to the SAME name are one unique model.
  expect(
    productionCpuName(() => [
      { model: "X 9000 w/ Radeon Graphics" },
      { model: "X 9000 w/ Radeon Graphics 2" },
    ]),
  ).toBe("X 9000");
});

// ---------------------------------------------------------------------------
// Swap branch: piggybacks the GPU cadence; independent and single-flight
// ---------------------------------------------------------------------------

const MEMINFO_WITH_SWAP =
  "MemTotal:       16384000 kB\nMemAvailable:   12345000 kB\n" +
  "SwapTotal:      66025428 kB\nSwapFree:       63199748 kB\n";

function meminfoDeps(readFile: (path: string) => Promise<string>): SamplerDeps {
  return makeDeps({
    readFile: async (path) => {
      if (path === MEMINFO_PATH) return readFile(path);
      throw new Error("no file");
    },
  });
}

it("swap: a valid meminfo swap reading is emitted and persists across ticks", async () => {
  startWith(meminfoDeps(async () => MEMINFO_WITH_SWAP));
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(2000);
  expect(snapshots.length).toBeGreaterThan(0);
  const last = snapshots[snapshots.length - 1];
  expect(last.swap).toEqual({
    usedBytes: (66025428 - 63199748) * 1024,
    totalBytes: 66025428 * 1024,
  });
  // Every snapshot emitted after the first swap completion carries the
  // latest known state (every path assembles from one builder).
  const withSwap = snapshots.filter((s) => s.swap !== undefined);
  expect(withSwap.length).toBeGreaterThan(0);
  expect(withSwap.every((s) => s.swap!.totalBytes === 66025428 * 1024)).toBe(true);
  expect(withSwap.every((s) => s.ram !== undefined)).toBe(true);
});

it("swap: no configured swap (zero total) leaves the field absent while ticks continue", async () => {
  startWith(
    meminfoDeps(
      async () =>
        "MemTotal: 16384000 kB\nMemAvailable: 12345000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
    ),
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(snapshots.length).toBeGreaterThan(0);
  expect(snapshots.every((s) => s.swap === undefined)).toBe(true);
  expect(snapshots.some((s) => s.ram !== undefined)).toBe(true);
});

it("swap: a pending probe is single-flight — later GPU ticks never re-launch it", async () => {
  // Call attribution: every CPU/RAM tick reads meminfo once (for RAM); the
  // swap probe reads it once per GPU tick WHILE none is pending. The first
  // swap probe (call #2) never settles, so the GPU ticks at 6 s and 12 s
  // must NOT add swap reads. Reads: t0 = 2 (RAM + swap), t=2s = 3 (RAM),
  // t=8s = 6 (RAM at 4/6/8 s), t=14s = 9 (RAM at 10/12/14 s).
  let meminfoReads = 0;
  startWith(
    meminfoDeps(async () => {
      meminfoReads += 1;
      if (meminfoReads === 2) return new Promise<string>(() => {}); // hangs forever
      return MEMINFO_WITH_SWAP;
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(meminfoReads).toBe(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(meminfoReads).toBe(3); // t=2s: CPU/RAM tick only
  await vi.advanceTimersByTimeAsync(6000);
  expect(meminfoReads).toBe(6); // t=4/6/8s: RAM reads only — the 6s GPU tick's swap probe was skipped
  await vi.advanceTimersByTimeAsync(6000);
  expect(meminfoReads).toBe(9); // t=10/12/14s: RAM reads only — the 12s GPU tick's swap probe was skipped
  // Independence: CPU/RAM ticks kept emitting while the swap probe hung...
  expect(snapshots.some((s) => s.ram !== undefined)).toBe(true);
  // ...and no swap data ever arrived: absence, never stale or fabricated.
  expect(snapshots.every((s) => s.swap === undefined)).toBe(true);
});

it("swap: a probe that settles after stop is discarded (stale-safe by controller identity)", async () => {
  // Initialized to a no-op (not null): the executor below replaces it with
  // the real resolver, and TypeScript must not narrow the union away.
  let release: (value: string) => void = () => {};
  startWith(
    meminfoDeps(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  // The RAM and swap reads are both pending; only the empty GPU-path snapshot exists.
  expect(snapshots.every((s) => s.swap === undefined)).toBe(true);
  sampler.stop();
  const countBefore = snapshots.length;
  release(MEMINFO_WITH_SWAP); // the late resolution must be discarded
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshots).toHaveLength(countBefore); // no late writes after stop
  expect(snapshots.every((s) => s.swap === undefined)).toBe(true);
});
