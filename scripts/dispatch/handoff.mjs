#!/usr/bin/env node
/**
 * `steward handoff` (ST-89): a crew member's explicit approval of one unit for coding, kept on this
 * machine for the invoking OS user. Neither installing steward, nor activating a project, nor a
 * unit being ready authorizes coding; only an approval here does. The design is
 * `docs/agent-workflow-design.md`, "Approved coding handoffs and sequential execution".
 *
 *   steward handoff add --repo <owner/name> --file <relative-path>
 *   steward handoff add --repo <owner/name> --issue <number>
 *   steward handoff list
 *   steward handoff show <id>
 *   steward handoff reapprove <id>
 *   steward handoff withdraw <id>
 *   steward handoff dismiss <id>
 *
 * An approval pins the text it was given, exactly, with where it came from: for a file its path
 * and the full commit of `origin`'s `main` it was read at; for an Issue its number, title, body and
 * a fingerprint of the text. The approvals are kept in `~/.steward/state/handoffs.json`, in the
 * order they were approved, which `reapprove` keeps. None of these commands starts a model or a
 * coder, and none writes to GitHub: an Issue is only read.
 *
 * A handoff's status is one of `pending`, `held`, `admitted`, `completed`, `withdrawn`, `stopped`
 * and `interrupted`. This module sets `pending` (by `add` and `reapprove`), `withdrawn`, and `held`
 * (by `selectHandoff`, ST-90, when a unit's content differs from what was approved), and refuses
 * what it must for the rest. The coordinator (`handoff-coding.mjs`, ST-93) sets `admitted` when it
 * admits a handoff to be coded, `completed` once the pull request is open, `stopped` when coding
 * or publication did not finish and `interrupted` when the coordinator ended during it; it can
 * also return a handoff to `pending` or `held`. `stopped` and `interrupted` handoffs are not coded
 * again automatically, and no command here releases one: `add` refuses their source, and
 * `reapprove` and `withdraw` refuse them as they refuse `admitted` and `completed` ones.
 *
 * `dismiss` (ST-103) records `dismissedAt` on a completed, stopped or interrupted handoff, so that
 * `steward coordinator status` no longer lists it. It changes nothing else: `list` and `show` still
 * show it, marked, and what `add`, `reapprove`, `withdraw` and the coordinator do with it is as
 * for an undismissed one.
 *
 * `selectHandoff` is the operation the coordinator (ST-93) calls to choose the next unit to code:
 * the oldest pending handoff that is eligible now. It admits nothing, claims no branch and starts
 * no model, because selection alone is not a reservation; it reads, and writes only a hold. `list`
 * runs the same checks to report, and writes no record. For a handoff the coordinator has taken,
 * `list` and `show` also say what it knows of the result and what the crew does next.
 *
 * The threat model is one member of the crew, as one OS user, running one command at a time beside
 * one coordinator, on one machine. Writes to the file take a lock (`updateHandoffs`), so the
 * commands and the coordinator, which are separate processes, do not overwrite each other. Nothing
 * guards against a second coordinator or an adversarial writer.
 *
 * Exit code: 0 when the command did what it says; 1 when it did not (a refusal, a failed read or
 * write, a malformed records file, an unknown ID); 2 for a command line it does not take.
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { homedir as osHomedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { withCheckoutLock } from './checkout-lock.mjs'
import { git } from './init.mjs'
import { createContext, getIssue } from './github.mjs'
import { ownedCheckoutPath, readProjects, projectsPath, updateOwnedCheckout } from './project.mjs'
import { readSettings, REPO_RE } from './settings.mjs'
import { readStateFile, writeStateFile } from './state-file.mjs'
import { issueText, readUnit } from './unit.mjs'
import { stateDir } from './user-config.mjs'

export const STATUSES = ['pending', 'held', 'admitted', 'completed', 'withdrawn', 'stopped', 'interrupted']
/** The statuses in which a handoff may still be selected: `add` and `reapprove` work on these. */
const OPEN_STATUSES = ['pending', 'held']
/** The statuses whose record may carry a `hold`: why selection held it. `withdraw` keeps it. */
const HOLD_STATUSES = ['held', 'withdrawn']
const HOLD_KEYS = ['reason', 'heldAt']
/**
 * What the coordinator records of coding (ST-93), each only on the statuses that name it: the
 * `admission` of an `admitted` handoff, the `completion` of a `completed` one, and the `stop` of a
 * `stopped` or `interrupted` one, which must have it. A record written before ST-93 may be
 * `admitted` or `completed` without them.
 */
const ADMISSION_KEYS = ['id', 'handoffId', 'version', 'repo', 'branch', 'admittedAt']
const COMPLETION_KEYS = ['admissionId', 'at', 'branch', 'headSha', 'pr', 'draft']
const STOP_KEYS = ['admissionId', 'at', 'outcome', 'reason', 'branch', 'headSha', 'pr', 'retained']
/** The statuses a crew member may dismiss, and so the only ones whose record may carry `dismissedAt`. */
const DISMISSIBLE_STATUSES = ['completed', 'stopped', 'interrupted']
const EXTRA_STATUSES = { hold: HOLD_STATUSES, admission: ['admitted'], completion: ['completed'], stop: ['stopped', 'interrupted'], fixes: ['completed'], dismissedAt: DISMISSIBLE_STATUSES }
/**
 * The fixes of a completed handoff's pull request (ST-111), `fixes`, oldest first. An entry is
 * written when the coordinator admits the fix, with the first keys and `cause`, and gains the second
 * when the run ends (`handoff-fix.mjs`). An entry with no ending is a fix under way, or one a `start`
 * finds and marks `interrupted`.
 */
const FIX_KEYS = ['id', 'pr', 'headSha', 'round', 'at']
const FIX_END_KEYS = ['outcome', 'endedAt', 'newHeadSha', 'reason']
export const FIX_OUTCOMES = ['pushed', 'no-change', 'stopped', 'interrupted']
/**
 * What a fix answers (ST-114): a review's `block`, failed checks, or both. An entry written before
 * there was a `cause` has none, and reads as `review` (`causeOf`).
 */
export const FIX_CAUSES = ['review', 'checks', 'both']
const RECORD_KEYS = ['id', 'order', 'repo', 'source', 'status', 'version', 'approvedAt', 'text', 'provenance', 'history']
const HISTORY_KEYS = ['version', 'approvedAt', 'text', 'provenance']
const COMMIT_RE = /^[0-9a-f]{40}$/
const ID_RE = /^H-([1-9][0-9]*)$/

