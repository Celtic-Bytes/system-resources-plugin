/**
 * Pure presentation/view-model for the system-resources TUI (A2 sidebar +
 * B1 compact line). No I/O, no Solid: takes a {@link SystemResourcesSnapshot}
 * plus a localizer and produces display-ready sidebar blocks and compact
 * tokens.
 *
 * Display rules (binding, from the approved A2/B1 demo):
 * - Percentages are rounded to integers 0–100; the SAME rounded value drives
 *   the severity bins (<50 success, 50–79 warning, >=80 error), the
 *   percentage text, and the bar fill. RAM/SWAP percentages round through
 *   one decimal first (demo `pctRound`) to avoid float artifacts.
 * - Missing fields vanish: no placeholders, no invented zeros or hardware.
 *   A valid numeric zero is displayed.
 * - Sidebar: two contiguous rows per metric (three only in the exceptional
 *   narrow-width fallback). A heading row — the bold invariant label plus
 *   its optional heading content: the CPU model name, the RAM/SWAP used/total
 *   GiB amount (while it fits beside the label; at exceptional widths the
 *   FULL amount moves to its own row, never clipped mid-number), or bold
 *   "GPU i" plus the sanitized name with the used–total GiB VRAM
 *   right-aligned on the same row — and a bar row: the 20-cell vertically
 *   centered `▪` segment bar at the left with the right-aligned
 *   severity-colored percentage (explicit space before %), the percentage
 *   reserving `pctText.length + 1` cells so the bar shrinks and is dropped
 *   (never wrapped) when no cell is left. Heading fit priority: the label
 *   and the full numeric values come first — a name gets only the leftover
 *   budget and is omitted when no meaningful room remains (a bare "…"
 *   carries no information). GPU VRAM is never dropped at a narrow width:
 *   when the heading cannot hold the index plus the full VRAM amount, the
 *   index is kept, the name yields, and the FULL VRAM string renders on its
 *   own row — after the bar row when activity exists (so heading and bar
 *   stay adjacent), directly below the heading otherwise. GPU blocks come
 *   in deterministic snapshot order; a memory-only GPU has its heading only
 *   (no empty bar row), and activity is never derived from memory figures.
 *   One cell separates metric groups (more negative space below each bar
 *   than above); none separates a heading from its bar.
 * - Compact line: atomic tokens "CPU 42%", "RAM 61%", "GPU 0 55%", "SWAP
 *   12%" (NO space before %, no GPU name, no units), CPU/RAM first, then
 *   GPUs with activity, then SWAP last — all in deterministic order. Prefix
 *   fitting by terminal cells drops complete trailing tokens only (SWAP,
 *   being last, is the first omitted when space runs out) — never a newline
 *   or a partial token.
 * - Truncation is grapheme-safe (Intl.Segmenter with a conservative
 *   cell-width estimate): surrogate pairs and combining sequences are never
 *   split, and a cut never leaves a fragment of a number.
 * - All text comes from catalogs or safe normalized values; no raw ANSI.
 */
import { clampPercent, type SystemResourcesSnapshot } from "./metrics.ts";
import type { Localizer } from "./i18n.ts";

/** Bar width in terminal cells (demo layout: 20). */
export const BAR_CELLS = 20;

/** Minimum cells a heading name needs for its elided form to be meaningful:
 * two cells render one character plus the ellipsis (a bare "…" carries no
 * information). Below that the name is omitted entirely — the label and the
 * full numeric values always keep their place first. */
const MIN_NAME_CELLS = 2;

/** Severity of a metric, driving the theme feedback color. */
export type Severity = "success" | "warning" | "error";

/** Classify a percentage into its severity bin on the rounded integer:
 * <50 success, 50–79 warning, >=80 error (edges included, as in the demo). */
export function severityFor(pct: number): Severity {
  const r = Math.round(pct);
  if (r >= 80) return "error";
  if (r >= 50) return "warning";
  return "success";
}

/** Round a percentage to its displayed integer, clamped to 0–100. */
export function roundPercent(pct: number): number {
  const clamped = Math.max(0, Math.min(100, pct));
  return Math.round(clamped);
}

/** Percentage of used/total bytes, rounded through one decimal first (demo
 * `pctRound`) so values like 18.4/32 show 58, not 57. Assumes a valid,
 * positive total. */
export function pctFromBytes(usedBytes: number, totalBytes: number): number {
  const raw = (usedBytes / totalBytes) * 100;
  return Math.round(Number.parseFloat(raw.toFixed(1)));
}

