import { it, expect } from "vitest";
import { createLocalizer } from "../src/i18n.ts";
import type { SystemResourcesSnapshot } from "../src/metrics.ts";
import {
  BAR_CELLS,
  buildBar,
  buildCompactView,
  buildSidebarView,
  fitTokens,
  pctFromBytes,
  roundPercent,
  sanitizeName,
  severityFor,
  truncateToWidth,
  type CompactToken,
} from "../src/view.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const en = createLocalizer("en");

function snapshot(overrides: Partial<SystemResourcesSnapshot> = {}): SystemResourcesSnapshot {
  return { gpus: [], ...overrides };
}

// ---------------------------------------------------------------------------
// Percent math and severity bins
// ---------------------------------------------------------------------------

it("severityFor: exact bins on the rounded value (49/50/79/80 edges)", () => {
  expect(severityFor(0)).toBe("success");
  expect(severityFor(49)).toBe("success");
  expect(severityFor(49.4)).toBe("success"); // rounds to 49
  expect(severityFor(49.5)).toBe("warning"); // rounds to 50
  expect(severityFor(50)).toBe("warning");
  expect(severityFor(79)).toBe("warning");
  expect(severityFor(79.5)).toBe("error"); // rounds to 80
  expect(severityFor(80)).toBe("error");
  expect(severityFor(100)).toBe("error");
});

it("roundPercent: clamps to 0-100 and rounds halves up", () => {
  expect(roundPercent(-5)).toBe(0);
  expect(roundPercent(105)).toBe(100);
  expect(roundPercent(42.4)).toBe(42);
  expect(roundPercent(42.5)).toBe(43);
  expect(roundPercent(0)).toBe(0);
  expect(roundPercent(100)).toBe(100);
});

it("pctFromBytes: rounds through one decimal (float artifact 18.4/32 -> 58)", () => {
  expect(pctFromBytes(8 * GB, 16 * GB)).toBe(50);
  expect(pctFromBytes(18.4 * GB, 32 * GB)).toBe(58); // raw 57.499999... must not floor
  expect(pctFromBytes(1 * GB, 3 * GB)).toBe(33);
  expect(pctFromBytes(0, 16 * GB)).toBe(0);
  expect(pctFromBytes(16 * GB, 16 * GB)).toBe(100);
});

// ---------------------------------------------------------------------------
// Name sanitization and truncation
// ---------------------------------------------------------------------------

it("sanitizeName: strips C0/C1 control chars and DEL, tab becomes a space", () => {
  expect(sanitizeName("AMD Radeon\u0000 HD 7800")).toBe("AMD Radeon HD 7800");
  expect(sanitizeName("\u009b[31mRed\u009b[0m")).toBe("Red");
  expect(sanitizeName("a\u007fb")).toBe("ab");
  expect(sanitizeName("GPU\tX")).toBe("GPU X");
  expect(sanitizeName("  a   b\t c ")).toBe("a b c");
  expect(sanitizeName("\u0001\u0002")).toBe("");
});

it("truncateToWidth: ellipsis when cut, empty below one cell", () => {
  expect(truncateToWidth("Hello", 10)).toBe("Hello");
  expect(truncateToWidth("Hello", 5)).toBe("Hello");
  expect(truncateToWidth("Hello World", 8)).toBe("Hello W…");
  expect(truncateToWidth("abc", 1)).toBe("…");
  expect(truncateToWidth("abc", 0)).toBe("");
  expect(truncateToWidth("abc", -1)).toBe("");
  expect(truncateToWidth("abc", Number.NaN)).toBe("");
});