const USAGE = [
  'usage: steward handoff add --repo <owner/name> --file <relative-path>',
  '       steward handoff add --repo <owner/name> --issue <number>',
  '       steward handoff list',
  '       steward handoff show <id>',
  '       steward handoff reapprove <id>',
  '       steward handoff withdraw <id>',
  '       steward handoff dismiss <id>',
  '',
  'add         approves a file on the activated project\'s main, or one of its Issues, for coding',
  'list        the approvals, oldest first, and which are held or not eligible now (it writes no record)',
  'show        one approval: its complete approved text, version and source',
  'reapprove   reads the source again and approves its new text, keeping the ID and the place in order',
  'withdraw    stops a pending or held approval being selected; its history is kept',
  'dismiss     leaves a completed, stopped or interrupted handoff out of `steward coordinator status`; nothing else changes',
].join('\n')

/** Where the records are under `home`. */
export const handoffsPath = (homedir) => path.join(stateDir({ homedir }), 'handoffs.json')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join()
const fingerprint = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const isTimestamp = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value))

/**
 * Whether `target` is a repository-relative path in its one written form: not empty, no backslash
 * or control character and not starting with a drive letter, and no empty, `.` or `..` segment, so that two spellings of one file are
 * never two sources.
 */
export function isSafeRelativePath(target) {
  if (typeof target !== 'string' || target === '' || /[\\\p{Cc}]/u.test(target)) return false
  if (/^[A-Za-z]:/.test(target)) return false
  return target.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/** What `version`'s provenance holds for a source of `kind`, checked against `text`; else a reason. */
function provenanceProblem(kind, source, provenance, text) {
  if (kind === 'file') {
    if (!sameKeys(provenance, ['commit']) || typeof provenance.commit !== 'string' || !COMMIT_RE.test(provenance.commit)) {
      return 'its provenance must be {commit}, the full commit SHA'
    }
    return null
  }
  if (!sameKeys(provenance, ['number', 'title', 'body', 'fingerprint']) || provenance.number !== source.number) {
    return 'its provenance must be the Issue\'s number, title, body and fingerprint'
  }
  if (typeof provenance.title !== 'string' || typeof provenance.body !== 'string') return 'its title and body must be text'
  if (text !== issueText(provenance) || provenance.fingerprint !== fingerprint(text)) {
    return 'its text and fingerprint do not match its Issue title and body'
  }
  return null
}

const isSha = (value) => typeof value === 'string' && COMMIT_RE.test(value)
const isText = (value) => typeof value === 'string' && value !== ''
const isPr = (pr) => sameKeys(pr, ['number', 'url']) && Number.isSafeInteger(pr.number) && pr.number > 0 && isText(pr.url)

/** Why `record.admission` is not the admission of `record` (ST-93), or null. */
function admissionProblem({ id, repo, version, admission }) {
  if (!sameKeys(admission, ADMISSION_KEYS) || ![admission.id, admission.branch].every(isText) || !isTimestamp(admission.admittedAt)) {
    return `must be ${ADMISSION_KEYS.join(', ')}: an ID, the handoff, its version and repository, the branch and the time`
  }
  if (admission.handoffId !== id || admission.version !== version || admission.repo !== repo) return 'must name this handoff, its version and its repository'
  return null
}

/** Why `record.completion` is not what the coordinator writes for an open pull request, or null. */
function completionProblem({ completion }) {
  if (!sameKeys(completion, COMPLETION_KEYS) || !(completion.admissionId === null || isText(completion.admissionId))
    || !isTimestamp(completion.at) || !isText(completion.branch) || !isSha(completion.headSha) || !isPr(completion.pr) || typeof completion.draft !== 'boolean') {
    return `must be ${COMPLETION_KEYS.join(', ')}: the admission, when, the branch and head, the pull request and whether it is a draft`
  }
  return null
}

/** Why `record.fixes` is not what the coordinator writes for the fixes of a pull request (ST-111, ST-114), or null. */
function fixesProblem({ fixes }) {
  const shape = `must be a list of fixes, each with ${FIX_KEYS.join(', ')}, optionally \`cause\`, and, once it ended, ${FIX_END_KEYS.join(', ')}`
  if (!Array.isArray(fixes)) return shape
  const ids = new Set()
  for (const fix of fixes) {
    const ended = isObject(fix) && 'outcome' in fix
    const hasCause = isObject(fix) && 'cause' in fix
    const required = ended ? [...FIX_KEYS, ...FIX_END_KEYS] : FIX_KEYS
    if (!sameKeys(fix, hasCause ? [...required, 'cause'] : required) || !isText(fix.id) || !isPr(fix.pr) || !isSha(fix.headSha)
      || !Number.isSafeInteger(fix.round) || fix.round < 0 || !isTimestamp(fix.at) || ids.has(fix.id)
      || (hasCause && !FIX_CAUSES.includes(fix.cause))) {
      return `${shape}, with a unique ID, the pull request, the head, the round, the time, and a cause (${FIX_CAUSES.join(', ')}) if any`
    }
    ids.add(fix.id)
    if (!ended) continue
    if (!FIX_OUTCOMES.includes(fix.outcome) || !isTimestamp(fix.endedAt) || !(fix.newHeadSha === null || isSha(fix.newHeadSha))
      || !(fix.reason === null || isText(fix.reason)) || (fix.outcome === 'pushed') !== (fix.newHeadSha !== null)
      || (['stopped', 'interrupted'].includes(fix.outcome) && fix.reason === null)) {
      return `has a fix whose ending is not ${FIX_END_KEYS.join(', ')}: an outcome (${FIX_OUTCOMES.join(', ')}), when it ended, the new head only for pushed, and a reason for stopped and interrupted`
    }
  }
  return null
}

/** Whether `retained` is null or the work a run kept: `{ repoDir, branch?, worktree? }`. */
const keptOk = (retained) => retained === null || (isObject(retained) && isText(retained.repoDir)
  && Object.keys(retained).every((key) => ['repoDir', 'branch', 'worktree'].includes(key) && isText(retained[key])))

/** Why `record.stop` is not what the coordinator writes when it stops a handoff, or null. */
function stopProblem({ stop }) {
  const retainedOk = keptOk(stop?.retained)
  if (!sameKeys(stop, STOP_KEYS) || !(stop.admissionId === null || isText(stop.admissionId)) || !isTimestamp(stop.at)
    || !isText(stop.outcome) || !isText(stop.reason) || !(stop.branch === null || isText(stop.branch))
    || !(stop.headSha === null || isSha(stop.headSha)) || !(stop.pr === null || isPr(stop.pr)) || !retainedOk) {
    return `must be ${STOP_KEYS.join(', ')}: the admission, when, the outcome and why, and the branch, head, pull request and kept work known`
  }
  return null
}

const EVIDENCE_KEYS = ['admissionId', 'handoffId', 'repo', 'at', 'outcome', 'branch', 'headSha', 'pr', 'retained']

/** Where the coordinator keeps what a run left when its ending could not be written. */
export const evidencePath = (homedir) => path.join(stateDir({ homedir }), 'coding-evidence.json')

/**
 * The entries in `file`, `~/.steward/state/coding-evidence.json` (ST-93): `[]` when there is no
 * file. Each is `{ admissionId, handoffId, repo, at, outcome, branch, headSha, pr, retained }`,
 * what the coordinator knew of an admitted run whose ending it could not write to `handoffs.json`,
 * and is removed once `interruptAdmissions` has put it in the handoff's record. Throws, naming the
 * file, on anything else.
 */
export function readEvidence(file) {
  const bad = (what) => new Error(`${file} is malformed: ${what}. Fix or remove it.`)
  let data
  try {
    data = readStateFile(file)
  } catch (error) {
    throw error instanceof SyntaxError ? bad(`it is not valid JSON (${error.message})`) : error
  }
  if (data === undefined) return []
  if (!sameKeys(data, ['evidence']) || !Array.isArray(data.evidence)) throw bad('it must be an object whose only key, "evidence", is a list')
  data.evidence.forEach((e, i) => {
    if (!sameKeys(e, EVIDENCE_KEYS) || ![e.admissionId, e.handoffId, e.outcome].every(isText) || typeof e.repo !== 'string' || !REPO_RE.test(e.repo)
      || !isTimestamp(e.at) || !(e.branch === null || isText(e.branch)) || !(e.headSha === null || isSha(e.headSha))
      || !(e.pr === null || isPr(e.pr)) || !keptOk(e.retained)) {
      throw bad(`entry ${i + 1} must be ${EVIDENCE_KEYS.join(', ')}`)
    }
  })
  return data.evidence
}

/**
 * The records in `file`: `{ handoffs, nextOrder }`, an empty list and 1 when there is no file.
 * Throws, naming the file and what is wrong, on anything else, so that a file steward cannot trust
 * is never read as an approval. Validated: the exact keys; the ID, which is `H-` and the approval
 * order; that the orders rise strictly through the file and stay below `nextOrder`; the status; the
 * `hold`, which a record has only once selection has held it (ST-90) and only while it is held or
 * withdrawn; the `admission`, `completion` and `stop` of ST-93, each only on the statuses that name
 * it, with `stop` required on a `stopped` or `interrupted` handoff; the source and each version's
 * provenance; and that the versions run 1 to the current one.
 */
export function readHandoffs(file) {
  const bad = (what) => new Error(`${file} is malformed: ${what}. Fix or remove it; until then no handoff is approved, and no handoff command changes it.`)
  let data
  try {
    data = readStateFile(file)
  } catch (error) {
    throw error instanceof SyntaxError ? bad(`it is not valid JSON (${error.message})`) : error
  }
  if (data === undefined) return { handoffs: [], nextOrder: 1 }
  if (!sameKeys(data, ['handoffs', 'nextOrder']) || !Array.isArray(data.handoffs)) {
    throw bad('it must be an object whose only keys, "handoffs" and "nextOrder", are a list and a number')
  }
  if (!Number.isSafeInteger(data.nextOrder) || data.nextOrder < 1) throw bad('"nextOrder" must be a positive whole number')
  let previous = 0
  const open = new Set()
  data.handoffs.forEach((record, i) => {
    const at = `record ${i + 1}`
    const extras = isObject(record) ? Object.keys(EXTRA_STATUSES).filter((key) => key in record) : []
    if (!sameKeys(record, [...RECORD_KEYS, ...extras])) {
      throw bad(`${at} must have exactly ${RECORD_KEYS.join(', ')}, and \`hold\`, \`admission\`, \`completion\`, \`stop\`, \`fixes\` or \`dismissedAt\` only as steward wrote them`)
    }
    const idMatch = typeof record.id === 'string' ? ID_RE.exec(record.id) : null
    if (!Number.isSafeInteger(record.order) || record.order < 1 || idMatch === null || Number(idMatch[1]) !== record.order) {
      throw bad(`${at}'s id must be H- and its approval order`)
    }
    if (record.order <= previous) throw bad(`${at}'s approval order does not follow the one before it`)
    if (record.order >= data.nextOrder) throw bad(`${at}'s approval order is not below "nextOrder"`)
    previous = record.order
    if (typeof record.repo !== 'string' || !REPO_RE.test(record.repo)) throw bad(`${at}'s repo is not owner/name`)
    if (!STATUSES.includes(record.status)) throw bad(`${at}'s status must be one of ${STATUSES.join(', ')}`)
    if (extras.includes('hold')) {
      if (!HOLD_STATUSES.includes(record.status)) throw bad(`${at} is ${record.status} and cannot have a hold, which only a held or withdrawn handoff keeps`)
      if (!sameKeys(record.hold, HOLD_KEYS) || typeof record.hold.reason !== 'string' || record.hold.reason === '' || !isTimestamp(record.hold.heldAt)) {
        throw bad(`${at}'s hold must be ${HOLD_KEYS.join(' and ')}: a reason, and the time it was held`)
      }
    }
    const coding = [['admission', admissionProblem], ['completion', completionProblem], ['stop', stopProblem], ['fixes', fixesProblem]]
    for (const [key, problem] of coding) {
      if (!extras.includes(key)) continue
      if (!EXTRA_STATUSES[key].includes(record.status)) {
        throw bad(`${at} is ${record.status} and cannot have \`${key}\`, which only a ${EXTRA_STATUSES[key].join(' or ')} handoff has`)
      }
      const why = problem(record)
      if (why !== null) throw bad(`${at}'s ${key} ${why}`)
    }
    if (extras.includes('dismissedAt')) {
      if (!DISMISSIBLE_STATUSES.includes(record.status)) throw bad(`${at} is ${record.status} and cannot be dismissed, which only a ${DISMISSIBLE_STATUSES.join(', ')} handoff is`)
      if (!isTimestamp(record.dismissedAt)) throw bad(`${at}'s dismissedAt must be the time it was dismissed`)
    }
    if (['stopped', 'interrupted'].includes(record.status) && !extras.includes('stop')) {
      throw bad(`${at} is ${record.status} and must say why and what is known, in \`stop\``)
    }
    const { source } = record
    if (sameKeys(source, ['kind', 'path']) && source.kind === 'file') {
      if (!isSafeRelativePath(source.path)) throw bad(`${at}'s file path is not a safe relative path`)
    } else if (sameKeys(source, ['kind', 'number']) && source.kind === 'issue') {
      if (!Number.isSafeInteger(source.number) || source.number < 1) throw bad(`${at}'s Issue number is not a positive whole number`)
    } else {
      throw bad(`${at}'s source must be {kind: "file", path} or {kind: "issue", number}`)
    }
    if (!Number.isSafeInteger(record.version) || record.version < 1) throw bad(`${at}'s version must be a positive whole number`)
    if (typeof record.text !== 'string' || !isTimestamp(record.approvedAt)) throw bad(`${at} must have its text and the time it was approved`)
    if (!Array.isArray(record.history) || record.history.length !== record.version - 1) {
      throw bad(`${at} has version ${record.version} and so needs ${record.version - 1} earlier versions in its history`)
    }
    const versions = [...record.history, { version: record.version, approvedAt: record.approvedAt, text: record.text, provenance: record.provenance }]
    versions.forEach((entry, j) => {
      const what = j + 1 === versions.length ? `${at}'s current version` : `${at}'s history entry ${j + 1}`
      if (j + 1 < versions.length && !sameKeys(entry, HISTORY_KEYS)) throw bad(`${what} must have exactly ${HISTORY_KEYS.join(', ')}`)
      if (entry.version !== j + 1) throw bad(`${what} must be version ${j + 1}`)
      if (typeof entry.text !== 'string' || !isTimestamp(entry.approvedAt)) throw bad(`${what} must have its text and the time it was approved`)
      const problem = provenanceProblem(source.kind, source, entry.provenance, entry.text)
      if (problem !== null) throw bad(`${what}: ${problem}`)
    })
    if (OPEN_STATUSES.includes(record.status)) {
      const key = sourceKey(record)
      if (open.has(key)) throw bad(`${at}: more than one pending or held approval of ${describeSource(record.source)} in ${record.repo}`)
      open.add(key)
    }
  })
  return { handoffs: data.handoffs, nextOrder: data.nextOrder }
}

/** Whether two records are exactly the same, field for field. */
export const sameRecord = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * How long a write waits for the lock on `handoffs.json` (`updateHandoffs`), in milliseconds,
 * before it refuses.
 */
export const LOCK_WAIT_MS = 5000
const LOCK_POLL_MS = 5

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** The lock file of `file`: beside it, so that it is on the same volume and in the same folder. */
export const lockPath = (file) => `${file}.lock`

/** What a lock file says of its holder: its process id and the time, or why it cannot say. */
function describeLock(lock) {
  try {
    const { pid, at } = JSON.parse(readFileSync(lock, 'utf8'))
    return `it records process ${pid}, taken ${at}`
  } catch (error) {
    return `what it records cannot be read (${error.message})`
  }
}

/**
 * Takes the exclusive lock on `file`: creates `lockPath(file)` with `wx` (which fails when it
 * exists), holding this process's id and the time. While the file exists, whoever made it, waits, a
 * few milliseconds at a time and synchronously, and checks the deadline on every pass. When
 * `waitMs` has passed and the file is still there, throws, with `phase` set to `lock`, naming the
 * file, who it records, and that the crew deletes it if that process is not running. A lock is
 * never taken over, and only the process that made one deletes it (`updateHandoffs`, in its
 * `finally`). Also throws, with the same `phase`, when the lock cannot be made.
 */
function takeLock(file, waitMs) {
  const lock = lockPath(file)
  mkdirSync(path.dirname(file), { recursive: true })
  const end = Date.now() + waitMs
  for (;;) {
    try {
      const fd = openSync(lock, 'wx')
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
      } catch (error) {
        // This process made the file, so it removes it; nothing else does.
        closeSync(fd)
        rmSync(lock, { force: true })
        error.phase = 'lock'
        throw error
      }
      closeSync(fd)
      return
    } catch (error) {
      if (error.code !== 'EEXIST') {
        error.phase ??= 'lock'
        throw error
      }
    }
    if (Date.now() >= end) {
      const error = new Error(`${lock} is held, and stayed held for ${waitMs / 1000} seconds, so nothing was changed: ${describeLock(lock)}. If that process is not running, delete the file`)
      error.phase = 'lock'
      throw error
    }
    sleepSync(LOCK_POLL_MS)
  }
}

