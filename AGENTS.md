# Agent Guidelines

Documentation index: [docs/INDEX.md](docs/INDEX.md) is the single entry point to project
documentation — consult it when looking for project documentation, and before creating, moving, or
updating docs.

## Project

A private OpenCode TUI plugin (TypeScript/TSX, no build step): a "System
resources" sidebar panel (CPU with model name, RAM, swap, per-GPU activity/VRAM with
severity bars) plus a compact
atomic-token composer line, localized EN/ES/FR.

## Sources of truth

- `package.json` is authoritative for scripts, dependencies, exports, license metadata, and
  engine/SDK versions. Check it before implementation decisions.
- [README.md](README.md) is authoritative for what the plugin shows, runtime install,
  configuration, compatibility, privacy, and limitations. Link to it instead of restating
  setup steps or version numbers.
- [docs/metrics.md](docs/metrics.md) is the evidence/source matrix for every reported metric.

## Layout

- `src/tui.tsx` — plugin entry: `sidebar.content` + `session.composer.top` slots, disclosure,
  lifecycle (one sampler per setup, synchronous teardown).
- `src/view.ts` — pure presentation model (sidebar/compact views, width fitting, grapheme-safe
  truncation, name sanitizing).
- `src/i18n.ts` — locale catalogs, resolution order, Intl formatters. **When changing UI text,
  update every catalog** (parity with English is type-enforced).
- `src/sampler.ts` — the shared `ResourceSampler` (2 s CPU/RAM, 6 s GPU + swap cadences,
  single-flight GPU and swap probes, CPU model name sampled once per start).
- `src/metrics.ts` — snapshot/GPU/RAM/swap model and validity guards.
- `src/exec.ts` — bounded subprocess seam; `src/cpu.ts`, `src/memory.ts`, `src/gpu/*` —
  platform adapters.
- `tests/` — offline unit tests + OpenTUI test-renderer integration tests.
- `prototype/` — throwaway static mock-up kept for maintainer comparison. **Never modify it**;
  it is excluded from the package and from lint/format globs.

## Core contracts

- Absence is never faked: no synthetic hardware, no zero-fill, no placeholders; a valid zero
  renders. AMD VRAM is deliberately not exposed; GPU activity is never derived from memory.
- Only the sidebar title is localized; `CPU`/`RAM`/`SWAP`/`GPU` and `GiB` are invariant in all
  locales.
- The compact line is suppressed exactly while the sidebar is mounted for that session.
- Tests are offline: host boundaries are injected fakes (unit tests inject them through the
  `SamplerDeps`/adapter seams; the TUI integration tests mock the `src/sampler.ts` module
  boundary with `vi.mock`, the production path always using the real deps); no real
  subprocesses, drivers, or network.
- Approved scope is A2 + B1 only: no extra commands, modals, footer, icons, or option
  variants.

## Verification

- Run `npm run check` from the repository root after any change (typecheck + lint + format +
  tests). Use `npm ci` if `node_modules` is missing.
- Live verification evidence — real headless PTY smoke runs, OpenTUI test-renderer integration
  tests, and live runs of the real sampler — is recorded in [README.md](README.md) (Develop)
  and [docs/metrics.md](docs/metrics.md); link to those instead of restating smoke versions.
- What still requires a real machine (cannot be verified here): actual GPU readings on real
  NVIDIA and Apple hardware, the Windows/macOS code paths end to end (including the `vm_stat`
  and PowerShell subprocesses), and a visual check in a human-attached OpenCode TUI. Report such
  checks as unavailable rather than claiming them.

## Workflow

- Write all project documentation in English, including the README and `docs/`.
- Write code identifiers and comments in English. Keep user-facing text localized through the
  locale catalogs.
- Prefer focused tests for the change; add a regression test where practical and run it before
  and after the fix.
- Format only the files you touched; avoid repository-wide formatting churn.
- Preserve unrelated changes; do not widen a task into cleanup.
- Report what you verified: commands, results, failures, and unavailable checks.
- When a task is complete, suggest a commit message for the changes it left in the working tree:
  an imperative subject (72 characters or fewer) plus a short body when the change needs context.
  Never commit it yourself (see Git).
- **When requirements are ambiguous or conflicting**, ask concise clarifying questions before
  guessing critical behavior (contracts, privacy, user-visible outcomes); when blocked, propose
  short options and let the user choose.

## Git

- **Durable instruction: agents never run `git commit` or `git push`, and never create tags or
  releases.** Leave all changes in the working tree for the maintainer.
- When handling publication or a verified release (tagging, release verification, or the
  post-release handoff), follow the maintainer workflow in [docs/releases.md](docs/releases.md).
