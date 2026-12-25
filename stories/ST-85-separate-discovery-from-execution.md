---
id: ST-85
title: Keep scanning, reviewing and landing while a coding session runs
tier: next
kind: product
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew who hands several units to the coordinator at once, I want its scans,
reviews and landings to carry on while a coder works, so that a pull request that is ready to be
reviewed or landed does not wait for a coding session that can last as long as a coder session
does.

## Acceptance criteria

- [ ] **AC-1** — **Coding runs beside the rest.** A coding turn (a fix, `codeNextFix`, or a
      handoff, `codeNextHandoff`, as `scheduleReviews` takes them through `coding.turn` in
      `scripts/dispatch/coordinator-scheduler.mjs`) is started and not waited for: while it runs,
      scans come due and run, and review turns and landing attempts run, as they do with no
      coding. The intervals keep their times, and `status` gives `nextScanAt` (and
      `nextLandingScanAt`) while a coder works.
- [ ] **AC-2** — **Fixed capacity.** At most one coding session and at most one review run at once,
      and landing attempts run one at a time, as now. No setting changes these numbers. A coding
      turn is admitted only when no coding turn is running, at the point in a pass where the
      coordinator would take one now; work that was eligible but not admitted is looked at again
      at a later pass, not on a wake-up when the session ends.
- [ ] **AC-3** — **The checkout is shared one step at a time.** Within the coordinator, no two of
      its own git commands run in a project's owned checkout at once: the update to `main`, a
      worktree's creation or removal, a fetch and a push each wait for one already running there.
      Commands a coder or reviewer session runs in its own worktree are not covered.
- [ ] **AC-4** — **Stop and restart.** A graceful stop admits no new review or coding turn and
      waits for both a running review and a running coding turn to end before the coordinator
      exits. A `start` after a coordinator that ended without a graceful stop marks the work it
      admitted as `start` marks it now (an admitted handoff or fix `interrupted`, a review as
      ST-60 recovers it). No record or field is added to make this so.
- [ ] **AC-5** — **Status.** `steward coordinator status` (and `--json`) shows a running review
      and a running coding session at the same time, each as it is shown alone now.
- [ ] **AC-6** — **Docs.** `README.md`'s account of the coordinator's turns no longer says that a
      coding session delays scans, reviews or landing attempts, and says what runs at once (AC-2)
      and what a graceful stop waits for. The **Planned (ST-85)** marker in
      `docs/agent-workflow-design.md` is removed, with the passage corrected to what was built.
- [ ] **AC-7** — **Tests**, in Vitest, with a coding turn held open by a fake until the test
      releases it:
      - a scan that comes due while the turn is held runs, and a review it finds is reviewed;
      - a landing attempt runs while the turn is held;
      - no second coding turn starts while the first is held, and one starts at the first pass
        after it is released;
      - two git steps on the same owned checkout, started together by the coordinator, run one
        after the other;
      - a graceful stop asked for while both a review and a coding turn are held exits only after
        both are released;
      - `status` shows the held review and the held coding session together.

## Out of scope

- Capacity settings, per project or per machine, and more than one coder or reviewer at once
  (crew, 2026-12-11: the simplest version first).
- New durable records, or recovery beyond what `start` does now.
- Waking up early when a coding session ends.
- Distributed execution, shared E-stop and cancellation of remote GitHub work.
- Altering review, landing or fixing authorization.

## Constraints

- The threat model is one coordinator on one machine, for one OS user. Commands the crew runs by
  hand while the coordinator works are not coordinated with it, as now, unless a criterion names
  them.
- Breaking changes are acceptable: only the owner's projects use steward (crew, 2026-11-25).

## Context

- `scripts/dispatch/coordinator-scheduler.mjs`'s header describes the passes and the coding turn
  as built (ST-93, ST-111); `scripts/dispatch/coordinator.mjs` holds `status` and the stop.
- `scripts/dispatch/handoff-coding.mjs` (`codeNextHandoff`) and `scripts/dispatch/handoff-fix.mjs`
  (`codeNextFix`) hold the coding turns. The git steps in the owned checkout are in
  `executeHandoff` (`scripts/dispatch/handoff-coder.mjs`), `executeFix` (`handoff-fix.mjs`) and
  `updateOwnedCheckout` (`scripts/dispatch/project.mjs`).
- Crew decision, 2026-11-07: do not build a general concurrency architecture merely to support
  inexpensive automatic landing. Crew decision, 2026-12-11: ST-85 is in 0.5.0 in its simplest
  form: fixed capacity with no settings, nothing new recorded, work that capacity holds back
  looked at again at a later pass, and landing outside the limits on model sessions.

## Open questions

*(none)*