/**
 * The one way a command or the coordinator changes `handoffs.json` (ST-93). Whatever is awaited (a
 * source read, a fetch, a coding run) is awaited first. Then, in one step with no await in it, this
 * takes the exclusive lock (`takeLock`: `handoffs.json.lock`, waiting up to `waitMs`), reads the
 * file afresh and validates it (`readHandoffs`), calls `change(handoffs, nextOrder)` on that fresh
 * copy, writes what it returns (`writeStateFile`, which is synchronous), and releases the lock in a
 * `finally`. `change` is synchronous too, and gives `{ handoffs, nextOrder?, result? }`, the whole
 * new list to write (`nextOrder` is kept unless given), or, to write nothing, `{ result }` or
 * `{ refuse: reason, ... }`. So a change touches only the records it concerns, as they are at the
 * moment of the write, and a record another writer changed during the await is never put back as it
 * was: `change` is where a writer re-checks what its change depends on (that a record is still
 * pending, still holds this admission) and refuses if not. Readers that write nothing (`list`,
 * `show`, `status`, selection's checks) take no lock, as a write replaces the file in one rename.
 *
 * The lock serializes the processes of one OS user, the coordinator and the `steward handoff`
 * commands, which are separate processes. A lock is never taken over: if the lock file is still
 * there after `waitMs`, whoever made it, the call refuses and writes nothing, and the error names
 * the file and the process and time it records, so that the crew can delete it if that process is
 * not running. Only the call that made a lock deletes it.
 *
 * Returns `{ ok: true, result }` or `{ ok: false, reason, ... }` (the rest of what `change` gave).
 * Throws what `readHandoffs` or `writeStateFile` throws, or the refusal of the lock, with `phase`
 * set to `read`, `write` or `lock`; a write that fails leaves the file as it was.
 */