it("truncateToWidth: grapheme-safe — surrogate pairs, ZWJ, combining marks, wide glyphs", () => {
  // An emoji is ONE grapheme (2 cells): never split, even across a cut.
  expect(truncateToWidth("🚀GPU", 3)).toBe("🚀…");
  // ZWJ family sequence stays one unit.
  expect(truncateToWidth("👨‍👩‍👧xy", 3)).toBe("👨‍👩‍👧…");
  // A combining mark travels with its base letter.
  expect(truncateToWidth("e\u0301xyz", 3)).toBe("e\u0301x…");
  // Wide CJK counts as two cells per glyph.
  expect(truncateToWidth("字字", 3)).toBe("字…");
  expect(truncateToWidth("字", 2)).toBe("字");
});

it("truncateToWidth: a cut never leaves a fragment of a number", () => {
  // The cut boundary falls inside "8060": the trailing digits are dropped
  // with the ellipsis instead of showing a half number.
  expect(truncateToWidth("Radeon 8060S", 10)).toBe("Radeon…");
  // A boundary right before digits keeps the digits whole (or drops them).
  expect(truncateToWidth("ab12", 3)).toBe("ab…");
  // The boundary falls after "v1.": the kept prefix ends with ".", not a
  // digit, so nothing is popped — "v1." is not a number fragment.
  expect(truncateToWidth("v1.2.3", 4)).toBe("v1.…");
});

// ---------------------------------------------------------------------------
// Bar geometry
// ---------------------------------------------------------------------------

it("buildBar: 20-cell default, fill from the rounded percent, shrink to fit", () => {
  expect(BAR_CELLS).toBe(20);
  expect(buildBar(50)).toEqual({ filled: 10, empty: 10 });
  expect(buildBar(0)).toEqual({ filled: 0, empty: 20 });
  expect(buildBar(100)).toEqual({ filled: 20, empty: 0 });
  expect(buildBar(33)).toEqual({ filled: 7, empty: 13 });
  // Unrounded input rounds first (same value drives text and bar).
  expect(buildBar(33.4)).toEqual({ filled: 7, empty: 13 });
  // Narrow sidebars shrink the bar, never wrap it to a second row.
  expect(buildBar(50, 5)).toEqual({ filled: 3, empty: 2 });
  expect(buildBar(50, 1)).toEqual({ filled: 1, empty: 0 });
  // A non-positive cell count drops the bar entirely (the row's percentage
  // left no cell for it): only the percentage renders.
  expect(buildBar(50, 0)).toEqual({ filled: 0, empty: 0 });
  expect(buildBar(50, -3)).toEqual({ filled: 0, empty: 0 });
  // Wider requests clamp back to the 20-cell demo width.
  expect(buildBar(50, 100)).toEqual({ filled: 10, empty: 10 });
});

// ---------------------------------------------------------------------------
// Sidebar view: presence/omission
// ---------------------------------------------------------------------------

it("sidebar: undefined snapshot renders only the localized title", () => {
  const view = buildSidebarView({ snapshot: undefined, localizer: en });
  expect(view.title).toBe("System resources");
  expect(view.cpu).toBeUndefined();
  expect(view.ram).toBeUndefined();
  expect(view.swap).toBeUndefined();
  expect(view.gpus).toEqual([]);
});

