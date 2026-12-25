#!/usr/bin/env node
/**
 * Takes the next ready story from the queue to an open pull request (OQ-70):
 * pick it, create its branch and a dedicated worktree from the current
 * `origin/main`, spawn the coder there, push the branch it committed, and open
 * the pull request from the block the coder emitted.
 *
 * It joins existing modules and reimplements none of them: `queue.mjs` decides
 * which story, `spawn.mjs` runs the session (building the prompt, environment
 * and allowlist through `invocation.mjs`, so `coderEnv` and `coderAllowedTools`
 * are never restated here), `github.mjs` opens the pull request.
 *
 * Each of `dispatchCoder` and `retryStory` reads the plan's usage before it
 * starts a session (`usage.mjs`, ST-31), and starts none when either window is
 * at or over the coder's limit in the settings (`over-usage`), or when the usage
 * cannot be read (`usage-unknown`). Unless the crew named a choice (`--choice`), they then try the
 * other choices at least as strong as the story's, and start the first whose tool's usage is
 * readable and under the limit (ST-35, `choices.mjs`). A coder session already running is never
 * stopped.
 *
 * It sets no commit status and triggers no workflow: `review-gate.yml` sets
 * `review/agent` pending when the pull request opens, and opening it is
 * therefore sufficient.
 *
 * An edit the coder's tool refused, which the coder emitted as a diff, is reported,
 * never applied (OQ-70/AC-7b, ST-108). This module reads the prompt template from the
 * dispatcher's own checkout and writes nothing outside its scratch directory
 * and the git worktree machinery.
 *
 * The coder commits and the dispatcher pushes (OQ-84): `pushBranch` runs after a
 * session that ended `completed`, so the session needs no write access to the
 * remote. A coder run through the Codex CLI (ST-15) cannot commit under its sandbox, so the
 * dispatcher commits what a completed Codex session left (`commitSessionWork`), with git's hooks
 * off and with the commit message the session supplied, and then pushes the same way. Every steward
 * commit, that one and the claim's, is made as the git identity of the checkout the run works in,
 * read once before anything is claimed (`readGitIdentity`, ST-99). Every result returned after a
 * session has run carries that session's output under `session`.
 *
 * Every way this can stop short is a distinct `status` on the result, and each
 * leaves a state someone can see: a pushed branch with no pull request, a local
 * branch holding the coder's commits, or nothing at all. It never opens a pull request with a description the coder
 * did not write. The pull request's body ends with a `Coder:` line steward writes, naming the choices
 * that ran on it (ST-35/AC-7).
 *
 * Usage:
 *   node scripts/dispatch/coder.mjs [OQ-<n>] [--repo owner/name] [--choice <name>]
 *   node scripts/dispatch/coder.mjs retry OQ-<n> --pr <number> --findings-file <path> --source review|ci --round <n> --remaining <n> [--repo owner/name] [--choice <name>]
 *
 * `--choice <name>` runs the coder on that key of `roles.coder.available` for this run (ST-35/AC-1).
 * It is final: it runs instead of the story's choice and the default, whatever its `strength`, and
 * when its tool's usage is over the limit or unreadable the run stops, with no other choice taken.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { coderLineNames, firstWithUsage, withCoderLine } from './choices.mjs'
import { withCheckoutLock } from './checkout-lock.mjs'
import { readCodexUsage, spawnCodexCoder } from './codex.mjs'
import { coderEnv } from './coder-env.mjs'
import { buildGetPullRequestState, createContext, createPullRequest, parsePullRequestState, replacePullRequest } from './github.mjs'
import { installDependencies } from './install.mjs'
import { buildInvocation, RETRY_SOURCES } from './invocation.mjs'
import { coderChoice, readUserConfig } from './user-config.mjs'
import { buildStory, deriveStatus, dispatchable, isStoryFilename, orderStories, parseFrontmatter } from './queue.mjs'
import { readSettings } from './settings.mjs'
import { readStoryPrefix } from './story-prefix.mjs'
import { spawnSession } from './spawn.mjs'
import { readUsage } from './usage.mjs'

const execFileAsync = promisify(execFile)

const DISPATCH_DIR = path.dirname(fileURLToPath(import.meta.url))
// The engine root: where this module and its prompt live, found from its own
// location (OQ-123). Not the project -- see `repoDir` below.
const ENGINE_ROOT = path.resolve(DISPATCH_DIR, '..', '..')
const CODER_PROMPT = path.join(ENGINE_ROOT, '.claude', 'prompts', 'coder.md')

export const REMOTE = 'origin'
export const BASE = 'main'
// ST-15/AC-6: git's hooks off for one command. The null device is a folder with no hooks in it.
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'
const HOOKS_OFF = ['-c', `core.hooksPath=${NULL_DEVICE}`]

/** ST-85/AC-3: no two calls on one repository run at once, from its checkout or a worktree of it. */
export async function git(cwd, args, { env } = {}) {
  const { stdout } = await withCheckoutLock(cwd, () => execFileAsync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd,
    ...(env !== undefined && { env: { ...process.env, ...env } }),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  }))
  return stdout
}

/** Like `git`, but a non-zero exit is `null` rather than a throw. */
export async function gitOrNull(cwd, args) {
  try {
    return await git(cwd, args)
  } catch {
    return null
  }
}

/**
 * The queue as it stands at `ref`, built with `queue.mjs`'s own parsing,
 * status derivation and ordering. Only regular files count (`loadQueue` skips
 * anything else, so a symlink named like a story is not one here either).
 * `prefix` is the project's story-id prefix (OQ-126).
 */
async function loadQueueAt(repoDir, ref, prefix) {
  const listing = await git(repoDir, ['ls-tree', ref, 'stories/', 'stories/done/'])
  const built = []
  for (const line of listing.split(/\r?\n/)) {
    const m = line.match(/^(\d+) blob [0-9a-f]+\t(stories\/(?:done\/)?([^/]+))$/)
    if (!m || !m[1].startsWith('100') || !isStoryFilename(m[3], prefix)) continue
    built.push(buildStory(m[2], await git(repoDir, ['show', `${ref}:${m[2]}`]), m[2].startsWith('stories/done/'), prefix))
  }
  const doneIds = new Set(built.filter((story) => story.isDone).map((story) => story.id))
  return orderStories(built.map((story) => ({ ...story, ...deriveStatus(story, doneIds) })))
}

/** The branch a story is worked on: `story/` plus its filename without `.md`. */
export function branchFor(storyFilename) {
  return `story/${storyFilename.replace(/\.md$/, '')}`
}

/** The tip of `branch` on the remote, or `null` when it is not there. */
export async function remoteTip(repoDir, branch) {
  const out = await git(repoDir, ['ls-remote', '--heads', REMOTE, `refs/heads/${branch}`])
  const line = out.split(/\r?\n/).find((l) => l.trim() !== '')
  return line ? line.split(/\s+/)[0] : null
}

/**
 * Finds an edit the coder proposed in its PR body because its tool refused it (coder.md's
 * `### Proposed edit` heading, ST-108) and names every file its diff touches, whatever its
 * path. Reads text only; the paths come from the coder's own output and are reported, never used.
 */
