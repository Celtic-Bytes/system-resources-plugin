import { clampPercent, type GpuReading } from "../metrics.ts";
import { probeNvidiaSmi, type NvidiaReading } from "./nvidia.ts";
import type { ExecFileImpl } from "../exec.ts";

/**
 * Fixed PowerShell scripts (no shell interpolation, fixed args):
 * - WDDM GPU engine utilization counter (the same source family Task
 *   Manager uses). One row per process × engine.
 * - Video controller list, queried at most once per pass and reused for
 *   two independent purposes: verifying that a single NVIDIA adapter is
 *   the only physical adapter (PCI vendor ID `VEN_10DE`), and naming a
 *   single WDDM-measured adapter from the one physical controller's
 *   descriptive `Name`.
 */
export const WDDM_SCRIPT =
  "(Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop " +
  "| Select-Object -Property Name,UtilizationPercentage) | ConvertTo-Json -Compress";
export const VIDEO_CONTROLLER_SCRIPT =
  "(Get-CimInstance -ClassName Win32_VideoController -ErrorAction Stop " +
  "| Select-Object -Property Name,PNPDeviceID) | ConvertTo-Json -Compress";

export const WDDM_COMMAND: readonly string[] = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  WDDM_SCRIPT,
];
export const VIDEO_CONTROLLER_COMMAND: readonly string[] = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  VIDEO_CONTROLLER_SCRIPT,
];

/** Hard bounds for the bounded PowerShell probes. */
export const WDDM_BOUNDS = { timeoutMs: 8000, maxBuffer: 1024 * 1024 } as const;
export const VIDEO_CONTROLLER_BOUNDS = { timeoutMs: 5000, maxBuffer: 256 * 1024 } as const;

/**
 * WDDM GPUEngine instance name, e.g.
 * `pid_16188_luid_0x00000000_0x00006013_phys_0_eng_1_engtype_3d`
 * (process ID, adapter LUID high/low, physical node, engine index, type).
 */
const ENGINE_NAME_RE =
  /^pid_(\d+)_luid_(0x[0-9a-fA-F]+)_(0x[0-9a-fA-F]+)_phys_(\d+)_eng_(\d+)_engtype_([A-Za-z0-9_]+)$/;

export interface WddmEngineRow {
  readonly luidHi: string;
  readonly luidLo: string;
  readonly phys: number;
  /** Physical engine index (`eng_N`); distinct indices are distinct engines
   * even when their types match. */
  readonly eng: number;
  readonly engType: string;
  readonly utilization: number;
}

/**
 * Strict numeric parse for a counter value: accepts finite numbers and
 * non-empty numeric strings only. Everything else — null, undefined,
 * booleans, objects, empty/whitespace strings, NaN, Infinity — is rejected:
 * a plain `Number()` would fabricate 0 (or 1 from `true`) out of those.
 */
