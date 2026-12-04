# Release and handoff procedure

How a release of `system-resources` is verified, tagged, published, and handed
off. **No action on this procedure is taken as part of regular development
tasks** — it is the reference for tag/release/handoff work only.

## Repository topology

- Development happens in this repository; its `origin` remote is the private
  development forge (no internal hostnames belong in this document). The
  canonical **public** repository is
  [`Celtic-Bytes/system-resources-plugin`](https://github.com/Celtic-Bytes/system-resources-plugin)
  on GitHub, kept in sync as a push mirror of the development remote.
- Releases are published **only** from the GitHub mirror.
  `.github/workflows/release.yml` is gated to `github.com` and to the
  canonical repository, and the GitHub release is created there with the
  runner's built-in token. A tag pushed only to the development forge never
  validates or publishes anything.
- The package itself stays **private on npm** (`"private": true`) and is never
  published to npm or any other registry; releases are source-only. Privacy
  and non-publication do not change the license: the source is licensed under
  the GNU GPL v3 only ([`GPL-3.0-only`](../LICENSE)).
- As of this writing (2026-12-04) no tag or release has been published yet —
  the first one will be made with this procedure. Never claim a release
  exists without verifying it (check the tag refs and the releases page).

## What the release workflow does

`.github/workflows/release.yml` triggers on a push of a stable `vX.Y.Z` tag
(no prerelease/build suffixes, no leading-zero components) and runs three
jobs, all fail-closed:

1. **validate** (read-only, `contents: read`): checks the tag format; that
   `package.json` and both roots of `package-lock.json` carry the tagged
   version and the same package name; that [RELEASES.md](../RELEASES.md) has
   exactly one dated entry for the version with real notes (heading lines
   and HTML comments alone do not count); and that the tagged commit is
   contained in `origin/main` (the tags filter cannot select a branch, so
   this is what enforces "tagged on main"). It exports the validated commit
   SHA as its only output.
2. **check**: runs the full reusable gate
   ([check.yml](../.github/workflows/check.yml)) on the Linux/macOS/Windows
   matrix — typecheck, lint, format, offline tests, and the exact
   package-contents guard.
3. **publish** (the only job with `contents: write`, using the built-in
   `github.token` — no custom PAT): re-verifies that the remote tag exists
   and that its commit (peeled for annotated tags, raw object for lightweight
   ones) equals the validated SHA, then creates the GitHub release with
   `gh release create --verify-tag --generate-notes`. An existing release is
   never modified or replaced. The release carries GitHub's automatic
   **Source code (zip/tar.gz)** archives — full source snapshots of the tag.

Rerunning the workflow is safe: validation is read-only, and publish leaves
an existing release unchanged.

## Maintainer procedure (per release)

Agents never run `git commit`, `git push`, `git tag`, or any publish command
(see [AGENTS.md](../AGENTS.md)); every step below is a maintainer action.

1. **Prepare the version on `main`** in the development checkout:
   - **Already prepared — skip the writes?** If both manifests already carry
     the target version and [RELEASES.md](../RELEASES.md) already holds its
     dated entry (as with the first prepared release, `0.1.0`), do not bump
     or write anything: verify the tree with the gate below, then land and
     tag it.
   - **Bump the manifests** (only when needed), without creating a tag:
     `npm version <version> --no-git-tag-version` — replace `<version>` with
     the actual target version (a bare `X.Y.Z`, e.g. the next patch number);
     the command updates `package.json` and `package-lock.json` in place.
   - **Write the release notes** (only when missing): a dated
     `## [X.Y.Z] - YYYY-MM-DD` entry in [RELEASES.md](../RELEASES.md)
     (Keep a Changelog style). The entry must carry real notes — heading
     lines (`### Added`, …) and HTML comments alone are rejected by the
     release workflow.
   - Run the full gate: `npm ci && npm run check`, and confirm
     `npm pack --dry-run --json` shows exactly the intended package contents.
2. **Land it**: commit and push the prepared tree to `main` through the
   normal development flow (maintainer action, never an agent action).
3. **Wait for the mirror**, then verify with read-only commands:
   `git ls-remote https://github.com/Celtic-Bytes/system-resources-plugin refs/heads/main`
   must return the same SHA as the local `main`.
4. **Tag the commit on `main`**: create an annotated tag on the verified
   commit with a message — e.g. for the first prepared release:
   `git tag -a v0.1.0 -m "Release v0.1.0" <verified-commit>` (later releases
   substitute their own version). Stable `vX.Y.Z` tag shape only (no
   prerelease suffix, no leading zeros): that shape is required by the
   release workflow, while the package tests enforce the underlying `X.Y.Z`
   version in `package.json`, not the `v`-prefixed tag.
5. **Push the single new tag** to the development remote, matching the tag
   created above — e.g. `git push origin refs/tags/v0.1.0` for the first
   prepared release (later releases substitute their own tag): the mirror
   propagates it to GitHub, which triggers the release workflow. Never push
   more than the one tag; there is no historical backfill, and a tag is never
   moved, force-updated, or deleted once pushed.
6. **Verify the publication**: watch the workflow run on GitHub
   (validate → check → publish), then confirm the release exists on
   [GitHub Releases](https://github.com/Celtic-Bytes/system-resources-plugin/releases)
   with its automatic Source code archives, and that the archive of the tag
   matches the verified tree.

## Release assets

The verifiable release assets are the **automatic GitHub source archives**
attached to each release (and the tag itself). The public archive is the full
source snapshot of the tagged tree — it intentionally differs from the
`npm pack` tarball: `npm pack` is a packaging guard only, proving the runtime
package contains exactly the intended files (the CI package-contents step
asserts the exact file set). The tarball is **not** a release asset — the
package is private and never published to npm.

This project has **no binaries** today; if other assets are ever produced,
only assets that actually exist and can be verified may be referenced — never
a name or URL for a fictitious one. If a requested asset does not exist and
cannot be verified, **report it as missing** instead of inventing a name or a
link.

## Verification before handoff

A release may be handed off only when all of the following hold at the exact
tree being released:

1. `npm ci && npm run check` passes (typecheck, lint, format, full offline
   test suite).
2. `npm pack --dry-run --json` shows exactly the intended contents: the TUI
   entry (`src/tui.tsx`), all runtime modules under `src/`, `package.json`,
   the README, and the LICENSE — and **nothing** from `prototype/`, `tests/`,
   `.github/`, `docs/`, `node_modules/`, `RELEASES.md`, or other private
   material (the CI package-contents step asserts this exact file set).
3. `package.json` and `package-lock.json` agree on name, version, and
   license (`tests/package.test.ts` asserts the name agreement between
   `package.json`, the lockfile's top-level `name`, and the lockfile root
   package, plus version and license agreement; the release workflow
   re-checks name and version at the tagged tree).
4. [RELEASES.md](../RELEASES.md) has the dated, non-empty entry for the
   version being tagged.
5. The tag is a stable `vX.Y.Z` matching the `package.json` version and
   points at the verified tree on `main`.

## Landing-repository handoff (mandatory fresh ask)

This project has **no** integration with, or knowledge of, any landing page or
other repository. For **each** release:

1. Remind the maintainer that, if a landing page exists for this project, it
   must now point at the newly verified release assets.
2. Ask the maintainer to **manually provide the location of the landing
   repository** (a checkout or clone path) for this release.
3. If the location has not been provided, stop and report the handoff as
   **pending**. Do not proceed.
4. Never search for, discover, guess, reuse a prior answer, or save or retain
   any URL, path, name, identity, remote, or other identifying detail about
   that repository — not in code, docs, logs, or memory across releases. The
   location is requested fresh for each release, and this repository stores
   nothing about it.

Once the location is supplied **and** the release above is verified, work
**only in that provided checkout**:

1. Follow that repository's own instructions for making changes.
2. Inspect where its download buttons or install pointers get their URLs or
   paths from, within that checkout.
3. Update them to the exact verified artifacts for this release — the actual
   verified source archives, nothing assumed.
4. Verify every affected link or path resolves, and run that repository's
   relevant site checks.
5. Report any missing or unverified asset instead of guessing a replacement.

Do not commit, push, or deploy the landing checkout as part of this procedure;
leave its changes in its working tree for its own maintainer.

## Boundaries

- No commits, pushes, tags, deploys, or publishes are performed by this
  procedure; agents never run `git commit` or `git push` (see
  [AGENTS.md](../AGENTS.md)). Every step above is a maintainer action.
- The landing-repository location is requested fresh for each release and is
  never searched for, discovered, guessed, reused, or stored anywhere in this
  repository.
- No documentation paths pointing into external workspaces belong in this
  repository; the canonical public repository above is the only external
  identity this project documents.
