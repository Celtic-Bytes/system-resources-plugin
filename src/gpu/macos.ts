import { clampPercent, type GpuReading } from "../metrics.ts";
import type { ExecFileImpl } from "../exec.ts";

/**
 * Fixed `ioreg` query: list IOAccelerator nodes with full properties
 * (`-l`), no line wrapping (`-w0`, required for safe parsing), recursive
 * (`-r`), class-filtered (`-c IOAccelerator`).
 */
export const IOREG_COMMAND: readonly string[] = ["-l", "-w0", "-r", "-c", "IOAccelerator"];

/** Hard bounds for the bounded ioreg probe. */
export const IOREG_BOUNDS = { timeoutMs: 5000, maxBuffer: 256 * 1024 } as const;

/** Node header line, e.g. `+-o IOAccelerator@f7000000 <class ...>`. */
const NODE_HEADER_RE = /^\s*\+-o (\S+)/;
/** IORegistry entry id inside the node header (`id 0x12ab...`). */
const ENTRY_ID_RE = /id (0x[0-9a-fA-F]+)/;
/**
 * The explicit, numeric utilization key inside PerformanceStatistics.
 * ioreg's flattened plist dicts terminate entries with `;` (`,` tolerated
 * defensively); the value must be a bare non-negative number.
 */
const DEVICE_UTILIZATION_RE = /"Device Utilization %"\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*(?:[;,}]|$)/;
/**
 * The node's own `"model"` property line (exact key, anchored at the line
 * start so a sibling/ancestor key or a value that merely contains `model`
 * never matches). The value is either a quoted string or a hex data blob.
 */
const MODEL_LINE_RE = /^\s*"model"\s*=\s*(.*)$/m;
/** Quoted string value: `"Radeon Pro 5500M"` (a flattened-plist entry
 * terminator `;`/`,`/`}` may follow). */
const MODEL_QUOTED_RE = /^"([^"]*)"\s*[;,}]?$/;
/** Hex data blob value: `<4170706c65204d33>` (ioreg prints non-text-safe
 * strings as hex; an entry terminator may follow). */
const MODEL_HEX_RE = /^<([0-9a-fA-F\s]*)>\s*[;,}]?$/;

interface NodeBlock {
  readonly header: string;
  readonly body: string;
}

/** Split `ioreg -l` output into node blocks (a block ends at the next header). */
function splitNodeBlocks(text: string): NodeBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: NodeBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const match = lines[i].match(NODE_HEADER_RE);
    if (match === null) {
      i += 1;
      continue;
    }
    const header = lines[i];
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && NODE_HEADER_RE.test(lines[j]) === false) {
      body.push(lines[j]);
      j += 1;
    }
    blocks.push({ header, body: body.join("\n") });
    i = j;
  }
  return blocks;
}

/**
 * Reject generic or bogus model values: empty (after trimming), the literal
 * `unknown`, or anything containing control characters (a hex blob that is
 * not really text). Trailing NUL padding is stripped first — some drivers
 * pad the model string.
 */
function sanitizeModelText(value: string): string | undefined {
  const trimmed = value.replace(/\0+$/, "").trim();
  if (trimmed === "") return undefined;
  if (/^unknown$/i.test(trimmed)) return undefined;
  if (/\p{Cc}/u.test(trimmed)) return undefined; // control chars: not text
  return trimmed;
}

/**
 * Read the node's OWN `"model"` property, if present and safely
 * interpretable: a quoted string or a printable UTF-8 hex blob, with
 * trailing NUL padding stripped and generic/bogus values rejected. Quoted
 * values containing backslash escapes are rejected (no safe unescaping).
 * The exact key is matched inside the node block only — a model is never
 * inferred from an ancestor, a sibling node, or the enumeration order.
 */
function parseNodeModel(body: string): string | undefined {
  const line = body.match(MODEL_LINE_RE);
  if (line === null) return undefined;
  const value = (line[1] ?? "").trim();
  let decoded: string | undefined;
  const quoted = value.match(MODEL_QUOTED_RE);
  if (quoted !== null) {
    decoded = quoted[1];
    if (decoded.includes("\\")) return undefined; // escapes: not safely interpretable
  } else {
    const hex = value.match(MODEL_HEX_RE);
    if (hex === null) return undefined; // neither a string nor a blob
    const digits = (hex[1] ?? "").replace(/\s+/g, "");
    if (digits === "" || digits.length % 2 !== 0) return undefined; // malformed blob
    decoded = Buffer.from(digits, "hex").toString("utf8");
    // Invalid UTF-8 decodes to U+FFFD replacement chars: not text.
    if (decoded.includes("\uFFFD")) return undefined;
  }
  return sanitizeModelText(decoded);
}

/**
 * Extract a GPU reading from one IOAccelerator block.
 *
 * Rules:
 * - at most one record per independently observed IOAccelerator node; the
 *   identity is the IORegistry entry id from the header (occurrence index
 *   only as a last resort);
 * - activity is read ONLY from an explicit numeric `"Device Utilization %"`
 *   value inside PerformanceStatistics; when the key is absent or not a
 *   safe number, the reading is omitted — activity is never invented and
 *   process/overall memory is never parsed as VRAM;
 * - the name is read ONLY from the node's own `"model"` property when it is
 *   present and safely interpretable (see {@link parseNodeModel}); nodes
 *   without a usable model are reported activity-only, never with an
 *   inferred name;
 * - no memory field is ever reported from ioreg.
 */
export function parseIoregAccelerators(text: string): GpuReading[] {
  const blocks = splitNodeBlocks(text);
  const readings: GpuReading[] = [];
  let occurrence = 0;
  for (const block of blocks) {
    const headerClass = block.header.match(NODE_HEADER_RE)?.[1] ?? "";
    if (!headerClass.startsWith("IOAccelerator")) continue;
    occurrence += 1;

    if (!block.body.includes('"PerformanceStatistics"')) continue; // not safely interpretable

    const utilizationMatch = block.body.match(DEVICE_UTILIZATION_RE);
    if (utilizationMatch === null) continue; // key absent: omit, never invent
    const value = Number(utilizationMatch[1]);
    const activity = Number.isFinite(value) ? clampPercent(value) : null;
    if (activity === null) continue;

    const entryId = block.header.match(ENTRY_ID_RE)?.[1]?.toLowerCase();
    const id =
      entryId === undefined
        ? `macos:ioaccelerator:${occurrence}`
        : `macos:ioaccelerator:${entryId}`;
    const name = parseNodeModel(block.body);
    readings.push({
      id,
      activityPercent: activity,
      ...(name !== undefined ? { name } : {}),
    });
  }
  return readings;
}

/**
 * Probe macOS GPUs via ioreg (read-only, bounded, best effort). Returns []
 * when ioreg is unavailable, the output cannot be safely interpreted, or no
 * IOAccelerator exposes the explicit utilization key (e.g. Apple silicon,
 * VM, headless, unsupported driver) — unsupported fields are suppressed
 * rather than fabricated. A reading carries a name only when the node's
 * own `"model"` property is present and safely interpretable; otherwise it
 * stays activity-only (no `system_profiler` fallback is attempted).
 */
export async function probeMacosGpus(
  execFile: ExecFileImpl,
  signal?: AbortSignal,
): Promise<GpuReading[]> {
  const result = await execFile("ioreg", IOREG_COMMAND, IOREG_BOUNDS, signal);
  if (!result.ok) return [];
  return parseIoregAccelerators(result.stdout);
}