it("sidebar: CPU and RAM blocks with sidebar-style percent (space before %)", () => {
  const view = buildSidebarView({
    snapshot: snapshot({ cpu: 42, ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
  });
  expect(view.cpu).toEqual({
    label: "CPU",
    pct: 42,
    pctText: "42 %",
    severity: "success",
    bar: { filled: 8, empty: 12 },
  });
  expect(view.ram).toEqual({
    label: "RAM",
    pct: 50,
    pctText: "50 %",
    severity: "warning",
    amount: "8.0/16.0 GiB",
    bar: { filled: 10, empty: 10 },
  });
});

it("sidebar: the observed CPU model name rides the heading (truncated, never the label)", () => {
  const cpuName = "AMD RYZEN AI MAX+ 392";
  // Unmeasured sidebar: the full name.
  const unmeasured = buildSidebarView({
    snapshot: snapshot({ cpu: 42, cpuName }),
    localizer: en,
  });
  expect(unmeasured.cpu?.name).toBe(cpuName);
  // A real ~37-cell sidebar: the 21-cell name fits the leftover budget.
  const wide = buildSidebarView({
    snapshot: snapshot({ cpu: 42, cpuName }),
    localizer: en,
    width: 37,
  });
  expect(wide.cpu?.name).toBe(cpuName);
  // Narrow: only the NAME is truncated (label "CPU" keeps its place).
  const narrow = buildSidebarView({
    snapshot: snapshot({ cpu: 42, cpuName }),
    localizer: en,
    width: 10,
  });
  expect(narrow.cpu?.name).toBe("AMD R…"); // budget 10-3-1 = 6
  // No meaningful room (budget < 2): the name is omitted entirely.
  const tight = buildSidebarView({
    snapshot: snapshot({ cpu: 42, cpuName }),
    localizer: en,
    width: 5,
  });
  expect(tight.cpu?.name).toBeUndefined();
  expect(tight.cpu?.pctText).toBe("42 %"); // the bar row survives
  // Absence stays absence: no cpuName, no name — never a placeholder.
  const noName = buildSidebarView({ snapshot: snapshot({ cpu: 42 }), localizer: en });
  expect(noName.cpu?.name).toBeUndefined();
  // The name is sanitized like any driver-provided string.
  const dirty = buildSidebarView({
    snapshot: snapshot({ cpu: 42, cpuName: "  Test\u0000 CPU  " }),
    localizer: en,
  });
  expect(dirty.cpu?.name).toBe("Test CPU");
});

it("sidebar: missing fields vanish; a valid zero renders", () => {
  const noCpu = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
  });
  expect(noCpu.cpu).toBeUndefined();
  expect(noCpu.ram).toBeDefined();

  const noRam = buildSidebarView({ snapshot: snapshot({ cpu: 0 }), localizer: en });
  expect(noRam.ram).toBeUndefined();
  expect(noRam.cpu).toEqual({
    label: "CPU",
    pct: 0,
    pctText: "0 %",
    severity: "success",
    bar: { filled: 0, empty: 20 },
  });

  const zeroRam = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 0, totalBytes: 16 * GB } }),
    localizer: en,
  });
  expect(zeroRam.ram?.amount).toBe("0.0/16.0 GiB");
  expect(zeroRam.ram?.pct).toBe(0);
});

it("sidebar: malformed RAM readings never render a false gauge", () => {
  const cases: Array<SystemResourcesSnapshot["ram"]> = [
    { usedBytes: 16 * GB, totalBytes: 8 * GB }, // used > total
    { usedBytes: 8 * GB, totalBytes: 0 }, // zero total
    { usedBytes: -1, totalBytes: 16 * GB }, // negative used
    { usedBytes: Number.NaN, totalBytes: 16 * GB }, // non-integer
  ];
  for (const ram of cases) {
    const view = buildSidebarView({ snapshot: snapshot({ cpu: 10, ram }), localizer: en });
    expect(view.ram, JSON.stringify(ram)).toBeUndefined();
    expect(view.cpu).toBeDefined(); // the rest of the panel survives
  }
});

