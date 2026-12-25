#!/usr/bin/env node
/**
 * Reviews one open pull request end to end and records the verdict (OQ-69):
 * resolve the head, read the project's checklist from `main` (ST-21), find and
 * read from `main` the unit the PR's body links (ST-22, `unit.mjs`), check out
 * the base branch's tip somewhere that is not the coder's tree (ST-38: the
 * reviewer reads the head through git, so that its tool's instructions and
 * settings come from the base, never from the PR), spawn the reviewer, parse
 * what it returns against the checklist, and post the verdict as a marker
 * comment.
 *
 * It joins existing modules and reimplements none of them: `github.mjs` reads
 * the pull request, lists its comments, composes and posts the marker;
 * `spawn.mjs` runs the session, building the prompt through `invocation.mjs`.
 * It posts no commit status -- `review-gate.yml` derives `review/agent` from
 * the marker -- and it never triggers a workflow.
 *
 * Both the prompt template and `render.mjs` come from the checkout this file
 * lives in, never from the pull request's branch. When the diff under review is
 * the renderer, using the PR's copy to build the review prompt would be
 * circular.
 *
 * It installs nothing in the checkout: the reviewer runs no checks (ST-33).
 * Before it starts a session it reads the usage of the tool the reviewer's
 * choice runs on (`usage.mjs`, ST-31; `codex.mjs` for Codex, ST-32), and
 * starts none when either window is at or over the reviewer's limit in the
 * settings (`over-usage`), or when the usage cannot be read (`usage-unknown`).
 * Unless a choice was named by hand (`--choice`), it then tries the reviewer's other
 * choices whose model the coder did not run, and starts the first whose tool's usage is
 * readable and under the limit (ST-35, `choices.mjs`). A second session for a malformed
 * verdict is not checked again.
 *
 * A unit that is missing, unreadable, `Unit: none` or one of several links
 * does not stop the review: the reviewer is told which, and the rules judge it.
 *
 * A review that cannot be recorded is not an error: a `null` verdict or a
 * moved head leaves the PR pending, which
 * `docs/agent-workflow-design.md` ("What the gate enforces") says is the
 * right outcome. Each is a distinct `status` on the result. A `null` verdict
 * is `no-verdict` only when the pull request's head has moved since the
 * reviewer was handed it; on an unchanged head it is `cannot-review` (ST-37),
 * a failure that stops the rotation (`scripts/dispatch/rotation.mjs`).
 *
 * Usage:
 *   node scripts/dispatch/review.mjs <pr-number> [--repo owner/name] [--rereview] [--choice <name>]
 *
 * `--rereview` permits reviewing a head whose governing verdict is a `block`
 * (`docs/agent-workflow-design.md`, "What the gate enforces", item 3). Over any
 * other verdict, or none, it stops.
 *
 * `--choice <name>` runs the reviewer on that key of `roles.reviewer.available` for this run
 * (ST-35/AC-1). It is final: it runs whatever the coder's model, and when its tool's usage is over
 * the limit or unreadable the run stops, with no other choice taken.
 *
 * `--repo` naming another repository than the invoking checkout's `origin` makes the review work
 * in that repository's manual checkout (ST-86, `manual-checkout.mjs`), not the invoking one.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { MODEL_TOKEN_PREFIX, coderLineNames, firstWithUsage } from './choices.mjs'
import { readCodexUsage, spawnCodexReviewer } from './codex.mjs'
import { coderEnv } from './coder-env.mjs'
import {
  composeMarkerComment,
  createContext,
  getPullRequestState,
  listPullRequestComments,
  postComment,
  WRITABLE_VERDICTS,
} from './github.mjs'
import { renderReviewerPrompt } from './invocation.mjs'
import { resolveCheckout } from './manual-checkout.mjs'
import { readUserConfig } from './user-config.mjs'
import { FULL_HEAD_SHA, HONOURED_ASSOCIATIONS, reviewHeadRefusal, reviewTargetRefusal, verdictAtHead } from './review-eligibility.mjs'
import { parseFrontmatter } from './queue.mjs'
import { withCheckoutLock } from './checkout-lock.mjs'
import { readRules } from './rules.mjs'
import { readSettings } from './settings.mjs'
import { spawnSession } from './spawn.mjs'
import { describeUnit, findUnitLink, readUnit } from './unit.mjs'
import { readUsage } from './usage.mjs'

const execFileAsync = promisify(execFile)

const DISPATCH_DIR = path.dirname(fileURLToPath(import.meta.url))
// The engine root: where this module and its prompt live, found from its own
// location (OQ-123). Not the project -- see `repoDir` below.
const ENGINE_ROOT = path.resolve(DISPATCH_DIR, '..', '..')
const REVIEWER_PROMPT = path.join(ENGINE_ROOT, '.claude', 'prompts', 'reviewer.md')
// ST-40/AC-3: the `review-tools.mjs` beside this file, where steward is installed, which the
// reviewer's prompt names as `{{REVIEW_TOOLS}}`: a project's checkout has no copy of it.
const REVIEW_TOOLS = path.join(DISPATCH_DIR, 'review-tools.mjs')

const REMOTE = 'origin'
// ST-45/AC-5: the branch the unit and the checklist are read from, whatever the pull request's
// base. Both are written on `main`; the reviewer's checkout and diff are of the base itself.
const UNIT_AND_RULES_BASE = 'main'

// Shared admission uses the gate's author associations, also exposed to existing callers.
export { HONOURED_ASSOCIATIONS }
const SHA_RE = FULL_HEAD_SHA

// What {{UNIT}} renders as when no unit was read (reviewer.md, the
// placeholders). {{UNIT_NOTE}} says why.
const NO_UNIT_TEXT = '*(none — no unit was read; the note above says why.)*'

// -------------------------------------------------------------------- unit

/**
 * The `model:` of the unit's story (ST-22/AC-4, ST-34/AC-5): only a file unit that was read and
 * parses as one of this repository's stories has one, since only a story gives the coder its model.
 * `undefined` for any other unit or a file that does not parse; `null` for a story whose `model:`
 * is `null`, the coder's default; otherwise the string.
 */
