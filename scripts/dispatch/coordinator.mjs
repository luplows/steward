#!/usr/bin/env node
/**
 * `steward coordinator` (ST-58): one local coordinator per OS user, which the invoking OS user
 * starts, inspects and gracefully stops. The design is `docs/agent-workflow-design.md`, Part 3,
 * "Decided so far", "Per-user coordinator foundations and manual independence".
 *
 *   steward coordinator start            start the coordinator in the background, detached
 *   steward coordinator status [--json]  whether it is running, stopping or stopped, and what it is
 *                                        doing
 *   steward coordinator stop             ask it to admit no more work, and to exit once idle
 *   steward coordinator dismiss <owner/name> <number> [<head>]
 *                                        leave that pull request's failed reviews, or the one of
 *                                        that head, out of `status`
 *
 * `dismiss` (ST-103) is the crew's note that it has dealt with a failed review its own way. It
 * records the dismissal in the crew's own file, `dismissed-reviews.json`, which the coordinator
 * never writes, and leaves `reviews.json` to the coordinator alone. It reads no GitHub. It only
 * hides: what is reviewed is unchanged. `status` also leaves out, with no dismissal, a failed head
 * of a pull request whose later head the coordinator has started reviewing since. `steward handoff
 * dismiss` hides a finished handoff.
 *
 * The coordinator is a detached process, `coordinator.mjs run <home> <minutes> [<landing-minutes>]`,
 * which `start` launches; `run` is not for people. Its record is
 * `~/.steward/state/coordinator.json`: its process id, its start time, its state, `running` or
 * `stopping`, and the fields `status` shows, which `coordinator-scheduler.mjs` names, and no
 * credentials. Writing the record is how it acknowledges that it is running: `start` reports
 * `started` only once the record names the process it launched.
 * `stop` reaches it through a stop request, the file `~/.steward/state/coordinator.stop`, which the
 * coordinator looks for every `pollMs`. On seeing it the coordinator admits no more work and
 * removes the request; with no admitted work running it removes its record and exits, and otherwise
 * it writes `stopping` into its record and exits once that work has finished. Either change is the
 * acknowledgment `stop` waits for. While it runs, the coordinator schedules automatic reviews of
 * the activated projects (`coordinator-scheduler.mjs`), discovers the pull requests that
 * unattended landing may consider (ST-83), and asks the pilot, `landPullRequest`, to land each one
 * in unattended `once` mode (ST-84), after rechecking it. The pilot and the runway decide; a stop
 * lets an attempt already admitted finish. After each pass of those it admits at most one approved
 * coding handoff (`steward handoff`, ST-93), the oldest eligible, and starts its coding and its
 * pull request (`handoff-coding.mjs`) beside the scans, review turns and landing attempts of every
 * later pass, never waiting for it there, so a long coding session delays none of them (ST-85); at
 * most one coding turn runs at a time, admitted only when none is already running. A stop admits no
 * new review or coding turn, and waits for a running one of each to finish, and leaves
 * the handoffs not yet admitted pending for the next start.
 *
 * `start` reads the scan interval, `coordinator.scanIntervalMinutes`, and the optional landing scan
 * interval, `coordinator.landingScanIntervalMinutes`, through `readUserConfig`, and refuses,
 * changing nothing, when that throws. It hands the intervals to the process it launches, so a
 * change takes effect at the next `start`. Without the landing interval, landing discovery shares
 * the review scan.
 *
 * A `start` that finds no coordinator running also moves each handoff the previous one had
 * `admitted` for coding to `interrupted` (`interruptAdmissions`, `handoff-coding.mjs`), with what
 * the coordinator kept for it in `coding-evidence.json`, and says so. That handoff is never coded
 * again automatically, and `start` neither resumes it, nor looks for or stops a surviving worker,
 * nor touches its branch or worktree. A `start` that cannot read or update `handoffs.json` refuses,
 * launching nothing. `status` lists every handoff that is queued, running, completed, stopped or
 * held, from `handoffs.json`, whether or not a coordinator is running, and changes nothing.
 *
 * A `start` that finds no coordinator running first moves each `running` entry in the record of its
 * reviews to `ended` with `interrupted` (`interruptRunning`, `review-admission.mjs`), and says so.
 * That head is not reviewed again automatically; a manual review, or a new head, is how it gets a
 * verdict. `start` looks for no surviving reviewer: one may still post a verdict, which the gate
 * binds to the head reviewed. A `start` that cannot read or update that record of reviews refuses,
 * launching nothing, naming the file and leaving the coordinator's own record and any stop request
 * as they were. `status` reads it to list the heads that are not reviewed again automatically, and
 * changes no entry; `stop` does not read it.
 *
 * Manual commands (`review`, `rotation`, `land` and the rest) never consult the coordinator.
 *
 * The threat model is one member of the crew running one `steward coordinator` command at a time,
 * as the invoking OS user. Whether a recorded process is running is an ordinary liveness check of
 * its process id.
 *
 * Exit code: 0 when the command did what it says, which for `status` is whenever it can read the
 * record; 1 for `already-running` and for anything that failed; 2 for a command line it does not
 * take.
 */
