// @vitest-environment node

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ROUND_BOUND } from '../land/apply-review-blocked.mjs'
import { coordinatorPath, codingTurn, main as coordinatorMain, runCoordinator, stopRequestPath } from './coordinator.mjs'
import { composeMarkerComment, parseMarkerComment } from './github.mjs'
import { codeNextFix, executeFix, githubReader, interruptFixes, selectFix } from './handoff-fix.mjs'
import { handoffRecord, readRaw, writeHandoffs } from './handoff-fixture.mjs'
import { handoffBranch } from './handoff-coder.mjs'
import { handoffsPath, main as handoffMain, readHandoffs } from './handoff.mjs'
import { ownedCheckoutPath, projectsPath } from './project.mjs'
import { fixtureSettings, fixtureUserConfig } from './settings-fixture.mjs'

const REPO = 'acme/widgets'
const BLOCKED = 'b'.repeat(40)

let base
const GIT_ENV = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']
const savedEnv = {}
beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), 'steward-fix-'))
  for (const name of GIT_ENV) savedEnv[name] = process.env[name]
  const globalConfig = path.join(base, 'gitconfig')
  writeFileSync(globalConfig, '[user]\n\tname = Crew\n\temail = crew@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n')
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  process.env.GIT_CONFIG_NOSYSTEM = '1'
})
afterAll(() => {
  for (const name of GIT_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
  rmSync(base, { recursive: true, force: true })
})

let counter = 0
const fresh = (name) => {
  const dir = path.join(base, `${name}-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
let tick = 0
const now = () => new Date(Date.UTC(2026, 11, 10, 12, 0, ++tick))

// ------------------------------------------------------------ records and GitHub

const completed = (order = 1, extra = {}) => {
  const h = handoffRecord({ order, repo: REPO, status: 'completed' })
  return {
    ...h,
    completion: {
      admissionId: `adm-${order}`, at: '2026-12-01T10:00:00.000Z', branch: handoffBranch(h), headSha: 'a'.repeat(40),
      pr: { number: 10 + order, url: `https://github.com/${REPO}/pull/${10 + order}` }, draft: false,
    },
    ...extra,
  }
}

/** A home with `REPO` activated (the record only: selection reads no checkout) and `handoffs`. */
function homeWith(handoffs) {
  const home = fresh('home')
  mkdirSync(path.dirname(projectsPath(home)), { recursive: true })
  writeFileSync(projectsPath(home), JSON.stringify({ projects: [{ repo: REPO, checkout: path.join(home, 'c'), ownedCheckout: ownedCheckoutPath(home, REPO) }] }))
  writeHandoffs(home, handoffs)
  return home
}

const comment = (verdict, headSha, { at = '2026-12-02T10:00:00.000Z', assoc = 'OWNER', findings = 'Item 1: the greeting is wrong.' } = {}) => {
  const body = composeMarkerComment({ headSha, verdict, findings })
  return { id: ++counter, author: 'reviewer', authorAssociation: assoc, createdAt: at, body, marker: parseMarkerComment(body) }
}

/**
 * What GitHub says of each pull request, by number: `{ pull, comments, removals, checks }`, `checks`
 * being `evaluateChecks`'s result at the pull request's head (none failed or running unless given).
 * `labelled` lists the pull requests given `review-blocked`.
 */
function fakeGithub(pulls) {
  const of = (n) => pulls[n] ?? pulls.default
  const labelled = []
  return {
    labelled,
    pull: async (repo, n) => of(n).pull,
    comments: async (repo, n) => of(n).comments,
    removals: async (repo, n) => of(n).removals ?? [],
    checksAt: async (repo, headSha) => Object.values(pulls).find((p) => p.pull.headSha === headSha)?.checks ?? { failed: [], running: false },
    checkFindings: async (repo, failed) => failed.map((c) => `Failed check: ${c.name}`).join('\n\n'),
    addReviewBlocked: async (repo, n) => { labelled.push(n) },
  }
}
const OPEN = (h, headSha = BLOCKED, extra = {}) => ({ state: 'open', draft: false, headRef: h.completion.branch, headSha, labels: [], ...extra })
const blockedPull = (h, comments, { pull = {}, removals = [], checks } = {}) => ({ pull: OPEN(h, BLOCKED, pull), comments, removals, checks })

const PICKED = { ok: true, machine: {}, choice: { name: 'sonnet', tool: 'claude', model: 'sonnet' }, ran: {} }
const turn = (home, github, { execute, ...over } = {}) => {
  const exec = vi.fn(execute ?? (async () => ({ status: 'pushed', headSha: 'c'.repeat(40) })))
  const reports = []
  const admitted = { count: 0 }
  const go = (extra = {}) => codeNextFix({
    homedir: home, now, newId: () => `fix-${++counter}`, execute: exec, pick: async () => PICKED, selectOptions: { github },
    admit: (job) => { admitted.count += 1; Promise.resolve().then(job); return true },
    report: (fields) => reports.push(fields),
    ...over, ...extra,
  })
  return Object.assign(go, { exec, reports, admitted })
}

const fixesOf = (home, id = 'H-1') => readRaw(home).find((h) => h.id === id).fixes

// ------------------------------------------------------------------- AC-1, AC-2

