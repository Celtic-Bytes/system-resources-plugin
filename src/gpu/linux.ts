// sysfs paths are POSIX on every host (it is a Linux kernel interface), so
// they must use `node:path/posix`: the platform `join` emits `\` on Windows.
import { join } from "node:path/posix";
import { clampPercent, type GpuReading } from "../metrics.ts";
import type { ExecFileImpl } from "../exec.ts";

/** Directory holding the DRM `cardN` entries and connectors. */
export const DRM_CLASS_DIR = "/sys/class/drm";

/** Read-only sysfs seam for the Linux DRM scan (tests inject fakes). */
export interface DrmSysfs {
  readonly readdir: (dir: string) => Promise<string[]>;
  /** Resolve the real (canonical) device path of a `cardN` entry. */
  readonly realPath: (path: string) => Promise<string>;
  readonly readFile: (path: string) => Promise<string>;
}

/**
 * Fixed `lspci` query for one slot's machine-readable record (pciutils, no
 * shell, fixed args). `-D` prints the full domain:bus:device.function slot
 * so the result can be matched against the uevent's `PCI_SLOT_NAME`.
 */
export const LSPCI_QUERY = (slot: string): readonly string[] => ["-D", "-vmm", "-s", slot];

/**
 * Hard bounds for the bounded lspci name lookup: a missing pciutils or a
 * hung probe must never hold up a GPU poll (the sampler's cadence is 6 s).
 */
export const LSPCI_BOUNDS = { timeoutMs: 1000, maxBuffer: 64 * 1024 } as const;

/**
 * A complete PCI address as sysfs `PCI_SLOT_NAME` reports it
 * (`dddd:bb:ss.f`), validated BEFORE any subprocess runs. A partial or
 * malformed value is never passed to lspci.
 */
const PCI_BDF_RE = /^[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-9a-fA-F]$/;

/**
 * One cached name lookup result (shared by the lspci and libdrm caches).
 * `name` is the descriptive device name, or `undefined` when no safe name
 * exists (lookup failed, source missing, or no unambiguous value); the
 * negative result is cached too, so an unavailable source is not re-probed
 * on every GPU poll. The short TTL bounds staleness across physical
 * changes; the cache is never kept forever.
 */
export interface LspciCacheEntry {
  readonly name: string | undefined;
  readonly expiresAt: number;
}

/** Per-slot lspci name cache (slot BDF -> entry). */
export type LspciNameCache = Map<string, LspciCacheEntry>;

/** Cached lookups are retried after this long (bounded staleness). */
export const LSPCI_CACHE_TTL_MS = 60_000;

/** The default per-slot name cache (module state; reset in tests). */
const defaultLspciNameCache: LspciNameCache = new Map();

/** Drop all cached lspci name lookups (test seam). */
export function resetLspciNameCache(): void {
  defaultLspciNameCache.clear();
}

// ---------------------------------------------------------------------------
// libdrm AMD ID registry: exact official product names, no subprocess
// ---------------------------------------------------------------------------

/**
 * Known locations of the libdrm AMD GPU ID registry: one row per
 * `device_id, revision_id, product_name` with the OFFICIAL exact product
 * name for a PCI device + revision. Tried in order; the first readable
 * file that yields an exact match wins. No hardcoded model map exists —
 * every name comes from this file.
 */
export const AMD_IDS_PATHS: readonly string[] = [
  "/usr/share/libdrm/amdgpu.ids",
  "/usr/local/share/libdrm/amdgpu.ids",
];

/** Cached libdrm lookups are retried after this long (bounded staleness). */
export const AMD_IDS_CACHE_TTL_MS = 60_000;

/** The default per-fingerprint libdrm cache (module state; reset in tests). */
const defaultAmdIdsNameCache: Map<string, LspciCacheEntry> = new Map();

/** Drop all cached libdrm name lookups (test seam). */
export function resetAmdIdsNameCache(): void {
  defaultAmdIdsNameCache.clear();
}

/**
 * Normalize a PCI id value (`0x1586` from sysfs, bare `1586`/`C3` from the
 * ids file) to bare lowercase hex, or `undefined` when it is not a hex id.
 */