function storyModel(found, read) {
  if (found?.kind !== 'link' || found.type !== 'file' || read?.read !== true) return undefined
  try {
    const { model } = parseFrontmatter(read.text, String(found.target)).data
    if (model === null) return null
    return typeof model === 'string' && model !== '' ? model : undefined
  } catch {
    return undefined
  }
}

/** The `model:` a unit names, or `null` when it names none (a `null` `model:` names none). */
export function unitModel(found, read) {
  return storyModel(found, read) ?? null
}

/**
 * The model the coder ran for the unit, for `chooseReviewer` (ST-34/AC-5): the model of the choice
 * the story's `model:` names in `roles.coder.available`, else that string as written; the model of
 * `roles.coder.default` when the story's `model:` is `null`; `null` when the unit is no story, so
 * no coder is known.
 */
export function unitCoderModel(machine, found, read) {
  const named = storyModel(found, read)
  if (named === undefined) return null
  const { available, default: fallback } = machine.roles.coder
  if (named === null) return available[fallback].model
  return Object.hasOwn(available, named) ? available[named].model : named
}

/**
 * The models the coder ran (ST-35/AC-8), which the reviewer's choice must differ from: for each
 * name on the last `Coder:` line of the pull request's `body`, the `model` of that key of
 * `roles.coder.available`, else the name as written; a token `model=<id>` (ST-92/AC-6) is the
 * literal identifier `<id>`, whatever `roles.coder.available` holds now; with no such line, the
 * model the unit gives (`unitCoderModel`), or none when the unit names none.
 */
export function coderModelsRan(machine, body, found, read) {
  const names = coderLineNames(body)
  if (names !== null) {
    const { available } = machine.roles.coder
    return names.map((name) => {
      if (name.startsWith(MODEL_TOKEN_PREFIX)) return name.slice(MODEL_TOKEN_PREFIX.length)
      return Object.hasOwn(available, name) ? available[name].model : name
    })
  }
  const model = unitCoderModel(machine, found, read)
  return model === null ? [] : [model]
}

// ------------------------------------------------------------------- model

function sameModel(a, b) {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()]
  return x.includes(y) || y.includes(x)
}

/**
 * The reviewer's choice (ST-34/AC-5; docs/agent-workflow-design.md, "Reviewer": context isolation
 * decorrelates knowledge, not reasoning style, so a different model from the coder's): the
 * `default` of `roles.reviewer` unless its model is the coder's (`unitCoderModel`), else the first
 * other choice in `available`, in the file's order, whose model differs. `null` when none does.
 * With no coder model (`null`) it is the default. `coderModel` is a model, or an array of the
 * models the coder ran (ST-35/AC-8), every one of which the choice must differ from.
 */
export function chooseReviewer(machine, coderModel) {
  return reviewerCandidates(machine, coderModel)[0] ?? null
}

/**
 * Every choice the reviewer may run, in the order steward tries them (ST-35/AC-2): the one
 * `chooseReviewer` picks, then each other choice in `roles.reviewer.available`, in the file's
 * order, whose model differs from every model the coder ran.
 */
