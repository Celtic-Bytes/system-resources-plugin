/**
 * Integration tests for the real TUI plugin (src/tui.tsx): the actual
 * `Plugin.define` setup, the real sampler (driven through a module mock of
 * `src/sampler.ts` with deterministic host deps — the plugin's
 * `defaultSamplerDeps` import is the seam), and the real Solid components
 * rendered through OpenTUI's test renderer.
 *
 * Only the HOST boundaries are stubbed: the slot registrations/disposers, a
 * minimal RGBA theme, the plugin-memory storage (its setter wraps mutators
 * in Solid `produce`, exactly like the host's memory store), and the
 * sampler's host deps (no real subprocesses, no real GPU drivers, no real
 * /proc).
 * Everything inside the plugin — signal state, view model, JSX, reactivity,
 * disclosure, sentinels, teardown — is the production code.
 */
import { it, expect, vi, afterEach, type Mock } from "vitest";
import type { JSX } from "solid-js";
import { createStore, produce, type Store } from "solid-js/store";
import { RGBA, TextAttributes, getBaseAttributes } from "@opentui/core";
import type { CapturedFrame, CapturedSpan } from "@opentui/core";
import type { TestRendererSetup } from "@opentui/core/testing";
import { testRender } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import plugin from "../src/tui.tsx";
import type { CpuCore } from "../src/cpu.ts";
import type { ExecOutcome } from "../src/exec.ts";
import { defaultSamplerDeps, type SamplerDeps } from "../src/sampler.ts";
import { MEMINFO_PATH } from "../src/memory.ts";
import { CATALOGS, resolveLocale } from "../src/i18n.ts";

// The plugin builds its sampler from the `defaultSamplerDeps` import of
// `src/sampler.ts`. Mocking that module — keeping every other export real —
// lets each test install deterministic host deps through the SAME binding
// the plugin calls. The default implementation THROWS: a test that forgets
// to install deps fails loudly instead of silently constructing the real
// sampler. (The plugin always passes `deps:` explicitly, so the sampler's
// own constructor fallback never runs in these tests.)
vi.mock("../src/sampler.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sampler.ts")>();
  return {
    ...actual,
    defaultSamplerDeps: vi.fn(() => {
      throw new Error("test did not install deterministic sampler deps");
    }),
  };
});

// ---------------------------------------------------------------------------
// Host-boundary fakes
// ---------------------------------------------------------------------------

// RGBA.fromInts takes 0–255 integers (fromValues takes 0–1 fractions and
// would clamp these to white).
const SUCCESS = RGBA.fromInts(80, 200, 120);
const WARNING = RGBA.fromInts(220, 180, 80);
const ERROR = RGBA.fromInts(220, 80, 80);
const FAINT = RGBA.fromInts(120, 120, 120);
const BASE = RGBA.fromInts(230, 230, 230);

/** Minimal theme: only the tokens the plugin reads, as OpenTUI RGBA values. */
function makeTheme() {
  return {
    text: {
      base: RGBA.fromInts(230, 230, 230),
      faint: FAINT,
      muted: RGBA.fromInts(160, 160, 160),
      feedback: {
        error: { base: ERROR },
        warning: { base: WARNING },
        success: { base: SUCCESS },
      },
    },
  };
}

const GB = 1024 ** 3;

/** The observed CPU model name the deterministic host reports (unique
 * model → the plugin shows it next to the bold CPU label). */
const CPU_MODEL = "Test CPU Model";

/** /proc/meminfo fixture: 16 GiB total with 8 GiB available (→ 8 GiB used
 * RAM, 50 %), 4 GiB swap total with 2 GiB free (→ 2 GiB used SWAP, 50 %).
 * SWAP is deliberately WARNING like RAM, so CPU stays the only
 * success-severity metric in the panel (the fill-counting tests rely on
 * that). */
const MEMINFO = [
  "MemTotal:       16777216 kB",
  "MemFree:         4194304 kB",
  "MemAvailable:    8388608 kB",
  "SwapTotal:       4194304 kB",
  "SwapFree:        2097152 kB",
  "",
].join("\n");

function coreTimes(user: number, idle: number): CpuCore {
  return { times: { user, nice: 0, system: 0, idle, irq: 0 } };
}

/** Cumulative CPU counters the test advances between ticks. */
interface CpuState {
  cpus: () => CpuCore[];
  set: (user: number, idle: number) => void;
}
function makeCpuState(): CpuState {
  let user = 0;
  let idle = 100;
  return {
    cpus: () => [coreTimes(user, idle)],
    set: (u: number, i: number): void => {
      user = u;
      idle = i;
    },
  };
}

/** Deterministic host: linux/x64, 16 GiB RAM (8 used via the meminfo
 * fixture), 4 GiB swap (2 used), a unique CPU model name, and one NVIDIA
 * card (nvidia-smi seam) at 85 % activity with 3.0–8.0 GiB dedicated VRAM. */
function makeDeps(execFile?: SamplerDeps["execFile"], cpus?: CpuState): SamplerDeps {
  const cpu = cpus ?? makeCpuState();
  return {
    platform: "linux",
    arch: "x64",
    cpus: cpu.cpus,
    cpuName: () => CPU_MODEL,
    totalMemory: () => 16 * GB,
    freeMemory: () => 8 * GB,
    readFile: async (path: string): Promise<string> => {
      if (path === MEMINFO_PATH) return MEMINFO;
      throw new Error("no file");
    },
    execFile:
      execFile ??
      ((file: string): Promise<ExecOutcome> =>
        file === "nvidia-smi"
          ? Promise.resolve({ ok: true, stdout: "GPU-abc,Test Card,0000:01:00.0,85,3072,8192" })
          : Promise.resolve({ ok: false, reason: "spawn-error" })),
    realPath: async (): Promise<string> => {
      throw new Error("no path");
    },
    sysfsReaddir: async (): Promise<string[]> => {
      throw new Error("no dir");
    },
  };
}