function normalizeHexId(value: string): string | undefined {
  const trimmed = value.trim();
  const withPrefix = trimmed.match(/^0[xX]([0-9a-fA-F]{1,8})$/);
  if (withPrefix !== null) return withPrefix[1]!.toLowerCase();
  if (/^[0-9a-fA-F]{1,8}$/.test(trimmed)) return trimmed.toLowerCase();
  return undefined;
}

/**
 * Read one sysfs PCI id file (e.g. `device/vendor`, value `0x1002`) into
 * bare lowercase hex, or `undefined` when unreadable or malformed.
 */
async function readSysfsHexId(sysfs: DrmSysfs, path: string): Promise<string | undefined> {
  try {
    return normalizeHexId(await sysfs.readFile(path));
  } catch {
    return undefined;
  }
}

/** One parsed amdgpu.ids row: bare lowercase hex ids and the product name. */
export interface AmdIdsEntry {
  readonly device: string;
  readonly revision: string;
  readonly name: string;
}

/**
 * Parse the amdgpu.ids registry. Documented syntax (the file's own header):
 * `device_id,\trevision_id,\tproduct_name` — a single tab after each comma.
 * Comment lines (`#`), blank lines, the version line, and any malformed row
 * are skipped defensively; only well-formed rows are returned.
 */
export function parseAmdIds(text: string): AmdIdsEntry[] {
  const entries: AmdIdsEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = line.match(/^([0-9a-fA-F]{1,4}),\t([0-9a-fA-F]{1,4}),\t(.+)$/);
    if (match === null) continue;
    const name = (match[3] ?? "").trim();
    if (name === "") continue;
    entries.push({
      device: (match[1] ?? "").toLowerCase(),
      revision: (match[2] ?? "").toLowerCase(),
      name,
    });
  }
  return entries;
}

/**
 * Cosmetically trim the exact generic AMD marketing wrapper: the literal
 * `AMD ` prefix plus the literal ` Graphics` suffix, and only when the core
 * starts with `Radeon` (`AMD Radeon 8060S Graphics` → `Radeon 8060S`).
 * Everything else — other vendors, other AMD families, partial wrappers,
 * bare names — passes through untouched: the real SKU is never reworded and
 * no app-level string is ever invented.
 */
export function trimCosmeticAmdName(name: string): string {
  if (!name.startsWith("AMD ") || !name.endsWith(" Graphics")) return name;
  const core = name.slice("AMD ".length, -" Graphics".length).trim();
  if (core === "" || !core.startsWith("Radeon")) return name;
  return core;
}

/**
 * The exact product name for one PCI device + revision from amdgpu.ids
 * text, or `undefined` when no unambiguous exact row exists. The match is
 * case-insensitive and exact on BOTH hex fields (the revision matters: one
 * device id can cover several revisions with different product names, e.g.
 * `1586`/`C3` = Radeon 8060S vs `1586`/`C2` = Radeon 8050S — the variant is
 * never inferred from the device id or from a name's first token).
 * Identical duplicate rows collapse; CONFLICTING names for the same pair
 * decline (ambiguity is never resolved by picking one).
 */
export function matchAmdIdsName(
  text: string,
  deviceHex: string,
  revisionHex: string,
): string | undefined {
  const device = normalizeHexId(deviceHex);
  const revision = normalizeHexId(revisionHex);
  if (device === undefined || revision === undefined) return undefined;
  let matched: string | undefined;
  for (const entry of parseAmdIds(text)) {
    if (entry.device !== device || entry.revision !== revision) continue;
    if (matched !== undefined && matched !== entry.name) return undefined; // conflict
    matched = entry.name;
  }
  return matched === undefined ? undefined : trimCosmeticAmdName(matched);
}

/** Injectable options for one {@link probeAmdDrm} pass. */
export interface AmdProbeOptions {
  /**
   * Bounded exec seam for the optional lspci name lookup. Without it (or
   * without a validated slot) no name lookup runs and readings stay
   * nameless — the activity data never depends on the lookup.
   */
  readonly execFile?: ExecFileImpl;
  /** Abort signal forwarded to the lspci lookup. */
  readonly signal?: AbortSignal;
  /** Per-slot short-TTL name cache; defaults to the module-level cache. */
  readonly nameCache?: LspciNameCache;
  /**
   * Per-fingerprint short-TTL libdrm name cache; defaults to the
   * module-level cache. Separate from the lspci cache: the keys differ
   * (slot vs slot + PCI fingerprint).
   */
  readonly amdIdsCache?: Map<string, LspciCacheEntry>;
  /** Clock for cache expiry (tests may inject; default `Date.now`). */
  readonly now?: () => number;
}

