// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { addReviewBlocked, composeCheckFindings, createFixContext, evaluateChecks, readFailedChecks } from './handoff-checks.mjs'
import { CI_LOG_EXCERPT_MAX_CHARS } from './job-log.mjs'

const run = (name, conclusion, extra = {}) => ({ id: 1, name, status: 'completed', conclusion, isActionsJob: true, ...extra })
const status = (context, state, id = 1) => ({ id, context, state })
const names = (result) => result.failed.map((c) => c.name)
const read = ({ checkRuns = [], statuses = [], landWhen = 'all-checks' }) => evaluateChecks({ checkRuns, statuses, landWhen })

describe('ST-114/AC-1: which checks have failed', () => {
  it('ST-114/AC-1: a completed run that concluded failure and a status that is failure have failed, each with what it said', () => {
    expect(read({ checkRuns: [run('test', 'failure', { id: 5 })], statuses: [status('build', 'failure')] })).toEqual({
      failed: [
        { name: 'test', kind: 'check-run', conclusion: 'failure', id: 5, isActionsJob: true },
        { name: 'build', kind: 'status', state: 'failure' },
      ],
      running: false,
    })
  })

  it.each(['success', 'neutral', 'skipped', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'])(
    'ST-114/AC-1: a run that concluded %s has not failed and is not running', (conclusion) => {
      expect(read({ checkRuns: [run('test', conclusion)] })).toEqual({ failed: [], running: false })
    })

  it('ST-114/AC-1: a status that is error or success has not failed, and one that is pending is running', () => {
    expect(read({ statuses: [status('a', 'error'), status('b', 'success')] })).toEqual({ failed: [], running: false })
    expect(read({ statuses: [status('a', 'pending')] })).toEqual({ failed: [], running: true })
  })

  it.each(['queued', 'in_progress', 'waiting'])('ST-114/AC-1: a run that is %s is running', (state) => {
    expect(read({ checkRuns: [run('test', null, { status: state })] })).toEqual({ failed: [], running: true })
  })

  it('ST-114/AC-1: only the checks landWhen names are read, failed or running', () => {
    const checkRuns = [run('test', 'failure'), run('lint', 'failure'), run('slow', null, { status: 'queued' })]
    expect(names(read({ checkRuns }))).toEqual(['test', 'lint'])
    expect(read({ checkRuns }).running).toBe(true)
    expect(names(read({ checkRuns, landWhen: ['lint'] }))).toEqual(['lint'])
    expect(read({ checkRuns, landWhen: ['lint'] }).running).toBe(false)
  })

  it('ST-114/AC-1: review/agent never counts, even when landWhen names it', () => {
    const statuses = [status('review/agent', 'failure')]
    expect(read({ statuses })).toEqual({ failed: [], running: false })
    expect(read({ statuses, landWhen: ['review/agent'] })).toEqual({ failed: [], running: false })
    expect(read({ statuses: [status('review/agent', 'pending')] }).running).toBe(false)
  })

  it('ST-114/AC-1: of several runs of one name the latest is read', () => {
    expect(read({ checkRuns: [run('test', 'failure', { id: 1 }), run('test', 'success', { id: 2 })] }).failed).toEqual([])
    expect(names(read({ checkRuns: [run('test', 'failure', { id: 2 }), run('test', 'success', { id: 1 })] }))).toEqual(['test'])
  })

  it('ST-114/AC-2: a named check the head does not have is neither failed nor running', () => {
    expect(read({ checkRuns: [run('test', 'failure')], landWhen: ['test', 'never-reported'] })).toMatchObject({ running: false, failed: [{ name: 'test' }] })
  })

  it('ST-114/AC-1: settings whose landWhen is not one are refused', () => {
    expect(() => read({ landWhen: [] })).toThrow(/landWhen/)
  })
})

describe('ST-114: the requests to GitHub', () => {
  const SHA = 'a'.repeat(40)
  const base = 'https://api.github.com/repos/acme/widgets'
  const ctxWith = (...answers) => {
    const urls = []
    const inits = []
    const fetch = async (url, init) => { urls.push(url); inits.push(init); const json = answers.shift(); return { ok: true, status: 200, json: async () => json, text: async () => json } }
    return { urls, inits, ctx: createFixContext({ repo: 'acme/widgets', fetch, getToken: async () => 't' }) }
  }

  it('ST-114/AC-1: a head\'s check runs and statuses are read, and a run says whether it is a GitHub Actions job', async () => {
    const { urls, ctx } = ctxWith(
      { total_count: 2, check_runs: [
        { id: 5, name: 'test', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' }, output: {} },
        { id: 6, name: 'scan', status: 'completed', conclusion: 'failure', app: { slug: 'other' } },
      ] },
      { total_count: 1, statuses: [{ id: 9, context: 'build', state: 'pending', description: 'x' }] },
    )
    expect(await readFailedChecks(ctx, SHA, 'all-checks')).toEqual({
      failed: [
        { name: 'test', kind: 'check-run', conclusion: 'failure', id: 5, isActionsJob: true },
        { name: 'scan', kind: 'check-run', conclusion: 'failure', id: 6, isActionsJob: false },
      ],
      running: true,
    })
    expect(urls).toEqual([`${base}/commits/${SHA}/check-runs?per_page=100`, `${base}/commits/${SHA}/status?per_page=100`])
  })

  it('ST-114/AC-1: a response that lists fewer than it counts is refused, as the rest could hold a failure', async () => {
    await expect(readFailedChecks(ctxWith({ total_count: 101, check_runs: [] }).ctx, SHA, 'all-checks')).rejects.toThrow('101 check runs and only 0')
    await expect(readFailedChecks(ctxWith({ total_count: 0, check_runs: [] }, { total_count: 101, statuses: [] }).ctx, SHA, 'all-checks')).rejects.toThrow('101 statuses and only 0')
  })

  it('ST-114/AC-4: a job\'s log is read as text', async () => {
    const { urls, ctx } = ctxWith('the failure')
    expect(await composeCheckFindings(ctx, [{ name: 'test', kind: 'check-run', conclusion: 'failure', id: 5, isActionsJob: true }])).toContain('the failure')
    expect(urls).toEqual([`${base}/actions/jobs/5/logs`])
  })

  it('ST-114/AC-3: review-blocked is added to a pull request', async () => {
    const { urls, inits, ctx } = ctxWith([])
    await addReviewBlocked(ctx, 7)
    expect(urls).toEqual([`${base}/issues/7/labels`])
    expect(inits[0].method).toBe('POST')
    expect(JSON.parse(inits[0].body)).toEqual({ labels: ['review-blocked'] })
    await expect(addReviewBlocked(ctx, 0)).rejects.toThrow(/positive integer/)
  })

  it('ST-114: any other request, another label or a removal among them, is refused before any network call', async () => {
    const { urls, ctx } = ctxWith()
    const refused = [
      { method: 'POST', url: `${base}/issues/7/labels`, body: { labels: ['other'] } },
      { method: 'POST', url: `${base}/issues/7/labels`, body: { labels: ['review-blocked', 'other'] } },
      { method: 'POST', url: `${base}/issues/7/labels` },
      { method: 'PUT', url: `${base}/issues/7/labels`, body: { labels: ['review-blocked'] } },
      { method: 'DELETE', url: `${base}/issues/7/labels/review-blocked` },
      { method: 'POST', url: `${base}/actions/jobs/5/rerun` },
      { method: 'POST', url: `${base}/statuses/${SHA}`, body: { state: 'success' } },
      { method: 'GET', url: `${base}/commits/main/check-runs?per_page=100` },
      { method: 'GET', url: `${base}/actions/jobs/5/logs`, body: {} },
      { method: 'GET', url: 'https://api.github.com/repos/acme/other/actions/jobs/5/logs' },
    ]
    for (const request of refused) await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(urls).toEqual([])
  })
})

describe('ST-114/AC-4: what the coder is told of failed checks', () => {
  const failed = (extra) => [{ name: 'test', kind: 'check-run', conclusion: 'failure', id: 5, isActionsJob: true, ...extra }]
  const ctxOf = (log) => {
    const sent = []
    return { sent, repo: 'acme/widgets', async send(request) { sent.push(request.url); if (log instanceof Error) throw log; return log } }
  }

  it('ST-114/AC-4: a GitHub Actions job is named with its conclusion and the end of its log, cut at the length ci.mjs cuts to', async () => {
    const ctx = ctxOf(`START${'x'.repeat(CI_LOG_EXCERPT_MAX_CHARS)}the failure\n##[error]Process completed with exit code 1.\nPost job cleanup`)
    const text = await composeCheckFindings(ctx, failed())
    expect(ctx.sent).toEqual(['https://api.github.com/repos/acme/widgets/actions/jobs/5/logs'])
    expect(text).toContain('Failed check: test (check run, conclusion: failure)')
    expect(text).toContain('the failure\n##[error]Process completed with exit code 1.')
    expect(text).not.toContain('Post job cleanup')
    expect(text).not.toContain('START')
    expect(text.split('\n\n').at(-1)).toHaveLength(CI_LOG_EXCERPT_MAX_CHARS)
  })

  it('ST-114/AC-4: a run that is no Actions job and a commit status are named, and no log is asked for', async () => {
    const ctx = ctxOf('unused')
    const text = await composeCheckFindings(ctx, [...failed({ name: 'scan', isActionsJob: false }), { name: 'build', kind: 'status', state: 'failure' }])
    expect(text).toContain('Failed check: scan (check run, conclusion: failure)')
    expect(text).toContain('Failed check: build (commit status, state: failure)')
    expect(ctx.sent).toEqual([])
  })

  it('ST-114/AC-4: a log that cannot be read is said to be so, and the check is still named', async () => {
    const text = await composeCheckFindings(ctxOf(new Error('410 Gone')), failed())
    expect(text).toContain('Failed check: test')
    expect(text).toContain("the job's log could not be read: 410 Gone")
  })

  it('ST-114/AC-4: the length is imported, not restated', () => {
    const source = (name) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8')
    for (const name of ['./handoff-checks.mjs', './ci.mjs']) {
      expect(source(name)).toMatch(/import \{[^}]*CI_LOG_EXCERPT_MAX_CHARS[^}]*\} from '\.\/job-log\.mjs'/)
      expect(source(name)).not.toMatch(/CI_LOG_EXCERPT_MAX_CHARS =/)
    }
  })
})