export function updateHandoffs(file, change, { waitMs = LOCK_WAIT_MS } = {}) {
  takeLock(file, waitMs)
  try {
    let current
    try {
      current = readHandoffs(file)
    } catch (error) {
      error.phase = 'read'
      throw error
    }
    const outcome = change(current.handoffs, current.nextOrder)
    if (outcome.refuse !== undefined) {
      const { refuse, ...rest } = outcome
      return { ok: false, reason: refuse, ...rest }
    }
    if (outcome.handoffs === undefined) return { ok: true, result: outcome.result }
    try {
      writeStateFile(file, { handoffs: outcome.handoffs, nextOrder: outcome.nextOrder ?? current.nextOrder })
    } catch (error) {
      error.phase = 'write'
      throw error
    }
    return { ok: true, result: outcome.result }
  } finally {
    rmSync(lockPath(file), { force: true })
  }
}

export const describeSource = (source) => (source.kind === 'file' ? `file ${source.path}` : `Issue #${source.number}`)
const sourceKey = (record) => `${record.repo}\n${record.source.kind}\n${record.source.kind === 'file' ? record.source.path : record.source.number}`

/** Whether `record` and the source `repo`/`source` are one unit. */
const isSource = (record, repo, source) => sourceKey(record) === sourceKey({ repo, source })

