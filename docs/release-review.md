# The release review

Instructions for the session that reviews, with the crew, what has landed on `main` since the last
release, and cuts the next release on a release branch of its own. It was called Session B until
2026-10-12. Instructions only. The role, and why it works as it does, are in
[`agent-workflow-design.md`](agent-workflow-design.md), "The release review" and "A release branch
for each release". [`AGENTS.md`](../AGENTS.md) applies as well, its "Opening a pull request"
section included, and so does [`planning-session.md`](planning-session.md) whenever this session
writes a story. The words are those of [`glossary.md`](glossary.md).

## When it runs

- Only when the crew asks. Nothing schedules it.
- It is not a gate on merging. Work on `main` goes on while it runs: the release is reviewed on its
  own branch.

## Where it runs

- In a git worktree of its own, `steward.worktrees/release`, as `AGENTS.md`, "Opening a pull
  request", places worktrees, at `origin/main` once fetched.

## The batch and its branch

A release is cut from `main`, or, as a patch release, from the newest release's tag.

- **The batch of a release from `main`** is every commit on `main` since the previous release branch
  was cut from it: `git log <base>..origin/main`, where `<base>` is `git merge-base origin/main
  origin/<previous>`, and `<previous>` is the newest release branch, such as `release/v0.1.0`: the
  newest by version of those `git ls-remote --heads origin "release/v*"` lists, without their
  `refs/heads/`. With no release branch yet, the batch is all of `main`. A patch release's branch
  meets `main` where the release it repairs does, since its cherry-picks and reverts are new
  commits, so the same command serves after one.
- **It also takes every capability the previous release deferred**: each one the newest release's
  notes list as deferred, with the pull requests that built it. Its commits predate `<base>`, but
  it is still on `main`, and ships in this release unless it is deferred again, so it gets a
  verdict here like any other.
- **A patch release** repairs the newest release once it is tagged, and only when no release
  branch on `origin` is newer than that release's, so that its version is free: its branch is
  `release/vX.Y.(Z+1)`, cut from the tag `vX.Y.Z`. Its batch is only the pull requests into that
  branch: fixes cherry-picked from `main`, and reverts. An older release is not repaired; the next
  release replaces it.
- **Propose the version.** Steward's versions are semantic versions, `0.x.y` for now: a new minor
  version when anything a project uses has changed (a setting, a command, the example checklist or
  the workflow files), and a new patch version otherwise. The crew decides it, and fixes it before
  the branch is cut: the version is not revised during stabilization (see "The release notes").
- **Cut the release branch, on the crew's word**: `release/vX.Y.Z`, from the commit on `main` the
  batch ends at, `git push origin <commit>:refs/heads/release/vX.Y.Z`, or, for a patch release,
  from the tag's commit, `git push origin "vX.Y.Z^{commit}:refs/heads/release/vX.Y.(Z+1)"`.
  It is protected as it is pushed: the repository's branch protection rule for the pattern
  `release/*` has `main`'s settings, `test` and `review/agent` required, with `enforce_admins` on,
  and covers every release branch. Then read the protection back
  (`gh api repos/<owner>/<repo>/branches/release/vX.Y.Z/protection`) and confirm that the required
  checks are the intended ones and that administrator enforcement is on. Correct anything
  unexpected, on the crew's word, before the first release pull request proceeds. Report the
  branch's commit and what the read-back showed to the crew.
- **Replace a release branch that has no tag, on the crew's word**, when it has fallen so far behind
  `main` that bringing it up to date is more work than cutting it again. It is no release's record
  yet. First check that `git ls-remote --tags origin` lists no tag of its version, and that its last
  commit is on `main` (`git merge-base --is-ancestor`). Close the pull requests into it. The
  `release/*` rule forbids deleting it, so allow deletions on that rule, delete the branch, forbid
  them again, and cut it again as above. With no other release branch, its batch is all of `main`.
- From then on the release branch changes only through pull requests into it, reviewed and landed
  through the gate like any other. Nothing is pushed to it directly.
- **No pull request into a release branch changes anything under `stories/`.** Stories are written
  and moved on `main`: a fix's story is not on the release branch, and a deferred capability's
  story stays done on `main`.

## The walkthrough

