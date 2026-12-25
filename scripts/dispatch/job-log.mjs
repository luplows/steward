#!/usr/bin/env node
/**
 * Reading and excerpting one GitHub Actions job's log, shared by `ci.mjs` (steward's own story
 * loop) and `handoff-checks.mjs` (ST-114, a fix of a handoff's pull request whose checks failed),
 * so that the two cannot excerpt a log differently. Neither imports the other for this: `ci.mjs`'s
 * header says the handoff coder's path does not import it, and a test checks that.
 */

const API = 'https://api.github.com'

function repoPath(repo) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) {
    throw new Error(`repo must be "owner/name", got: ${repo}`)
  }
  return `${API}/repos/${repo}`
}

function requireId(name, value) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${value}`)
  }
  return value
}

export function buildGetJobLog(repo, jobId) {
  return { method: 'GET', url: `${repoPath(repo)}/actions/jobs/${requireId('job id', jobId)}/logs` }
}

// The most characters of one failed job's log carried into findings, taken from the end of the
// log once it is cut at its last error line (`excerptLog`).
export const CI_LOG_EXCERPT_MAX_CHARS = 4000

// The runner's annotation for an error. The last one in a failed job's log is
// `##[error]Process completed with exit code N.`, ending the failed step.
const ERROR_ANNOTATION = '##[error]'
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const ANSI_SGR = /\u001b\[[0-9;]*m/g

/**
 * The last `CI_LOG_EXCERPT_MAX_CHARS` characters of `log` up to the end of its last `##[error]`
 * line, or of the whole log when it has none, with colour codes removed. A failed job's log does
 * not end at its failure: the workflow's `if: failure()` artifact upload and the post-job cleanup
 * follow it, so the log's own end usually holds none of the failure and the end of the failed step
 * holds all of it.
 */
export function excerptLog(log) {
  let text = String(log).replace(ANSI_SGR, '')
  const error = text.lastIndexOf(ERROR_ANNOTATION)
  if (error !== -1) {
    const lineEnd = text.indexOf('\n', error)
    if (lineEnd !== -1) text = text.slice(0, lineEnd)
  }
  text = text.trimEnd()
  return text.length <= CI_LOG_EXCERPT_MAX_CHARS ? text : text.slice(text.length - CI_LOG_EXCERPT_MAX_CHARS)
}