export function reviewerCandidates(machine, coderModel) {
  const { available, default: preferred } = machine.roles.reviewer
  const ran = [coderModel].flat().filter((model) => typeof model === 'string')
  const differs = (choice) => ran.every((model) => !sameModel(choice.model, model))
  return [preferred, ...Object.keys(available).filter((key) => key !== preferred)]
    .filter((key) => differs(available[key]))
    .map((name) => ({ name, ...available[name] }))
}

// ----------------------------------------------------------------- verdict

/**
 * Why `sections`, the reviewer's list of the checklist's sections, is not what
 * the checklist has (ST-21/AC-3), or `null` when it names each once, with a
 * reason for each not applied. `items` maps each section name to its numbers.
 */
function sectionsProblem(sections, items) {
  if (!Array.isArray(sections)) return '`sections` is not an array'
  const seen = new Set()
  for (const entry of sections) {
    if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string' ||
      typeof entry.applied !== 'boolean') {
      return 'a `sections` entry lacks a `name` or a boolean `applied`'
    }
    if (!items.has(entry.name)) return `\`sections\` names "${entry.name}", which the checklist does not have`
    if (seen.has(entry.name)) return `\`sections\` names "${entry.name}" twice`
    seen.add(entry.name)
    if (!entry.applied && (typeof entry.reason !== 'string' || entry.reason.trim() === '')) {
      return `\`sections\` gives no reason for not applying "${entry.name}"`
    }
  }
  const missing = [...items.keys()].filter((name) => !seen.has(name))
  if (missing.length > 0) return `\`sections\` leaves out ${missing.map((name) => `"${name}"`).join(', ')}`
  return null
}

/**
 * Reads the JSON object reviewer.md says is the last thing the reviewer prints,
 * tolerating a code fence around it, and checks it against `rules`, the
 * checklist as `parseRules` read it (ST-21/AC-3): each finding names a section
 * and an item the checklist has, and `sections` names every section once,
 * with a reason for each not applied. A `null` verdict, which records nothing,
 * need not list the sections. Returns `{ ok: true, verdict }` or
 * `{ ok: false, reason }`; never guesses a verdict from prose.
 */
export function parseReviewerVerdict(text, rules) {
  if (typeof text !== 'string') return { ok: false, reason: 'the session returned no text' }
  const candidates = [text.trim()]
  for (const fenced of text.matchAll(/```(?:json)?[^\S\n]*\n([\s\S]*?)\n```/g)) candidates.unshift(fenced[1])
  for (const start of [...text.matchAll(/^\{/gm)].map((m) => m.index).reverse()) {
    candidates.push(text.slice(start).trim())
  }
  let parsed = null
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'verdict' in value) {
        parsed = value
        break
      }
    } catch {
      // Not this candidate.
    }
  }
  if (parsed === null) return { ok: false, reason: 'no JSON verdict object found in the reviewer output' }

  const { head, verdict, findings, summary, sections } = parsed
  if (typeof head !== 'string' || !SHA_RE.test(head)) return { ok: false, reason: '`head` is not a full 40-character SHA' }
  if (verdict !== null && !WRITABLE_VERDICTS.includes(verdict)) {
    return { ok: false, reason: `\`verdict\` is not one of ${WRITABLE_VERDICTS.join(', ')} or null` }
  }
  const items = new Map(rules.sections.map((s) => [s.name, new Set(s.items.map((i) => i.number))]))
  if (!Array.isArray(findings)) return { ok: false, reason: '`findings` is not an array' }
  for (const finding of findings) {
    const valid = finding !== null && typeof finding === 'object' &&
      typeof finding.section === 'string' && Number.isInteger(finding.item) &&
      ['block', 'observation'].includes(finding.severity) && typeof finding.text === 'string'
    if (!valid) return { ok: false, reason: 'a finding lacks a `section`, an integer `item`, a `severity` or `text`' }
    if (!items.has(finding.section)) {
      return { ok: false, reason: `a finding names section "${finding.section}", which the checklist does not have` }
    }
    if (!items.get(finding.section).has(finding.item)) {
      return { ok: false, reason: `a finding names item ${finding.item} of "${finding.section}", which that section does not have` }
    }
  }
  if (typeof summary !== 'string') return { ok: false, reason: '`summary` is not a string' }
  if (verdict !== 'block' && findings.some((f) => f.severity === 'block')) {
    return { ok: false, reason: `a finding has severity block but the verdict is ${verdict}` }
  }
  if (verdict !== null || sections !== undefined) {
    const problem = sectionsProblem(sections, items)
    if (problem) return { ok: false, reason: problem }
  }
  return { ok: true, verdict: { head, verdict, findings, summary, sections: sections ?? [] } }
}