it("sidebar: the SWAP block appears only for an actually observed swap", () => {
  const view = buildSidebarView({
    snapshot: snapshot({
      cpu: 10,
      swap: { usedBytes: 2 * GB, totalBytes: 4 * GB },
    }),
    localizer: en,
  });
  expect(view.swap).toEqual({
    label: "SWAP", // invariant in every locale, like CPU/RAM/GPU
    pct: 50,
    pctText: "50 %",
    severity: "warning",
    amount: "2.0/4.0 GiB",
    bar: { filled: 10, empty: 10 },
  });
  expect(view.cpu).toBeDefined(); // the rest of the panel survives
  // No swap observed: the block simply does not appear (never faked).
  const noSwap = buildSidebarView({ snapshot: snapshot({ cpu: 10 }), localizer: en });
  expect(noSwap.swap).toBeUndefined();
  // Malformed swap readings are absence, exactly like malformed RAM.
  const bad: Array<SystemResourcesSnapshot["swap"]> = [
    { usedBytes: 8 * GB, totalBytes: 4 * GB }, // used > total
    { usedBytes: 2 * GB, totalBytes: 0 }, // zero total
    { usedBytes: -1, totalBytes: 4 * GB }, // negative used
  ];
  for (const swap of bad) {
    const v = buildSidebarView({ snapshot: snapshot({ cpu: 10, swap }), localizer: en });
    expect(v.swap, JSON.stringify(swap)).toBeUndefined();
    expect(v.cpu).toBeDefined();
  }
  // The SWAP amount follows the same never-dropped rule as RAM.
  const narrow = buildSidebarView({
    snapshot: snapshot({ swap: { usedBytes: 2 * GB, totalBytes: 4 * GB } }),
    localizer: en,
    width: 15, // "SWAP" (4) + gap + "2.0/4.0 GiB" (11) = 16 > 15
  });
  expect(narrow.swap?.amount).toBe("2.0/4.0 GiB");
  expect(narrow.swap?.amountOnOwnRow).toBe(true);
});

it("sidebar: unified RAM kind renders like physical (no separate GPU memory row)", () => {
  const view = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 4 * GB, totalBytes: 16 * GB, kind: "unified" } }),
    localizer: en,
  });
  expect(view.ram?.amount).toBe("4.0/16.0 GiB");
  expect(view.ram?.pct).toBe(25);
  expect(view.ram?.severity).toBe("success");
});

it("sidebar: GPU blocks — activity only, VRAM only, and nothing at all", () => {
  const view = buildSidebarView({
    snapshot: snapshot({
      gpus: [
        { id: "g0", name: "Test Card", activityPercent: 55 }, // activity only
        { id: "g1", memory: { usedBytes: 3072 * MB, totalBytes: 8192 * MB } }, // VRAM only
        { id: "g2" }, // neither: omitted
        { id: "g3", memory: { usedBytes: 0, totalBytes: 0 } }, // invalid VRAM: omitted
        { id: "g4", memory: { usedBytes: 10, totalBytes: 8 } }, // used > total: omitted
      ],
    }),
    localizer: en,
  });
  expect(view.gpus).toEqual([
    {
      id: "g0",
      index: 0,
      name: "Test Card",
      activity: { pct: 55, text: "55 %", severity: "warning", bar: { filled: 11, empty: 9 } },
    },
    { id: "g1", index: 1, vram: "3.0–8.0 GiB" },
  ]);
});

it("sidebar: a valid zero GPU activity renders (bar empty, not omitted)", () => {
  const view = buildSidebarView({
    snapshot: snapshot({ gpus: [{ id: "g0", name: "Card", activityPercent: 0 }] }),
    localizer: en,
  });
  expect(view.gpus).toEqual([
    {
      id: "g0",
      index: 0,
      name: "Card",
      activity: { pct: 0, text: "0 %", severity: "success", bar: { filled: 0, empty: 20 } },
    },
  ]);
});

it("sidebar: multi-GPU keeps deterministic snapshot order and stable indices", () => {
  const view = buildSidebarView({
    snapshot: snapshot({
      gpus: [
        { id: "a", activityPercent: 10 },
        { id: "b", memory: { usedBytes: 1 * GB, totalBytes: 2 * GB } }, // index 1
        { id: "c" }, // omitted
        { id: "d", activityPercent: 90 }, // index 3
      ],
    }),
    localizer: en,
  });
  expect(view.gpus.map((g) => g.index)).toEqual([0, 1, 3]);
  expect(view.gpus[2]?.activity?.severity).toBe("error");
});

// ---------------------------------------------------------------------------
// Sidebar view: width-driven omissions
// ---------------------------------------------------------------------------