interface SlotClaimLike {
  append: string;
  render: (input: { sessionID: string }) => JSX.Element;
}

interface Captured {
  slotClaims: SlotClaimLike[];
  disposers: Array<Mock<() => void>>;
}

interface Harness {
  captured: Captured;
  teardown: () => void;
  sidebar: SlotClaimLike;
  composer: SlotClaimLike;
}

/** Run the real plugin setup against a stubbed host context. */
async function makeHarness(options: Record<string, unknown>): Promise<Harness> {
  const captured: Captured = { slotClaims: [], disposers: [] };
  // Plugin memory: real Solid stores keyed per name (shared across view
  // remounts within this plugin generation), like the host's memory store.
  const memories = new Map<string, unknown>();
  const context = {
    options,
    theme: makeTheme(),
    storage: {
      memory: <T extends object>(
        key: string,
        opts: { initial: T },
      ): readonly [Store<T>, (mutator: (draft: T) => void) => void] => {
        if (!memories.has(key)) {
          const [store, setStore] = createStore(opts.initial);
          // Exact host contract (OpenCode 2.4.3 plugin memory): the setter
          // wraps the mutator in Solid `produce`, so the callback's return
          // value is ignored and the mutator must mutate the draft in place.
          const set = (mutator: (draft: T) => void): void => {
            setStore(produce(mutator));
          };
          memories.set(key, [store, set]);
        }
        return memories.get(key) as readonly [Store<T>, (mutator: (draft: T) => void) => void];
      },
    },
    ui: {
      slot: (claim: SlotClaimLike) => {
        captured.slotClaims.push(claim);
        // A spy: the test asserts teardown actually disposed each slot.
        const dispose = vi.fn<() => void>();
        captured.disposers.push(dispose);
        return dispose;
      },
    },
  } as unknown as Plugin.Context;

  const teardown = (await plugin.setup(context)) as () => void;

  const sidebar = captured.slotClaims.find((c) => c.append === "sidebar.content");
  const composer = captured.slotClaims.find((c) => c.append === "session.composer.top");
  if (sidebar === undefined || composer === undefined) {
    throw new Error("plugin did not register the expected host boundaries");
  }
  return { captured, teardown, sidebar, composer };
}

const renderRoots: TestRendererSetup[] = [];
function track<T extends TestRendererSetup>(setup: T): T {
  renderRoots.push(setup);
  return setup;
}
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // Restore the throwing default (mockReset on a vi.fn(impl) reinstalls
  // impl), so the next test must install its own deterministic deps.
  vi.mocked(defaultSamplerDeps).mockReset();
  while (renderRoots.length > 0) {
    await renderRoots.pop()!.dispose();
  }
});

/** All spans of a captured frame (flat). */
function allSpans(frame: CapturedFrame): CapturedSpan[] {
  return frame.lines.flatMap((line) => line.spans);
}
/**
 * Spans whose trimmed text equals `text`. The capture pads each span with the
 * layout cells before it (e.g. a right-aligned "85 %" span carries the row's
 * gap spaces), so match on the trimmed content, not the raw text.
 */
function spansByText(frame: CapturedFrame, text: string): CapturedSpan[] {
  return allSpans(frame).filter((span) => span.text.trim() === text);
}

/** Real-time sleep. The fill/resize regression test straddles the sampler's
 * real 2 s ticks, so it must never run under fake timers. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** CPU counter values applied at the second sample (the delta from the
 * (0, 100) baseline sets the CPU percentage; the default lands on 30 %). */
interface CpuDelta {
  user: number;
  idle: number;
}

/** Start the plugin with the deterministic host and land a full snapshot
 * (CPU 30 % / RAM 50 % / SWAP 50 % / GPU 0 85 % + 3.0–8.0 GiB VRAM) before
 * rendering.
 *
 * Timers: the sampler's ticks run on fake timers (deterministic), then real
 * timers are restored BEFORE any renderer is created — OpenTUI's frame
 * scheduler uses real-time timers, so a renderer must never be built while
 * fake timers are active. The snapshot data is final at that point; no
 * further sampler tick is needed by the rendering tests. */
async function startWithSnapshot(
  options: Record<string, unknown>,
  execFile?: SamplerDeps["execFile"],
  cpuDelta?: CpuDelta,
): Promise<{ harness: Harness; cpu: CpuState }> {
  vi.useFakeTimers();
  const cpu = makeCpuState();
  vi.mocked(defaultSamplerDeps).mockReturnValue(makeDeps(execFile, cpu));
  const harness = await makeHarness(options);
  // t=0: first CPU/RAM tick (no CPU delta yet) + the GPU probe resolves +
  // the swap branch reads the meminfo fixture.
  await vi.advanceTimersByTimeAsync(0);
  // t=2 s: second CPU sample (default delta → dTotal 60, dIdle 42 → 30 %).
  cpu.set(cpuDelta?.user ?? 18, cpuDelta?.idle ?? 142);
  await vi.advanceTimersByTimeAsync(2000);
  vi.useRealTimers();
  return { harness, cpu };
}