- **Its inputs**, as the design doc's "Input assembly" lists them: the pull requests the batch
  merged and the units they link; every `pass-with-observations` verdict on them, read from their
  verdict comments; every story grounded or deferred during the batch; and every capability the
  previous release deferred.
- Group the batch by **capability**, as a project using steward meets it, not by pull request or
  story. For each capability: what it does now that it did not before, in plain words, and the
  pull requests that built it.
- **Scratch repositories.** The crew provides them, new or reset, and may provide the same one for
  every run below, the install and the upgrade. Each run starts on a scratch repository reset:
  `main` force-pushed to one commit (`init` clones `main`, so it needs one), with none of `init`'s
  files; every other branch deleted, so that none is left by an earlier `init`; every open pull
  request closed; no branch protection; and, on this machine, the project deactivated
  (`steward project deactivate <owner/name>`). Each round, the first and every repeat, runs the
  install and then the upgrade, at the same `<commit>`.
- **Run it as a project would**, from the release branch, once the first pull request into it has
  landed ("The release notes"), so that the candidate carries its version. On a scratch
  repository, reset, run `init --ref <commit>`, where `<commit>` is the release branch's last commit
  (`git rev-parse origin/release/vX.Y.Z` once fetched), so that the workflow files it writes install
  steward at that commit, since the tag does not exist yet (ST-44). Then mark ready and merge by
  hand the draft pull request `init` opens, as nothing has reviewed it (the gate cannot review the
  pull request that installs it), and run `steward protect` in the scratch repository's
  checkout, from steward installed at the same `<commit>`
  (`npx --yes --package=github:luplows/steward#<commit> steward protect`). Then open a test pull
  request there, and have it reviewed and landed, with protection set, with the commands the
  release documents. Report each command and its result, `protect`'s included. Run it again at the new last commit whenever a fix or a revert lands into
  the release branch, on a scratch repository reset again: `init` leaves a file that already
  exists as it is, so it would not repin the last run's workflows (ST-44). The tag's commit differs from the
  last one walked through only by the final notes.
- **Run the upgrade as a project would.** On a scratch repository, reset, install
  the previous release (`npx --yes --package=github:luplows/steward#<previous tag> steward init`,
  with its draft pull request merged by hand), so that it is installed at the previous release's pin.
  Then, in its checkout, run `steward upgrade --ref <commit>`, `<commit>` being the release branch's
  last commit, from steward installed at that commit
  (`npx --yes --package=github:luplows/steward#<commit> steward upgrade --ref <commit>`), since
  `upgrade` validates the result with the steward it is running. Merge the draft pull request it
  opens by hand, and check that every `github:luplows/steward#` in `.github/workflows/` on `main`
  names `<commit>` (`README.md`, "Upgrading steward in a project"). Run it again, with the new last
  commit, after each fix that lands into the release branch, each time from the previous release
  on a reset repository, since that is the upgrade projects make. After the tag, the scratch
  repository the last upgrade ran on, as that upgrade left it, moves to the release with
  `steward upgrade --to vX.Y.Z`, run from steward installed at the tag; when the candidate is the
  commit the tag names, that changes only the pin. Report each command and its result. A coordinator
  running on the scratch project's machine is stopped and started again by hand: `upgrade` does not.
- **Run the coding side as a project would**, for a release that ships it, at the same
  `<commit>`, before the tag. It runs on a real project the crew names, activated on this machine,
  with a unit that project actually wants, since what it lands is real work: a small ready file or
  Issue. On the crew's word, stop the coordinator running on this machine
  (`steward coordinator stop`). `stop` returns while admitted work is still finishing, and `start`
  refuses while the old process is alive, so wait until `steward coordinator status` reports
  `stopped`. Approve the unit from steward installed at `<commit>`
  (`npx --yes --package=github:luplows/steward#<commit> steward handoff add --repo <owner/name>
  --file <path>`, or `--issue <n>`). Then start the coordinator from steward installed at the same
  commit (`npx --yes --package=github:luplows/steward#<commit> steward coordinator start`). The
  crew says beforehand whether the coordinator's other activated projects stay active while it
  runs. Follow the handoff until its pull request lands or stops: the coder's branch, the pull
  request it opens and the unit it links, its review and its landing, and, for an Issue, whether it
  closed: the runway closes it only in a project whose workflows pin a steward that does, v0.3.0
  on. Report each command and its result, and what `steward coordinator status` and
  `steward handoff show <id>` said along the way. Afterwards the crew says which steward the
  coordinator is started from again, after it is stopped the same way, waiting for `stopped`. Run
  it again after a fix to the coding side lands into the release branch.
