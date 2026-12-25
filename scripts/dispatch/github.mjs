#!/usr/bin/env node
/**
 * The GitHub operations the dispatch loop performs (OQ-68), and nothing else:
 * create a pull request, replace its title and body, post a comment, read its
 * state, read its labels, list its comments, and convert it to a draft (OQ-87).
 * The conversion is GraphQL only, and is the one GraphQL request the allowlist
 * admits: one mutation text, with the pull request's node id as its one variable.
 * OQ-112 adds three more: list the open pull requests for one head branch, list
 * open issues carrying a given set of labels, and create an issue. OQ-83 adds a
 * fourth: list every open pull request against a given base branch, with its
 * draft state and its author's association -- what `writer-prs.mjs` scans.
 * ST-19 adds a fifth, a read: one issue of the repository by number, which
 * `unit.mjs` uses to read a pull request's unit. ST-114 adds four more: read a file's contents at
 * a ref (so a fix of a pull request's checks can read `landWhen` from `main`), a head's check runs
 * and commit statuses (so it can tell which have failed), one GitHub Actions job's log, and apply
 * the `review-blocked` label itself, once the round bound counts a fix of a pull request's checks
 * and not only review's blocks (`scripts/dispatch/handoff-checks.mjs`).
 *
 * Shape (AC-2): every operation has a pure `build*` function that returns the
 * request that *would* be sent, and a pure `parse*` function for the response.
 * The single place that performs I/O is `send`, which takes an injectable
 * `fetch`. The token is read once from `gh auth token` (`ghAuthToken`) and is
 * added to the request there, so builders never see it. `gh` is used for
 * authentication alone.
 *
 * What this module deliberately does not do:
 *  - Write the `review/agent` commit status (AC-3). `.github/workflows/review-gate.yml`
 *    derives it from the marker comment `composeMarkerComment` produces.
 *  - Trigger any workflow. Only the owner, or `land.mjs` run by the dispatcher (OQ-50), triggers
 *    the landing sweep, and `land.mjs` has its own allowlist.
 *  - Count rounds, or decide what a verdict means (OQ-48). It creates an issue with labels
 *    (OQ-112), and applies `review-blocked` itself for ST-114's one case (above), but decides
 *    neither label's application beyond what it is given.
 *  - Spawn sessions, render prompts, or read stories (AC-7).
 *
 * The marker grammar is the gate's: `scripts/land/apply-verdict.mjs` reads a marker with
 * `parseMarkerComment`, which works line by line: a marker counts only when it lies on one
 * line, so the patterns below use horizontal whitespace and never `\s`. A test checks a composed
 * comment against a transcription of the well-formed pattern, and that a split marker is no
 * verdict.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const API = 'https://api.github.com'
const GRAPHQL_URL = `${API}/graphql`

// The one GraphQL request this module sends (OQ-87). `assertAllowedRequest`
// admits a GraphQL body only if its `query` is this text, byte for byte.
const CONVERT_TO_DRAFT_MUTATION =
  'mutation ConvertToDraft($pullRequestId: ID!) { convertPullRequestToDraft(input: { pullRequestId: $pullRequestId }) { pullRequest { isDraft } } }'

// The verdicts a marker may be *written* with. `fail` is deliberately absent (AC-4).
export const WRITABLE_VERDICTS = ['pass', 'pass-with-observations', 'block']

// `fail` is the deprecated spelling of `block`; accepted when reading only.
const DEPRECATED_VERDICTS = { fail: 'block' }

// Horizontal whitespace only: the gate reads markers line by line, so `\s` (which matches
// a newline) would accept markers the gate ignores. A candidate runs to `-->` or
// to the end of its line, so an unterminated or split marker is classified as
// malformed rather than skipped.
const ANY_MARKER_RE = /<!--[^\S\n]*agent-review\b[^\n]*?(?:-->|$)/gm
const FIELDS_RE = /^<!--[^\S\n]*agent-review[^\S\n]+head=(\S+)[^\S\n]+verdict=(\S+)[^\S\n]*-->$/
// The pattern the gate reads a marker with (apply-verdict.mjs, through parseMarkerComment), line
// by line.
const WELL_FORMED_RE =
  /<!--[^\S\n]*agent-review[^\S\n]+head=([0-9a-f]{40})[^\S\n]+verdict=(pass-with-observations|pass|block|fail)[^\S\n]*-->/g
const SHA_RE = /^[0-9a-f]{40}$/

// ---------------------------------------------------------------- requests

function repoPath(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) {
    throw new Error(`repo must be "owner/name", got: ${repo}`)
  }
  return `${API}/repos/${repo}`
}

function requirePrNumber(number) {
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`pull request number must be a positive integer, got: ${number}`)
  }
  return number
}

function requireString(name, value) {
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  return value
}

/** Request to open a pull request from `head` into `base`. */
export function buildCreatePullRequest(repo, { title, body, head, base = 'main', draft }) {
  if (typeof draft !== 'boolean') throw new Error('draft must be a boolean')
  return {
    method: 'POST',
    url: `${repoPath(repo)}/pulls`,
    body: {
      title: requireString('title', title),
      body: requireString('body', body),
      head: requireString('head', head),
      base,
      draft,
    },
  }
}