function parseUtilization(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Parse the compressed JSON from the WDDM query (array or single object). */
export function parseGpuEngineJson(text: string): WddmEngineRow[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(value) ? value : [value];
  const rows: WddmEngineRow[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const name = record["Name"];
    const match = typeof name === "string" ? name.match(ENGINE_NAME_RE) : null;
    if (match === null) continue; // unparseable instance name: skip row
    const utilization = parseUtilization(record["UtilizationPercentage"]);
    if (utilization === null) continue; // invalid sample: skip row
    rows.push({
      luidHi: match[2].toLowerCase(),
      luidLo: match[3].toLowerCase(),
      phys: Number(match[4]),
      eng: Number(match[5]),
      engType: match[6],
      utilization,
    });
  }
  return rows;
}

/**
 * Group engine rows into one reading per physical device (normalized LUID +
 * physical node):
 * - per engine (index + type): sum UtilizationPercentage across processes,
 *   capped at 100 — each process reports its own share of the SAME engine;
 * - device activity: the max (busiest) engine group — two DIFFERENT physical
 *   engines (distinct `eng_N` indices) are never added together, even when
 *   their types match (summing them would inflate the percentage).
 * Rows with a non-finite utilization were already dropped; values are
 * clamped to [0, 100]. No adapter name or VRAM denominator is fabricated
 * (AdapterRAM and DXGI process budgets are deliberately not used).
 */
export function groupWddmRows(rows: readonly WddmEngineRow[]): GpuReading[] {
  interface Group {
    id: string;
    byEngine: Map<string, number>;
  }
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const clamped = clampPercent(row.utilization);
    if (clamped === null) continue;
    const id = `wddm:luid:${row.luidHi}:${row.luidLo}:phys_${row.phys}`;
    let group = groups.get(id);
    if (group === undefined) {
      group = { id, byEngine: new Map() };
      groups.set(id, group);
    }
    const engineKey = `${row.eng}:${row.engType}`;
    const previous = group.byEngine.get(engineKey) ?? 0;
    group.byEngine.set(engineKey, Math.min(100, previous + clamped));
  }
  const readings: GpuReading[] = [];
  for (const group of groups.values()) {
    let activity: number | null = null;
    for (const value of group.byEngine.values()) {
      if (activity === null || value > activity) activity = value;
    }
    if (activity === null) continue;
    readings.push({ id: group.id, activityPercent: activity });
  }
  return readings;
}

/** Run the bounded WDDM query; [] when unavailable/permission-denied. */
export async function probeWddm(
  execFile: ExecFileImpl,
  signal?: AbortSignal,
): Promise<GpuReading[]> {
  const result = await execFile("powershell.exe", WDDM_COMMAND, WDDM_BOUNDS, signal);
  if (!result.ok) return [];
  return groupWddmRows(parseGpuEngineJson(result.stdout));
}