describe('ST-111/AC-1: which pull requests are fixed', () => {
  const h = completed()
  const block = () => [comment('block', BLOCKED)]
  const cases = {
    'its handoff is not completed': () => ({ handoffs: [handoffRecord({ order: 1, repo: REPO })], github: { default: blockedPull(h, block()) } }),
    'it is closed': () => ({ github: { default: blockedPull(h, block(), { pull: { state: 'closed' } }) } }),
    'it is a draft': () => ({ github: { default: blockedPull(h, block(), { pull: { draft: true } }) } }),
    'it carries review-blocked': () => ({ github: { default: blockedPull(h, block(), { pull: { labels: ['review-blocked'] } }) } }),
    'its head is not the handoff\'s branch': () => ({ github: { default: blockedPull(h, block(), { pull: { headRef: 'someone/else' } }) } }),
    'the latest verdict at its head is a pass': () => ({ github: { default: blockedPull(h, [comment('block', BLOCKED), comment('pass', BLOCKED, { at: '2026-12-03T10:00:00.000Z' })]) } }),
    'the only block is for another head': () => ({ github: { default: blockedPull(h, [comment('block', 'e'.repeat(40))]) } }),
    'the block is not from an honoured author': () => ({ github: { default: blockedPull(h, [comment('block', BLOCKED, { assoc: 'NONE' })]) } }),
    'there is no verdict': () => ({ github: { default: blockedPull(h, []) } }),
    'the blocks are at the bound': () => ({
      github: { default: blockedPull(h, Array.from({ length: ROUND_BOUND }, (_, i) => comment('block', BLOCKED, { at: `2026-12-0${i + 2}T10:00:00.000Z` }))) },
    }),
    'a fix is recorded at that head': () => ({
      handoffs: [completed(1, { fixes: [{ id: 'fix-old', pr: h.completion.pr, headSha: BLOCKED, round: 1, at: '2026-12-02T11:00:00.000Z', outcome: 'stopped', endedAt: '2026-12-02T12:00:00.000Z', newHeadSha: null, reason: 'it stopped' }] })],
      github: { default: blockedPull(h, block()) },
    }),
  }

  it('ST-111/AC-1: with all the conditions, one fix is admitted, with the round, the rounds remaining and the findings', async () => {
    const home = homeWith([h])
    const t = turn(home, fakeGithub({ default: blockedPull(h, block()) }))
    const result = await t()
    expect(result).toMatchObject({ status: 'fix-pushed', handoffId: 'H-1', headSha: 'c'.repeat(40) })
    expect(t.exec).toHaveBeenCalledTimes(1)
    expect(t.exec.mock.calls[0][0].fix).toMatchObject({ pr: h.completion.pr, headSha: BLOCKED, round: 1, roundsRemaining: ROUND_BOUND - 2, branch: h.completion.branch })
    expect(t.exec.mock.calls[0][0].fix.findings).toContain('Item 1: the greeting is wrong.')
    expect(t.exec.mock.calls[0][0].fix.findings).not.toContain('agent-review')
  })

  it.each(Object.keys(cases))('ST-111/AC-1: no fix is admitted when %s', async (name) => {
    const { handoffs = [h], github } = cases[name]()
    const home = homeWith(handoffs)
    const t = turn(home, fakeGithub(github))
    expect(await t()).toMatchObject({ status: 'none' })
    expect(t.exec).not.toHaveBeenCalled()
    expect(t.admitted.count).toBe(0)
    expect(readRaw(home).every((x) => (x.fixes ?? []).every((f) => f.id === 'fix-old'))).toBe(true)
  })

  it('ST-111/AC-1: a pull request no handoff produced is never fixed, and one of an unactivated project is not', async () => {
    const home = homeWith([])
    const t = turn(home, fakeGithub({ default: blockedPull(h, block()) }))
    expect(await t()).toMatchObject({ status: 'none' })
    const other = homeWith([completed(1, { repo: 'acme/gadgets' })])
    expect(await turn(other, fakeGithub({ default: blockedPull(h, block()) }))()).toMatchObject({ status: 'none' })
  })

  it('ST-111/AC-1: the pull requests at the bound are listed for status and fixed no more', async () => {
    const labelled = completed(1)
    const atBound = completed(2)
    const home = homeWith([labelled, atBound])
    const threeBlocks = Array.from({ length: ROUND_BOUND }, (_, i) => comment('block', BLOCKED, { at: `2026-12-0${i + 2}T10:00:00.000Z` }))
    const t = turn(home, fakeGithub({
      11: blockedPull(labelled, block(), { pull: { labels: ['review-blocked'] } }),
      12: blockedPull(atBound, threeBlocks),
    }))
    expect(await t()).toMatchObject({ status: 'none' })
    const listed = t.reports.find((r) => r.fixesAtBound).fixesAtBound
    expect(listed.map((e) => [e.handoffId, e.number])).toEqual([['H-1', 11], ['H-2', 12]])
    expect(listed[0].reason).toContain('review-blocked')
    expect(listed[1].reason).toContain(`${ROUND_BOUND} blocking verdicts`)
    // Only a removal of the label starts the count again: a new head does not.
    expect(listed[1].reason).toContain('only removing review-blocked starts the count again, and a new head does not')
    expect(listed[1].reason).not.toMatch(/pushes to the branch/)
  })

  it('ST-111/AC-5: a pull request that cannot be read is reported, with the problem, and the turn goes on to handoffs', async () => {
    const home = homeWith([h])
    const failing = { pull: async () => { throw new Error('GitHub answered 502') }, comments: async () => [], removals: async () => [] }
    const t = turn(home, failing)
    const result = await t()
    expect(result).toMatchObject({ status: 'none', problem: expect.stringContaining('GitHub answered 502') })
    expect(t.reports.find((r) => r.fixProblems).fixProblems).toEqual([{ repo: REPO, handoffId: 'H-1', number: 11, reason: 'GitHub answered 502' }])
    expect(t.exec).not.toHaveBeenCalled()
  })

  it('ST-111/AC-6: after a removal of review-blocked the count starts again, and a fix is admitted at the bound\'s count', async () => {
    const home = homeWith([h])
    const old = Array.from({ length: ROUND_BOUND }, (_, i) => comment('block', BLOCKED, { at: `2026-12-0${i + 2}T10:00:00.000Z` }))
    const github = fakeGithub({ default: blockedPull(h, old, { removals: [{ createdAt: '2026-12-08T10:00:00.000Z' }] }) })
    const t = turn(home, github)
    expect(await t()).toMatchObject({ status: 'fix-pushed' })
    expect(t.exec.mock.calls[0][0].fix).toMatchObject({ round: 0, roundsRemaining: ROUND_BOUND - 1 })
  })

  it('ST-111/AC-3: the fix at ROUND_BOUND less one blocks is told it is the last, with no rounds remaining', async () => {
    const home = homeWith([h])
    const two = Array.from({ length: ROUND_BOUND - 1 }, (_, i) => comment('block', BLOCKED, { at: `2026-12-0${i + 2}T10:00:00.000Z` }))
    const t = turn(home, fakeGithub({ default: blockedPull(h, two) }))
    await t()
    expect(t.exec.mock.calls[0][0].fix).toMatchObject({ round: ROUND_BOUND - 1, roundsRemaining: 0 })
  })

  it('ST-111/AC-2: among fixes, the pull request blocked longest ago is fixed first', async () => {
    const first = completed(1)
    const second = completed(2)
    const home = homeWith([first, second])
    const github = fakeGithub({
      11: blockedPull(first, [comment('block', BLOCKED, { at: '2026-12-05T10:00:00.000Z' })]),
      12: blockedPull(second, [comment('block', BLOCKED, { at: '2026-12-03T10:00:00.000Z' })]),
    })
    const { candidates } = await selectFix({ homedir: home, github })
    expect(candidates.map((c) => c.handoff.id)).toEqual(['H-2', 'H-1'])
  })

  it('ST-111/AC-2: a fix is admitted before an eligible pending handoff, and a pending handoff is coded when there is none', async () => {
    const home = homeWith([h, handoffRecord({ order: 2, repo: REPO })])
    const code = vi.fn(async () => ({ status: 'completed', handoffId: 'H-2' }))
    const fixTurn = (github) => (args) => codeNextFix({ ...args, now, pick: async () => PICKED, execute: async () => ({ status: 'pushed', headSha: 'c'.repeat(40) }), selectOptions: { github } })
    const admit = (job) => { Promise.resolve().then(job); return true }
    const viaTurn = (github) => {
      const turnFn = codingTurn(home, { fix: (args) => fixTurn(github)(args), code })
      return turnFn({ admit, report: () => {} })
    }
    expect(await viaTurn(fakeGithub({ default: blockedPull(h, block()) }))).toMatchObject({ status: 'fix-pushed', handoffId: 'H-1' })
    expect(code).not.toHaveBeenCalled()
    // The fix is recorded, so the head is not fixed again, and the handoff is coded.
    expect(await viaTurn(fakeGithub({ default: blockedPull(h, block()) }))).toMatchObject({ status: 'completed', handoffId: 'H-2' })
    expect(code).toHaveBeenCalledTimes(1)
  })
})

