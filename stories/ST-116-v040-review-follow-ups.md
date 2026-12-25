---
id: ST-116
title: Correct the retry section's stale comment and name steward atc in the README
tier: next
kind: workflow
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew reading steward's code and README, I want the two things the v0.4.0
release review left stale to say what is true, so that neither misleads the next reader.

## Acceptance criteria

- [ ] **AC-1** — The comment above `retrySection` in `scripts/dispatch/invocation.mjs` no longer
      says that a coder cannot edit `.claude/prompts/`, which ST-108 made untrue (the coder is not
      restricted by the paths it changes). It says why the retry section is built in code instead,
      or drops the reason. No code changes.
- [ ] **AC-2** — `README.md`'s "The coordinator" section says that `steward atc` is another name
      for `steward coordinator`, taking the same subcommands, as `scripts/dispatch/cli.mjs`'s
      `COMMANDS` maps it.

## Out of scope

- Any other comment or README passage.

## Constraints

*(none)*

## Context

- `releases/v0.4.0.md` on `release/v0.4.0`, "The batch": ST-108 is `accepted-with-followup` for
  this comment, as #198's review observed.

## Open questions

*(none)*