- Give each capability one verdict: `accepted`, `accepted-with-followup` or `blocks-release`.
- **A blocker is fixed or deferred.** A fix lands on `main` first, as any `fix` story, written with
  the crew as `planning-session.md` says, and then comes to the release branch as a pull request
  that cherry-picks its changes outside `stories/`. Its body links the same unit as the fix's pull
  request, which steward reads from `main` whatever the base, as it does the checklist (ST-45). A
  capability the crew defers leaves the release through a pull request into the release branch
  that reverts its changes outside `stories/`, with `Unit: none` and the pull requests it reverts
  named in its body, and stays on `main`. Nothing is tagged while a capability's verdict is
  `blocks-release`.
- **Something more wanted is a new story, not this release.** "This is broken, or does not match
  what we agreed" blocks; "I now want more" does not.

## The release notes

The release notes, `releases/vX.Y.Z.md`, reach the release branch in two pull requests, both with
`Unit: none`, opened as a draft. This is the procedure for every release after v0.1.0, which
was reviewed and tagged on 2026-11-05 under the earlier one, with its version and notes in a single
last pull request.

1. **The first pull request into a new release branch**, on a branch `release-start/vX.Y.Z`,
   once the protection read-back in "The batch and its branch" is right. It is reviewed and landed
   through the gate once it is finished, and holds:
   - `package.json`'s and `package-lock.json`'s `version` set to the version the crew fixed,
     `X.Y.Z`. `main`'s stays `0.0.0`: `main` is never released directly.
   - `releases/vX.Y.Z.md`, holding the known version; the batch (the commit it starts after and
     the commit the branch was cut at, or, for a patch release, the tag it was cut from); and the
     candidate capabilities. Every entry not yet known is the literal `Pending release review`:
     each capability's verdict, every deferral, **For projects** (below) and any other entry the
     final notes need.
   - No runtime code. The walkthrough then starts, at this pull request's commit.

   The notes make no claim that a pending capability was accepted, and the version and these notes
   are not evidence that the acceptance is complete.
2. **The last pull request into the release branch**, on a branch `release-notes/vX.Y.Z`, changes
   only `releases/vX.Y.Z.md`. It replaces every `Pending release review` with the actual entry,
   or an explicit "None" where there is nothing to record, so that the file holds:
   - each capability, its verdict, the pull requests that built it, and any follow-up stories;
   - every cherry-picked fix;
   - every deferred capability, with the pull requests that built it: those deferred from this
     release, and, for a patch release, those its tag's notes list;
   - **For projects**: every change a project must act on when it moves to this tag, such as a
     settings key added, changed or removed, a change to the example checklist, a change to the
     workflow files `init` writes, or a command added, changed or removed. Write "None" when there
     is none.

   It makes no change to the version or to runtime code. Mark it ready only when the crew accepts
   the whole batch. It is reviewed and landed through the gate, last of the pull requests into
   the release branch.

The version is not revised during stabilization. A proposal to change it is exceptional: stop, and
leave it to a separate decision of the crew. Neither re-cutting the branch nor renegotiating the
version is part of this procedure.

## The tag

1. **Tag the release branch's last commit**, once the notes have landed and only on the crew's
   word: an annotated tag, `git tag -a vX.Y.Z <commit> -m "steward vX.Y.Z"`, where `<commit>` is
   `origin/release/vX.Y.Z` once fetched, then `git push origin vX.Y.Z`. Check it with
   `git ls-remote --tags origin`, and report its commit to the crew.
2. **Never move, delete or push again a tag that has been pushed**, so that a tag names one
   version for good (`agent-workflow-design.md`, Part 3, "Decided so far", "The release review
   cuts each release on a release branch, and a tag is never moved"). A release found wrong after
   its tag is fixed by a patch release, as "The batch and its branch" says, or, when it is no
   longer the newest, by the next release.
3. **Keep the tagged release branch.** It is the release's record, and the next batch is measured
   from where it was cut. Never delete it.