/**
 * Reads `source` of `repo` as it stands now, for an approval: the project must be activated, its
 * owned checkout is brought to `origin`'s `main`, and its `unitLinks` there must take the source's
 * kind. Resolves `{ ok: true, text, provenance }`, or `{ ok: false, reason }` with no handoff record written.
 */
async function readSource(repo, source, { homedir, createContext: makeContext }) {
  const projects = await readProjects(projectsPath(homedir))
  if (!projects.some((p) => p.repo === repo)) {
    return { ok: false, reason: `${repo} is not activated: run \`steward project activate <checkout-path>\` for it first.` }
  }
  const owned = ownedCheckoutPath(homedir, repo)
  try {
    await updateOwnedCheckout(owned)
  } catch (error) {
    return { ok: false, reason: `the owned checkout of ${repo} could not be brought to origin's main: ${error.message}` }
  }
  let settings
  try {
    settings = await readSettings(owned)
  } catch (error) {
    return { ok: false, reason: `steward.config.json on ${repo}'s main cannot be read: ${error.message}` }
  }
  if (!settings.unitLinks.includes(source.kind)) {
    return { ok: false, reason: `${repo}'s unitLinks, ${JSON.stringify(settings.unitLinks)}, does not include "${source.kind}", so a ${source.kind} is not a unit there` }
  }
  if (source.kind === 'file') {
    if (!isSafeRelativePath(source.path)) {
      return { ok: false, reason: `${source.path}: give a path relative to the repository, with / between folders and no ".", ".." or empty part` }
    }
    const read = await readUnit({ type: 'file', target: source.path }, { repoDir: owned, base: 'main', ctx: null })
    if (!read.read) return { ok: false, reason: read.reason }
    // ST-85/AC-3: selection and execution read a source here in the coordinator, beside a review.
    const commit = await withCheckoutLock(owned, () => git(owned, ['rev-parse', 'refs/remotes/origin/main']))
    return { ok: true, text: read.text, provenance: { commit } }
  }
  let issue
  try {
    issue = await getIssue(makeContext({ repo }), source.number)
  } catch (error) {
    return { ok: false, reason: `Issue #${source.number} cannot be read: ${error.message}` }
  }
  if (issue.isPullRequest) return { ok: false, reason: `#${source.number} is a pull request, not an Issue` }
  const text = issueText(issue)
  return { ok: true, text, provenance: { number: issue.number, title: issue.title, body: issue.body, fingerprint: fingerprint(text) } }
}

const unknown = (id, handoffs) => {
  const known = handoffs.map((h) => h.id)
  return `${id} is not a handoff. ${known.length === 0 ? 'None is approved yet.' : `The approved ones are ${known.join(', ')}.`} \`steward handoff list\` shows them.`
}

const line = (h) => `${h.id}  ${h.status}  v${h.version}  ${h.repo}  ${describeSource(h.source)}${h.dismissedAt === undefined ? '' : `  dismissed ${h.dismissedAt}`}`

const STATES = { pending: 'queued', admitted: 'running', completed: 'completed', stopped: 'stopped', interrupted: 'stopped', held: 'held' }

/**
 * Where the coding of `h` stands for the crew (ST-93, AC-6): `queued` (pending), `running`
 * (admitted),
 * `completed`, `stopped` (stopped or interrupted) or `held`, and null for a withdrawn handoff.
 */
export const codingState = (h) => STATES[h.status] ?? null

/** Where the work a stop kept is, in words: a worktree, or a branch, in the owned checkout. */
/** Where the work a run kept is, in words, or null when none was kept. */
export const keptWhere = (retained) => (retained === null ? null
  : `${retained.worktree === undefined ? `branch ${retained.branch}` : `worktree ${retained.worktree}${retained.branch === undefined ? '' : ` (branch ${retained.branch})`}`} in ${retained.repoDir}`)

/** What the crew does next about a stopped or interrupted `h`: inspect what its record knows. */
function stoppedAction(h) {
  const { branch, pr, retained } = h.stop
  const kept = keptWhere(retained)
  const leftover = h.status === 'interrupted' ? "; a worktree the run left is listed by `git worktree list` in the project's owned checkout" : ''
  return `Inspect ${branch === null ? `${h.repo}'s branches` : `${branch} on ${h.repo}`}, ${pr === null ? 'and whether a pull request was opened from it' : `pull request #${pr.number}`}`
    + `${kept === null ? '' : `, and the work kept at ${kept}`}${leftover}. It is not coded again automatically, and \`steward handoff add\` refuses its source while it is ${h.status}.`
}

/**
 * What the crew is told of the handoff `h` (ST-93, AC-6), shown by `list` and `show` and, as JSON,
 * by `steward coordinator status`: `{ id, repo, unit, version, status, state, reason, at, branch,
 * headSha, pr, kept, nextAction }`, each of the last seven null when the record does not know it.
 */
export function codingReport(h, evidence = []) {
  const none = { reason: null, at: null, branch: null, headSha: null, pr: null, kept: null, nextAction: null }
  const base = { id: h.id, repo: h.repo, unit: describeSource(h.source), version: h.version, status: h.status, state: codingState(h) }
  if (h.status === 'held') {
    return { ...base, ...none, reason: h.hold?.reason ?? 'its unit changed after it was approved', at: h.hold?.heldAt ?? null, nextAction: reapproveHint(h) }
  }
  if (h.status === 'admitted') {
    const { admission } = h
    const known = evidence.find((e) => e.admissionId === admission?.id)
    if (known !== undefined) {
      // The coordinator could not write how this run ended, and kept what it knew in its own file.
      return {
        ...base, ...none, reason: `ended as ${known.outcome}, but the record of it could not be written`, at: known.at,
        branch: known.branch, headSha: known.headSha, pr: known.pr, kept: known.retained,
        nextAction: `${stoppedAction({ ...h, stop: known })} \`steward coordinator start\` marks it interrupted, with these facts.`,
      }
    }
    return {
      ...base, ...none, reason: admission === undefined ? 'admitted for coding' : `coding under admission ${admission.id}`,
      at: admission?.admittedAt ?? null, branch: admission?.branch ?? null,
      nextAction: 'None while the coordinator runs. If none is running, `steward coordinator start` marks it interrupted; it is not coded again automatically.',
    }
  }
  if (h.status === 'completed') {
    const { completion } = h
    return {
      ...base, ...none, reason: completion === undefined ? 'completed' : `its pull request is open${completion.draft ? ' as a draft' : ''}`,
      at: completion?.at ?? null, branch: completion?.branch ?? null, headSha: completion?.headSha ?? null, pr: completion?.pr ?? null,
      nextAction: completion === undefined ? null : `Pull request #${completion.pr.number} is open; it is reviewed and landed as any other.`,
    }
  }
  if (h.status === 'stopped' || h.status === 'interrupted') {
    const { stop } = h
    return {
      ...base, reason: stop.reason, at: stop.at, branch: stop.branch, headSha: stop.headSha, pr: stop.pr,
      kept: stop.retained, nextAction: stoppedAction(h),
    }
  }
  return { ...base, ...none }
}

