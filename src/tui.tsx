/**
 * System resources — native OpenCode TUI plugin (approved scope: A2 sidebar
 * + B1 compact line, EN/ES/FR).
 *
 * - Sidebar (`sidebar.content`): the approved A2 panel — a localized bold
 *   "System resources" heading behind a clickable ▼/▶ disclosure row (the
 *   whole row is the hit target; default expanded, persisted in plugin
 *   memory when the host provides it, component-local fallback otherwise),
 *   then two contiguous rows per metric: a heading row (bold CPU plus the
 *   observed model name within its leftover budget; RAM/SWAP plus their
 *   used/total GiB amount — on the heading while it fits, on its own row at
 *   exceptional widths, never clipped mid-number; bold "GPU i" with the
 *   index label and the full VRAM amount first, the sanitized name only in
 *   the leftover budget) and a bar row (the 20-cell vertically centered `▪`
 *   segment bar at the left — filled cells in the severity color, empty ones
 *   faint, rendered directly from the view model with no animation — with
 *   the right-aligned severity-colored percentage). One blank cell row
 *   follows the title while the panel is expanded with at least one
 *   renderable metric; one cell separates metric groups, none inside them;
 *   the order is CPU, RAM, GPUs, then SWAP last (the bottom of the panel).
 *   A memory-only GPU has its heading only — no empty bar row. Missing
 *   fields vanish; a valid zero renders; activity is never derived from
 *   memory figures; no shared-VRAM figure is shown.
 * - Composer (`session.composer.top`): the approved B1 one-line atomic
 *   tokens ("CPU 42%", "RAM 61%", "GPU 0 55%", "SWAP 12%" — no space before
 *   %, no GPU name, neutral label with only the percentage severity-colored,
 *   as in the approved demo), CPU/RAM first, then GPUs with known activity,
 *   then SWAP last — all in deterministic order (SWAP being the trailing
 *   token, it is the first omitted when the slot width runs out). The longest
 *   complete prefix that fits
 *   the measured slot width is rendered; while the width is unknown the row
 *   wraps its atomic tokens into a hidden second line (height 1, overflow
 *   hidden, flexShrink 0 per token) instead of truncating mid-token. The
 *   measurable box stays mounted while tokens exist and the sidebar is
 *   absent — at zero height when nothing fits, so a resize that fits again
 *   regrows the line — and the widget is suppressed exactly while the host
 *   mounts the sidebar for that session (per-session refcount sentinel —
 *   collapsing the panel does NOT re-enable it). Note: the host stacks
 *   `session.composer.top` claims vertically, so this line sits above the
 *   prompt area rather than inside the prompt input.
 *
 * Data: one {@link ResourceSampler} per plugin setup (default 2 s CPU/RAM +
 * 6 s GPU discovery/swap cadences; the CPU model name is sampled once per
 * start; the Node imports run in the TUI's local process, so readings are
 * of the local host even with a remote server). No polling until `start()`;
 * teardown stops the sampler synchronously (clears timers, aborts the
 * in-flight probes, suppresses late writes) and disposes both slots — no
 * async work after cleanup, and a plugin hot reload simply starts a fresh
 * generation.
 *
 * JSX note: the host transpiles plugin TSX with the Solid compiler, which
 * makes child expressions reactive; children are written as plain
 * expressions (the type-checked form), never as explicit accessor
 * functions.
 */
import { Plugin } from "@opencode/plugin/tui";
import type { BoxRenderable, RGBA } from "@opentui/core";
import { createMemo, createSignal, For, Show, onCleanup, onMount, type JSX } from "solid-js";
import type { Store } from "solid-js/store";
import { createLocalizer, resolveLocale, type Localizer } from "./i18n.ts";
import {
  buildCompactView,
  buildSidebarView,
  fitTokens,
  type CompactToken,
  type MetricBlock,
  type Severity,
} from "./view.ts";
import { ResourceSampler, defaultSamplerDeps } from "./sampler.ts";
import type { SystemResourcesSnapshot } from "./metrics.ts";