/** Request to overwrite (not append to) a pull request's title and body. */
export function buildReplacePullRequest(repo, number, { title, body }) {
  return {
    method: 'PATCH',
    url: `${repoPath(repo)}/pulls/${requirePrNumber(number)}`,
    body: { title: requireString('title', title), body: requireString('body', body) },
  }
}

/** Request to overwrite a pull request's body alone, leaving its title as it is (ST-111). */
export function buildReplacePullRequestBody(repo, number, body) {
  return {
    method: 'PATCH',
    url: `${repoPath(repo)}/pulls/${requirePrNumber(number)}`,
    body: { body: requireString('body', body) },
  }
}

/** Request for a page of the events of a pull request, as an issue (ST-111). */
export function buildListIssueEvents(repo, number, page = 1) {
  return {
    method: 'GET',
    url: `${repoPath(repo)}/issues/${requirePrNumber(number)}/events?per_page=100&page=${page}`,
  }
}

/** Request to post an ordinary comment on a pull request. */
export function buildPostComment(repo, number, body) {
  return {
    method: 'POST',
    url: `${repoPath(repo)}/issues/${requirePrNumber(number)}/comments`,
    body: { body: requireString('body', body) },
  }
}

export function buildGetPullRequestState(repo, number) {
  return { method: 'GET', url: `${repoPath(repo)}/pulls/${requirePrNumber(number)}` }
}

export function buildGetPullRequestLabels(repo, number) {
  return { method: 'GET', url: `${repoPath(repo)}/issues/${requirePrNumber(number)}/labels?per_page=100` }
}

/** Request to add `label` to a pull request, as an issue (ST-114's AC-3). */
export function buildAddLabel(repo, number, label) {
  return {
    method: 'POST',
    url: `${repoPath(repo)}/issues/${requirePrNumber(number)}/labels`,
    body: { labels: [requireString('label', label)] },
  }
}

function requireSha(sha) {
  if (!SHA_RE.test(sha ?? '')) throw new Error(`head SHA must be the full 40-character lowercase hex SHA, got: ${sha}`)
  return sha
}

/** Request for a file's contents at `ref` (ST-114's AC-1): `main`'s `steward.config.json`, read as landing reads it. */
export function buildGetFileContents(repo, filePath, ref) {
  if (typeof filePath !== 'string' || filePath === '') throw new Error('filePath must be a non-empty string')
  return { method: 'GET', url: `${repoPath(repo)}/contents/${filePath}?ref=${encodeURIComponent(requireString('ref', ref))}` }
}

/** Request for a head's check runs (ST-114's AC-1), one page of up to 100. */
export function buildGetCheckRuns(repo, sha) {
  return { method: 'GET', url: `${repoPath(repo)}/commits/${requireSha(sha)}/check-runs?per_page=100` }
}