import { spawn } from 'node:child_process'
import { existsSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir as osHomedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scheduleReviews } from './coordinator-scheduler.mjs'
import { codeNextFix, interruptFixes } from './handoff-fix.mjs'
import { codeNextHandoff, interruptAdmissions } from './handoff-coding.mjs'
import { causeText, codingReport, codingState, describeSource, evidencePath, fixReports, handoffsPath, keptWhere, readEvidence, readHandoffs, reportLines } from './handoff.mjs'
import { classifyResult, interruptRunning, readReviews, reviewsPath } from './review-admission.mjs'
import { FULL_HEAD_SHA } from './review-eligibility.mjs'
import { REPO_RE } from './settings.mjs'
import { readStateFile, writeStateFile } from './state-file.mjs'
import { readUserConfig, stateDir } from './user-config.mjs'

const MODULE_PATH = fileURLToPath(import.meta.url)
const POLL_MS = 250
const WAIT_MS = 15_000

const USAGE = [
  'usage: steward coordinator start',
  '       steward coordinator status [--json]',
  '       steward coordinator stop',
  '       steward coordinator dismiss <owner/name> <number> [<head>]',
  '',
  'start   starts this OS user\'s coordinator in the background; it keeps running after this',
  '        terminal closes',
  'status  says whether it is running, stopping or stopped, and what it is doing; --json gives the',
  '        same as JSON',
  'stop    asks it to admit no more work and to exit once the work it admitted has finished',
  'dismiss leaves a pull request\'s failed reviews, or the one of <head>, out of `status`; what is',
  '        reviewed does not change',
  '',
  'steward atc start, status, stop and dismiss are the same commands: ATC is the coordinator\'s',
  'other name.',
].join('\n')

/** Where the coordinator's record, and a stop request for it, are under `homedir`. */
export const coordinatorPath = (homedir) => path.join(stateDir({ homedir }), 'coordinator.json')
export const stopRequestPath = (homedir) => path.join(stateDir({ homedir }), 'coordinator.stop')

/** The record in `file`, `{ pid, startedAt, state, ...fields }`, or null when there is none. */
export function readRecord(file) {
  const bad = () => new Error(`${file} is not a coordinator record steward wrote. Stop the coordinator it names, if any, and remove the file.`)
  let data
  try {
    data = readStateFile(file)
  } catch (error) {
    throw error instanceof SyntaxError ? bad() : error
  }
  if (data === undefined) return null
  const { pid, startedAt, state } = data ?? {}
  if (Number.isInteger(pid) && typeof startedAt === 'string' && typeof state === 'string') return data
  throw bad()
}

/** Whether a process with id `pid` is running. */
export function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Polls `check` every `pollMs` until it returns other than undefined, or `waitMs` has passed. */
async function waitFor(check, { pollMs, waitMs }) {
  const end = Date.now() + waitMs
  for (;;) {
    let value
    try {
      value = check()
    } catch {
      // A record that cannot be read just now: look again.
    }
    if (value !== undefined) return value
    if (Date.now() >= end) return undefined
    await sleep(pollMs)
  }
}

/**
 * Runs a coordinator in this process for `homedir`: writes its record, with `fields`, then watches
 * for a stop request. Returns `{ record, admit, admitting, report, fail, done }`. `admit(job)` runs
 * `job` (a function returning a promise) as admitted work and returns true, or returns false,
 * starting nothing, once a stop has been acknowledged or `fail` called; `admitting()` says which.
 * `report(fields)` merges `fields` into the record and writes it if they changed anything. A write
 * that fails is not fatal, and the next one replaces it; once the record is removed, `report`
 * writes nothing. `fail(error)` admits nothing more and ends the coordinator with `error` once
 * admitted work has finished. `done` resolves once the coordinator has removed its record, with an
 * error when it stopped because of one.
 */
