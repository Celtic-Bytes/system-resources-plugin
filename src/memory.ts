import { isByteCount, type RamReading, type SwapReading } from "./metrics.ts";
import type { ExecFileImpl } from "./exec.ts";

/** Path of the Linux memory info file. */
export const MEMINFO_PATH = "/proc/meminfo";

/** Hard bounds for the bounded macOS `vm_stat` probe. */
export const VM_STAT_BOUNDS = { timeoutMs: 2000, maxBuffer: 64 * 1024 } as const;

/** Hard bounds for the bounded macOS `sysctl` probe. */
export const SYSCTL_BOUNDS = { timeoutMs: 1000, maxBuffer: 1024 } as const;

/** Fixed `sysctl` query for the macOS swap usage (no shell, fixed args). */
export const SWAPUSAGE_QUERY: readonly string[] = ["-n", "vm.swapusage"];

/** Hard bounds for the bounded macOS swapusage probe. */
export const SWAPUSAGE_BOUNDS = { timeoutMs: 1000, maxBuffer: 4096 } as const;

/**
 * Fixed PowerShell script for the Windows paging-file usage: one row per
 * physical paging file, sizes in MiB (Microsoft `Win32_PageFileUsage`:
 * `AllocatedBaseSize`, `CurrentUsage`). No user input, fixed args.
 */
export const PAGEFILE_SCRIPT =
  "(Get-CimInstance -ClassName Win32_PageFileUsage -ErrorAction Stop " +
  "| Select-Object Name,AllocatedBaseSize,CurrentUsage) | ConvertTo-Json -Compress";

/** The bounded PowerShell invocation for the paging-file query. */
export const PAGEFILE_COMMAND: readonly string[] = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  PAGEFILE_SCRIPT,
];

/** Hard bounds for the bounded Windows paging-file probe. */
export const PAGEFILE_BOUNDS = { timeoutMs: 8000, maxBuffer: 256 * 1024 } as const;

/** MIB in bytes (the Windows paging-file sizes are reported in MiB). */
const MIB = 1024 ** 2;

export interface MemoryDeps {
  readonly platform: NodeJS.Platform;
  readonly totalMemory: () => number;
  readonly freeMemory: () => number;
  readonly readFile: (path: string) => Promise<string>;
  readonly execFile: ExecFileImpl;
}

export interface MeminfoValues {
  readonly totalBytes: number;
  readonly availableBytes: number;
}