/** A used/total byte amount (the structural shape shared by the RAM and
 * swap readings). */
export interface ByteAmount {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/** True when a used/total byte reading is displayable (usable positive
 * total, used within total). The samplers already guarantee this; the view
 * re-checks so a malformed snapshot can never render a false gauge. */
function amountIsDisplayable(reading: ByteAmount | undefined): reading is ByteAmount {
  return (
    reading !== undefined &&
    Number.isSafeInteger(reading.totalBytes) &&
    reading.totalBytes > 0 &&
    Number.isSafeInteger(reading.usedBytes) &&
    reading.usedBytes >= 0 &&
    reading.usedBytes <= reading.totalBytes
  );
}

/** Heading amount placement for a RAM/SWAP reading: the FULL amount string
 * (locale decimal, never clipped mid-number) always accompanies a
 * displayable reading. It stays on the heading row beside the label while
 * the row fits it (`label + gap + amount`); at exceptional widths it moves
 * to its own row (`amountOnOwnRow`) — the label keeps the heading and the
 * numeric value is never dropped. An unmeasured sidebar keeps it on the
 * heading row. */
function amountFields(
  reading: ByteAmount,
  labelLength: number,
  width: number | undefined,
  localizer: Localizer,
): { amount: string; amountOnOwnRow?: true } {
  const amount = `${localizer.formatGiB(reading.usedBytes)}/${localizer.formatGiB(reading.totalBytes)} GiB`;
  const measured = width !== undefined && Number.isFinite(width);
  const fits = !measured || labelLength + 1 + amount.length <= Math.floor(width as number);
  return fits ? { amount } : { amount, amountOnOwnRow: true };
}

/** True when a GPU memory reading establishes dedicated VRAM (usable
 * totals, used within total). */
function vramIsDisplayable(gpu: {
  readonly memory?: { readonly usedBytes: number; readonly totalBytes: number };
}): boolean {
  const m = gpu.memory;
  return (
    m !== undefined &&
    Number.isSafeInteger(m.totalBytes) &&
    m.totalBytes > 0 &&
    Number.isSafeInteger(m.usedBytes) &&
    m.usedBytes >= 0 &&
    m.usedBytes <= m.totalBytes
  );
}

/** Strip terminal control characters from driver-provided strings and
 * collapse whitespace, so a GPU name can never carry escape sequences or
 * stray newlines: complete ANSI CSI sequences (both ESC and C1 ESC) are
 * removed as units — dropping only the ESC byte would leave visible
 * parameter text like "[31m" — then any remaining C0/C1/DEL bytes, with tab
 * becoming a space. */
export function sanitizeName(raw: string): string {
  return (
    raw
      // eslint-disable-next-line no-control-regex -- control characters are the target of this sanitizer
      .replace(/[\u001b\u009b]\[[0-9;?]*[A-Za-z]/g, "")
      // eslint-disable-next-line no-control-regex -- control characters are the target of this sanitizer
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
      .replace(/\t/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** Truncate to at most `width` CELLS, replacing the tail with an ellipsis
 * when cut (the ellipsis itself is one cell). Returns "" when width < 1.
 *
 * Grapheme-safe (Intl.Segmenter, no extra runtime dependency): surrogate
 * pairs, ZWJ sequences, and combining marks are never split, and each
 * grapheme gets a conservative cell width (a wide CJK/emoji grapheme counts
 * as two cells, a pure combining/format cluster as none) so the result never
 * overflows the budget. A cut never leaves a fragment of a number: when the
 * boundary falls inside a digit run, the trailing digits are dropped with
 * the ellipsis rather than shown half-formed. */
export function truncateToWidth(text: string, width: number): string {
  if (!Number.isFinite(width) || width < 1) return "";
  const parts = graphemes(text);
  const widths = parts.map(graphemeCellWidth);
  const total = widths.reduce((sum, w) => sum + w, 0);
  if (total <= width) return text;
  // One cell is reserved for the ellipsis; keep whole graphemes only.
  const budget = width - 1;
  let used = 0;
  let end = 0;
  while (end < parts.length && used + widths[end] <= budget) {
    used += widths[end] as number;
    end += 1;
  }
  // Never leave a number fragment: if the cut falls inside a digit run,
  // drop the trailing digit graphemes (the ellipsis alone carries no number).
  while (end > 0 && startsWithDigit(parts[end] ?? "") && endsWithDigit(parts[end - 1] ?? "")) {
    end -= 1;
  }
  return `${parts.slice(0, end).join("").trimEnd()}…`;
}

/** Lazily created grapheme segmenter (Intl is built into the runtime; no
 * extra dependency). Graphemes are the units a terminal renders as one
 * glyph run: they keep surrogate pairs, ZWJ sequences, and base + combining
 * marks together. */
let segmenter: Intl.Segmenter | undefined;
function graphemes(text: string): string[] {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return [...segmenter.segment(text)].map((part) => part.segment);
}

/** Code point ranges rendered two cells wide in common terminals (CJK,
 * kana, Hangul, Yi, fullwidth forms, emoji). Conservative: only unambiguous
 * wide blocks are listed; anything else counts as one cell. */
const WIDE_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], // Hangul Jamo (consonants)
  [0x2e80, 0x303e], // CJK radicals, Kangxi radicals, CJK symbols
  [0x3041, 0x33ff], // kana, Bopomofo, Hangul compatibility, CJK compatibility
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa000, 0xa4cf], // Yi syllables and radicals
  [0xa960, 0xa97f], // Hangul Jamo extended-A
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe30, 0xfe6f], // CJK compatibility forms
  [0xff00, 0xff60], // fullwidth forms
  [0xffe0, 0xffe6], // fullwidth signs
  [0x2600, 0x27bf], // misc symbols and dingbats (emoji-presentation block)
  [0x1f300, 0x1f64f], // pictographs, emoticons
  [0x1f680, 0x1f6ff], // transport and map
  [0x1f900, 0x1f9ff], // supplemental symbols and pictographs
  [0x1fa70, 0x1faff], // symbols and pictographs extended-A
];

function isWideCodePoint(cp: number): boolean {
  return WIDE_CODE_POINT_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

/** Combining marks and format characters (ZWJ, variation selectors) modify
 * the preceding glyph and occupy no cell of their own. */
const ZERO_WIDTH_RE = /[\p{M}\p{Cf}]/u;

/** Conservative cell width of one grapheme cluster: the widest visible code
 * point in it (2 for a wide base, 1 otherwise); a cluster without visible
 * code points is zero-width. */
function graphemeCellWidth(cluster: string): number {
  let max = 0;
  for (const cp of cluster) {
    if (ZERO_WIDTH_RE.test(cp)) continue;
    max = Math.max(max, isWideCodePoint(cp.codePointAt(0) ?? 0) ? 2 : 1);
  }
  return max;
}

/** True when the grapheme's first code point is a decimal digit (a number
 * fragment boundary). */
function startsWithDigit(grapheme: string): boolean {
  return /\p{Nd}/u.test([...grapheme][0] ?? "");
}

/** True when the grapheme's LAST code point is a decimal digit: a kept run
 * that ends this way would be a split number if the next grapheme is also a
 * digit. (Trailing zero-width modifiers do not count as the digit.) */
function endsWithDigit(grapheme: string): boolean {
  const cps = [...grapheme];
  while (cps.length > 0 && ZERO_WIDTH_RE.test(cps[cps.length - 1] as string)) {
    cps.pop();
  }
  return /\p{Nd}/u.test(cps[cps.length - 1] ?? "");
}

/** Heading name that fits: sanitized, truncated to the leftover budget
 * (label + one gap + name), or omitted when fewer than
 * {@link MIN_NAME_CELLS} cells remain — the label always keeps its place and
 * only the name is ever truncated. An unmeasured sidebar keeps the full
 * name. */
function fitHeadingName(
  raw: string,
  labelLength: number,
  width: number | undefined,
): string | undefined {
  const name = sanitizeName(raw);
  if (name === "") return undefined;
  if (width === undefined || !Number.isFinite(width)) return name;
  const budget = Math.floor(width) - labelLength - 1;
  if (budget < MIN_NAME_CELLS) return undefined;
  return truncateToWidth(name, budget);
}

/** One segment bar: `filled` vertically centered `▪` cells in the severity
 * color plus `empty` subdued cells (same glyph, faint), 20 cells wide by
 * default, shrunk to fit a narrower sidebar — never a second row. `{filled:
 * 0, empty: 0}` is the dropped bar: the row's percentage left no cell for
 * it, so only the percentage renders. */
export interface BarView {
  readonly filled: number;
  readonly empty: number;
}

/** Cells left for the bar on a row that also right-aligns a `pctText`-long
 * percentage with at least one separating cell: the bar shrinks to what is
 * left and drops to 0 cells when the percentage leaves none. An unmeasured
 * sidebar keeps the full 20-cell demo width. */
function barCellsForRow(width: number | undefined, pctTextLength: number): number {
  if (width === undefined || !Number.isFinite(width)) return BAR_CELLS;
  return Math.max(0, Math.min(BAR_CELLS, Math.floor(width) - pctTextLength - 1));
}

/** Build a bar for a (possibly unrounded) percentage at `cells` width. A
 * non-positive `cells` drops the bar (`{filled: 0, empty: 0}`). */
export function buildBar(pct: number, cells: number = BAR_CELLS): BarView {
  const total = Math.max(0, Math.min(BAR_CELLS, Math.floor(cells)));
  if (total === 0) return { filled: 0, empty: 0 };
  const rounded = roundPercent(pct);
  const filled = Math.round((rounded / 100) * total);
  return { filled, empty: total - filled };
}

/** One CPU, RAM, or SWAP sidebar block: a heading row (label + optional
 * heading content) plus a bar row. */
export interface MetricBlock {
  /** Invariant technical abbreviation: "CPU", "RAM", or "SWAP". */
  readonly label: string;
  /** CPU only: the observed model name, truncated to the heading's leftover
   * budget. Absent when the source provides no name or no meaningful room
   * remains at the measured width. */
  readonly name?: string;
  /** Rounded 0–100 percentage driving severity and bar. */
  readonly pct: number;
  /** Sidebar-style percentage text with an explicit space before %. */
  readonly pctText: string;
  readonly severity: Severity;
  readonly bar: BarView;
  /** RAM/SWAP: "12.5/16.0 GiB" (locale decimal). Always present when the
   * reading is displayable — the FULL amount, never clipped mid-number. */
  readonly amount?: string;
  /** RAM/SWAP: true when the measured width cannot hold the label and the
   * full amount on one heading row; the amount then renders on its own row
   * below the label (the exceptional narrow-width fallback). */
  readonly amountOnOwnRow?: boolean;
}

/** One GPU sidebar block: a heading row (index + name + VRAM right), an
 * optional activity bar row, and — in the exceptional narrow-width fallback
 * — the full VRAM string on its own row. */
export interface GpuBlock {
  /** Stable device identity (the reading's `id`): keys the rendered item so
   * it stays mounted across snapshots instead of being recreated by the
   * freshly allocated view objects. */
  readonly id: string;
  /** Stable display index: position in the deterministic snapshot order. */
  readonly index: number;
  /** Sanitized adapter name, truncated to the leftover budget AFTER the
   * index label and the full VRAM amount (both gaps included); absent when
   * the source provides no name, no meaningful room remains, or the VRAM
   * narrow-width fallback is active. The index is never hidden. */
  readonly name?: string;
  /** "3.2–8.0 GiB" — kept whenever dedicated VRAM is displayable: the
   * right value on the heading row, or (at exceptional widths where the
   * heading cannot hold index + full VRAM) the full string on its own row
   * ({@link GpuBlock.vramOnOwnRow}). Never dropped. */
  readonly vram?: string;
  /** True when the measured width cannot hold the index label plus the full
   * VRAM amount on the heading row; the full VRAM string then renders on its
   * own row — after the bar row when activity exists (so heading and bar
   * stay adjacent), directly below the heading otherwise. On this fallback
   * the name is omitted (the index keeps its place); an impossibly tiny
   * width may wrap the full string naturally, but it is never intentionally
   * hidden. */
  readonly vramOnOwnRow?: true;
  /** Bar-row value + its bar; present only when activity is known and fits
   * the width (never derived from memory figures). */
  readonly activity?: {
    readonly pct: number;
    /** Sidebar-style "61 %" text. */
    readonly text: string;
    readonly severity: Severity;
    readonly bar: BarView;
  };
}

/** Everything the sidebar widget renders: the localized title plus the
 * present metrics (absent fields simply do not appear). */
export interface SidebarView {
  readonly title: string;
  readonly cpu?: MetricBlock;
  readonly ram?: MetricBlock;
  /** Present only when a swap device was actually observed; absence means
   * no swap (never faked). */
  readonly swap?: MetricBlock;
  readonly gpus: GpuBlock[];
}

export interface SidebarInput {
  readonly snapshot: SystemResourcesSnapshot | undefined;
  readonly localizer: Localizer;
  /** Measured sidebar content width in cells; when known, width-dependent
   * decisions (name truncation, amount fallback rows, VRAM priority, bar
   * shrink) apply. */
  readonly width?: number;
}

/** Build the A2 sidebar view. Missing fields vanish; a valid zero renders. */
export function buildSidebarView(input: SidebarInput): SidebarView {
  const { snapshot, localizer } = input;
  const width = input.width;
  const title = localizer.t("title");
  if (snapshot === undefined) return { title, gpus: [] };

  let cpu: MetricBlock | undefined;
  if (snapshot.cpu !== undefined) {
    const pct = roundPercent(snapshot.cpu);
    const pctText = `${localizer.formatPercent(pct)} %`;
    // The observed CPU model name rides the heading after the label, within
    // the leftover budget only — only the name is ever truncated.
    const name =
      snapshot.cpuName !== undefined ? fitHeadingName(snapshot.cpuName, 3, width) : undefined;
    cpu = {
      label: "CPU",
      pct,
      pctText,
      severity: severityFor(pct),
      bar: buildBar(pct, barCellsForRow(width, pctText.length)),
      ...(name !== undefined ? { name } : {}),
    };
  }

  // RAM and SWAP share one heading layout: the label plus the FULL
  // used/total amount. The percentage lives on the bar row below, so it no
  // longer shares the heading's width budget; the amount never clips.
  let ram: MetricBlock | undefined;
  if (amountIsDisplayable(snapshot.ram)) {
    const reading = snapshot.ram;
    const pct = pctFromBytes(reading.usedBytes, reading.totalBytes);
    const pctText = `${localizer.formatPercent(pct)} %`;
    ram = {
      label: "RAM",
      pct,
      pctText,
      severity: severityFor(pct),
      bar: buildBar(pct, barCellsForRow(width, pctText.length)),
      ...amountFields(reading, 3, width, localizer),
    };
  }

  let swap: MetricBlock | undefined;
  if (amountIsDisplayable(snapshot.swap)) {
    const reading = snapshot.swap;
    const pct = pctFromBytes(reading.usedBytes, reading.totalBytes);
    const pctText = `${localizer.formatPercent(pct)} %`;
    swap = {
      label: "SWAP",
      pct,
      pctText,
      severity: severityFor(pct),
      bar: buildBar(pct, barCellsForRow(width, pctText.length)),
      ...amountFields(reading, 4, width, localizer),
    };
  }

  const gpus: GpuBlock[] = [];
  snapshot.gpus.forEach((gpu, index) => {
    const activity = gpu.activityPercent !== undefined ? clampPercent(gpu.activityPercent) : null;
    const hasVram = vramIsDisplayable(gpu);
    if (activity === null && !hasVram) return; // no valid metrics: omit block

    const name = gpu.name !== undefined ? sanitizeName(gpu.name) : "";
    const indexLabel = `GPU ${index}`;
    const vramText =
      hasVram && gpu.memory !== undefined
        ? `${localizer.formatGiB(gpu.memory.usedBytes)}–${localizer.formatGiB(gpu.memory.totalBytes)} GiB`
        : undefined;
    const activityPct = activity === null ? undefined : roundPercent(activity);
    const activityText =
      activityPct !== undefined ? `${localizer.formatPercent(activityPct)} %` : undefined;

    // Heading fit priority: the index label and the FULL localized VRAM
    // amount come first — numeric values are never clipped. The name gets
    // only the leftover budget (label + gap, then VRAM + its gap) and is
    // omitted when no meaningful room remains ({@link MIN_NAME_CELLS}); a
    // bare "…" carries no information. VRAM itself is never dropped: when
    // the heading cannot hold index + full VRAM, the full amount moves to
    // its own row (the RAM/SWAP-style narrow-width fallback) and the name
    // yields to the index.
    const measured = width !== undefined && Number.isFinite(width);
    const cells = measured ? Math.floor(width as number) : undefined;
    const vramOnOwnRow =
      cells !== undefined &&
      vramText !== undefined &&
      indexLabel.length + 1 + vramText.length > cells;
    let displayName: string | undefined;
    if (name !== "" && !vramOnOwnRow) {
      if (cells === undefined) {
        displayName = name; // unmeasured: full name
      } else {
        const nameBudget =
          cells - indexLabel.length - 1 - (vramText !== undefined ? vramText.length + 1 : 0);
        if (nameBudget >= MIN_NAME_CELLS) {
          displayName = truncateToWidth(name, nameBudget);
        }
      }
    }

    // The activity percentage keeps its whole value on the bar row; it is
    // dropped only when it does not fit the sidebar width at all (the bar
    // itself drops earlier, when the percentage leaves no cell for it).
    let showActivity = activityText !== undefined;
    if (
      width !== undefined &&
      Number.isFinite(width) &&
      showActivity &&
      activityText !== undefined &&
      activityText.length > width
    ) {
      showActivity = false;
    }

    // A block with no name, no VRAM, and no activity adds no information:
    // omit it entirely. (VRAM is never dropped on width grounds, so a
    // displayable VRAM reading always keeps its block alive.)
    if (displayName === undefined && vramText === undefined && !showActivity) return;

    gpus.push({
      id: gpu.id,
      index,
      ...(displayName !== undefined ? { name: displayName } : {}),
      ...(vramText !== undefined ? { vram: vramText } : {}),
      ...(vramOnOwnRow ? { vramOnOwnRow: true } : {}),
      ...(showActivity && activityText !== undefined && activityPct !== undefined
        ? {
            activity: {
              pct: activityPct,
              text: activityText,
              severity: severityFor(activityPct),
              bar: buildBar(activityPct, barCellsForRow(width, activityText.length)),
            },
          }
        : {}),
    });
  });

  return {
    title,
    ...(cpu !== undefined ? { cpu } : {}),
    ...(ram !== undefined ? { ram } : {}),
    ...(swap !== undefined ? { swap } : {}),
    gpus,
  };
}

/** One atomic B1 token: "CPU 42%" (no space before %), indivisible. */
export interface CompactToken {
  /** Invariant label: "CPU", "RAM", "SWAP", or "GPU i". No GPU name in B1. */
  readonly label: string;
  /** Rounded 0–100 percentage driving severity. */
  readonly pct: number;
  readonly severity: Severity;
  /** Full token text, e.g. "CPU 42%". */
  readonly text: string;
}

/** The B1 compact line: all tokens in priority order (CPU, RAM, GPUs, SWAP
 * last). */
export interface CompactView {
  readonly tokens: CompactToken[];
}

export interface CompactInput {
  readonly snapshot: SystemResourcesSnapshot | undefined;
  readonly localizer: Localizer;
}

function makeToken(label: string, pct: number, localizer: Localizer): CompactToken {
  return {
    label,
    pct,
    severity: severityFor(pct),
    text: `${label} ${localizer.formatPercent(pct)}%`,
  };
}

/** Build the B1 compact tokens: CPU and RAM first, then each GPU with a
 * known activity (never derived from memory), and SWAP last — all in
 * deterministic order. */
export function buildCompactView(input: CompactInput): CompactView {
  const { snapshot, localizer } = input;
  const tokens: CompactToken[] = [];
  if (snapshot === undefined) return { tokens };

  if (snapshot.cpu !== undefined) {
    tokens.push(makeToken("CPU", roundPercent(snapshot.cpu), localizer));
  }
  if (amountIsDisplayable(snapshot.ram)) {
    const ram = snapshot.ram;
    tokens.push(makeToken("RAM", pctFromBytes(ram.usedBytes, ram.totalBytes), localizer));
  }
  snapshot.gpus.forEach((gpu, index) => {
    const activity = gpu.activityPercent !== undefined ? clampPercent(gpu.activityPercent) : null;
    if (activity === null) return; // no activity: no token
    tokens.push(makeToken(`GPU ${index}`, roundPercent(activity), localizer));
  });
  // SWAP rides LAST: rightmost when it fits, and — being the trailing token —
  // the first one prefix fitting drops when the slot width runs out.
  if (amountIsDisplayable(snapshot.swap)) {
    const swap = snapshot.swap;
    tokens.push(makeToken("SWAP", pctFromBytes(swap.usedBytes, swap.totalBytes), localizer));
  }
  return { tokens };
}

/** Cell width of a token (its text is plain ASCII in the supported locales). */
export function tokenWidth(token: CompactToken): number {
  return token.text.length;
}

/**
 * Fit the longest PREFIX of tokens into `width` cells: tokens are atomic and
 * separated by exactly one cell; complete trailing tokens are dropped, never
 * a partial token or a second line. Returns [] when nothing fits.
 */
export function fitTokens(tokens: readonly CompactToken[], width: number): readonly CompactToken[] {
  if (!Number.isFinite(width) || width < 1) return [];
  const out: CompactToken[] = [];
  let used = 0;
  for (const token of tokens) {
    const next = out.length === 0 ? tokenWidth(token) : used + 1 + tokenWidth(token);
    if (next > width) break;
    used = next;
    out.push(token);
  }
  return out;
}