it("sidebar: RAM/SWAP amount is never dropped — it moves to its own row at exceptional widths", () => {
  // Heading row = "RAM" (3) + gap + "8.0/16.0 GiB" (12) = 16 cells. The
  // percentage lives on the bar row below and no longer shares the budget.
  const at16 = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
    width: 16,
  });
  expect(at16.ram?.amount).toBe("8.0/16.0 GiB");
  expect(at16.ram?.amountOnOwnRow).toBeUndefined(); // fits beside the label
  // One cell short: the FULL amount moves to its own row — never clipped,
  // never dropped (the renderer lets even narrower text wrap naturally).
  const at15 = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
    width: 15,
  });
  expect(at15.ram?.amount).toBe("8.0/16.0 GiB");
  expect(at15.ram?.amountOnOwnRow).toBe(true);
  expect(at15.ram?.pctText).toBe("50 %"); // the percentage stays on the bar row
  // Even narrower: the fallback row is still reported (natural wrap).
  const at5 = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
    width: 5,
  });
  expect(at5.ram?.amount).toBe("8.0/16.0 GiB");
  expect(at5.ram?.amountOnOwnRow).toBe(true);
  // Unmeasured sidebar: the amount stays on the heading row.
  const unmeasured = buildSidebarView({
    snapshot: snapshot({ ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
  });
  expect(unmeasured.ram?.amount).toBe("8.0/16.0 GiB");
  expect(unmeasured.ram?.amountOnOwnRow).toBeUndefined();
});

it("sidebar: GPU name is truncated to the remaining budget (index never hidden)", () => {
  const name = "Test Card"; // 9 cells; "GPU 0" + gap = 6 cells
  const fits = buildSidebarView({
    snapshot: snapshot({ gpus: [{ id: "g0", name, activityPercent: 10 }] }),
    localizer: en,
    width: 15,
  });
  expect(fits.gpus[0]?.name).toBe(name);
  const cut = buildSidebarView({
    snapshot: snapshot({ gpus: [{ id: "g0", name, activityPercent: 10 }] }),
    localizer: en,
    width: 14,
  });
  expect(cut.gpus[0]?.name).toBe("Test Ca…"); // budget 8: 7 cells + ellipsis
});

it("sidebar: GPU heading fit priority — index + full VRAM first, name yields", () => {
  // Heading = "GPU 0" (5) + gap + name + gap + "3.0–8.0 GiB" (11). The
  // numeric VRAM amount is never clipped: it stays on the heading while
  // index + gap + VRAM (17 cells) fits, and the name gets only the leftover
  // budget (minus both gaps), omitted below MIN_NAME_CELLS (2).
  const gpu = {
    id: "g0",
    name: "Test Card",
    memory: { usedBytes: 3072 * MB, totalBytes: 8192 * MB },
    activityPercent: 55,
  };
  const at20 = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en, width: 20 });
  expect(at20.gpus[0]?.vram).toBe("3.0–8.0 GiB"); // 17 <= 20
  expect(at20.gpus[0]?.name).toBe("T…"); // budget 20-5-1-11-1 = 2: one char + ellipsis
  expect(at20.gpus[0]?.vramOnOwnRow).toBeUndefined();
  // The flip: at 19 the name budget is 1 (no meaningful room), so the NAME
  // is omitted and the VRAM amount keeps its place on the heading.
  const at19 = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en, width: 19 });
  expect(at19.gpus[0]?.vram).toBe("3.0–8.0 GiB");
  expect(at19.gpus[0]?.name).toBeUndefined();
  expect(at19.gpus[0]?.vramOnOwnRow).toBeUndefined();
  expect(at19.gpus[0]?.activity?.text).toBe("55 %"); // activity keeps its bar row
  // Below 17 the heading cannot hold index + full VRAM: the VRAM is NEVER
  // dropped — the FULL amount moves to its own row (the RAM/SWAP-style
  // narrow-width fallback) and the name yields to the index.
  const at16 = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en, width: 16 });
  expect(at16.gpus[0]?.vram).toBe("3.0–8.0 GiB");
  expect(at16.gpus[0]?.vramOnOwnRow).toBe(true);
  expect(at16.gpus[0]?.name).toBeUndefined();
  expect(at16.gpus[0]?.activity?.text).toBe("55 %"); // activity keeps its bar row

  // Nameless GPU: same rule — VRAM rides the heading while index + gap +
  // VRAM (17 cells) fits, otherwise the full amount keeps its own row.
  const bare = {
    id: "g1",
    memory: { usedBytes: 3072 * MB, totalBytes: 8192 * MB },
    activityPercent: 55,
  };
  const at17 = buildSidebarView({ snapshot: snapshot({ gpus: [bare] }), localizer: en, width: 17 });
  expect(at17.gpus[0]?.vram).toBe("3.0–8.0 GiB");
  expect(at17.gpus[0]?.vramOnOwnRow).toBeUndefined();
  const at16b = buildSidebarView({
    snapshot: snapshot({ gpus: [bare] }),
    localizer: en,
    width: 16,
  });
  expect(at16b.gpus[0]?.vram).toBe("3.0–8.0 GiB");
  expect(at16b.gpus[0]?.vramOnOwnRow).toBe(true);
  expect(at16b.gpus[0]?.activity?.text).toBe("55 %"); // activity keeps its bar row
});