/** The lines saying what a `codingReport` knows, as `list`, `show` and `status` give them. */
export function reportLines(r) {
  const kept = keptWhere(r.kept)
  return [
    ...(r.reason === null ? [] : [`${r.state === 'completed' ? 'result' : 'reason'}: ${r.reason}${r.at === null ? '' : ` (${r.at})`}`]),
    ...(r.branch === null ? [] : [`branch: ${r.branch}`]),
    ...(r.pr === null ? [] : [`pull request: #${r.pr.number} ${r.pr.url}`]),
    ...(r.headSha === null ? [] : [`head: ${r.headSha}`]),
    ...(kept === null ? [] : [`work kept: ${kept}`]),
    ...(r.nextAction === null ? [] : [`next: ${r.nextAction}`]),
  ]
}

/** The cause of the fix `fix` of the records, one of `FIX_CAUSES`. */
export const causeOf = (fix) => fix.cause ?? 'review'

/**
 * The fixes of the pull request of `h` (ST-111, ST-114), oldest first, as `steward coordinator
 * status`, `list` and `show` give them: `{ handoffId, repo, unit, pr, round, cause, headSha, at,
 * outcome, newHeadSha, reason, endedAt }`. `outcome` is `running` for a fix with no ending in the
 * record.
 */
export const fixReports = (h) => (h.fixes ?? []).map((f) => ({
  handoffId: h.id, repo: h.repo, unit: describeSource(h.source), pr: f.pr, round: f.round, cause: causeOf(f), headSha: f.headSha, at: f.at,
  outcome: f.outcome ?? 'running', newHeadSha: f.newHeadSha ?? null, reason: f.reason ?? null, endedAt: f.endedAt ?? null,
}))

/** What was wrong at `headSha`, the head a fix with the cause `cause` answers, for the crew to read. */
export const causeText = ({ cause = 'review', headSha }) => `${{ review: 'blocked', checks: 'checks failed', both: 'blocked and checks failed' }[cause]} at head ${headSha}`

/** One fix of `fixReports`, in a line. */
export const fixLine = (r) => `fix: round ${r.round} of pull request #${r.pr.number}, ${causeText(r)}: ${r.outcome}${r.newHeadSha === null ? '' : `, new head ${r.newHeadSha}`}${r.reason === null ? '' : ` (${r.reason})`} (${r.endedAt ?? r.at})`

/** The lines `list` and `show` give under a handoff the coordinator has taken. */
const codingLines = (h, evidence) => [
  ...(['admitted', 'completed', 'stopped', 'interrupted'].includes(h.status) ? reportLines(codingReport(h, evidence)) : []),
  ...fixReports(h).map(fixLine),
]

/** The coordinator's evidence under `homedir`, or `[]` and a note through `out` when unreadable. */
function evidenceOf(homedir, out) {
  try {
    return readEvidence(evidencePath(homedir))
  } catch (error) {
    out(`Note: ${error.message}`)
    return []
  }
}

function parseAdd(args) {
  const values = {}
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    if (!['--repo', '--file', '--issue'].includes(flag) || i + 1 >= args.length || flag in values) return null
    values[flag] = args[i + 1]
  }
  if (!('--repo' in values) || ('--file' in values) === ('--issue' in values)) return null
  return values
}

async function add(args, ctx) {
  const { homedir, out, err } = ctx
  const values = parseAdd(args)
  if (values === null) return null
  const repo = values['--repo']
  if (!REPO_RE.test(repo)) {
    err(`${repo}: give the repository as owner/name, as \`steward project list\` shows it. Nothing was recorded.`)
    return 1
  }
  let source
  if ('--file' in values) {
    source = { kind: 'file', path: values['--file'] }
  } else if (/^[1-9][0-9]*$/.test(values['--issue']) && Number.isSafeInteger(Number(values['--issue']))) {
    source = { kind: 'issue', number: Number(values['--issue']) }
  } else {
    err(`${values['--issue']}: give the Issue as its number. Nothing was recorded.`)
    return 1
  }

  const file = handoffsPath(homedir)
  const { handoffs } = readHandoffs(file)
  const existing = handoffs.find((h) => isSource(h, repo, source) && h.status !== 'withdrawn')
  if (existing !== undefined && !OPEN_STATUSES.includes(existing.status)) {
    err(`${describeSource(source)} of ${repo} is already ${existing.status} as ${existing.id}. A new request after a coder has taken it needs the crew's handling. Nothing was recorded.`)
    return 1
  }
  const read = await readSource(repo, source, ctx)
  if (!read.ok) {
    err(`Not approved: ${read.reason}. Nothing was recorded.`)
    return 1
  }
  if (existing !== undefined) {
    if (sameContent(existing, read)) {
      out(`${existing.id} already approves this ${describeSource(source)} of ${repo} at this text (${existing.status}, version ${existing.version}). Nothing was changed.`)
      return 0
    }
    err(`${describeSource(source)} of ${repo} is already approved as ${existing.id}, at different text. \`steward handoff reapprove ${existing.id}\` approves its new text. Nothing was recorded.`)
    return 1
  }
  // The source read took time: the records are read again, and the new record is added to them as
  // they are now.
  const added = updateHandoffs(file, (current, next) => {
    const meanwhile = current.find((h) => isSource(h, repo, source) && h.status !== 'withdrawn')
    if (meanwhile !== undefined) return { refuse: `${describeSource(source)} of ${repo} was approved as ${meanwhile.id} while its source was read` }
    const created = {
      id: `H-${next}`,
      order: next,
      repo,
      source,
      status: 'pending',
      version: 1,
      approvedAt: ctx.now().toISOString(),
      text: read.text,
      provenance: read.provenance,
      history: [],
    }
    return { handoffs: [...current, created], nextOrder: next + 1, result: created }
  })
  if (!added.ok) {
    err(`Not approved: ${added.reason}. Nothing was recorded.`)
    return 1
  }
  const record = added.result
  out(`Approved ${record.id}: ${describeSource(source)} of ${repo}, pending (order ${record.order}, version 1).`)
  out(source.kind === 'file' ? `  read at main ${record.provenance.commit}` : `  Issue #${source.number}, fingerprint ${record.provenance.fingerprint}`)
  out(`  record: ${file}`)
  out('Nothing was started: this approval is all that was done.')
  return 0
}

