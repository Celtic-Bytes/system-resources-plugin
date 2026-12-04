# Release and handoff procedure

How a release of `system-resources` is verified and handed off. **No action on
this procedure is taken as part of regular development tasks** — it is the
reference for tag/release/handoff work only.

## Current state of this package

- The package is **private** (`"private": true`, version 0.1.0)
  and is **not published** to npm or any other registry. Privacy and
  non-publication do not change its license: the source is licensed under the
  GNU GPL v3 only ([`GPL-3.0-only`](../LICENSE)).
- No public repository, mirror, tag, or release is assumed by anything in this
  repo. Nothing here stores or implies an external repository identity, URL,
  path, remote, or publishing workflow.
- Consequently, the release assets that can currently be **verified** for this
  package are **source archives of the verified tree** — what `npm pack`
  produces from the packaged files (`package.json`, `README.md`, `LICENSE`,
  and `src/`),
  or an equivalent source archive of the checked-out tree. This project has
  **no binaries** today; if other assets are ever produced, only assets that
  actually exist and can be verified may be referenced — never a name or URL
  for a fictitious one. If a requested asset does not exist and cannot be
  verified, **report it as missing** instead of inventing a name or a link.

## Verification before handoff

A release may be handed off only when all of the following hold at the exact
tree being released:

1. `npm ci && npm run check` passes (typecheck, lint, format, full offline
   test suite).
2. `npm pack --dry-run --json` shows exactly the intended contents: the TUI
   entry (`src/tui.tsx`), all runtime modules under `src/`, `package.json`,
   the README, and the LICENSE — and **nothing** from `prototype/`, `tests/`,
   `.github/`, `docs/`, `node_modules/`, or other private material (the CI
   package-contents step asserts this exact file set).
3. `package.json` and `package-lock.json` agree on name, version, and
   license (`tests/package.test.ts` asserts the version and license agreement
   between the two files and the package-name identity in `package.json`; it
   does not compare the lockfile's name field).
4. If a tag is involved, the tag matches the `package.json` version and points
   at the verified tree.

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
  [AGENTS.md](../AGENTS.md)).
- No copied repository identifiers, no documentation paths pointing into
  external workspaces, and no assumptions about specific forges, mirrors, or
  publishing workflows belong in this repository.