describe('ST-114: a fix of failed checks', () => {
  const h = completed()
  const FAILED = { failed: [{ name: 'test', kind: 'check-run', conclusion: 'failure', id: 5, isActionsJob: true }], running: false }
  const passed = () => [comment('pass', BLOCKED)]
  /** A fix of the pull request of `h` at an earlier head, as the record has it once it ended. */
  const earlier = (id, cause, extra = {}) => ({
    id, pr: h.completion.pr, headSha: 'd'.repeat(40), round: 1, ...(cause && { cause }), at: '2026-12-02T11:00:00.000Z',
    outcome: 'pushed', endedAt: '2026-12-02T12:00:00.000Z', newHeadSha: BLOCKED, reason: null, ...extra,
  })
  const blocks = (n, head = 'd'.repeat(40)) => Array.from({ length: n }, (_, i) => comment('block', head, { at: `2026-12-0${i + 1}T10:00:00.000Z` }))

  it.each(['pass', 'pass-with-observations'])('ST-114/AC-2, AC-5: a failed check at a head with the verdict %s admits a fix, recorded with the cause checks', async (verdict) => {
    const home = homeWith([h])
    const github = fakeGithub({ default: blockedPull(h, [comment(verdict, BLOCKED)], { checks: FAILED }) })
    let seen
    const t = turn(home, github, { execute: async () => { seen = fixesOf(home); return { status: 'pushed', headSha: 'c'.repeat(40) } } })
    expect(await t()).toMatchObject({ status: 'fix-pushed' })
    // This fix is itself counted, so it is round 1, and two more may follow it.
    expect(t.exec.mock.calls[0][0].fix).toMatchObject({ cause: 'checks', round: 1, roundsRemaining: ROUND_BOUND - 1, findings: 'Failed check: test' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ cause: 'checks', headSha: BLOCKED })
    expect(seen[0].outcome).toBeUndefined()
    expect(t.reports.find((r) => r.fixActive).fixActive).toMatchObject({ cause: 'checks' })
    expect(() => readHandoffs(handoffsPath(home))).not.toThrow()
    expect(await t()).toMatchObject({ status: 'none' })
    expect(github.labelled).toEqual([])
  })

  it.each([
    ['no check has failed', passed, { failed: [], running: false }],
    ['a check is still running', passed, { ...FAILED, running: true }],
    ['the head has no verdict', () => [], FAILED],
    ['the only verdict is for another head', () => [comment('pass', 'e'.repeat(40))], FAILED],
    ['the verdict is not from an honoured author', () => [comment('pass', BLOCKED, { assoc: 'NONE' })], FAILED],
  ])('ST-114/AC-2: no fix is admitted when %s', async (_why, comments, checks) => {
    const t = turn(homeWith([h]), fakeGithub({ default: blockedPull(h, comments(), { checks }) }))
    expect(await t()).toMatchObject({ status: 'none' })
    expect(t.exec).not.toHaveBeenCalled()
  })

  it('ST-114/AC-2, AC-4, AC-5: a head with a block and a failed check gets one fix, cause both, the verdict\'s findings first', async () => {
    const home = homeWith([h])
    const t = turn(home, fakeGithub({ default: blockedPull(h, [comment('block', BLOCKED)], { checks: FAILED }) }))
    expect(await t()).toMatchObject({ status: 'fix-pushed' })
    const { fix } = t.exec.mock.calls[0][0]
    expect(fix).toMatchObject({ cause: 'both', round: 1, roundsRemaining: ROUND_BOUND - 2 })
    expect(fix.findings.indexOf('Item 1: the greeting is wrong.')).toBeGreaterThanOrEqual(0)
    expect(fix.findings.indexOf('Failed check: test')).toBeGreaterThan(fix.findings.indexOf('Item 1'))
    expect(fixesOf(home).map((f) => f.cause)).toEqual(['both'])
    expect(await t()).toMatchObject({ status: 'none' })
  })

  it('ST-114/AC-2: a blocked head does not wait for a check that is still running', async () => {
    const t = turn(homeWith([h]), fakeGithub({ default: blockedPull(h, [comment('block', BLOCKED)], { checks: { failed: [], running: true } }) }))
    expect(await t()).toMatchObject({ status: 'fix-pushed' })
    expect(t.exec.mock.calls[0][0].fix.cause).toBe('review')
  })

  it('ST-114/AC-3: with two blocks and one checks fix recorded, no fix is admitted and review-blocked is added; after its removal one is admitted', async () => {
    const handoff = completed(1, { fixes: [earlier('fix-1', 'checks')] })
    const comments = [...blocks(ROUND_BOUND - 1), comment('pass', BLOCKED, { at: '2026-12-05T10:00:00.000Z' })]
    const home = homeWith([handoff])
    const github = fakeGithub({ default: blockedPull(h, comments, { checks: FAILED }) })
    const t = turn(home, github)
    expect(await t()).toMatchObject({ status: 'none' })
    expect(t.exec).not.toHaveBeenCalled()
    expect(github.labelled).toEqual([11])
    const [listed] = t.reports.find((r) => r.fixesAtBound).fixesAtBound
    expect(listed).toMatchObject({ handoffId: 'H-1', number: 11, headSha: BLOCKED })
    expect(listed.reason).toContain('2 blocking verdicts and 1 fixes of failed checks alone')
    expect(listed.reason).toContain('only removing review-blocked starts the count again')
    // Labelled, it is listed and not labelled again.
    const again = fakeGithub({ default: blockedPull(h, comments, { checks: FAILED, pull: { labels: ['review-blocked'] } }) })
    expect(await turn(home, again)()).toMatchObject({ status: 'none' })
    expect(again.labelled).toEqual([])
    const removed = fakeGithub({ default: blockedPull(h, comments, { checks: FAILED, removals: [{ createdAt: '2026-12-06T10:00:00.000Z' }] }) })
    const after = turn(home, removed)
    expect(await after()).toMatchObject({ status: 'fix-pushed' })
    expect(after.exec.mock.calls[0][0].fix).toMatchObject({ round: 1, roundsRemaining: ROUND_BOUND - 1 })
    expect(removed.labelled).toEqual([])
  })

  it('ST-114/AC-3: failed checks alone reach the bound: three are fixed, the last told none remain, and the next head gets the label', async () => {
    const home = homeWith([h])
    const heads = [BLOCKED, '1'.repeat(40), '2'.repeat(40), '3'.repeat(40)]
    const told = []
    for (const [i, head] of heads.entries()) {
      const github = fakeGithub({ default: { pull: OPEN(h, head), comments: [comment('pass', head)], checks: FAILED } })
      const t = turn(home, github, { execute: async ({ fix }) => { told.push([fix.round, fix.roundsRemaining]); return { status: 'pushed', headSha: heads[i + 1] } } })
      expect((await t()).status).toBe(i < ROUND_BOUND ? 'fix-pushed' : 'none')
      expect(github.labelled).toEqual(i < ROUND_BOUND ? [] : [11])
    }
    expect(told).toEqual([[1, 2], [2, 1], [3, 0]])
  })

  it('ST-114/AC-3: only fixes with the cause checks are counted, of this pull request, and an entry with no cause is a review\'s', async () => {
    const other = { number: 99, url: `https://github.com/${REPO}/pull/99` }
    const handoff = completed(1, { fixes: [earlier('fix-1', undefined), earlier('fix-2', 'review'), earlier('fix-3', 'both'), earlier('fix-4', 'checks', { pr: other }), earlier('fix-5', 'checks')] })
    const { candidates } = await selectFix({ homedir: homeWith([handoff]), github: fakeGithub({ default: blockedPull(h, passed(), { checks: FAILED }) }) })
    expect(candidates.map(({ round, roundsRemaining, cause }) => ({ round, roundsRemaining, cause }))).toEqual([{ round: 2, roundsRemaining: ROUND_BOUND - 2, cause: 'checks' }])
  })

  it('ST-114/AC-3: at the bound, a head that needs no fix is neither labelled nor listed, and one that has had its fix is listed and not labelled', async () => {
    const spent = (extra) => completed(1, { fixes: ['fix-1', 'fix-2'].map((id) => earlier(id, 'checks')).concat(earlier('fix-3', 'checks', extra)) })
    const green = fakeGithub({ default: blockedPull(h, passed()) })
    expect(await selectFix({ homedir: homeWith([spent({})]), github: green })).toEqual({ candidates: [], atBound: [], problems: [] })
    expect(green.labelled).toEqual([])
    const fixed = fakeGithub({ default: blockedPull(h, passed(), { checks: FAILED }) })
    const { candidates, atBound } = await selectFix({ homedir: homeWith([spent({ headSha: BLOCKED, outcome: 'no-change', newHeadSha: null, reason: 'the coder committed nothing' })]), github: fixed })
    expect(candidates).toEqual([])
    expect(atBound).toHaveLength(1)
    expect(atBound[0].reason).toContain('this head has had its fix')
    expect(fixed.labelled).toEqual([])
  })

  it('ST-114/AC-3: a label that cannot be added is said where the pull request is listed at the bound', async () => {
    const github = fakeGithub({ default: blockedPull(h, blocks(ROUND_BOUND, BLOCKED)) })
    github.addReviewBlocked = async () => { throw new Error('GitHub answered 403') }
    const { atBound, problems } = await selectFix({ homedir: homeWith([h]), github })
    expect(atBound).toHaveLength(1)
    expect(atBound[0].reason).toContain('review-blocked could not be added, and a later scan tries again: GitHub answered 403')
    expect(problems).toEqual([])
  })

  it('ST-114/AC-1: landWhen is read from the settings of the owned checkout once it is at main, once for a project in a selection', async () => {
    const home = homeWith([])
    const owned = ownedCheckoutPath(home, REPO)
    const updated = []
    const updateCheckout = async (dir) => {
      updated.push(dir)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'steward.config.json'), JSON.stringify(fixtureSettings({ repo: REPO, landWhen: ['test'] })))
    }
    const createChecksContext = ({ repo }) => ({ repo, async send({ url }) {
      return url.includes('/check-runs') ? { total_count: 2, check_runs: ['test', 'lint'].map((name, id) => ({ id: id + 1, name, status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } })) } : { total_count: 0, statuses: [] }
    } })
    const reader = githubReader({ homedir: home, createChecksContext, updateCheckout })
    expect((await reader.checksAt(REPO, BLOCKED)).failed.map((c) => c.name)).toEqual(['test'])
    await reader.checksAt(REPO, BLOCKED)
    expect(updated).toEqual([owned])
    const broken = githubReader({ homedir: home, createChecksContext, updateCheckout: async () => { throw new Error('no network') } })
    await expect(broken.checksAt(REPO, BLOCKED)).rejects.toThrow('could not be read from the settings on main: no network')
  })

  it('ST-114/AC-5: status, list and show give the cause, and an entry with none reads as review', async () => {
    const stopped = (id, cause) => earlier(id, cause, { outcome: 'stopped', newHeadSha: null, reason: 'it stopped' })
    const head = 'd'.repeat(40)
    for (const [cause, said, json] of [[undefined, 'blocked', 'review'], ['review', 'blocked', 'review'], ['checks', 'checks failed', 'checks'], ['both', 'blocked and checks failed', 'both']]) {
      const home = homeWith([completed(1, { fixes: [stopped('fix-1', cause)] })])
      const lines = []
      const io = { homedir: home, out: (l) => lines.push(l), err: () => {}, now, env: {} }
      await handoffMain(['show', 'H-1'], io)
      await handoffMain(['list'], io)
      await coordinatorMain(['status'], io)
      const text = lines.join('\n')
      expect(text.split(`fix: round 1 of pull request #11, ${said} at head ${head}: stopped`)).toHaveLength(3)
      expect(text).toContain(`Fix stopped: ${REPO} pull request #11 of H-1, round 1, ${said} at head ${head}`)
      lines.length = 0
      await coordinatorMain(['status', '--json'], io)
      expect(JSON.parse(lines.join('\n')).fixAttention[0].cause).toBe(json)
    }
    const running = homeWith([h])
    const coordinator = runCoordinator({ homedir: running, pollMs: 10 })
    coordinator.report({ fixActive: { repo: REPO, handoffId: 'H-1', pr: h.completion.pr, round: 1, roundsRemaining: 2, cause: 'checks', headSha: BLOCKED, admissionId: 'fix-1', admittedAt: '2026-12-02T11:00:00.000Z' } })
    const lines = []
    await coordinatorMain(['status'], { homedir: running, env: {}, out: (l) => lines.push(l), err: () => {} })
    expect(lines.join('\n')).toContain(`round 1 (2 after it), checks failed at head ${BLOCKED}`)
    writeFileSync(stopRequestPath(running), 'stop\n')
    await coordinator.done
  })

  it('ST-114/AC-5: a record with a cause that is not one is refused', () => {
    const home = homeWith([completed(1, { fixes: [earlier('fix-1', 'weather')] })])
    expect(() => readHandoffs(handoffsPath(home))).toThrow(/a cause \(review, checks, both\)/)
  })
})

