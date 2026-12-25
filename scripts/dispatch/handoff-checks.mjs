/**
 * Which checks have failed at the head of a handoff's pull request (ST-114), and what the coder that
 * fixes them is told (`handoff-fix.mjs`).
 *
 * A check has failed when the project's `landWhen` names it (any check, under `"all-checks"`) and
 * the latest of that name is a check run `completed` with the conclusion `failure`, or a commit
 * status whose state is `failure`. No other conclusion or state counts (`cancelled`, `timed_out`,
 * `action_required`, `startup_failure`, `stale`, `error`), and `review/agent` never does, as
 * `checks-green.mjs` leaves it out for landing. Setup, infrastructure and flaky failures are not
 * told apart from failures in the change.
 *
 * It has its own GitHub context, as `ci.mjs` and `land.mjs` have theirs, which admits three reads and
 * one write, adding `review-blocked` to a pull request, and nothing else. `github.mjs`, which the
 * story loop uses as well, reaches no checks, statuses or Actions and applies no label.
 */
import { REVIEW_BLOCKED_LABEL } from '../land/apply-review-blocked.mjs'
import { LAND_WHEN_ALL, REVIEW_CONTEXT, assertLandWhen, latestByName } from '../land/checks-green.mjs'
import { ghAuthToken } from './github.mjs'
import { CI_LOG_EXCERPT_MAX_CHARS, buildGetJobLog, excerptLog } from './job-log.mjs'

function repoPath(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error(`repo must be "owner/name", got: ${repo}`)
  return `https://api.github.com/repos/${repo}`
}

function commitPath(repo, sha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`head SHA must be the full 40-character lowercase hex SHA, got: ${sha}`)
  return `${repoPath(repo)}/commits/${sha}`
}

/** Request for a head's check runs, one page of up to 100: `parseCheckRuns` refuses a head with more. */
export function buildGetCheckRuns(repo, sha) {
  return { method: 'GET', url: `${commitPath(repo, sha)}/check-runs?per_page=100` }
}

/** Request for a head's commit statuses, one page of up to 100: `parseCommitStatuses` refuses a head with more. */
export function buildGetCommitStatus(repo, sha) {
  return { method: 'GET', url: `${commitPath(repo, sha)}/status?per_page=100` }
}

/** Request to add `review-blocked`, and no other label, to a pull request. */
export function buildAddReviewBlocked(repo, number) {
  if (!Number.isInteger(number) || number <= 0) throw new Error(`pull request number must be a positive integer, got: ${number}`)
  return { method: 'POST', url: `${repoPath(repo)}/issues/${number}/labels`, body: { labels: [REVIEW_BLOCKED_LABEL] } }
}

// The paths, after the repository, of the three reads: two of the above and `buildGetJobLog`'s.
const READS = [/^\/commits\/[0-9a-f]{40}\/check-runs\?per_page=100$/, /^\/commits\/[0-9a-f]{40}\/status\?per_page=100$/, /^\/actions\/jobs\/[1-9][0-9]*\/logs$/]
const LABELS = /^\/issues\/[1-9][0-9]*\/labels$/
const LABEL_BODY = JSON.stringify({ labels: [REVIEW_BLOCKED_LABEL] })

/** Throws unless `request` is one of the three reads or the one write, of `repo`. `send` calls it before any network call. */
export function assertAllowedFixRequest(repo, request) {
  const prefix = repoPath(repo)
  const url = typeof request?.url === 'string' ? request.url : ''
  const rest = url.startsWith(`${prefix}/`) ? url.slice(prefix.length) : ''
  const isRead = request?.method === 'GET' && request.body === undefined && READS.some((re) => re.test(rest))
  const isLabel = request?.method === 'POST' && LABELS.test(rest) && JSON.stringify(request.body) === LABEL_BODY
  if (!isRead && !isLabel) throw new Error(`refusing a request outside the operations this module performs: ${request?.method} ${url}`)
}