export function runCoordinator({ homedir, pid = process.pid, now = () => new Date(), pollMs = POLL_MS, fields = {} }) {
  const file = coordinatorPath(homedir)
  const stopFile = stopRequestPath(homedir)
  const record = { pid, startedAt: now().toISOString(), state: 'running' }
  let reported = { ...fields }
  writeStateFile(file, { ...record, ...reported })

  let admitting = true
  let state = record.state
  let removed = false
  let admitted = 0
  let failure = null
  let finish
  const done = new Promise((resolve) => { finish = resolve })
  const settle = () => {
    if (admitting || admitted > 0) return
    clearInterval(timer)
    removed = true
    rmSync(file, { force: true })
    finish(failure)
  }
  const fail = (error) => {
    admitting = false
    failure ??= error
    settle()
  }
  const timer = setInterval(() => {
    try {
      if (!admitting || !existsSync(stopFile)) return
      admitting = false
      rmSync(stopFile, { force: true })
      if (admitted > 0) {
        state = 'stopping'
        writeStateFile(file, { ...record, ...reported, state })
      }
    } catch (error) {
      return fail(error)
    }
    settle()
  }, pollMs)

  const admit = (job) => {
    if (!admitting) return false
    admitted += 1
    Promise.resolve().then(job).catch(() => {}).finally(() => {
      admitted -= 1
      settle()
    })
    return true
  }
  const report = (changes) => {
    const next = { ...reported, ...changes }
    if (removed || JSON.stringify(next) === JSON.stringify(reported)) return
    reported = next
    try {
      writeStateFile(file, { ...record, ...reported, state })
    } catch {
      // Not fatal: the record stays as it was, and the next write carries these fields too.
    }
  }
  return { record, admit, admitting: () => admitting, report, fail, done }
}

/** What `status` reports: `{ status, pid?, startedAt?, note? }`. */
function describe(homedir) {
  const record = readRecord(coordinatorPath(homedir))
  if (record === null) return { status: 'stopped' }
  const { pid, startedAt, state, ...fields } = record
  if (!isRunning(pid)) {
    return { status: 'stopped', pid, startedAt, note: 'the previous coordinator ended without removing its record' }
  }
  return { status: state === 'stopping' ? 'stopping' : 'running', pid, startedAt, ...fields }
}

/** Whether `entry` of the record of reviews is a model-consuming failure, not reviewed again automatically. */
const isFailedReview = (entry) => entry.state === 'ended' && classifyResult(entry.result) === 'model-consuming-failure'

const sameHead = (a, b) => a.repo === b.repo && a.number === b.number && a.headSha === b.headSha

/**
 * The failed reviews in `reviews` that may still need the crew: each failed head of a pull request
 * of which the record has no other head whose review started after that failure ended. Once a later
 * head is being reviewed, the failed one needs nothing (ST-103).
 */
const outstandingFailures = (reviews) => reviews.filter((entry) => isFailedReview(entry) && !reviews.some((other) =>
  other.repo === entry.repo && other.number === entry.number && other.headSha !== entry.headSha && other.startedAt > entry.endedAt))

/** Where the crew's dismissals of failed reviews are under `homedir` (ST-103). Only `dismiss` writes it. */
export const dismissalsPath = (homedir) => path.join(stateDir({ homedir }), 'dismissed-reviews.json')

/**
 * The dismissals in `file`, `{ "dismissals": [{ repo, number, headSha, dismissedAt }, ...] }`: `[]`
 * when there is no file. Throws, naming the file and what is wrong, on anything else.
 */
function readDismissals(file) {
  const bad = (what) => new Error(`${file} is malformed: ${what}. Fix or remove it.`)
  let data
  try {
    data = readStateFile(file)
  } catch (error) {
    throw error instanceof SyntaxError ? bad(`it is not valid JSON (${error.message})`) : error
  }
  if (data === undefined) return []
  if (data === null || typeof data !== 'object' || Object.keys(data).join() !== 'dismissals' || !Array.isArray(data.dismissals)) {
    throw bad('it must be an object whose only key, "dismissals", is a list')
  }
  data.dismissals.forEach((d, i) => {
    const ok = d !== null && typeof d === 'object' && typeof d.repo === 'string' && REPO_RE.test(d.repo) &&
      Number.isSafeInteger(d.number) && d.number > 0 && typeof d.headSha === 'string' && FULL_HEAD_SHA.test(d.headSha) &&
      typeof d.dismissedAt === 'string'
    if (!ok) throw bad(`entry ${i + 1} is not a dismissal steward wrote`)
  })
  return data.dismissals
}