/**
 * The comment text that precedes the marker (ST-21/AC-4): what the reviewer
 * found, each finding by section and item, then every section of the
 * checklist, applied or not, with the reason for each not applied.
 */
export function formatFindings({ verdict, findings, summary, sections }) {
  const lines = [`**Review verdict: ${verdict}**`, '', summary.trim()]
  if (findings.length > 0) {
    lines.push('')
    for (const { section, item, severity, text } of findings) {
      lines.push(`- **${section}, item ${item}** (${severity}): ${text.trim()}`)
    }
  }
  lines.push('', '**Sections**', '')
  for (const { name, applied, reason } of sections) {
    lines.push(applied ? `- ${name}: applied` : `- ${name}: not applied. ${reason.trim()}`)
  }
  return lines.join('\n')
}

// --------------------------------------------------------------------- git

/** ST-85/AC-3: no two calls on one repository run at once, from its checkout or a worktree of it. */
async function git(cwd, args) {
  const { stdout } = await withCheckoutLock(cwd, () => execFileAsync('git', ['-c', 'core.quotepath=off', ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  }))
  return stdout
}

/**
 * Throws unless `dir` is a checkout of exactly `sha`, with nothing uncommitted,
 * that is not `repoDir` (AC-5). `sha` is the base branch's tip (ST-38/AC-2):
 * the session starts in a checkout of the base, whose instructions and settings
 * are the base branch's, `main` or a release branch (ST-45), and reads the head
 * through git. A dirty or wrong tree would
 * give it someone else's.
 */
export async function assertReviewableCheckout(dir, sha, repoDir) {
  if (realpathSync(dir) === realpathSync(repoDir)) throw new Error('the review checkout is the dispatcher\'s own tree')
  const head = (await git(dir, ['rev-parse', 'HEAD'])).trim()
  if (head !== sha) throw new Error(`the review checkout is at ${head}, not ${sha}`)
  if ((await git(dir, ['status', '--porcelain'])).trim() !== '') {
    throw new Error('the review checkout has uncommitted changes')
  }
}

// ------------------------------------------------------------------- entry

