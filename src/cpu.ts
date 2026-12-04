import { clampPercent } from "./metrics.ts";

/** Per-core time counters as reported by `os.cpus()`. */
export interface CpuTimes {
  readonly user: number;
  readonly nice: number;
  readonly system: number;
  readonly idle: number;
  readonly irq: number;
}

/** Structural view of one `os.cpus()` entry. */
export interface CpuCore {
  readonly times: CpuTimes;
}

/** Aggregate counters across all cores. */
export interface CpuAggregate {
  readonly coreCount: number;
  /** Sum of every time field (busy + idle) across cores. */
  readonly total: number;
  /** Sum of idle time across cores. */
  readonly idle: number;
}

const isTimeValue = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * Normalize one `os.cpus()` model string into a display-safe CPU name, or
 * `undefined` when it carries no genuine information (empty/whitespace
 * only). The provider's model is otherwise kept untouched, with one
 * deliberate exception: a clearly delimited integrated-GPU suffix
 * (` w/ Radeon ...`, as some AMD APU brand strings carry) is trimmed, since
 * the GPU is reported separately and the suffix duplicates it. The trim is
 * exact-delimiter only — no other word is ever removed or reworded.
 */
export function normalizeCpuModel(model: string | undefined): string | undefined {
  if (typeof model !== "string") return undefined;
  const trimmed = model.trim();
  if (trimmed === "") return undefined;
  const delimiter = trimmed.indexOf(" w/ Radeon");
  if (delimiter > 0) {
    const core = trimmed.slice(0, delimiter).trim();
    if (core !== "") return core;
  }
  return trimmed;
}

/**
 * Aggregate `os.cpus()` counters. Returns null when the sample is empty or
 * any counter is missing/invalid — an invalid sample must never feed the
 * delta math.
 */
export function aggregateCpus(cpus: readonly CpuCore[]): CpuAggregate | null {
  if (cpus.length === 0) return null;
  let total = 0;
  let idle = 0;
  for (const core of cpus) {
    const times = core?.times;
    if (!times) return null;
    const values: number[] = [times.user, times.nice, times.system, times.idle, times.irq];
    for (const value of values) {
      if (!isTimeValue(value)) return null;
    }
    total += times.user + times.nice + times.system + times.idle + times.irq;
    idle += times.idle;
  }
  if (!Number.isFinite(total) || total < 0) return null;
  return { coreCount: cpus.length, total, idle };
}

/**
 * Aggregate CPU usage (0–100) from two successive samples, or null when no
 * delta can be established: a counter reset, a core-count change, zero
 * elapsed time, or an invalid relationship between the deltas.
 */
export function cpuUsageFromDelta(prev: CpuAggregate, next: CpuAggregate): number | null {
  if (prev.coreCount !== next.coreCount) return null;
  const dTotal = next.total - prev.total;
  const dIdle = next.idle - prev.idle;
  if (!(dTotal > 0)) return null; // no elapsed time (or a reset)
  if (dIdle < 0 || dIdle > dTotal) return null; // reset or malformed counters
  return clampPercent(((dTotal - dIdle) / dTotal) * 100);
}

/**
 * Stateful delta tracker: feed it one sample per tick. The first sample only
 * primes the baseline (the first CPU delta exists after the second sample);
 * a missing delta re-baselines so a counter reset or core-count change does
 * not poison later ticks.
 */
export class CpuDeltaTracker {
  private prev: CpuAggregate | null = null;

  /** Returns the usage for this sample, or null (first/invalid sample). */
  update(sample: CpuAggregate | null): number | null {
    if (sample === null) return null;
    const usage = this.prev === null ? null : cpuUsageFromDelta(this.prev, sample);
    this.prev = sample;
    return usage;
  }

  /** Drop the baseline (e.g., when the sampler restarts). */
  reset(): void {
    this.prev = null;
  }
}