it("sidebar: GPU VRAM at widths 12–14 — index + amount cannot fit the heading, the full amount keeps its own row", () => {
  // "GPU 0" (5) + gap + "3.0–8.0 GiB" (11) = 17 cells: never fits at
  // widths 12–14, while the amount alone (11 cells) does. The VRAM is
  // never dropped: it renders in full on its own row — after the bar row
  // when activity exists (heading + bar stay adjacent), directly under the
  // heading for a memory-only GPU. The name yields to the index on the
  // fallback (the index is never hidden).
  const gpu = {
    id: "g0",
    name: "Test Card",
    memory: { usedBytes: 3072 * MB, totalBytes: 8192 * MB },
    activityPercent: 85,
  };
  const bare = {
    id: "g1",
    name: "Test Card",
    memory: { usedBytes: 3072 * MB, totalBytes: 8192 * MB },
  };
  // The activity bar row stays, shrunk to the width's cells: the percentage
  // ("85 %" = 4) + one separator cell leave `width - 5` cells for the bar.
  const expectedBars: Record<number, { filled: number; empty: number }> = {
    12: { filled: 6, empty: 1 }, // round(0.85 * 7)
    13: { filled: 7, empty: 1 }, // round(0.85 * 8)
    14: { filled: 8, empty: 1 }, // round(0.85 * 9)
  };
  for (const width of [12, 13, 14]) {
    const view = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en, width });
    expect(view.gpus[0]?.vram).toBe("3.0–8.0 GiB");
    expect(view.gpus[0]?.vramOnOwnRow).toBe(true);
    expect(view.gpus[0]?.name).toBeUndefined();
    expect(view.gpus[0]?.activity?.text).toBe("85 %");
    expect(view.gpus[0]?.activity?.bar).toEqual(expectedBars[width]);
    // Memory-only: heading then the full VRAM fallback row (no bar row).
    const bareView = buildSidebarView({
      snapshot: snapshot({ gpus: [bare] }),
      localizer: en,
      width,
    });
    expect(bareView.gpus[0]?.vram).toBe("3.0–8.0 GiB");
    expect(bareView.gpus[0]?.vramOnOwnRow).toBe(true);
    expect(bareView.gpus[0]?.name).toBeUndefined();
    expect(bareView.gpus[0]?.activity).toBeUndefined();
  }
  // Unmeasured sidebar: no fallback — index + name + VRAM share the heading.
  const unmeasured = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en });
  expect(unmeasured.gpus[0]?.vram).toBe("3.0–8.0 GiB");
  expect(unmeasured.gpus[0]?.vramOnOwnRow).toBeUndefined();
  expect(unmeasured.gpus[0]?.name).toBe("Test Card");
});

