/**
 * The coordinator's fix of a handoff's pull request (ST-111, ST-114): when a review `block`s the pull
 * request a handoff produced, or its checks fail, a coder fixes that pull request's branch, a bounded
 * number of times, so that the findings are acted on without the crew restarting the work, and work
 * that keeps failing stops and comes back to the crew. The design is
 * `docs/agent-workflow-design.md`, "Approved coding handoffs and sequential execution".
 * `handoff-coding.mjs` codes a handoff to its first pull request; this module changes that pull
 * request afterwards. `coordinator.mjs` runs `codeNextFix` before `codeNextHandoff` in the
 * coordinator's one coding turn, so a fix is admitted ahead of a pending handoff, and one coding
 * session runs at a time.
 *
 * `selectFix` decides which pull requests are fixed. One is only when all of these hold: it is the
 * pull request of a `completed` handoff of an activated project (the handoff's `completion`) and
 * its head is the handoff's branch; it is open and not a draft; it does not carry `review-blocked`;
 * there is an honoured verdict at its current head, and either the latest is a `block`, or a check
 * that `landWhen` names, in the settings on the project's `main`, has failed there and none that it
 * names is still running (`handoff-checks.mjs` says which checks have failed); the count is below
 * `ROUND_BOUND`; and no fix is recorded for that head. One fix answers both a `block` and the
 * checks that have failed at the same head.
 *
 * The count is of what has happened since `review-blocked` was last removed: the honoured blocks, as
 * the gate counts them (`countBlockingVerdicts` and `latestRemoval` of
 * `scripts/land/apply-review-blocked.mjs`), and the fixes recorded for the pull request that no
 * `block` caused (`cause: 'checks'`). When it has reached the bound, and nothing else stops the fix
 * of a head that needs one, `selectFix` adds `review-blocked`, so that removing it is the one way to
 * start the count again, whichever kind reached it. That is its one write. It also lists the pull
 * requests at the bound, for `status`.
 *
 * The admission is the handoff's own record. In one locked write, before any side effect, the
 * handoff gains a fix in `fixes`, `{ id, pr, headSha, round, cause, at }`, `cause` being `review`,
 * `checks` or `both`, and that entry gains `{ outcome, endedAt, newHeadSha, reason }` when
 * the run ends: `pushed`, `no-change` (the coder committed nothing), `stopped` (anything else, with
 * the reason, among them the branch having moved on `origin` since the selection) or, written by
 * `interruptFixes` for the next `start`, `interrupted`. A head with any recorded fix is not fixed
 * again, whatever its outcome. The usage limits are checked before the entry is written
 * (`pickFixChoice`), as part of the admission: a fix over its limit, or whose usage cannot be read,
 * is not admitted, writes nothing and resolves `retry-later`, so a later turn admits it. Once the
 * entry is written, every refusal is recorded as `stopped`.
 *
 * `executeFix` works in a fresh worktree of the owned checkout at the head selected, on the pull
 * request's existing branch, with the handoff coder on the handoff's approved snapshot and a retry
 * section (`retrySection`): the round (the count, and for a fix of checks alone one more, as that fix
 * is itself counted), the rounds remaining after it (`ROUND_BOUND` less one less the count, so the
 * last fix is told none remain), the branch, and the findings: the `block`'s, when there is one, and
 * then each failed check, a GitHub Actions job's with the end of its log. It pushes what the coder
 * committed to that branch with `pushBranch`, a fast-forward of that head and never forced, and
 * replaces the pull request's body with one `buildHandoffBody` makes from the fix's `## PR body`, so
 * the `Unit:` line, closing reference and provenance are steward's. It does not change the title, the
 * draft state or the labels.
 *
 * `codeNextFix` resolves `{ status, handoffId?, repo?, pr?, branch?, reason?, ... }`, `status` being
 *
 *   none           no pull request is to be fixed now; nothing was written. `problem` says why a pull
 *                  request could not be considered, or the selection failed
 *   not-admitted   a candidate was selected, but the records had changed by the admission
 *   admission-closed  `admit` refused the turn
 *   blocked        a fix is recorded with no ending and nothing in this process is running it, or an
 *                  admission or ending could not be written. No coding is admitted until a restart
 *   retry-later    the usage limits refused the fix before it was admitted; nothing was written
 *   fix-pushed, fix-no-change, fix-stopped   how the run ended, as the record has it
 *
 * The threat model is one member of the crew, one coordinator and one coding turn at a time on one
 * machine, as `handoff-coding.mjs` says.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir as osHomedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { REVIEW_BLOCKED_LABEL, ROUND_BOUND, countBlockingVerdicts, latestRemoval } from '../land/apply-review-blocked.mjs'
import { coderModelToken } from './choices.mjs'
import { coderEnv } from './coder-env.mjs'
import {
  REMOTE, commitSessionWork, commitMessageOf, git, gitOrNull, pickCoderChoice, pushBranch, readGitIdentity, remoteTip,
  sessionSummary, startCoderSession, titleOf,
} from './coder.mjs'
import { readCodexUsage, spawnCodexCoder } from './codex.mjs'
import { withoutCredentials } from './coordinator-scheduler.mjs'
import {
  addReviewBlocked, createContext, getPullRequestState, listPullRequestComments, listReviewBlockedRemovals, replacePullRequestBody,
} from './github.mjs'
import { cleanUpKeeping } from './handoff-coder.mjs'
import { composeCheckFindings, createChecksContext, readFailedChecks } from './handoff-checks.mjs'
import { buildHandoffBody } from './handoff-publish.mjs'
import { causeOf, describeSource, handoffsPath, keptWhere, readHandoffs, updateHandoffs } from './handoff.mjs'
import { installDependencies } from './install.mjs'
import { ownedCheckoutPath, projectsPath, readProjectsSync, updateOwnedCheckout } from './project.mjs'
import { readSettings } from './settings.mjs'
import { findingsOf, verdictAtHead } from './story.mjs'
import { coderChoice, readUserConfig } from './user-config.mjs'
import { readUsage } from './usage.mjs'

const ENGINE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const HANDOFF_PROMPT = path.join(ENGINE_ROOT, '.claude', 'prompts', 'coder-handoff.md')

const text = (value) => (typeof value === 'string' && value !== '' ? value : null)
const unfinished = (h) => (h.fixes ?? []).filter((f) => f.outcome === undefined)

/**
 * What selection asks of GitHub, over `makeContext`, with its one write, `addReviewBlocked`, and over
 * `makeChecksContext` for a head's checks; tests pass their own as `github`. `checksAt` reads the
 * project's `landWhen` as landing does, from the owned checkout brought to `main`, once for each
 * project in a selection.
 */