/**
 * Runs the reviewer half for pull request `number`.
 *
 *   number         the pull request
 *   ctx            a `github.mjs` context (`createContext`)
 *   repoDir        the project root, whose object store the review checkout is
 *                  made from, and where `steward.config.json` is read from;
 *                  defaults to the current working directory
 *   promptTemplate reviewer.md's text; defaults to the copy beside this file
 *   baseEnv        the environment to derive the session's from; defaults to
 *                  `process.env`, with every GitHub credential removed
 *   rereview       review a head that already has a verdict, only when the
 *                  governing verdict there is `block`
 *   expectedHeadSha  optional full SHA binding automatic work to the selected head.
 *                  Validated here before any model session, together with current
 *                  automatic eligibility. Changed eligibility returns `head-moved`,
 *                  retaining `eligibilityStatus` and `reason`; omitted for independent
 *                  manual review. Rechecks after a session keep their existing results.
 *   scratchRoot    the directory the `steward-review-*` scratch directory is made in;
 *                  defaults to `os.tmpdir()`. Not exposed by the CLI
 *   sessionOptions extra `spawnSession` options (executable, run, timeouts,
 *                  budget)
 *   choice         the name of a key of `roles.reviewer.available` to run instead of
 *                  the reviewer's own choice (ST-35/AC-1). Final: it runs even when its
 *                  model is the coder's, and when its tool's usage is over the limit or
 *                  unreadable the call returns that, with no other choice taken. A name that
 *                  is no available choice is `choice-unavailable`, before the usage is read
 *   usage          `({ cwd })`, resolving `readUsage`'s result; defaults to
 *                  `readUsage`. Called at most once, in `repoDir`, for the choices that run
 *                  on Claude Code
 *   codexUsage     `({ executable, cwd })`, resolving `readCodexUsage`'s result,
 *                  in its place when the choice runs on Codex (ST-32/AC-3)
 *   codexSession   `spawnCodexReviewer`'s shape of call, for a Codex choice
 *                  (ST-32/AC-2); defaults to `spawnCodexReviewer`
 *   userConfig  `()`, resolving the user config; defaults to `readUserConfig`
 *                  on the real environment and home directory. Called once (ST-34)
 *
 * Without `choice`, the choices are tried in the order `reviewerCandidates` gives (ST-35/AC-2),
 * each tool's usage read at most once, and the first whose usage is readable and under the limit
 * runs. Every result returned after a session started carries `choice` (`name`, `tool`, `model`,
 * `effort` and `why`: `crew`, `default`, `coder-model` or `usage`) and, when steward moved off the
 * choice it would have run, `skipped`: one entry per choice not started, with its `name` and
 * `status` (`over-usage` with `window`, `percent` and `limit`; `usage-unknown` with `reason`).
 * A refusal after every choice was tried carries `skipped` too (ST-35/AC-3).
 *
 * Resolves `{ status, ... }`. `recorded` carries the comment id; every other
 * status means nothing was posted, and `reason` says why. `no-verdict` (a
 * `null` verdict on a head that has moved) and `already-reviewed` are not
 * failures. `cannot-review` (ST-37) is a `null` verdict on a head that has not
 * moved: the reviewer could not review, a fault in the machine or the prompt
 * that someone has to fix. It carries `headSha`, the reviewer's `summary` and
 * `sessions`, and is a failure for the CLI. `rereview-refused`,
 * `rules-unreadable`, `over-usage` (with `window`, `percent`, `limit` and
 * `resetsAt`) and `usage-unknown` (ST-31) are, and the CLI exits 1 for them: a
 * review that was asked for did not happen. The last two start no session.
 * `rules-unreadable` (ST-21/AC-1) is a checklist (the settings' `rulesFile`)
 * that is missing from `main`, which it is read from whatever the base
 * (`UNIT_AND_RULES_BASE`), or does not parse: it carries
 * `problems`, and comes before any session. `reviewer-unavailable`
 * (ST-34/AC-5) is a machine whose reviewer choices all have the coder's model:
 * no session is started, and it is a failure like the others. So is `choice-unavailable`
 * (ST-35/AC-1), with `choice`: the name given is no key of `roles.reviewer.available`.
 * Every result returned after a session started carries `sessions`, the
 * number of reviewer sessions run (1 or 2, OQ-121). A verdict that does not
 * parse (`parseReviewerVerdict` rejects it) gets one re-run, in the same
 * worktree with the same prompt, unit, pull request, environment and model;
 * a second malformed reply is `malformed-verdict` with both sessions' reasons.
 * The checkout is checked again before the re-run, and if the first session
 * left it changed, there is no second session and nothing is reset.
 */
export async function reviewPullRequest(options) {
  // Keep manual result shapes unchanged. Automatic results also name the actual head
  // most recently read, including refusals and failures after a session started.
  let headSha
  const result = await executeReview({ ...options, onHead: (head) => { headSha = head } })
  return options.expectedHeadSha === undefined || headSha === undefined
    ? result : { ...result, headSha }
}

// AC-2: the selected candidate is stale even when its SHA is unchanged. Keep the
// admission reason while giving the coordinator the required head-moved outcome.
function eligibilityChanged(refusal) {
  return { ...refusal, status: 'head-moved', eligibilityStatus: refusal.status }
}