it("sidebar: a GPU block whose name and values all vanished at this width is omitted", () => {
  const gpu = { id: "g0", name: "X", activityPercent: 55 };
  const gone = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en, width: 3 });
  expect(gone.gpus).toEqual([]); // "55 %" (4) does not fit, the name budget is negative
  const bare = buildSidebarView({ snapshot: snapshot({ gpus: [gpu] }), localizer: en, width: 4 });
  expect(bare.gpus).toHaveLength(1); // only the index + activity remain
  expect(bare.gpus[0]?.name).toBeUndefined();
  expect(bare.gpus[0]?.activity?.text).toBe("55 %");
});

it("sidebar: bars shrink with the sidebar width and drop when none is left", () => {
  const wide = buildSidebarView({
    snapshot: snapshot({ cpu: 50 }),
    localizer: en,
    width: 40,
  });
  expect(wide.cpu?.bar).toEqual({ filled: 10, empty: 10 }); // 20-cell demo width
  // The bar row reserves the percentage ("50 %" = 4 cells) plus one separating
  // cell, so at width 8 the bar is 3 cells.
  const narrow = buildSidebarView({
    snapshot: snapshot({ cpu: 50 }),
    localizer: en,
    width: 8,
  });
  expect(narrow.cpu?.bar).toEqual({ filled: 2, empty: 1 });
  // At width 5 the percentage leaves no cell: the bar drops, the pct stays.
  const dropped = buildSidebarView({
    snapshot: snapshot({ cpu: 50 }),
    localizer: en,
    width: 5,
  });
  expect(dropped.cpu?.bar).toEqual({ filled: 0, empty: 0 });
  expect(dropped.cpu?.pctText).toBe("50 %");
});

// ---------------------------------------------------------------------------
// Compact (B1) view
// ---------------------------------------------------------------------------

it("compact: CPU and RAM first, then GPUs with activity, then SWAP last", () => {
  const view = buildCompactView({
    snapshot: snapshot({
      cpu: 42,
      ram: { usedBytes: 8 * GB, totalBytes: 16 * GB },
      swap: { usedBytes: 2 * GB, totalBytes: 4 * GB },
      gpus: [
        { id: "g0", name: "Test Card", activityPercent: 55 },
        { id: "g1", memory: { usedBytes: 1 * GB, totalBytes: 2 * GB } }, // memory only: no token
        { id: "g2", activityPercent: 80 },
      ],
    }),
    localizer: en,
  });
  expect(view.tokens.map((t) => t.text)).toEqual([
    "CPU 42%",
    "RAM 50%",
    "GPU 0 55%",
    "GPU 2 80%",
    "SWAP 50%",
  ]);
  expect(view.tokens.map((t) => t.severity)).toEqual([
    "success",
    "warning",
    "warning",
    "error",
    "warning",
  ]);
  // No GPU name in B1, and NO space before %.
  for (const token of view.tokens) {
    expect(token.text.includes("Test Card")).toBe(false);
    expect(token.text.endsWith("%")).toBe(true);
    expect(token.text.includes(" %")).toBe(false);
  }
});