export function githubReader({ homedir, createContext: makeContext = createContext, createChecksContext: makeChecksContext = createChecksContext, updateCheckout = updateOwnedCheckout }) {
  const once = (read) => {
    const held = new Map()
    return (repo) => {
      if (!held.has(repo)) held.set(repo, read(repo))
      return held.get(repo)
    }
  }
  const of = once((repo) => makeContext({ repo }))
  const checksOf = once((repo) => makeChecksContext({ repo }))
  const landWhenOf = once(async (repo) => {
    const owned = ownedCheckoutPath(homedir, repo)
    try {
      await updateCheckout(owned)
      return (await readSettings(owned)).landWhen
    } catch (error) {
      throw new Error(`the checks to consider could not be read from the settings on main: ${error.message}`)
    }
  })
  return {
    pull: (repo, number) => getPullRequestState(of(repo), number),
    comments: (repo, number) => listPullRequestComments(of(repo), number),
    removals: (repo, number) => listReviewBlockedRemovals(of(repo), number),
    checksAt: async (repo, headSha) => readFailedChecks(checksOf(repo), headSha, await landWhenOf(repo)),
    checkFindings: (repo, failed) => composeCheckFindings(checksOf(repo), failed),
    addReviewBlocked: (repo, number) => addReviewBlocked(of(repo), number),
  }
}

/**
 * Which pull requests of the completed handoffs under `homedir` are to be fixed, per the module's
 * header. Resolves `{ candidates, atBound, problems }`: `candidates`, the pull requests to fix, the
 * one whose verdict is oldest first, each `{ handoff, pr, branch, headSha, round, roundsRemaining,
 * cause, findings, verdictAt }`; `atBound`, `[{ repo, handoffId, number, headSha, reason }]` for each
 * open pull request that carries `review-blocked`, or needs a fix and whose count is at
 * `ROUND_BOUND`, which is fixed no more, `reason` saying so when the label could not be added; and
 * `problems`, `[{ repo, handoffId, number, reason }]` for each pull request that could not be read.
 * Rejects when the records or the projects cannot be read.
 */
