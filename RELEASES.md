# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

How this file is used:

- Entries are prepared by the maintainer on `main` as part of the release
  procedure in [docs/releases.md](docs/releases.md): bump the manifests, add
  the dated entry below, land the result, then tag that exact commit.
- **A dated entry does not assert that the version has been published.** It
  records what the prepared tree contains; publication is the separate,
  maintainer-driven tag/push step, verified by the release workflow.
- Newest versions first. `## [Unreleased]` collects changes that are not yet
  prepared into a version.
- The release workflow never commits to `main` and never makes divergent
  changes on the GitHub mirror: it validates the tagged tree and creates the
  GitHub release (with the automatic source archives), and nothing else.

## [Unreleased]

## [0.1.0] - 2026-12-04

### Added

- Initial version of the **System Resources** plugin for the OpenCode TUI:
  live CPU, RAM, swap, and GPU readings in the session sidebar and as a
  compact one-line summary above the composer, from local OS counters only —
  no network, no telemetry, no prompts, no model calls.
- **Sidebar panel** (wide terminal): a localized heading with a disclosure
  row, then per metric a heading row and a severity-colored bar — CPU with
  the CPU model name when the platform reports one; RAM and SWAP
  `used/total GiB` amounts; per-GPU activity with the NVIDIA `used–total GiB`
  VRAM pair when valid.
- **Compact composer line** (narrow terminal): one line of atomic
  `CPU`/`RAM`/`GPU`/`SWAP` tokens with severity-colored percentages,
  suppressed exactly while the sidebar is mounted for that session.
- **Localization:** English, Spanish, and French catalogs for the panel title
  with locale-aware number formatting; the `CPU`/`RAM`/`SWAP`/`GPU` labels
  and the `GiB` unit stay invariant in every locale.
- **Measured-only policy:** absence is never faked (unreported or invalid
  fields simply do not appear), a valid zero renders normally, GPU activity
  is never derived from memory figures, and AMD VRAM is deliberately not
  reported.