/** Parse `DRIVER=` and `PCI_SLOT_NAME=` from a sysfs `uevent` file. */
export function parseUevent(text: string): { driver?: string; pciSlotName?: string } {
  const out: { driver?: string; pciSlotName?: string } = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("DRIVER=")) out.driver = line.slice("DRIVER=".length).trim();
    else if (line.startsWith("PCI_SLOT_NAME="))
      out.pciSlotName = line.slice("PCI_SLOT_NAME=".length).trim();
  }
  return out;
}

/**
 * Parse `lspci -vmm` output: records separated by blank lines, each line a
 * `Key:<tab>Value` pair (the first colon separates; lspci keys never
 * contain colons). Lines without a colon are ignored defensively.
 */
export function parseLspciVmm(text: string): Array<Record<string, string>> {
  const records: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      if (current !== null) {
        records.push(current);
        current = null;
      }
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue; // no key: ignore defensively
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    current ??= {};
    current[key] = value;
  }
  if (current !== null) records.push(current);
  return records;
}

/**
 * A descriptive `Device:` value is required. Rejected: empty values, the
 * pci.ids-less placeholder form lspci prints for devices it cannot name
 * (`Device 1586`, `Device 1002:1586`), `unknown`, and slash-separated
 * variant lists (e.g. an APU whose lspci record enumerates several Radeon
 * SKUs — picking one variant would be a guess, so the name is omitted and
 * the exact libdrm registry lookup runs instead). A concrete single name
 * is kept, cosmetically trimmed only for the exact generic AMD wrapper.
 */
function descriptiveLspciDeviceName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^Device(\s+[0-9a-fA-F]{4}(:[0-9a-fA-F]{4})?)?$/i.test(trimmed)) return undefined;
  if (trimmed.toLowerCase() === "unknown") return undefined;
  if (trimmed.includes(" / ")) return undefined; // variant list: ambiguous, never a guess
  return trimCosmeticAmdName(trimmed);
}

/**
 * Extract the descriptive device name for `slot` from `lspci -vmm` output.
 * Exactly one record must carry a matching `Slot:` (case-insensitive);
 * zero matches or duplicates are ambiguous and yield no name. A name is
 * returned only when that record also carries a descriptive `Device:`.
 */
export function parseLspciSlotName(text: string, slot: string): string | undefined {
  const matches = parseLspciVmm(text).filter(
    (record) => (record["Slot"] ?? "").toLowerCase() === slot.toLowerCase(),
  );
  if (matches.length !== 1) return undefined;
  return descriptiveLspciDeviceName(matches[0]["Device"]);
}

/**
 * Resolve one slot's descriptive name via a bounded, no-shell
 * `lspci -D -vmm -s <slot>` probe, with a short-TTL per-slot cache
 * (negative results included). Any failure — lspci missing, timeout,
 * abort, malformed output, no descriptive `Device:` — yields `undefined`:
 * the GPU reading keeps its activity and simply stays nameless. A PCI
 * address is never a name, and no name is ever guessed.
 */
async function lspciNameForSlot(
  slot: string,
  execFile: ExecFileImpl,
  signal: AbortSignal | undefined,
  cache: LspciNameCache,
  now: () => number,
): Promise<string | undefined> {
  const cached = cache.get(slot);
  if (cached !== undefined && cached.expiresAt > now()) return cached.name;
  // An already-aborted probe is not attempted and not cached: a stopped
  // sampler must not hide the name for the TTL on its next start.
  if (signal?.aborted) return undefined;
  const result = await execFile("lspci", LSPCI_QUERY(slot), LSPCI_BOUNDS, signal);
  if (!result.ok && result.reason === "aborted") return undefined; // stopped mid-probe
  const name = result.ok ? parseLspciSlotName(result.stdout, slot) : undefined;
  cache.set(slot, { name, expiresAt: now() + LSPCI_CACHE_TTL_MS });
  return name;
}

/** The PCI vendor id of AMD GPUs (sysfs `vendor`, normalized form). */
const AMD_VENDOR_ID = "1002";