/** Request for a head's commit statuses (ST-114's AC-1). */
export function buildGetCommitStatus(repo, sha) {
  return { method: 'GET', url: `${repoPath(repo)}/commits/${requireSha(sha)}/status` }
}

/** Request for one GitHub Actions job's log (ST-114's AC-4). */
export function buildGetJobLog(repo, jobId) {
  if (!Number.isInteger(jobId) || jobId <= 0) throw new Error(`job id must be a positive integer, got: ${jobId}`)
  return { method: 'GET', url: `${repoPath(repo)}/actions/jobs/${jobId}/logs` }
}

export function buildListComments(repo, number, page = 1) {
  return {
    method: 'GET',
    url: `${repoPath(repo)}/issues/${requirePrNumber(number)}/comments?per_page=100&page=${page}`,
  }
}

/** Request to read one issue of the repository by number (ST-19's AC-4). */
export function buildGetIssue(repo, number) {
  return { method: 'GET', url: `${repoPath(repo)}/issues/${requirePrNumber(number)}` }
}

/** Request to list open pull requests whose head is `branch` (OQ-112's AC-1). */
export function buildListPullRequestsForHead(repo, branch) {
  const owner = repo.split('/')[0]
  return {
    method: 'GET',
    url: `${repoPath(repo)}/pulls?head=${encodeURIComponent(`${owner}:${requireString('branch', branch)}`)}&state=open`,
  }
}

/** Request to list open pull requests against `base` (OQ-83's AC-1). */
export function buildListOpenPullRequests(repo, { base = 'main', page = 1 } = {}) {
  return {
    method: 'GET',
    url: `${repoPath(repo)}/pulls?base=${encodeURIComponent(requireString('base', base))}&state=open&per_page=100&page=${page}`,
  }
}

/** Request to list open issues carrying every one of `labels` (OQ-112's AC-1). */
export function buildListIssuesByLabels(repo, labels, page = 1) {
  if (!Array.isArray(labels) || labels.length === 0 || labels.some((l) => typeof l !== 'string')) {
    throw new Error(`labels must be a non-empty array of strings, got: ${JSON.stringify(labels)}`)
  }
  return {
    method: 'GET',
    url: `${repoPath(repo)}/issues?labels=${encodeURIComponent(labels.join(','))}&state=open&per_page=100&page=${page}`,
  }
}

/** Request to create an issue with a title, a body and labels (OQ-112's AC-1). */
export function buildCreateIssue(repo, { title, body, labels }) {
  if (!Array.isArray(labels) || labels.some((l) => typeof l !== 'string')) {
    throw new Error(`labels must be an array of strings, got: ${JSON.stringify(labels)}`)
  }
  return {
    method: 'POST',
    url: `${repoPath(repo)}/issues`,
    body: { title: requireString('title', title), body: requireString('body', body), labels },
  }
}

/** Request to convert the pull request with this node id to a draft (GraphQL). */
export function buildConvertPullRequestToDraft(nodeId) {
  return {
    method: 'POST',
    url: GRAPHQL_URL,
    body: { query: CONVERT_TO_DRAFT_MUTATION, variables: { pullRequestId: requireString('nodeId', nodeId) } },
  }
}

// --------------------------------------------------------------- responses

/** Reduces a pull request response to what the loop reads. */
export function parsePullRequestState(json) {
  return {
    headSha: json.head.sha,
    headRef: json.head.ref ?? null,
    baseRef: json.base?.ref ?? null,
    state: json.state ?? null,
    authorAssociation: json.author_association ?? null,
    body: json.body ?? '',
    draft: json.draft === true,
    labels: (json.labels ?? []).map((label) => label.name),
    // `mergeable` is null while GitHub is still computing it; passed through as-is.
    mergeable: json.mergeable ?? null,
    mergeableState: json.mergeable_state ?? null,
  }
}

export function parseLabels(json) {
  return json.map((label) => label.name)
}