export function findProposedEdit(body) {
  const lines = body.split(/\r?\n/)
  const at = lines.findIndex((line) => /^#{2,4}\s+Proposed edit\s*$/i.test(line))
  if (at === -1) return null
  const files = new Set()
  // The lines of a hunk still to come, counted from its `@@` line: they are content, not headers.
  let [oldLeft, newLeft] = [0, 0]
  for (const line of lines.slice(at + 1)) {
    if (/^#{1,3}\s/.test(line)) break
    if ((oldLeft > 0 || newLeft > 0) && /^(?:[ +\-\\]|$)/.test(line)) {
      if (line[0] !== '+' && line[0] !== '\\') oldLeft--
      if (line[0] !== '-' && line[0] !== '\\') newLeft--
      continue
    }
    const hunk = line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/)
    if (hunk) {
      ;[oldLeft, newLeft] = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)]
      continue
    }
    ;[oldLeft, newLeft] = [0, 0]
    for (const file of diffLinePaths(line)) files.add(file)
  }
  return { pending: true, files: [...files] }
}

/**
 * The paths one line of a unified diff names, as `git apply` reads them by default: the whole rest
 * of a `---` or `+++` line (up to a tab, which `diff -u` puts before a timestamp) less its first
 * component, `a/`, `b/` or any other, the whole rest of a `rename from`/`to` or `copy from`/`to`
 * line, and both paths of a `diff --git` line, likewise less their first component, so that a
 * patch with no other line naming its file, a mode change or a binary patch, still names it. Each
 * is unquoted when git quoted it. An unquoted `diff --git` line whose sides differ and that has
 * more than one space cannot be split; git writes `rename` or `copy` lines for such a patch, and
 * those name its paths. `/dev/null` is no path. `findProposedEdit` never passes it a line of a
 * hunk's body, so a removed line that reads `-- a/x` is not taken for a header.
 */
function diffLinePaths(line) {
  const side = line.match(/^(?:--- |\+\+\+ )(.+)$/)
  if (side) return withoutPrefix([unquotePath(side[1].split('\t')[0])])
  const moved = line.match(/^(?:rename|copy) (?:from|to) (.+)$/)
  if (moved) return [unquotePath(moved[1])]
  const header = line.match(/^diff --git (.+)$/)
  return header ? withoutPrefix(headerSides(header[1]).map(unquotePath)) : []
}

/**
 * `name` less its first component, as `git apply -p1` takes it, or null when it has none. A name
 * git quoted can hold a newline once unquoted, so the rest matches any character.
 */
const stripFirst = (name) => name.match(/^[^/]+\/([\s\S]+)$/)?.[1] ?? null

/** `names` less their first component, leaving out any that has none, `/dev/null` among them. */
const withoutPrefix = (names) => names.map(stripFirst).filter((name) => name !== null)

/** The end of the quoted name that starts at `text[start]`, the index of its closing `"`, or -1. */
function quotedEnd(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') return i
  }
  return -1
}

/**
 * The two names of a `diff --git` line's `rest`, as git wrote them, either quoted, or `[]` when
 * they cannot be told apart.
 */
function headerSides(rest) {
  if (rest.startsWith('"')) {
    const end = quotedEnd(rest, 0)
    return end !== -1 && rest[end + 1] === ' ' ? [rest.slice(0, end + 1), rest.slice(end + 2)] : []
  }
  if (rest.endsWith('"')) {
    for (let at = rest.indexOf(' "'); at !== -1; at = rest.indexOf(' "', at + 1)) {
      if (quotedEnd(rest, at + 1) === rest.length - 1) return [rest.slice(0, at), rest.slice(at + 1)]
    }
    return []
  }
  const spaces = [...rest.matchAll(/ /g)].map((m) => m.index)
  for (const at of spaces) {
    const [left, right] = [rest.slice(0, at), rest.slice(at + 1)]
    if (stripFirst(left) !== null && stripFirst(left) === stripFirst(right)) return [left, right]
  }
  return spaces.length === 1 ? [rest.slice(0, spaces[0]), rest.slice(spaces[0] + 1)] : []
}

