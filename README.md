# System Resources for OpenCode

This is an OpenCode TUI plugin that shows live **CPU, RAM, swap, and GPU** readings in the
session sidebar and as a compact one-line summary above the composer. It reads local
operating-system counters only: no network, no telemetry, no prompts, no model calls.

The sidebar panel in a wide terminal:
<div align="center">
  <img src="docs/resources/sidepanel.png" alt="System resources sidebar panel with the CPU model name, RAM and SWAP amounts, a GPU name, and severity-colored bars with percentages" width="600">
</div>

The compact one-line summary above the composer in a narrow terminal:
<div align="center">
  <img src="docs/resources/condensed.png" alt="Compact composer line showing CPU, RAM, GPU, and SWAP tokens with severity-colored percentages" width="900">
</div>

**Supported languages:** English, Spanish, and French (the panel title; the `CPU`,
`RAM`, `SWAP`, `GPU` labels and the `GiB` unit stay invariant in every locale, and
number formatting follows the locale's decimal separator).

> **Compatibility:** verified with real headless TUI smoke runs — the latest
> full-panel smoke is OpenCode **2.4.4**, the earlier baseline **2.4.3**. The
> plugin is a **TUI** plugin: it renders through OpenTUI inside the terminal
> TUI. OpenCode's desktop GUI and web clients are not supported.

## Requirements

To use this plugin:

- OpenCode **2.4.3** with the TUI (local or remote server — see
  [TUI-local behavior](#tui-local-behavior)).
- Nothing to build and no binaries assumed: OpenCode loads the TypeScript/TSX
  source directly and transpiles it at runtime. No Node.js, no npm, no
  `node_modules`, no `dist/`, no bundler, and no compiled artifacts of this
  package are needed at load time.

To develop this project:

- Node **>= 26.4.0** and npm (OpenTUI's Node runtime uses `node:ffi`; the test
  scripts pass the required `--experimental-ffi` flag themselves).

## Install

The plugin is **not published to npm** (the manifest is `"private": true`) and
has no build step: OpenCode loads the TypeScript source directly. Pick one of
the options below; each ends with a single `plugins` entry in your CLI
settings, so keep one entry per install (remove the previous entry before
switching options). After installing, start OpenCode — or run `/reload` if the
TUI is already running. To set the display language, see
[Configure](#configure).

### Step 1. Select install method

Select one of the following:

#### Git package (recommended)

```sh
opencode plugin add 'github:Celtic-Bytes/system-resources-plugin#v0.1.0'
```

OpenCode fetches the tagged release with its built-in installer (which needs
`git` on your system), stores it in its own cache, and adds the `github:...`
specifier to your CLI settings — no clone and no folder for you to manage.
Verified with OpenCode 2.4.5; if your OpenCode does not accept the `github:`
specifier, use one of the manual options below.

#### GitHub Release

1. Open the [releases](https://github.com/Celtic-Bytes/system-resources-plugin/releases)
   page and download the **Source code (zip or tar.gz)** archive of the
   release you want; GitHub generates it automatically from the tagged
   commit.
2. Extract the archive to a permanent folder. The extracted folder is the
   package root: it contains `package.json` and `src/`.
3. [Add it to your CLI settings](#step-2-add-to-cli-settings).

#### Cloning this repository

1. Clone the [GitHub repository](https://github.com/Celtic-Bytes/system-resources-plugin)
   or copy the package to a permanent folder.
2. [Add it to your CLI settings](#step-2-add-to-cli-settings).

### Step 2. Add to CLI settings

> **Note:**
> If you installed the plugin using the _Git package_ method, you don't need to do this step.

For the manual options above (GitHub Release and Cloning): OpenCode keeps CLI
settings in `~/.config/opencode/cli.json`, or in
`$XDG_CONFIG_HOME/opencode/cli.json` when that variable is set. Keep your
existing settings and add the `plugins` entry (merge, don't replace), with
the absolute path of the folder from the steps above:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": ["/absolute/path/to/system-resources-plugin"]
}
```

The git package option writes its own entry, so skip this step when using it.

A wide terminal shows the sidebar panel; a narrow terminal (sidebar hidden)
shows the compact line above the composer. The plugin contributes at most one
of the two per session: while the host mounts the sidebar for a session, that
session's compact line is suppressed (collapsing the panel does not re-enable
it).

## Configure

The plugin options are all optional. To set them, replace the existing string
entry in `cli.json` with an object containing the same package path or
specifier and an `options` object. Keep the rest of the file as is.

| Plugin option | Values                                                                    | Default  | Effect                              |
| ------------- | ------------------------------------------------------------------------- | -------- | ----------------------------------- |
| `locale`      | `"en"`, `"es"`, `"fr"`, or a regional tag such as `"es-MX"` (or `"auto"`) | `"auto"` | Sets the plugin's display language. |

This example sets the plugin to English (the git package install uses the
specifier in place of the path):

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "plugins": [
    {
      "package": "/absolute/path/to/system-resources-plugin",
      "options": {
        "locale": "en"
      }
    }
  ]
}
```

Replace the path with the absolute path of the folder that contains this
`package.json` and `src/` — or, for the git package install, the
`github:Celtic-Bytes/system-resources-plugin#v0.1.0` specifier. On Windows the
same entry uses the Windows absolute path of that folder, e.g.
`C:\path\to\system-resources`.

### Language detection

An explicit supported `locale` always wins (regional tags use their base
language, so `"es-MX"` uses Spanish). With `"auto"` or an unset option, the
plugin detects from the host launch locale: the first set variable in
`LC_ALL` > `LC_MESSAGES` > `LANG` order (`C` and `POSIX` count as unset;
underscore and encoding variants are normalized, e.g. `fr_FR.UTF-8` → `fr-fr`).
If none applies, the runtime locale is used. An explicit but unsupported value
falls through to this same detection instead of dead-ending, and an unsupported
detected language falls back to English. Nothing is inferred from prompt
contents and no network is involved.

## Uninstall

1. Remove the plugin entry from your CLI settings. If you installed the git
   package, run:

   ```sh
   opencode plugin remove 'github:Celtic-Bytes/system-resources-plugin#v0.1.0'
   ```

   For the GitHub Release or Cloning option, delete the entry from the
   `plugins` array in `cli.json` (the path string, or the object with
   `options`; keep everything else). Run `/reload` if the TUI is running.

2. Optionally delete the folder you extracted or cloned; the git package copy
   lives in OpenCode's cache and is managed by OpenCode.

## TUI-local behavior

The sampler's Node imports run in the **TUI's local process**, not in the
connected server. With a remote OpenCode server, the readings you see are
therefore of the **local machine running the TUI**, not of the remote host —
the plugin never asks the server for system metrics.

## Updates, pausing, and stale data

- The sampler starts one CPU/RAM tick and one GPU discovery tick immediately,
  then refreshes CPU/RAM every **2 s** and GPU discovery every **6 s**
  (discovery can be slower: it may shell out to `nvidia-smi`, a bounded `lspci`
  name lookup for AMD cards, or PowerShell). The **swap** poll piggybacks on
  the GPU tick (every **6 s**) as an independent, never-blocking branch: on
  Linux it is a plain `/proc/meminfo` read with no subprocess.
- The CPU model name is sampled **once per start** from the OS (a failing
  provider is absence for that generation, never a crash or a per-tick
  re-probe).
- **CPU** is a bounded delta of the OS counters, so a valid CPU percentage
  first exists after the **second** sample (about 2 s after start); until then
  the CPU block is simply absent (heading and bar alike). Counter resets or
  core-count changes re-baseline instead of producing a bogus spike.
- **Swap** follows the same absence rule: a platform that does not report swap
  (or a malformed reading) shows no SWAP row at all.
- **GPU** probes are single-flight: a tick arriving while a probe is pending is
  skipped; a probe that finishes after stop or a restart is stale and
  discarded. A failed discovery means "no GPU data for this pass" — it is
  reported as absence, never as stale or invented numbers, and the next tick
  retries.
- The CPU/RAM path never waits on the GPU probe, so a slow or hung GPU
  discovery can only delay GPU rows, never CPU/RAM.
- A malformed value never reaches the UI: a failed or invalid field is absent,
  a valid zero renders as `0 %`.
- On plugin teardown (e.g. `/reload` or exit) the sampler stops synchronously:
  timers are cleared, the in-flight GPU probe is aborted, and late writes are
  suppressed.

## Measured versus unavailable

The plugin only displays values it actually measured:

- **Absence is never faked.** No placeholder text, no synthetic hardware, no
  zero-filled fields: if a platform does not report a field, that field does
  not appear (and a GPU block with no reportable field is omitted entirely).
- **GPU activity is never derived from memory figures**, and no
  shared/unified-VRAM number is shown.
- **AMD VRAM is deliberately not reported** on Linux: the exposed counters do
  not establish dedicated backing, so the plugin shows AMD GPU activity only.
- NVIDIA VRAM is shown only as a `used–total GiB` pair when both values are
  numeric and valid (used ≤ total, total > 0).
- A **valid zero** is a measured value and renders normally.

## Privacy

The plugin only reads local system state through the Node runtime:

- CPU times and the CPU model name from `node:os` (`os.cpus()`); RAM from
  `/proc/meminfo` (Linux) or `node:os` (fallback), `vm_stat` (macOS, an
  approximation documented in [docs/metrics.md](docs/metrics.md)), or `node:os`
  (Windows, which is backed by `GlobalMemoryStatusEx`).
- Swap from `/proc/meminfo` `SwapTotal`/`SwapFree` (Linux, no subprocess),
  `sysctl -n vm.swapusage` (macOS), or a bounded read-only PowerShell
  `Win32_PageFileUsage` query (Windows).
- GPU data from DRM sysfs, the libdrm AMD ID registry file
  (`/usr/share/libdrm/amdgpu.ids` — an exact AMD product-name lookup with no
  subprocess), `nvidia-smi`, and — for AMD card **names** the registry cannot
  resolve — a bounded, read-only `lspci -D -vmm -s <slot>` probe of the card's
  own validated PCI slot (Linux, when pciutils is installed), `ioreg` (macOS),
  or a bounded read-only PowerShell CIM query (Windows).

It sends **no network requests** (of any kind), makes **no model calls**, writes
nothing, stores nothing, needs **no elevated privileges**, and has no telemetry.
The only subprocesses it ever spawns are the read-only probes above (GPU
discovery and the macOS/Windows swap polls), each with a hard timeout.

## Platform and GPU limitations

- **Linux:** AMD GPUs are read from DRM sysfs (`gpu_busy_percent`); other
  drivers (e.g. `evdi`, Intel) are skipped rather than guessed at. The AMD card
  **name** comes, in order of trust, from the libdrm AMD ID registry
  (`/usr/share/libdrm/amdgpu.ids`): an exact PCI device + revision lookup gives
  the official product name with **no subprocess** (cached per card for a short
  TTL; conflicting names for the same pair decline, and the only rewriting is a
  cosmetic trim of the exact generic `AMD … Graphics` wrapper for Radeon cores,
  e.g. `AMD Radeon 8060S Graphics` → `Radeon 8060S`). Only when the registry
  cannot resolve a name does the optional bounded `lspci -D -vmm -s <slot>`
  lookup (pciutils) of the card's own validated PCI slot run as a fallback, and
  there only a descriptive `Device:` value is used — placeholder forms,
  `unknown`, empty values, slash-separated variant lists, slot mismatches, and
  ambiguous output are rejected. When neither source resolves a name, the block
  stays nameless (`GPU i` index only): the sysfs label (`PCI_SLOT_NAME`) is a
  PCI address and is never shown as a name, and a failed name lookup never
  removes the activity reading. NVIDIA GPUs
  are read from `nvidia-smi` when present (activity plus a valid VRAM pair).
- **macOS:** GPUs come from `ioreg` `IOAccelerator` nodes; activity is shown
  only when the node reports an explicit numeric `"Device Utilization %"`, and
  no VRAM is read from `ioreg`. A card **name** is shown only when the node's
  own block carries a `"model"` property (quoted string or printable UTF-8 hex
  blob; generic/bogus values are rejected, and a model is never inferred from an
  ancestor node) — there is no `system_profiler` fallback, so machines whose
  ioreg omits `model` show activity without a name. In VMs or headless
  environments the GPU list is simply empty.
- **Windows:** GPU engine activity comes from a bounded PowerShell CIM query
  (`GPUEngine` counters, one row per process × engine). Rows of the same
  physical engine (same `eng_N` index and type) are summed across processes
  and capped at 100 %; the displayed activity is the busiest engine group
  (the max — different engines are never added together, even when their
  types match). An NVIDIA adapter is merged with its WDDM engine data only
  in the conservative 1+1 case and only after independent
  `Win32_VideoController` verification; `AdapterRAM`/DXGI denominators are not
  used. A WDDM reading is **named** from the `Win32_VideoController` `Name`
  only when the inventory holds exactly one real PCI controller with a
  descriptive name (generic driver families and virtual devices are rejected);
  names are never attached by order or count, the inventory query is skipped
  entirely for multi-adapter systems, and a failed query leaves the reading
  nameless — never activity-free.
- **Multiple devices / eGPU:** each detected GPU is shown as its own block in
  deterministic order (index `GPU 0`, `GPU 1`, …); devices are never aggregated
  or mixed, and no shared-memory figure is invented. An eGPU behaves like any
  other discrete card, subject to its driver's support above.
- **VMs and containers:** the plugin reads whatever the host kernel exposes to
  the process. In a container, `/proc` counters (and thus CPU/RAM) are usually
  **host-wide**, not container-scoped, unless the container runtime provides
  per-container pseudo-files; GPUs are visible only if passed through. In VMs
  without GPU passthrough, no GPU rows appear.
- Real Windows/macOS/GPU behavior is covered by offline tests with faked
  platform boundaries; verifying actual readings on a given machine is a
  manual check (see [Develop](#develop)).

## Develop

```sh
npm ci                 # dev dependencies only; not needed for loading
npm run check          # the full gate: typecheck + lint + format + tests
```

Use `npm ci` (the repo ships a lockfile) so installs match CI exactly. CI runs
the same gate — `npm run check` on every push and pull request on Linux,
macOS, and Windows (Node 26) — via `.github/workflows/check.yml`, plus a
package-contents check (`npm pack --dry-run`).

Layout: `src/tui.tsx` (plugin entry: slots, disclosure, lifecycle),
`src/view.ts` (pure presentation model and width fitting), `src/i18n.ts`
(catalogs, locale resolution, formatters), `src/sampler.ts` (the shared
sampler), `src/metrics.ts` (snapshot model), `src/exec.ts` (bounded
subprocess seam), `src/cpu.ts`, `src/memory.ts`, and `src/gpu/`
(platform adapters: `linux.ts`, `macos.ts`, `nvidia.ts`, `windows.ts`).
Tests live in `tests/`; the metrics source/evidence matrix lives in
[docs/metrics.md](docs/metrics.md).

The suite is fully offline: host boundaries (file system, subprocesses,
`node:os`) are injected as fakes, and the TUI integration tests load the real
plugin entry and render its components through OpenTUI's test renderer with
only the host context stubbed.

**What was verified live in this workspace:** real headless PTY smoke runs in
a fully isolated environment (no prompts, no provider) — the latest full-panel
smoke is OpenCode **2.4.4** and the earlier baseline **2.4.3** (that run
verified the Linux CPU/RAM readings and AMD GPU activity end to end, including
locale formatting, and predates the current panel layout). The 2.4.4 run
rendered the full current panel with real readings (CPU model name, RAM and
SWAP amounts, GPU name, `▪` bars); the current layout is additionally covered
by the OpenTUI test-renderer integration tests and by live runs of the real
`ResourceSampler` with production dependencies: the CPU model name, the real
swap reading, and the AMD card **name** resolved end to end through the libdrm
AMD ID registry — no subprocess, activity unchanged, no VRAM per policy.

**What still requires a real machine:** actual GPU readings on real NVIDIA
and Apple hardware, the Windows and macOS code paths end to end (including
their `vm_stat` / PowerShell subprocesses), and a visual check inside a
human-attached live OpenCode TUI. The
`prototype/` directory holds a throwaway static mock-up kept for maintainer
comparison; it is not part of the package and must be left unmodified.

## Scripts

| Script                  | What it does                                                                |
| ----------------------- | --------------------------------------------------------------------------- |
| `npm run typecheck`     | Type-checks `src/`, `tests/`, and the Vitest config with `tsc --noEmit`.    |
| `npm run lint`          | Lints the project with ESLint and the TypeScript rules.                     |
| `npm run lint:fix`      | Like `lint`, but first applies ESLint's auto-fixable rules.                 |
| `npm run format`        | Formats all sources, tests, and docs in place with Prettier.                |
| `npm run format:check`  | Checks formatting without changing files; fails if anything is unformatted. |
| `npm test`              | Runs the test suite (Vitest, unit + TSX integration) once and exits.        |
| `npm run test:watch`    | Runs Vitest in watch mode while you edit.                                   |
| `npm run test:coverage` | Runs the suite once and prints a V8 coverage report for `src/`.             |
| `npm run check`         | The full gate in one command: typecheck + lint + format check + tests.      |

After any change, run `npm run check` before handing the work off.

## Documentation

The documentation index is [docs/INDEX.md](docs/INDEX.md). Contributor and
agent rules live in [AGENTS.md](AGENTS.md); the version history lives in
[RELEASES.md](RELEASES.md).

## License

This project is licensed under the GNU General Public License, version 3
only ([`GPL-3.0-only`](LICENSE)).

Copyright (C) 2026 Celtic-Bytes.