/**
 * The heads the record of reviews counts as model-consuming failures, which are not reviewed again
 * automatically, that still need the crew: no later head has been reviewed since and the crew has
 * not dismissed them (ST-103). `{ failedHeads }`, or `{ reviewsProblem }` when the record cannot be
 * read, or nothing when there are none, with `dismissalsProblem` when the dismissals cannot be
 * read, and none is then left out. Reads only.
 */
function failedHeads(homedir) {
  let reviews
  try {
    reviews = readReviews(reviewsPath(homedir))
  } catch (error) {
    return { reviewsProblem: error.message }
  }
  let dismissals = []
  let dismissalsProblem
  try {
    dismissals = readDismissals(dismissalsPath(homedir))
  } catch (error) {
    dismissalsProblem = error.message
  }
  const failed = outstandingFailures(reviews).filter((entry) => !dismissals.some((d) => sameHead(d, entry)))
    .map(({ repo, number, headSha, endedAt, result }) => ({ repo, number, headSha, status: result.status, endedAt }))
  return { ...(failed.length > 0 ? { failedHeads: failed } : {}), ...(dismissalsProblem ? { dismissalsProblem } : {}) }
}

/**
 * The coding work the handoff records show, by state, `{ coding: { queued, running, completed,
 * stopped, held } }` with each handoff as `codingReport` gives it, or `{ handoffsProblem }` when
 * they cannot be read, or nothing when there is none. Reads only.
 */
function codingWork(homedir) {
  let handoffs
  let evidence
  try {
    ;({ handoffs } = readHandoffs(handoffsPath(homedir)))
    evidence = readEvidence(evidencePath(homedir))
  } catch (error) {
    return { handoffsProblem: error.message }
  }
  const coding = { queued: [], running: [], completed: [], stopped: [], held: [] }
  for (const h of handoffs) {
    if (h.dismissedAt !== undefined) continue
    const state = codingState(h)
    if (state !== null) coding[state].push(codingReport(h, evidence))
  }
  return Object.values(coding).some((list) => list.length > 0) ? { coding } : {}
}