async function executeReview({
  number, ctx, repoDir = process.cwd(), promptTemplate, baseEnv = process.env, sessionOptions = {},
  rereview = false, scratchRoot = tmpdir(), usage = readUsage, choice: named,
  userConfig = () => readUserConfig({ env: process.env, homedir: homedir() }),
  codexUsage = readCodexUsage, codexSession = spawnCodexReviewer,
  expectedHeadSha, onHead,
}) {
  if (expectedHeadSha !== undefined && (typeof expectedHeadSha !== 'string' || !FULL_HEAD_SHA.test(expectedHeadSha))) {
    return { status: 'invalid-expected-head', reason: 'expectedHeadSha must be a full lowercase 40-character SHA' }
  }
  const template = promptTemplate ?? readFileSync(REVIEWER_PROMPT, 'utf8')
  const { unitLinks, rulesFile } = await readSettings(repoDir)
  const machine = await userConfig()
  // ST-35/AC-1: a name that is no available choice, before anything is read or started.
  const { available: reviewerChoices } = machine.roles.reviewer
  if (named !== undefined && !Object.hasOwn(reviewerChoices, named)) {
    return {
      status: 'choice-unavailable', choice: named,
      reason: `${JSON.stringify(named)} is no key of roles.reviewer.available (${Object.keys(reviewerChoices).join(', ')})`,
    }
  }
  const pr = await getPullRequestState(ctx, number)
  onHead(pr.headSha)
  if (expectedHeadSha !== undefined) {
    if (pr.headSha !== expectedHeadSha) {
      return { status: 'head-moved', headSha: pr.headSha, reason: `the pull request is at ${pr.headSha}, not the expected ${expectedHeadSha}` }
    }
    const refusal = reviewTargetRefusal(pr) ?? await reviewHeadRefusal({ ctx, pr: { ...pr, number } })
    if (refusal) return eligibilityChanged(refusal)
  }
  if (!SHA_RE.test(pr.headSha) || !pr.headRef || !pr.baseRef) {
    throw new Error(`pull request #${number} did not resolve a head SHA, head branch and base branch`)
  }

  const existing = await verdictAt(ctx, number, pr.headSha)
  if (rereview) {
    if (existing?.verdict !== 'block') {
      return {
        status: 'rereview-refused',
        headSha: pr.headSha,
        reason: existing
          ? `the governing verdict at ${pr.headSha} is ${existing.verdict}; only a block can be re-reviewed at the same head`
          : `there is no verdict at ${pr.headSha} to re-review`,
      }
    }
  } else if (existing) {
    const refusal = { status: 'already-reviewed', headSha: pr.headSha, existing }
    return expectedHeadSha === undefined ? refusal
      : eligibilityChanged({ ...refusal, reason: 'a verdict is already at its head' })
  }

  const scratch = await mkdtemp(path.join(scratchRoot, 'steward-review-'))
  const tree = path.join(scratch, 'tree')
  let worktreeAdded = false
  // AC-1b: set when a first session leaves the checkout changed, so the
  // `finally` below leaves the worktree and scratch directory in place
  // instead of cleaning them away -- a reviewer that wrote to its checkout is
  // itself worth seeing.
  let keepCheckout = false
  try {
    // ST-39/AC-1: every branch, pruned, so that the reviewer, which may have no
    // network, reads `origin`'s branches from the remote-tracking refs. The
    // refspec is given here, not taken from the clone's `remote.origin.fetch`,
    // so a clone that fetches fewer branches still fetches the head and base.
    await git(repoDir, ['fetch', '--prune', REMOTE, `+refs/heads/*:refs/remotes/${REMOTE}/*`])
    const fetchedTip = (await git(repoDir, ['rev-parse', `${REMOTE}/${pr.headRef}`])).trim()
    if (fetchedTip !== pr.headSha) {
      onHead(fetchedTip)
      return { status: 'head-moved', reason: `${pr.headRef} is at ${fetchedTip}, not the ${pr.headSha} the API reported` }
    }
    // ST-38/AC-2: the session's checkout is the base's tip as fetched, never
    // the head, so that the tool loads its instructions, settings and hooks
    // from the base. The head is read through git, from the refs just fetched.
    const baseSha = (await git(repoDir, ['rev-parse', `${REMOTE}/${pr.baseRef}`])).trim()

    // ST-21/AC-1: the checklist as it stands on `main`, never the pull
    // request's own copy, read before a session is started, so a missing or
    // broken file costs no review. ST-45/AC-5: from `main` whatever the base.
    const rules = await readRules({ repoDir, base: UNIT_AND_RULES_BASE, rulesFile })
    if (!rules.ok) {
      return { status: 'rules-unreadable', problems: rules.problems, reason: rules.problems.join('; ') }
    }

    // ST-22/AC-1: the unit the body links, read as it stands on `main`, never
    // the head. ST-45/AC-5: from `main` whatever the base, since units are
    // written there: a fix cherry-picked into a release branch links a story
    // that branch never had. A missing, unreadable, `Unit: none` or
    // several-link case is reviewed, with the note saying which.
    const found = findUnitLink(pr.body, unitLinks)
    const read = found.kind === 'link' ? await readUnit(found, { repoDir, base: UNIT_AND_RULES_BASE, ctx }) : null
    const unit = { note: describeUnit(found, read), text: read?.read === true ? read.text : NO_UNIT_TEXT }
    // ST-34/AC-5, ST-35/AC-2, AC-8: the choices whose model is not one the coder ran, or no
    // session at all. A choice named by hand is final (ST-35/AC-1) and needs none of this.
    const coderModels = coderModelsRan(machine, pr.body, found, read)
    const candidates = named === undefined
      ? reviewerCandidates(machine, coderModels)
      : [{ name: named, ...reviewerChoices[named] }]
    if (candidates.length === 0) {
      return {
        status: 'reviewer-unavailable',
        reason: `no choice in roles.reviewer.available has a model that differs from the coder's, ${coderModels.join(', ')}`,
      }
    }

    // ST-31/AC-3, ST-32/AC-3, ST-35/AC-2: once per call, after the decision to review and the
    // reviewer's choices, and before any checkout or session, reading the usage of the tools the
    // choices run on, each at most once. The malformed-verdict re-run below is not checked again.
    const readers = {
      claude: usage,
      codex: ({ cwd }) => codexUsage({ executable: machine.tools.codex.executable, cwd }),
    }
    const picked = await firstWithUsage({
      candidates, readers, cwd: repoDir, limits: machine.usageLimits.reviewer,
    })
    if (picked.refusal) {
      // A choice named by hand was the only one tried, so there is nothing to list as skipped.
      const { skipped: _tried, ...refusal } = picked.refusal
      return named === undefined ? picked.refusal : refusal
    }
    const { choice, skipped } = picked
    const codex = choice.tool === 'codex'
    const why = named !== undefined ? 'crew'
      : skipped.length > 0 ? 'usage'
        : choice.name === machine.roles.reviewer.default ? 'default' : 'coder-model'
    // What every result returned after a session started carries (ST-35/AC-3).
    const chosen = {
      choice: { name: choice.name, tool: choice.tool, model: choice.model, effort: choice.effort, why },
      ...(skipped.length > 0 && { skipped }),
    }

    await git(repoDir, ['worktree', 'add', '--detach', tree, baseSha])
    worktreeAdded = true
    await assertReviewableCheckout(tree, baseSha, repoDir)

    // The session's environment carries no GitHub credential: the reviewer
    // posts nothing (reviewer.md). `coderEnv` is what strips them.
    const ghConfigDir = path.join(scratch, 'gh-config')
    await mkdir(ghConfigDir)
    const sessionEnv = coderEnv(baseEnv, ghConfigDir)

    const reviewerInputs = {
      promptTemplate: template,
      repo: ctx.repo,
      unit,
      branch: pr.headRef,
      pr: { number, headSha: pr.headSha, body: pr.body, baseRef: pr.baseRef },
      rules: rules.text,
      rulesFile,
      reviewTools: REVIEW_TOOLS,
    }
    let attempt = 0
    const runSession = () => {
      attempt += 1
      if (!codex) {
        return spawnSession({
          ...sessionOptions, ...reviewerInputs, role: 'reviewer', baseEnv: sessionEnv,
          model: choice.model, effort: choice.effort, cwd: tree,
        })
      }
      // ST-32/AC-2: the same prompt, through `codex exec -s read-only`, its last
      // message written in the scratch directory, outside the checkout.
      const { timeoutMs, stallMs } = sessionOptions
      return codexSession({
        executable: machine.tools.codex.executable, cwd: tree, model: choice.model, effort: choice.effort,
        prompt: renderReviewerPrompt(reviewerInputs), env: sessionEnv,
        outputFile: path.join(scratch, `codex-last-message-${attempt}.txt`),
        ...(timeoutMs !== undefined && { timeoutMs }), ...(stallMs !== undefined && { stallMs }),
      })
    }

    let sessions = 1
    let { classification, output } = await runSession()
    if (classification.outcome !== 'completed') {
      return { status: 'session-failed', outcome: classification.outcome, reason: classification.reason, sessions, ...chosen }
    }

    let parsed = parseReviewerVerdict(output.result, rules)
    if (!parsed.ok) {
      // OQ-121: one malformed verdict does not stop the story; try once more,
      // in the same checkout, unless the first session left it changed.
      const firstReason = parsed.reason
      try {
        await assertReviewableCheckout(tree, baseSha, repoDir)
      } catch (error) {
        keepCheckout = true
        return {
          status: 'malformed-verdict',
          reason: `first session: ${firstReason}; no second session: the checkout was changed (${error.message})`,
          sessions, ...chosen,
        }
      }
      sessions = 2
      ;({ classification, output } = await runSession())
      if (classification.outcome !== 'completed') {
        return { status: 'session-failed', outcome: classification.outcome, reason: classification.reason, sessions, ...chosen }
      }
      parsed = parseReviewerVerdict(output.result, rules)
      if (!parsed.ok) {
        return { status: 'malformed-verdict', reason: `first session: ${firstReason}; second session: ${parsed.reason}`, sessions, ...chosen }
      }
    }
    const { verdict } = parsed

    // A `null` verdict is the reviewer declining to review; nothing is posted and the PR stays
    // pending. Only a head that moved is an ordinary reason (`reviewer.md`), so the head is read
    // again: moved is `no-verdict`; unchanged is something about the machine or the prompt, and
    // is `cannot-review`, a failure (ST-37/AC-1).
    if (verdict.verdict === null) {
      const now = await getPullRequestState(ctx, number)
      onHead(now.headSha)
      const status = now.headSha === pr.headSha ? 'cannot-review' : 'no-verdict'
      return { status, headSha: verdict.head, summary: verdict.summary, sessions, ...chosen }
    }

    // The reviewer was handed `pr.headSha` to read through git, from a
    // checkout of the base (ST-38/AC-2); a verdict about another commit was not
    // made from what it was handed.
    if (verdict.head !== pr.headSha) {
      return { status: 'head-moved', reason: `the reviewer reported ${verdict.head}, having been handed ${pr.headSha}`, sessions, ...chosen }
    }
    const current = await getPullRequestState(ctx, number)
    onHead(current.headSha)
    if (verdict.head !== current.headSha) {
      return {
        status: 'head-moved',
        reason: `the pull request moved to ${current.headSha} during the review of ${verdict.head}`,
        sessions, ...chosen,
      }
    }
    const raced = await verdictAt(ctx, number, verdict.head)
    // Under a re-review the block being overridden is expected to be there; a
    // different governing marker is one that arrived during the review.
    if (raced && !(rereview && raced.commentId === existing.commentId)) {
      return { status: 'already-reviewed', headSha: verdict.head, existing: raced, sessions, ...chosen }
    }

    let body
    try {
      body = composeMarkerComment({ headSha: verdict.head, verdict: verdict.verdict, findings: formatFindings(verdict) })
    } catch (error) {
      return { status: 'unrecordable', reason: error.message, sessions, ...chosen }
    }
    const { id } = await postComment(ctx, number, body)
    return { status: 'recorded', headSha: verdict.head, verdict: verdict.verdict, commentId: id, sessions, ...chosen }
  } finally {
    if (!keepCheckout) {
      if (worktreeAdded) await git(repoDir, ['worktree', 'remove', '--force', tree]).catch(() => {})
      await rm(scratch, { recursive: true, force: true })
    }
  }
}