/** The decoded text of a file-contents response (ST-114's AC-1). Throws unless it is base64-encoded. */
export function parseFileContents(json) {
  if (json.encoding !== 'base64' || typeof json.content !== 'string') {
    throw new Error(`unexpected contents response: encoding ${JSON.stringify(json.encoding)}`)
  }
  return Buffer.from(json.content, 'base64').toString('utf8')
}

/**
 * Reduces a head's check runs to what `handoff-checks.mjs` reads (ST-114's AC-1, AC-4): `id`,
 * `name`, `status`, `conclusion`, and whether the run belongs to a GitHub Actions job, whose log
 * can be read by that same `id` (`buildGetJobLog`).
 */
export function parseCheckRuns(json) {
  return (json.check_runs ?? []).map((run) => ({
    id: run.id,
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    isActionsJob: run.app?.slug === 'github-actions',
  }))
}

/** Reduces a head's commit statuses to what `handoff-checks.mjs` reads (ST-114's AC-1). */
export function parseCommitStatuses(json) {
  return (json.statuses ?? []).map((status) => ({ context: status.context, state: status.state, id: status.id }))
}

/**
 * Reduces an issue response to what the unit reader needs (ST-19's AC-4).
 * `isPullRequest` is set because the issues endpoint also answers for a pull
 * request's number. Interprets nothing.
 */
export function parseIssue(json) {
  return {
    number: json.number,
    title: json.title ?? '',
    body: json.body ?? '',
    isPullRequest: json.pull_request !== undefined && json.pull_request !== null,
  }
}

/** Reduces a page of pull requests to what the loop reads (OQ-112's AC-1). */
export function parsePullRequests(json) {
  return json.map((pr) => ({ number: pr.number, headRef: pr.head?.ref ?? null }))
}

/** Reduces a page of pull requests to what the writer-PR scan reads (OQ-83's AC-1). Interprets nothing. */
export function parseOpenPullRequests(json) {
  return json.map((pr) => ({
    number: pr.number,
    headRef: pr.head?.ref ?? null,
    headSha: pr.head?.sha ?? null,
    draft: pr.draft === true,
    authorAssociation: pr.author_association ?? null,
  }))
}

/** Reduces a page of issues to what the loop reads (OQ-112's AC-1). Interprets nothing. */
export function parseIssues(json) {
  return json.map((issue) => ({ number: issue.number, title: issue.title }))
}

// ----------------------------------------------------------------- markers

/**
 * Composes the comment that records a verdict: `findings` followed by exactly
 * one marker line (AC-3b). A `null` verdict composes no comment and returns
 * `null` -- a reviewer not in a position to review leaves the PR
 * pending. `fail` is never written (AC-4).
 */
export function composeMarkerComment({ headSha, verdict, findings = '' }) {
  if (verdict === null) return null
  if (!WRITABLE_VERDICTS.includes(verdict)) {
    throw new Error(`verdict must be one of ${WRITABLE_VERDICTS.join(', ')} or null, got: ${verdict}`)
  }
  if (!SHA_RE.test(headSha ?? '')) {
    throw new Error(`headSha must be the full 40-character lowercase hex SHA, got: ${headSha}`)
  }
  if (findings.match(ANY_MARKER_RE)) {
    throw new Error('findings must not itself contain an agent-review marker')
  }
  const marker = `<!-- agent-review head=${headSha} verdict=${verdict} -->`
  const text = findings.trimEnd()
  return text === '' ? marker : `${text}\n\n${marker}`
}

function classifyMalformed(raw) {
  const fields = raw.match(FIELDS_RE)
  if (!fields) return { reason: 'unparseable-marker', raw }
  if (!SHA_RE.test(fields[1])) return { reason: 'bad-head-sha', raw }
  return { reason: 'unrecognised-verdict', raw }
}