/** One discovered card: its reading plus everything a name lookup can use. */
interface AmdCardCandidate {
  readonly reading: GpuReading;
  /** Validated PCI BDF from this card's uevent, when lookup is possible. */
  readonly slot: string | undefined;
  /** Normalized (bare lowercase hex) sysfs PCI ids for the exact lookup. */
  readonly vendor: string | undefined;
  readonly device: string | undefined;
  readonly revision: string | undefined;
}

/**
 * Resolve the exact AMD product name for one card from the libdrm registry
 * (sysfs + file reads only, NO subprocess). Requires a full AMD PCI
 * fingerprint (vendor `0x1002` + device + revision); tries each known ids
 * location in order and matches device + revision exactly (see
 * {@link matchAmdIdsName}). Cached per slot + fingerprint with a short TTL,
 * negative results included; an aborted probe is skipped and never cached.
 * Returns `undefined` when the registry is unavailable or yields no
 * unambiguous exact name — the caller then falls back to lspci.
 */
async function amdIdsNameForCard(
  candidate: AmdCardCandidate,
  sysfs: DrmSysfs,
  signal: AbortSignal | undefined,
  cache: Map<string, LspciCacheEntry>,
  now: () => number,
): Promise<string | undefined> {
  if (
    candidate.vendor !== AMD_VENDOR_ID ||
    candidate.device === undefined ||
    candidate.revision === undefined
  ) {
    return undefined; // no exact AMD fingerprint: the registry cannot apply
  }
  const key = `${candidate.slot ?? "-"}|${candidate.vendor}:${candidate.device}:${candidate.revision}`;
  const cached = cache.get(key);
  if (cached !== undefined && cached.expiresAt > now()) return cached.name;
  // An already-aborted probe is not attempted and not cached.
  if (signal?.aborted) return undefined;
  let name: string | undefined;
  for (const path of AMD_IDS_PATHS) {
    let text: string;
    try {
      text = await sysfs.readFile(path);
    } catch {
      continue; // this location has no registry; try the next
    }
    name = matchAmdIdsName(text, `0x${candidate.device}`, `0x${candidate.revision}`);
    if (name !== undefined) break;
  }
  // Aborted mid-read: never cache, so a restart is not blocked for the TTL.
  if (signal?.aborted) return undefined;
  cache.set(key, { name, expiresAt: now() + AMD_IDS_CACHE_TTL_MS });
  return name;
}

/**
 * Resolve one card's display name, in order of trust:
 * 1. the exact official name from the libdrm AMD ID registry (no
 *    subprocess; exact device + revision match, ambiguity declines);
 * 2. the bounded lspci fallback, but ONLY for an unambiguous concrete name
 *    (slash-separated variant lists and placeholders are rejected there).
 * Any failure at either step yields `undefined`: the reading keeps its
 * activity and simply stays nameless. A name lookup never suppresses or
 * delays the activity data.
 */
async function gpuNameForCandidate(
  candidate: AmdCardCandidate,
  sysfs: DrmSysfs,
  options: AmdProbeOptions,
  lspciCache: LspciNameCache,
  amdIdsCache: Map<string, LspciCacheEntry>,
  now: () => number,
): Promise<string | undefined> {
  const exact = await amdIdsNameForCard(candidate, sysfs, options.signal, amdIdsCache, now);
  if (exact !== undefined) return exact;
  return candidate.slot !== undefined && options.execFile !== undefined
    ? lspciNameForSlot(candidate.slot, options.execFile, options.signal, lspciCache, now)
    : undefined;
}

/**
 * Scan DRM `cardN` entries for AMD GPUs with a safe activity reading.
 *
 * Rules (data integrity first):
 * - Only `cardN` device entries are considered (connectors like
 *   `card0-DVI-I-1` and `renderD*` are ignored); distinct physical cards are
 *   deduplicated by their resolved real device path.
 * - Only `amdgpu` cards with a valid `gpu_busy_percent` yield a reading;
 *   `evdi` (virtual) and any other driver without a safe activity source are
 *   skipped — no synthetic rows, and system-wide Intel usage is never
 *   inferred from per-client DRM fdinfo. The counter must contain a
 *   non-empty numeric value: an empty file would otherwise parse to 0 via
 *   `Number("")` and fabricate a valid-looking zero.
 * - `mem_info_vram_total` is deliberately NOT reported: its existence does
 *   not establish dedicated VRAM backing (APUs expose small VRAM counters
 *   plus a large GTT), so dedicated AMD VRAM is omitted when unverified.
 * - The name comes from the exact official libdrm AMD ID registry FIRST
 *   (sysfs + file reads only, exact device + revision match), and only
 *   when that yields nothing from a bounded lspci lookup of the card's own
 *   validated `PCI_SLOT_NAME` — and even there only an unambiguous
 *   concrete name is accepted (the sysfs label itself is a PCI address,
 *   never a name). When both lookups fail or are ambiguous, the reading is
 *   kept with its activity and no name — a name lookup can never suppress
 *   or delay the activity data.
 * - Device identity (and deduplication) comes from the resolved real
 *   device path; the id never changes with the name lookup.
 */
