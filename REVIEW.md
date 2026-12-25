# Review Checklist

The checklist a pull request is reviewed against. A section applies when its
`Applies when:` line says so, and a section without one always applies. How a
review is run and reported is in `.claude/prompts/reviewer.md`.

## Reading the pull request body

Every PR uses [`.github/pull_request_template.md`](.github/pull_request_template.md),
which has three required sections: **What changed**, **Verification**, and
**Docs check**.

**Check the content of each section, not that the heading exists.** A template
auto-populates, so an unfilled one is structurally identical to a filled one.
These do not satisfy the requirement:

- A section left as its HTML comment placeholder, or emptied to a blank.
- `Verification: N/A`, `tests pass`, `all green`, or any claim without the
  command and its actual result.
- `Docs check: none needed` with no statement of what was considered.

A section that restates the PR title in other words is also unfilled.

1. All three template sections are present and substantively filled, per above.
2. **Docs check** records a real outcome for `README.md` — what changed, or
   why nothing needed to.

## Every pull request

1. Commit granularity: one commit is right for most changes.
2. The diff matches the **What changed** description. No unrelated changes
   riding along.
3. Statements the pull request adds about how the repository works, in
   documents, comments, commit messages or its body (what a file says, counts,
   which component does what), are true at its head.
4. A change to code links the unit it implements, with a `Unit:` line in its
   body. `Unit: none` is accepted only where no unit could exist, such as a
   pull request that writes the unit itself, or one into a release branch
   that reverts a deferred capability and names the pull requests it
   reverts. It is also accepted where the only changes to code are to
   comments and test descriptions, so that documentation can be corrected
   wherever it is written. It is also accepted for a pull request `steward
   upgrade` opened, whose changes are only those its body lists under What
   changed. The review's note on the unit says which it found:
   a link read, a link not read and why, `Unit: none`, or no `Unit:` line, and
   several links are reported as such.
5. A pull request into a release branch (`release/vX.Y.Z`) changes nothing
   under `stories/`: stories are written and moved on `main`
   (`docs/release-review.md`).
6. No AI attribution (`AGENTS.md`, "Every pull request"): neither the body nor any
   commit message in the pull request's range carries a `Co-Authored-By:`
   trailer or a "Generated with" line. The `Coder:` line is provenance, and is
   not a finding.

## Changes to code

Applies when: the diff changes code, tests, workflow files or prompts.

1. No test was skipped, disabled, quarantined, weakened, or deleted in order to
   make something pass.
2. No coverage-percentage tooling is added. Its absence is deliberate; see
   `AGENTS.md`.

## Integrity

1. The **Verification** section gives each command run and its actual result,
   rather than an assertion that checks passed. A result that is a measurement
   gives its numbers, taken the same way across a before/after comparison. When
   no project check applies to a change, the section explains why and gives a
   command showing what changed, such as a diff, with its output.
2. A check that could not be run is stated as such, with the reason, rather
   than quietly omitted from the list.
3. No local workaround is left in the diff. A path, config, or flag patched
   in order to get a check running locally must be reverted before pushing.
4. Scope was not widened beyond the task the PR set out to do.

## Conformance to the unit

Applies when: the pull request implements a unit.

1. **Completeness** — every acceptance criterion in the unit is delivered.
   Name any that are not. A PR into `main` ticks each AC it delivered in the
   story file (`stories/README.md`, "Acceptance criteria and tests"). An AC
   left unticked must be explained in the PR body, and an AC delivered but left
   unticked is a finding here. A PR into a release branch ticks nothing: it
   changes nothing under `stories/`.
2. **Fidelity** — each AC is genuinely satisfied, not merely named in a test.
   A test named `ST-49/AC-3` that does not exercise AC-3 fails this item. So
   does a ticked AC: a tick is the author's claim, and one that is not
   genuinely delivered fails this item as surely as a misnamed test.
3. **Containment** — nothing in the diff falls under the unit's
   **Out of scope**, and nothing implements a decision the unit left open.
   CI enforces the `stories/` part of this mechanically
   (`scripts/dispatch/story-containment.mjs`): the only changes a
   story's own pull request may make under `stories/` are that story's move
   into `stories/done/`, its acceptance-criterion lines ticking, its
   `blocked:` edit, and `**After review:**` lines added to its **Out of
   scope**, in the form the same file requires. One that moves its story may
   also add new stories as drafts, on the conditions in the same file.
   The reviewer's judgement is still needed for the rest —
   whether the diff outside `stories/` strays into the unit's Out of scope,
   or implements a decision it left open.
4. When the unit is a story file and the PR is into `main`, the story file is
   moved to `stories/done/` in this PR. A PR into a release branch moves none.

## Changes to stories

Applies when: the pull request adds or changes a file under `stories/` without implementing one, or is a story's own pull request and adds a story.

1. A new story takes the next unused `ST-<n>`, checked as `stories/README.md`,
   "Numbering", says: against `stories/` (`done/` and `retired/` included) and
   every branch on `origin`. Numbers are never reused or renumbered.
2. **Schema** — each added or changed story matches `stories/_TEMPLATE.md`:
   the frontmatter keys, the six sections, and AC ids of the form `AC-N`
   (or `AC-Nx`).
3. **Readiness** — a story whose Open questions section is empty passes the
   readiness test in `stories/README.md`: each AC can be checked by someone
   holding only the story and a diff. An AC that could not fail is a finding.
   A story that is not ready must say so, with its questions under Open
   questions, which keeps it `draft`.
4. **Claims** — every statement the story makes about the repository is true
   at the PR's head: files, functions, line numbers, counts, behaviour, and
   what another story says. Check each one (`AGENTS.md`, "Claims about this
   repository").
5. **Stable ids** — a story that is already in flight (a `story/ST-<n>-*`
   branch exists on `origin`) does not have its AC ids renumbered. A new AC
   goes in with a letter suffix.
6. **Consistency** — the story does not contradict or duplicate another
   story's ACs. Where it takes over part of another story, that story is
   edited in the same PR, and every reference to the moved part is updated.
7. **Decisions recorded** — a design decision the story makes is written into
   `docs/agent-workflow-design.md` in this PR, marked as that document's
   "Reading this document" note says, and the story has an AC to resolve the
   marker. A decision that exists only in a story is a finding.
