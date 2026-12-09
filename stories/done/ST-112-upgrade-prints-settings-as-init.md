---
id: ST-112
title: Print the settings an upgrade changes as init prints them
tier: fix
kind: product
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew upgrading a project, I want the `steward.config.json` that `steward upgrade`
changes to be printed as `init` prints it, so that the upgrade's pull request does not fail a
project's Prettier check, and the file keeps the form ST-74 gave it.

## Acceptance criteria

- [x] **AC-1** — When a migration changes the settings, `upgrade` (`scripts/dispatch/upgrade.mjs`,
      where it builds `proposedConfigText`) prints the proposed `steward.config.json` with
      `projectJson` (`scripts/dispatch/init.mjs`), reused rather than restated, in place of
      `JSON.stringify(…, null, 2)`. The text it validates with `readSettings` is the text it
      commits.
- [x] **AC-2** — A test upgrades a project whose `steward.config.json` is as v0.3.0's `init` wrote
      it: `repo`, `setup: null`, `check: null`, `landWhen: "all-checks"`, `land`,
      `unitLinks: ["file", "issue"]`, `rulesFile: "REVIEW.md"` and `inspectAfterHours: 24`, in that
      order, printed by `projectJson`. The proposed `steward.config.json` equals those settings
      without `check`, printed by `projectJson`, and passes `prettier.check` with the Prettier
      version `package.json` pins and `filepath: 'steward.config.json'`. The test fails against the
      code before this story.
- [x] **AC-3** — When no migration changes the settings, `upgrade` leaves `steward.config.json`
      as `main` has it, byte for byte, as before. The existing test "ST-105/AC-3: an upgrade of a
      project whose file has no check makes no settings change" still passes, unchanged.
- [x] **AC-4** — `README.md`, "Upgrading steward in a project", says that a `steward.config.json`
      the upgrade changes is printed as `init` prints it, in the form Prettier's default options
      give, so a project that formats it otherwise may need to format it again.
- [x] **AC-5** — The **Planned (ST-112)** marker in `docs/agent-workflow-design.md`, Part 3,
      "Decided so far", is removed, with the passage corrected wherever what was built differs.

## Out of scope

- Keeping a project's own formatting of `steward.config.json`, such as tabs or its own Prettier
  options. The changed file is printed in one form, `init`'s.
- Changing `projectJson`, or what `init` writes.
- Any other migration, or changing which keys ST-105's migration removes.

## Constraints

*(none)*

## Context

- Found by the v0.4.0 release review's walkthrough on 2026-12-09: on the playground, v0.3.0
  installed (playground #89), then `steward upgrade --ref` at the release branch's commit
  `ee00a78` (playground #90). The upgrade removed `check` and printed `unitLinks` one value to a
  line, and `npx prettier@3.9.10 --check steward.config.json` then reported code style issues.
- ST-105 (`stories/done/ST-105-retire-check-setting.md`) registered the first migration,
  `ST-105-remove-check`, in `MIGRATIONS`; before it no upgrade rewrote the settings.
- ST-74 (`stories/done/ST-74-prettier-compatible-init-files.md`) made the files
  `init` adds pass default Prettier; `projectJson` is how it prints `steward.config.json`, and
  `init.test.mjs` checks its output with the pinned Prettier.
- `scripts/dispatch/upgrade.test.mjs` already imports `prettier`, and has the ST-105/AC-3 tests.
- This is a release-blocking fix for v0.4.0: it lands on `main`, then reaches `release/v0.4.0` as a
  cherry-pick of its changes outside `stories/` (`docs/release-review.md`, "The walkthrough").

## Open questions

*(none)*