/**
 * Reads the verdict of one comment body by the gate's own rule (AC-6): a marker
 * counts only if it is well-formed on one line, and the last well-formed one wins.
 *  - `marker`: a verdict (`fail` read as `block`), with `malformed` listing any
 *    marker-like text that was not well-formed; that neither prevents nor
 *    replaces the verdict
 *  - `malformed`: no well-formed marker, but marker-like text, listed in `malformed`
 *  - `absent`: no marker-like text at all
 */
export function parseMarkerComment(body) {
  const text = body ?? ''
  const wellFormed = [...text.matchAll(WELL_FORMED_RE)]
  // What remains once the well-formed markers are removed is what the gate ignored.
  const malformed = (text.replace(WELL_FORMED_RE, '').match(ANY_MARKER_RE) ?? []).map(classifyMalformed)
  if (wellFormed.length === 0) {
    return malformed.length === 0 ? { kind: 'absent' } : { kind: 'malformed', malformed }
  }
  const [, headSha, verdictWord] = wellFormed[wellFormed.length - 1]
  const deprecatedSpelling = Object.hasOwn(DEPRECATED_VERDICTS, verdictWord)
  return {
    kind: 'marker',
    headSha,
    verdict: deprecatedSpelling ? DEPRECATED_VERDICTS[verdictWord] : verdictWord,
    deprecatedSpelling,
    malformed,
  }
}

/** Parses a page of comment objects, preserving order. Interprets nothing. */
export function parseComments(json) {
  return json.map((comment) => ({
    id: comment.id,
    author: comment.user?.login ?? null,
    authorAssociation: comment.author_association ?? null,
    createdAt: comment.created_at,
    body: comment.body ?? '',
    marker: parseMarkerComment(comment.body),
  }))
}

// --------------------------------------------------------------------- I/O

/** Reads the token from `gh auth token`. Used for authentication alone. */
export async function ghAuthToken() {
  const { stdout } = await execFileAsync('gh', ['auth', 'token'], { windowsHide: true })
  const token = stdout.trim()
  if (!token) throw new Error('`gh auth token` returned nothing; run `gh auth login`')
  return token
}

const PR = '[1-9][0-9]*'
// [method, path after the repo, permitted body keys or null for none]: the shapes
// of the REST requests the `build*` functions above produce for `repo`, and
// nothing else. The one GraphQL request is admitted separately, below.
const ALLOWED = [
  ['POST', new RegExp('^/pulls$'), ['title', 'body', 'head', 'base', 'draft']],
  ['PATCH', new RegExp(`^/pulls/${PR}$`), ['title', 'body']],
  ['POST', new RegExp(`^/issues/${PR}/comments$`), ['body']],
  ['GET', new RegExp(`^/pulls/${PR}$`), null],
  ['GET', new RegExp(`^/issues/${PR}$`), null],
  ['GET', new RegExp(`^/issues/${PR}/labels\\?per_page=100$`), null],
  ['GET', new RegExp(`^/issues/${PR}/comments\\?per_page=100&page=[1-9][0-9]*$`), null],
  ['GET', new RegExp(`^/issues/${PR}/events\\?per_page=100&page=[1-9][0-9]*$`), null],
  ['GET', new RegExp('^/pulls\\?head=[^&]+&state=open$'), null],
  ['GET', new RegExp('^/pulls\\?base=[^&]+&state=open&per_page=100&page=[1-9][0-9]*$'), null],
  ['GET', new RegExp('^/issues\\?labels=[^&]+&state=open&per_page=100&page=[1-9][0-9]*$'), null],
  ['POST', new RegExp('^/issues$'), ['title', 'body', 'labels']],
  ['POST', new RegExp(`^/issues/${PR}/labels$`), ['labels']],
  ['GET', new RegExp('^/contents/[^?]+\\?ref=[^&]+$'), null],
  ['GET', new RegExp('^/commits/[0-9a-f]{40}/check-runs\\?per_page=100$'), null],
  ['GET', new RegExp('^/commits/[0-9a-f]{40}/status$'), null],
  ['GET', new RegExp('^/actions/jobs/[1-9][0-9]*/logs$'), null],
]