/**
 * Whether what `read` found (from `readSource`) is exactly what `h` approved, with nothing trimmed
 * or normalised on either side: a file's text as Git gives it, and an Issue's title and body as
 * GitHub gives them (its `text` trims trailing whitespace, so a change there alone is not seen in it).
 */
const sameContent = (h, read) => read.text === h.text
  && (h.source.kind === 'file' || (read.provenance.title === h.provenance.title && read.provenance.body === h.provenance.body))

/**
 * Whether the pending handoff `h` could be selected now, by reading its source as it stands:
 * `{ eligible: true }`; `{ eligible: false, changed: true, reason }` when the source was read and
 * its text is not the approved text (selection holds it); or `{ eligible: false, changed: false,
 * reason }` when the source could not be read (the project is not activated, the owned checkout or
 * the source cannot be read, GitHub failed), which changes no handoff record; a later selection that reaches it reads it again.
 * Rejects when the projects file is malformed or cannot be read, so that nothing is selected.
 * Selection, `list` and the execution boundary (`handoff-coder.mjs`, ST-91) all call it; it writes no
 * handoff record.
 */
export async function assess(h, ctx) {
  const read = await readSource(h.repo, h.source, ctx)
  if (!read.ok) return { eligible: false, changed: false, reason: read.reason }
  if (sameContent(h, read)) return { eligible: true }
  const now = h.source.kind === 'file' ? `read at main ${read.provenance.commit.slice(0, 12)}` : 'its title or body now differs'
  return {
    eligible: false,
    changed: true,
    reason: `${describeSource(h.source)} of ${h.repo} no longer has the text approved as version ${h.version} (${now})`,
  }
}

const reapproveHint = (h) => `Run \`steward handoff reapprove ${h.id}\` to approve its present text, or \`steward handoff withdraw ${h.id}\`.`
const retryHint = 'It stays approved; a later selection that reaches it reads it again.'
const heldReason = (h) => `${h.hold?.reason ?? 'its unit changed after it was approved'}. ${reapproveHint(h)}`

/** A handoff passed over, as `selectHandoff` and `list` report it. */
const passedOver = (h, state, reason) => ({ id: h.id, repo: h.repo, source: h.source, order: h.order, state, reason })

/**
 * Selects the next handoff to code (ST-90): the oldest `pending` one, in the order approved across
 * every project, whose activation, source and exact approved text all hold now. `homedir`, `now`
 * and `createContext` are as for `main`. Resolves
 *
 *   { result: 'selected', handoff, version, skipped }   the first eligible record, and its approved
 *       version `{ version, approvedAt, text, provenance }`
 *   { result: 'no-eligible-handoffs', skipped }         when none qualifies. Each pending handoff
 *       is read at most once and the call returns, so a caller decides when to ask again.
 *
 * `skipped` lists, in order, each handoff passed over before the one selected (all of them when none
 * was): `{ id, repo, source, order, state: 'held' | 'unavailable', reason }`. A withdrawn, admitted
 * or completed handoff is not eligible and not listed. Handoffs after the one selected are not read.
 *
 * A source that was read and differs from the approved text makes its handoff `held`, with the
 * reason, written before the next is considered. A held handoff is skipped without reading its
 * source and stays held, whatever the source says later, until `reapprove`. A hold is written to
 * the record as the file has it when the hold is written, and only if that record is unchanged
 * since it was read; otherwise the handoff is passed over as `unavailable`. A source that could not
 * be read leaves its handoff pending and writes no record. Selection reserves nothing: the
 * execution boundary (ST-91) rechecks before its first side effect.
 *
 * Rejects, selecting nothing, when the handoffs file is malformed or cannot be read. The projects
 * file is read when the first pending handoff's source is: if it is malformed or cannot be read
 * then, selection rejects before any hold is written, and with no pending handoff it is not read.
 * It also rejects when a hold cannot be written.
 */
export async function selectHandoff({ homedir = osHomedir(), now = () => new Date(), createContext: makeContext = createContext } = {}) {
  const ctx = { homedir, now, createContext: makeContext }
  const file = handoffsPath(homedir)
  const { handoffs } = readHandoffs(file)
  const skipped = []
  for (const h of [...handoffs]) {
    if (h.status === 'held') {
      skipped.push(passedOver(h, 'held', heldReason(h)))
      continue
    }
    if (h.status !== 'pending') continue
    const verdict = await assess(h, ctx)
    if (verdict.eligible) {
      const { version, approvedAt, text, provenance } = h
      return { result: 'selected', handoff: h, version: { version, approvedAt, text, provenance }, skipped }
    }
    if (!verdict.changed) {
      skipped.push(passedOver(h, 'unavailable', `${verdict.reason}. ${retryHint}`))
      continue
    }
    // The source read took time: the hold goes onto the record as it is now, if unchanged.
    const held = { ...h, status: 'held', hold: { reason: verdict.reason, heldAt: now().toISOString() } }
    const wrote = updateHandoffs(file, (current) => {
      const meanwhile = current.find((x) => x.id === h.id)
      if (meanwhile === undefined || !sameRecord(meanwhile, h)) return { refuse: `${h.id} changed while its source was read` }
      return { handoffs: current.map((x) => (x === meanwhile ? held : x)) }
    })
    skipped.push(wrote.ok ? passedOver(held, 'held', heldReason(held)) : passedOver(h, 'unavailable', `${wrote.reason}, so it was not held. ${retryHint}`))
  }
  return { result: 'no-eligible-handoffs', skipped }
}

async function list(ctx) {
  const { homedir, out } = ctx
  const file = handoffsPath(homedir)
  const { handoffs } = readHandoffs(file)
  if (handoffs.length === 0) {
    out(`No handoff is approved (${file} lists none).`)
    return 0
  }
  out(`Approved handoffs, oldest first (${file}):`)
  const evidence = evidenceOf(homedir, out)
  for (const h of handoffs) {
    out(line(h))
    for (const detail of codingLines(h, evidence)) out(`    ${detail}`)
  }
  // Report only. A pending handoff is read as selection reads it, but no handoff record is written: a changed
  // unit is held by a selection that reaches it, not here, and an unreadable source is never held.
  const attention = []
  for (const h of handoffs) {
    if (h.status === 'held') {
      attention.push(passedOver(h, 'held', heldReason(h)))
    } else if (h.status === 'pending') {
      const verdict = await assess(h, ctx)
      if (verdict.eligible) continue
      attention.push(verdict.changed
        ? passedOver(h, 'changed', `${verdict.reason}; a selection that reaches it holds it if its content still differs. ${reapproveHint(h)}`)
        : passedOver(h, 'unavailable', `${verdict.reason}. ${retryHint}`))
    }
  }
  if (attention.length > 0) {
    out('Not eligible now:')
    const labels = { held: 'held', changed: 'changed', unavailable: 'temporarily ineligible' }
    for (const e of attention) out(`  ${e.id}  ${e.repo}  ${describeSource(e.source)}  position ${e.order}  ${labels[e.state]}: ${e.reason}`)
  }
  return 0
}