describe('ST-111/AC-6: removals of review-blocked are read from the pull request\'s events', () => {
  it('ST-111/AC-6: only unlabeled events for review-blocked count, across pages, in the form latestRemoval reads', async () => {
    const { listReviewBlockedRemovals } = await import('./github.mjs')
    const { latestRemoval } = await import('../land/apply-review-blocked.mjs')
    const page1 = Array.from({ length: 100 }, () => ({ event: 'labeled', label: { name: 'review-blocked' }, created_at: '2026-12-09T10:00:00Z' }))
    const page2 = [
      { event: 'unlabeled', label: { name: 'other' }, created_at: '2026-12-10T10:00:00Z' },
      { event: 'unlabeled', label: { name: 'review-blocked' }, created_at: '2026-12-05T10:00:00Z' },
      { event: 'unlabeled', label: { name: 'review-blocked' }, created_at: '2026-12-07T10:00:00Z' },
    ]
    const urls = []
    const ctx = { repo: REPO, async send(request) { urls.push(request.url); return urls.length === 1 ? page1 : page2 } }
    const found = await listReviewBlockedRemovals(ctx, 11)
    expect(found).toEqual([{ createdAt: '2026-12-05T10:00:00Z' }, { createdAt: '2026-12-07T10:00:00Z' }])
    expect(urls).toEqual([`https://api.github.com/repos/${REPO}/issues/11/events?per_page=100&page=1`, `https://api.github.com/repos/${REPO}/issues/11/events?per_page=100&page=2`])
    expect(latestRemoval(found)).toBe(Date.parse('2026-12-07T10:00:00Z'))
  })
})