// ---------------------------------------------------------------------------
// 1) A2 sidebar: full panel, sidebar-style percent, ▪ segment bars, colors
// ---------------------------------------------------------------------------

it("renders the A2 sidebar: bold localized title, heading + bar rows per metric, ▪ segment bars, severity colors", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar.renderOnce();
    // Wait for the full panel: the GPU block's nodes flush one frame after
    // the heading, so a title-only wait can return a partial frame.
    const frame = await sidebar.waitForFrame(
      (f) => f.includes("System resources") && f.includes("GPU 0") && f.includes("85 %"),
    );

    // Heading row: ▼ + bold localized title (the disclosure hit target).
    expect(frame).toContain("▼ System resources");
    // Percentages keep the sidebar style (explicit space before %).
    expect(frame).toContain("CPU");
    expect(frame).toContain("30 %");
    expect(frame).not.toContain("30%");
    expect(frame).toContain("RAM");
    expect(frame).toContain("50 %");
    expect(frame).toContain("8.0/16.0 GiB");
    // SWAP: the observed swap device rides the panel like RAM (the label is
    // invariant, like CPU/RAM/GPU — only the title is localized).
    expect(frame).toContain("SWAP");
    expect(frame).toContain("2.0/4.0 GiB");
    expect(frame).toContain("GPU 0");
    expect(frame).toContain("Test Card");
    expect(frame).toContain("3.0–8.0 GiB");
    expect(frame).toContain("85 %");
    // One segment bar per metric (▪ glyphs).
    expect(frame).toContain("▪");

    // Panel structure: the title row, ONE blank cell row below it (the
    // conditional paddingTop — present exactly while expanded with at least
    // one renderable metric), then TWO contiguous rows per metric — a
    // heading row and a bar row — with exactly one blank separator row
    // between metric groups (gap 1): none inside a group, no trailing
    // spacer. The order is CPU, RAM, GPUs, then SWAP last (the bottom of
    // the panel).
    const rows = frame.split("\n");
    const titleRow = rows.findIndex((row) => row.includes("System resources"));
    expect(titleRow).toBeGreaterThanOrEqual(0);
    const panel = rows.slice(titleRow, titleRow + 13);
    expect(panel).toHaveLength(13);
    // The single spacer row between the title and the first metric.
    expect(panel[1].trim(), JSON.stringify(panel[1])).toBe("");
    // CPU: the bold label + the observed model name on the heading row;
    // the percentage lives on the bar row below.
    expect(panel[2].trim()).toBe("CPU Test CPU Model");
    // RAM: label + full amount on the heading row (no percentage there).
    expect(panel[5].trim()).toBe("RAM 8.0/16.0 GiB");
    // GPU: bold index + name on the left, VRAM right-aligned on the SAME
    // row — the GPU group precedes SWAP.
    expect(panel[8]).toContain("GPU 0");
    expect(panel[8]).toContain("Test Card");
    expect(panel[8].trimEnd().endsWith("3.0–8.0 GiB")).toBe(true);
    // SWAP: LAST group, the same heading layout as RAM.
    expect(panel[11].trim()).toBe("SWAP 2.0/4.0 GiB");
    // Blank rows exactly at the group separators (relative 4, 7 and 10).
    expect(panel[4].trim(), JSON.stringify(panel[4])).toBe("");
    expect(panel[7].trim(), JSON.stringify(panel[7])).toBe("");
    expect(panel[10].trim(), JSON.stringify(panel[10])).toBe("");
    // Bar rows: the ▪ bar at the left, the right-aligned percentage.
    expect(panel[3].includes("▪")).toBe(true);
    expect(panel[3].trimEnd().endsWith("30 %")).toBe(true); // CPU
    expect(panel[6].trimEnd().endsWith("50 %")).toBe(true); // RAM
    expect(panel[9].trimEnd().endsWith("85 %")).toBe(true); // GPU
    expect(panel[12].trimEnd().endsWith("50 %")).toBe(true); // SWAP (last)

    // Severity colors come from the theme feedback tokens (never hardcoded):
    // CPU 30 % success, RAM/SWAP 50 % warning, GPU 85 % error.
    const captured = sidebar.captureSpans();
    expect(spansByText(captured, "30 %").some((s) => s.fg.equals(SUCCESS))).toBe(true);
    expect(spansByText(captured, "50 %").some((s) => s.fg.equals(WARNING))).toBe(true);
    expect(spansByText(captured, "85 %").some((s) => s.fg.equals(ERROR))).toBe(true);
    // The title is bold.
    const titleSpan = spansByText(captured, "System resources")[0];
    expect(titleSpan).toBeDefined();
    expect(getBaseAttributes(titleSpan.attributes) & TextAttributes.BOLD).not.toBe(0);
    // Bars: filled cells in the severity color, empty cells same glyph faint.
    expect(spansByText(captured, "▪".repeat(6)).some((s) => s.fg.equals(SUCCESS))).toBe(true); // CPU 30 %
    expect(spansByText(captured, "▪".repeat(14)).every((s) => s.fg.equals(FAINT))).toBe(true);
    expect(spansByText(captured, "▪".repeat(17)).some((s) => s.fg.equals(ERROR))).toBe(true); // GPU 85 %
    expect(spansByText(captured, "▪".repeat(3)).every((s) => s.fg.equals(FAINT))).toBe(true);
    const ramBar = spansByText(captured, "▪".repeat(10)); // RAM 50 %: 10 filled + 10 empty
    expect(ramBar.some((s) => s.fg.equals(WARNING))).toBe(true);
    expect(ramBar.some((s) => s.fg.equals(FAINT))).toBe(true);
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 1b) A2 sidebar: the visible bar starts exactly at the label column. The
//     old two-sibling-TextRenderable bar let an empty first span reserve a
//     column, shifting a zero-filled bar one cell right of its label.
// ---------------------------------------------------------------------------

