---
id: ST-115
title: Write Unit none and a finished Docs check in an upgrade's pull request, and accept them in the checklists
tier: next
kind: product
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew upgrading a project to a new steward release, I want the pull request
`steward upgrade` opens to pass review as it is, so that each release's upgrades stop blocking on
an empty `Unit:` line and an unfinished Docs check, as pinpoint's and steward's did for v0.4.0.

## Acceptance criteria

- [ ] **AC-1** — **Unit line.** The body `steward upgrade` writes (`pullBody`,
      `scripts/dispatch/upgrade.mjs`) has `Unit: none` where it now leaves the line empty: in
      steward's own frame, and in a project template whose `Unit:` line is empty. A template
      `Unit:` line with text of its own is left as it is. The crew section's Unit suggestion says
      that the line says `none` because an upgrade implements no unit.
- [ ] **AC-2** — **Docs check.** The Docs check section states, as a finding rather than a request,
      that `steward upgrade` changed only the files it lists under What changed, so that no
      documentation changed with it. The request that the crew confirm whether documentation
      must change, now under Docs check as **Crew action required**, moves to the crew section, as
      a suggestion.
- [ ] **AC-3** — **Checklists.** The **Every pull request** item on the `Unit:` line, in both
      `templates/review-checklist.md` and this repository's `REVIEW.md`, also accepts `Unit: none`
      for a pull request opened by `steward upgrade` whose changes are only those its body lists
      under What changed.
- [ ] **AC-4** — **Docs.** `README.md`'s account of `steward upgrade` says what its pull request's
      `Unit:` line and Docs check say. It also says that a project installed before this change
      keeps its own copy of the checklist, which `steward upgrade` does not change, so the crew
      adds the same acceptance to it by hand if they want upgrades to pass there. The
      **Planned (ST-115)** marker in `docs/agent-workflow-design.md` is removed, with the passage
      corrected wherever what was built differs.
- [ ] **AC-5** — **Tests**, in Vitest, in `scripts/dispatch/upgrade.test.mjs`:
      - with no template, and with a template whose `Unit:` line is empty, the body's line is
        `Unit: none`; with a template whose line has text, that text is kept;
      - the Docs check section holds no **Crew action required**, and the crew section does.

## Out of scope

- Changing a project's installed checklist from `steward upgrade` or `init`.
- Checking a project's documentation for the old pin.
- Marking the upgrade's pull request ready, or landing it.

## Constraints

- Breaking changes are acceptable: only the owner's projects use steward (crew, 2026-11-25).

## Context

- `scripts/dispatch/upgrade.mjs`: `bodySections` builds `whatChanged`, `verification`,
  `docsCheck` and `crew`; `pullBody` fits them into the project's template or steward's frame.
- v0.4.0's upgrades: pinpoint #82 was blocked on its empty `Unit:` line and unfinished Docs check
  until an Issue was written for it (#83); steward #204 was blocked the same way until ST-113 was
  written for it (#205).

## Open questions

*(none)*