// ----------------------------------------------------------------------- AC-4

describe('ST-111/AC-4: one fix per blocked head, recorded first', () => {
  const h = completed()
  const github = () => fakeGithub({ default: blockedPull(h, [comment('block', BLOCKED)]) })

  it('ST-111/AC-4: the fix is in the record, with no ending, before the run starts, and gains its outcome and new head when it ends', async () => {
    const home = homeWith([h])
    let seen
    const t = turn(home, github(), { execute: async () => { seen = fixesOf(home); return { status: 'pushed', headSha: 'c'.repeat(40) } } })
    await t()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ pr: h.completion.pr, headSha: BLOCKED, round: 1 })
    expect(seen[0].id).toMatch(/^fix-/)
    expect(seen[0].outcome).toBeUndefined()
    expect(fixesOf(home)[0]).toMatchObject({ outcome: 'pushed', newHeadSha: 'c'.repeat(40), reason: null })
    expect(t.reports.map((r) => r.fixActive).filter((x) => x !== undefined).map((x) => x && x.round)).toEqual([1, null])
  })

  it('ST-111/AC-4: a fix whose coder commits nothing ends no-change, and that head is not fixed again', async () => {
    const home = homeWith([h])
    const t = turn(home, github(), { execute: async () => ({ status: 'no-change', reason: 'the coder committed nothing, so nothing was pushed' }) })
    expect(await t()).toMatchObject({ status: 'fix-no-change', handoffId: 'H-1' })
    expect(fixesOf(home)[0]).toMatchObject({ outcome: 'no-change', newHeadSha: null })
    expect(await t()).toMatchObject({ status: 'none' })
    expect(t.exec).toHaveBeenCalledTimes(1)
  })

  it('ST-111/AC-4: a stopped fix, and a run that throws, are recorded with their reasons, and the head is not fixed again', async () => {
    const home = homeWith([h])
    const stopped = turn(home, github(), { execute: async () => ({ status: 'stopped', outcome: 'branch-moved', reason: 'the branch moved on origin' }) })
    expect(await stopped()).toMatchObject({ status: 'fix-stopped', reason: expect.stringContaining('the branch moved on origin') })
    expect(fixesOf(home)[0]).toMatchObject({ outcome: 'stopped', reason: expect.stringContaining('branch-moved') })
    const again = turn(home, github(), { execute: async () => { throw new Error('git blew up') } })
    expect(await again()).toMatchObject({ status: 'none' })
    const other = homeWith([h])
    const threw = turn(other, github(), { execute: async () => { throw Object.assign(new Error('git blew up'), { retained: { repoDir: '/r', branch: 'b' } }) } })
    expect(await threw()).toMatchObject({ status: 'fix-stopped' })
    expect(fixesOf(other)[0].reason).toContain('git blew up')
    expect(fixesOf(other)[0].reason).toContain('work kept')
  })

  it('ST-111/AC-2, AC-4: a fix the usage limits refuse is not admitted and records nothing, and a later turn admits it', async () => {
    const home = homeWith([h])
    let refuse = true
    const t = turn(home, github(), { pick: async () => (refuse ? { ok: false, retryable: true, status: 'over-usage', reason: 'over-usage: the session window is at 99%' } : PICKED) })
    expect(await t()).toMatchObject({ status: 'retry-later', reason: expect.stringContaining('over-usage') })
    expect(fixesOf(home)).toBeUndefined()
    expect(t.exec).not.toHaveBeenCalled()
    refuse = false
    expect(await t()).toMatchObject({ status: 'fix-pushed' })
    expect(t.exec.mock.calls[0][0].picked).toBe(PICKED)
  })

  it('ST-111/AC-4: once the fix is recorded, a refusal that may pass is recorded stopped, and the head is not fixed again', async () => {
    const home = homeWith([h])
    const t = turn(home, github(), { execute: async () => ({ status: 'stopped', outcome: 'pull-request-unreadable', reason: 'pull request #11 cannot be read: GitHub answered 502' }) })
    expect(await t()).toMatchObject({ status: 'fix-stopped' })
    expect(fixesOf(home)).toHaveLength(1)
    expect(fixesOf(home)[0]).toMatchObject({ outcome: 'stopped', reason: expect.stringContaining('pull-request-unreadable') })
    expect(await t()).toMatchObject({ status: 'none' })
    expect(t.exec).toHaveBeenCalledTimes(1)
  })

  it('ST-111/AC-4: an admitted fix found by start is marked interrupted and not run again', async () => {
    const stale = completed(1, { fixes: [{ id: 'fix-1', pr: h.completion.pr, headSha: BLOCKED, round: 1, at: '2026-12-02T11:00:00.000Z' }] })
    const home = homeWith([stale])
    // Before a start, the coordinator runs nothing beside it.
    const blocked = turn(home, github())
    expect(await blocked()).toMatchObject({ status: 'blocked', handoffId: 'H-1' })
    expect(blocked.exec).not.toHaveBeenCalled()
    const found = interruptFixes({ homedir: home, now })
    expect(found.map(({ handoff, fix }) => [handoff.id, fix.id])).toEqual([['H-1', 'fix-1']])
    expect(fixesOf(home)[0]).toMatchObject({ outcome: 'interrupted', newHeadSha: null, reason: expect.stringContaining('ended before it recorded') })
    expect(() => readHandoffs(handoffsPath(home))).not.toThrow()
    const again = turn(home, github())
    expect(await again()).toMatchObject({ status: 'none' })
    expect(again.exec).not.toHaveBeenCalled()
    expect(interruptFixes({ homedir: home, now })).toEqual([])
  })

  it('ST-111/AC-4: a handoff that is not completed cannot be admitted for a fix, though its pull request is selected from a stale read', async () => {
    const home = homeWith([h])
    const t = turn(home, github(), { select: async () => { const s = await selectFix({ homedir: home, github: github() }); writeHandoffs(home, [handoffRecord({ order: 1, repo: REPO, status: 'withdrawn' })]); return s } })
    expect(await t()).toMatchObject({ status: 'not-admitted' })
    expect(t.exec).not.toHaveBeenCalled()
  })
})