// The only GraphQL request admitted: `buildConvertPullRequestToDraft`'s shape.
function assertAllowedGraphql(request) {
  const body = request.body
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const allowed =
    request.method === 'POST' &&
    isPlainObject(body) &&
    Object.keys(body).length === 2 &&
    body.query === CONVERT_TO_DRAFT_MUTATION &&
    isPlainObject(body.variables) &&
    Object.keys(body.variables).length === 1 &&
    typeof body.variables.pullRequestId === 'string'
  if (!allowed) {
    throw new Error(`refusing a GraphQL request other than the one mutation this module sends: ${request.method} ${request.url}`)
  }
}

/**
 * Throws unless `request` is a REST request the `build*` functions produce for
 * `repo`, or the one GraphQL request `buildConvertPullRequestToDraft`
 * produces. `send` calls this before any network call, so the
 * module's token cannot be used for anything else.
 */
export function assertAllowedRequest(repo, request) {
  const prefix = repoPath(repo)
  const url = typeof request?.url === 'string' ? request.url : ''
  if (url === GRAPHQL_URL) return assertAllowedGraphql(request)
  const rest = url.startsWith(`${prefix}/`) ? url.slice(prefix.length) : null
  const rule = rest && ALLOWED.find(([method, re]) => method === request.method && re.test(rest))
  if (!rule) {
    throw new Error(`refusing a request outside the operations this module performs: ${request?.method} ${url}`)
  }
  const keys = rule[2]
  const bodyKeys = request.body === undefined ? [] : Object.keys(request.body)
  if (keys === null ? bodyKeys.length > 0 : bodyKeys.some((k) => !keys.includes(k))) {
    throw new Error(`refusing a request with an unexpected body: ${request.method} ${url}`)
  }
}

/**
 * Builds the context the operations run in. `fetch` and `getToken` are
 * injectable; the token is read once, on first use.
 */
export function createContext({ repo, fetch = globalThis.fetch, getToken = ghAuthToken }) {
  repoPath(repo)
  let token
  return {
    repo,
    async send(request) {
      assertAllowedRequest(repo, request)
      token ??= await getToken()
      const response = await fetch(request.url, {
        method: request.method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
      })
      if (!response.ok) {
        throw new Error(`${request.method} ${request.url} failed: ${response.status} ${await response.text()}`)
      }
      // A job's log (ST-114's AC-4) is plain text, not JSON.
      return request.url.endsWith('/logs') ? response.text() : response.json()
    },
  }
}

export async function createPullRequest(ctx, args) {
  const json = await ctx.send(buildCreatePullRequest(ctx.repo, args))
  return { number: json.number, url: json.html_url, headSha: json.head.sha }
}

export async function replacePullRequest(ctx, number, args) {
  await ctx.send(buildReplacePullRequest(ctx.repo, number, args))
}

/** Replaces the body of a pull request and nothing else (ST-111). */
export async function replacePullRequestBody(ctx, number, body) {
  await ctx.send(buildReplacePullRequestBody(ctx.repo, number, body))
}

/**
 * When `review-blocked` was removed from pull request `number`: `[{ createdAt }]`, one for each
 * `unlabeled` event for it, in the form `latestRemoval` (`scripts/land/apply-review-blocked.mjs`)
 * reads (ST-111).
 */
export async function listReviewBlockedRemovals(ctx, number) {
  const found = []
  for (let page = 1; ; page++) {
    const json = await ctx.send(buildListIssueEvents(ctx.repo, number, page))
    for (const event of json) {
      if (event.event === 'unlabeled' && event.label?.name === 'review-blocked') found.push({ createdAt: event.created_at })
    }
    if (json.length < 100) return found
  }
}

/** Adds `label` to a pull request (ST-114's AC-3). */
export async function addLabel(ctx, number, label) {
  await ctx.send(buildAddLabel(ctx.repo, number, label))
}

/** A file's text at `ref` (ST-114's AC-1): `main`'s `steward.config.json`, as landing reads it. */
export async function getFileContents(ctx, filePath, ref) {
  return parseFileContents(await ctx.send(buildGetFileContents(ctx.repo, filePath, ref)))
}