export default Plugin.define({
  id: "system-resources",
  setup(context) {
    // ---- locale + localizer (options.locale; auto-detect; English fallback)
    const localizer: Localizer = createLocalizer(resolveLocale(context.options.locale));
    const theme = context.theme;

    // ---- shared reactive data (one sampler per setup; widgets never poll)
    const [snapshot, setSnapshot] = createSignal<SystemResourcesSnapshot | undefined>(undefined);
    // Deps are passed explicitly (not left to the constructor default) so
    // every consumer of this module — including tests that substitute the
    // sampler module — controls exactly which host boundaries run.
    const sampler = new ResourceSampler(setSnapshot, {
      deps: defaultSamplerDeps(),
    });
    sampler.start();

    // ---- sidebar-mount sentinels (per-session refcount, official sessionID)
    // A real count, not a presence set: the host may hold two simultaneous
    // mounts of the same session's slot, and disposing one of them must NOT
    // re-enable that session's compact line (the count only reaches zero when
    // the last mount is gone).
    const [sidebarSessions, setSidebarSessions] = createSignal<Map<string, number>>(new Map());
    const addSidebarSession = (sessionID: string): void => {
      const next = new Map(sidebarSessions());
      next.set(sessionID, (next.get(sessionID) ?? 0) + 1);
      setSidebarSessions(next);
    };
    const removeSidebarSession = (sessionID: string): void => {
      const next = new Map(sidebarSessions());
      const count = next.get(sessionID) ?? 0;
      if (count <= 1) next.delete(sessionID);
      else next.set(sessionID, count - 1);
      setSidebarSessions(next);
    };

    // ---- disclosure state: shared plugin memory when the host provides it
    // (survives view remounts and hot reloads), component-local fallback
    // otherwise — failure-safe either way, default expanded.
    type ViewState = { open: boolean };
    let viewStore:
      readonly [Store<ViewState>, (mutation: (draft: ViewState) => void) => void] | undefined;
    try {
      viewStore = context.storage.memory("view", { initial: { open: true } });
    } catch {
      viewStore = undefined;
    }

    // ---- severity colors: theme feedback tokens only (the warning hue is
    // whatever the user's theme defines — never a hardcoded palette).
    const severityColor = (severity: Severity): RGBA =>
      severity === "error"
        ? theme.text.feedback.error.base
        : severity === "warning"
          ? theme.text.feedback.warning.base
          : theme.text.feedback.success.base;

    // Measure a widget's actual laid-out width (cells) for the view's
    // width-dependent decisions. `onSizeChange` fires on the initial layout
    // and every resize; the `onMount` read is a best-effort first pass.
    const useMeasuredWidth = () => {
      let node: BoxRenderable | undefined;
      const [width, setWidth] = createSignal<number | undefined>(undefined);
      // Solid `Ref` callback (the runtime also passes null on unmount).
      const ref = (n: BoxRenderable | null): void => {
        if (n !== null) node = n;
      };
      const measure = (): void => {
        if (node !== undefined && node.width > 0) setWidth(node.width);
      };
      onMount(measure);
      return { ref, width, measure };
    };

    // One metric bar row: the segmented `▪` bar (left) and its right-aligned
    // severity-colored percentage, separated by at least one cell. The bar
    // renders the view model's counts directly — no animation: one text item
    // carries the two inline spans (the filled run in the severity color,
    // the empty run faint, same glyph; an empty first span must not reserve
    // a column and shift the bar away from the label), and the percentage is
    // a separate text (`marginLeft: auto` keeps it right-aligned even when
    // the bar text is absent) that always shows the latest measured value.
    // `filled` and `total` are read from the same view block within one
    // reactive evaluation, so they can never disagree (no clamp needed).
    const Bar = (props: {
      readonly filled: number;
      readonly total: number;
      readonly color: RGBA;
      readonly pctText: string;
    }): JSX.Element => {
      return (
        <box
          flexDirection="row"
          justifyContent="space-between"
          flexWrap="no-wrap"
          overflow="hidden"
        >
          {/* A dropped bar (total 0 at a tiny width) renders no bar text at
              all: an empty text item would still waste a column. */}
          <Show when={props.total > 0}>
            <text flexShrink={0}>
              <span style={{ fg: props.color }}>{"▪".repeat(props.filled)}</span>
              <span style={{ fg: theme.text.faint }}>{"▪".repeat(props.total - props.filled)}</span>
            </text>
          </Show>
          <text fg={props.color} marginLeft="auto">
            {props.pctText}
          </text>
        </box>
      );
    };

    // One CPU/RAM/SWAP block: heading row (bold invariant label + optional
    // CPU model name + optional RAM/SWAP amount) and bar row. The block is
    // taken as a LIVE ACCESSOR prop (never destructured) so one mounted
    // instance can serve every snapshot: Solid's non-keyed `Show` re-runs
    // its callback only on truthiness flips, and the accessor it passes
    // stays live, so each snapshot's freshly allocated view blocks flow
    // through the same component reactively.
    const MetricGroup = (props: { readonly block: () => MetricBlock }): JSX.Element => {
      return (
        <box flexDirection="column" gap={0}>
          {/* Heading row: bold label; the CPU name and the RAM/SWAP amount
              (while it fits beside the label) follow with gap 1. The
              percentage lives on the bar row, so it shares no width here. */}
          <box flexDirection="row" gap={1}>
            <text fg={theme.text.base}>
              <strong>{props.block().label}</strong>
            </text>
            <Show when={props.block().name !== undefined}>
              <text fg={theme.text.muted}>{props.block().name}</text>
            </Show>
            <Show when={props.block().amount !== undefined && !props.block().amountOnOwnRow}>
              <text fg={theme.text.muted}>{props.block().amount}</text>
            </Show>
          </box>
          {/* Exceptional narrow-width fallback: the FULL amount on its own
              row (never clipped, never dropped) when the heading row cannot
              hold label + amount together. */}
          <Show when={props.block().amountOnOwnRow === true}>
            <text fg={theme.text.muted}>{props.block().amount}</text>
          </Show>
          <Bar
            filled={props.block().bar.filled}
            total={props.block().bar.filled + props.block().bar.empty}
            color={severityColor(props.block().severity)}
            pctText={props.block().pctText}
          />
        </box>
      );
    };

    // ---- A2 sidebar widget
    const SidebarWidget = (): JSX.Element => {
      const measured = useMeasuredWidth();
      // Disclosure: shared store when available, else component-local.
      const [localOpen, setLocalOpen] = createSignal(true);
      const open = (): boolean => (viewStore === undefined ? localOpen() : viewStore[0].open);
      const toggle = (): void => {
        if (viewStore !== undefined) {
          // Host contract (OpenCode 2.4.3 plugin memory): the setter runs the
          // mutator through Solid `produce`, so the callback's return value is
          // ignored — the mutator MUST mutate the draft in place (returning a
          // new object is a silent no-op on that host).
          viewStore[1]((draft) => {
            draft.open = !draft.open;
          });
        } else {
          setLocalOpen((prev) => !prev);
        }
      };
      const view = createMemo(() =>
        buildSidebarView({ snapshot: snapshot(), localizer, width: measured.width() }),
      );
      // Stable device ids for the keyed GPU list: each item is keyed by a
      // primitive, so reconciliation (===) keeps it mounted across snapshots
      // instead of recreating it every time the view model allocates fresh
      // block objects.
      const gpuIds = createMemo(() => view().gpus.map((gpu) => gpu.id));
      // True when at least one metric block is renderable: the title is
      // separated from the metrics by exactly one blank cell row only then —
      // a collapsed or metric-less panel gets no spacer row.
      const hasMetrics = createMemo(
        () =>
          view().cpu !== undefined ||
          view().ram !== undefined ||
          view().swap !== undefined ||
          view().gpus.length > 0,
      );

      // One GPU block: heading row (bold "GPU i" + the sanitized name in
      // the leftover budget after index + full VRAM, VRAM right-aligned on
      // the SAME row while the heading holds it), the activity bar row when
      // activity is known, and — in the exceptional narrow-width fallback —
      // the FULL VRAM string on its own row after the bar (so heading and
      // bar stay adjacent; directly under the heading for a memory-only
      // GPU). Resolves its block from the live view by id, so the keyed
      // item never needs recreating.
      const GpuItem = (props: { readonly gpuId: string }): JSX.Element => {
        const gpu = createMemo(() => view().gpus.find((block) => block.id === props.gpuId));
        return (
          <Show when={gpu()}>
            {(block) => (
              <box flexDirection="column" gap={0}>
                {/* Heading: bold index (never hidden) + name; VRAM right on
                    the same row while the heading holds index + full amount
                    (single left child — the cluster box — plus the optional
                    right VRAM text; with only one child present,
                    space-between lands it on the row's left edge, e.g. a
                    real unified-VRAM AMD card). */}
                <box flexDirection="row" justifyContent="space-between" gap={1}>
                  <box flexDirection="row" gap={1}>
                    <text fg={theme.text.base}>
                      <strong>{`GPU ${block().index}`}</strong>
                    </text>
                    <Show when={block().name !== undefined}>
                      <text fg={theme.text.muted}>{block().name}</text>
                    </Show>
                  </box>
                  <Show when={block().vram !== undefined && block().vramOnOwnRow !== true}>
                    <text fg={theme.text.muted}>{block().vram}</text>
                  </Show>
                </box>
                {/* Activity bar row: only when activity is known. */}
                <Show when={block().activity}>
                  {(activity) => (
                    <Bar
                      filled={activity().bar.filled}
                      total={activity().bar.filled + activity().bar.empty}
                      color={severityColor(activity().severity)}
                      pctText={activity().text}
                    />
                  )}
                </Show>
                {/* Exceptional narrow-width fallback: the FULL VRAM string
                    on its own row (never clipped, never dropped) when the
                    heading cannot hold index + amount — after the bar row
                    when activity exists, so heading and bar stay adjacent. */}
                <Show when={block().vramOnOwnRow === true}>
                  <text fg={theme.text.muted}>{block().vram}</text>
                </Show>
              </box>
            )}
          </Show>
        );
      };

      return (
        <box ref={measured.ref} onSizeChange={measured.measure} flexDirection="column" gap={0}>
          {/* Heading row: direction triangle + localized bold title; the whole
              row is the disclosure hit target (mouseDown). */}
          <box flexDirection="row" gap={1} onMouseDown={toggle}>
            <text fg={theme.text.base}>{open() ? "▼" : "▶"}</text>
            <text fg={theme.text.base}>
              <strong>{view().title}</strong>
            </text>
          </box>
          {/* Collapsed: only the heading above remains; the mount sentinel,
              the sampler and the composer suppression are untouched. */}
          <Show when={open()}>
            {/* Metric groups: one cell between groups (gap 1), none inside a
                group — the heading and its bar stay contiguous (approved
                layout). The outer box keeps gap 0; the container adds one
                blank cell row above itself (paddingTop) ONLY while at least
                one metric is renderable, so the title is separated from the
                metrics by exactly one blank row when the panel is expanded
                with content — a collapsed or metric-less panel gets none
                (the padded container lives inside the expanded `Show`).
                CPU, RAM, and SWAP share the MetricGroup renderer; the order
                is CPU, RAM, GPUs, then SWAP last (the bottom of the panel).
                Each `Show` passes its block as a live accessor so one
                mounted instance per metric serves every snapshot. */}
            <box flexDirection="column" gap={1} paddingTop={hasMetrics() ? 1 : 0}>
              <Show when={view().cpu}>{(cpu) => <MetricGroup block={cpu} />}</Show>
              <Show when={view().ram}>{(ram) => <MetricGroup block={ram} />}</Show>
              <For each={gpuIds()}>{(gpuId) => <GpuItem gpuId={gpuId} />}</For>
              {/* SWAP renders LAST — the bottom of the sidebar, after the GPU
                  list — with the same MetricGroup layout as RAM. */}
              <Show when={view().swap}>{(swap) => <MetricGroup block={swap} />}</Show>
            </box>
          </Show>
        </box>
      );
    };

    // Mount sentinel: reports (and unreports) that the host mounted the
    // sidebar for a session. Scoped by the official slot's sessionID; the
    // refcount handles multiple simultaneous mounts.
    const MountSentinel = (props: { readonly sessionID: string }): JSX.Element => {
      onMount(() => addSidebarSession(props.sessionID));
      onCleanup(() => removeSidebarSession(props.sessionID));
      return <box></box>;
    };

    const disposeSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (input): JSX.Element => (
        <box flexDirection="column" gap={0}>
          <SidebarWidget />
          <MountSentinel sessionID={input.sessionID} />
        </box>
      ),
    });

    // ---- B1 compact composer widget (suppressed iff the sidebar is mounted)
    const CompactWidget = (props: { readonly sessionID: string }): JSX.Element => {
      const measured = useMeasuredWidth();
      const visible = (): boolean => !sidebarSessions().has(props.sessionID);
      const all = createMemo(() => buildCompactView({ snapshot: snapshot(), localizer }).tokens);
      const shown = createMemo((): readonly CompactToken[] => {
        const width = measured.width();
        // Measured: pure width-fitting (complete trailing tokens dropped).
        // Unmeasured: render every token and let the row's wrap + hidden
        // second line clip whole tokens instead of cutting one mid-cell.
        return width === undefined ? [...all()] : fitTokens(all(), width);
      });
      // The measurable box stays mounted while tokens exist and the sidebar
      // is absent: unmounting it (e.g. because nothing fits right now) would
      // lose the only width source and freeze the fit at a stale narrow
      // width. It contributes zero height while nothing fits, so no empty
      // line appears, and it regrows on the next resize that fits tokens.
      return (
        <Show when={visible() && all().length > 0}>
          {/* One-line bound: height 1 + overflow hidden; atomic tokens never
              split (flexShrink 0), so a too-narrow slot drops complete
              trailing tokens. */}
          <box
            ref={measured.ref}
            onSizeChange={measured.measure}
            flexDirection="row"
            flexWrap="wrap"
            overflow="hidden"
            height={shown().length > 0 ? 1 : 0}
            columnGap={1}
          >
            <For each={shown()}>
              {(token) => (
                // Demo parity: the label stays neutral; only the percentage
                // carries the severity color. Both spans live in one atomic
                // text item, so the token is never split by the wrap.
                <text flexShrink={0}>
                  <span style={{ fg: theme.text.base }}>{`${token.label} `}</span>
                  <span style={{ fg: severityColor(token.severity) }}>
                    {token.text.slice(token.label.length + 1)}
                  </span>
                </text>
              )}
            </For>
          </box>
        </Show>
      );
    };

    const disposeComposer = context.ui.slot({
      append: "session.composer.top",
      render: (input): JSX.Element => <CompactWidget sessionID={input.sessionID} />,
    });

    // ---- lifecycle: teardown is fully synchronous — stop sampling (clears
    // timers, aborts the in-flight GPU probe, suppresses late event writes),
    // then release both host slots. No async work after cleanup; a hot
    // reload simply runs a fresh setup.
    return () => {
      sampler.stop();
      disposeSidebar();
      disposeComposer();
    };
  },
});