export async function selectFix({ homedir = osHomedir(), createContext: makeContext = createContext, github = githubReader({ homedir, createContext: makeContext }) } = {}) {
  const { handoffs } = readHandoffs(handoffsPath(homedir))
  const activated = readProjectsSync(projectsPath(homedir)).map((p) => p.repo)
  const candidates = []
  const atBound = []
  const problems = []
  for (const h of handoffs) {
    if (h.status !== 'completed' || h.completion === undefined || !activated.includes(h.repo)) continue
    const { pr, branch } = h.completion
    try {
      const pull = await github.pull(h.repo, pr.number)
      if (pull.state !== 'open' || pull.draft || pull.headRef !== branch) continue
      const at = { repo: h.repo, handoffId: h.id, number: pr.number, headSha: pull.headSha }
      if (pull.labels.includes(REVIEW_BLOCKED_LABEL)) {
        atBound.push({ ...at, reason: `it carries ${REVIEW_BLOCKED_LABEL}; removing it lets the count start again` })
        continue
      }
      const [comments, removals] = [await github.comments(h.repo, pr.number), await github.removals(h.repo, pr.number)]
      const verdict = verdictAtHead(comments, pull.headSha)
      if (verdict === undefined) continue
      const isBlock = verdict.marker.verdict === 'block'
      const { failed, running } = await github.checksAt(h.repo, pull.headSha)
      if (!isBlock && (failed.length === 0 || running)) continue
      const since = latestRemoval(removals)
      const fixes = (h.fixes ?? []).filter((f) => f.pr.number === pr.number)
      const isFixed = fixes.some((f) => f.headSha === pull.headSha)
      const blocks = countBlockingVerdicts(comments, since)
      const checksFixes = fixes.filter((f) => causeOf(f) === 'checks' && (since === null || Date.parse(f.at) > since)).length
      const count = blocks + checksFixes
      if (count >= ROUND_BOUND) {
        const counted = `${blocks} blocking verdicts${checksFixes === 0 ? '' : ` and ${checksFixes} fixes of failed checks alone`} have been recorded since ${REVIEW_BLOCKED_LABEL} was last removed, the bound of ${ROUND_BOUND}`
        const entry = {
          ...at,
          reason: isFixed && blocks < ROUND_BOUND
            ? `${counted}, and this head has had its fix; a new head that needs one gets ${REVIEW_BLOCKED_LABEL} instead, and only removing that starts the count again`
            : `${counted}; only removing ${REVIEW_BLOCKED_LABEL} starts the count again, and a new head does not`,
        }
        atBound.push(entry)
        if (!isFixed) {
          // It was read, so a label that cannot be added is said here and is no `problems` entry.
          try {
            await github.addReviewBlocked(h.repo, pr.number)
          } catch (error) {
            entry.reason += `; ${REVIEW_BLOCKED_LABEL} could not be added, and a later scan tries again: ${withoutCredentials(error.message)}`
          }
        }
        continue
      }
      if (isFixed) continue
      const cause = !isBlock ? 'checks' : failed.length > 0 ? 'both' : 'review'
      const findings = [...(isBlock ? [findingsOf(verdict)] : []), ...(failed.length > 0 ? [await github.checkFindings(h.repo, failed)] : [])].join('\n\n')
      candidates.push({
        handoff: h, pr, branch, headSha: pull.headSha, round: cause === 'checks' ? count + 1 : count, roundsRemaining: ROUND_BOUND - 1 - count,
        cause, findings, verdictAt: verdict.createdAt,
      })
    } catch (error) {
      problems.push({ repo: h.repo, handoffId: h.id, number: pr.number, reason: withoutCredentials(error.message) })
    }
  }
  candidates.sort((a, b) => Date.parse(a.verdictAt) - Date.parse(b.verdictAt))
  return { candidates, atBound, problems }
}

/**
 * For `start`, once it has found no coordinator running: marks every fix with no ending
 * `interrupted`, in one write, and returns them, `[{ handoff, fix }]`, as they were. With none,
 * writes nothing. It runs nothing, and the head is not fixed again, as it has a recorded fix. Throws
 * when the records cannot be read or written.
 */
export function interruptFixes({ homedir, now = () => new Date() }) {
  const at = now().toISOString()
  const done = updateHandoffs(handoffsPath(homedir), (handoffs) => {
    const found = handoffs.flatMap((h) => unfinished(h).map((fix) => ({ handoff: h, fix })))
    if (found.length === 0) return { result: [] }
    const reason = 'the coordinator that was fixing this pull request ended before it recorded how the fix ended, so whether a commit was pushed or the body replaced is not known'
    const end = (f) => (f.outcome === undefined ? { ...f, outcome: 'interrupted', endedAt: at, newHeadSha: null, reason } : f)
    return { handoffs: handoffs.map((h) => (unfinished(h).length === 0 ? h : { ...h, fixes: h.fixes.map(end) })), result: found }
  })
  return done.result
}