/** The context the requests run in. `fetch` and `getToken` are injectable; the token is read once, on first use. */
export function createFixContext({ repo, fetch = globalThis.fetch, getToken = ghAuthToken }) {
  let token
  return {
    repo,
    async send(request) {
      assertAllowedFixRequest(repo, request)
      token ??= await getToken()
      const response = await fetch(request.url, {
        method: request.method,
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          ...(request.body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(request.body !== undefined && { body: JSON.stringify(request.body) }),
      })
      if (!response.ok) throw new Error(`${request.method} ${request.url} failed: ${response.status} ${await response.text()}`)
      // A job's log is plain text, not JSON.
      return request.url.endsWith('/logs') ? response.text() : response.json()
    },
  }
}

/** Throws when a response lists fewer than it counts, as the rest could hold a failure; landing refuses such a head too. */
function requireWhole(json, items, what) {
  if (json.total_count > items.length) throw new Error(`the head has ${json.total_count} ${what} and only ${items.length} were returned`)
  return items
}

/**
 * A head's check runs reduced to `id`, `name`, `status`, `conclusion`, and `isActionsJob`, whether
 * GitHub Actions made the run: such a run's `id` is its job's, by which the job's log is read.
 */
export function parseCheckRuns(json) {
  return requireWhole(json, json.check_runs ?? [], 'check runs').map(({ id, name, status, conclusion, app }) => ({
    id, name, status, conclusion, isActionsJob: app?.slug === 'github-actions',
  }))
}

/** A head's commit statuses reduced to `id`, `context` and `state`. */
export function parseCommitStatuses(json) {
  return requireWhole(json, json.statuses ?? [], 'statuses').map(({ id, context, state }) => ({ id, context, state }))
}

/**
 * The checks `landWhen` names among a head's `checkRuns` and `statuses` (`parseCheckRuns`'s and
 * `parseCommitStatuses`'s). Returns `{ failed, running }`: `failed`, each `{ name, kind: 'check-run',
 * conclusion, id, isActionsJob }` or `{ name, kind: 'status', state }`; and `running`, whether one
 * of them has not finished. A named check the head does not have is neither: nothing of it runs, and
 * waiting for one that never comes would leave the failed ones unfixed.
 */
export function evaluateChecks({ checkRuns, statuses, landWhen }) {
  assertLandWhen(landWhen)
  const runByName = latestByName(checkRuns, (r) => r.name)
  const statusByName = latestByName(statuses, (s) => s.context)
  const names = new Set([...runByName.keys(), ...statusByName.keys()])
  names.delete(REVIEW_CONTEXT)
  const required = (landWhen === LAND_WHEN_ALL ? [...names] : landWhen).filter((n) => n !== REVIEW_CONTEXT)

  const failed = []
  let running = false
  for (const name of required) {
    const run = runByName.get(name)
    const status = statusByName.get(name)
    if (run && run.status !== 'completed') running = true
    if (status && status.state === 'pending') running = true
    if (run && run.status === 'completed' && run.conclusion === 'failure') {
      failed.push({ name, kind: 'check-run', conclusion: run.conclusion, id: run.id, isActionsJob: run.isActionsJob })
    }
    if (status && status.state === 'failure') failed.push({ name, kind: 'status', state: status.state })
  }
  return { failed, running }
}

/** Adds `review-blocked` to a pull request; GitHub leaves one that carries it as it is. */
export async function addReviewBlocked(ctx, number) {
  await ctx.send(buildAddReviewBlocked(ctx.repo, number))
}

/** `evaluateChecks` of `headSha`'s checks, read from GitHub. */
export async function readFailedChecks(ctx, headSha, landWhen) {
  const checkRuns = parseCheckRuns(await ctx.send(buildGetCheckRuns(ctx.repo, headSha)))
  const statuses = parseCommitStatuses(await ctx.send(buildGetCommitStatus(ctx.repo, headSha)))
  return evaluateChecks({ checkRuns, statuses, landWhen })
}

/**
 * What the coder is told of `failed` (`evaluateChecks`'s): each check with its conclusion or state
 * and, for a check run that is a GitHub Actions job, the end of its log, cut as `ci.mjs` cuts one. A
 * log that cannot be read is said to be so, and the check is still named.
 */
export async function composeCheckFindings(ctx, failed) {
  const lines = []
  for (const check of failed) {
    if (check.kind === 'check-run') {
      lines.push(`Failed check: ${check.name} (check run, conclusion: ${check.conclusion}). This is a failed check, not a review finding.`, '')
      if (check.isActionsJob) {
        let excerpt
        try {
          excerpt = excerptLog(await ctx.send(buildGetJobLog(ctx.repo, check.id)))
        } catch (error) {
          excerpt = `(the job's log could not be read: ${error.message})`
        }
        lines.push(`The job's log, up to its last error line (last ${CI_LOG_EXCERPT_MAX_CHARS} characters at most):`, '', excerpt, '')
      }
    } else {
      lines.push(`Failed check: ${check.name} (commit status, state: ${check.state}). This is a failed check, not a review finding.`, '')
    }
  }
  return lines.join('\n').trimEnd()
}
