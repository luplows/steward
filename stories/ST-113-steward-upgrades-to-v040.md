---
id: ST-113
title: Upgrade steward's own installation to v0.4.0
tier: fix
kind: workflow
depends_on: []
model: null
blocked: null
---

## Intent

As the crew, we want steward's own gate to run the steward it has just released, v0.4.0, so that
steward runs on itself what it ships, as it has since ST-82, and its own `steward.config.json`
drops the `check` key that v0.4.0 no longer reads.

## Acceptance criteria

- [ ] **AC-1** — `review-gate.yml`, `land-approved.yml` and `inspection.yml` in `.github/workflows/`
      are what `steward upgrade --to v0.4.0`, run from steward at `v0.4.0`, writes: each equals
      `fillPin`'s output for `v0.4.0` of the `templates/workflows/` file at that tag, every
      `github:luplows/steward#` reference in them names `v0.4.0`, and none runs
      `node scripts/dispatch/cli.mjs`. `ci.yml` is unchanged.
- [ ] **AC-2** — `steward.config.json` has no `check` key, and is otherwise as the upgrade printed
      it (`projectJson`, ST-112). Its other values are unchanged.
- [ ] **AC-3** — The tests that read steward's own workflows name `v0.4.0` where they named
      `v0.3.0`, and `npm run lint` and `npm test` pass.
- [ ] **AC-4** — The text that says which tag steward's own workflows run names `v0.4.0`:
      `README.md`'s description of this repository's workflows, and `docs/agent-workflow-design.md`
      wherever it states the current pin. Dated records keep the tag they were written with.
- [ ] **AC-5** — `docs/settings.md`, "This repository's file", shows the file as the upgrade left it,
      and no longer says that steward's own file keeps `check` until it upgrades.

## Out of scope

- Any change to `templates/`, `init` or `upgrade`.
- The other projects' upgrades to v0.4.0, which are their own pull requests.
- Accepting `Unit: none` for an upgrade's pull request in the example checklist or in `REVIEW.md`.

## Constraints

- The pull request changes protected paths (`.github/workflows/`, `steward.config.json`), so it
  lands only by `steward land <pr-number>`, on the crew's word.

## Context

- The pull request is #204, which `steward upgrade --to v0.4.0` opened on 2026-12-09, from steward
  at `v0.4.0` (tag of `7abce26`). Its generated commit is `bc94d75`.
- ST-82 (`stories/done/ST-82-convert-steward-gate.md`) converted steward's own gate to the thin
  workflows at `v0.3.0`. `docs/agent-workflow-design.md`, Part 3, "Decided so far", "Steward's own
  gate runs the thin workflows at the `v0.3.0` tag", says later repins use `steward upgrade`, and
  what their verification compares.
- ST-105 (`stories/done/ST-105-retire-check-setting.md`) retired `check`; its migration,
  `ST-105-remove-check`, is what removes the key.

## Open questions

*(none)*