it("bars start at the label's column for a zero-filled and a full bar", async () => {
  const cases = [
    { delta: { user: 0, idle: 200 }, pct: "0 %" }, // 0 filled: all-empty bar
    { delta: { user: 100, idle: 100 }, pct: "100 %" }, // 20 filled: all-filled bar
  ];
  for (const { delta, pct } of cases) {
    const { harness } = await startWithSnapshot({ locale: "en" }, undefined, delta);
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    try {
      await sidebar.renderOnce();
      const frame = await sidebar.waitForFrame(
        (f) => f.includes("System resources") && f.includes("GPU 0") && f.includes("85 %"),
      );
      const rows = frame.split("\n");
      const cpuRow = rows.find((row) => row.includes("CPU")) ?? "";
      const labelCol = cpuRow.indexOf("CPU");
      const barRow = rows.find((row) => row.includes("▪")) ?? "";
      const barCol = barRow.indexOf("▪");
      // The bar's first visible segment starts at the label's column...
      expect(barCol).toBe(labelCol);
      // ...and spans exactly the 20 segment cells (no reserved column).
      expect(barRow.slice(barCol, barCol + 20)).toBe("▪".repeat(20));
      expect(barRow.slice(barCol + 20, barCol + 21)).not.toContain("▪");
      // The percentage text still renders on the bar row (a valid zero
      // renders), right of the bar.
      expect(barRow).toContain(pct);
    } finally {
      await sidebar.dispose();
      renderRoots.splice(renderRoots.indexOf(sidebar), 1);
      harness.teardown();
    }
  }
});

// ---------------------------------------------------------------------------
// 2) Disclosure: ▼/▶ on triangle or title click; body vanishes when
//    collapsed; state persists across view remounts via plugin memory.
// ---------------------------------------------------------------------------

it("collapses on triangle or title click and restores; collapse state persists across remounts", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar.renderOnce();
    let frame = await sidebar.waitForFrame(
      (f) => f.includes("▼ System resources") && f.includes("85 %"),
    );
    const headerY = (): number =>
      frame.split("\n").findIndex((row) => row.includes("System resources"));

    // Click on the triangle: the body collapses to the heading only.
    await sidebar.mockMouse.click(0, headerY());
    frame = await sidebar.waitForFrame((f) => f.includes("▶ System resources"));
    expect(frame).not.toContain("85 %");
    expect(frame).not.toContain("▪");
    expect(frame).not.toContain("CPU");
    // Heading-only panel: every row below the heading is blank — no metric
    // content renders while collapsed (the padded metric container, and
    // with it the title spacer row, unmounts with the body; a fixed-grid
    // capture cannot distinguish a reserved blank row from the grid's own
    // blank filler, so the gating itself is structural: the spacer lives
    // inside the expanded `Show` and is conditioned on visible metrics).
    const belowHeader = frame.split("\n").slice(headerY() + 1);
    expect(
      belowHeader.every((row) => row.trim() === ""),
      JSON.stringify(belowHeader),
    ).toBe(true);

    // Click on the title (same hit target): the panel expands again.
    const titleX = frame.split("\n")[headerY()].indexOf("System");
    await sidebar.mockMouse.click(titleX, headerY());
    frame = await sidebar.waitForFrame(
      (f) => f.includes("▼ System resources") && f.includes("85 %"),
    );

    // Collapse once more, unmount the view, remount it: the state is
    // persisted in plugin memory, so it stays collapsed.
    await sidebar.mockMouse.click(0, headerY());
    await sidebar.waitForFrame((f) => f.includes("▶ System resources"));
    await sidebar.dispose();
    renderRoots.splice(renderRoots.indexOf(sidebar), 1);

    const sidebar2 = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar2.renderOnce();
    const remounted = await sidebar2.waitForFrame((f) => f.includes("▶ System resources"));
    expect(remounted).not.toContain("85 %");
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 3) Composer (B1): per-session line; suppressed exactly while the sidebar
//    is mounted for that session; collapsing does NOT re-enable it.
// ---------------------------------------------------------------------------