function asCimItems(text: string): Array<Record<string, unknown>> {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(value) ? value : [value];
  return items.filter(
    (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
  );
}

/** One parsed `Win32_VideoController` row (raw strings, policy applied later). */
export interface VideoControllerRow {
  /** The adapter's `Name`, when the row carries a non-string-less one. */
  readonly name: string | undefined;
  /** The row's `PNPDeviceID`, when present. */
  readonly pnpDeviceId: string | undefined;
}

/** Parse the compressed JSON from the video-controller query (array or
 * single object); unparseable output yields [] (never a fabricated row). */
export function parseVideoControllers(text: string): VideoControllerRow[] {
  return asCimItems(text).map((record) => {
    const name = record["Name"];
    const pnp = record["PNPDeviceID"];
    return {
      name: typeof name === "string" ? name : undefined,
      pnpDeviceId: typeof pnp === "string" ? pnp : undefined,
    };
  });
}

/**
 * Run the bounded video-controller query once. Returns [] when the query
 * fails or its output cannot be parsed — callers treat that as "no
 * inventory", which only ever suppresses names, never activity.
 */
export async function queryVideoControllers(
  execFile: ExecFileImpl,
  signal?: AbortSignal,
): Promise<VideoControllerRow[]> {
  const result = await execFile(
    "powershell.exe",
    VIDEO_CONTROLLER_COMMAND,
    VIDEO_CONTROLLER_BOUNDS,
    signal,
  );
  if (!result.ok) return [];
  return parseVideoControllers(result.stdout);
}

/**
 * Independent identity check for the single-adapter merge case: exactly one
 * physical adapter system-wide, and its PNPDeviceID carries the NVIDIA PCI
 * vendor ID. This is an independent source (Win32_VideoController), not an
 * order or count comparison between the two probe results.
 */
export function isSingleNvidiaAdapter(rows: readonly VideoControllerRow[]): boolean {
  if (rows.length !== 1) return false;
  const pnp = rows[0].pnpDeviceId;
  return pnp !== undefined && pnp.toUpperCase().includes("VEN_10DE");
}

/**
 * A descriptive adapter name is required: reject empty values and the
 * generic driver families that carry no hardware identity (the Microsoft
 * basic display adapter and remote display adapters). Real vendor names
 * (NVIDIA/AMD/Intel/Apple) never contain those phrases.
 */
function descriptiveAdapterName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const trimmed = name.trim();
  if (trimmed === "") return undefined;
  if (/basic display/i.test(trimmed)) return undefined;
  if (/remote display/i.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Name for the single WDDM-measured adapter: exactly one video-controller
 * row, a real PCI device (`PNPDeviceID` starts with `PCI\`), and a
 * descriptive `Name`. With multiple rows (or a non-PCI row) the adapter is
 * never attached by count or order — the reading stays nameless.
 */
export function singleAdapterName(rows: readonly VideoControllerRow[]): string | undefined {
  if (rows.length !== 1) return undefined;
  const pnp = rows[0].pnpDeviceId;
  if (pnp === undefined || !pnp.toUpperCase().startsWith("PCI\\")) return undefined;
  return descriptiveAdapterName(rows[0].name);
}

/**
 * Combine the WDDM and NVIDIA sources with the pre-fetched video-controller
 * inventory (conservative policy):
 * - one NVIDIA and one WDDM reading, with identity independently verified →
 *   merge: WDDM id/activity coverage + NVIDIA VRAM/name (nvidia-smi keeps
 *   its own name when the source is chosen);
 * - a single WDDM reading and exactly one real PCI controller with a
 *   descriptive name → keep the reading and add that name (never by
 *   count/order, never a generic basic/remote name);
 * - otherwise prefer WDDM rows (multi-vendor/multi-adapter coverage) and
 *   drop the uncorrelatable NVIDIA row — never merge on order or count
 *   alone, and never emit a duplicated card.
 */
export function combineWindowsGpus(
  wddm: readonly GpuReading[],
  nvidia: readonly NvidiaReading[],
  controllers: readonly VideoControllerRow[],
): GpuReading[] {
  if (nvidia.length === 0) {
    if (wddm.length !== 1) return [...wddm];
    const name = singleAdapterName(controllers);
    return name === undefined ? [...wddm] : [{ ...wddm[0], name }];
  }
  if (wddm.length === 0) return [...nvidia];
  if (nvidia.length === 1 && wddm.length === 1) {
    if (isSingleNvidiaAdapter(controllers)) {
      const activity = wddm[0].activityPercent ?? nvidia[0].activityPercent;
      const merged: GpuReading = {
        id: wddm[0].id,
        ...(activity !== undefined ? { activityPercent: activity } : {}),
        ...(nvidia[0].memory !== undefined ? { memory: nvidia[0].memory } : {}),
        ...(nvidia[0].name !== undefined ? { name: nvidia[0].name } : {}),
      };
      return [merged];
    }
  }
  return [...wddm];
}

/** Probe Windows GPUs (WDDM + optional NVIDIA CLI) with the policy above. */
export async function probeWindowsGpus(
  execFile: ExecFileImpl,
  signal?: AbortSignal,
): Promise<GpuReading[]> {
  const [wddmOutcome, nvidiaOutcome] = await Promise.allSettled([
    probeWddm(execFile, signal),
    probeNvidiaSmi(execFile, signal),
  ]);
  const wddm = wddmOutcome.status === "fulfilled" ? wddmOutcome.value : [];
  const nvidia = nvidiaOutcome.status === "fulfilled" ? nvidiaOutcome.value : [];
  // The video-controller inventory is queried at most once per pass, and
  // only when it can be used: the NVIDIA merge verification, or naming a
  // single WDDM-measured adapter. With multiple readings there is nothing
  // to name (never attach by count/order), so no CIM command runs.
  const needsInventory = wddm.length === 1 && nvidia.length <= 1;
  const controllers = needsInventory ? await queryVideoControllers(execFile, signal) : [];
  return combineWindowsGpus(wddm, nvidia, controllers);
}