// ----------------------------------------------------------------------- AC-5

describe('ST-111/AC-5: status, list and show', () => {
  const h = completed()
  const ended = (id, outcome, extra = {}) => ({ id, pr: h.completion.pr, headSha: BLOCKED, round: 1, at: '2026-12-02T11:00:00.000Z', outcome, endedAt: '2026-12-02T12:00:00.000Z', newHeadSha: null, reason: null, ...extra })
  const statusOf = async (home) => {
    const out = []
    await coordinatorMain(['status', '--json'], { homedir: home, env: {}, out: (l) => out.push(l), err: () => {} })
    return JSON.parse(out.join('\n'))
  }
  const statusText = async (home) => {
    const out = []
    await coordinatorMain(['status'], { homedir: home, env: {}, out: (l) => out.push(l), err: () => {} })
    return out.join('\n')
  }

  it('ST-111/AC-5: status shows a running fix naming the project, the pull request and the round', async () => {
    const home = homeWith([h])
    const coordinator = runCoordinator({ homedir: home, pollMs: 10 })
    coordinator.report({ fixActive: { repo: REPO, handoffId: 'H-1', pr: h.completion.pr, round: 2, roundsRemaining: 0, headSha: BLOCKED, admissionId: 'fix-1', admittedAt: '2026-12-02T11:00:00.000Z' } })
    expect((await statusOf(home)).fixActive).toMatchObject({ repo: REPO, pr: { number: 11 }, round: 2 })
    expect(await statusText(home)).toMatch(new RegExp(`Fixing: ${REPO} pull request #11 of H-1, round 2`))
    writeFileSync(stopRequestPath(home), 'stop\n')
    expect(await coordinator.done).toBe(null)
    expect(existsSync(coordinatorPath(home))).toBe(false)
  })

  it.each([
    ['no-change', { reason: 'the coder committed nothing' }],
    ['stopped', { reason: 'branch-moved: the branch moved on origin' }],
    ['interrupted', { reason: 'the coordinator ended' }],
  ])('ST-111/AC-5: status lists a pull request whose fix ended %s, and dismissing the handoff hides it', async (outcome, extra) => {
    const home = homeWith([completed(1, { fixes: [ended('fix-1', outcome, extra)] })])
    const json = await statusOf(home)
    expect(json.fixAttention).toHaveLength(1)
    expect(json.fixAttention[0]).toMatchObject({ handoffId: 'H-1', outcome, pr: { number: 11 }, reason: extra.reason })
    expect(await statusText(home)).toContain(`Fix ${outcome}: ${REPO} pull request #11 of H-1`)
    const dismissed = homeWith([completed(1, { fixes: [ended('fix-1', outcome, extra)], dismissedAt: '2026-12-09T10:00:00.000Z' })])
    expect((await statusOf(dismissed)).fixAttention).toBeUndefined()
  })

  it('ST-111/AC-5: a pushed fix is not listed, and a later fix of the same pull request replaces an earlier one', async () => {
    const pushed = ended('fix-1', 'pushed', { newHeadSha: 'c'.repeat(40) })
    const home = homeWith([completed(1, { fixes: [ended('fix-0', 'stopped', { reason: 'it stopped' }), pushed] })])
    expect((await statusOf(home)).fixAttention).toBeUndefined()
  })

  it('ST-111/AC-5: a pull request at the bound is listed by status, saying what happened', async () => {
    const home = homeWith([h])
    const coordinator = runCoordinator({ homedir: home, pollMs: 10 })
    coordinator.report({ fixesAtBound: [{ repo: REPO, handoffId: 'H-1', number: 11, headSha: BLOCKED, reason: 'it carries review-blocked, which the crew removes' }] })
    expect((await statusOf(home)).fixesAtBound).toHaveLength(1)
    expect(await statusText(home)).toContain(`Not fixed again: ${REPO} pull request #11 of H-1, head ${BLOCKED}: it carries review-blocked`)
    const dismissed = homeWith([completed(1, { dismissedAt: '2026-12-09T10:00:00.000Z' })])
    const other = runCoordinator({ homedir: dismissed, pollMs: 10 })
    other.report({ fixesAtBound: [{ repo: REPO, handoffId: 'H-1', number: 11, headSha: BLOCKED, reason: 'x' }] })
    expect((await statusOf(dismissed)).fixesAtBound).toEqual([])
    for (const dir of [home, dismissed]) writeFileSync(stopRequestPath(dir), 'stop\n')
    await Promise.all([coordinator.done, other.done])
  })

  it('ST-111/AC-5: handoff list and show give each fix of a handoff with its outcome', async () => {
    const home = homeWith([completed(1, { fixes: [ended('fix-0', 'pushed', { newHeadSha: 'c'.repeat(40) }), ended('fix-1', 'no-change', { headSha: 'd'.repeat(40), round: 2, reason: 'the coder committed nothing' })] })])
    for (const args of [['list'], ['show', 'H-1']]) {
      const out = []
      expect(await handoffMain(args, { homedir: home, out: (l) => out.push(l), err: () => {}, now })).toBe(0)
      const text = out.join('\n')
      expect(text).toContain(`fix: round 1 of pull request #11, blocked at head ${BLOCKED}: pushed, new head ${'c'.repeat(40)}`)
      expect(text).toContain(`fix: round 2 of pull request #11, blocked at head ${'d'.repeat(40)}: no-change (the coder committed nothing)`)
    }
  })

  it('ST-111/AC-5: dismissing the handoff hides its running fix from status, and the problems of reading its pull request', async () => {
    const home = homeWith([completed(1, { dismissedAt: '2026-12-09T10:00:00.000Z' })])
    const coordinator = runCoordinator({ homedir: home, pollMs: 10 })
    coordinator.report({
      fixActive: { repo: REPO, handoffId: 'H-1', pr: h.completion.pr, round: 1, roundsRemaining: 1, headSha: BLOCKED, admissionId: 'fix-1', admittedAt: '2026-12-02T11:00:00.000Z' },
      fixProblems: [{ repo: REPO, handoffId: 'H-1', number: 11, reason: 'GitHub answered 502' }],
    })
    const json = await statusOf(home)
    expect(json.fixActive).toBe(null)
    expect(json.fixProblems).toEqual([])
    const text = await statusText(home)
    expect(text).not.toContain('Fixing:')
    expect(text).not.toContain('Not considered for a fix')
    const live = homeWith([h])
    const other = runCoordinator({ homedir: live, pollMs: 10 })
    other.report({ fixProblems: [{ repo: REPO, handoffId: 'H-1', number: 11, reason: 'GitHub answered 502' }] })
    expect(await statusText(live)).toContain(`Not considered for a fix on the last scan: ${REPO} pull request #11 of H-1, which could not be read: GitHub answered 502.`)
    for (const dir of [home, live]) writeFileSync(stopRequestPath(dir), 'stop\n')
    await Promise.all([coordinator.done, other.done])
  })

  it('ST-111/AC-5: dismissing the handoff hides the fixes from status and changes nothing the coordinator does', async () => {
    const home = homeWith([completed(1, { fixes: [ended('fix-1', 'stopped', { reason: 'it stopped' })] })])
    expect(await handoffMain(['dismiss', 'H-1'], { homedir: home, out: () => {}, err: () => {}, now })).toBe(0)
    expect((await statusOf(home)).fixAttention).toBeUndefined()
    expect(fixesOf(home)).toHaveLength(1)
    const t = turn(home, fakeGithub({ default: blockedPull(h, [comment('block', 'e'.repeat(40))]) }))
    expect(await t()).toMatchObject({ status: 'none' })
  })
})

