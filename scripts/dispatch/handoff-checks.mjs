#!/usr/bin/env node
/**
 * Which of a head's checks have failed (ST-114), for a fix of a handoff's pull request alongside
 * `scripts/dispatch/handoff-fix.mjs`'s fix of a review's `block`. A check counts as failed only
 * when the project's `landWhen` names it (any check, under `"all-checks"`, as `checks-green.mjs`
 * reads it for landing) and it is a check run `completed` with `conclusion` exactly `failure`, or a
 * commit status whose `state` is exactly `failure`; `review/agent` never counts. Any other
 * conclusion or state (`cancelled`, `timed_out`, `action_required`, `startup_failure`, `stale`,
 * `error`, or still running) does not count, and is reported only as still running, which is what
 * keeps a head from being fixed for its checks before they are all finished (ST-114's AC-2).
 *
 * `composeCheckFindings` names each failed check with its conclusion or state and, for a check run
 * that is a GitHub Actions job, the end of its log (`CI_LOG_EXCERPT_MAX_CHARS`, shared with
 * `ci.mjs` through `job-log.mjs` rather than imported from it: `ci.mjs`'s header says the handoff
 * coder's path does not import it, and a test checks that).
 */
import { LAND_WHEN_ALL, REVIEW_CONTEXT, assertLandWhen, latestByName } from '../land/checks-green.mjs'
import { getCheckRuns, getCommitStatus, getFileContents, getJobLog } from './github.mjs'
import { CI_LOG_EXCERPT_MAX_CHARS, excerptLog } from './job-log.mjs'

const SETTINGS_PATH = 'steward.config.json'

/**
 * The project's `landWhen` as `main`'s `steward.config.json` has it, read through GitHub the way
 * landing reads it (ST-114's AC-1): `getFileContents` at `ref=main`. Throws, naming the file, when
 * it cannot be read, is not valid JSON, or its `landWhen` is not what `assertLandWhen` accepts.
 */
export async function readLandWhen(ctx, repo) {
  let text
  try {
    text = await getFileContents(ctx, SETTINGS_PATH, 'main')
  } catch (error) {
    throw new Error(`${SETTINGS_PATH} on ${repo}'s main cannot be read: ${error.message}`)
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new Error(`${SETTINGS_PATH} on ${repo}'s main is not valid JSON: ${error.message}`)
  }
  assertLandWhen(data?.landWhen)
  return data.landWhen
}

/**
 * The checks at a head that `landWhen` names, evaluated per the module header. Resolves `{ failed,
 * waiting }`: `failed`, each `{ name, kind: 'check-run' | 'status', conclusion, state, id,
 * isActionsJob }` (only the fields `kind` gives), oldest-named first; `waiting`, whether a named
 * check is not yet finished.
 */
export function evaluateChecks({ checkRuns, statuses, landWhen }) {
  assertLandWhen(landWhen)
  const runByName = latestByName(checkRuns, (r) => r.name)
  const statusByName = latestByName(statuses, (s) => s.context)
  const names = new Set([...runByName.keys(), ...statusByName.keys()])
  names.delete(REVIEW_CONTEXT)
  const required = (landWhen === LAND_WHEN_ALL ? [...names] : landWhen).filter((n) => n !== REVIEW_CONTEXT)

  const failed = []
  let waiting = false
  for (const name of required) {
    const run = runByName.get(name)
    const status = statusByName.get(name)
    if (run && run.status !== 'completed') waiting = true
    if (status && status.state === 'pending') waiting = true
    if (run && run.status === 'completed' && run.conclusion === 'failure') {
      failed.push({ name, kind: 'check-run', conclusion: run.conclusion, id: run.id, isActionsJob: run.isActionsJob })
    }
    if (status && status.state === 'failure') failed.push({ name, kind: 'status', state: status.state, id: status.id })
  }
  return { failed, waiting }
}

/** `evaluateChecks` read live from GitHub, for `headSha`. */
export async function readFailedChecks(ctx, headSha, landWhen) {
  const [checkRuns, statuses] = [await getCheckRuns(ctx, headSha), await getCommitStatus(ctx, headSha)]
  return evaluateChecks({ checkRuns, statuses, landWhen })
}

/**
 * Findings text naming each of `failed` (`evaluateChecks`'s), with its conclusion or state, and,
 * for a check run that is a GitHub Actions job, the end of its log. A log that cannot be read says
 * so instead of failing the whole composition.
 */
export async function composeCheckFindings(ctx, failed) {
  const lines = []
  for (const check of failed) {
    if (check.kind === 'check-run') {
      lines.push(`Failed check: ${check.name} (check run, conclusion: ${check.conclusion}). This is a failed check, not a review finding.`, '')
      if (check.isActionsJob) {
        let excerpt
        try {
          excerpt = excerptLog(await getJobLog(ctx, check.id))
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