/** Read one `Key:  <n> kB` field from `/proc/meminfo` text, or null. */
function findMeminfoKb(text: string, key: string): number | null {
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`));
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Parse `MemTotal`/`MemAvailable` from `/proc/meminfo` (values in kB).
 * Returns null when either field is missing (e.g. very old kernels without
 * MemAvailable) or malformed — the caller then falls back to `node:os`.
 */
export function parseMeminfo(text: string): MeminfoValues | null {
  const totalKb = findMeminfoKb(text, "MemTotal");
  const availableKb = findMeminfoKb(text, "MemAvailable");
  if (totalKb === null || availableKb === null) return null;
  const totalBytes = totalKb * 1024;
  const availableBytes = availableKb * 1024;
  if (!isByteCount(totalBytes) || totalBytes <= 0) return null;
  if (!isByteCount(availableBytes)) return null;
  return { totalBytes, availableBytes };
}

export interface MeminfoSwapValues {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/**
 * Parse `SwapTotal`/`SwapFree` from `/proc/meminfo` (values in kB); used =
 * total − free (kernel's own accounting). Returns null when either field is
 * missing or malformed, when the total is not positive (no swap configured —
 * absence, never a zero-fill), or when free exceeds total (malformed pair).
 * A valid zero usage is kept. No subprocess is involved on Linux.
 */
export function parseMeminfoSwap(text: string): MeminfoSwapValues | null {
  const totalKb = findMeminfoKb(text, "SwapTotal");
  const freeKb = findMeminfoKb(text, "SwapFree");
  if (totalKb === null || freeKb === null) return null;
  const totalBytes = totalKb * 1024;
  const freeBytes = freeKb * 1024;
  if (!isByteCount(totalBytes) || totalBytes <= 0) return null;
  if (!isByteCount(freeBytes) || freeBytes > totalBytes) return null;
  return { usedBytes: totalBytes - freeBytes, totalBytes };
}

/** Unit suffix exponents for the macOS swapusage values (powers of 1024). */
const SWAPUSAGE_UNIT_EXPONENTS: Record<string, number> = { k: 1, m: 2, g: 3, t: 4 };

export interface SwapusageValues {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/**
 * Parse `sysctl -n vm.swapusage` output
 * (`total = 2048.00M  used = 512.00M  free = 1536.00M`, Apple's `sysctl`
 * prints `%.2f` + a K/M/G/T unit character). The unit is parsed
 * case-insensitively as a power of 1024; the byte count is rounded to whole
 * bytes. Returns null when `total` or `used` is missing/malformed, when the
 * total is not positive, or when used exceeds total — absence, never a
 * partial figure. A valid zero usage is kept.
 */
export function parseSwapusage(text: string): SwapusageValues | null {
  const parseField = (key: "total" | "used"): number | null => {
    const match = text.match(
      new RegExp(`\\b${key}\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)\\s*([KMGTkmgt])\\b`),
    );
    if (match === null) return null;
    const value = Number.parseFloat(match[1] ?? "");
    if (!Number.isFinite(value) || value < 0) return null;
    const exponent = SWAPUSAGE_UNIT_EXPONENTS[(match[2] ?? "").toLowerCase()] ?? 0;
    return Math.round(value * 1024 ** exponent);
  };
  const totalBytes = parseField("total");
  const usedBytes = parseField("used");
  if (totalBytes === null || usedBytes === null) return null;
  if (!isByteCount(totalBytes) || totalBytes <= 0) return null;
  if (!isByteCount(usedBytes) || usedBytes > totalBytes) return null;
  return { usedBytes, totalBytes };
}

/**
 * Strict non-negative MiB parse for a paging-file size: a finite safe-integer
 * number or a non-empty numeric string only. Everything else — null,
 * undefined, booleans, objects, empty/whitespace strings, NaN, Infinity,
 * negatives, non-integers — is rejected: a plain `Number()` would fabricate
 * 0 (or 1 from `true`) out of those.
 */
function strictMiB(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    if (!/^[0-9]+$/.test(value.trim())) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Parse the compressed JSON from the `Win32_PageFileUsage` query (array or
 * single object) into the swap aggregate. `AllocatedBaseSize`/`CurrentUsage`
 * are MiB per physical paging file (Microsoft); the totals are the sums over
 * the files. Strict rules: every record must carry a non-empty string `Name`
 * and two valid MiB sizes; records are deduplicated by `Name`
 * case-insensitively (identical duplicates collapse), and conflicting
 * duplicates are ambiguous. ANY malformed or ambiguous record omits the whole
 * aggregate — a partial sum would be a misleading denominator — and a zero
 * or non-positive total (no paging file) is absence, never a zero-fill.
 */
export function parsePageFileUsage(text: string): SwapReading | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const items = Array.isArray(value) ? value : [value];
  if (items.length === 0) return null;
  const byName = new Map<string, { allocatedMiB: number; currentMiB: number }>();
  for (const item of items) {
    if (typeof item !== "object" || item === null) return null;
    const record = item as Record<string, unknown>;
    const name = record["Name"];
    if (typeof name !== "string" || name.trim() === "") return null;
    const allocatedMiB = strictMiB(record["AllocatedBaseSize"]);
    const currentMiB = strictMiB(record["CurrentUsage"]);
    if (allocatedMiB === null || currentMiB === null) return null;
    const key = name.trim().toLowerCase();
    const previous = byName.get(key);
    if (previous !== undefined) {
      // Identical duplicate: collapse. Conflicting duplicate: ambiguous.
      if (previous.allocatedMiB !== allocatedMiB || previous.currentMiB !== currentMiB) {
        return null;
      }
      continue;
    }
    byName.set(key, { allocatedMiB, currentMiB });
  }
  let totalMiB = 0;
  let usedMiB = 0;
  for (const row of byName.values()) {
    totalMiB += row.allocatedMiB;
    usedMiB += row.currentMiB;
    if (!Number.isSafeInteger(totalMiB) || !Number.isSafeInteger(usedMiB)) return null;
  }
  if (totalMiB <= 0) return null; // no (or zero) paging file: absence
  const totalBytes = totalMiB * MIB;
  const usedBytes = usedMiB * MIB;
  if (!isByteCount(totalBytes) || !isByteCount(usedBytes)) return null;
  if (usedBytes > totalBytes) return null;
  return { usedBytes, totalBytes };
}

/** Re-check the swap invariants at the single point readings are emitted. */
function normalizeSwap(reading: { usedBytes: number; totalBytes: number }): SwapReading | null {
  if (!isByteCount(reading.totalBytes) || reading.totalBytes <= 0) return null;
  if (!isByteCount(reading.usedBytes) || reading.usedBytes > reading.totalBytes) return null;
  return { usedBytes: reading.usedBytes, totalBytes: reading.totalBytes };
}

export interface VmStatValues {
  readonly pageSize: number;
  readonly usedBytes: number;
}

/**
 * Parse `vm_stat` (snapshot mode) into a documented approximate
 * physical-used byte count:
 *
 *   used ≈ (internal + purgeable + wired + compressor) pages × page size
 *
 * Field mapping to the `vm_stat` labels (Apple's `system_cmds/vm_stat`):
 * internal = "Anonymous pages" (`internal_page_count`), purgeable =
 * "Pages purgeable", wired = "Pages wired down", compressor = "Pages
 * occupied by compressor". The page size comes from the header line
 * ("page size of N bytes"). This is an approximation, not Activity
 * Monitor's number: it counts reclaimable (purgeable) pages and excludes
 * file-backed caches. Returns null when the page size or any required
 * count is missing or invalid.
 */
export function parseVmStat(text: string): VmStatValues | null {
  const lines = text.split(/\r?\n/);
  const header = lines.find((line) => line.includes("page size of"));
  const pageSizeMatch = header?.match(/page size of (\d+) bytes/);
  if (!pageSizeMatch) return null;
  const pageSize = Number(pageSizeMatch[1]);
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return null;

  const counts: Record<string, number> = {};
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const label = line.slice(0, colon).trim().toLowerCase();
    const valueMatch = line.slice(colon + 1).match(/^\s*([0-9]+(?:\.[0-9]+)?)/);
    if (valueMatch === null) continue;
    const value = Number(valueMatch[1]);
    if (!Number.isFinite(value) || value < 0) continue;
    if (label === "anonymous pages") counts.internal ??= value;
    else if (label === "pages purgeable") counts.purgeable ??= value;
    else if (label === "pages wired down") counts.wired ??= value;
    else if (label === "pages occupied by compressor") counts.compressor ??= value;
  }

  let pages = 0;
  for (const field of ["internal", "purgeable", "wired", "compressor"] as const) {
    const value = counts[field];
    if (value === undefined || !Number.isFinite(value)) return null;
    pages += value;
  }
  const usedBytes = Math.round(pages * pageSize);
  if (!isByteCount(usedBytes)) return null;
  return { pageSize, usedBytes };
}

/**
 * Detect Apple silicon (Rosetta-aware): `sysctl -n hw.optional.arm64`
 * returns "1" on Apple silicon even when the process runs translated as
 * x64; on failure the process architecture is the fallback. The result is
 * memoized — the answer does not change for the lifetime of the process.
 */
export function createAppleSiliconDetector(deps: {
  readonly execFile: ExecFileImpl;
  readonly arch: NodeJS.Architecture;
}): () => Promise<boolean> {
  let memo: Promise<boolean> | null = null;
  return () => {
    memo ??= (async () => {
      try {
        const result = await deps.execFile("sysctl", ["-n", "hw.optional.arm64"], SYSCTL_BOUNDS);
        if (result.ok) return result.stdout.trim() === "1";
      } catch {
        // fall through to the architecture fallback
      }
      return deps.arch === "arm64";
    })();
    return memo;
  };
}

/**
 * Read the system RAM once.
 *
 * Platform strategy (physical aggregate total/available as exposed by the
 * kernel/OS — never a container/cgroup quota interpretation):
 * - linux: `/proc/meminfo` MemTotal/MemAvailable (preferred), `node:os`
 *   fallback.
 * - darwin: `vm_stat` approximation (preferred), `node:os` total-free
 *   fallback (documented approximate: counts reclaimable caches).
 * - win32: `node:os` totalMemory/freeMemory (these track
 *   GlobalMemoryStatusEx dwTotalPhys/dwAvailPhys).
 *
 * `kind` is `unified` on Apple silicon (the pool also backs the GPUs);
 * `physical` everywhere else.
 */
export async function readRam(
  deps: MemoryDeps,
  isAppleSilicon: () => Promise<boolean>,
): Promise<RamReading | null> {
  let usedBytes: number | null = null;
  let totalBytes: number | null = null;

  if (deps.platform === "linux") {
    try {
      const parsed = parseMeminfo(await deps.readFile(MEMINFO_PATH));
      if (parsed !== null) {
        totalBytes = parsed.totalBytes;
        usedBytes = parsed.totalBytes - parsed.availableBytes;
      }
    } catch {
      // fall through to node:os
    }
  } else if (deps.platform === "darwin") {
    try {
      const result = await deps.execFile("vm_stat", [], VM_STAT_BOUNDS);
      if (result.ok) {
        const parsed = parseVmStat(result.stdout);
        if (parsed !== null) {
          totalBytes = deps.totalMemory();
          usedBytes = parsed.usedBytes;
        }
      }
    } catch {
      // fall through to node:os
    }
  }

  if (usedBytes === null || totalBytes === null) {
    totalBytes = deps.totalMemory();
    usedBytes = totalBytes - deps.freeMemory();
  }

  const kind: RamReading["kind"] =
    deps.platform === "darwin" && (await isAppleSilicon()) ? "unified" : "physical";
  return normalizeRam(usedBytes, totalBytes, kind);
}

function normalizeRam(
  usedBytes: number,
  totalBytes: number,
  kind: RamReading["kind"],
): RamReading | null {
  if (!isByteCount(totalBytes) || totalBytes <= 0) return null;
  if (!isByteCount(usedBytes)) return null;
  return { usedBytes: Math.min(usedBytes, totalBytes), totalBytes, kind };
}

/**
 * Read the swap space once.
 *
 * Platform strategy (no commit-limit, compression, free-disk, or shared-VRAM
 * figure ever substitutes, and no name is guessed):
 * - linux: `/proc/meminfo` `SwapTotal`/`SwapFree` (no subprocess); a zero
 *   total (no swap configured) or an unreadable file is absence.
 * - darwin: `sysctl -n vm.swapusage` (Apple's `sysctl` prints `%.2f` + a
 *   K/M/G/T unit; parsed as powers of 1024). A failed tool is absence.
 * - win32: the fixed `Win32_PageFileUsage` PowerShell query (MiB per
 *   physical paging file, summed with checked totals). A failed tool, a
 *   malformed record, or a zero total is absence — never a partial,
 *   misleading denominator.
 *
 * A valid zero usage renders; the `signal` aborts the subprocess probes
 * (the sampler aborts it on stop).
 */
export async function readSwap(
  deps: MemoryDeps,
  signal?: AbortSignal,
): Promise<SwapReading | null> {
  try {
    if (deps.platform === "linux") {
      const parsed = parseMeminfoSwap(await deps.readFile(MEMINFO_PATH));
      return parsed === null ? null : normalizeSwap(parsed);
    }
    if (deps.platform === "darwin") {
      const result = await deps.execFile("sysctl", SWAPUSAGE_QUERY, SWAPUSAGE_BOUNDS, signal);
      if (!result.ok) return null;
      const parsed = parseSwapusage(result.stdout);
      return parsed === null ? null : normalizeSwap(parsed);
    }
    if (deps.platform === "win32") {
      const result = await deps.execFile(
        "powershell.exe",
        PAGEFILE_COMMAND,
        PAGEFILE_BOUNDS,
        signal,
      );
      if (!result.ok) return null;
      return parsePageFileUsage(result.stdout);
    }
  } catch {
    // A failed probe is absence for this pass; never stale or fabricated.
  }
  return null;
}