it("compact: SWAP is the trailing token — omitted first when CPU/RAM/GPU fit but it cannot", () => {
  const view = buildCompactView({
    snapshot: snapshot({
      cpu: 42,
      ram: { usedBytes: 8 * GB, totalBytes: 16 * GB },
      swap: { usedBytes: 2 * GB, totalBytes: 4 * GB },
      gpus: [{ id: "g0", activityPercent: 55 }],
    }),
    localizer: en,
  });
  // Widths: "CPU 42%" (7) + gap + "RAM 50%" (7) + gap + "GPU 0 55%" (9) +
  // gap + "SWAP 50%" (8) = 34 cells for the full line.
  // 25 cells hold CPU + RAM + GPU 0 exactly; SWAP (would need 34) is the
  // FIRST — and only — token dropped, complete and never halved.
  expect(fitTokens(view.tokens, 25).map((t) => t.text)).toEqual([
    "CPU 42%",
    "RAM 50%",
    "GPU 0 55%",
  ]);
  // 34 cells hold everything: SWAP rides rightmost.
  expect(fitTokens(view.tokens, 34).map((t) => t.text)).toEqual([
    "CPU 42%",
    "RAM 50%",
    "GPU 0 55%",
    "SWAP 50%",
  ]);
});

it("compact: absent metrics vanish; undefined snapshot has no tokens", () => {
  const noCpu = buildCompactView({
    snapshot: snapshot({ ram: { usedBytes: 8 * GB, totalBytes: 16 * GB } }),
    localizer: en,
  });
  expect(noCpu.tokens.map((t) => t.label)).toEqual(["RAM"]);

  // SWAP is a token only for an actually observed, well-formed swap.
  const noSwap = buildCompactView({
    snapshot: snapshot({ cpu: 42, swap: { usedBytes: 8 * GB, totalBytes: 4 * GB } }),
    localizer: en,
  });
  expect(noSwap.tokens.map((t) => t.label)).toEqual(["CPU"]);

  const none = buildCompactView({ snapshot: snapshot({}), localizer: en });
  expect(none.tokens).toEqual([]);

  const noSnapshot = buildCompactView({ snapshot: undefined, localizer: en });
  expect(noSnapshot.tokens).toEqual([]);
});

it("compact: tokenWidth is the text length (plain ASCII in supported locales)", () => {
  const view = buildCompactView({
    snapshot: snapshot({ cpu: 42 }),
    localizer: en,
  });
  const token = view.tokens[0];
  expect(token).toBeDefined();
  expect(token!.text.length).toBe(7); // "CPU 42%"
});

// ---------------------------------------------------------------------------
// Compact prefix fitting
// ---------------------------------------------------------------------------

function tokens(texts: readonly string[]): CompactToken[] {
  return texts.map((text) => ({
    label: text.split(" ")[0] ?? "",
    pct: 0,
    severity: "success" as const,
    text,
  }));
}

it("fitTokens: longest complete prefix, 1-cell gaps, no partial token or newline", () => {
  const all = tokens(["CPU 42%", "RAM 50%", "GPU 0 85%"]); // 7, 7, 9
  // 7 + 1 + 7 + 1 + 9 = 25 fits exactly.
  expect(fitTokens(all, 25).map((t) => t.text)).toEqual(["CPU 42%", "RAM 50%", "GPU 0 85%"]);
  // 24 cannot take the third token: it is dropped complete, never split.
  expect(fitTokens(all, 24).map((t) => t.text)).toEqual(["CPU 42%", "RAM 50%"]);
  // 15 takes exactly the first two (7 + 1 + 7 = 15).
  expect(fitTokens(all, 15).map((t) => t.text)).toEqual(["CPU 42%", "RAM 50%"]);
  // 14 takes only the first.
  expect(fitTokens(all, 14).map((t) => t.text)).toEqual(["CPU 42%"]);
  // 7 takes exactly the first token.
  expect(fitTokens(all, 7).map((t) => t.text)).toEqual(["CPU 42%"]);
  // Nothing fits: empty line, not a partial token.
  expect(fitTokens(all, 6)).toEqual([]);
  expect(fitTokens(all, 0)).toEqual([]);
  expect(fitTokens(all, -5)).toEqual([]);
  expect(fitTokens(all, Number.NaN)).toEqual([]);
  expect(fitTokens([], 100)).toEqual([]);
});