async function show(id, { homedir, out, err }) {
  const { handoffs } = readHandoffs(handoffsPath(homedir))
  const h = handoffs.find((x) => x.id === id)
  if (h === undefined) {
    err(unknown(id, handoffs))
    return 1
  }
  out(line(h))
  out(`  order:     ${h.order}`)
  out(`  source:    ${describeSource(h.source)} of ${h.repo}`)
  out(`  version:   ${h.version} (approved ${h.approvedAt})`)
  if (h.dismissedAt !== undefined) out(`  dismissed: ${h.dismissedAt}`)
  out(`  read at:   ${h.source.kind === 'file' ? `main ${h.provenance.commit}` : `Issue #${h.provenance.number}, title ${JSON.stringify(h.provenance.title)}, fingerprint ${h.provenance.fingerprint}`}`)
  out(`  earlier versions: ${h.history.length === 0 ? 'none' : h.history.map((e) => `v${e.version} (${e.approvedAt})`).join(', ')}`)
  for (const detail of codingLines(h, evidenceOf(homedir, out))) out(`  ${detail}`)
  out('  approved text:')
  out('--- begin approved text ---')
  out(h.text)
  out('--- end approved text ---')
  return 0
}

async function reapprove(id, ctx) {
  const { homedir, out, err } = ctx
  const file = handoffsPath(homedir)
  const { handoffs } = readHandoffs(file)
  const h = handoffs.find((x) => x.id === id)
  if (h === undefined) {
    err(unknown(id, handoffs))
    return 1
  }
  if (!OPEN_STATUSES.includes(h.status)) {
    err(`${id} is ${h.status} and is not reapproved: reapproval changes only a pending or held approval, never what a coder was given. Nothing was changed.`)
    return 1
  }
  const read = await readSource(h.repo, h.source, ctx)
  if (!read.ok) {
    err(`Not reapproved: ${read.reason}. Nothing was changed.`)
    return 1
  }
  if (h.status === 'pending' && sameContent(h, read)) {
    out(`${id}: ${describeSource(h.source)} of ${h.repo} still has the approved text (version ${h.version}). Nothing was changed.`)
    return 0
  }
  const { hold: _released, ...kept } = h
  const next = {
    ...kept,
    status: 'pending',
    version: h.version + 1,
    approvedAt: ctx.now().toISOString(),
    text: read.text,
    provenance: read.provenance,
    history: [...h.history, { version: h.version, approvedAt: h.approvedAt, text: h.text, provenance: h.provenance }],
  }
  // The source read took time: the record is read again, and changed only if it is as it was.
  const done = updateHandoffs(file, (current) => {
    const now = current.find((x) => x.id === id)
    if (now === undefined || !sameRecord(now, h)) {
      return { refuse: `${id} changed while its source was read (it is now ${now === undefined ? 'gone' : now.status})` }
    }
    return { handoffs: current.map((x) => (x === now ? next : x)) }
  })
  if (!done.ok) {
    err(`Not reapproved: ${done.reason}. Nothing was changed.`)
    return 1
  }
  out(`Reapproved ${id}: ${describeSource(h.source)} of ${h.repo}, pending at version ${next.version}, in its place (order ${h.order}). Version ${h.version} is kept in its history.`)
  return 0
}

async function dismiss(id, { homedir, out, err, now }) {
  const file = handoffsPath(homedir)
  const done = updateHandoffs(file, (current) => {
    const h = current.find((x) => x.id === id)
    if (h === undefined) return { refuse: unknown(id, current) }
    if (h.dismissedAt !== undefined) return { refuse: `${id} is already dismissed (${h.dismissedAt}). Nothing was changed.` }
    if (!DISMISSIBLE_STATUSES.includes(h.status)) {
      const why = OPEN_STATUSES.includes(h.status) ? ` \`steward handoff withdraw ${id}\` stops it being selected.` : ''
      return { refuse: `${id} is ${h.status} and is not dismissed: only a completed, stopped or interrupted handoff is.${why} Nothing was changed.` }
    }
    return { handoffs: current.map((x) => (x === h ? { ...h, dismissedAt: now().toISOString() } : x)), result: h }
  })
  if (!done.ok) {
    err(done.reason)
    return 1
  }
  const h = done.result
  out(`Dismissed ${id} (${h.status}): ${describeSource(h.source)} of ${h.repo}. \`steward coordinator status\` no longer lists it; \`steward handoff list\` and \`show\` still do. Nothing else was changed.`)
  return 0
}

async function withdraw(id, { homedir, out, err }) {
  const file = handoffsPath(homedir)
  const done = updateHandoffs(file, (current) => {
    const h = current.find((x) => x.id === id)
    if (h === undefined) return { refuse: unknown(id, current), code: 1 }
    if (h.status === 'withdrawn') return { refuse: `${id} is already withdrawn. Nothing was changed.`, code: 0 }
    if (!OPEN_STATUSES.includes(h.status)) {
      return { refuse: `${id} is ${h.status}: a coder has taken it, and this command cannot cancel or withdraw it. Nothing was changed.`, code: 1 }
    }
    return { handoffs: current.map((x) => (x === h ? { ...h, status: 'withdrawn' } : x)) }
  })
  if (!done.ok) {
    ;(done.code === 0 ? out : err)(done.reason)
    return done.code
  }
  out(`Withdrew ${id}: it will not be selected for coding, and its text and history are kept in ${file}.`)
  return 0
}

/**
 * Runs `steward handoff <argv>` and returns its exit code. `homedir`, the output, the clock (`now`)
 * and `createContext` (the GitHub context an Issue is read through; only tests pass one, to stand
 * in for GitHub) are injectable.
 */
export async function main(argv, { homedir = osHomedir(), out = console.log, err = console.error, now = () => new Date(), createContext: makeContext = createContext } = {}) {
  const [command, ...rest] = argv
  const ctx = { homedir, out, err, now, createContext: makeContext }
  try {
    let code = null
    if (command === 'add') code = await add(rest, ctx)
    else if (command === 'list' && rest.length === 0) code = await list(ctx)
    else if (command === 'show' && rest.length === 1) code = await show(rest[0], ctx)
    else if (command === 'reapprove' && rest.length === 1) code = await reapprove(rest[0], ctx)
    else if (command === 'withdraw' && rest.length === 1) code = await withdraw(rest[0], ctx)
    else if (command === 'dismiss' && rest.length === 1) code = await dismiss(rest[0], ctx)
    if (code !== null) return code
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