it("hides only the mounted session's composer line; collapsing keeps it hidden; unmount restores it", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    const rowOf = (frame: string, label: string): string =>
      frame.split("\n").find((row) => row.includes(label)) ?? "";

    // The host renders the composer slot for two sessions, one per labeled row.
    const composers = track(
      await testRender(
        () => (
          <box flexDirection="column">
            <box flexDirection="row">
              <text>{"[A] "}</text>
              {harness.composer.render({ sessionID: "A" })}
            </box>
            <box flexDirection="row">
              <text>{"[B] "}</text>
              {harness.composer.render({ sessionID: "B" })}
            </box>
          </box>
        ),
        { width: 60, height: 8 },
      ),
    );
    await composers.renderOnce();
    let frame = await composers.waitForFrame((f) => rowOf(f, "[A]").includes("GPU 0 85%"));
    // Exact compact order where there is room: CPU, RAM, then the GPUs,
    // then SWAP last (rightmost).
    expect(rowOf(frame, "[A]").trimEnd()).toBe("[A] CPU 30% RAM 50% GPU 0 85% SWAP 50%");
    expect(rowOf(frame, "[B]")).toContain("GPU 0 85%");

    // Mount the sidebar for session A only (real JSX; sentinel fires).
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar.renderOnce();

    // Only A's line disappears; B's stays on its own row.
    frame = await composers.waitForFrame((f) => !rowOf(f, "[A]").includes("CPU 30%"));
    expect(rowOf(frame, "[A]")).not.toContain("CPU 30%");
    expect(rowOf(frame, "[B]")).toContain("CPU 30%");

    // Collapsing A's sidebar must NOT re-enable its compact line (mounted ≠
    // expanded).
    const sidebarFrame = sidebar.captureCharFrame();
    const headerY = sidebarFrame.split("\n").findIndex((row) => row.includes("System resources"));
    await sidebar.mockMouse.click(0, headerY);
    await sidebar.waitForFrame((f) => f.includes("▶ System resources"));
    expect(rowOf(composers.captureCharFrame(), "[A]")).not.toContain("CPU 30%");

    // Unmount A's sidebar: its line comes back; B was never affected.
    await sidebar.dispose();
    renderRoots.splice(renderRoots.indexOf(sidebar), 1);
    frame = await composers.waitForFrame((f) => rowOf(f, "[A]").includes("CPU 30%"));
    expect(rowOf(frame, "[A]")).toContain("RAM 50%");
    expect(rowOf(frame, "[B]")).toContain("GPU 0 85%");
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4) Narrow composer: entire tokens only — complete trailing tokens dropped,
//    never a partial token or a second line (host stacks claims in a column).
// ---------------------------------------------------------------------------

it("narrow composer shows entire tokens only (no partial token, no wrap)", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    // 25 cells fit exactly "CPU 30% RAM 50% GPU 0 85%" (7 + 1 + 7 + 1 + 9);
    // SWAP — the trailing token — is dropped whole (it would need 34), the
    // first omitted when the slot runs out. The host stacks composer claims
    // in a column, so the widget is stretched to the full slot width (root
    // renderable here).
    const wide = track(
      await testRender(() => harness.composer.render({ sessionID: "A" }), {
        width: 25,
        height: 4,
      }),
    );
    await wide.renderOnce();
    let frame = await wide.waitForFrame((f) => f.includes("CPU 30%"));
    expect(frame.split("\n")[0].trimEnd()).toBe("CPU 30% RAM 50% GPU 0 85%");
    expect(frame).not.toContain("SWAP");

    // 15 cells fit "CPU 30% RAM 50%" (7 + 1 + 7): GPU (would need 25) and
    // SWAP (would need 34) drop whole, never halved.
    const mid = track(
      await testRender(() => harness.composer.render({ sessionID: "B" }), {
        width: 15,
        height: 4,
      }),
    );
    await mid.renderOnce();
    frame = await mid.waitForFrame((f) => f.includes("CPU 30%"));
    expect(frame.split("\n")[0].trimEnd()).toBe("CPU 30% RAM 50%");
    expect(frame).not.toContain("SWAP");
    expect(frame).not.toContain("GPU");

    // 10 cells fit only the first token.
    const narrow = track(
      await testRender(() => harness.composer.render({ sessionID: "C" }), {
        width: 10,
        height: 4,
      }),
    );
    await narrow.renderOnce();
    frame = await narrow.waitForFrame((f) => f.includes("CPU 30%"));
    expect(frame.split("\n")[0].trimEnd()).toBe("CPU 30%");
    expect(frame).not.toContain("RAM");
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4b) Composer (B1) measurement: the measurable box stays mounted while
//     nothing fits (zero height), and the line regrows when the slot widens.
// ---------------------------------------------------------------------------

it("compact line stays measurable when nothing fits, contributes no row, and regrows on resize", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    // 5 cells fit NO token ("CPU 30%" is 7 cells): the widget must contribute
    // no visible line — yet stay mounted so the width can be re-measured on
    // resize. Unmounting it here would freeze the fit at this narrow width.
    const composer = track(
      await testRender(() => harness.composer.render({ sessionID: "A" }), {
        width: 5,
        height: 4,
      }),
    );
    await composer.renderOnce();
    let frame = await composer.waitForFrame(() => true);
    expect(frame.trim()).toBe(""); // no token, no empty line contributed

    // Widen the slot: the measured width updates (the box was never
    // unmounted) and the line regrows with the longest fitting prefix.
    // 20 cells hold "CPU 30% RAM 50%" (15); GPU (would need 25) and SWAP
    // (would need 34) drop whole.
    composer.resize(20, 4);
    frame = await composer.waitForFrame((f) => f.includes("CPU 30%"));
    expect(frame.split("\n")[0].trimEnd()).toBe("CPU 30% RAM 50%");
    expect(frame).not.toContain("SWAP");
    expect(frame).not.toContain("GPU");
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4c) Composer (B1) colors: as in the approved demo, the label stays
//     neutral and only the percentage carries the severity color.
// ---------------------------------------------------------------------------