// --------------------------------------------------------------- AC-3 (real git)

describe('ST-111/AC-3: the fix run', () => {
  const UNDER_LIMITS = { ok: true, session: { percent: 10, resetsAt: 't1' }, weekly: { percent: 10, resetsAt: 't2' } }
  const COMMIT_BODY = '### What changed\n\nFixed the greeting.\nUnit: docs/other.md\n\n### Verification\n\nRan it.\n\n### Docs check\n\nNone.'
  const report = `Branch committed.\n\n## PR title\nFix the greeting\n\n## PR body\n${COMMIT_BODY}\n\n## Open as\nready`

  /** The handoff's branch pushed to a bare origin, one commit beyond `main`; the owned checkout cloned. */
  function world() {
    const home = fresh('home')
    const bare = fresh('origin')
    git(bare, 'init', '-q', '--bare', '-b', 'main')
    const seed = fresh('seed')
    git(seed, 'init', '-q', '-b', 'main')
    writeFileSync(path.join(seed, 'steward.config.json'), `${JSON.stringify(fixtureSettings({ repo: REPO, unitLinks: ['file', 'issue'] }), null, 2)}\n`)
    writeFileSync(path.join(seed, 'REVIEW.md'), '# Checklist\n\n## Every pull request\n\n1. The diff matches its description.\n')
    git(seed, 'add', '-A')
    git(seed, 'commit', '-q', '-m', 'start')
    git(seed, 'push', '-q', bare, 'main')
    const record = completed(1)
    const branch = record.completion.branch
    git(seed, 'checkout', '-q', '-b', branch)
    writeFileSync(path.join(seed, 'greeting.txt'), 'helo')
    git(seed, 'add', '-A')
    git(seed, 'commit', '-q', '-m', 'first try')
    git(seed, 'push', '-q', bare, branch)
    const blocked = git(seed, 'rev-parse', 'HEAD')
    const owned = ownedCheckoutPath(home, REPO)
    mkdirSync(path.dirname(owned), { recursive: true })
    git(base, 'clone', '-q', bare, owned)
    git(owned, 'config', '--local', 'user.name', 'Crew Member')
    git(owned, 'config', '--local', 'user.email', 'crew.member@example.com')
    mkdirSync(path.dirname(projectsPath(home)), { recursive: true })
    writeFileSync(projectsPath(home), JSON.stringify({ projects: [{ repo: REPO, checkout: path.join(home, 'c'), ownedCheckout: owned }] }))
    const withFix = { ...record, fixes: [{ id: 'fix-1', pr: record.completion.pr, headSha: blocked, round: 2, at: '2026-12-02T11:00:00.000Z' }] }
    writeHandoffs(home, [withFix])
    return { home, bare, seed, branch, blocked, handoff: withFix, owned }
  }

  function fakeRun(behave) {
    const calls = []
    const run = async (options) => {
      calls.push(options)
      const result = await behave(options)
      const stdout = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result })
      return { record: { role: 'coder', exitCode: 0, signal: null, stdout, stoppedFor: null }, pid: 1 }
    }
    return { run, calls }
  }

  const run = (w, behave, extra = {}) => {
    const fake = fakeRun(behave)
    const replaced = []
    const pull = { state: 'open', draft: false, headSha: w.blocked, labels: [] }
    return executeFix({
      homedir: w.home, handoff: w.handoff, userConfig: async () => fixtureUserConfig(), usage: async () => UNDER_LIMITS, codexUsage: async () => UNDER_LIMITS,
      baseEnv: { PATH: process.env.PATH }, sessionOptions: { executable: 'fake-claude', run: fake.run }, install: async () => {},
      readPull: async () => pull, replaceBody: async (repo, number, body) => { replaced.push({ repo, number, body }) },
      fix: { id: 'fix-1', pr: w.handoff.completion.pr, branch: w.branch, headSha: w.blocked, round: 2, roundsRemaining: 0, findings: 'Item 1: the greeting is misspelled.' },
      ...extra,
    }).then((result) => ({ result, fake, replaced }))
  }
  const commitFix = ({ cwd }) => {
    writeFileSync(path.join(cwd, 'greeting.txt'), 'hello')
    git(cwd, 'add', '.')
    git(cwd, 'commit', '-q', '-m', 'fix the greeting')
    return report
  }

  it('ST-111/AC-3: the fix pushes a fast-forward of the blocked head to the same branch and replaces the body with steward\'s Unit line', async () => {
    const w = world()
    const { result, fake, replaced } = await run(w, commitFix)
    expect(result).toMatchObject({ status: 'pushed', bodyReplaced: true })
    const tip = git(w.bare, 'rev-parse', `refs/heads/${w.branch}`)
    expect(tip).toBe(result.headSha)
    expect(tip).not.toBe(w.blocked)
    expect(() => git(w.bare, 'merge-base', '--is-ancestor', w.blocked, tip)).not.toThrow()
    // No force, no other branch, and no local copy left behind.
    expect(git(w.bare, 'branch', '--list').split('\n').map((l) => l.replace('*', '').trim()).sort()).toEqual([w.branch, 'main'].sort())
    expect(git(w.owned, 'branch', '--list', w.branch)).toBe('')
    expect(replaced).toHaveLength(1)
    expect(replaced[0]).toMatchObject({ repo: REPO, number: 11 })
    const lines = replaced[0].body.split('\n')
    expect(lines.filter((l) => /^Unit:/.test(l))).toEqual([`Unit: ${w.handoff.source.path}`])
    expect(replaced[0].body).toContain('Fixed the greeting.')
    expect(replaced[0].body).toContain('## Handoff provenance')
    expect(replaced[0].body).toMatch(/^Coder: model=/m)
    // The coder is told the round, that none remain after it, and the findings.
    const { prompt } = fake.calls[0]
    expect(prompt).toContain('This is round 2. 0 round(s) remain after this one.')
    expect(prompt).toContain('Item 1: the greeting is misspelled.')
    expect(prompt).toContain(w.handoff.text.trim())
    expect(prompt).not.toContain('story file')
  })

  it.each([
    ['checks', 'CI failed on your branch.'],
    ['both', 'The review findings to address are below.'],
    ['review', 'The review findings to address are below.'],
  ])('ST-114/AC-4: the coder of a fix with the cause %s is told so, with its findings', async (cause, said) => {
    const w = world()
    const { result, fake } = await run(w, commitFix, {
      fix: { id: 'fix-1', pr: w.handoff.completion.pr, branch: w.branch, headSha: w.blocked, round: 1, roundsRemaining: 2, cause, findings: 'Failed check: test' },
    })
    expect(result.status).toBe('pushed')
    expect(fake.calls[0].prompt).toContain(said)
    expect(fake.calls[0].prompt).toContain('Failed check: test')
  })

  it('ST-111/AC-3: a branch moved on origin since the block pushes nothing and ends stopped, with no session run', async () => {
    const w = world()
    writeFileSync(path.join(w.seed, 'other.txt'), 'crew')
    git(w.seed, 'add', '-A')
    git(w.seed, 'commit', '-q', '-m', 'crew pushes')
    git(w.seed, 'push', '-q', w.bare, w.branch)
    const moved = git(w.seed, 'rev-parse', 'HEAD')
    const { result, fake, replaced } = await run(w, commitFix)
    expect(result).toMatchObject({ status: 'stopped', outcome: 'branch-moved', reason: expect.stringContaining(moved) })
    expect(fake.calls).toHaveLength(0)
    expect(replaced).toHaveLength(0)
    expect(git(w.bare, 'rev-parse', `refs/heads/${w.branch}`)).toBe(moved)
  })

  it('ST-111/AC-3, AC-4: a branch that moves while the coder works is not overwritten: nothing is pushed and the fix is stopped', async () => {
    const w = world()
    const { result, replaced } = await run(w, (options) => {
      writeFileSync(path.join(w.seed, 'other.txt'), 'crew')
      git(w.seed, 'add', '-A')
      git(w.seed, 'commit', '-q', '-m', 'crew pushes meanwhile')
      git(w.seed, 'push', '-q', w.bare, w.branch)
      return commitFix(options)
    })
    expect(result).toMatchObject({ status: 'stopped', outcome: 'branch-moved' })
    expect(replaced).toHaveLength(0)
    expect(git(w.bare, 'rev-parse', `refs/heads/${w.branch}`)).toBe(git(w.seed, 'rev-parse', 'HEAD'))
  })

  it('ST-111/AC-4: a branch deleted on origin while the coder works is not made again: nothing is pushed and the fix is stopped', async () => {
    const w = world()
    const { result, replaced } = await run(w, (options) => {
      git(w.seed, 'push', '-q', w.bare, '--delete', w.branch)
      return commitFix(options)
    })
    expect(result).toMatchObject({ status: 'stopped', outcome: 'branch-moved', reason: expect.stringContaining('gone') })
    expect(replaced).toHaveLength(0)
    expect(git(w.bare, 'branch', '--list', w.branch)).toBe('')
  })

  it('ST-111/AC-3: a coder that commits nothing ends no-change, pushes nothing and replaces no body', async () => {
    const w = world()
    const { result, replaced } = await run(w, () => report)
    expect(result).toMatchObject({ status: 'no-change' })
    expect(replaced).toHaveLength(0)
    expect(git(w.bare, 'rev-parse', `refs/heads/${w.branch}`)).toBe(w.blocked)
  })

  it('ST-111/AC-3: a pull request that changed since selection (a new head) is not fixed, and a refusal for usage is retried later', async () => {
    const w = world()
    const moved = await run(w, commitFix, { readPull: async () => ({ state: 'open', draft: false, headSha: 'e'.repeat(40), labels: [] }) })
    expect(moved.result).toMatchObject({ status: 'stopped', outcome: 'pull-request-changed' })
    expect(moved.fake.calls).toHaveLength(0)
    const over = await run(w, commitFix, { usage: async () => ({ ok: true, session: { percent: 99, resetsAt: 't' }, weekly: { percent: 10, resetsAt: 't' } }) })
    expect(over.result.status).toBe('retry-later')
    expect(over.fake.calls).toHaveLength(0)
  })

  it('ST-111/AC-6: work an earlier fix could not push is kept under another name, and the crew\'s new head is fixed', async () => {
    const w = world()
    // An earlier fix's push was refused: its commit is on a local branch of the pull request's name.
    const leftover = path.join(base, `leftover-${++counter}`)
    git(w.owned, 'fetch', '-q', 'origin', `+refs/heads/${w.branch}:refs/remotes/origin/${w.branch}`)
    git(w.owned, 'worktree', 'add', '-q', '-b', w.branch, leftover, w.blocked)
    writeFileSync(path.join(leftover, 'greeting.txt'), 'hallo')
    git(leftover, 'commit', '-q', '-am', 'an earlier fix, never pushed')
    const unpushed = git(leftover, 'rev-parse', 'HEAD')
    git(w.owned, 'worktree', 'remove', leftover)
    // The crew pushes a new head, which a review blocks; this fix is of that head.
    writeFileSync(path.join(w.seed, 'other.txt'), 'crew')
    git(w.seed, 'add', '-A')
    git(w.seed, 'commit', '-q', '-m', 'crew pushes')
    git(w.seed, 'push', '-q', w.bare, w.branch)
    const crewHead = git(w.seed, 'rev-parse', 'HEAD')
    const { result } = await run(w, commitFix, {
      readPull: async () => ({ state: 'open', draft: false, headSha: crewHead, labels: [] }),
      fix: { id: 'fix-1', pr: w.handoff.completion.pr, branch: w.branch, headSha: crewHead, round: 1, roundsRemaining: 1, findings: 'Item 1: still wrong.' },
    })
    expect(result).toMatchObject({ status: 'pushed', setAside: `steward-kept/${w.branch}/fix-1` })
    expect(git(w.owned, 'rev-parse', `refs/heads/steward-kept/${w.branch}/fix-1`)).toBe(unpushed)
    expect(() => git(w.bare, 'merge-base', '--is-ancestor', crewHead, git(w.bare, 'rev-parse', `refs/heads/${w.branch}`))).not.toThrow()
  })

  it('ST-111/AC-3: a body that cannot be replaced is said in the outcome, the pushed head still recorded, and the title and draft state are never sent', async () => {
    const w = world()
    const { result } = await run(w, commitFix, { replaceBody: async () => { throw new Error('GitHub is down') } })
    expect(result).toMatchObject({ status: 'pushed', bodyReplaced: false, reason: expect.stringContaining('GitHub is down') })
    const { buildReplacePullRequestBody } = await import('./github.mjs')
    expect(buildReplacePullRequestBody(REPO, 11, 'text').body).toEqual({ body: 'text' })
  })
})
