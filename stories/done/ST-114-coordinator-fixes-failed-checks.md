---
id: ST-114
title: Have the coordinator fix a handoff's pull request whose checks failed, within the same bound as review blocks
tier: next
kind: product
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew who hands units to the coordinator, I want it to answer a failed check on
the pull request a handoff produced as it answers a review's `block`, by having a coder fix the
branch, so that a red check does not wait for me, and so that failures a coder cannot fix stop at
the same bound and come back to me.

## Acceptance criteria

- [x] **AC-1** — **Which checks count.** A check at a pull request's head has failed, for this
      story, when it is one the project's `landWhen` names (any check, under `"all-checks"`),
      read from `main`'s `steward.config.json` as landing reads it, and it is a check run whose
      `status` is `completed` and `conclusion` is exactly `failure`, or a commit status whose
      `state` is exactly `failure`. `review/agent` never counts, as `checksGreen` leaves it out
      (`scripts/land/checks-green.mjs`). Any other conclusion or state (`cancelled`, `timed_out`,
      `action_required`, `startup_failure`, `stale`, `error`, still running) does not count.
- [x] **AC-2** — **Which pull requests are fixed.** A pull request is considered for a fix under
      ST-111's conditions (`selectFix`, `scripts/dispatch/handoff-fix.mjs`), with one change:
      instead of requiring the latest honoured verdict at its head to be a `block`, it requires a
      verdict at its head (any verdict) and either that verdict is a `block` or a check at the head
      has failed (AC-1) while none of the checks `landWhen` names is still running. A head with
      a recorded fix is still not fixed again, whatever caused it.
- [x] **AC-3** — **One bound for both.** The count AC-2 compares with `ROUND_BOUND` is the honoured
      blocks counted as the gate counts them since `review-blocked` was last removed (as ST-111
      counts them), plus the fixes recorded for that pull request with `cause: 'checks'` (AC-5)
      admitted since that removal (or ever, with no removal). When a fix would be refused only
      because this count has reached `ROUND_BOUND` and the pull request does not carry
      `review-blocked`, the coordinator adds the label, so that removing it is the one way to
      start the count again, as for review blocks. `status` lists it at the bound, as ST-111 does.
- [x] **AC-4** — **What the coder is told.** The retry section (`retrySection`,
      `scripts/dispatch/invocation.mjs`) has `source: 'ci'` when no `block` is at the head, and
      `source: 'review'` when one is. Its findings name each failed check (AC-1) with its
      conclusion or state, and, for a check run that is a GitHub Actions job, the end of its log,
      cut to the same length `ci.mjs` cuts a log to (`CI_LOG_EXCERPT_MAX_CHARS`, imported, not
      restated). When a `block` is at the head as well, the verdict's findings come first, then
      the failed checks.
- [x] **AC-5** — **The record.** Each fix entry in the handoff's record gains `cause`: `review`,
      `checks` or `both`, written in the same locked write that admits it. `steward handoff show`
      and `status` give the cause with the fix. An entry written before this story, with no
      `cause`, reads as `review`.
- [x] **AC-6** — **Docs.** `README.md`'s "A fix of a handoff's pull request" says which failed
      checks a fix answers, that both kinds share one bound, and that the coordinator adds
      `review-blocked` at the bound when a review did not. `docs/agent-workflow-design.md`'s
      decision on fixing failed checks has its **Planned (ST-114)** marker removed, with the
      passage corrected wherever what was built differs.
- [x] **AC-7** — **Tests**, in Vitest, with GitHub and the coder faked as `handoff-fix.test.mjs`
      fakes them:
      - a `failure` of a check `landWhen` names, at a head with a passing verdict, admits a fix
        whose retry section has `source: 'ci'` and names the check;
      - a `cancelled` check, a check `landWhen` does not name, a check still running, and a head
        with no verdict each admit no fix;
      - a head with a `block` and a failed check admits one fix, `cause: 'both'`, whose findings
        hold both;
      - with two blocks and one checks fix recorded, no fix is admitted and `review-blocked` is
        added; after its removal one is admitted;
      - an entry with no `cause` reads as `review`.

## Out of scope

- Telling setup, infrastructure or flaky failures apart from failures in the change. A failure of
  any of them counts once per head, and the bound stops it (crew, 2026-12-11: one bound, shared).
- Re-running a check, or waiting for one to be re-run.
- Pull requests that no handoff produced, and steward's own story loop (`story.mjs`, `ci.mjs`),
  which is not changed.
- Running a fix beside a review, which is ST-85's, or beside another coding session, which ST-85
  leaves out of scope too.

## Constraints

- The threat model is ST-111's: one member of the crew, as one OS user, running one coordinator on
  one machine, with the pull request's branch pushed only by steward and the crew. A check that
  changes between the coordinator's read of it and the fix's admission is out of scope unless a
  criterion names it.
- Breaking changes are acceptable: only the owner's projects use steward (crew, 2026-11-25).

## Context

- `scripts/dispatch/handoff-fix.mjs` selects, admits, runs and records fixes (ST-111).
- `scripts/land/checks-green.mjs` reads a head's check runs and statuses against `landWhen`;
  `scripts/land/runway.mjs` shows the GitHub reads.
- `scripts/dispatch/ci.mjs` composes CI findings for steward's own story loop
  (`composeCiFindings`, `excerptLog`); its header says the handoff coder does not import it, and
  a test checks that. Share what is needed by moving it, not by importing `ci.mjs`.
- `docs/outline.md`, "0.5.0", is the roadmap entry this story refines for failed checks.

## Open questions

*(none)*