async function start({ homedir, env, spawnFn, pollMs, waitMs, out, err }) {
  const file = coordinatorPath(homedir)
  const record = readRecord(file)
  if (record !== null && isRunning(record.pid)) {
    err(`already-running: this OS user's coordinator is already running, as process ${record.pid}, started ${record.startedAt}. Nothing was started.`)
    err('To see it: steward coordinator status. To stop it: steward coordinator stop')
    return 1
  }
  let intervalMinutes
  let landingMinutes
  try {
    ;({ scanIntervalMinutes: intervalMinutes, landingScanIntervalMinutes: landingMinutes } = (await readUserConfig({ env, homedir })).coordinator)
  } catch (error) {
    err(`The coordinator did not start: it could not read its scan interval from the user config. ${error.message}`)
    err('Nothing was started.')
    return 1
  }
  let interrupted
  try {
    interrupted = interruptRunning({ homedir })
  } catch (error) {
    err(`The coordinator did not start: it could not read or update its record of reviews, ${reviewsPath(homedir)}. ${error.message}`)
    err('Nothing was started.')
    return 1
  }
  for (const { repo, number, headSha } of interrupted) {
    out(`interrupted: the previous coordinator ended without writing how its review of ${repo} pull request #${number}, head ${headSha}, ended. It counts as failed, and this head will not be reviewed again automatically. A manual review of it, or a new head, is how it gets a verdict.`)
  }
  let interruptedHandoffs
  try {
    interruptedHandoffs = interruptAdmissions({ homedir })
  } catch (error) {
    err(`The coordinator did not start: it could not read or update its approved handoffs, ${handoffsPath(homedir)}. ${error.message}`)
    err('Nothing was started.')
    return 1
  }
  for (const { id, repo, source, admission } of interruptedHandoffs) {
    const where = admission?.branch ?? `${repo}'s branches`
    out(`interrupted: the previous coordinator ended without writing how its coding of ${id}, ${describeSource(source)} of ${repo}, ended. It is not coded again automatically, and nothing was resumed, stopped or removed. Inspect ${where} on ${repo}, any pull request from it, and any worktree it left (\`git worktree list\` in the project's owned checkout). \`steward handoff list\` shows it.`)
  }
  let interruptedFixes
  try {
    interruptedFixes = interruptFixes({ homedir })
  } catch (error) {
    err(`The coordinator did not start: it could not read or update the fixes in its approved handoffs, ${handoffsPath(homedir)}. ${error.message}`)
    err('Nothing was started.')
    return 1
  }
  for (const { handoff, fix } of interruptedFixes) {
    out(`interrupted: the previous coordinator ended without writing how its fix of pull request #${fix.pr.number} of ${handoff.id} on ${handoff.repo}, blocked at head ${fix.headSha}, ended. That head is not fixed again, and nothing was resumed, stopped or removed. Inspect ${handoff.completion?.branch ?? `${handoff.repo}'s branches`} on ${handoff.repo} and any worktree it left (\`git worktree list\` in the project's owned checkout). \`steward handoff show ${handoff.id}\` shows it.`)
  }
  if (record !== null) {
    out(`The previous coordinator, process ${record.pid}, started ${record.startedAt}, ended without removing its record; replacing that record.`)
    rmSync(file, { force: true })
  }
  rmSync(stopRequestPath(homedir), { force: true })

  const child = spawnFn(process.execPath, [MODULE_PATH, 'run', homedir, String(intervalMinutes), ...(landingMinutes === undefined ? [] : [String(landingMinutes)])], { detached: true, stdio: 'ignore', windowsHide: true })
  let exited = false
  child.on('exit', () => { exited = true })
  child.on('error', () => { exited = true })
  const acknowledged = await waitFor(() => {
    if (exited) return null
    const now = readRecord(file)
    return now !== null && now.pid === child.pid ? now : undefined
  }, { pollMs, waitMs })
  if (!acknowledged) {
    if (!exited && child.pid !== undefined && isRunning(child.pid)) process.kill(child.pid)
    err(`The coordinator did not start: ${exited ? 'the process ended before it wrote its record' : `it wrote no record within ${waitMs / 1000} seconds, and was stopped`}. Nothing is running.`)
    return 1
  }
  child.unref()
  out(`started: this OS user's coordinator is running in the background, as process ${acknowledged.pid}, started ${acknowledged.startedAt}.`)
  out(`Its record is ${file}. It keeps running after this terminal closes.`)
  out(`It reviews the activated projects' eligible pull requests, one at a time, and scans for new ones every ${intervalMinutes} minutes.`)
  out(`It also lists, every ${landingMinutes ?? intervalMinutes} minutes${landingMinutes === undefined ? ', on the same scan' : ''}, the pull requests of projects whose settings have land true that unattended landing may consider, and asks the pilot to land each, one at a time. The pilot and the runway decide whether it lands.`)
  out('To see it: steward coordinator status. To stop it: steward coordinator stop')
  return 0
}

