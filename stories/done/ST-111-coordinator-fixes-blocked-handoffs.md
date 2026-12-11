---
id: ST-111
title: Have the coordinator fix a blocked handoff's pull request, a bounded number of times
tier: normal
kind: product
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew who hands units to the coordinator, I want it to answer a `block` on the
pull request a handoff produced by having a coder fix that pull request's branch, a bounded number
of times, so that a review's findings are acted on without my restarting the work by hand, and so
that work that keeps failing review stops and comes back to me instead of looping.

## Acceptance criteria

- [x] **AC-1** — **Which pull requests are fixed.** In its turn for a project, the coordinator
      considers a fix for a pull request only when all of these hold: it is the pull request of a
      `completed` handoff of that project (the handoff's `completion`); it is open and not a draft;
      it does not carry `review-blocked`; the latest honoured verdict at its current head is a
      `block`; the honoured blocks counted as the gate counts them, since the label's latest
      removal (`countBlockingVerdicts` and `latestRemoval`,
      `scripts/land/apply-review-blocked.mjs`), number fewer than `ROUND_BOUND` from that module,
      imported, not restated; and no fix has been admitted for that pull request at that head
      (AC-4). A pull request no handoff produced is
      never fixed, the crew's and a story coder's included.
- [x] **AC-2** — **Admission.** A fix is coding work: it takes the coordinator's one coding
      admission, under the same usage limits as a handoff's coder, and the coordinator still runs
      one coding session at a time. When a fix and a pending handoff are both eligible, the fix is
      admitted first; among fixes, the pull request blocked longest ago first. The handoff's
      approval is what authorizes the fix: no new approval is asked for.
- [x] **AC-3** — **The fix run.** It works in a fresh worktree of the project's owned checkout at
      the pull request's head, on its existing branch. It starts the handoff coder
      (`.claude/prompts/coder-handoff.md`) on the handoff's approved snapshot, as `executeHandoff`
      does (`scripts/dispatch/handoff-coder.mjs`), with a retry section (`retrySection`,
      `scripts/dispatch/invocation.mjs`) giving the round (the block count of AC-1), the rounds
      remaining after this one, as `retrySection` means them (`ROUND_BOUND` less one, less that
      count, so that the last fix AC-1 admits is told none remain), the branch and the blocking
      verdict comment's findings. Steward commits and pushes its work to the same branch as a
      fast-forward of the head that was blocked, never a force push, and replaces the pull request's
      body with one built as `publishHandoff` builds it (`scripts/dispatch/handoff-publish.mjs`),
      from the fix's `## PR body`, so that its `Unit:` line, closing reference and provenance are
      steward's. The title, draft state and labels do not change. The coordinator then reviews the
      new head as it reviews any head: this story changes nothing in review or landing.
- [x] **AC-4** — **One fix per blocked head, recorded first.** Before any side effect, in one
      locked write, as a coding admission is written now, the handoff's record gains the fix: an
      admission ID, the pull request, the blocked head and the time. When the run ends, the same
      entry gains its outcome: `pushed`, with the new head; `no-change`, when the coder committed
      nothing; or `stopped`, with the reason (among them the branch having moved on `origin` since
      the block, which pushes nothing). A `start` that finds a coordinator gone marks a fix it had
      admitted `interrupted`, as it does an admitted handoff, and runs nothing again. A head with
      any recorded fix is not fixed again, whatever its outcome.
- [x] **AC-5** — **Status.** `steward coordinator status` (and `--json`) shows a fix that is
      running, naming the project, pull request and round. It lists for the crew a pull request
      whose fix ended `no-change`, `stopped` or `interrupted`, and one at the bound (AC-1's count
      equal to `ROUND_BOUND`, or `review-blocked` on it), each saying what happened.
      `steward handoff list` and `show` give each fix of a handoff with its outcome. Dismissing
      the handoff (`steward handoff dismiss`) hides these entries as it hides the handoff, and
      changes nothing the coordinator does.
- [x] **AC-6** — **The crew's ways back in are unchanged.** A member of the crew who pushes to
      the branch, removes `review-blocked`, or closes the pull request needs no other command: a
      new head blocked again is a new head (AC-4), and a removal of the label restarts the count
      as the gate restarts it (AC-1).
- [x] **AC-7** — **Docs.** `README.md`'s account of the coordinator and of handoffs says what a
      fix is, when the coordinator starts one, its bound, and what the crew sees and does. The
      **Planned (ST-111)** marker in `docs/agent-workflow-design.md`, "Approved coding handoffs
      and sequential execution", is removed, with the passage corrected wherever what was built
      differs. `docs/glossary.md`'s **take** no longer calls a flight on a go-around planned, and
      **go-around** says that the coordinator fixes a handoff's pull request.
- [x] **AC-8** — **Tests**, in Vitest, with GitHub and the coder faked as the coordinator's tests
      fake them now:
      - each condition of AC-1 left out in turn admits no fix, and with all of them one fix is
        admitted;
      - a fix is admitted before an eligible pending handoff (AC-2);
      - a fix pushes a fast-forward to the same branch and replaces the body with steward's
        `Unit:` line, and a branch moved on `origin` pushes nothing and ends `stopped` (AC-3,
        AC-4);
      - a fix whose coder commits nothing ends `no-change`, and that head is not fixed again;
      - an admitted fix found by `start` is marked `interrupted` and not run again;
      - at `ROUND_BOUND` blocks no fix is admitted, and after a removal of `review-blocked` one is;
      - the fix at `ROUND_BOUND` less one blocks is told it is the last, with no rounds remaining;
      - `status` shows a running fix and lists each ending of AC-5.

## Out of scope

- Failed checks. Fixing a pull request whose CI failed is a later story: which failures a fix can
  help, and which it cannot (setup, cancellation, infrastructure), is still to be decided
  (`docs/outline.md`, 0.5.0).
- Pull requests that no handoff produced, and steward's own story coder (`retryStory`,
  `scripts/dispatch/story.mjs`), which is not changed.
- A conflict with `main`, or rebasing the branch. A fix works on the head that was blocked.
- Running a fix beside review or another coding session. ST-85 holds concurrency.
- Changing review, the gate, `review-blocked`, or landing.
- **After review:** Any change to the branch on `origin` between a fix's last read of it and its push, such as its deletion, which the push makes again, or its move to a commit the push extends; either way the fix is recorded as `pushed` (AC-3, AC-4), and the push is not made conditional on the blocked head still being there (crew, 2026-12-10). Follow-up: none.

## Constraints

- The threat model is one member of the crew, as one OS user, running one coordinator on one
  machine, with the pull request's branch pushed only by steward and the crew, as for handoffs
  (`scripts/dispatch/handoff.mjs`'s header).
- Breaking changes are acceptable: only the owner's projects use steward (crew, 2026-11-25).

## Context

- `scripts/dispatch/handoff-coding.mjs` admits, runs and records a handoff's coding;
  `scripts/dispatch/handoff.mjs` holds the records, their statuses and their lock.
- `scripts/dispatch/story.mjs`'s `decideVerdict` and `retryStory` (`coder.mjs`) are the story
  loop's bounded fix, with its own `MAX_ROUNDS`; they show the retry section and the findings in
  use, and are not reused for handoffs.
- `scripts/dispatch/review-eligibility.mjs` keeps a pull request labelled `review-blocked` from
  being reviewed; the gate applies the label at `ROUND_BOUND` blocks
  (`.github/workflows/review-gate.yml`).
- `docs/outline.md`, "0.5.0 — Automated fixing and discovery/execution separation", is the
  roadmap entry this story refines for review blocks.

## Open questions

*(none)*
