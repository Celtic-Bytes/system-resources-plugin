# Metrics: sources and evidence

Where every value the plugin displays comes from, per platform, what the plugin
deliberately does **not** report, and how each behavior is verified. This is the
evidence matrix for the data-integrity rules: absence is never faked, a valid
zero renders, activity is never derived from memory, and no synthetic hardware
or zero-filled field ever appears.

## Sources

| Metric       | Linux                                                                                                                                                                                                                                                                                                                                                                           | macOS                                                                                                                                   | Windows                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU %        | `node:os` `cpus()` counters, bounded delta                                                                                                                                                                                                                                                                                                                                      | `node:os` `cpus()` counters, bounded delta                                                                                              | `node:os` `cpus()` counters, bounded delta                                                                                                                          |
| CPU name     | `node:os` `cpus()` model strings — normalized, reported ONLY in the unique non-empty model case; sampled once per start; no subprocess                                                                                                                                                                                                                                          | same                                                                                                                                    | same                                                                                                                                                                |
| RAM total    | `/proc/meminfo` `MemTotal` (kB)                                                                                                                                                                                                                                                                                                                                                 | `node:os` `totalmem()`                                                                                                                  | `node:os` `totalmem()` (backed by `GlobalMemoryStatusEx`)                                                                                                           |
| RAM used     | `MemTotal` − `MemAvailable` (kB)                                                                                                                                                                                                                                                                                                                                                | `vm_stat` approximation (see below)                                                                                                     | `totalmem()` − `freemem()`                                                                                                                                          |
| RAM kind     | —                                                                                                                                                                                                                                                                                                                                                                               | `unified` on Apple silicon (`sysctl hw.optional.arm64`, Rosetta-aware, memoized)                                                        | —                                                                                                                                                                   |
| SWAP         | `/proc/meminfo` `SwapTotal`/`SwapFree` (kB); used = total − free (the kernel's own accounting); no subprocess                                                                                                                                                                                                                                                                   | `sysctl -n vm.swapusage` (`total`/`used` with a K/M/G/T unit char, bounded)                                                             | bounded PowerShell `Win32_PageFileUsage` (`AllocatedBaseSize`/`CurrentUsage`, MiB summed per physical paging file)                                                  |
| GPU activity | amdgpu: DRM sysfs `gpu_busy_percent`; NVIDIA: `nvidia-smi` `utilization.gpu`                                                                                                                                                                                                                                                                                                    | `ioreg` `IOAccelerator`, only an explicit numeric `"Device Utilization %"`                                                              | PowerShell CIM `GPUEngine` `UtilizationPercentage`: per engine (index + type) summed across processes, capped at 100 %; busiest engine group (max)                  |
| GPU name     | amdgpu: libdrm AMD ID registry (`/usr/share/libdrm/amdgpu.ids`) — exact device + revision match, NO subprocess; fallback: bounded `lspci -D -vmm -s <slot>` of the card's own validated `PCI_SLOT_NAME` (pciutils), descriptive `Device:` only, slash-separated variant lists rejected; nameless when neither resolves (identity = real device path); NVIDIA: `nvidia-smi` name | the node's own `"model"` property when present (quoted string or printable UTF-8 hex; generic/bogus rejected) — activity-only otherwise | `Win32_VideoController` `Name`, and only when exactly one real PCI controller with a descriptive name (single-WDDM case); the 1+1 merge keeps the `nvidia-smi` name |
| GPU VRAM     | NVIDIA only: `nvidia-smi` memory pair, shown only when numeric and valid (used ≤ total, total > 0)                                                                                                                                                                                                                                                                              | not read from `ioreg`                                                                                                                   | NVIDIA only, and only via the conservative 1+1 WDDM merge (see below)                                                                                               |

Notes on the approximations and omissions:

- **CPU** is always a delta between two samples, so the first valid CPU
  percentage appears after the second sample (~2 s). Counter resets and
  core-count changes re-baseline the tracker instead of producing spikes.
- **macOS RAM used** is an approximation:
  `(internal + purgeable + wired + compressor) pages × page size`, where
  internal = "Anonymous pages". The page size is read from the `vm_stat`
  header. This matches how Apple's own `vm_stat`-based tooling accounts for
  in-use memory, but it is not a kernel-provided "used" field.
- **AMD VRAM is deliberately not reported** on Linux: the exposed sysfs
  counters (small dedicated-memory counters plus a large GTT) do not establish
  dedicated backing, so the plugin shows AMD activity only — never a possibly
  misleading number. The AMD card **name** is resolved in order of trust:
  1. the **libdrm AMD ID registry** (`/usr/share/libdrm/amdgpu.ids`, then the
     `/usr/local/share` copy): an exact, case-insensitive PCI **device +
     revision** match gives the official product name with **no subprocess**
     (the revision matters — one device id covers several SKUs, e.g. `1586`/`C3`
     = Radeon 8060S vs `1586`/`C2` = Radeon 8050S; conflicting names for the
     same pair decline). The only rewriting is a cosmetic trim of the exact
     generic `AMD … Graphics` wrapper for Radeon cores (`AMD Radeon 8060S
Graphics` → `Radeon 8060S`); no SKU is ever reworded or invented. Cached
     per card for a short TTL (negative results included).
  2. the bounded `lspci -D -vmm -s <slot>` lookup (pciutils) of the card's own
     validated `PCI_SLOT_NAME`, only when the registry cannot resolve a name:
     the descriptive `Device:` value is used, but placeholder forms
     (`Device 1586`), `unknown`, empty values, slash-separated variant lists
     (picking a variant would be a guess — the registry lookup runs instead),
     slot mismatches, and ambiguous output are rejected.

  A failed or absent lookup at either step never suppresses the activity
  reading — the block just stays nameless. The sysfs label itself
  is never used as a name (it is a PCI address); device identity and
  deduplication use the resolved real device path. Lookups are cached per slot
  (lspci) or per slot + PCI fingerprint (registry) for a short TTL (negative
  results included), so an unavailable `lspci` or registry is not
  re-probed on every GPU poll.

- **Windows GPU activity** groups the per-process × engine `GPUEngine` rows
  by physical engine (engine index `eng_N` + engine type) per device: rows of
  the same engine are summed across processes (each process reports its own
  share) and capped at 100 %; the displayed activity is the max over engine
  groups. Two different engines (different indices) are never added together,
  even when their types match, because that would inflate the percentage.
- **Windows NVIDIA merge** is conservative: WDDM engine data and `nvidia-smi`
  data are combined only in the 1+1 case (exactly one WDDM adapter and exactly
  one NVIDIA device) and only after independent `Win32_VideoController`
  verification (exactly one adapter, PNPDeviceID contains `VEN_10DE`).
  Otherwise the WDDM reading is preferred and nothing is merged by order or
  count. `AdapterRAM` and DXGI denominators are never used.
- **Windows adapter naming** uses the same `Win32_VideoController` inventory:
  a WDDM reading is named only when the inventory holds exactly one row with a
  `PCI\`-prefixed `PNPDeviceID` and a descriptive `Name` — generic driver
  families (`Microsoft Basic/Remote Display Adapter`), empty names, and
  virtual (`ROOT\`) devices are rejected. Names are never attached by order or
  count, so multi-adapter systems show nameless readings (and the CIM query is
  then skipped entirely — zero extra commands). A failed query never drops the
  WDDM activity; the reading just stays nameless. The 1+1 NVIDIA merge keeps
  the `nvidia-smi` name/VRAM regardless.
- **macOS GPU naming** reads only the accelerator node's own `"model"`
  property (exact key match, never inferred from an ancestor node): a quoted
  string or a printable UTF-8 hex blob, with generic/bogus values rejected.
  There is no `system_profiler` fallback — naming is ioreg-only, so machines
  whose ioreg omits `model` show activity without a name. **macOS** in VMs or
  headless environments yields no GPU data at all; the GPU block is then
  omitted.

## Integrity rules

| Rule                                                                                                                                                                                      | Where enforced (module)                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A failed or invalid field is **absent**; a valid zero renders                                                                                                                             | `src/metrics.ts` (`clampPercent`, `isByteCount`)             |
| No synthetic hardware, no zero-fill, no placeholder text                                                                                                                                  | `src/view.ts` (fields vanish; block omitted when empty)      |
| GPU activity never derived from memory; no shared/unified-VRAM figure                                                                                                                     | adapters (`src/gpu/*`) + `src/sampler.ts`                    |
| NVIDIA VRAM pair only when numeric and valid (used ≤ total, total > 0)                                                                                                                    | `src/gpu/nvidia.ts`                                          |
| Swap: a non-positive total (no swap configured) is **absent**, never zero-filled; malformed pairs (free > total, used > total, conflicting Windows rows) are absent; a valid zero renders | `src/memory.ts` (platform parsers) + `src/sampler.ts`        |
| AMD VRAM not exposed; other Linux drivers skipped, never inferred                                                                                                                         | `src/gpu/linux.ts`                                           |
| GPU names only from device-inventory sources — never a PCI address, never inferred by order/count, never guessed; a failed name lookup never removes the activity reading                 | `src/gpu/linux.ts`, `src/gpu/macos.ts`, `src/gpu/windows.ts` |
| GPU and swap probes single-flight, abortable, stale-suppressed; failure = absence for the pass                                                                                            | `src/sampler.ts` (`ResourceSampler`)                         |
| Malformed ticks never kill the interval; CPU/RAM never awaits the GPU probe or the swap branch                                                                                            | `src/sampler.ts`                                             |
| Driver-provided strings are sanitized (ANSI CSI stripped as units, then C0/C1/DEL) and width-truncated                                                                                    | `src/view.ts` (`sanitizeName`, `truncateToWidth`)            |

## Verification evidence

- **Offline unit tests** (`npm test`, 193 tests at the current gate): CPU
  delta tracker (reset/core-change/zero-elapsed re-baselining), CPU-name
  normalization (unique-model-only, integrated-GPU-suffix trim), memory
  parsers for all three platforms — RAM and swap (including invalid or
  non-positive totals → absence, conflicting Windows paging-file rows →
  absence) — every GPU
  adapter against faked sysfs/`nvidia-smi`/`ioreg`/PowerShell outputs
  (including N/A omission, invalid pairs, malformed rows, the 1+1 merge and
  its rejections, strict numeric validation of counter values, and the
  per-engine-index Windows grouping — same engine across processes summed,
  two same-type engines never added), name-enrichment policies on all three
  platforms (Linux: libdrm registry parsing with exact device + revision
  matching, conflicting-name rejection, and the cosmetic Radeon-wrapper trim;
  the bounded single-slot `lspci` fallback with validated BDF,
  descriptive-`Device:`-only acceptance with placeholder/`unknown`/slash-list/
  ambiguous/slot-mismatch rejection, per-slot cache incl. negative results
  with TTL expiry, aborted lookups skipped and not cached, two cards matched
  by `Slot:` never by order, no subprocess for an invalid slot; macOS: the
  node's own `"model"` quoted/hex parsing with NUL trimming, lookalike-key
  rejection, ancestor no-inference, no cross-node combination, ioreg-only
  with no fallback command; Windows: CIM inventory queried at most once per
  pass and skipped for multi-reading cases, single-adapter naming rules, and
  nameless-but-alive readings when the query fails), sampler
  cadence/single-flight/stale-suppression (incl. the swap branch and the
  CPU/RAM run-generation guard across stop→restart), view model
  (bins, fitting, the GPU VRAM narrow-width fallback row, grapheme-safe
  truncation, sanitizing), locale resolution and formatting, and
  package/lockfile
  coherence. All host boundaries are injected fakes; no subprocess, driver, or
  network is touched.
- **TUI integration tests** (`tests/tui.test.tsx`, 14 tests): the real plugin
  entry renders through OpenTUI's test renderer with deterministic snapshots
  through a module-mock seam around `src/sampler.ts` (tests inject a fake
  `defaultSamplerDeps` that throws by default; the production code path always
  uses the real deps) — verifying the rendered panel (CPU-name heading, RAM and
  SWAP amounts, GPU name + VRAM),
  disclosure, composer suppression (including the per-session refcount across
  simultaneous mounts), width fitting (whole-token SWAP drops, the narrow-width
  GPU VRAM fallback row, the measurable box staying mounted at zero height and
  regrowing on resize), B1 percentage-only coloring, SWAP ordering and locale
  formatting, instantaneous bar fill (no animation) with resize safety, and
  teardown.
- **Live host run (Linux VM, Phase 1)**: `ResourceSampler` with production
  dependencies for 7 s — real `/proc/meminfo` RAM (66.5 GiB physical), real
  amdgpu `card1` activity from `gpu_busy_percent` (no VRAM per policy; the
  earlier PCI-slot label was removed later as it is a PCI address, not a card
  name), `evdi` and renderD nodes ignored, no CPU on the first sample then
  bounded deltas, absent `nvidia-smi` → no NVIDIA row and no error, stable
  GPU identity across snapshots.
- **Live host run (Linux VM, current sampler)**: `ResourceSampler` with
  production dependencies (real `node:os`, real `/proc`, real `/sys`) — the
  CPU model name `AMD RYZEN AI MAX+ 392` sampled once per start, real RAM
  (48.6/66.5 GiB physical), real swap (used 2,709,561,344 / total
  67,610,038,272 bytes — a plain `/proc/meminfo` read, no subprocess), real
  amdgpu `card1` activity from `gpu_busy_percent` (no VRAM per policy), and
  the AMD card **name** resolved end to end through the libdrm registry row
  `1586,C3` → `AMD Radeon 8060S Graphics` (cosmetic trim → `Radeon 8060S`) —
  no `lspci` subprocess needed; `evdi` and renderD nodes ignored, `nvidia-smi`
  probed and yielding no row (no NVIDIA device), bounded CPU deltas after the
  first (absent) sample.
- **Live TUI smoke (this workspace, OpenCode 2.4.3)**: headless PTY in a fully
  isolated environment (private server + API-created session, no prompts, no
  provider) — Linux CPU/RAM and AMD activity rendered in the real A2 sidebar
  (180 cols) and B1 compact line (80 cols), suppression contract, and ES
  locale formatting. That run predates the current panel layout (CPU model
  name, SWAP metric, centered `▪` bars).
- **Live TUI smoke (this workspace, OpenCode 2.4.4 — the latest full-panel
  smoke; 2.4.3 is the earlier baseline)**: headless PTY in a fully
  isolated environment (private loopback server + API-created session, private
  XDG tree, no prompts, no provider) — the current panel rendered end to end
  with real readings: CPU model-name heading, RAM and SWAP amounts, the SWAP
  metric, the GPU name (`Radeon 8060S`), and `▪` bars with right-aligned
  percentages; the compact line stayed suppressed while the sidebar was
  mounted.
- **Not yet verifiable here** (requires a real machine, see README): actual
  readings on real NVIDIA and Apple GPUs, the Windows and macOS code paths end
  to end (including their `vm_stat` / PowerShell subprocesses), and a visual
  check in a human-attached live OpenCode TUI.