/** Whether the fix `fixId` of `handoffId` is, in the records, a fix with no ending. Throws when they cannot be read. */
const fixIsActive = (homedir, handoffId, fixId) => readHandoffs(handoffsPath(homedir)).handoffs
  .some((h) => h.id === handoffId && unfinished(h).some((f) => f.id === fixId))

/**
 * The coder choice a fix of `handoff` runs with, under the usage limits, as a handoff's coder's is
 * picked (`pickCoderChoice`). It is read before the fix is admitted (AC-2: the admission is under
 * those limits). Resolves `{ ok: true, machine, choice, ran }`, or `{ ok: false, retryable, status,
 * reason }`: `retryable` for `over-usage` and `usage-unknown`, which may pass.
 */
export async function pickFixChoice({
  homedir = osHomedir(), handoff, choice: named, usage = readUsage, codexUsage = readCodexUsage,
  userConfig = () => readUserConfig({ env: process.env, homedir }),
}) {
  let machine
  try {
    machine = await userConfig()
  } catch (error) {
    return { ok: false, retryable: false, status: 'choice-unavailable', reason: `the user config cannot be read: ${error.message}` }
  }
  const first = named !== undefined
    ? { choice: typeof named === 'string' ? coderChoice(machine, named) : null, why: 'crew' }
    : { choice: coderChoice(machine, null), why: 'default' }
  if (first.choice === null) return { ok: false, retryable: false, status: 'choice-unavailable', reason: 'the user config names no such coder choice' }
  let picked
  try {
    picked = await pickCoderChoice({ machine, first, named, usage, codexUsage, cwd: ownedCheckoutPath(homedir, handoff.repo), extra: { handoffId: handoff.id } })
  } catch (error) {
    return { ok: false, retryable: true, status: 'usage-unknown', reason: `the usage cannot be read: ${error.message}` }
  }
  if (picked.refusal) {
    const { status, reason } = picked.refusal
    const why = text(reason) ?? `${status}: the ${picked.refusal.window ?? 'usage'} window is at ${picked.refusal.percent ?? 'an unknown'}%, over the limit of ${picked.refusal.limit ?? 'its'}%`
    return { ok: false, retryable: ['over-usage', 'usage-unknown'].includes(status), status, reason: why }
  }
  return { ok: true, machine, choice: picked.choice, ran: picked.ran }
}

/**
 * Runs one fix, per the module's header, and resolves `{ status, ... }`: `pushed` (with `headSha`,
 * the new head, `bodyReplaced`, and `reason` when the body was not), `no-change`, or `stopped` (with
 * `outcome`, a short name, and `reason`). Given `picked`, `pickFixChoice`'s choice, it runs with that;
 * without it, it picks one itself, and resolves `retry-later` (with `reason`) when the usage refuses,
 * having started nothing. A result after the session started may carry `retained`, the work kept. Throws
 * only what the clean-up of the worktree throws, with `retained` on it.
 *
 *   handoff, fix   the handoff as the records hold it, and `{ id, pr, branch, headSha, round,
 *                  roundsRemaining, cause, findings }`, `id` being the fix's entry
 *   others         as for `executeHandoff` (`handoff-coder.mjs`); `readPull` reads the pull request,
 *                  `replaceBody` replaces its body, `updateCheckout` brings the owned checkout to
 *                  `main`
 *
 * A local branch of the pull request's name, which an earlier fix left with work it could not push,
 * is renamed `steward-kept/<branch>/<fix id>` first, keeping that work and any worktree on it, so
 * that the crew's new head can be fixed (AC-6); the result says where (`setAside`).
 */