/** `text` as git wrote it, with git's C-style quoting (`"a/\\303\\251.md"`) undone. */
function unquotePath(text) {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"'))) return text
  const bytes = []
  const escapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }
  const inner = Buffer.from(text.slice(1, -1), 'utf8')
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== 92) { bytes.push(inner[i]); continue }
    const next = String.fromCharCode(inner[i + 1])
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(inner.subarray(i + 1, i + 4).toString('latin1'), 8))
      i += 3
    } else {
      bytes.push(escapes[next] ?? inner[i + 1])
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/** Throws unless `branch` is a plain name: no refspec, no option, and never `main`. */
function assertPlainBranch(branch, fnName) {
  if (typeof branch !== 'string' || !BRANCH_NAME.test(branch) || branch.includes('..')) {
    throw new Error(`${fnName} requires a plain branch name, got ${JSON.stringify(branch)}`)
  }
  if (branch === BASE || branch === `refs/heads/${BASE}`) throw new Error(`${fnName} refuses ${BASE}`)
}

/**
 * The arguments of the one push the dispatcher makes for a finished branch:
 * `git push origin <branch>`. The branch must be a plain name, which is what
 * keeps a forced form (a `+` refspec or an option), a refspec (`a:b`) or
 * `main` from being constructible.
 */
export function pushArgs(branch) {
  assertPlainBranch(branch, 'pushArgs')
  return ['push', REMOTE, branch]
}

/**
 * The arguments of the claim push (AC-1): `git push
 * --force-with-lease=refs/heads/<branch>: origin <branch>`. The empty
 * expected value after the colon means "must not already exist" (git's
 * `git-push` documentation, `--force-with-lease`), so this can only create a
 * branch, never overwrite one -- a second claim of the same name is refused.
 * Takes the same plain-name-only branch as `pushArgs`.
 */
export function claimPushArgs(branch) {
  assertPlainBranch(branch, 'claimPushArgs')
  return ['push', `--force-with-lease=refs/heads/${branch}:`, REMOTE, branch]
}

/** OQ-112's AC-2: a claim older than this is stuck rather than a dispatch still running. */
export const STUCK_AFTER_MS = 2 * 60 * 60 * 1000

// The subject the claim commit above is made with: `Claim <OQ-n> on <label> at <ISO time>`.
const CLAIM_SUBJECT_GREP = '^Claim [A-Za-z0-9-]+ on '

/**
 * The age, in milliseconds, of `branch`'s claim commit on `origin` (OQ-112's
 * AC-2): the commit on the branch, not on `origin/main`, with a subject
 * beginning `Claim <OQ-n> on ` -- the commit `dispatchCoder` makes above.
 * Fetches `branch` and `main` fresh from `origin` first, so a stale local
 * tracking ref cannot report a wrong age. `null` when the branch has no such
 * commit (an unclaimed branch, or one made before OQ-110). `now` is
 * overridable so a test can check the boundary deterministically.
 */
export async function claimAgeMs(repoDir, branch, now = Date.now()) {
  await git(repoDir, ['fetch', REMOTE, `+refs/heads/${BASE}:refs/remotes/${REMOTE}/${BASE}`, `+refs/heads/${branch}:refs/remotes/${REMOTE}/${branch}`])
  const out = await git(repoDir, [
    'log', `refs/remotes/${REMOTE}/${branch}`, '--not', `refs/remotes/${REMOTE}/${BASE}`,
    '-E', `--grep=${CLAIM_SUBJECT_GREP}`, '--format=%ct',
  ])
  const lines = out.split(/\r?\n/).filter((line) => line !== '')
  if (lines.length === 0) return null
  // Oldest match (git log lists newest first) is the claim itself.
  return now - Number(lines[lines.length - 1]) * 1000
}

export const MACHINE_LABEL_RE = /^[A-Za-z0-9._-]{1,32}$/

/** The variable that names the machine in a claim commit. */
export const MACHINE_LABEL_VARIABLE = 'STEWARD_MACHINE_LABEL'
// The name the label was read from before `STEWARD_MACHINE_LABEL`; still read, as its fallback.
const LEGACY_MACHINE_LABEL_VARIABLE = 'TW_MACHINE_LABEL'

/**
 * The variable the machine's label is read from and its value, or `null` when it is set in
 * neither: `STEWARD_MACHINE_LABEL`, else the legacy variable named above only when
 * `STEWARD_MACHINE_LABEL` is unset or empty. A set value is returned as it is, matching
 * `MACHINE_LABEL_RE` or not.
 */
function machineLabelSetting(env) {
  for (const name of [MACHINE_LABEL_VARIABLE, LEGACY_MACHINE_LABEL_VARIABLE]) {
    if (env[name] !== undefined && env[name] !== '') return { name, value: env[name] }
  }
  return null
}

/**
 * The machine's label for a claim commit (AC-8): never the hostname, since
 * the repository is public. Reads it from `env` (`machineLabelSetting`): set in
 * neither variable is `'unlabelled'`, a value matching `MACHINE_LABEL_RE` is used as is,
 * and anything else is refused by returning `null` -- the caller turns that
 * into `bad-machine-label` before anything is claimed, installed or spawned.
 */
export function machineLabel(env) {
  const setting = machineLabelSetting(env)
  if (setting === null) return 'unlabelled'
  return MACHINE_LABEL_RE.test(setting.value) ? setting.value : null
}

/** The `reason` of `bad-machine-label`: names the variable the refused value was read from. */
export function badMachineLabelReason(env) {
  const { name, value } = machineLabelSetting(env) ?? { name: MACHINE_LABEL_VARIABLE, value: undefined }
  return `${name} ${JSON.stringify(value)} does not match ${MACHINE_LABEL_RE}`
}

/**
 * The git identity steward commits as in the run (ST-99/AC-1): `user.name` and `user.email` as
 * `git config --get` resolves them in `cwd`, the checkout the run works in. Read once, before
 * anything is claimed, and handed to every commit the run makes (`claimBranch`,
 * `commitSessionWork`), so none depends on what is configured when it runs. Resolves
 * `{ identity }` (`{ name, email, env }`, `env` being the four `GIT_AUTHOR_*` and `GIT_COMMITTER_*`
 * variables every steward commit is run with, so no `author.*` or `committer.*` setting and no inherited
 * variable can change who it is by), or `{ refusal }`, the
 * `no-git-identity` result's `status`, `missing` (the unset or empty keys) and `reason`.
 */
export async function readGitIdentity(cwd) {
  const values = {}
  for (const key of ['user.name', 'user.email']) {
    values[key] = ((await gitOrNull(cwd, ['config', '--get', key])) ?? '').trim()
  }
  const missing = Object.keys(values).filter((key) => values[key] === '')
  if (missing.length > 0) {
    return {
      refusal: {
        status: 'no-git-identity', missing,
        reason: `git config ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set in ${cwd}, so steward has no identity to commit as`,
      },
    }
  }
  const name = values['user.name']
  const email = values['user.email']
  // The environment of a commit, which outranks `author.*`, `committer.*` and `user.*` in every config
  // file, and replaces any `GIT_AUTHOR_*` or `GIT_COMMITTER_*` the process inherited.
  const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }
  return { identity: { name, email, env } }
}

/** Throws unless `identity` is what `readGitIdentity` resolves: a commit never falls back to ambient config. */
function assertIdentity(identity, fnName) {
  if (typeof identity?.env?.GIT_COMMITTER_EMAIL !== 'string' || identity.env.GIT_COMMITTER_EMAIL === '') throw new Error(`${fnName} requires the identity readGitIdentity resolved`)
}

/** The paths `git status --porcelain -z` reports as changed, each once; an original path it lists after a move is not one. */
function statusPaths(porcelainZ) {
  const entries = porcelainZ.split('\0').filter((e) => e !== '')
  const changes = []
  for (let i = 0; i < entries.length; i++) {
    changes.push(entries[i].slice(3))
    if (/[RC]/.test(entries[i].slice(0, 2))) i++ // the next entry is the original path, not a change
  }
  return changes
}

/**
 * Pushes `branch` from the worktree `cwd`, and only when it holds a commit
 * beyond `baseSha` and nothing else was left uncommitted, whatever paths its commits change
 * (ST-108: a change to a protected path lands only by hand, ST-106). Never commits (a Codex
 * session's work is committed by `commitSessionWork`, which the callers run first; it is the
 * dispatcher's, not `pushBranch`'s) and never forces. `dispatchCoder` and the retry path share it.
 * With `hooksOff` (a Codex session, ST-15/AC-6) the push runs with git's hooks off.
 *
 * Resolves `{ status: 'pushed', headSha }`, or a status that means
 * nothing was pushed: `nothing-committed` and `uncommitted-changes` (each with
 * `paths`, the uncommitted changes, empty when there are none), `push-failed` (with git's error
 * as `reason`).
 */
