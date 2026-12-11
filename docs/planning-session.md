# The planning session

> **OQ numbers.** This document was written in tower-workshop-paths, and moved to steward with its
> history. An `OQ-<n>` in it means a tower-workshop-paths story, found in that repository's
> `stories/done/` or `Completed-Questions.md`. Steward's own stories are numbered `ST-<n>`.

Instructions for the session that plans steward with the crew and writes and refines its stories.
It was called Session A until 2026-10-12. The release review follows these instructions too when
it writes a story (`docs/agent-workflow-design.md`, "The release review is the planning session
wearing a different hat").

Instructions only. Where a rule is defined elsewhere, this file points there rather than restating
it. The role itself is described in [`docs/agent-workflow-design.md`](agent-workflow-design.md),
"The shape" and "The story artifact". [`AGENTS.md`](../AGENTS.md) applies as well, its "Opening a
pull request" section included, except where this file says otherwise.

## Before writing a story

- Read [`stories/README.md`](../stories/README.md) for the schema, the status derivation and the
  readiness test, and start from [`stories/_TEMPLATE.md`](../stories/_TEMPLATE.md).
- Read `REVIEW.md`, "Changes to stories". That is what the story's pull request is reviewed against.
- Sizing is the planning session's judgement, and so is saying when a story is too big
  (`docs/agent-workflow-design.md`, "Sizing is a judgment, and it is the planning session's").

## Writing it

- Use the next unused `ST-<n>`, checked against `stories/` (`done/` and `retired/` included) and
  every branch on `origin` (`git ls-remote --heads origin`): a story still being written is on its
  branch and not yet on `main`.
- Work on a `write-story/<slug>` branch, never `story/…`, which is the name a coder's branch takes.
- Set `blocked:` only where something stops the story being built, with the reason. Until steward's
  coder works, a story is built by hand, and that alone is not a reason (owner, 2026-10-12;
  `docs/agent-workflow-design.md`, "Portability", "Decided so far").
- Record a design decision the story makes as `AGENTS.md`, "Stories", says: in the same pull
  request, marked as not yet built.
- Record each decision as the crew's statement, dated, with the options considered, and correct
  every other copy of a claim it revises.
- Bound every safety acceptance criterion by a stated threat model: whose use it protects, and
  against what, such as one member of the crew running one command from an ordinary checkout.
  Name what it does not cover under **Out of scope**. A criterion promising safety under any
  configuration, or against any concurrent process, cannot be finished: a review can always find
  one more case, and each fix adds code for the next review to search (crew, 2026-10-30, after
  ST-56's reviews).
- Write a criterion that guards against a change someone else makes as the check steward makes,
  not as an outcome: "reads the branch on `origin` just before it pushes, and pushes nothing if it
  has moved", not "a moved branch pushes nothing". A check can be confirmed in the code. An outcome
  can be broken by a change made just after the check, so each fix leaves a narrower case for the
  next review, as the reviews of ST-111's pull request, #206, did.
- Where a story states its threat model, it also says whether changes the crew makes while steward
  runs, between one of its steps and the next, are covered. They are out of scope unless a
  criterion names them. A gap a review finds is closed in the story, not by asking the review to
  let it pass (crew, 2026-12-10, after #206's reviews).
- A criterion promising what is left after a failure, such as a file left as it was, names what
  makes that true, such as a write to a temporary file and a rename over the target. Otherwise the
  story and the code can each be read as right, and a review finds the difference (crew, 2026-11-03,
  after ST-60's reviews).
- Before opening the pull request, run `node scripts/lint-stories.mjs` and
  `node scripts/dispatch/queue.mjs`. The story should lint with no blocking violation, and the
  queue should show the status you intend: `draft` while its Open questions section holds
  anything, otherwise `ready`, `waiting` on its `depends_on`, or `blocked` with the reason.

## Handing it over

Decided by the owner on 2026-09-28, and revised by the crew on 2026-12-11.

- **Open every pull request as a draft.**
- **Mark it ready once it needs nothing more from the crew**: the crew has agreed what it does,
  and no question about it is left for them. Until then it stays a draft. Marking a pull request
  ready is the go-ahead for it to be reviewed and landed. The landing sweep never lands a draft
  (`scripts/land/select-candidates.mjs`). Until 2026-12-11 it was marked ready only on the crew's
  word.
- Once it is ready, the coordinator reviews it, and lands it where the project's `land` is `true`.
- If its review blocks, fix the story on the same branch. Its new head is reviewed afresh. A block
  on the pull request's description alone is fixed by editing the description, then having a
  member of the crew, or a session they ask, run `steward review <pr-number> --rereview`.

A story's pull request carries `Unit: none`, since the planning session writes the unit rather than
implementing it.

## Acting for the crew

Decided by the crew on 2026-12-11: `steward` commands the crew has asked this session to run
without asking each time. A landing run this way is one `AGENTS.md`, "Every session", allows.

- **Handoffs.** Once the crew has agreed the scope of a release, a feature or a set of changes, add
  the handoffs for it (`steward handoff add`) without asking again for each one, in whatever order
  suits the plan, all at once if that suits it.
- **Landing.** Run `steward land <pr-number>` on a pull request that has passed review and needs it,
  without asking. Where the crew should look at a pull request before it lands, say so and wait
  for their word instead.

## Stopped stories

- A story that comes back with `blocked:` set is the planning session's to resolve with the crew.
  Clearing `blocked:` is the planning session's (`stories/_TEMPLATE.md`).
- A story the crew decides not to build is retired to `stories/retired/`, as `stories/README.md`,
  "Lifecycle", describes.
- When a review first shows a story and its code disagreeing, stop and bring the finding to the
  crew, with the options, before anything is fixed. Whether the code or the story changes is the
  crew's to decide. Do not settle it in a prompt to a coder, or choose a narrower fix than the one
  the finding offers (crew, 2026-11-03, after the reviews of #108 and #111).
- When the crew decides a case a review found is excluded, add an `**After review:**` line for it to
  the story's **Out of scope**, on the story's own pull request, in the form `checkStoryContainment`
  requires (`scripts/dispatch/story-containment.mjs`). Add one only once the crew has decided. When
  the crew wants the case done later, add a draft story for it in the same pull request and name it
  as the line's follow-up (`docs/agent-workflow-design.md`, Part 3, "Decided so far", "A case a
  story excludes does not block").
- A coder run by hand is told to stop and report if a criterion's promise cannot be kept as written.
- `review-blocked` brings a pull request to the crew's attention. It is not a hard stop. Once the
  crew has agreed what comes next, that agreement is the word to remove the label: remove it and
  get on with the work, without asking again (crew, 2026-11-03).