/** The lines `status` adds to its first, for the fields in `result`. */
function statusLines({ intervalMinutes, landingScanIntervalMinutes, nextScanAt, nextLandingScanAt, landingCandidates, awaitingManualLanding, active, landingActive, lastLanding, lastOutcome, usage, recordsProblem, projectProblems, landingProblems, failedHeads: failed, reviewsProblem, dismissalsProblem, codingActive, fixActive, fixAttention, fixesAtBound, fixProblems, lastCoding, codingProblem, coding, handoffsProblem }) {
  const pull = ({ repo, number, headSha }) => `${repo} pull request #${number}, head ${headSha ?? 'unknown'}`
  const lines = []
  if (intervalMinutes !== undefined) lines.push(`Scan interval: ${intervalMinutes} minutes.`)
  if (landingScanIntervalMinutes !== undefined) lines.push(`Landing scan interval: ${landingScanIntervalMinutes} minutes.`)
  if (nextScanAt) lines.push(`Next scan: ${nextScanAt}.`)
  if (nextLandingScanAt) lines.push(`Next landing scan: ${nextLandingScanAt}.`)
  if (active) lines.push(`Reviewing: ${pull(active)}.`)
  if (landingActive) lines.push(`Landing: ${pull(landingActive)}.`)
  if (codingActive) lines.push(`Coding: ${codingActive.handoffId} of ${codingActive.repo}, on branch ${codingActive.branch}, since ${codingActive.admittedAt}.`)
  if (fixActive) lines.push(`Fixing: ${fixActive.repo} pull request #${fixActive.pr.number} of ${fixActive.handoffId}, round ${fixActive.round} (${fixActive.roundsRemaining} after it), ${causeText(fixActive)}, since ${fixActive.admittedAt}.`)
  if (landingCandidates?.length > 0) {
    lines.push('Landing candidates found by the latest landing scan:')
    for (const candidate of landingCandidates) lines.push(`  ${pull(candidate)}`)
  }
  if (awaitingManualLanding?.length > 0) {
    lines.push('Pull requests waiting for a manual landing, as they change protected paths:')
    for (const waiting of awaitingManualLanding) lines.push(`  ${pull(waiting)}: ${waiting.paths.join(', ')}; lands only by ${waiting.landCommand}`)
  }
  if (lastLanding) {
    const { status: ended, triggers, reason, at, discoveredHeadSha } = lastLanding
    // Only `merged` says the pilot saw the merge. A result carrying a positive `triggers` count sent
    // a dispatch; `threw` carries none, and does not say whether one was sent.
    const sent = ended !== 'merged' && triggers > 0 ? ' (the landing workflow was dispatched; a merge is not confirmed)' : ''
    lines.push(`Last landing: ${pull(lastLanding)}: ${ended}${sent}${discoveredHeadSha ? `; discovered at head ${discoveredHeadSha}` : ''}, at ${at}${reason ? `: ${reason}` : ''}.`)
  }
  if (lastOutcome) {
    const { status: ended, counted, reason, at } = lastOutcome
    lines.push(`Last outcome: ${pull(lastOutcome)}: ${ended}${counted ? ` (${counted})` : ''}, at ${at}${reason ? `: ${reason}` : ''}.`)
  }
  if (lastCoding) {
    const { repo, handoffId, status: ended, reason, branch, pr, at } = lastCoding
    lines.push(`Last coding: ${handoffId ? `${handoffId} of ${repo}: ` : ''}${ended}${branch ? `, branch ${branch}` : ''}${pr ? `, pull request #${pr.number}` : ''}, at ${at}${reason ? `: ${reason}` : ''}.`)
  }
  if (lastCoding?.evidence) {
    const known = lastCoding.evidence
    const kept = known.retained ? keptWhere(known.retained) : null
    lines.push(`  Known of it: ${[`outcome ${known.outcome}`, known.branch && `branch ${known.branch}`, known.headSha && `head ${known.headSha}`, known.pr && `pull request #${known.pr.number} ${known.pr.url}`, kept && `work kept at ${kept}`].filter(Boolean).join(', ')}.`)
  }
  for (const r of fixAttention ?? []) {
    lines.push(`Fix ${r.outcome}: ${r.repo} pull request #${r.pr.number} of ${r.handoffId}, round ${r.round}, ${causeText(r)}, at ${r.endedAt}${r.reason === null ? '' : `: ${r.reason}`}. That head is not fixed again; a new head the crew pushes is fixed if its review blocks or its checks fail, while the count stays under the bound.`)
  }
  for (const r of fixesAtBound ?? []) {
    lines.push(`Not fixed again: ${r.repo} pull request #${r.number} of ${r.handoffId}, head ${r.headSha}: ${r.reason}.`)
  }
  for (const r of fixProblems ?? []) {
    lines.push(`Not considered for a fix on the last scan: ${r.repo} pull request #${r.number} of ${r.handoffId}, which could not be read: ${r.reason}.`)
  }
  if (codingProblem) lines.push(`No handoff is coded: ${codingProblem}`)
  if (usage) lines.push(`No more reviews until the next scan: ${usage.status}: ${usage.reason}.`)
  if (recordsProblem) lines.push(`No automatic review starts: the project records cannot be read: ${recordsProblem}`)
  for (const { repo, reason } of projectProblems ?? []) lines.push(`${repo}: no review until a later scan: ${reason}`)
  for (const { repo, reason } of landingProblems ?? []) lines.push(`${repo}: no landing candidates from this project until a later scan: ${reason}`)
  if (failed) {
    lines.push('Not reviewed again automatically, as a review of the head failed; a manual review, or a new head, is how it gets a verdict:')
    for (const head of failed) lines.push(`  ${pull(head)}: ${head.status}, at ${head.endedAt}`)
  }
  if (reviewsProblem) lines.push(`The record of reviews cannot be read: ${reviewsProblem}`)
  if (dismissalsProblem) lines.push(`The dismissed reviews cannot be read, so none is left out: ${dismissalsProblem}`)
  if (handoffsProblem) lines.push(`The approved handoffs cannot be read: ${handoffsProblem}`)
  for (const [state, list] of Object.entries(coding ?? {})) {
    for (const entry of list) {
      lines.push(`Coding ${state}: ${entry.id}, ${entry.unit} of ${entry.repo}, version ${entry.version}.`)
      for (const detail of reportLines(entry)) lines.push(`  ${detail}`)
    }
  }
  return lines
}

/**
 * What the crew is told of fixes of handoffs' pull requests (ST-111), from the records and from
 * `reported`, what the running coordinator reported: `{ fixAttention }`, the latest fix of each
 * pull request whose fix ended `no-change`, `stopped` or `interrupted`; and `fixActive`,
 * `fixesAtBound` and `fixProblems`, `reported`'s. Each is without those of a dismissed handoff,
 * `fixActive` becoming `null`. Reads only.
 */
function fixWork(homedir, reported) {
  let handoffs
  try {
    ;({ handoffs } = readHandoffs(handoffsPath(homedir)))
  } catch {
    return {} // `codingWork` says the records cannot be read.
  }
  const live = handoffs.filter((h) => h.dismissedAt === undefined)
  const isLive = (e) => live.some((h) => h.id === e.handoffId)
  const attention = live.flatMap((h) => {
    const latest = new Map(fixReports(h).map((r) => [r.pr.number, r]))
    return [...latest.values()].filter((r) => ['no-change', 'stopped', 'interrupted'].includes(r.outcome))
  })
  return {
    ...(attention.length > 0 && { fixAttention: attention }),
    ...(reported.fixActive && !isLive(reported.fixActive) && { fixActive: null }),
    ...(reported.fixesAtBound !== undefined && { fixesAtBound: reported.fixesAtBound.filter(isLive) }),
    ...(reported.fixProblems !== undefined && { fixProblems: reported.fixProblems.filter(isLive) }),
  }
}

function status(json, { homedir, out }) {
  const described = describe(homedir)
  const result = { ...described, ...failedHeads(homedir), ...codingWork(homedir), ...fixWork(homedir, described) }
  if (json) {
    out(JSON.stringify(result))
    return 0
  }
  const { status: state, pid, startedAt, note } = result
  if (state === 'stopped') {
    out(note ? `stopped: ${note} (process ${pid}, started ${startedAt}). steward coordinator start replaces it.` : 'stopped: no coordinator is running for this OS user.')
  } else if (state === 'stopping') {
    out(`stopping: the coordinator, process ${pid}, started ${startedAt}, admits no more work and exits once the work it admitted has finished.`)
  } else {
    out(`running: the coordinator is process ${pid}, started ${startedAt}. To stop it: steward coordinator stop`)
  }
  for (const line of statusLines(result)) out(line)
  return 0
}

/**
 * Dismisses (ST-103) the failed reviews `status` lists for `repo` pull request `number`, or only
 * the one of `headSha` when given, by adding them to the crew's dismissals file. Reads
 * `reviews.json` and never writes it. The same write drops each earlier dismissal `status` would
 * no longer list anyway, so the file holds only what would otherwise be shown.
 */
function dismissReviews(repo, numberText, headSha, { homedir, now, out, err }) {
  const number = Number(numberText)
  if (!REPO_RE.test(repo) || !/^[1-9][0-9]*$/.test(numberText) || !Number.isSafeInteger(number) || (headSha !== undefined && !FULL_HEAD_SHA.test(headSha))) {
    err(`${[repo, numberText, headSha].filter((a) => a !== undefined).join(' ')}: give the repository as owner/name, the pull request as its number and a head, if any, as its full SHA, as \`status\` shows it. Nothing was changed.`)
    return 1
  }
  const outstanding = outstandingFailures(readReviews(reviewsPath(homedir)))
  const file = dismissalsPath(homedir)
  const dismissals = readDismissals(file)
  const which = headSha === undefined ? `${repo} pull request #${number}` : `${repo} pull request #${number}, head ${headSha}`
  const listed = outstanding.filter((entry) => entry.repo === repo && entry.number === number &&
    (headSha === undefined || entry.headSha === headSha) && !dismissals.some((d) => sameHead(d, entry)))
  if (listed.length === 0) {
    err(`\`steward coordinator status\` lists no failed review of ${which}, so there is nothing to dismiss. Nothing was changed.`)
    return 1
  }
  const dismissedAt = now().toISOString()
  const kept = dismissals.filter((d) => outstanding.some((entry) => sameHead(entry, d)))
  writeStateFile(file, { dismissals: [...kept, ...listed.map((entry) => ({ repo, number, headSha: entry.headSha, dismissedAt }))] })
  out(`Dismissed ${listed.length} failed review${listed.length === 1 ? '' : 's'} of ${which}. \`steward coordinator status\` no longer lists ${listed.length === 1 ? 'it' : 'them'}; what is reviewed is unchanged.`)
  return 0
}

async function stop({ homedir, pollMs, waitMs, out, err }) {
  const before = describe(homedir)
  if (before.status === 'stopped') {
    out(before.note ? `stopped: ${before.note} (process ${before.pid}); there is nothing to stop.` : 'stopped: no coordinator is running for this OS user; there is nothing to stop.')
    return 0
  }
  if (before.status === 'running') {
    writeFileSync(stopRequestPath(homedir), `${new Date().toISOString()}\n`, 'utf8')
    const file = coordinatorPath(homedir)
    const after = await waitFor(() => {
      const record = readRecord(file)
      if (record === null || record.pid !== before.pid || !isRunning(record.pid)) return 'stopped'
      return record.state === 'stopping' ? 'stopping' : undefined
    }, { pollMs, waitMs })
    if (after === undefined) {
      err(`The coordinator, process ${before.pid}, did not acknowledge the stop request within ${waitMs / 1000} seconds. The request is left at ${stopRequestPath(homedir)}; run steward coordinator status to see whether it has stopped.`)
      return 1
    }
    if (after === 'stopped') {
      out(`stopped: the coordinator, process ${before.pid}, had no work running; it has removed its record and exited.`)
      return 0
    }
  }
  out(`stopping: the coordinator, process ${before.pid}, admits no more work. It exits once the work it admitted has finished; this does not wait for that.`)
  out('To see when it has stopped: steward coordinator status')
  return 0
}

/**
 * The coordinator's one coding turn (ST-111): the fix of a handoff's pull request, blocked or with
 * failed checks, when one is to be fixed, which is admitted ahead of a pending handoff, and
 * otherwise the next handoff.
 */
export const codingTurn = (homedir, { fix = codeNextFix, code = codeNextHandoff } = {}) => async (args) => {
  const fixed = await fix({ homedir, ...args })
  return fixed.status === 'none' ? code({ homedir, ...args }) : fixed
}

/** The detached coordinator process itself: schedules reviews until stopped, then exits. */
async function run(homedir, intervalMinutes, landingMinutes) {
  try {
    const landingFields = landingMinutes === undefined ? {} : { landingScanIntervalMinutes: landingMinutes }
    const coordinator = runCoordinator({ homedir, fields: { intervalMinutes, ...landingFields } })
    scheduleReviews({
      homedir, coordinator, intervalMinutes, landing: { intervalMinutes: landingMinutes, attempt: {} },
      coding: { turn: codingTurn(homedir) },
    })
    const failure = await coordinator.done
    return failure ? 1 : 0
  } catch {
    rmSync(coordinatorPath(homedir), { force: true })
    return 1
  }
}

/**
 * Runs `steward coordinator <argv>` and returns its exit code. `homedir`, `env` (what the user
 * config's path is read from), `spawnFn` (`spawn` from `node:child_process`), the polling interval,
 * how long to wait for an acknowledgment, and the output are injectable.
 */
export async function main(argv, { homedir = osHomedir(), env = process.env, spawnFn = spawn, pollMs = 100, waitMs = WAIT_MS, out = console.log, err = console.error, now = () => new Date() } = {}) {
  const [command, ...rest] = argv
  const ctx = { homedir, env, spawnFn, pollMs, waitMs, out, err, now }
  try {
    if (command === 'start' && rest.length === 0) return await start(ctx)
    if (command === 'status' && rest.length === 0) return status(false, ctx)
    if (command === 'status' && rest.length === 1 && rest[0] === '--json') return status(true, ctx)
    if (command === 'stop' && rest.length === 0) return await stop(ctx)
    if (command === 'dismiss' && (rest.length === 2 || rest.length === 3)) return dismissReviews(rest[0], rest[1], rest[2], ctx)
    if (command === 'run' && (rest.length === 2 || rest.length === 3)) return await run(rest[0], Number(rest[1]), rest.length === 3 ? Number(rest[2]) : undefined)
  } catch (error) {
    err(error.message)
    return 1
  }
  err(USAGE)
  return 2
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2))
}