export async function probeAmdDrm(
  sysfs: DrmSysfs,
  options: AmdProbeOptions = {},
): Promise<GpuReading[]> {
  let entries: string[];
  try {
    entries = await sysfs.readdir(DRM_CLASS_DIR);
  } catch {
    return [];
  }

  const candidates: AmdCardCandidate[] = [];
  const seenDevices = new Set<string>();
  for (const entry of [...entries].sort()) {
    if (!/^card\d+$/.test(entry)) continue;

    let devicePath: string;
    try {
      devicePath = await sysfs.realPath(join(DRM_CLASS_DIR, entry));
    } catch {
      continue;
    }
    if (seenDevices.has(devicePath)) continue; // same physical device, twice
    seenDevices.add(devicePath);

    let ueventText: string;
    try {
      ueventText = await sysfs.readFile(join(DRM_CLASS_DIR, entry, "device", "uevent"));
    } catch {
      continue;
    }
    const info = parseUevent(ueventText);
    if (info.driver !== "amdgpu") continue;

    let busy: number | null = null;
    try {
      const text = await sysfs.readFile(join(DRM_CLASS_DIR, entry, "device", "gpu_busy_percent"));
      const trimmed = text.trim();
      // A non-empty numeric value is required: `Number("")` would fabricate
      // a valid-looking 0 out of an empty counter file.
      if (trimmed !== "") {
        const value = Number(trimmed);
        if (Number.isFinite(value)) busy = clampPercent(value);
      }
    } catch {
      // Unreadable counter: keep busy = null (no useful reading).
    }
    if (busy === null) continue; // no useful reading: omit, never fabricate

    // Validate the slot BEFORE any subprocess: a partial or malformed BDF
    // is never passed to lspci.
    const slot =
      info.pciSlotName !== undefined && PCI_BDF_RE.test(info.pciSlotName)
        ? info.pciSlotName
        : undefined;
    // PCI fingerprint for the exact libdrm registry lookup (sysfs reads
    // only, no subprocess). Any unreadable or malformed field simply
    // disables the exact lookup for this card.
    const vendor = await readSysfsHexId(sysfs, join(DRM_CLASS_DIR, entry, "device", "vendor"));
    const deviceId = await readSysfsHexId(sysfs, join(DRM_CLASS_DIR, entry, "device", "device"));
    const revision = await readSysfsHexId(sysfs, join(DRM_CLASS_DIR, entry, "device", "revision"));
    candidates.push({
      reading: {
        id: `amdgpu:${devicePath}`,
        activityPercent: busy,
      },
      slot,
      vendor,
      device: deviceId,
      revision,
    });
  }

  if (candidates.length === 0) return [];

  // One name resolution per discovered physical card, in parallel: exact
  // libdrm registry first (no subprocess), bounded lspci fallback only for
  // an unambiguous concrete name. The caches suppress repeats within their
  // TTL. Readings are finalized after the lookups settle, so a lookup
  // failure keeps the reading (activity intact, no name) instead of
  // suppressing it.
  const lspciCache = options.nameCache ?? defaultLspciNameCache;
  const amdIdsCache = options.amdIdsCache ?? defaultAmdIdsNameCache;
  const now = options.now ?? Date.now;
  const names = await Promise.all(
    candidates.map((candidate) =>
      gpuNameForCandidate(candidate, sysfs, options, lspciCache, amdIdsCache, now),
    ),
  );
  return candidates.map((candidate, index) => {
    const name = names[index];
    return name === undefined ? candidate.reading : { ...candidate.reading, name };
  });
}