/** A head's check runs (ST-114's AC-1, AC-4). */
export async function getCheckRuns(ctx, sha) {
  return parseCheckRuns(await ctx.send(buildGetCheckRuns(ctx.repo, sha)))
}

/** A head's commit statuses (ST-114's AC-1). */
export async function getCommitStatus(ctx, sha) {
  return parseCommitStatuses(await ctx.send(buildGetCommitStatus(ctx.repo, sha)))
}

/** One GitHub Actions job's raw log text (ST-114's AC-4). */
export async function getJobLog(ctx, jobId) {
  return ctx.send(buildGetJobLog(ctx.repo, jobId))
}

export async function postComment(ctx, number, body) {
  const json = await ctx.send(buildPostComment(ctx.repo, number, body))
  return { id: json.id }
}

export async function getPullRequestState(ctx, number) {
  return parsePullRequestState(await ctx.send(buildGetPullRequestState(ctx.repo, number)))
}

/**
 * Converts a pull request to a draft. Reads it first (the module's existing GET);
 * if it is already a draft nothing more is sent. Returns `{ draft, alreadyDraft }`,
 * `draft` being the state the mutation reports.
 */
export async function convertPullRequestToDraft(ctx, number) {
  const pr = await ctx.send(buildGetPullRequestState(ctx.repo, number))
  if (pr.draft === true) return { draft: true, alreadyDraft: true }
  if (typeof pr.node_id !== 'string' || pr.node_id === '') {
    throw new Error(`pull request #${number} has no node_id in its response`)
  }
  const json = await ctx.send(buildConvertPullRequestToDraft(pr.node_id))
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new Error(`convert #${number} to draft failed: ${json.errors.map((e) => e.message).join('; ')}`)
  }
  const draft = json.data?.convertPullRequestToDraft?.pullRequest?.isDraft
  if (typeof draft !== 'boolean') throw new Error(`convert #${number} to draft: unexpected response ${JSON.stringify(json)}`)
  return { draft, alreadyDraft: false }
}

/** One issue of the repository, by number (ST-19's AC-4). */
export async function getIssue(ctx, number) {
  return parseIssue(await ctx.send(buildGetIssue(ctx.repo, number)))
}

export async function getPullRequestLabels(ctx, number) {
  return parseLabels(await ctx.send(buildGetPullRequestLabels(ctx.repo, number)))
}

export async function listPullRequestComments(ctx, number) {
  const all = []
  for (let page = 1; ; page++) {
    const json = await ctx.send(buildListComments(ctx.repo, number, page))
    all.push(...parseComments(json))
    if (json.length < 100) return all
  }
}

/** Open pull requests whose head is `branch` (OQ-112's AC-1). */
export async function listOpenPullRequestsForHead(ctx, branch) {
  return parsePullRequests(await ctx.send(buildListPullRequestsForHead(ctx.repo, branch)))
}

/** Every open pull request against `base` (OQ-83's AC-1). */
export async function listOpenPullRequests(ctx, { base = 'main' } = {}) {
  const all = []
  for (let page = 1; ; page++) {
    const json = await ctx.send(buildListOpenPullRequests(ctx.repo, { base, page }))
    all.push(...parseOpenPullRequests(json))
    if (json.length < 100) return all
  }
}

/** Every open issue carrying every one of `labels` (OQ-112's AC-1). */
export async function listIssuesByLabels(ctx, labels) {
  const all = []
  for (let page = 1; ; page++) {
    const json = await ctx.send(buildListIssuesByLabels(ctx.repo, labels, page))
    all.push(...parseIssues(json))
    if (json.length < 100) return all
  }
}

/** Creates an issue with a title, a body and labels (OQ-112's AC-1). */
export async function createIssue(ctx, args) {
  const json = await ctx.send(buildCreateIssue(ctx.repo, args))
  return { number: json.number, url: json.html_url }
}