export async function executeFix({
  homedir = osHomedir(), createContext: makeContext = createContext, handoff, fix,
  promptTemplate, baseEnv = process.env, sessionOptions = {}, install = installDependencies, usage = readUsage,
  remoteTip: readRemoteTip = remoteTip, removeScratch = (dir) => rm(dir, { recursive: true, force: true }),
  choice: named, codexUsage = readCodexUsage, codexSession = spawnCodexCoder,
  userConfig = () => readUserConfig({ env: process.env, homedir }), updateCheckout = updateOwnedCheckout,
  readPull = (repo, number) => getPullRequestState(makeContext({ repo }), number),
  replaceBody = (repo, number, body) => replacePullRequestBody(makeContext({ repo }), number, body),
  picked: given,
}) {
  const stopped = (outcome, reason, extra = {}) => ({ status: 'stopped', outcome, reason, ...extra })
  const later = (reason) => ({ status: 'retry-later', reason })
  const { branch, headSha: blocked } = fix
  const repoDir = ownedCheckoutPath(homedir, handoff.repo)

  try {
    if (!readProjectsSync(projectsPath(homedir)).some((p) => p.repo === handoff.repo)) return stopped('project-inactive', `${handoff.repo} is not activated`)
    if (!fixIsActive(homedir, handoff.id, fix.id)) return stopped('admission-inactive', `the records do not show fix ${fix.id} of ${handoff.id} as admitted`)
  } catch (error) {
    return stopped('records-unreadable', `the records cannot be read: ${error.message}`)
  }

  let pull
  try {
    pull = await readPull(handoff.repo, fix.pr.number)
  } catch (error) {
    return stopped('pull-request-unreadable', `pull request #${fix.pr.number} cannot be read: ${error.message}`)
  }
  if (pull.state !== 'open' || pull.draft || pull.headSha !== blocked || pull.labels.includes(REVIEW_BLOCKED_LABEL)) {
    return stopped('pull-request-changed', `pull request #${fix.pr.number} is no longer open, ready, without ${REVIEW_BLOCKED_LABEL} and at the head ${blocked} to be fixed: it is ${pull.state}${pull.draft ? ', a draft' : ''}, at ${pull.headSha}`)
  }

  const who = await readGitIdentity(repoDir)
  if (who.refusal) return stopped(who.refusal.status, who.refusal.reason)
  const { identity } = who
  const picked = given ?? await pickFixChoice({ homedir, handoff, choice: named, usage, codexUsage, userConfig })
  if (!picked.ok) return picked.retryable ? later(picked.reason) : stopped(picked.status, picked.reason)
  const { machine, choice, ran } = picked

  try {
    await updateCheckout(repoDir)
  } catch (error) {
    return stopped('checkout-failed', `the owned checkout of ${handoff.repo} could not be brought to origin's main: ${error.message}`)
  }
  let settings
  try {
    settings = await readSettings(repoDir)
  } catch (error) {
    return stopped('settings-unreadable', `steward.config.json on ${handoff.repo}'s main cannot be read: ${error.message}`)
  }
  if (!settings.unitLinks.includes(handoff.source.kind)) {
    return stopped('unit-link-refused', `${handoff.repo}'s unitLinks, ${JSON.stringify(settings.unitLinks)}, no longer include "${handoff.source.kind}"`)
  }
  const template = promptTemplate ?? readFileSync(HANDOFF_PROMPT, 'utf8')

  // The branch is still that head on origin, or nothing is made or pushed.
  let remote
  try {
    remote = await readRemoteTip(repoDir, branch)
  } catch (error) {
    return stopped('branch-unreadable', `${REMOTE}'s branches cannot be listed: ${String(error.stderr ?? '').trim() || error.message}`)
  }
  if (remote !== blocked) {
    return stopped('branch-moved', `${branch} on ${REMOTE} is ${remote ?? 'gone'}, not the head ${blocked} to be fixed, so nothing was fixed or pushed`)
  }
  // An earlier fix's unpushed work on a local branch of this name is kept, under another name.
  let setAside = null
  if (await gitOrNull(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    const kept = `steward-kept/${branch}/${fix.id}`
    try {
      await git(repoDir, ['branch', '-m', branch, kept])
    } catch (error) {
      return stopped('branch-exists', `${branch} already exists in ${repoDir} and could not be renamed ${kept}: ${String(error.stderr ?? '').trim() || error.message}`)
    }
    setAside = kept
  }
  const aside = (result) => (setAside === null ? result : { ...result, setAside })
  try {
    await git(repoDir, ['fetch', REMOTE, `+refs/heads/${branch}:refs/remotes/${REMOTE}/${branch}`])
    const fetched = (await git(repoDir, ['rev-parse', `${REMOTE}/${branch}`])).trim()
    if (fetched !== blocked) return aside(stopped('branch-moved', `${branch} on ${REMOTE} is ${fetched}, not the head ${blocked} to be fixed, so nothing was fixed or pushed`))
  } catch (error) {
    return aside(stopped('fetch-failed', `${branch} cannot be fetched: ${String(error.stderr ?? '').trim() || error.message}`))
  }

  let scratch
  try {
    scratch = await mkdtemp(path.join(tmpdir(), 'steward-fix-'))
  } catch (error) {
    return aside(stopped('claim-failed', `a scratch folder cannot be made: ${error.message}`))
  }
  const tree = path.join(scratch, 'tree')
  const state = { worktreeAdded: false, baseSha: blocked, sessionStarted: false }
  let outcome
  let failure = null
  try {
    outcome = await attempt()
  } catch (error) {
    failure = error
  }
  let retained = null
  let cleanupFailure = null
  try {
    retained = await cleanUpKeeping({ repoDir, tree, branch, state, succeeded: outcome?.status === 'pushed' })
  } catch (error) {
    cleanupFailure = error
    retained = state.worktreeAdded ? { repoDir, worktree: tree, branch } : null
  }
  if (retained === null || retained.worktree === undefined) await removeScratch(scratch).catch(() => {})
  const thrown = failure ?? cleanupFailure
  if (thrown !== null) {
    if (retained !== null) thrown.retained = retained
    throw thrown
  }
  return aside({ ...outcome, ...(retained !== null && { retained }) })

  async function attempt() {
    let step = 'worktree'
    try {
      // The worktree is the pull request's own branch at that head: no claim commit, no new branch name.
      await git(repoDir, ['worktree', 'add', '--no-track', '-b', branch, tree, blocked])
      state.worktreeAdded = true
      step = 'setup'
      const { setup, rulesFile } = await readSettings(tree)
      const ghConfigDir = path.join(scratch, 'gh-config')
      await mkdir(ghConfigDir)
      await install({ cwd: tree, env: coderEnv(baseEnv, ghConfigDir), setup })

      step = 'session'
      state.sessionStarted = true
      const { classification, output } = await startCoderSession({
        choice, machine, sessionOptions, codexSession, scratch,
        promptTemplate: template,
        repo: handoff.repo,
        handoff: { id: handoff.id, version: handoff.version, source: describeSource(handoff.source), text: handoff.text, rulesFile },
        handoffRetry: { round: fix.round, roundsRemaining: fix.roundsRemaining, findings: fix.findings, source: fix.cause === 'checks' ? 'ci' : 'review' },
        branch,
        baseEnv,
        emptyGhConfigDir: ghConfigDir,
        cwd: tree,
      })
      const session = sessionSummary(classification, output)
      if (classification.outcome !== 'completed') {
        return stopped('session-failed', `the session ${classification.outcome}: ${classification.reason}`, { session, ...ran })
      }
      const block = classification.prText
      const viaCodex = choice.tool === 'codex'
      if (viaCodex) {
        step = 'commit'
        await commitSessionWork({ cwd: tree, storyId: handoff.id, title: titleOf(block), message: commitMessageOf(block), identity })
      }
      // AC-4: the branch is read on origin again just before the push, so that a branch moved or
      // deleted during the session is neither overwritten nor made again: nothing is pushed. A
      // change between this read and the push is not caught (the story's Out of scope, after
      // review): a deleted branch is made again, and a move the push extends is pushed onto.
      step = 'push'
      const tipNow = await readRemoteTip(repoDir, branch)
      if (tipNow !== blocked) {
        return stopped('branch-moved', `${branch} on ${REMOTE} is ${tipNow ?? 'gone'} since the session started, not the head ${blocked} to be fixed, so nothing was pushed`, { session, ...ran })
      }
      const push = await pushBranch({ cwd: tree, branch, baseSha: blocked, hooksOff: viaCodex })
      if (push.status === 'nothing-committed' && push.paths.length === 0) {
        return { status: 'no-change', reason: 'the coder committed nothing, so nothing was pushed', session, ...ran }
      }
      if (push.status !== 'pushed') return stopped(push.status, push.reason, { session, ...ran })

      // The branch is pushed: the body is replaced, and a body that cannot be is said, not hidden.
      step = 'body'
      const pushed = { status: 'pushed', headSha: push.headSha, session, ...ran }
      const token = coderModelToken(choice.model)
      if (block.status !== 'parsed') return { ...pushed, bodyReplaced: false, reason: `the body was not replaced: the report has no valid pull request block (${block.reason})` }
      if (token === null || block.body.trim() === '') return { ...pushed, bodyReplaced: false, reason: 'the body was not replaced: the model cannot be written as a `Coder:` token, or the proposed body is empty' }
      const built = buildHandoffBody({
        handoff, proposedPr: { title: block.title, body: block.body, draft: block.draft }, choice: ran.choice, token, unitLinks: settings.unitLinks, discrepancy: null,
      })
      if (!built.ok) return { ...pushed, bodyReplaced: false, reason: `the body was not replaced: ${built.reason}` }
      try {
        await replaceBody(handoff.repo, fix.pr.number, built.body)
      } catch (error) {
        return { ...pushed, bodyReplaced: false, reason: `the body was not replaced: ${error.message}` }
      }
      return { ...pushed, bodyReplaced: true }
    } catch (error) {
      return stopped(`${step}-failed`, `${step} failed: ${String(error.stderr ?? '').trim() || error.message}`, step === 'session' ? { session: null } : {})
    }
  }
}

/**
 * Runs one fix turn for `homedir`, as the module's header says: the first pull request that
 * `selectFix` chooses, admitted, fixed and recorded.
 *
 *   admit    `coordinator.admit`: the turn's work runs as admitted work, so a stop waits for it
 *   report   `coordinator.report`; given `fixActive`, `{ repo, handoffId, pr, round, roundsRemaining,
 *            cause, headSha, admissionId, admittedAt }` once admitted and `null` when the turn has ended;
 *            and, from each selection, `fixesAtBound`, the pull requests that are fixed no more, and
 *            `fixProblems`, `[{ repo, handoffId, number, reason }]`, those that could not be read
 *   select, pick, execute   `selectFix`, `pickFixChoice` and `executeFix`, for tests
 *   now, newId   the clock, and the source of fix IDs, for tests
 *   createContext   the GitHub context, for tests; given to both
 *   selectOptions, executeOptions   more options for them
 */
export async function codeNextFix({
  homedir, admit, report = () => {}, select = selectFix, pick = pickFixChoice, execute = executeFix, now = () => new Date(),
  newId = () => `fix-${randomUUID()}`, createContext: makeContext, selectOptions = {}, executeOptions = {},
}) {
  const file = handoffsPath(homedir)
  const gh = makeContext === undefined ? {} : { createContext: makeContext }

  let selection
  try {
    const { handoffs } = readHandoffs(file)
    // An admitted handoff is `codeNextHandoff`'s to report; nothing is fixed beside it.
    if (handoffs.some((h) => h.status === 'admitted')) return { status: 'none' }
    const stale = handoffs.find((h) => unfinished(h).length > 0)
    if (stale !== undefined) {
      return {
        status: 'blocked', handoffId: stale.id, repo: stale.repo,
        reason: `a fix of pull request #${unfinished(stale)[0].pr.number} of ${stale.id} is recorded with no ending, and nothing in this coordinator is running it. Nothing is coded until the coordinator is restarted, which marks it interrupted; inspect ${stale.completion?.branch ?? 'its branch'} on ${stale.repo} first`,
      }
    }
    selection = await select({ homedir, ...gh, ...selectOptions })
  } catch (error) {
    return { status: 'none', problem: withoutCredentials(error.message) }
  }
  report({ fixesAtBound: selection.atBound, fixProblems: selection.problems })
  const [candidate] = selection.candidates
  if (candidate === undefined) {
    if (selection.problems.length === 0) return { status: 'none' }
    return { status: 'none', problem: selection.problems.map((p) => `${p.repo} pull request #${p.number} could not be read: ${p.reason}`).join('; ') }
  }

  return new Promise((resolve) => {
    const job = async () => {
      try {
        resolve(await admitAndFix(candidate))
      } catch (error) {
        resolve({ status: 'blocked', handoffId: candidate.handoff.id, repo: candidate.handoff.repo, reason: `an unexpected failure ended the fix turn: ${withoutCredentials(error.message)}. Nothing is coded until the coordinator is restarted; check ${file}` })
      } finally {
        report({ fixActive: null })
      }
    }
    if (!admit(job)) resolve({ status: 'admission-closed' })
  })

  async function admitAndFix(candidate) {
    const { pr, headSha, round, roundsRemaining, branch, cause } = candidate
    const named = { handoffId: candidate.handoff.id, repo: candidate.handoff.repo, pr, branch }
    // AC-2: the admission is under the usage limits, so they are read before it is written. A fix
    // they refuse is not admitted, and nothing is recorded for its head.
    let picked
    try {
      picked = await pick({ ...executeOptions, homedir, handoff: candidate.handoff })
    } catch (error) {
      picked = { ok: false, retryable: true, reason: `the usage cannot be read: ${error.message}` }
    }
    if (!picked.ok) {
      const reason = withoutCredentials(picked.reason ?? 'the coder choice could not be picked')
      return picked.retryable ? { status: 'retry-later', ...named, reason } : { status: 'not-admitted', ...named, reason }
    }
    // AC-4: the fix is recorded before any side effect, in one locked write that finds the records as
    // they are now: the handoff still completed, the head not yet fixed, nothing else under way.
    let entry
    let h
    try {
      const admitted = updateHandoffs(file, (handoffs) => {
        const current = handoffs.find((x) => x.id === candidate.handoff.id)
        if (current === undefined || current.status !== 'completed' || (current.fixes ?? []).some((f) => f.pr.number === pr.number && f.headSha === headSha)) {
          return { status: 'not-admitted', refuse: `${candidate.handoff.id} is no longer a completed handoff whose pull request #${pr.number} is unfixed at ${headSha}, so nothing was admitted` }
        }
        if (handoffs.some((x) => x.status === 'admitted' || unfinished(x).length > 0)) {
          return { status: 'blocked', refuse: `other coding is admitted, so the fix of pull request #${pr.number} was not admitted. Nothing is coded until the coordinator is restarted` }
        }
        h = current
        entry = { id: newId(), pr, headSha, round, cause, at: now().toISOString() }
        return { handoffs: handoffs.map((x) => (x === current ? { ...current, fixes: [...(current.fixes ?? []), entry] } : x)) }
      })
      if (!admitted.ok) return { status: admitted.status, ...named, reason: admitted.reason }
    } catch (error) {
      if (error.phase === 'read') return { status: 'not-admitted', ...named, reason: `the records cannot be read, so nothing was admitted: ${withoutCredentials(error.message)}` }
      return { status: 'blocked', ...named, reason: `the fix of pull request #${pr.number} could not be recorded in ${file}, so nothing was started: ${withoutCredentials(error.message)}. Nothing is coded until the cause is fixed and the coordinator is restarted` }
    }
    report({ fixActive: { repo: h.repo, handoffId: h.id, pr, round, roundsRemaining, cause, headSha, admissionId: entry.id, admittedAt: entry.at } })

    let result
    let thrown = null
    try {
      result = await execute({
        ...executeOptions, ...gh, homedir, now, handoff: h, picked,
        fix: { id: entry.id, pr, branch, headSha, round, roundsRemaining, cause, findings: candidate.findings },
      })
    } catch (error) {
      thrown = error
    }
    const doneAt = now().toISOString()
    const kept = thrown?.retained ?? result?.retained
    const setAside = result?.setAside === undefined ? '' : `; earlier unpushed work on ${branch} was kept as ${result.setAside}`
    const keptText = `${kept === undefined || kept === null ? '' : `; work kept at ${keptWhere(kept)}`}${setAside}`
    let ending
    if (thrown !== null) {
      ending = { outcome: 'stopped', newHeadSha: null, reason: withoutCredentials(`the fix ended with an error: ${thrown.message}${keptText}`) }
    } else if (result.status === 'pushed') {
      const said = `${result.reason ?? ''}${setAside}`.replace(/^; /, '')
      ending = { outcome: 'pushed', newHeadSha: result.headSha, reason: said === '' ? null : withoutCredentials(said) }
    } else if (result.status === 'no-change') {
      ending = { outcome: 'no-change', newHeadSha: null, reason: withoutCredentials(`${result.reason ?? 'the coder committed nothing'}${setAside}`) }
    } else {
      ending = { outcome: 'stopped', newHeadSha: null, reason: withoutCredentials(`${result.outcome ?? 'stopped'}: ${result.reason ?? 'no reason was given'}${keptText}`) }
    }
    return finish(entry, { ...ending, endedAt: doneAt }, {
      status: { pushed: 'fix-pushed', 'no-change': 'fix-no-change', stopped: 'fix-stopped' }[ending.outcome],
      ...named, ...(ending.newHeadSha !== null && { headSha: ending.newHeadSha }), ...(ending.reason !== null && { reason: ending.reason }),
    })
  }

  /** Adds `change` to the entry `fix`, which is still without an ending. */
  function rewrite(fix, change) {
    const done = updateHandoffs(file, (handoffs) => {
      const h = handoffs.find((x) => unfinished(x).some((f) => f.id === fix.id))
      if (h === undefined) return { refuse: `${file} no longer shows fix ${fix.id} as under way` }
      return { handoffs: handoffs.map((x) => (x === h ? { ...h, fixes: h.fixes.map((f) => (f.id === fix.id ? { ...f, ...change } : f)) } : x)) }
    })
    if (!done.ok) throw new Error(done.reason)
  }

  /** Records how the admitted fix ended, or `blocked` when the write cannot be made. */
  function finish(fix, ending, outcome) {
    try {
      rewrite(fix, ending)
    } catch (error) {
      return {
        ...outcome, status: 'blocked',
        reason: `fix ${fix.id} of pull request #${fix.pr.number} ended as ${ending.outcome}${ending.newHeadSha ? ` at head ${ending.newHeadSha}` : ''}${ending.reason ? ` (${ending.reason})` : ''}, but the record of it could not be written to ${file}: ${withoutCredentials(error.message)}. It stays recorded with no ending, and is marked interrupted when the coordinator is restarted. Nothing is coded until then`,
      }
    }
    return outcome
  }
}