// The gate reads the marker, so an existing verdict is a well-formed marker at
// this head in a comment whose author the gate honours. Malformed marker-like
// text is not a verdict. The latest such comment governs, as the gate applies
// each in turn.
async function verdictAt(ctx, number, headSha) {
  const comments = await listPullRequestComments(ctx, number)
  const found = verdictAtHead(comments, headSha)
  return found ? { commentId: found.id, author: found.author, verdict: found.marker.verdict } : null
}

// --------------------------------------------------------------------- CLI

export const NON_FAILURES = ['recorded', 'no-verdict', 'already-reviewed']

/**
 * Runs the command (ST-86). The checkout it works in, `repoDir`, is `cwd`, the invoking checkout,
 * when `--repo` is not given or names the repository of its `origin`; else the manual checkout
 * of the repository `--repo` names (`manual-checkout.mjs`). `deps` is replaceable by a test:
 * `resolveCheckout({ repo, cwd, homedir, deps })`, `manualCheckout` (the `deps` it is given),
 * `reviewPullRequest`, `createContext` and `readSettings`.
 */
export async function main(argv, { cwd = process.cwd(), homedir, deps = {}, out = console.log } = {}) {
  const d = { resolveCheckout, reviewPullRequest, createContext, readSettings, ...deps }
  const args = [...argv]
  const repoAt = args.indexOf('--repo')
  const repo = repoAt === -1 ? undefined : args.splice(repoAt, 2)[1]
  const choiceAt = args.indexOf('--choice')
  const choice = choiceAt === -1 ? undefined : args.splice(choiceAt, 2)[1]
  const rereviewAt = args.indexOf('--rereview')
  const rereview = rereviewAt !== -1
  if (rereview) args.splice(rereviewAt, 1)
  const number = Number(args[0])
  if (args.length !== 1 || !Number.isInteger(number) || number <= 0 || (repoAt !== -1 && repo === undefined) || choice === '' || (choiceAt !== -1 && choice === undefined)) {
    throw new Error('usage: node scripts/dispatch/review.mjs <pr-number> [--repo owner/name] [--rereview] [--choice <name>]')
  }
  const repoDir = repo === undefined ? cwd : await d.resolveCheckout({ repo, cwd, homedir, deps: d.manualCheckout })
  const slug = repo ?? (await d.readSettings(cwd)).repo
  const result = await d.reviewPullRequest({ number, ctx: d.createContext({ repo: slug }), repoDir, rereview, choice })
  out(JSON.stringify(result, null, 2))
  if (!NON_FAILURES.includes(result.status)) process.exitCode = 1
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