export async function pushBranch({ cwd, branch, baseSha, hooksOff = false }) {
  const args = pushArgs(branch)
  const ahead = Number((await git(cwd, ['rev-list', '--count', `${baseSha}..refs/heads/${branch}`])).trim())
  const changes = statusPaths(await git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']))
  if (ahead === 0) {
    // No commit wins over uncommitted changes, but the paths are still named:
    // the worktree is removed after this, so the result is their only record.
    const left = changes.length > 0 ? `; uncommitted changes: ${changes.join(', ')}` : ''
    return { status: 'nothing-committed', paths: changes, reason: `${branch} has no commit beyond ${BASE}${left}` }
  }
  if (changes.length > 0) {
    return {
      status: 'uncommitted-changes',
      paths: changes,
      reason: `the worktree has uncommitted changes: ${changes.join(', ')}`,
    }
  }
  try {
    await git(cwd, [...(hooksOff ? HOOKS_OFF : []), ...args])
  } catch (error) {
    const reason = String(error.stderr ?? '').trim() || error.message
    return { status: 'push-failed', reason }
  }
  const headSha = (await git(cwd, ['rev-parse', `refs/heads/${branch}`])).trim()
  return { status: 'pushed', headSha }
}

/**
 * Commits what a completed Codex session left in the worktree `cwd` (ST-15/AC-5): new, changed,
 * deleted and moved files, untracked ones included. The commit is made as `identity`
 * (`readGitIdentity`, read before the run claimed anything), runs with git's hooks off and
 * `--no-verify` (ST-15/AC-6), and its message is the coder's own, `message`, exactly as the coder
 * wrote it (`--cleanup=verbatim`), which steward neither adds to nor removes from: any attribution in
 * it is the coder's. Without a `message` the subject is `title`, else `<storyId>: the coder's
 * work`. Resolves `{ committed: false }` when the worktree holds nothing to commit, else
 * `{ committed: true, subject, message }`, `subject` being the message's first line.
 */
export async function commitSessionWork({ cwd, storyId, title, message, identity }) {
  assertIdentity(identity, 'commitSessionWork')
  const changes = statusPaths(await git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']))
  if (changes.length === 0) return { committed: false }
  await git(cwd, [...HOOKS_OFF, 'add', '-A', '--', '.'])
  const staged = await git(cwd, ['diff', '--cached', '--name-only'])
  if (staged.trim() === '') return { committed: false }
  const supplied = typeof message === 'string' && message.trim() !== ''
  const subject = typeof title === 'string' && title.trim() !== '' ? title.trim() : `${storyId}: the coder's work`
  const text = supplied ? message : subject
  await git(cwd, [...HOOKS_OFF, 'commit', '--no-verify', '--cleanup=verbatim', '-q', '-m', text], { env: identity.env })
  return { committed: true, subject: text.split(/\r?\n/)[0], message: text }
}

/** The title of a parsed PR block, else `null`. */
export const titleOf = (block) => (block?.status === 'parsed' ? block.title : null)

/** The commit message a parsed PR block carries (`## Commit message`), else `null`. */
export const commitMessageOf = (block) => (block?.status === 'parsed' ? block.commitMessage : null)

/**
 * Starts one coder session and resolves `spawnSession`'s result shape. A choice whose tool is
 * `"claude"` runs through `spawnSession` with `sessionOptions` as ever. One whose tool is `"codex"`
 * (ST-15/AC-4) runs through `codexSession` (`spawnCodexCoder`), with `tools.codex.executable` and
 * `windowsSandbox`, the choice's model and effort, `timeoutMs` and `stallMs` from `sessionOptions`
 * when given, and the prompt `buildInvocation` renders, which on a retry includes `retrySection`.
 */
export function startCoderSession({ choice, machine, sessionOptions, codexSession, scratch, ...invocation }) {
  if (choice.tool !== 'codex') {
    return spawnSession({ ...sessionOptions, ...invocation, role: 'coder', model: choice.model, effort: choice.effort })
  }
  const { prompt } = buildInvocation({ ...invocation, role: 'coder', model: choice.model, effort: choice.effort })
  const { timeoutMs, stallMs } = sessionOptions
  const { executable, windowsSandbox } = machine.tools.codex
  return codexSession({
    executable, windowsSandbox, cwd: invocation.cwd, model: choice.model, effort: choice.effort, prompt,
    baseEnv: invocation.baseEnv, emptyGhConfigDir: invocation.emptyGhConfigDir, scratch,
    ...(timeoutMs !== undefined && { timeoutMs }), ...(stallMs !== undefined && { stallMs }),
  })
}

/** The parts of a session's JSON envelope the dispatcher keeps in its result. */
export function sessionSummary(classification, output) {
  return {
    outcome: classification.outcome,
    report: typeof output?.result === 'string' ? output.result : null,
    costUsd: output?.total_cost_usd ?? null,
    turns: output?.num_turns ?? null,
    refused: (output?.permission_denials ?? []).map((d) => ({
      tool: d.tool_name,
      command: typeof d.tool_input?.command === 'string' ? d.tool_input.command : JSON.stringify(d.tool_input ?? null),
    })),
  }
}

/** Removes the worktree, then the local branch when doing so loses nothing. */
export async function cleanUp({ repoDir, tree, branch, baseSha, worktreeAdded }) {
  if (worktreeAdded) await git(repoDir, ['worktree', 'remove', '--force', tree]).catch(() => {})
  const tip = (await gitOrNull(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]))?.trim()
  if (!tip) return
  const pushed = await remoteTip(repoDir, branch).catch(() => null)
  // Unpushed commits are the only copy of the coder's work; keep them.
  if (tip === baseSha || tip === pushed) await git(repoDir, ['branch', '-D', branch]).catch(() => {})
}

/**
 * The claim (ST-91 shares it with the story coder): makes the worktree `tree` on the new branch
 * `branch` from `mainSha`, makes the empty claim commit `Claim <unitId> on <label> at <time>` in
 * it, and pushes it with `claimPushArgs`, which can only create the branch on the remote. It
 * records in `state` (`{ worktreeAdded, baseSha }`) what a cleanup needs, as it goes, so that a
 * step that throws still leaves the worktree known. Resolves `null` when the claim is on the
 * remote, and `baseSha` is the claim commit; else `{ status, reason }`: `branch-exists` (the
 * remote has the branch, which a race can cause) or `claim-failed`. The claim commit is made as
 * `identity` (`readGitIdentity`) and carries no attribution: no agent authored it.
 */
export async function claimBranch(state, { repoDir, tree, branch, mainSha, unitId, label, identity }) {
  assertIdentity(identity, 'claimBranch')
  // `--no-track`: a branch made from `origin/main` otherwise tracks it, and a
  // bare `git push` on it would aim at `main` (AC-2).
  await git(repoDir, ['worktree', 'add', '--no-track', '-b', branch, tree, mainSha])
  state.worktreeAdded = true
  // The identity was read once, before this run claimed anything, and is set in this command's
  // environment, so the claim commit does not depend on what is configured when it is made.
  await git(tree, [
    'commit', '--allow-empty', '-m', `Claim ${unitId} on ${label} at ${new Date().toISOString()}`,
  ], { env: identity.env })
  state.baseSha = (await git(tree, ['rev-parse', 'HEAD'])).trim()
  try {
    await git(tree, claimPushArgs(branch))
  } catch (error) {
    if (await remoteTip(repoDir, branch)) return { status: 'branch-exists', reason: `${branch} already exists on ${REMOTE}` }
    return { status: 'claim-failed', reason: String(error.stderr ?? '').trim() || error.message }
  }
  return null
}

/**
 * Runs the coder half for the next ready story.
 *
 *   ctx            a `github.mjs` context (`createContext`)
 *   repoDir        the project root: its object store supplies the queue and
 *                  the worktree, both taken from the freshly fetched
 *                  `origin/main`, never from its working tree. Also where
 *                  `steward.config.json` is read from. Defaults to the
 *                  current working directory
 *   install        `({ cwd, env, setup })`, run in the worktree before the coder starts;
 *                  defaults to `install.mjs`, which runs the project's `setup` setting (read
 *                  from `repoDir`'s `steward.config.json`) within its time limit. It gets the
 *                  coder's own environment (`coderEnv`)
 *   storyId        run this story instead of the head of the queue. It must
 *                  still be `ready`; this is not a second ordering
 *   promptTemplate coder.md's text; defaults to the copy beside this file
 *   baseEnv        the environment to derive the session's from; defaults to
 *                  `process.env`. `coderEnv` narrows it for the session
 *   sessionOptions extra `spawnSession` options (executable, run, timeouts,
 *                  budget)
 *
 * Straight after creating the branch, it makes an empty claim commit naming
 * the machine (`machineLabel`, AC-8) and pushes it to `origin` with
 * `claimPushArgs`, which only ever creates the branch there (AC-1); from then
 * on that commit, not `origin/main`, is the base the dispatch measures
 * "committed beyond" from. A failed claim push spends nothing further
 * (AC-2): `bad-machine-label` and `no-git-identity` (`user.name` or `user.email` unset or empty
 * in `repoDir`, ST-99/AC-1, with `missing` naming them) are refused before the branch is even
 * created, and `claim-failed` or `branch-exists` before the install or the session.
 *
 *   choice         the name of a key of `roles.coder.available` to run instead of the story's
 *                  choice (ST-35/AC-1); `choice-unavailable` when it is none, before the usage
 *                  is read. Final: no other choice is taken, whatever its `strength`
 *   usage          `({ cwd })`, resolving `readUsage`'s result; defaults to
 *                  `readUsage`. Called at most once, in `repoDir`, after the story is
 *                  chosen and before the branch is claimed (ST-31)
 *   codexUsage     `({ executable, cwd })`, resolving `readCodexUsage`'s result, for a choice whose
 *                  tool is `codex` (ST-35/AC-6)
 *   codexSession   `spawnCodexCoder`'s shape of call, for a choice whose tool is `codex`
 *                  (ST-15/AC-4); defaults to `spawnCodexCoder`
 *   userConfig  `()`, resolving the user config; defaults to `readUserConfig`
 *                  on the real environment and home directory. Called once, before the
 *                  usage check (ST-34)
 *
 * Resolves `{ status, ... }`. `opened` carries the pull request. Every other
 * status means none was opened, and `reason` says why. `nothing-ready` is not
 * a failure. `over-usage` (with `window`, `percent`, `limit` and `resetsAt`)
 * and `usage-unknown` carry the story's id and leave nothing behind; they are
 * failures, and the CLI exits 1 for them: a run that was asked for did not
 * happen (`NON_FAILURES` does not list them). So is `choice-unavailable` (ST-34/AC-4), with
 * `storyId` and `choice`: the story's `model:` names no choice in `roles.coder.available`, or the
 * name given as `choice` is none.
 *
 * Without `choice`, the story's choice is tried first, then every other choice in
 * `roles.coder.available`, in the file's order, whose `strength` is at least its own, each tool's
 * usage read at most once (ST-35/AC-6). Every result returned after a session started carries
 * `choice` (`name`, `tool`, `model`, `effort` and `why`: `crew`, `unit`, `default` or `usage`) and,
 * when steward moved off the story's choice, `skipped`: one entry per choice not started, with its
 * `name` and `status` (`over-usage` with `window`, `percent` and `limit`; `usage-unknown` with
 * `reason`). A refusal after every choice was tried carries `skipped` too (ST-35/AC-3). The pull
 * request is opened with the `Coder:` line (ST-35/AC-7).
 */
export async function dispatchCoder({
  ctx, repoDir = process.cwd(), storyId, promptTemplate, baseEnv = process.env, sessionOptions = {},
  install = installDependencies, usage = readUsage, choice: named, codexUsage = readCodexUsage,
  codexSession = spawnCodexCoder,
  userConfig = () => readUserConfig({ env: process.env, homedir: homedir() }),
}) {
  const template = promptTemplate ?? readFileSync(CODER_PROMPT, 'utf8')

  // The queue is read from the tip just fetched, and the worktree is made from
  // that same commit, so the story chosen is the story the coder is handed.
  // Stopgap: the coder reads the story prefix from stories/stories.json. The coder's stories own
  // this and will rework it with the coder's readiness setting.
  const storyPrefix = await readStoryPrefix(repoDir)
  // ST-7: the project's `setup`, read before anything is claimed, made or installed.
  const { setup } = await readSettings(repoDir)
  const machine = await userConfig()
  await git(repoDir, ['fetch', REMOTE, BASE])
  const mainSha = (await git(repoDir, ['rev-parse', `${REMOTE}/${BASE}`])).trim()
  const queue = await loadQueueAt(repoDir, mainSha, storyPrefix)
  let chosen
  if (storyId) {
    chosen = queue.find((s) => s.id === storyId)
    if (!chosen) throw new Error(`${storyId} is not in the queue`)
    if (chosen.status !== 'ready') {
      return { status: 'not-ready', storyId, reason: `${storyId} is ${chosen.status}, not ready` }
    }
  } else {
    chosen = dispatchable(queue)[0]
    if (!chosen) return { status: 'nothing-ready', reason: 'no story in the queue is ready' }
  }

  const filename = path.basename(chosen.filePath)
  const storyPath = `stories/${filename}`
  const branch = branchFor(filename)

  if (await gitOrNull(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    return { status: 'branch-exists', branch, reason: `${branch} already exists locally` }
  }
  // An existing remote branch would make "it is on the remote" (AC-4) no evidence.
  if (await remoteTip(repoDir, branch)) {
    return { status: 'branch-exists', branch, reason: `${branch} already exists on ${REMOTE}` }
  }

  // AC-8: a bad label is refused before anything is claimed, installed or spawned.
  const label = machineLabel(baseEnv)
  if (label === null) {
    return { status: 'bad-machine-label', storyId: chosen.id, branch, reason: badMachineLabelReason(baseEnv) }
  }

  // ST-99/AC-1: the identity steward commits as, read once here, before anything is claimed.
  const who = await readGitIdentity(repoDir)
  if (who.refusal) return { ...who.refusal, storyId: chosen.id, branch }
  const { identity } = who

  // ST-34/AC-4: the story's choice, before the usage is read or anything is claimed.
  const first = await storyChoiceAt({ repoDir, ref: mainSha, filename, storyId: chosen.id, machine, named })
  if (first.refusal) return first.refusal

  // ST-31/AC-4, ST-35/AC-6: before the branch is claimed, worktree-made or anything installed.
  const picked = await pickCoderChoice({
    machine, first, named, usage, codexUsage, cwd: repoDir, storyId: chosen.id,
  })
  if (picked.refusal) return picked.refusal
  const { choice, ran } = picked

  const scratch = await mkdtemp(path.join(tmpdir(), 'steward-coder-'))
  const tree = path.join(scratch, 'tree')
  // `baseSha` becomes the claim commit's sha once it is made (AC-3): from then on it is the base
  // `pushBranch` and `cleanUp` measure "committed beyond" from, not `origin/main`.
  const claim = { worktreeAdded: false, baseSha: mainSha }
  try {
    // AC-1: the claim commit and its push, before the install or the coder
    // session spend anything. A failed push means either a race (someone else's
    // claim beat us to `origin`) or a genuine push failure (AC-2); either way
    // nothing below this is installed or spawned, and `cleanUp` below removes
    // the local branch and worktree since their tip is still this claim.
    const refused = await claimBranch(claim, { repoDir, tree, branch, mainSha, unitId: chosen.id, label, identity })
    if (refused) return { status: refused.status, storyId: chosen.id, branch, reason: refused.reason }

    const text = readFileSync(path.join(tree, storyPath), 'utf8')
    const { data } = parseFrontmatter(text, storyPath)
    const story = { id: chosen.id, path: storyPath, text, model: data.model ?? null }

    const ghConfigDir = path.join(scratch, 'gh-config')
    await mkdir(ghConfigDir)

    // The install runs `package.json` scripts, so it gets the environment the
    // coder session gets (what `spawnSession` derives from `baseEnv` and
    // `emptyGhConfigDir`), never the dispatcher's own.
    try {
      await install({ cwd: tree, env: coderEnv(baseEnv, ghConfigDir), setup })
    } catch (error) {
      return { status: 'install-failed', storyId: chosen.id, branch, reason: error.message }
    }
    const { classification, output } = await startCoderSession({
      choice, machine, sessionOptions, codexSession, scratch,
      promptTemplate: template,
      repo: ctx.repo,
      story,
      branch,
      baseEnv,
      emptyGhConfigDir: ghConfigDir,
      cwd: tree,
    })

    const session = sessionSummary(classification, output)
    const context = { storyId: chosen.id, branch, headSha: null, session, ...ran }

    if (classification.outcome !== 'completed') {
      // No push: a session that did not finish is not the dispatcher's to publish.
      return { status: 'session-failed', ...context, outcome: classification.outcome, reason: classification.reason, pushed: false }
    }
    // ST-15/AC-5: a Codex session cannot commit, so the dispatcher commits what it left.
    const viaCodex = choice.tool === 'codex'
    if (viaCodex) {
      await commitSessionWork({
        cwd: tree, storyId: chosen.id, title: titleOf(classification.prText), message: commitMessageOf(classification.prText), identity,
      })
    }
    const push = await pushBranch({ cwd: tree, branch, baseSha: claim.baseSha, hooksOff: viaCodex })
    if (push.status !== 'pushed') {
      const { status, ...rest } = push
      return { status, ...context, ...rest }
    }
    const pushedSha = push.headSha
    context.headSha = pushedSha

    const block = classification.prText
    if (block.status !== 'parsed') {
      return { status: 'pr-block-invalid', ...context, reason: block.reason }
    }

    // The coder may have set `blocked:` (coder.md); it does so in the story file
    // on the branch, wherever the file then is, so read the pushed tip.
    await git(repoDir, ['fetch', REMOTE, `+refs/heads/${branch}:refs/remotes/${REMOTE}/${branch}`])
    let blocked = null
    let readable = false
    for (const candidate of [storyPath, `stories/done/${filename}`]) {
      const source = await gitOrNull(repoDir, ['show', `${pushedSha}:${candidate}`])
      if (source === null) continue
      try {
        blocked = parseFrontmatter(source, candidate).data.blocked
        readable = true
      } catch (error) {
        return { status: 'story-unreadable', ...context, reason: error.message }
      }
      break
    }
    if (!readable) {
      return { status: 'story-unreadable', ...context, reason: `${filename} is on neither stories/ nor stories/done/ at ${pushedSha}` }
    }
    const isBlocked = blocked !== null

    // The coder's flag is honoured exactly, except that a `blocked:` story is
    // always a draft, which is what keeps the sweep off it (AC-8).
    const draft = isBlocked || block.draft
    // ST-35/AC-7: the `Coder:` line is steward's; the coder's own is dropped.
    const pr = await createPullRequest(ctx, {
      title: block.title, body: withCoderLine(block.body, [choice.name]), head: branch, base: BASE, draft,
    })

    const result = { status: 'opened', ...context, pr, draft, blocked: isBlocked ? blocked : null }
    const proposedEdit = findProposedEdit(block.body)
    if (proposedEdit) result.proposedEdit = proposedEdit
    return result
  } finally {
    await cleanUp({ repoDir, tree, branch, baseSha: claim.baseSha, worktreeAdded: claim.worktreeAdded })
    await rm(scratch, { recursive: true, force: true })
  }
}

/**
 * What the coder decided, read from the branch's committed tip in `cwd` (the
 * pushed tip, when there was a push): the `blocked:` value of its story file,
 * wherever the file then is. Changes nothing.
 */
async function readBlocked(cwd, branch, filename) {
  for (const candidate of [`stories/done/${filename}`, `stories/${filename}`]) {
    const source = await gitOrNull(cwd, ['show', `refs/heads/${branch}:${candidate}`])
    if (source === null) continue
    try {
      return { blocked: parseFrontmatter(source, candidate).data.blocked ?? null }
    } catch (error) {
      return { blocked: null, unreadable: error.message }
    }
  }
  return { blocked: null, unreadable: `${filename} is on neither stories/ nor stories/done/ at the tip of ${branch}` }
}

/**
 * The coder's first choice for the story `filename` as it stands at `ref`, under stories/ or
 * stories/done/ (ST-34/AC-4): the `choice-unavailable` result when its `model:` names no available
 * choice, else `{ choice, why }`, `why` being `unit` (its `model:` names it) or `default` (it names
 * none). Read from the object store, so nothing is made or installed first. A choice `named` by the
 * crew (ST-35/AC-1) is the choice instead, `why` being `crew`, and the story's `model:` is not
 * looked at; a name that is none is `choice-unavailable` too.
 */
async function storyChoiceAt({ repoDir, ref, filename, storyId, machine, named }) {
  if (named !== undefined) {
    const choice = typeof named === 'string' ? coderChoice(machine, named) : null
    return choice === null ? { refusal: { status: 'choice-unavailable', storyId, choice: named } } : { choice, why: 'crew' }
  }
  let model = null
  for (const candidate of [`stories/${filename}`, `stories/done/${filename}`]) {
    const source = await gitOrNull(repoDir, ['show', `${ref}:${candidate}`])
    if (source === null) continue
    model = parseFrontmatter(source, candidate).data.model ?? null
    break
  }
  const choice = coderChoice(machine, model)
  return choice === null
    ? { refusal: { status: 'choice-unavailable', storyId, choice: model } }
    : { choice, why: model === null ? 'default' : 'unit' }
}

/**
 * Which choice the coder runs, once the story's `first` is known (ST-35/AC-6): the first of
 * `first` and then every other choice in `roles.coder.available`, in the file's order, whose
 * `strength` is at least `first`'s, whose tool's usage is readable and under the coder's limits. A
 * story never runs on a weaker choice than its own. A choice `named` by the crew is the only one
 * tried, and its refusal carries no `skipped`. Resolves `{ choice, ran }`, `ran` being what the
 * call's results carry (`choice`, and `skipped` when steward moved), or `{ refusal }`.
 */
export async function pickCoderChoice({ machine, first, named, usage, codexUsage, cwd, storyId, extra = { storyId } }) {
  const { available } = machine.roles.coder
  const candidates = named !== undefined
    ? [first.choice]
    : [first.choice, ...Object.entries(available)
      .filter(([name, other]) => name !== first.choice.name && other.strength >= first.choice.strength)
      .map(([name, other]) => ({ name, ...other }))]
  const readers = {
    claude: usage,
    codex: ({ cwd: dir }) => codexUsage({ executable: machine.tools?.codex?.executable, cwd: dir }),
  }
  const picked = await firstWithUsage({
    candidates, readers, cwd, limits: machine.usageLimits.coder, extra,
  })
  if (picked.refusal) {
    const { skipped: _tried, ...refusal } = picked.refusal
    return { refusal: named !== undefined ? refusal : picked.refusal }
  }
  const { choice, skipped } = picked
  const why = skipped.length > 0 ? 'usage' : first.why
  return {
    choice,
    ran: {
      choice: { name: choice.name, tool: choice.tool, model: choice.model, effort: choice.effort, why },
      ...(skipped.length > 0 && { skipped }),
    },
  }
}

/** Whether `filename` is a story file with id `storyId` under stories/ or stories/done/ at `ref`. */
async function hasStoryFile(repoDir, ref, filename, storyId) {
  for (const candidate of [`stories/${filename}`, `stories/done/${filename}`]) {
    const source = await gitOrNull(repoDir, ['show', `${ref}:${candidate}`])
    if (source === null) continue
    try {
      return parseFrontmatter(source, candidate).data.id === storyId
    } catch {
      return false
    }
  }
  return false
}

/**
 * Sends a story's coder back to its own open pull request with the findings
 * that stopped it (OQ-85). The coder runs in a fresh worktree of the story's
 * existing branch at its tip on `origin`; the commits it makes are pushed with
 * `pushBranch`, and the pull request's title and body are replaced with the
 * ones it emitted. It opens no pull request and leaves the draft state alone.
 *
 *   ctx, repoDir, promptTemplate, baseEnv, sessionOptions, install, usage, codexUsage,
 *   codexSession, choice, userConfig
 *                    as for `dispatchCoder`; `usage` is called before the
 *                    worktree is made, so `over-usage` and `usage-unknown`
 *                    (ST-31) come before anything is installed. The body it replaces ends with
 *                    the `Coder:` line (ST-35/AC-7): the names on the pull request's current one,
 *                    then the choice that ran, each once
 *   storyId          the story
 *   prNumber         its open pull request, whose head must be the story's branch
 *   findings         the text to address (untrusted; injected as a bounded block)
 *   source           'review' | 'ci'
 *   round, roundsRemaining   passed in by the caller (OQ-48), never counted here
 *
 * Resolves `{ status, ... }`. Only `retried` (a commit was pushed and the body
 * replaced) and `body-replaced` (no commit and nothing uncommitted, body
 * replaced) mean the retry completed. Every other status means it did not:
 * `pr-not-open`, `no-git-identity` (ST-99/AC-1, with `missing`), `choice-unavailable` (ST-34/AC-4), `wrong-branch` (the head is not `branchFor` of a story file
 * with this id at its tip on `origin`), `branch-missing`, `local-branch-exists`
 * (refusals, before anything is spawned), `install-failed`, `session-failed`,
 * `nothing-committed`, `uncommitted-changes` (with `paths`), `push-failed`, `pr-block-invalid`, `story-unreadable`,
 * `replace-failed`. Every result after a
 * session carries `session`, and every one where the session completed carries
 * `draft` (the coder's choice, or null with no valid block) and `blocked`.
 */
export async function retryStory({
  ctx, repoDir = process.cwd(), storyId, prNumber, findings, source, round, roundsRemaining,
  promptTemplate, baseEnv = process.env, sessionOptions = {}, install = installDependencies,
  usage = readUsage, choice: named, codexUsage = readCodexUsage, codexSession = spawnCodexCoder,
  userConfig = () => readUserConfig({ env: process.env, homedir: homedir() }),
}) {
  // Stopgap: the coder reads the story prefix from stories/stories.json. The coder's stories own
  // this and will rework it with the coder's readiness setting.
  const storyPrefix = await readStoryPrefix(repoDir)
  // ST-7: the project's `setup`, read before the worktree is made or anything installed.
  const { setup } = await readSettings(repoDir)
  const machine = await userConfig()
  if (!new RegExp(`^${storyPrefix}-\\d+$`).test(storyId ?? '')) {
    throw new Error(`retryStory requires a story id of the form ${storyPrefix}-<n>, got ${JSON.stringify(storyId)}`)
  }
  if (!RETRY_SOURCES.includes(source)) throw new Error(`retryStory source must be one of ${RETRY_SOURCES.join(', ')}`)
  const template = promptTemplate ?? readFileSync(CODER_PROMPT, 'utf8')

  const json = await ctx.send(buildGetPullRequestState(ctx.repo, prNumber))
  const pr = parsePullRequestState(json)
  if (json.state !== 'open') {
    return { status: 'pr-not-open', storyId, prNumber, reason: `pull request ${prNumber} is ${json.state}, not open` }
  }
  const branch = pr.headRef
  if (typeof branch !== 'string' || !new RegExp(`^story/${storyId}-[A-Za-z0-9._-]+$`).test(branch)) {
    return { status: 'wrong-branch', storyId, prNumber, reason: `pull request ${prNumber} has head ${JSON.stringify(branch)}, not a ${storyId} story branch` }
  }
  const filename = `${branch.slice('story/'.length)}.md`
  const storyPath = `stories/${filename}`

  if (await gitOrNull(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    return { status: 'local-branch-exists', storyId, branch, prNumber, reason: `${branch} already exists locally, and this checkout's copy is not the one to retry` }
  }
  if (!(await remoteTip(repoDir, branch))) {
    return { status: 'branch-missing', storyId, branch, prNumber, reason: `${branch} is not on ${REMOTE}` }
  }
  await git(repoDir, ['fetch', REMOTE, `+refs/heads/${branch}:refs/remotes/${REMOTE}/${branch}`])
  const baseSha = (await git(repoDir, ['rev-parse', `${REMOTE}/${branch}`])).trim()

  // The head is the story's only if `branchFor` would name it: its story file
  // carries this id and is on the branch, whichever of the two directories.
  if (!(await hasStoryFile(repoDir, baseSha, filename, storyId))) {
    return { status: 'wrong-branch', storyId, branch, prNumber, reason: `${branch} has no ${filename} with id ${storyId} in stories/ or stories/done/ at its tip on ${REMOTE}, so it is not the branch ${storyId} is worked on` }
  }

  // ST-99/AC-1: the identity steward commits as, read once here, before anything is made.
  const who = await readGitIdentity(repoDir)
  if (who.refusal) return { ...who.refusal, storyId, branch, prNumber }
  const { identity } = who

  // ST-34/AC-4: the story's choice, before the usage is read or anything is made.
  const first = await storyChoiceAt({ repoDir, ref: baseSha, filename, storyId, machine, named })
  if (first.refusal) return first.refusal

  // ST-31/AC-4, ST-35/AC-6: before the worktree is made and dependencies are installed.
  const picked = await pickCoderChoice({ machine, first, named, usage, codexUsage, cwd: repoDir, storyId })
  if (picked.refusal) return picked.refusal
  const { choice, ran } = picked

  const scratch = await mkdtemp(path.join(tmpdir(), 'steward-coder-'))
  const tree = path.join(scratch, 'tree')
  let worktreeAdded = false
  try {
    await git(repoDir, ['worktree', 'add', '--no-track', '-b', branch, tree, baseSha])
    worktreeAdded = true

    let moved = true
    let storyFile = `stories/done/${filename}`
    if (!existsSync(path.join(tree, storyFile))) {
      moved = false
      storyFile = storyPath
    }
    const text = readFileSync(path.join(tree, storyFile), 'utf8')
    const { data } = parseFrontmatter(text, storyFile)
    const story = { id: storyId, path: storyPath, text, model: data.model ?? null }

    const ghConfigDir = path.join(scratch, 'gh-config')
    await mkdir(ghConfigDir)
    try {
      await install({ cwd: tree, env: coderEnv(baseEnv, ghConfigDir), setup })
    } catch (error) {
      return { status: 'install-failed', storyId, branch, prNumber, reason: error.message }
    }
    const { classification, output } = await startCoderSession({
      choice, machine, sessionOptions, codexSession, scratch,
      promptTemplate: template,
      repo: ctx.repo,
      story,
      branch,
      baseEnv,
      emptyGhConfigDir: ghConfigDir,
      cwd: tree,
      retry: { round, roundsRemaining, findings, source, storyMoved: moved },
    })

    const session = sessionSummary(classification, output)
    const context = { storyId, branch, prNumber, headSha: null, session, ...ran }
    if (classification.outcome !== 'completed') {
      return { status: 'session-failed', ...context, outcome: classification.outcome, reason: classification.reason, pushed: false }
    }
    const block = classification.prText
    context.draft = block.status === 'parsed' ? block.draft : null

    // ST-15/AC-5: as in `dispatchCoder`, the dispatcher commits what a Codex session left.
    const viaCodex = choice.tool === 'codex'
    if (viaCodex) {
      await commitSessionWork({ cwd: tree, storyId, title: titleOf(block), message: commitMessageOf(block), identity })
    }
    const push = await pushBranch({ cwd: tree, branch, baseSha, hooksOff: viaCodex })
    const decided = await readBlocked(tree, branch, filename)
    context.blocked = decided.blocked

    // Nothing to push is only "nothing" when nothing was left uncommitted, too.
    const nothingToPush = push.status === 'nothing-committed' && push.paths.length === 0
    if (push.status === 'nothing-committed' && !nothingToPush) {
      return { status: 'uncommitted-changes', ...context, paths: push.paths, reason: push.reason }
    }
    if (push.status !== 'pushed' && !nothingToPush) {
      const { status, ...rest } = push
      return { status, ...context, ...rest }
    }
    if (push.status === 'pushed') context.headSha = push.headSha

    if (block.status !== 'parsed') {
      return { status: nothingToPush ? 'nothing-committed' : 'pr-block-invalid', ...context, reason: block.reason }
    }
    if (decided.unreadable) return { status: 'story-unreadable', ...context, reason: decided.unreadable }
    try {
      // ST-35/AC-7: the choices on the body's `Coder:` line before this run, then the one that ran.
      const ranBefore = coderLineNames(pr.body) ?? []
      await replacePullRequest(ctx, prNumber, {
        title: block.title, body: withCoderLine(block.body, [...new Set([...ranBefore, choice.name])]),
      })
    } catch (error) {
      return { status: 'replace-failed', ...context, reason: error.message }
    }
    const result = { status: nothingToPush ? 'body-replaced' : 'retried', ...context }
    const proposedEdit = findProposedEdit(block.body)
    if (proposedEdit) result.proposedEdit = proposedEdit
    return result
  } finally {
    await cleanUp({ repoDir, tree, branch, baseSha, worktreeAdded })
    await rm(scratch, { recursive: true, force: true })
  }
}

// --------------------------------------------------------------------- CLI

// `install-failed` is deliberately absent: it is a failure.
const NON_FAILURES = ['opened', 'nothing-ready', 'retried', 'body-replaced']

const usage = (prefix) => `usage: node scripts/dispatch/coder.mjs [${prefix}-<n>] [--repo owner/name] [--choice <name>]\n` +
  `       node scripts/dispatch/coder.mjs retry ${prefix}-<n> --pr <number> --findings-file <path> --source review|ci --round <n> --remaining <n> [--repo owner/name] [--choice <name>]`

/** Removes `--choice <name>` from `args` and returns the name, or `undefined` when it is not there. */
function takeChoice(args, storyPrefix) {
  const name = takeOption(args, '--choice')
  if (args.includes('--choice') || name === '') throw new Error(usage(storyPrefix))
  return name
}

function takeOption(args, name) {
  const at = args.indexOf(name)
  return at === -1 ? undefined : args.splice(at, 2)[1]
}

async function mainRetry(args, repo, storyPrefix) {
  const choice = takeChoice(args, storyPrefix)
  const pr = takeOption(args, '--pr')
  const file = takeOption(args, '--findings-file')
  const source = takeOption(args, '--source')
  const round = takeOption(args, '--round')
  const remaining = takeOption(args, '--remaining')
  const storyId = args.shift()
  const number = (v) => (/^\d+$/.test(v ?? '') ? Number(v) : NaN)
  if (args.length > 0 || !new RegExp(`^${storyPrefix}-\\d+$`).test(storyId ?? '') || !file || !RETRY_SOURCES.includes(source) ||
      !Number.isInteger(number(pr)) || !Number.isInteger(number(round)) || !Number.isInteger(number(remaining))) {
    throw new Error(usage(storyPrefix))
  }
  const result = await retryStory({
    ctx: createContext({ repo }),
    storyId,
    prNumber: number(pr),
    findings: readFileSync(file, 'utf8'),
    source,
    round: number(round),
    roundsRemaining: number(remaining),
    choice,
  })
  console.log(JSON.stringify(result, null, 2))
  if (!NON_FAILURES.includes(result.status)) process.exitCode = 1
}

async function main(argv) {
  const args = [...argv]
  const { repo: settingsRepo } = await readSettings(process.cwd())
  // Stopgap: the coder reads the story prefix from stories/stories.json. The coder's stories own
  // this and will rework it with the coder's readiness setting.
  const storyPrefix = await readStoryPrefix(process.cwd())
  if (args[0] === 'retry') {
    args.shift()
    const repoAt = args.indexOf('--repo')
    return mainRetry(args, repoAt === -1 ? settingsRepo : args.splice(repoAt, 2)[1], storyPrefix)
  }
  const choice = takeChoice(args, storyPrefix)
  const repoAt = args.indexOf('--repo')
  const repo = repoAt === -1 ? settingsRepo : args.splice(repoAt, 2)[1]
  const storyId = args.shift()
  if (args.length > 0 || (storyId !== undefined && !new RegExp(`^${storyPrefix}-\\d+$`).test(storyId))) {
    throw new Error(usage(storyPrefix))
  }
  const result = await dispatchCoder({ ctx: createContext({ repo }), storyId, choice })
  console.log(JSON.stringify(result, null, 2))
  if (result.proposedEdit) {
    const named = result.proposedEdit.files.length > 0 ? result.proposedEdit.files.join(', ') : 'files not named in the diff'
    console.log(`\nA proposed edit is pending manual application (${named}); it is in the pull request body under "Proposed edit".`)
  }
  if (!NON_FAILURES.includes(result.status)) process.exitCode = 1
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