it("compact line colors only the percentage (labels stay neutral, as in the demo)", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    const composer = track(
      await testRender(() => harness.composer.render({ sessionID: "A" }), {
        width: 60,
        height: 4,
      }),
    );
    await composer.renderOnce();
    await composer.waitForFrame((f) => f.includes("GPU 0 85%"));
    const captured = composer.captureSpans();
    // Labels are neutral (theme base) — never severity-colored. SWAP is an
    // invariant label like CPU/RAM/GPU.
    for (const label of ["CPU", "RAM", "SWAP", "GPU 0"]) {
      const spans = spansByText(captured, label);
      expect(spans.length, label).toBeGreaterThan(0);
      expect(
        spans.every((s) => s.fg.equals(BASE)),
        label,
      ).toBe(true);
    }
    // Only the percentages carry the severity colors (30 success; the 50 %
    // of both RAM and SWAP warning; 85 error).
    expect(spansByText(captured, "30%").every((s) => s.fg.equals(SUCCESS))).toBe(true);
    expect(spansByText(captured, "50%").every((s) => s.fg.equals(WARNING))).toBe(true);
    expect(spansByText(captured, "85%").every((s) => s.fg.equals(ERROR))).toBe(true);
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4d) Sidebar (A2): an activity-only GPU bar row (no VRAM — e.g. a real
//     unified-VRAM APU card) stays right-aligned at the same right edge as
//     the CPU bar's percentage, instead of landing on the left.
// ---------------------------------------------------------------------------

it("GPU activity-only bar row is right-aligned at the CPU bar's right edge", async () => {
  // N/A memory fields → activity without a VRAM pair (the Linux APU shape).
  const { harness } = await startWithSnapshot({ locale: "en" }, (file) =>
    file === "nvidia-smi"
      ? Promise.resolve({ ok: true, stdout: "GPU-abc,Test Card,0000:01:00.0,85,N/A,N/A" })
      : Promise.resolve({ ok: false, reason: "spawn-error" }),
  );
  try {
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar.renderOnce();
    const frame = await sidebar.waitForFrame(
      (f) => f.includes("System resources") && f.includes("GPU 0") && f.includes("85 %"),
    );
    const rows = frame.split("\n");
    const cpuBarRow = rows.find((r) => r.includes("30 %")) ?? "";
    const gpuBarRow = rows.find((r) => r.includes("85 %")) ?? "";
    expect(gpuBarRow.trimEnd().endsWith("85 %")).toBe(true);
    // Both bar rows end at the same right edge (the row's right border),
    // so the activity-only row aligns with the CPU percentage.
    expect(cpuBarRow.trimEnd().length).toBe(gpuBarRow.trimEnd().length);
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4d-2) A2 sidebar: the exceptional narrow-width GPU VRAM fallback — the
//       heading keeps the index (the name yields), and the FULL VRAM string
//       renders on its own row after the bar row (never dropped).
// ---------------------------------------------------------------------------

it("narrow width 13: the GPU heading keeps the index and the full VRAM renders on its own row after the bar", async () => {
  // Standard fixture: "GPU 0" (5) + gap + "3.0–8.0 GiB" (11) = 17 cells —
  // the heading cannot hold index + VRAM at width 13, while the amount
  // alone (11 cells) does. The VRAM is never dropped: heading "GPU 0"
  // (no name — it yields to the index on the fallback), bar row directly
  // below (heading + bar stay adjacent), then the FULL VRAM string.
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 13,
        height: 24,
      }),
    );
    await sidebar.renderOnce();
    const frame = await sidebar.waitForFrame(
      (f) => f.includes("GPU 0") && f.includes("85 %") && f.includes("3.0–8.0 GiB"),
    );
    const rows = frame.split("\n");
    const headingRow = rows.findIndex((row) => row.includes("GPU 0"));
    expect(headingRow).toBeGreaterThanOrEqual(0);
    // The heading keeps the index only: the name and the VRAM both yield.
    expect(rows[headingRow]).not.toContain("Test Card");
    expect(rows[headingRow]).not.toContain("3.0–8.0 GiB");
    // Directly below the heading: the activity bar row (the bar shrinks —
    // the percentage + one separator cell leave 8 cells — but stays).
    expect(rows[headingRow + 1].includes("▪")).toBe(true);
    expect(rows[headingRow + 1].trimEnd().endsWith("85 %")).toBe(true);
    // Then the FULL VRAM string on its own row (never clipped, never dropped).
    expect(rows[headingRow + 2].trim()).toBe("3.0–8.0 GiB");
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4e) Suppression refcount: two simultaneous sidebar mounts of the SAME
//     session; disposing one must NOT re-enable the compact line (a presence
//     Set would drop the session on the first unmount).
// ---------------------------------------------------------------------------

it("refcounts simultaneous sidebar mounts: unmounting one copy keeps the line suppressed", async () => {
  const { harness } = await startWithSnapshot({ locale: "en" });
  try {
    const rowOf = (frame: string, label: string): string =>
      frame.split("\n").find((row) => row.includes(label)) ?? "";

    const composer = track(
      await testRender(
        () => (
          <box flexDirection="row">
            <text>{"[A] "}</text>
            {harness.composer.render({ sessionID: "A" })}
          </box>
        ),
        { width: 60, height: 4 },
      ),
    );
    await composer.renderOnce();
    let frame = await composer.waitForFrame((f) => rowOf(f, "[A]").includes("CPU 30%"));
    expect(rowOf(frame, "[A]")).toContain("CPU 30%");

    // Two simultaneous sidebar mounts for the SAME session (the host may
    // hold the slot tree twice). The line is suppressed...
    const sidebar1 = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar1.renderOnce();
    frame = await composer.waitForFrame((f) => !rowOf(f, "[A]").includes("CPU 30%"));
    expect(rowOf(frame, "[A]")).not.toContain("CPU 30%");

    const sidebar2 = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar2.renderOnce();

    // ...and disposing only ONE of the two mounts keeps it suppressed (the
    // refcount is 1, not 0).
    await sidebar1.dispose();
    renderRoots.splice(renderRoots.indexOf(sidebar1), 1);
    await composer.flush();
    frame = composer.captureCharFrame();
    expect(rowOf(frame, "[A]")).not.toContain("CPU 30%");

    // Only after the LAST mount is disposed does the line come back.
    await sidebar2.dispose();
    renderRoots.splice(renderRoots.indexOf(sidebar2), 1);
    frame = await composer.waitForFrame((f) => rowOf(f, "[A]").includes("CPU 30%"));
    expect(rowOf(frame, "[A]")).toContain("RAM 50%");
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 5) Locale: explicit options.locale (including regional tags) overrides the
//    host; unset resolves from the host launch locale / Intl.
// ---------------------------------------------------------------------------

it("locale: explicit options.locale overrides the host (es, fr, regional tag)", async () => {
  const cases: Array<{
    option: string;
    title: string;
    amount: string;
    swapAmount: string;
  }> = [
    {
      option: "es",
      title: CATALOGS.es.title,
      amount: "8,0/16,0 GiB",
      swapAmount: "2,0/4,0 GiB",
    },
    {
      option: "fr",
      title: CATALOGS.fr.title,
      amount: "8,0/16,0 GiB",
      swapAmount: "2,0/4,0 GiB",
    },
    {
      // Regional tag → base locale.
      option: "es-MX",
      title: CATALOGS.es.title,
      amount: "8,0/16,0 GiB",
      swapAmount: "2,0/4,0 GiB",
    },
  ];
  for (const { option, title, amount, swapAmount } of cases) {
    const { harness } = await startWithSnapshot({ locale: option });
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    try {
      await sidebar.renderOnce();
      // Wait for the GPU content too (it flushes one frame after the heading).
      const frame = await sidebar.waitForFrame((f) => f.includes(title) && f.includes("85 %"));
      expect(frame).toContain(`▼ ${title}`);
      // Only the title is localized: labels and tokens stay invariant —
      // including the SWAP label and the sidebar's "N %" style.
      expect(frame).toContain("CPU");
      expect(frame).toContain("30 %");
      expect(frame).toContain("SWAP");
      expect(frame).toContain("50 %");
      expect(frame).toContain("85 %");
      // The RAM and SWAP amounts use the CLDR decimal separator of the
      // locale (the base es and fr locales both use the comma).
      expect(frame).toContain(amount);
      expect(frame).toContain(swapAmount);
    } finally {
      // Dispose this renderer BEFORE the next loop iteration's
      // startWithSnapshot re-enters fake timers: OpenTUI's frame scheduler
      // needs real timers while a renderer is alive.
      await sidebar.dispose();
      renderRoots.splice(renderRoots.indexOf(sidebar), 1);
      harness.teardown();
    }
  }
});

it("locale: unset option resolves from the host launch locale / Intl", async () => {
  // Blank the host launch locale variables (a host boundary): detection then
  // falls to the Intl runtime locale, as in the approved resolution order.
  vi.stubEnv("LC_ALL", "");
  vi.stubEnv("LC_MESSAGES", "");
  vi.stubEnv("LANG", "");
  const resolved = resolveLocale(undefined, { LC_ALL: "", LC_MESSAGES: "", LANG: "" });
  expect(["en", "es", "fr"]).toContain(resolved);

  const { harness } = await startWithSnapshot({});
  try {
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar.renderOnce();
    const frame = await sidebar.waitForFrame((f) => f.includes(CATALOGS[resolved].title));
    expect(frame).toContain(`▼ ${CATALOGS[resolved].title}`);
  } finally {
    harness.teardown();
  }
});

// ---------------------------------------------------------------------------
// 6) Teardown: sampling stops, the in-flight GPU probe is aborted, both slot
//    disposers run once, and a fresh setup reloads a new generation.
// ---------------------------------------------------------------------------

it("tears down cleanly (timer, abort, no late ticks, disposers) and reloads a fresh generation", async () => {
  vi.useFakeTimers();
  const cpu = makeCpuState();
  let cpusCalls = 0;
  let gpuSignal: AbortSignal | undefined;
  const base = makeDeps(
    (
      file: string,
      _args: readonly string[],
      _bounds: unknown,
      signal?: AbortSignal,
    ): Promise<ExecOutcome> => {
      if (file !== "nvidia-smi") return Promise.resolve({ ok: false, reason: "spawn-error" });
      gpuSignal = signal;
      // Stays in flight until aborted (proves teardown cancels the probe).
      return new Promise<ExecOutcome>((resolve) => {
        const onAbort = (): void => resolve({ ok: false, reason: "aborted" });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    cpu,
  );
  const deps: SamplerDeps = {
    ...base,
    cpus: (): CpuCore[] => {
      cpusCalls += 1;
      return base.cpus();
    },
  };
  vi.mocked(defaultSamplerDeps).mockReturnValue(deps);

  // Idempotent teardowns in a finally: both plugin generations are cleaned
  // up even when an assertion below fails. No renderer is created in this
  // test: it stays on the fake clock (renderers need real-time timers), and
  // the late-write suppression itself is covered by the sampler unit tests.
  let teardown1: (() => void) | undefined;
  let teardown2: (() => void) | undefined;
  try {
    const harness = await makeHarness({ locale: "en" });
    let done1 = false;
    teardown1 = () => {
      if (done1) return;
      done1 = true;
      harness.teardown();
    };
    await vi.advanceTimersByTimeAsync(0);
    expect(cpusCalls).toBeGreaterThan(0);
    expect(gpuSignal).toBeDefined();
    expect(gpuSignal?.aborted).toBe(false);

    // Teardown: aborts the in-flight probe, stops the timers, disposes both
    // slots (the spies record the calls — they are never invoked manually).
    teardown1();
    expect(gpuSignal?.aborted).toBe(true);
    expect(harness.captured.disposers).toHaveLength(2);
    for (const dispose of harness.captured.disposers) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }

    // The timers are cleared: a long advance on the same clock produces no
    // new CPU reads.
    const callsAfter = cpusCalls;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(cpusCalls).toBe(callsAfter);

    // Reload-safe: a fresh setup on the same mocked deps starts a new
    // generation.
    const harness2 = await makeHarness({ locale: "en" });
    let done2 = false;
    teardown2 = () => {
      if (done2) return;
      done2 = true;
      harness2.teardown();
    };
    await vi.advanceTimersByTimeAsync(0);
    expect(cpusCalls).toBeGreaterThan(callsAfter);
    teardown2();
  } finally {
    teardown1?.();
    teardown2?.();
  }
});

// ---------------------------------------------------------------------------
// 7) Bar fill is instantaneous (no animation) + resize safety, real timers
//    end to end: the sampler ticks on its real 2 s cadence and OpenTUI's
//    frame scheduler needs real timers anyway, so this test never enables
//    fake timers (a renderer built under fake timers would orphan the
//    sampler intervals). The fill lands on the new reading in the SAME frame
//    the percentage updates — no tween, no intermediate states — and a width
//    decrease drops the bars cleanly (the percentages stay right-aligned,
//    the width-dependent heading content yields to the labels) while widening
//    restores everything. Must finish before the 6 s tick re-baselines the
//    unchanged counters (a zero delta hides the CPU).
// ---------------------------------------------------------------------------

it("fills the bar instantly on each new reading and survives width changes", async () => {
  const cpu = makeCpuState();
  vi.mocked(defaultSamplerDeps).mockReturnValue(makeDeps(undefined, cpu));
  const harness = await makeHarness({ locale: "en" });
  try {
    const sidebar = track(
      await testRender(() => harness.sidebar.render({ sessionID: "A" }), {
        width: 40,
        height: 20,
      }),
    );
    await sidebar.renderOnce();
    // The GPU probe resolves during setup: the GPU block renders first.
    await sidebar.waitForFrame((f) => f.includes("GPU 0") && f.includes("85 %"));

    /** Filled cells of the CPU bar: the SUCCESS-colored ▪ runs (CPU is the
     * only success-severity metric at 30/45 %; empty cells render faint). */
    const cpuFilled = (): number =>
      allSpans(sidebar.captureSpans())
        .filter((span) => /^▪+$/.test(span.text.trim()) && span.fg.equals(SUCCESS))
        .reduce((sum, span) => sum + span.text.trim().length, 0);

    // First CPU delta (t ≈ 2 s): 30 % → the bar renders 6 filled cells in
    // the SAME frame as the percentage — no tween to wait for.
    cpu.set(18, 142);
    await sleep(2100);
    let frame = await sidebar.waitForFrame((f) => f.includes("30 %"));
    expect(frame).toContain("30 %");
    expect(cpuFilled()).toBe(6);

    // Second sample (t ≈ 4 s): 45 % → percentage AND fill land together,
    // already at the final value (instantaneous, no animation).
    cpu.set(36, 164);
    await sleep(2000);
    frame = await sidebar.waitForFrame((f) => f.includes("45 %"));
    expect(frame).toContain("45 %");
    expect(cpuFilled()).toBe(9);

    // Shrink to a width where every bar drops (each percentage leaves no
    // cell for it: total 0): the percentages stay right-aligned, the bars
    // vanish entirely (no wasted column), and the width-dependent heading
    // content (the CPU name) yields to the label.
    sidebar.resize(5, 20);
    const narrow = await sidebar.waitForFrame((f) => f.includes("45 %") && !f.includes("▪"));
    expect(narrow).not.toContain("▪");
    expect(narrow).toContain("45 %"); // CPU (live value)
    expect(narrow).toContain("50 %"); // RAM and SWAP
    expect(narrow).toContain("85 %"); // GPU activity
    expect(narrow).not.toContain("Test CPU Model"); // no meaningful room left

    // Widen back: the bars re-render at the current reading, the heading
    // content returns — all before the 6 s tick re-baselines the unchanged
    // counters (a zero delta would hide the CPU).
    sidebar.resize(40, 20);
    const wide = await sidebar.waitForFrame((f) => f.includes("45 %") && f.includes("▪"));
    expect(wide).toContain("8.0/16.0 GiB");
    expect(wide).toContain("2.0/4.0 GiB");
    expect(wide).toContain("Test CPU Model");
    await sidebar.waitForVisualIdle();
    expect(cpuFilled()).toBe(9); // CPU 45 % of 20 cells
  } finally {
    harness.teardown();
  }
}, 15_000);
