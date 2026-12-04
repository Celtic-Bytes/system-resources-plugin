/**
 * Typed model for system resource readings.
 *
 * Data-integrity rules (enforced by the samplers, documented here):
 * - Absence means "not available": a missing field is never replaced by a
 *   fabricated value, and a valid zero is always kept.
 * - No synthetic hardware: the GPU list contains only observed physical
 *   devices; no pool or placeholder adapter is ever invented.
 */

/** A device-local (dedicated) VRAM reading in bytes. */
export interface GpuMemoryReading {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/** One observed physical GPU. */
export interface GpuReading {
  /** Stable identity of the physical device across samples (platform-specific). */
  readonly id: string;
  /** Recognizable adapter label, only when the source provides one safely. */
  readonly name?: string;
  /** GPU processor activity in percent (0–100). Absent when not available. */
  readonly activityPercent?: number;
  /**
   * Dedicated VRAM in bytes, only when the source establishes dedicated
   * backing. Absent for unified memory and for counters whose dedicated
   * nature cannot be verified (e.g. AMD `mem_info_vram_total` on APUs).
   */
  readonly memory?: GpuMemoryReading;
}

/** A system RAM reading in bytes. */
export interface RamReading {
  readonly usedBytes: number;
  readonly totalBytes: number;
  /**
   * `physical` = dedicated system RAM; `unified` = shared system pool
   * (Apple silicon) that also backs the GPUs — no separate GPU memory is
   * reported for it.
   */
  readonly kind?: "physical" | "unified";
}

/** A swap-space reading in bytes (used/total of the configured swap). */
export interface SwapReading {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/** One sample of the host's resources. */
export interface SystemResourcesSnapshot {
  /**
   * Aggregate CPU usage in percent (0–100). Absent until a second valid
   * sample exists or when the counters cannot be diffed (reset, core-count
   * change, zero elapsed time).
   */
  readonly cpu?: number;
  /**
   * The processor brand string as the OS reports it (e.g. `node:os`
   * `cpus[].model`), only when exactly one genuine non-generic model is
   * observed — heterogeneous models are never arbitrarily selected. Sampled
   * once per sampler start; absent otherwise.
   */
  readonly cpuName?: string;
  /** Physical aggregate total/available as exposed by the OS — this is not
   * a container/cgroup quota measurement. */
  readonly ram?: RamReading;
  /** Swap space in use/total. Absent when no swap is configured or the
   * source cannot establish a valid positive total (a valid zero usage
   * renders). */
  readonly swap?: SwapReading;
  /** Observed physical GPUs; empty when none are observable (not an error). */
  readonly gpus: readonly GpuReading[];
}

/** Return `value` when it is a finite number within [0, 100], else null. */
export function clampPercent(value: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0 || value > 100) return null;
  return value;
}

/** True when `value` is a usable byte count (safe integer, non-negative). */
export function isByteCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
