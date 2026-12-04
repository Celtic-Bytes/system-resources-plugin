import { clampPercent, isByteCount, type GpuReading } from "../metrics.ts";
import type { ExecFileImpl } from "../exec.ts";

/** Fixed nvidia-smi query (no shell, fixed args). Memory fields in MiB. */
export const NVIDIA_SMI_QUERY = [
  "--query-gpu=uuid,name,pci.bus_id,utilization.gpu,memory.used,memory.total",
  "--format=csv,noheader,nounits",
] as const;

/** Hard bounds for the bounded nvidia-smi probe. */
export const NVIDIA_SMI_BOUNDS = { timeoutMs: 5000, maxBuffer: 1024 * 1024 } as const;

/**
 * Internal probe result: a `GpuReading` plus the PCI bus ID from the query,
 * kept for identity verification on Windows (not part of the public
 * snapshot model).
 */
export interface NvidiaReading extends GpuReading {
  readonly pciBusId?: string;
}

// PCI bus ID as reported by nvidia-smi (`00000000:01:00.0`) or sysfs
// (`0000:01:00.0`): 4- or 8-digit domain, bus, device.function.
const BUS_ID_RE = /^[0-9a-fA-F]{4,8}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-9a-fA-F]$/;
const NA = "N/A";
const MIB = 1024 * 1024;

function parseUint(text: string): number | null {
  const match = text.trim().match(/^(\d+)$/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Parse `nvidia-smi --format=csv,noheader,nounits` output for the fixed
 * query (six comma-separated fields per GPU).
 *
 * `N/A` fields are omitted, never zero-filled. The memory pair is reported
 * only when both values are valid integers with total > 0 and used ≤ total;
 * activity is taken from `utilization.gpu` only and never computed from
 * memory. Rows without any usable field are dropped (no synthetic GPUs).
 */
export function parseNvidiaSmiCsv(text: string): NvidiaReading[] {
  const readings: NvidiaReading[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const fields = line.split(",").map((field) => field.trim());
    if (fields.length !== 6) continue;
    const [uuid, name, busId, utilization, memUsed, memTotal] = fields;

    let id: string | null = null;
    if (uuid !== "" && uuid !== NA) id = `nvidia:${uuid}`;
    else if (BUS_ID_RE.test(busId)) id = `nvidia:pci:${busId.toLowerCase()}`;
    if (id === null) continue;

    const hasName = name !== "" && name !== NA;
    const hasBusId = BUS_ID_RE.test(busId);
    const activity = parseUint(utilization);
    const clamped = activity === null ? null : clampPercent(activity);
    const usedMiB = parseUint(memUsed);
    const totalMiB = parseUint(memTotal);
    let memory: GpuReading["memory"];
    if (usedMiB !== null && totalMiB !== null) {
      const usedBytes = usedMiB * MIB;
      const totalBytes = totalMiB * MIB;
      if (
        totalBytes > 0 &&
        usedBytes <= totalBytes &&
        isByteCount(usedBytes) &&
        isByteCount(totalBytes)
      ) {
        memory = { usedBytes, totalBytes };
      }
    }

    // A row with no name, activity, or memory is "no useful reading".
    if (!hasName && clamped === null && memory === undefined) continue;

    readings.push({
      id,
      ...(hasName ? { name } : {}),
      ...(clamped !== null ? { activityPercent: clamped } : {}),
      ...(hasBusId ? { pciBusId: busId.toLowerCase() } : {}),
      ...(memory !== undefined ? { memory } : {}),
    });
  }
  return readings;
}

/** Run the fixed nvidia-smi query; [] when the CLI is absent or fails. */
export async function probeNvidiaSmi(
  execFile: ExecFileImpl,
  signal?: AbortSignal,
): Promise<NvidiaReading[]> {
  const result = await execFile("nvidia-smi", NVIDIA_SMI_QUERY, NVIDIA_SMI_BOUNDS, signal);
  if (!result.ok) return [];
  return parseNvidiaSmiCsv(result.stdout);
}
