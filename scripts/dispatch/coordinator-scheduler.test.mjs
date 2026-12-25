// @vitest-environment node

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { dispatchCoder } from './coder.mjs'
import { scheduleReviews, waitMs, withoutCredentials } from './coordinator-scheduler.mjs'
import { coordinatorPath, main, readRecord, runCoordinator, stopRequestPath } from './coordinator.mjs'
import { createContext } from './github.mjs'
import { handoffBranch } from './handoff-coder.mjs'
import { codeNextHandoff } from './handoff-coding.mjs'
import { handoffRecord, readRaw, writeHandoffs } from './handoff-fixture.mjs'
import { createInspectContext, inspect, inspectMerges, inspectStalls, main as inspection } from './inspect.mjs'
import { createLandContext, GATE_LAG_BOUND_MS, landPullRequest, POLL_INTERVAL_MS } from './land.mjs'
import { ownedCheckoutPath, projectsPath, updateOwnedCheckout } from './project.mjs'
import { interruptRunning, readReviews, reviewEnding, reviewsPath } from './review-admission.mjs'
import { runRotation } from './rotation.mjs'
import { fixtureSettings, fixtureUserConfig } from './settings-fixture.mjs'
import { userConfigPath } from './user-config.mjs'
import { runRunway } from '../land/runway.mjs'

// AC-9: reaching any of these from scheduled work fails the test that did. The fixer has no module
// yet: it is the coder taken up again, which `dispatchCoder` stands for here.
const { forbidden } = vi.hoisted(() => ({ forbidden: () => { throw new Error('scheduled review work attempted an unrelated operation') } }))
// ST-84: only the pilot's call is forbidden here. `createLandContext` stays real, as it sends
// nothing until a request is made; the tests of landing inject the pilot's call.
vi.mock('./land.mjs', async (original) => ({ ...await original(), landPullRequest: vi.fn(forbidden) }))
vi.mock('./coder.mjs', () => ({ dispatchCoder: vi.fn(forbidden) }))
vi.mock('./rotation.mjs', () => ({ runRotation: vi.fn(forbidden) }))
vi.mock('../land/runway.mjs', async (original) => ({ ...await original(), runRunway: vi.fn(forbidden) }))
vi.mock('./inspect.mjs', async (original) => ({
  ...await original(), main: vi.fn(forbidden), inspect: vi.fn(forbidden), inspectMerges: vi.fn(forbidden), inspectStalls: vi.fn(forbidden),
}))

const DISPATCH = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(DISPATCH, '..', '..')
const COORDINATOR = path.join(DISPATCH, 'coordinator.mjs')
const execFileAsync = promisify(execFile)

vi.setConfig({ testTimeout: 60_000 })

// Every test has a temporary home directory of its own: the real `~/.steward/` is never read or
// written. Reviews are stand-ins, or the real reviewer with a stand-in session and GitHub, and time
// is an injected clock, so no test sleeps for an interval.
let base
beforeAll(() => { base = realpathSync(mkdtempSync(path.join(tmpdir(), 'steward-scheduler-'))) })
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

let counter = 0
const freshHome = () => {
  const dir = path.join(base, `home-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check, ms = 15_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await sleep(5)
  }
}

const INTERVAL = 15
const INTERVAL_MS = INTERVAL * 60_000
const A = 'crew/alpha'
const B = 'crew/beta'
const C = 'crew/gamma'
const HEAD = 'a'.repeat(40)
const eligible = (repo, number, expectedHeadSha = HEAD) => ({ repo, number, expectedHeadSha, status: 'eligible' })
const named = ({ repo, number }) => `${repo}#${number}`

function seed(file, content) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  return file
}
const writeProjects = (home, repos) => seed(projectsPath(home), {
  projects: repos.map((repo) => ({ repo, checkout: path.join(home, 'work', repo), ownedCheckout: ownedCheckoutPath(home, repo) })),
})

/** A clock a test moves on: `wait` holds until `elapse` releases the earliest one. */
function controllableClock() {
  let at = Date.parse('2026-11-02T10:00:00.000Z')
  const waits = []
  return {
    now: () => new Date(at),
    wait: vi.fn((ms) => new Promise((resolve) => waits.push({ ms, resolve }))),
    waits,
    advance(ms) { at += ms },
    elapse() {
      const { ms, resolve } = waits.shift()
      at += ms
      resolve()
    },
  }
}

const running = []
afterEach(async () => {
  for (const { coordinator, scheduling } of running.splice(0)) {
    coordinator.fail(new Error('the test is over'))
    await coordinator.done
    await scheduling
  }
  for (const effect of [landPullRequest, runRunway, runRotation, dispatchCoder, inspection, inspect, inspectMerges, inspectStalls]) {
    expect(effect).not.toHaveBeenCalled()
  }
})

/**
 * A coordinator in this process, scheduling with stand-ins, for `repos`. `listings` maps a repository
 * to what discovery returns, or an `Error` to throw, and tests change it between scans. `reply`
 * answers each review. Each review's name is pushed to `reviewed`.
 */
function schedule({ repos = [], home = freshHome(), listings = {}, reply = () => ({ status: 'recorded', sessions: 1 }), writeRecords = true, ...over } = {}) {
  if (writeRecords) writeProjects(home, repos)
  const clock = controllableClock()
  const reviewed = []
  const coordinator = runCoordinator({ homedir: home, pollMs: 10, now: clock.now, fields: { intervalMinutes: INTERVAL } })
  const listCandidates = vi.fn(async ({ ctx }) => {
    const found = listings[ctx.repo] ?? []
    if (found instanceof Error) throw found
    return found
  })
  const updateCheckout = vi.fn(async () => {})
  const review = vi.fn(async (args) => {
    reviewed.push(named(args.candidate))
    return reply(args.candidate, reviewed.length)
  })
  const contexts = vi.fn((repo) => ({ ctx: { repo } }))
  const scheduling = scheduleReviews({
    homedir: home, coordinator, intervalMinutes: INTERVAL, contexts, listCandidates, updateCheckout, review, now: clock.now, wait: clock.wait, ...over,
  })
  const handle = { home, clock, reviewed, coordinator, listCandidates, updateCheckout, review, contexts, listings, scheduling }
  running.push(handle)
  return handle
}
/** Waits until the scheduler has run out of known work and is waiting for scan number `n`. */
const idle = (h, n = 1) => until(() => h.clock.wait.mock.calls.length >= n && h.clock.waits.length > 0)
const recordOf = (h) => readRecord(coordinatorPath(h.home))
const nextScan = async (h, n) => {
  h.clock.elapse()
  await idle(h, n)
}

/** `steward coordinator status --json` in a process of its own, as a person runs it. */
async function statusFromAnotherProcess(home) {
  const env = { ...process.env, USERPROFILE: home, HOME: home }
  const { stdout } = await execFileAsync(process.execPath, [COORDINATOR, 'status', '--json'], { env, encoding: 'utf8' })
  return JSON.parse(stdout)
}

async function command(argv, home, options = {}) {
  const lines = { out: [], err: [] }
  const code = await main(argv, {
    homedir: home, env: {}, pollMs: 20, out: (line) => lines.out.push(line), err: (line) => lines.err.push(line), ...options,
  })
  return { code, out: lines.out.join('\n'), err: lines.err.join('\n') }
}

describe('ST-61/AC-1: only activated projects', () => {
  it('an initial scan lists only the activated projects at once, brings the owned checkout to main, and passes it as repoDir', async () => {
    const h = schedule({ repos: [A], listings: { [A]: [eligible(A, 1)], 'crew/inactive': [eligible('crew/inactive', 9)] } })
    await idle(h)
    expect(h.listCandidates.mock.calls.map(([{ ctx }]) => ctx.repo)).toEqual([A])
    expect(h.reviewed).toEqual([`${A}#1`])
    const owned = ownedCheckoutPath(h.home, A)
    expect(h.updateCheckout.mock.calls).toEqual([[owned]])
    expect(h.review.mock.calls[0][0].repoDir).toBe(owned)
    expect(h.updateCheckout.mock.invocationCallOrder[0]).toBeLessThan(h.review.mock.invocationCallOrder[0])
  })

  it('with no activated project, a scan makes no GitHub context and lists nothing, as for a detached coordinator in a test\'s temporary home', async () => {
    const h = schedule({ repos: [] })
    await idle(h)
    expect(h.contexts).not.toHaveBeenCalled()
    expect(h.listCandidates).not.toHaveBeenCalled()
    expect(h.updateCheckout).not.toHaveBeenCalled()
    expect(h.review).not.toHaveBeenCalled()
  })

  it('only a candidate listReviewCandidates calls eligible is reviewed', async () => {
    const h = schedule({
      repos: [A],
      listings: { [A]: [{ ...eligible(A, 1), status: 'draft', reason: 'a draft' }, { ...eligible(A, 2), status: 'already-reviewed' }, eligible(A, 3)] },
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#3`])
  })

  it('unreadable records at a scan: no discovery, no review, status gives the reason, nothing is activated, and a later scan carries on', async () => {
    const home = freshHome()
    const file = seed(projectsPath(home), '{ "projects": [')
    const h = schedule({ home, writeRecords: false, listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    expect(h.listCandidates).not.toHaveBeenCalled()
    expect(h.review).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe('{ "projects": [')
    const status = await statusFromAnotherProcess(home)
    expect(status.recordsProblem).toContain(`${file} is malformed`)

    writeProjects(home, [A])
    await nextScan(h, 2)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(recordOf(h).recordsProblem).toBe(null)
  })

  it('records unreadable before an admission: that admission does not happen', async () => {
    const home = freshHome()
    const h = schedule({
      home, repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] },
      reply: () => {
        seed(projectsPath(home), 'not json')
        return { status: 'recorded', sessions: 1 }
      },
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(recordOf(h).recordsProblem).toContain('is malformed')
  })
})

describe('ST-61/AC-1: the records read again after the checkout update, just before admitting', () => {
  it('a project deactivated while its checkout updates: its queue is dropped, no review of it starts, and the others carry on', async () => {
    const home = freshHome()
    const h = schedule({
      home, repos: [A, B], listings: { [A]: [eligible(A, 1), eligible(A, 2)], [B]: [eligible(B, 3)] },
      updateCheckout: vi.fn(async (dir) => {
        if (dir === ownedCheckoutPath(home, A)) writeProjects(home, [B])
      }),
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${B}#3`])
    expect(readReviews(reviewsPath(home)).map(({ repo }) => repo)).toEqual([B])
  })

  it('records that become unreadable while a checkout updates: no review starts, and status gives the reason', async () => {
    const home = freshHome()
    const file = projectsPath(home)
    const h = schedule({
      home, repos: [A], listings: { [A]: [eligible(A, 1)] },
      updateCheckout: vi.fn(async () => { seed(file, 'not json') }),
    })
    await idle(h)
    expect(h.review).not.toHaveBeenCalled()
    expect(existsSync(reviewsPath(home))).toBe(false)
    expect((await statusFromAnotherProcess(home)).recordsProblem).toContain(`${file} is malformed`)
  })
})

describe('ST-61/AC-2: fair turns', () => {
  it('two projects with several candidates alternate, each in its own candidates\' order, whichever order the records are in', async () => {
    const h = schedule({ repos: [B, A], listings: { [A]: [eligible(A, 1), eligible(A, 2)], [B]: [eligible(B, 3), eligible(B, 4)] } })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${B}#3`, `${A}#2`, `${B}#4`])
  })

  it('a project with nothing eligible gets no turn, and one with heads left carries on alone', async () => {
    const h = schedule({ repos: [A, B, C], listings: { [A]: [eligible(A, 1), eligible(A, 2), eligible(A, 3)], [B]: [], [C]: [eligible(C, 4)] } })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${C}#4`, `${A}#2`, `${A}#3`])
    expect(h.updateCheckout).not.toHaveBeenCalledWith(ownedCheckoutPath(h.home, B))
  })

  it('a project deactivated between turns gets no more turns', async () => {
    const home = freshHome()
    const h = schedule({
      home, repos: [A, B], listings: { [A]: [eligible(A, 1), eligible(A, 2)], [B]: [eligible(B, 3)] },
      reply: () => {
        writeProjects(home, [A])
        return { status: 'recorded', sessions: 1 }
      },
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${A}#2`])
  })

  it('a project activated between turns is discovered at the next scan and takes its place in the order', async () => {
    const home = freshHome()
    const h = schedule({
      home, repos: [A, C], listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)], [C]: [eligible(C, 3)] },
      reply: () => {
        writeProjects(home, [A, B, C])
        return { status: 'recorded', sessions: 1 }
      },
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${C}#3`])
    h.listings[A] = [eligible(A, 4)]
    h.listings[C] = [eligible(C, 5)]
    await nextScan(h, 2)
    // The position, gamma, carries over the scan, so the round begins again at alpha.
    expect(h.reviewed.slice(2)).toEqual([`${A}#4`, `${B}#2`, `${C}#5`])
  })

  it('the position carries over a scan, and a restart begins a new round', async () => {
    const home = freshHome()
    const listings = { [A]: [eligible(A, 1)] }
    const h = schedule({ home, repos: [A, B], listings })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`])
    listings[A] = [eligible(A, 2)]
    listings[B] = [eligible(B, 3)]
    await nextScan(h, 2)
    expect(h.reviewed.slice(1)).toEqual([`${B}#3`, `${A}#2`])

    h.coordinator.fail(new Error('restarted'))
    await h.coordinator.done
    await h.scheduling
    listings[A] = [eligible(A, 4)]
    listings[B] = [eligible(B, 5)]
    const again = schedule({ home, repos: [A, B], listings })
    await idle(again)
    expect(again.reviewed).toEqual([`${A}#4`, `${B}#5`])
  })
})

describe('ST-61/AC-3: one review at a time', () => {
  it('with a stand-in review held open, no second one starts, whatever else is known', async () => {
    let release
    const h = schedule({
      repos: [A, B], listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)] },
      reply: (_candidate, n) => (n === 1 ? new Promise((resolve) => { release = () => resolve({ status: 'recorded', sessions: 1 }) }) : { status: 'recorded', sessions: 1 }),
    })
    await until(() => h.review.mock.calls.length === 1)
    await sleep(50)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(h.clock.wait).not.toHaveBeenCalled()
    release()
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${B}#2`])
  })

  it('manual commands reach neither the scheduler nor its position', () => {
    for (const name of ['review', 'rotation', 'land']) {
      expect(readFileSync(path.join(DISPATCH, `${name}.mjs`), 'utf8')).not.toMatch(/coordinator-scheduler|coordinator\.mjs/)
    }
  })
})

describe('ST-61/AC-4: scanning', () => {
  it('consecutive known reviews have no interval between them, and discovery runs once for them', async () => {
    const waitsSeen = []
    const h = schedule({
      repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2), eligible(A, 3)] },
      reply: () => {
        waitsSeen.push(h.clock.wait.mock.calls.length)
        return { status: 'recorded', sessions: 1 }
      },
    })
    await idle(h)
    expect(waitsSeen).toEqual([0, 0, 0])
    expect(h.listCandidates).toHaveBeenCalledTimes(1)
  })

  it('with nothing left it starts no session and does not busy-loop: one wait, of the interval, and no scan until it ends', async () => {
    const h = schedule({ repos: [A] })
    await idle(h)
    await sleep(50)
    expect(h.review).not.toHaveBeenCalled()
    expect(h.listCandidates).toHaveBeenCalledTimes(1)
    expect(h.clock.wait.mock.calls).toEqual([[INTERVAL_MS]])
    expect(recordOf(h).nextScanAt).toBe('2026-11-02T10:15:00.000Z')
  })

  it('new work is discovered at a later scan', async () => {
    const h = schedule({ repos: [A] })
    await idle(h)
    h.listings[A] = [eligible(A, 1)]
    await nextScan(h, 2)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    expect(recordOf(h).nextScanAt).toBe('2026-11-02T10:30:00.000Z')
  })

  it('the largest interval ST-63 accepts: the next scan\'s time is unknown, the coordinator carries on, and it waits and scans as normal', async () => {
    const largest = Math.floor(Number.MAX_SAFE_INTEGER / 60_000)
    const h = schedule({ repos: [A], intervalMinutes: largest })
    await idle(h)
    expect(h.clock.wait.mock.calls).toEqual([[largest * 60_000]])
    expect(h.coordinator.admitting()).toBe(true)
    expect(recordOf(h).nextScanAt).toBe(null)
    expect(await statusFromAnotherProcess(h.home)).toMatchObject({ status: 'running', nextScanAt: null })

    await nextScan(h, 2)
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    expect(h.coordinator.admitting()).toBe(true)
  })

  it('the real wait holds for an interval longer than one timer can', async () => {
    vi.useFakeTimers()
    try {
      const longest = 2 ** 31 - 1
      const timer = vi.spyOn(globalThis, 'setTimeout')
      let over = false
      const waiting = waitMs(longest + 60_000).then(() => { over = true })
      await vi.advanceTimersByTimeAsync(longest)
      expect(over).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      await waiting
      expect(over).toBe(true)
      // A real `setTimeout` given more than this fires at once, which fake timers do not show.
      expect(timer.mock.calls.map(([, ms]) => ms)).toEqual([longest, 60_000])
      timer.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ST-61/AC-6: failures and refusals do not loop', () => {
  it('a discovery failure starts no review of that project, is in status, does not stop the others, and is retried at the next scan', async () => {
    const h = schedule({ repos: [A, B], listings: { [A]: new Error('GitHub said 502'), [B]: [eligible(B, 1)] } })
    await idle(h)
    expect(h.reviewed).toEqual([`${B}#1`])
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    const status = await statusFromAnotherProcess(h.home)
    expect(status.projectProblems).toEqual([{ repo: A, reason: 'discovery failed: GitHub said 502' }])

    h.listings[A] = [eligible(A, 2)]
    h.listings[B] = []
    await nextScan(h, 2)
    expect(h.listCandidates).toHaveBeenCalledTimes(4)
    expect(h.reviewed).toEqual([`${B}#1`, `${A}#2`])
    expect(recordOf(h).projectProblems).toEqual([])
  })

  it('a checkout failure starts no review of that project, is in status, does not stop the others, and is retried at the next scan', async () => {
    const home = freshHome()
    let broken = true
    const h = schedule({
      home, repos: [A, B], listings: { [A]: [eligible(A, 1), eligible(A, 2)], [B]: [eligible(B, 3)] },
      updateCheckout: vi.fn(async (dir) => {
        if (broken && dir === ownedCheckoutPath(home, A)) throw new Error('fatal: could not read from remote')
      }),
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${B}#3`])
    expect(recordOf(h).projectProblems).toEqual([
      { repo: A, reason: 'could not bring the owned checkout to origin\'s main: fatal: could not read from remote' },
    ])

    broken = false
    h.listings[B] = []
    await nextScan(h, 2)
    expect(h.reviewed).toEqual([`${B}#3`, `${A}#1`, `${A}#2`])
    expect(recordOf(h).projectProblems).toEqual([])
  })

  it('a real owned checkout that is missing is such a failure, with no review', async () => {
    const home = freshHome()
    const h = schedule({ home, repos: [A], listings: { [A]: [eligible(A, 1)] }, updateCheckout: updateOwnedCheckout })
    await idle(h)
    expect(h.review).not.toHaveBeenCalled()
    expect(recordOf(h).projectProblems[0].reason).toContain('is not a checkout')
  })

  for (const [status, refusal, reason] of [
    ['over-usage', { window: 'weekly', percent: 95, limit: 90, resetsAt: 'later' }, 'the weekly window is at 95%, at or over the limit of 90%; it resets at later'],
    ['usage-unknown', { reason: 'the usage could not be read' }, 'the usage could not be read'],
  ]) {
    it(`${status}: no more reviews until the next scan, where the reviewer checks again, with the reason in status`, async () => {
      let refusing = true
      const h = schedule({
        repos: [A, B], listings: { [A]: [eligible(A, 1), eligible(A, 2)], [B]: [eligible(B, 3)] },
        reply: () => (refusing ? { status, ...refusal } : { status: 'recorded', sessions: 1 }),
      })
      await idle(h)
      expect(h.reviewed).toEqual([`${A}#1`])
      expect(h.listCandidates).toHaveBeenCalledTimes(2)
      const seen = await statusFromAnotherProcess(h.home)
      expect(seen.usage).toEqual({ status, reason })
      expect(seen.lastOutcome).toMatchObject({ status, counted: 'no-model-refusal' })
      await sleep(50)
      expect(h.reviewed).toHaveLength(1)

      refusing = false
      await nextScan(h, 2)
      expect(h.reviewed.slice(1)).toEqual([`${B}#3`, `${A}#1`, `${A}#2`])
      expect(recordOf(h).usage).toBe(null)
    })
  }

  it('discovery listing the same pull request and head twice, and a no-model refusal: the reviewer runs once in that scan, and a later scan may try the head again', async () => {
    const h = schedule({
      repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 1)] },
      reply: () => ({ status: 'rules-unreadable', reason: 'no checklist' }),
    })
    await idle(h)
    expect(h.review).toHaveBeenCalledTimes(1)
    expect(reviewEnding({ homedir: h.home, repo: A, number: 1, headSha: HEAD })).toBe('no-model-refusal')

    await nextScan(h, 2)
    expect(h.review).toHaveBeenCalledTimes(2)
  })

  it('two heads listed for one pull request are two entries: neither is dropped as a duplicate', async () => {
    const newer = 'b'.repeat(40)
    const h = schedule({
      repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 1, newer), eligible(A, 1)] },
      reply: () => ({ status: 'head-moved', reason: 'moved' }),
    })
    await idle(h)
    expect(h.review.mock.calls.map(([{ candidate }]) => candidate.expectedHeadSha)).toEqual([HEAD, newer])
  })

  it('another no-model refusal ends that head\'s turn only, and the head may be considered again at a later scan', async () => {
    let refusing = true
    const h = schedule({
      repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] },
      reply: ({ number }) => (refusing && number === 1 ? { status: 'head-moved', reason: 'moved' } : { status: 'recorded', sessions: 1 }),
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${A}#2`])
    expect(reviewEnding({ homedir: h.home, repo: A, number: 1, headSha: HEAD })).toBe('no-model-refusal')

    refusing = false
    h.listings[A] = [eligible(A, 1)]
    await nextScan(h, 2)
    expect(h.reviewed).toEqual([`${A}#1`, `${A}#2`, `${A}#1`])
  })
})

describe('ST-61/AC-6a: a record that cannot be kept ends the coordinator', () => {
  it('a stand-in record-failed goes to fail, and nothing more is admitted', async () => {
    const admission = vi.fn(async () => ({ status: 'record-failed', file: 'reviews.json', reason: 'the record could not be written' }))
    const h = schedule({ repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] }, admission })
    expect((await h.coordinator.done).message).toBe('the record could not be written')
    await h.scheduling
    expect(admission).toHaveBeenCalledTimes(1)
    expect(h.coordinator.admit(() => {})).toBe(false)
    expect(existsSync(coordinatorPath(h.home))).toBe(false)
  })

  it('a reviews.json that cannot be read at a scan ends it through reviewEnding, starting no review, and the next start refuses the file', async () => {
    const home = freshHome()
    const file = seed(reviewsPath(home), '{ "reviews": [')
    const h = schedule({ home, repos: [A], listings: { [A]: [eligible(A, 1)] } })
    expect((await h.coordinator.done).message).toContain(`${file} is malformed`)
    await h.scheduling
    expect(h.review).not.toHaveBeenCalled()
    expect(h.clock.wait).not.toHaveBeenCalled()

    seed(userConfigPath({ env: {}, homedir: home }), fixtureUserConfig())
    const spawnFn = vi.fn()
    const again = await command(['start'], home, { spawnFn })
    expect(again.code).toBe(1)
    expect(again.err).toContain(`${file} is malformed`)
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it('a reviews.json unreadable just before admitting ends it through reviewEnding, with nothing admitted', async () => {
    const home = freshHome()
    const file = reviewsPath(home)
    const admission = vi.fn()
    const h = schedule({
      home, repos: [A], listings: { [A]: [eligible(A, 1)] },
      updateCheckout: async () => { seed(file, 'not json') },
      admission,
    })
    expect((await h.coordinator.done).message).toContain(`${file} is malformed`)
    expect(admission).not.toHaveBeenCalled()
  })

  it('an outcome that cannot be written ends it, and the next start moves the entry still running', async () => {
    const home = freshHome()
    const file = reviewsPath(home)
    const h = schedule({
      home, repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] },
      reply: () => {
        mkdirSync(`${file}.tmp`)
        return { status: 'recorded', sessions: 1 }
      },
    })
    expect(await h.coordinator.done).toBeInstanceOf(Error)
    await h.scheduling
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(readReviews(file).map(({ state }) => state)).toEqual(['running'])

    rmSync(`${file}.tmp`, { recursive: true })
    expect(interruptRunning({ homedir: home }).map(({ number }) => number)).toEqual([1])
    expect(reviewEnding({ homedir: home, repo: A, number: 1, headSha: HEAD })).toBe('model-consuming-failure')
  })

  it('already-admitted ends that head\'s turn and starts no session', async () => {
    const home = freshHome()
    const entry = { repo: A, number: 1, headSha: HEAD, state: 'running', startedAt: '2026-11-02T09:00:00.000Z' }
    seed(reviewsPath(home), { reviews: [entry] })
    const h = schedule({ home, repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] } })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#2`])
    expect(readReviews(reviewsPath(home))[0]).toEqual(entry)
  })

  it('already-admitted is the last outcome when nothing follows it', async () => {
    const home = freshHome()
    seed(reviewsPath(home), { reviews: [{ repo: A, number: 1, headSha: HEAD, state: 'running', startedAt: '2026-11-02T09:00:00.000Z' }] })
    const h = schedule({ home, repos: [A], listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    expect(h.review).not.toHaveBeenCalled()
    expect(recordOf(h).lastOutcome).toEqual({ repo: A, number: 1, headSha: HEAD, status: 'already-admitted', at: '2026-11-02T10:00:00.000Z' })
  })
})

describe('ST-61/AC-7: a failed head is not paid for twice', () => {
  for (const [name, reply] of [
    ['session-failed', () => ({ status: 'session-failed', reason: 'stalled', sessions: 1 })],
    ['malformed-verdict', () => ({ status: 'malformed-verdict', reason: 'twice', sessions: 2 })],
    ['a review that threw', () => { throw new Error('it threw') }],
  ]) {
    it(`${name}: not reviewed on later scans or after a restart, listed by status with its entry unchanged, and a new head is eligible`, async () => {
      const home = freshHome()
      const listings = { [A]: [eligible(A, 1)] }
      const h = schedule({ home, repos: [A], listings, reply })
      await idle(h)
      expect(h.reviewed).toEqual([`${A}#1`])
      await nextScan(h, 2)
      await nextScan(h, 3)
      expect(h.review).toHaveBeenCalledTimes(1)
      expect(h.listCandidates).toHaveBeenCalledTimes(3)

      const before = readFileSync(reviewsPath(home), 'utf8')
      const status = await statusFromAnotherProcess(home)
      expect(status.failedHeads).toEqual([{ repo: A, number: 1, headSha: HEAD, status: expect.any(String), endedAt: expect.any(String) }])
      expect(readFileSync(reviewsPath(home), 'utf8')).toBe(before)

      h.coordinator.fail(new Error('restarted'))
      await h.coordinator.done
      await h.scheduling
      const again = schedule({ home, repos: [A], listings })
      await idle(again)
      expect(again.review).not.toHaveBeenCalled()

      const newer = 'b'.repeat(40)
      listings[A] = [eligible(A, 1, newer)]
      await nextScan(again, 2)
      expect(again.review).toHaveBeenCalledTimes(1)
      expect(again.review.mock.calls[0][0].candidate.expectedHeadSha).toBe(newer)
    })
  }

  it('discovery listing the same pull request and head twice: a failure of the first means the second starts no review, and the next head still does', async () => {
    const h = schedule({
      repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 1), eligible(A, 2)] },
      reply: ({ number }) => (number === 1 ? { status: 'session-failed', reason: 'stalled', sessions: 1 } : { status: 'recorded', sessions: 1 }),
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`, `${A}#2`])
    expect(reviewEnding({ homedir: h.home, repo: A, number: 1, headSha: HEAD })).toBe('model-consuming-failure')
  })

  it('a head that has come to count as failed since the scan is skipped just before admitting, and the next head still runs', async () => {
    const home = freshHome()
    const failed = {
      repo: A, number: 1, headSha: HEAD, state: 'ended', startedAt: '2026-11-02T09:00:00.000Z', endedAt: '2026-11-02T09:01:00.000Z',
      result: { status: 'session-failed', sessions: 1 },
    }
    let once = true
    const h = schedule({
      home, repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] },
      updateCheckout: vi.fn(async () => {
        if (once) seed(reviewsPath(home), { reviews: [failed] })
        once = false
      }),
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#2`])
  })

  it('an interrupted head is not reviewed again either', async () => {
    const home = freshHome()
    seed(reviewsPath(home), {
      reviews: [{ repo: A, number: 1, headSha: HEAD, state: 'ended', startedAt: '2026-11-02T09:00:00.000Z', endedAt: '2026-11-02T09:01:00.000Z', result: { status: 'interrupted' } }],
    })
    const h = schedule({ home, repos: [A], listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    expect(h.review).not.toHaveBeenCalled()
    const { failedHeads } = await statusFromAnotherProcess(home)
    expect(failedHeads).toEqual([{ repo: A, number: 1, headSha: HEAD, status: 'interrupted', endedAt: '2026-11-02T09:01:00.000Z' }])
  })

  it('a verdict from a manual review takes the head out of discovery, and a verdict or refusal is not listed as failed', async () => {
    const h = schedule({ repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] }, reply: ({ number }) => (number === 1 ? { status: 'recorded', sessions: 1 } : { status: 'head-moved', reason: 'moved' }) })
    await idle(h)
    h.listings[A] = [{ ...eligible(A, 1), status: 'already-reviewed', reason: 'a verdict is already at its head' }]
    await nextScan(h, 2)
    expect(h.review).toHaveBeenCalledTimes(2)
    expect(await statusFromAnotherProcess(h.home)).not.toHaveProperty('failedHeads')
  })
})

describe('ST-61/AC-8: stop, deactivation and status', () => {
  const heldReview = () => {
    const held = { release: null }
    held.reply = () => new Promise((resolve) => { held.release = () => resolve({ status: 'recorded', sessions: 1 }) })
    return held
  }

  it('a stop during a stand-in review: the review finishes, its outcome is written, nothing more is admitted, and no scan follows', async () => {
    const held = heldReview()
    const h = schedule({ repos: [A, B], listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)] }, reply: held.reply })
    await until(() => held.release !== null)
    const stopped = await command(['stop'], h.home)
    expect(stopped.out).toMatch(/^stopping: /)
    const stopping = await statusFromAnotherProcess(h.home)
    expect(stopping).toMatchObject({ status: 'stopping', intervalMinutes: INTERVAL, active: { repo: A, number: 1, headSha: HEAD } })

    held.release()
    expect(await h.coordinator.done).toBe(null)
    await h.scheduling
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    expect(h.clock.wait).not.toHaveBeenCalled()
    expect(reviewEnding({ homedir: h.home, repo: A, number: 1, headSha: HEAD })).toBe('verdict')
    expect(existsSync(coordinatorPath(h.home))).toBe(false)
    expect(existsSync(stopRequestPath(h.home))).toBe(false)
  })

  it('a stop while idle ends the wait, without the interval passing', async () => {
    const h = schedule({ repos: [A] })
    await idle(h)
    expect((await command(['stop'], h.home)).out).toMatch(/^stopped: /)
    expect(await h.coordinator.done).toBe(null)
    await h.scheduling
    expect(h.clock.waits).toHaveLength(1)
  })

  it('a project deactivated during a stand-in review: that review finishes, and the project is not admitted afterwards', async () => {
    const home = freshHome()
    const held = heldReview()
    const h = schedule({ home, repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] }, reply: held.reply })
    await until(() => held.release !== null)
    writeProjects(home, [])
    held.release()
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(reviewEnding({ homedir: home, repo: A, number: 1, headSha: HEAD })).toBe('verdict')
  })

  it('status, in a separate process, shows the active project, PR and full head, the interval, the next scan, the last outcome and the reasons', async () => {
    const held = heldReview()
    const h = schedule({
      repos: [A, B], listings: { [A]: new Error('GitHub said 502'), [B]: [eligible(B, 1), eligible(B, 2)] },
      reply: ({ number }) => (number === 1 ? { status: 'head-moved', reason: 'it moved' } : held.reply()),
    })
    await until(() => held.release !== null)
    const during = await statusFromAnotherProcess(h.home)
    expect(during).toMatchObject({
      status: 'running',
      pid: process.pid,
      intervalMinutes: INTERVAL,
      nextScanAt: null,
      active: { repo: B, number: 2, headSha: HEAD },
      lastOutcome: { repo: B, number: 1, headSha: HEAD, status: 'head-moved', counted: 'no-model-refusal', reason: 'it moved' },
      projectProblems: [{ repo: A, reason: 'discovery failed: GitHub said 502' }],
      recordsProblem: null,
    })
    held.release()
    await idle(h)
    const after = await statusFromAnotherProcess(h.home)
    expect(after.active).toBe(null)
    expect(after.nextScanAt).toBe('2026-11-02T10:15:00.000Z')
    expect(after.lastOutcome).toMatchObject({ number: 2, status: 'recorded', counted: 'verdict' })

    const lines = []
    expect(await main(['status'], { homedir: h.home, out: (line) => lines.push(line) })).toBe(0)
    const text = lines.join('\n')
    expect(text).toContain('Scan interval: 15 minutes.')
    expect(text).toContain('Next scan: 2026-11-02T10:15:00.000Z.')
    expect(text).toContain(`Last outcome: ${B} pull request #2, head ${HEAD}: recorded (verdict)`)
    expect(text).toContain(`${A}: no review until a later scan: discovery failed: GitHub said 502`)
  })

  it('status says when the record of reviews cannot be read, and still reports, and changes nothing', async () => {
    const home = freshHome()
    const file = seed(reviewsPath(home), '{ "reviews": [')
    const seen = await statusFromAnotherProcess(home)
    expect(seen.status).toBe('stopped')
    expect(seen.reviewsProblem).toContain(`${file} is malformed`)
    expect(readFileSync(file, 'utf8')).toBe('{ "reviews": [')
    expect((await command(['status'], home)).out).toContain(`The record of reviews cannot be read: ${file} is malformed`)
  })

  it('no credentials reach the record: a URL\'s user and password are taken out of a reason', async () => {
    expect(withoutCredentials('fatal: unable to access \'https://me:s3cret@github.com/crew/alpha.git/\'')).toBe('fatal: unable to access \'https://github.com/crew/alpha.git/\'')
    const h = schedule({ repos: [A], listings: { [A]: new Error('unable to access https://me:s3cret@github.com/crew/alpha.git') } })
    await idle(h)
    expect(readFileSync(coordinatorPath(h.home), 'utf8')).not.toContain('s3cret')
    expect(JSON.stringify(await statusFromAnotherProcess(h.home))).not.toContain('s3cret')
  })

  it('a failed write of these fields is not fatal: the coordinator carries on, and its next write replaces them', async () => {
    const home = freshHome()
    const blocker = `${coordinatorPath(home)}.tmp`
    const held = heldReview()
    const h = schedule({
      home, repos: [A], listings: { [A]: [eligible(A, 1), eligible(A, 2)] },
      updateCheckout: async () => { if (!existsSync(blocker)) mkdirSync(blocker) },
      reply: ({ number }) => (number === 1 ? held.reply() : { status: 'recorded', sessions: 1 }),
    })
    await until(() => held.release !== null)
    // `active` could not be written, so the record is as it was before this review.
    expect(recordOf(h).active ?? null).toBe(null)
    held.release()
    await until(() => h.reviewed.length === 2)
    await until(() => h.clock.waits.length > 0)
    expect(h.coordinator.admitting()).toBe(true)
    rmSync(blocker, { recursive: true })
    h.listings[A] = []
    await nextScan(h, 2)
    expect(recordOf(h)).toMatchObject({ lastOutcome: { number: 2, status: 'recorded' }, active: null, intervalMinutes: INTERVAL })
  })

  it('once the coordinator has removed its record, report does not write it back', async () => {
    const home = freshHome()
    const coordinator = runCoordinator({ homedir: home, pollMs: 10, fields: { intervalMinutes: INTERVAL } })
    coordinator.fail(new Error('over'))
    await coordinator.done
    coordinator.report({ active: null })
    expect(existsSync(coordinatorPath(home))).toBe(false)
  })

  it('report writes only when a field changes', async () => {
    const home = freshHome()
    const coordinator = runCoordinator({ homedir: home, pollMs: 10, fields: { intervalMinutes: INTERVAL } })
    running.push({ coordinator, scheduling: Promise.resolve() })
    coordinator.report({ active: null })
    // A mark no write of the coordinator's would keep, so that its going shows a write happened.
    const file = coordinatorPath(home)
    const marked = JSON.stringify({ ...readRecord(file), mark: true })
    writeFileSync(file, marked)
    coordinator.report({ active: null })
    expect(readFileSync(file, 'utf8')).toBe(marked)
    coordinator.report({ intervalMinutes: INTERVAL })
    expect(readFileSync(file, 'utf8')).toBe(marked)

    // A write that fails leaves the file as it was, and the next one carries what it had.
    const blocker = `${file}.tmp`
    mkdirSync(blocker)
    coordinator.report({ active: { repo: A, number: 1, headSha: HEAD } })
    expect(readFileSync(file, 'utf8')).toBe(marked)
    rmSync(blocker, { recursive: true })
    coordinator.report({ nextScanAt: null })
    const record = readRecord(file)
    expect(record).toMatchObject({ active: { repo: A, number: 1, headSha: HEAD }, nextScanAt: null, intervalMinutes: INTERVAL, state: 'running' })
    expect(record).not.toHaveProperty('mark')
  })
})

const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args,
], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

describe('ST-61/AC-9: only reviews, whatever a project\'s conventions', () => {
  const UNDER = { ok: true, session: { percent: 10, resetsAt: 't1' }, weekly: { percent: 10, resetsAt: 't2' } }
  const ISSUES = 'crew/issues'
  const FILES = 'crew/files'
  const INACTIVE = 'crew/inactive'
  const UNIT = 'A plain client requirement, with no story frontmatter.'

  /** A local origin of `repo`, whose main has its settings, and a branch `change` with a head. */
  function origin(root, repo, settings) {
    const [, name] = repo.split('/')
    const bare = path.join(root, `${name}.git`)
    const seedDir = path.join(root, `${name}-seed`)
    git(root, 'init', '-q', '--bare', '-b', 'main', bare)
    git(root, 'clone', '-q', bare, seedDir)
    mkdirSync(path.join(seedDir, 'policy'))
    mkdirSync(path.join(seedDir, 'work'))
    writeFileSync(path.join(seedDir, 'policy', 'review.md'), '# Client checklist\n\n## Client policy\n\n1. Respect the client requirement.\n')
    writeFileSync(path.join(seedDir, 'work', 'requirement.md'), UNIT)
    writeFileSync(path.join(seedDir, 'steward.config.json'), JSON.stringify(fixtureSettings({ repo, rulesFile: 'policy/review.md', setup: null, check: null, ...settings })))
    git(seedDir, 'add', '.')
    git(seedDir, 'commit', '-qm', 'client base')
    git(seedDir, 'push', '-q', 'origin', 'main')
    git(seedDir, 'checkout', '-qb', 'change')
    writeFileSync(path.join(seedDir, `${name}.txt`), name)
    git(seedDir, 'add', '.')
    git(seedDir, 'commit', '-qm', 'a change')
    git(seedDir, 'push', '-q', 'origin', 'change')
    return { bare, seedDir, head: git(seedDir, 'rev-parse', 'HEAD') }
  }

  /** A stand-in GitHub for `repo`, which admits reads and the reviewer's marker comment. */
  function github(repo, pull) {
    const requests = [], posted = []
    const prefix = `/repos/${repo}`
    const fetch = async (url, init) => {
      const u = new URL(url)
      requests.push(`${init.method} ${u.pathname}`)
      const json = (data) => ({ ok: true, json: async () => data })
      if (init.method === 'GET') {
        if (u.pathname === `${prefix}/git/matching-refs/heads/release/v`) return json([])
        if (u.pathname === `${prefix}/pulls`) return json(u.searchParams.get('base') === 'main' && Number(u.searchParams.get('page') ?? 1) === 1 ? [pull] : [])
        if (u.pathname === `${prefix}/pulls/${pull.number}`) return json(pull)
        if (u.pathname === `${prefix}/issues/${pull.number}/labels`) return json([])
        if (u.pathname === `${prefix}/issues/${pull.number}/comments`) {
          return json(posted.map((body, i) => ({ id: i + 1, user: { login: 'crew' }, author_association: 'OWNER', body })))
        }
        if (u.pathname === `${prefix}/issues/81`) return json({ number: 81, title: 'Client issue', body: UNIT })
      }
      if (init.method === 'POST' && u.pathname === `${prefix}/issues/${pull.number}/comments`) {
        posted.push(JSON.parse(init.body).body)
        return json({ id: 123 })
      }
      throw new Error(`forbidden or unexpected GitHub operation: ${init.method} ${url}`)
    }
    const auth = { repo, fetch, getToken: async () => 'fixture-token' }
    return { contexts: { ctx: createContext(auth), inspectCtx: createInspectContext(auth) }, requests, posted }
  }

  it('two activated projects with issue and file unit links, one with land true and one false, and an inactive one: each reviewed once, in turns, from origin\'s main, with nothing but a marker comment written', async () => {
    const root = path.join(base, `origins-${++counter}`)
    mkdirSync(root)
    const home = freshHome()
    const issues = origin(root, ISSUES, { unitLinks: ['issue'], land: true })
    const files = origin(root, FILES, { unitLinks: ['file'], land: false })
    for (const [repo, { bare }] of [[ISSUES, issues], [FILES, files]]) {
      const owned = ownedCheckoutPath(home, repo)
      mkdirSync(path.dirname(owned), { recursive: true })
      git(root, 'clone', '-q', '--no-checkout', '--branch', 'main', '--single-branch', bare, owned)
    }
    writeProjects(home, [ISSUES, FILES])
    const pull = (number, head, body) => ({
      number, head: { sha: head, ref: 'change' }, base: { ref: 'main' }, state: 'open', author_association: 'OWNER', draft: false, labels: [], body,
    })
    const hubs = {
      [ISSUES]: github(ISSUES, pull(1, issues.head, 'Closes #81')),
      [FILES]: github(FILES, pull(2, files.head, 'Unit: work/requirement.md')),
      [INACTIVE]: github(INACTIVE, pull(3, HEAD, 'Unit: none')),
    }
    const contexts = vi.fn((repo) => hubs[repo].contexts)

    const sessions = []
    const run = async (args) => {
      sessions.push(args)
      const head = args.prompt.includes(issues.head) ? issues.head : files.head
      const result = JSON.stringify({ head, verdict: 'pass', summary: 'Read client policy.', findings: [], sections: [{ name: 'Client policy', applied: true }] })
      return { pid: 1, record: {
        role: 'reviewer', exitCode: 0, signal: null, stoppedFor: null,
        stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result }),
      } }
    }
    const reviewOptions = {
      baseEnv: {}, userConfig: async () => fixtureUserConfig(), usage: async () => UNDER, scratchRoot: root,
      sessionOptions: { run, executable: 'stand-in', timeoutMs: 4567, stallMs: 3456, maxBudgetUsd: 1.25 },
    }

    const clock = controllableClock()
    const coordinator = runCoordinator({ homedir: home, pollMs: 10, now: clock.now, fields: { intervalMinutes: INTERVAL } })
    const scheduling = scheduleReviews({ homedir: home, coordinator, intervalMinutes: INTERVAL, contexts, reviewOptions, now: clock.now, wait: clock.wait })
    running.push({ coordinator, scheduling })
    await until(() => clock.waits.length > 0, 45_000)

    expect(contexts).not.toHaveBeenCalledWith(INACTIVE)
    expect(hubs[INACTIVE].requests).toEqual([])
    // `crew/files` sorts before `crew/issues`.
    expect(readReviews(reviewsPath(home)).map(({ repo, number, result }) => [repo, number, result.status])).toEqual([
      [FILES, 2, 'recorded'], [ISSUES, 1, 'recorded'],
    ])
    expect(sessions).toHaveLength(2)
    for (const { prompt } of sessions) {
      expect(prompt).toContain(UNIT)
      expect(prompt).toContain('Client policy')
    }
    for (const repo of [ISSUES, FILES]) {
      expect(hubs[repo].posted).toHaveLength(1)
      expect(hubs[repo].requests.filter((r) => !r.startsWith('GET '))).toHaveLength(1)
      expect(hubs[repo].requests.some((r) => /dispatches|statuses|merges/.test(r))).toBe(false)
    }
    expect(git(ownedCheckoutPath(home, ISSUES), 'rev-parse', 'HEAD')).toBe(git(issues.seedDir, 'rev-parse', 'origin/main'))

    // A verdict now stands at each head, so a later scan starts no session.
    clock.elapse()
    await until(() => clock.wait.mock.calls.length === 2, 45_000)
    expect(sessions).toHaveLength(2)
  })

  it('ST-85/AC-3, AC-7: the Git commands of a real review and of a coding turn on one owned checkout, running together, never overlap', async () => {
    // `coder.mjs` is a stand-in in this file; its real `git` and `pushBranch` are what a turn runs.
    const { git: coderGit, pushBranch } = await vi.importActual('./coder.mjs')
    const root = path.join(base, `origins-${++counter}`)
    mkdirSync(root)
    const home = freshHome()
    const { bare, head } = origin(root, FILES, { unitLinks: ['file'] })
    const owned = ownedCheckoutPath(home, FILES)
    mkdirSync(path.dirname(owned), { recursive: true })
    git(root, 'clone', '-q', '--no-checkout', '--branch', 'main', '--single-branch', bare, owned)
    writeProjects(home, [FILES])
    const hub = github(FILES, {
      number: 2, head: { sha: head, ref: 'change' }, base: { ref: 'main' }, state: 'open', author_association: 'OWNER', draft: false, labels: [], body: 'Unit: work/requirement.md',
    })

    // The coding turn repeats its Git steps until the review has ended, and the review starts only
    // once the turn is running, so the two are at work together.
    let coding = false, reviewed = false, rounds = 0
    const turn = async ({ admit }) => {
      const work = admit(async () => {
        while (!reviewed) {
          const branch = `handoff/H-${++rounds}`
          const tree = path.join(root, `coder-${rounds}`)
          await coderGit(owned, ['fetch', 'origin', 'main'])
          coding = true
          const baseSha = (await coderGit(owned, ['rev-parse', 'origin/main'])).trim()
          await coderGit(owned, ['worktree', 'add', '--no-track', '-b', branch, tree, baseSha])
          await coderGit(tree, ['-c', 'user.name=crew', '-c', 'user.email=crew@example.com', 'commit', '-q', '--allow-empty', '-m', 'coded'])
          expect(await pushBranch({ cwd: tree, branch, baseSha })).toMatchObject({ status: 'pushed' })
          await coderGit(owned, ['worktree', 'remove', '--force', tree])
        }
        return { status: 'none' }
      })
      return work
    }
    const run = async () => ({ pid: 1, record: {
      role: 'reviewer', exitCode: 0, signal: null, stoppedFor: null,
      stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: JSON.stringify({ head, verdict: 'pass', summary: 'Read.', findings: [], sections: [{ name: 'Client policy', applied: true }] }) }),
    } })
    const reviewOptions = {
      baseEnv: {}, userConfig: async () => fixtureUserConfig(), usage: async () => UNDER, scratchRoot: root,
      sessionOptions: { run, executable: 'stand-in', timeoutMs: 4567, stallMs: 3456, maxBudgetUsd: 1.25 },
    }

    const traces = path.join(root, 'traces')
    mkdirSync(traces)
    vi.stubEnv('GIT_TRACE2_EVENT', traces)
    try {
      const clock = controllableClock()
      const coordinator = runCoordinator({ homedir: home, pollMs: 10, now: clock.now, fields: { intervalMinutes: INTERVAL } })
      let scans = 0
      const listCandidates = async () => (++scans === 1 ? [] : [eligible(FILES, 2, head)])
      const scheduling = scheduleReviews({
        homedir: home, coordinator, intervalMinutes: INTERVAL, contexts: () => hub.contexts, listCandidates, reviewOptions, coding: { turn }, now: clock.now, wait: clock.wait,
      })
      running.push({ coordinator, scheduling })
      await until(() => coding && clock.waits.length > 0, 45_000)
      clock.elapse()
      await until(() => readReviews(reviewsPath(home))[0]?.result !== undefined, 45_000).finally(() => { reviewed = true })
      expect(readReviews(reviewsPath(home))[0].result.status).toBe('recorded')
      await until(() => readRecord(coordinatorPath(home)).codingProblem === null, 45_000)
    } finally {
      reviewed = true
      vi.unstubAllEnvs()
    }

    // Each Git process writes one file of events; one that another Git process started has a `/` in
    // its session ID, and belongs to the command that started it.
    const commands = readdirSync(traces).map((name) => {
      const events = readFileSync(path.join(traces, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      const started = events.find(({ event }) => event === 'start')
      return { sid: started.sid, argv: started.argv.join(' '), from: started.time, to: events.at(-1).time }
    }).filter(({ sid }) => !sid.includes('/')).sort((a, b) => (a.from < b.from ? -1 : 1))
    const at = (part) => commands.findIndex(({ argv }) => argv.includes(part))
    // The review ran amid the turn's commands: a coding command came before and after it.
    expect(at('fetch --prune')).toBeGreaterThan(at('fetch origin main'))
    expect(commands.findLastIndex(({ argv }) => argv.includes('handoff/H-'))).toBeGreaterThan(at('worktree add --detach'))
    const overlapping = commands.slice(1).flatMap((command, i) => (command.from < commands[i].to ? [[commands[i].argv, command.argv]] : []))
    expect(overlapping).toEqual([])
  })

  it('the owned checkout is brought to origin\'s main for a turn, not left where activation put it', async () => {
    const root = path.join(base, `origins-${++counter}`)
    mkdirSync(root)
    const home = freshHome()
    const { bare, seedDir } = origin(root, ISSUES, { unitLinks: ['issue'] })
    const owned = ownedCheckoutPath(home, ISSUES)
    mkdirSync(path.dirname(owned), { recursive: true })
    git(root, 'clone', '-q', '--no-checkout', '--branch', 'main', '--single-branch', bare, owned)
    git(seedDir, 'checkout', '-q', 'main')
    writeFileSync(path.join(seedDir, 'later.txt'), 'later')
    git(seedDir, 'add', '.')
    git(seedDir, 'commit', '-qm', 'main moved')
    git(seedDir, 'push', '-q', 'origin', 'main')
    const moved = git(seedDir, 'rev-parse', 'HEAD')
    const atReview = []
    const h = schedule({
      home, repos: [ISSUES], listings: { [ISSUES]: [eligible(ISSUES, 1)] }, updateCheckout: updateOwnedCheckout,
      reply: () => {
        atReview.push(git(owned, 'rev-parse', 'HEAD'))
        return { status: 'recorded', sessions: 1 }
      },
    })
    await idle(h)
    expect(atReview).toEqual([moved])
  })

  it('the fairness and scanning are documented, and the design has no ST-61 marker', () => {
    const design = readFileSync(path.join(ROOT, 'docs', 'agent-workflow-design.md'), 'utf8')
    expect(design).not.toMatch(/\*\*Planned \([^)]*\bST-61\b/)
    const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\s+/g, ' ')
    expect(readme).toContain('round-robin')
    expect(readme).toContain('scanIntervalMinutes')
  })
})

describe('ST-83: landing candidates are discovered on the coordinator cadence', () => {
  const LANDING_MINUTES = 4
  const LANDING_MS = LANDING_MINUTES * 60_000
  const found = (repo, number, headSha = HEAD) => ({ repo, number, headSha })

  /**
   * A scheduler with landing discovery. `settings` maps a repository to what reading its current
   * `main` settings gives: the settings, or an `Error` to throw. `delivered` has each scan's candidates.
   */
  function discover({ settings = {}, landing: landingOptions = {}, ...over } = {}) {
    const home = over.home ?? freshHome()
    const delivered = []
    const readSettings = vi.fn(async (dir) => {
      const repo = Object.keys(settings).find((name) => dir === ownedCheckoutPath(home, name))
      if (settings[repo] instanceof Error) throw settings[repo]
      return settings[repo] ?? fixtureSettings({ land: false })
    })
    const landing = { onCandidates: (candidates) => { delivered.push(candidates) }, ...landingOptions }
    const h = schedule({ ...over, home, landing, readSettings })
    return Object.assign(h, { delivered, readSettings })
  }
  const landOn = (...repos) => Object.fromEntries(repos.map((repo) => [repo, fixtureSettings({ repo, land: true })]))

  it('ST-83/AC-2: with no landing interval, landing shares the review scan and its wake-up', async () => {
    const h = discover({ repos: [A], settings: landOn(A), listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    expect(h.delivered).toEqual([[found(A, 1)]])
    expect(h.clock.wait.mock.calls).toEqual([[INTERVAL_MS]])
    expect(recordOf(h).nextScanAt).toBe(new Date(h.clock.now().getTime() + INTERVAL_MS).toISOString())
    expect(recordOf(h)).not.toHaveProperty('nextLandingScanAt')
    expect(recordOf(h).landingCandidates).toEqual([found(A, 1)])

    await nextScan(h, 2)
    expect(h.delivered).toHaveLength(2)
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
  })

  it('ST-83/AC-2: with a landing interval, landing is due on its own time and the idle wake-up is the earlier one', async () => {
    const h = discover({ repos: [A], settings: landOn(A), landing: { intervalMinutes: LANDING_MINUTES }, listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    expect(h.delivered).toHaveLength(1)
    expect(h.clock.wait.mock.calls).toEqual([[LANDING_MS]])
    const start = h.clock.now().getTime()
    expect(recordOf(h).nextScanAt).toBe(new Date(start + LANDING_MS).toISOString())
    expect(recordOf(h).nextLandingScanAt).toBe(new Date(start + LANDING_MS).toISOString())

    // A landing scan alone: no review scan, so no new queue and no second review of the head.
    await nextScan(h, 2)
    expect(h.delivered).toHaveLength(2)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(h.clock.wait.mock.calls[1]).toEqual([LANDING_MS])

    // At 8 and 12 minutes, landing only. At 15 the review scan alone is due, then landing at 16.
    await nextScan(h, 3)
    await nextScan(h, 4)
    expect(h.delivered).toHaveLength(4)
    expect(h.listCandidates).toHaveBeenCalledTimes(4)
    await nextScan(h, 5)
    expect(h.delivered).toHaveLength(4)
    expect(h.listCandidates).toHaveBeenCalledTimes(5)
    expect(h.reviewed).toEqual([`${A}#1`, `${A}#1`])
    expect(h.clock.wait.mock.calls[4]).toEqual([60_000])
    await nextScan(h, 6)
    expect(h.delivered).toHaveLength(5)
    expect(h.listCandidates).toHaveBeenCalledTimes(6)
  })

  it('ST-83/AC-3: a head with a verdict is a candidate, though the review queue leaves it out; a draft and other refusals are not', async () => {
    const listings = {
      [A]: [
        eligible(A, 1),
        { ...eligible(A, 2), status: 'already-reviewed', reason: 'a verdict is already at its head' },
        { ...eligible(A, 3), status: 'draft', reason: 'a draft' },
        { ...eligible(A, 4), status: 'unsupported-base', reason: 'unsupported base (x)' },
        { ...eligible(A, 5), status: 'not-open', reason: 'no longer open' },
        { ...eligible(A, 6), status: 'review-blocked', reason: 'labelled review-blocked' },
      ],
    }
    const h = discover({ repos: [A], settings: landOn(A), listings })
    await idle(h)
    expect(h.delivered).toEqual([[found(A, 1), found(A, 2)]])
    expect(h.reviewed).toEqual([`${A}#1`])
  })

  it('ST-83/AC-3: discovery does not depend on this coordinator having dispatched the reviewer', async () => {
    const other = 'b'.repeat(40)
    const h = discover({ repos: [A], settings: landOn(A), listings: { [A]: [{ ...eligible(A, 7, other), status: 'already-reviewed' }] } })
    await idle(h)
    expect(h.review).not.toHaveBeenCalled()
    expect(h.delivered).toEqual([[found(A, 7, other)]])
  })

  it('ST-83/AC-3: only activated projects are scanned for landing', async () => {
    const h = discover({
      repos: [A], settings: landOn(A, 'crew/inactive'),
      listings: { [A]: [eligible(A, 1)], 'crew/inactive': [eligible('crew/inactive', 9)] },
    })
    await idle(h)
    expect(h.delivered).toEqual([[found(A, 1)]])
    expect(h.readSettings).toHaveBeenCalledTimes(1)
  })

  it('ST-83/AC-4: current main settings are read after the checkout is brought to main, and only land exactly true admits', async () => {
    const h = discover({
      repos: [A, B, C], listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)], [C]: [eligible(C, 3)] },
      settings: { [A]: fixtureSettings({ land: false }), [B]: fixtureSettings({ land: 'true' }), [C]: fixtureSettings({ land: true }) },
    })
    await idle(h)
    expect(h.delivered).toEqual([[found(C, 3)]])
    expect(h.updateCheckout.mock.calls[0]).toEqual([ownedCheckoutPath(h.home, A)])
    expect(h.updateCheckout.mock.invocationCallOrder[0]).toBeLessThan(h.readSettings.mock.invocationCallOrder[0])
  })

  it('ST-83/AC-4: unreadable settings, settings without land, or a checkout that cannot be updated authorize nothing', async () => {
    const home = freshHome()
    const D = 'crew/delta'
    const h = discover({
      home, repos: [A, B, C, D],
      listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)], [C]: [eligible(C, 3)], [D]: [eligible(D, 4)] },
      settings: { [A]: new Error('steward.config.json: invalid JSON'), [B]: { repo: B }, [C]: fixtureSettings({ land: true }), [D]: fixtureSettings({ land: true }) },
      updateCheckout: vi.fn(async (dir) => { if (dir === ownedCheckoutPath(home, D)) throw new Error('could not fetch') }),
    })
    await idle(h)
    expect(h.delivered).toEqual([[found(C, 3)]])
    const reasons = Object.fromEntries(recordOf(h).landingProblems.map(({ repo, reason }) => [repo, reason]))
    expect(reasons).toEqual({
      [A]: 'settings or checkout: steward.config.json: invalid JSON',
      [D]: 'settings or checkout: could not fetch',
    })
    // D's review turn fails on the same update, which is a review problem of its own.
    expect(recordOf(h).projectProblems.map(({ repo }) => repo)).toEqual([D])
  })

  it('ST-83/AC-4: a cadence setting is no permission: with every project at land false, nothing is delivered', async () => {
    const h = discover({ repos: [A, B], landing: { intervalMinutes: LANDING_MINUTES }, listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)] } })
    await idle(h)
    expect(h.delivered).toEqual([[]])
    expect(recordOf(h).landingCandidates).toEqual([])
  })

  it('ST-83/AC-4: a project that turns land off on main is not a source at the next scan', async () => {
    const settings = landOn(A)
    const h = discover({ repos: [A], settings, listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    settings[A] = fixtureSettings({ land: false })
    await nextScan(h, 2)
    expect(h.delivered).toEqual([[found(A, 1)], []])
  })

  it('ST-83/AC-5: one candidate for each repository, number and head, however many times discovery lists it', async () => {
    const other = 'c'.repeat(40)
    const h = discover({
      repos: [A, B], settings: landOn(A, B),
      listings: {
        [A]: [eligible(A, 2), eligible(A, 2), { ...eligible(A, 2), status: 'already-reviewed' }, eligible(A, 2, other), eligible(A, 1)],
        [B]: [eligible(B, 1)],
      },
    })
    await idle(h)
    expect(h.delivered).toEqual([[found(A, 1), found(A, 2), found(A, 2, other), found(B, 1)]])
  })

  it('ST-83/AC-5: the identity handed on is only repository, number and full head SHA', async () => {
    const h = discover({ repos: [A], settings: landOn(A), listings: { [A]: [eligible(A, 5)] } })
    await idle(h)
    expect(Object.keys(h.delivered[0][0])).toEqual(['repo', 'number', 'headSha'])
  })

  it('ST-83/AC-2, ST-83/AC-6: a review held open delays the next due landing scan, and starts no parallel work', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const h = discover({
      repos: [A], settings: landOn(A), landing: { intervalMinutes: 1 }, listings: { [A]: [eligible(A, 1)] },
      reply: () => gate.then(() => ({ status: 'recorded', sessions: 1 })),
    })
    await until(() => h.review.mock.calls.length === 1)
    expect(h.delivered).toHaveLength(1)
    h.clock.advance(10 * 60_000)
    await sleep(100)
    expect(h.delivered).toHaveLength(1)
    expect(h.review).toHaveBeenCalledTimes(1)
    expect(h.listCandidates).toHaveBeenCalledTimes(1)
    expect(h.clock.wait).not.toHaveBeenCalled()

    release()
    await until(() => h.delivered.length === 2)
    await idle(h)
    expect(h.review).toHaveBeenCalledTimes(1)
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    expect(h.clock.wait.mock.calls).toEqual([[60_000]])
  })

  it('ST-83/AC-6: a discovery failure is reported and does not stop the scans; nothing is landed', async () => {
    const h = discover({ repos: [A], settings: landOn(A), landing: { intervalMinutes: LANDING_MINUTES }, listings: { [A]: new Error('GitHub said 502') } })
    await idle(h)
    expect(h.delivered).toEqual([[]])
    expect(recordOf(h).projectProblems).toEqual([{ repo: A, reason: 'discovery failed: GitHub said 502' }])
    expect(recordOf(h).landingProblems).toEqual([{ repo: A, reason: 'discovery failed: GitHub said 502' }])
    h.listings[A] = [{ ...eligible(A, 1), status: 'already-reviewed' }]
    await nextScan(h, 2)
    expect(h.delivered[1]).toEqual([found(A, 1)])
    // The afterEach checks that land, the runway, rotation, the coder and inspection were never reached.
  })

  it('ST-83/AC-4: a landing read that fails on a shared scan is shown as a landing problem only, while the review still runs', async () => {
    const home = freshHome()
    let failing = true
    const h = discover({
      home, repos: [A], settings: landOn(A), listings: { [A]: [eligible(A, 1)] },
      updateCheckout: vi.fn(async () => { if (failing) { failing = false; throw new Error('could not fetch') } }),
    })
    await idle(h)
    expect(h.reviewed).toEqual([`${A}#1`])
    expect(h.delivered).toEqual([[]])
    expect(recordOf(h).projectProblems).toEqual([])
    expect(recordOf(h).landingProblems).toEqual([{ repo: A, reason: 'settings or checkout: could not fetch' }])
    const text = (await command(['status'], home)).out
    expect(text).toContain(`${A}: no landing candidates from this project until a later scan: settings or checkout: could not fetch`)
    expect(text).not.toContain('no review until a later scan')
    expect(JSON.parse((await command(['status', '--json'], home)).out).landingProblems).toHaveLength(1)

    await nextScan(h, 2)
    expect(h.delivered[1]).toEqual([found(A, 1)])
    expect(recordOf(h).landingProblems).toEqual([])
  })

  it('ST-83/AC-4: a failure that stops reviews keeps the review wording, and a landing problem has its own', async () => {
    const home = freshHome()
    const h = discover({
      home, repos: [A, B], settings: landOn(A, B), listings: { [A]: [eligible(A, 1)], [B]: [eligible(B, 2)] },
      updateCheckout: vi.fn(async (dir) => { if (dir === ownedCheckoutPath(home, B)) throw new Error('could not fetch') }),
    })
    await idle(h)
    const lines = (await command(['status'], home)).out.split(/\r?\n/)
    expect(lines).toContain(`${B}: no landing candidates from this project until a later scan: settings or checkout: could not fetch`)
    expect(lines).toContain(`${B}: no review until a later scan: could not bring the owned checkout to origin's main: could not fetch`)
    expect(lines.filter((line) => line.startsWith(`${A}:`))).toEqual([])
  })

  it('ST-83: without landing options a scan reads no settings and delivers nothing', async () => {
    const readSettings = vi.fn(async () => fixtureSettings({ land: true }))
    const h = schedule({ repos: [A], listings: { [A]: [eligible(A, 1)] }, readSettings })
    await idle(h)
    expect(readSettings).not.toHaveBeenCalled()
    expect(recordOf(h)).not.toHaveProperty('landingCandidates')
    expect(recordOf(h)).not.toHaveProperty('landingProblems')
  })
})

describe('ST-84: the coordinator requests bounded unattended landing and reports outcomes', () => {
  const reviewed = (repo, number, headSha = HEAD) => ({ ...eligible(repo, number, headSha), status: 'already-reviewed' })
  const MERGED = (number) => ({ status: 'merged', pr: number, headSha: HEAD, mode: 'unattended', triggers: 1 })
  const landOn = (landWhen, ...repos) => Object.fromEntries(repos.map((repo) => [repo, fixtureSettings({ repo, land: true, landWhen })]))
  const lastLanding = (h) => recordOf(h).lastLanding
  const landed = (h) => until(() => recordOf(h)?.lastLanding !== undefined)

  /**
   * A scheduler with landing discovery and landing attempts. `settings` maps a repository to what
   * reading its current `main` settings gives, `pulls` a `repo#number` to what reading that pull
   * request gives (open at `HEAD` by default), and `land` stands for the pilot. Tests change
   * `settings` and `pulls` between the scan and the attempt.
   */
  function attempt({ settings = {}, pulls = {}, land = async ({ number }) => MERGED(number), attemptOptions = {}, landing = {}, ...over } = {}) {
    const home = over.home ?? freshHome()
    const landFn = vi.fn(land)
    const readPull = vi.fn(async (repo, number) => {
      const found = pulls[`${repo}#${number}`] ?? { state: 'open', headSha: HEAD }
      if (found instanceof Error) throw found
      return found
    })
    const readSettings = vi.fn(async (dir) => {
      const repo = Object.keys(settings).find((name) => dir === ownedCheckoutPath(home, name))
      if (settings[repo] instanceof Error) throw settings[repo]
      return settings[repo] ?? fixtureSettings({ land: false })
    })
    const h = schedule({ ...over, home, readSettings, landing: { attempt: { land: landFn, readPull, ...attemptOptions }, ...landing } })
    return Object.assign(h, { land: landFn, readPull, readSettings })
  }
  /** A gate: work that awaits `held` waits for `release()`. */
  function gate() {
    let release
    const held = new Promise((resolve) => { release = resolve })
    return { held, release }
  }

  it("ST-84/AC-1, ST-84/AC-2: a due candidate is rechecked, then the pilot is called once, unattended and once, with a context made from the settings' landWhen", async () => {
    const h = attempt({ repos: [A], settings: landOn(['test'], A), listings: { [A]: [reviewed(A, 7)] } })
    await landed(h)
    expect(h.land).toHaveBeenCalledTimes(1)
    const [args] = h.land.mock.calls[0]
    expect(args).toMatchObject({ number: 7, mode: 'unattended', once: true })
    expect(Object.keys(args).sort()).toEqual(['ctx', 'mode', 'number', 'once'])
    expect(args.ctx).toMatchObject({ repo: A, landing: true, landWhen: ['test'], rulesFile: 'REVIEW.md' })
    // The checkout and settings are read once by the scan and once again for the attempt, and the
    // pull request just before the call.
    expect(h.readPull).toHaveBeenCalledWith(A, 7)
    expect(h.readPull.mock.invocationCallOrder[0]).toBeLessThan(h.land.mock.invocationCallOrder[0])
    expect(h.readSettings).toHaveBeenCalledTimes(2)
    expect(h.updateCheckout).toHaveBeenCalledTimes(2)
    expect(lastLanding(h)).toMatchObject({ repo: A, number: 7, headSha: HEAD, status: 'merged', triggers: 1 })
    await until(() => recordOf(h).landingActive === null)
    expect(h.reviewed).toEqual([])
  })

  const REVOKED = {
    deactivated: { change: ({ home }) => writeProjects(home, []), reason: 'the project is no longer activated' },
    'land turned off': { change: ({ settings }) => { settings[A] = fixtureSettings({ repo: A, land: false }) }, reason: "land is not true in the project's current main settings" },
    'settings unreadable': { change: ({ settings }) => { settings[A] = new Error('steward.config.json: invalid JSON') }, reason: 'settings or checkout: steward.config.json: invalid JSON' },
    'head changed': { change: ({ pulls }) => { pulls[`${A}#7`] = { state: 'open', headSha: 'b'.repeat(40) } }, reason: `the head is now ${'b'.repeat(40)}` },
    'pull request closed': { change: ({ pulls }) => { pulls[`${A}#7`] = { state: 'closed', headSha: HEAD } }, reason: 'the pull request is closed' },
    'pull request unreadable': { change: ({ pulls }) => { pulls[`${A}#7`] = new Error('GitHub said 502') }, reason: 'could not recheck the pull request: GitHub said 502' },
  }
  it.each(Object.keys(REVOKED))('ST-84/AC-1, ST-84/AC-7: after the scan, when the case is "%s", nothing is dispatched and the reason is recorded', async (name) => {
    const { change, reason } = REVOKED[name]
    const home = freshHome()
    const settings = landOn('all-checks', A)
    const pulls = {}
    const h = attempt({
      home, repos: [A], settings, pulls, listings: { [A]: [reviewed(A, 7)] },
      landing: { onCandidates: () => change({ home, settings, pulls }) },
    })
    await landed(h)
    expect(h.land).not.toHaveBeenCalled()
    expect(lastLanding(h)).toMatchObject({ repo: A, number: 7, headSha: HEAD, status: 'not-attempted', reason })
  })

  it('ST-84/AC-1: a project deactivated while the checkout and settings are read for the attempt is sent nothing', async () => {
    const home = freshHome()
    let calls = 0
    const h = attempt({
      home, repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] },
      updateCheckout: vi.fn(async () => { if (++calls === 2) writeProjects(home, []) }),
    })
    await landed(h)
    expect(h.land).not.toHaveBeenCalled()
    expect(lastLanding(h)).toMatchObject({ status: 'not-attempted', reason: 'the project is no longer activated' })
  })

  it('ST-84/AC-1: a project deactivated while the pull request is read for the attempt is sent nothing', async () => {
    const home = freshHome()
    const h = attempt({
      home, repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] },
      attemptOptions: { readPull: async () => { writeProjects(home, []); return { state: 'open', headSha: HEAD } } },
    })
    await landed(h)
    expect(h.land).not.toHaveBeenCalled()
    expect(lastLanding(h)).toMatchObject({ status: 'not-attempted', reason: 'the project is no longer activated' })
  })

  it('ST-84/AC-5: when the pilot reports another head than the scan found, the outcome is attributed to the head the pilot reports, and says where the pull request was discovered', async () => {
    const other = 'b'.repeat(40)
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] },
      land: async ({ number }) => ({ ...MERGED(number), headSha: other }),
    })
    await landed(h)
    expect(lastLanding(h)).toMatchObject({ repo: A, number: 7, headSha: other, discoveredHeadSha: HEAD, status: 'merged' })
    const json = JSON.parse((await command(['status', '--json'], h.home)).out)
    expect(json.lastLanding).toMatchObject({ headSha: other, discoveredHeadSha: HEAD })
    expect((await command(['status'], h.home)).out).toContain(`Last landing: ${A} pull request #7, head ${other}: merged; discovered at head ${HEAD}, at `)
  })

  it('ST-84/AC-5: a pilot that reports no head, as when it found the pull request already merged, leaves the head unknown, never the discovered one', async () => {
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] },
      land: async ({ number }) => ({ ...MERGED(number), headSha: null }),
    })
    await landed(h)
    expect(lastLanding(h)).toMatchObject({ headSha: null, discoveredHeadSha: HEAD, status: 'merged' })
    expect(JSON.parse((await command(['status', '--json'], h.home)).out).lastLanding).toMatchObject({ headSha: null, discoveredHeadSha: HEAD })
    expect((await command(['status'], h.home)).out).toContain(`Last landing: ${A} pull request #7, head unknown: merged; discovered at head ${HEAD}, at `)
  })

  it('ST-84/AC-5: a pilot error is reported as threw, which does not say that a workflow was dispatched', async () => {
    const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] }, land: async () => { throw new Error('GET failed') } })
    await landed(h)
    const text = (await command(['status'], h.home)).out
    expect(text).toContain(`Last landing: ${A} pull request #7, head ${HEAD}: threw, at `)
    expect(text).not.toContain('dispatched')
  })

  it('ST-84/AC-5: a pilot that reports the head the scan found adds no discovered head', async () => {
    const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] } })
    await landed(h)
    expect(lastLanding(h)).not.toHaveProperty('discoveredHeadSha')
    expect(lastLanding(h).headSha).toBe(HEAD)
  })

  it('ST-106/AC-8: a candidate whose attempt returned protected-paths is listed as waiting for a manual landing, in the record, text and --json', async () => {
    const paths = ['.github/workflows/ci.yml', 'steward.config.json']
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1), reviewed(A, 2)] },
      land: async ({ number }) => (number === 1 ? { status: 'protected-paths', pr: 1, headSha: HEAD, paths, triggers: 0 } : MERGED(2)),
    })
    await until(() => lastLanding(h)?.number === 2)
    // --json says how it lands, as the text does (AC-8).
    const waiting = [{ repo: A, number: 1, headSha: HEAD, paths, landCommand: 'steward land 1' }]
    expect(recordOf(h).awaitingManualLanding).toEqual(waiting)
    // The last landing attempt is shown as it was.
    expect(lastLanding(h)).toMatchObject({ number: 2, status: 'merged' })
    expect(JSON.parse((await command(['status', '--json'], h.home)).out).awaitingManualLanding).toEqual(waiting)
    const text = (await command(['status'], h.home)).out
    expect(text).toContain('Pull requests waiting for a manual landing, as they change protected paths:')
    expect(text).toContain(`  ${A} pull request #1, head ${HEAD}: .github/workflows/ci.yml, steward.config.json; lands only by steward land 1`)
    expect(text).toContain(`Last landing: ${A} pull request #2, head ${HEAD}: merged`)
  })

  it('ST-106/AC-8: a new landing scan replaces the list, and a scan whose attempts find none leaves it empty', async () => {
    let protectedNow = true
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1)] },
      land: async () => (protectedNow ? { status: 'protected-paths', pr: 1, headSha: HEAD, paths: ['.claude/x.md'], triggers: 0 } : MERGED(1)),
    })
    await until(() => recordOf(h).awaitingManualLanding?.length === 1)
    await idle(h)
    protectedNow = false
    await nextScan(h, 2)
    await until(() => lastLanding(h)?.status === 'merged')
    expect(recordOf(h).awaitingManualLanding).toEqual([])
    expect((await command(['status'], h.home)).out).not.toContain('waiting for a manual landing')
  })

  it("ST-84/AC-2, ST-84/AC-3: the pilot's results are reported as it gave them, with its reasons, and a dispatched workflow that has not merged is not reported as a merge", async () => {
    const results = [
      { status: 'not-landable', reason: 'checks-pending', waiting: ['test'], triggers: 0, headSha: HEAD },
      { status: 'sweep-pending', triggers: 1, headSha: HEAD },
      { status: 'checks-failed', failing: ['lint'], triggers: 0, headSha: HEAD },
    ]
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A),
      listings: { [A]: [reviewed(A, 1), reviewed(A, 2), reviewed(A, 3)] }, land: async () => results.shift(),
    })
    await until(() => lastLanding(h)?.number === 3)
    expect(h.land).toHaveBeenCalledTimes(3)
    expect(lastLanding(h)).toMatchObject({ number: 3, status: 'checks-failed', reason: 'failing: lint', triggers: 0 })
    const text = (await command(['status'], h.home)).out
    expect(text).toContain(`Last landing: ${A} pull request #3, head ${HEAD}: checks-failed, at `)
    expect(text).toContain(': failing: lint.')
    expect(text).not.toContain('not confirmed')
  })

  it('ST-84/AC-3: the real pilot, given a pull request whose review status is not there yet, returns not-landable at once, having neither slept nor dispatched anything', async () => {
    const { landPullRequest: pilot, createLandContext } = await vi.importActual('./land.mjs')
    const requests = []
    const fetch = async (url, init) => {
      requests.push(`${init.method} ${url.replace('https://api.github.com/repos/', '')}`)
      const body = url.includes('/files?') ? [] : url.endsWith('/status') ? { statuses: [], total_count: 0 } : { head: { sha: HEAD }, state: 'open', draft: false, labels: [], mergeable_state: 'clean' }
      return { ok: true, status: 200, json: async () => body, text: async () => '' }
    }
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] },
      attemptOptions: {
        land: (args) => pilot({ ...args, latencyLog: path.join(base, 'latency.jsonl'), sleep: () => { throw new Error('the pilot slept') } }),
        createLand: (options) => createLandContext({ ...options, fetch, getToken: async () => 'token' }),
      },
    })
    await landed(h)
    expect(lastLanding(h)).toMatchObject({ number: 7, status: 'not-landable', reason: 'review-pending', triggers: 0 })
    expect(requests).toEqual([`GET ${A}/pulls/7`, `GET ${A}/pulls/7/files?per_page=100&page=1`, `GET ${A}/commits/${HEAD}/status`])
  })

  it('ST-84/AC-4: a candidate listed twice is attempted once, no scan starts a second attempt while one runs, and a later scan tries a head whose attempt did not merge again after fresh checks', async () => {
    const hold = gate()
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), landing: { intervalMinutes: 1 },
      listings: { [A]: [reviewed(A, 7), reviewed(A, 7)] },
      land: async () => { await hold.held; return { status: 'not-landable', reason: 'review-pending', triggers: 0 } },
    })
    await until(() => h.land.mock.calls.length === 1)
    h.clock.advance(10 * 60_000)
    await sleep(100)
    expect(h.land).toHaveBeenCalledTimes(1)
    expect(h.listCandidates).toHaveBeenCalledTimes(1)
    hold.release()
    await until(() => h.land.mock.calls.length === 2)
    await idle(h)
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    expect(h.readPull).toHaveBeenCalledTimes(2)
    expect(h.readSettings).toHaveBeenCalledTimes(4)
  })

  it('ST-84/AC-5: while an attempt runs status shows landing apart from review, and afterwards the last landing with its repository, number, head, time and reason', async () => {
    const hold = gate()
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] },
      land: async () => { await hold.held; return { status: 'sweep-pending', triggers: 1, headSha: HEAD } },
    })
    await until(() => recordOf(h)?.landingActive)
    const during = await command(['status'], h.home)
    expect(during.out).toContain(`Landing: ${A} pull request #7, head ${HEAD}.`)
    expect(during.out).not.toContain('Reviewing:')
    const json = JSON.parse((await command(['status', '--json'], h.home)).out)
    expect(json.landingActive).toEqual({ repo: A, number: 7, headSha: HEAD })
    expect(json.active ?? null).toBeNull()
    hold.release()
    await until(() => recordOf(h).landingActive === null && recordOf(h).lastLanding !== undefined)
    const after = JSON.parse((await command(['status', '--json'], h.home)).out)
    expect(after.lastLanding).toMatchObject({ repo: A, number: 7, headSha: HEAD, status: 'sweep-pending', triggers: 1 })
    expect(Number.isNaN(Date.parse(after.lastLanding.at))).toBe(false)
    const text = (await command(['status'], h.home)).out
    expect(text).toContain(`Last landing: ${A} pull request #7, head ${HEAD}: sweep-pending (the landing workflow was dispatched; a merge is not confirmed), at `)
    expect(text.split(/\r?\n/).filter((line) => line.startsWith('Landing: '))).toEqual([])
  })

  it('ST-84/AC-5: a merge the pilot saw is reported plainly', async () => {
    const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 2)] } })
    await landed(h)
    const text = (await command(['status'], h.home)).out
    expect(text).toContain(`Last landing: ${A} pull request #2, head ${HEAD}: merged, at `)
    expect(text).not.toContain('not confirmed')
  })

  it('ST-84/AC-7: an attempt that throws is reported without credentials and does not stop the next candidate', async () => {
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1), reviewed(A, 2)] },
      land: async ({ number }) => {
        if (number === 1) throw new Error('POST https://user:secret@api.github.com/x failed')
        throw new Error('GitHub said 502')
      },
    })
    await until(() => lastLanding(h)?.number === 2)
    expect(h.land).toHaveBeenCalledTimes(2)
    expect(lastLanding(h)).toMatchObject({ number: 2, status: 'threw', reason: 'GitHub said 502' })
    const first = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1)] },
      land: async () => { throw new Error('POST https://user:secret@api.github.com/x failed') },
    })
    await landed(first)
    expect(lastLanding(first)).toMatchObject({ status: 'threw', reason: 'POST https://api.github.com/x failed' })
    expect(JSON.stringify(recordOf(first))).not.toContain('secret')
  })

  it('ST-84/AC-6: a stop during an attempt lets it finish and starts no other; a new coordinator then tries the same head again', async () => {
    const hold = gate()
    const home = freshHome()
    const h = attempt({
      home, repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1), reviewed(A, 2)] },
      land: async ({ number }) => { await hold.held; return MERGED(number) },
    })
    await until(() => recordOf(h)?.landingActive)
    writeFileSync(stopRequestPath(home), 'stop\n')
    await until(() => recordOf(h)?.state === 'stopping')
    await sleep(50)
    expect(h.land).toHaveBeenCalledTimes(1)
    hold.release()
    await h.coordinator.done
    await h.scheduling
    expect(h.land).toHaveBeenCalledTimes(1)
    expect(h.readPull).toHaveBeenCalledTimes(1)
    expect(existsSync(coordinatorPath(home))).toBe(false)

    const again = attempt({ home, repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1)] } })
    await landed(again)
    expect(again.land.mock.calls[0][0]).toMatchObject({ number: 1, mode: 'unattended', once: true })
  })

  it('ST-84/AC-7: the one-review-at-a-time limit holds: no attempt starts while a review runs, and no review starts while an attempt runs', async () => {
    const reviewing = gate()
    const landing = gate()
    const h = attempt({
      repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 1), reviewed(A, 2)] },
      reply: () => reviewing.held.then(() => ({ status: 'recorded', sessions: 1 })),
      land: async ({ number }) => { await landing.held; return MERGED(number) },
    })
    await until(() => h.review.mock.calls.length === 1)
    await sleep(100)
    expect(h.land).not.toHaveBeenCalled()
    reviewing.release()
    await until(() => h.land.mock.calls.length === 1)
    expect(recordOf(h).active ?? null).toBeNull()
    expect(recordOf(h).landingActive).toMatchObject({ number: 1 })
    landing.release()
    await until(() => h.land.mock.calls.length === 2)
    await idle(h)
    expect(h.review).toHaveBeenCalledTimes(1)
  })

  it('ST-84/AC-7: records that cannot be read after the scan stop the attempts and are reported', async () => {
    const home = freshHome()
    const h = attempt({
      home, repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 1)] },
      landing: { onCandidates: () => { seed(projectsPath(home), '{ "projects": [') } },
    })
    await idle(h)
    expect(h.land).not.toHaveBeenCalled()
    expect(recordOf(h).recordsProblem).toBeTruthy()
  })

  it('ST-84: without landing attempts, candidates are discovered and nothing is requested', async () => {
    const h = schedule({
      repos: [A], listings: { [A]: [reviewed(A, 1)] }, readSettings: async () => fixtureSettings({ land: true }),
      landing: {},
    })
    await idle(h)
    expect(recordOf(h).landingCandidates).toHaveLength(1)
    expect(recordOf(h)).not.toHaveProperty('lastLanding')
    expect(recordOf(h)).not.toHaveProperty('landingActive')
  })

  describe('ST-95: a pass this coordinator just recorded gives the pilot passedAt, for that head alone', () => {
    const HEAD2 = 'b'.repeat(40)
    const passed = (verdict = 'pass') => (candidate) => ({ status: 'recorded', verdict, headSha: candidate.expectedHeadSha, commentId: 1, sessions: 1 })
    const passedAtOf = (h) => h.land.mock.calls.map(([args]) => args.passedAt)

    it.each(['pass', 'pass-with-observations'])('ST-95/AC-1: a "%s" recorded in this pass is followed by a landing attempt with passedAt set to that head, beside mode unattended and once', async (verdict) => {
      const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: passed(verdict) })
      await landed(h)
      expect(h.reviewed).toEqual([`${A}#7`])
      expect(h.land).toHaveBeenCalledTimes(1)
      const [args] = h.land.mock.calls[0]
      expect(args).toMatchObject({ number: 7, mode: 'unattended', once: true, passedAt: HEAD })
      expect(Object.keys(args).sort()).toEqual(['ctx', 'mode', 'number', 'once', 'passedAt'])
    })

    it('ST-95/AC-1: another pull request, or another head of the same one, does not inherit the pass', async () => {
      const h = attempt({
        repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7), reviewed(A, 8), reviewed(A, 7, HEAD2)] }, reply: passed(),
      })
      await until(() => lastLanding(h)?.number === 8)
      // Candidates run in number order: #7 at HEAD has the pass, #7 at HEAD2 is refused by the
      // recheck, as the pull request is at HEAD, and #8 has none.
      expect(h.land.mock.calls.map(([args]) => [args.number, args.passedAt])).toEqual([[7, HEAD], [8, undefined]])
      expect(lastLanding(h)).toMatchObject({ number: 8, headSha: HEAD, status: 'merged' })
    })

    it('ST-95/AC-1: a pass whose reported head is not the head the candidate was listed at is no pass', async () => {
      const h = attempt({
        repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] },
        reply: () => ({ status: 'recorded', verdict: 'pass', headSha: HEAD2, sessions: 1 }),
      })
      await landed(h)
      expect(passedAtOf(h)).toEqual([undefined])
    })

    const NOT_FRESH = {
      block: () => ({ status: 'recorded', verdict: 'block', headSha: HEAD, sessions: 1 }),
      'a result with no verdict': () => ({ status: 'no-verdict', sessions: 1 }),
      'a failed review': () => ({ status: 'review-failed', sessions: 1 }),
      'a review that threw': () => { throw new Error('the reviewer broke') },
      'a refusal': () => ({ status: 'over-usage', reason: 'over' }),
    }
    it.each(Object.keys(NOT_FRESH))('ST-95/AC-2: %s sets no passedAt', async (name) => {
      const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: NOT_FRESH[name] })
      await landed(h)
      expect(h.reviewed).toEqual([`${A}#7`])
      expect(Object.keys(h.land.mock.calls[0][0])).not.toContain('passedAt')
    })

    it('ST-95/AC-2: an already-reviewed candidate, found by a landing scan and not reviewed in this pass, sets no passedAt', async () => {
      const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] }, reply: passed() })
      await landed(h)
      expect(h.reviewed).toEqual([])
      expect(Object.keys(h.land.mock.calls[0][0])).not.toContain('passedAt')
    })

    it('ST-95/AC-2: a pass is kept for its own pass alone: the next pass lands the same head with no passedAt', async () => {
      const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: passed() })
      await until(() => h.land.mock.calls.length === 1)
      await idle(h)
      // The head now has its verdict on the record, so the next scan lists it as already reviewed.
      h.listings[A] = [reviewed(A, 7)]
      await nextScan(h, 2)
      await until(() => h.land.mock.calls.length === 2)
      expect(h.reviewed).toEqual([`${A}#7`])
      expect(passedAtOf(h)).toEqual([HEAD, undefined])
    })

    it('ST-95/AC-2: a landing scan on a cadence of its own, with no review in its pass, sets no passedAt', async () => {
      const h = attempt({ repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] }, landing: { intervalMinutes: 1 }, reply: passed() })
      await until(() => h.land.mock.calls.length === 1)
      await idle(h)
      h.clock.elapse()
      await until(() => h.land.mock.calls.length === 2)
      expect(h.reviewed).toEqual([])
      expect(passedAtOf(h)).toEqual([undefined, undefined])
    })

    // The real pilot, on a fake GitHub and a clock its injected sleep moves, so nothing waits.
    function pilotWorld({ review }) {
      const w = { t: 0, requests: [], slept: [], dispatches: [], calls: [] }
      const fetch = async (url, init) => {
        const request = { method: init.method, url: url.replace('https://api.github.com/repos/', ''), body: init.body === undefined ? undefined : JSON.parse(init.body) }
        w.requests.push(request)
        const ok = (json, status = 200) => ({ ok: true, status, json: async () => json, text: async () => '' })
        if (init.method === 'POST') {
          w.dispatches.push(request)
          w.dispatchedAt = w.t
          return ok(null, 204)
        }
        if (url.includes('/files?')) return ok([])
        if (url.includes('/check-runs')) return ok({ total_count: 0, check_runs: [] })
        if (url.endsWith('/status')) {
          const state = review(w.t)
          return ok({ statuses: state === 'absent' ? [] : [{ id: 1, context: 'review/agent', state }] })
        }
        return ok({ head: { sha: HEAD }, state: 'open', merged: w.dispatchedAt !== undefined, draft: false, labels: [], mergeable_state: 'clean' })
      }
      w.options = {
        land: async (args) => {
          w.calls.push(args)
          const { landPullRequest: pilot } = await vi.importActual('./land.mjs')
          return pilot({ ...args, now: () => w.t, sleep: async (ms) => { w.slept.push(ms); w.t += ms }, latencyLog: path.join(base, 'latency.jsonl') })
        },
        createLand: (options) => createLandContext({ ...options, fetch, getToken: async () => 'token' }),
      }
      return w
    }
    const statusReads = (w) => w.requests.filter((r) => r.url.endsWith('/status')).length

    it.each(['pending', 'absent', 'failure', 'error'])('ST-95/AC-3, ST-95/AC-4: with the status "%s" for a short gate lag after the pass, the real pilot waits, then requests the runway with a dispatch that carries no head', async (state) => {
      const w = pilotWorld({ review: (t) => (t < 2 * POLL_INTERVAL_MS ? state : 'success') })
      const h = attempt({
        repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: passed(), attemptOptions: w.options,
      })
      await landed(h)
      expect(lastLanding(h)).toMatchObject({ number: 7, headSha: HEAD, status: 'merged', triggers: 1 })
      expect(w.slept.slice(0, 2)).toEqual([POLL_INTERVAL_MS, POLL_INTERVAL_MS])
      expect(w.dispatches).toEqual([{ method: 'POST', url: `${A}/actions/workflows/land-approved.yml/dispatches`, body: { ref: 'main', inputs: { pr: '7' } } }])
    })

    it('ST-95/AC-3: a status that does not become success within GATE_LAG_BOUND_MS ends not-landable with gate-lag, and nothing is dispatched or retried', async () => {
      const w = pilotWorld({ review: () => 'pending' })
      const h = attempt({
        repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: passed(), attemptOptions: w.options,
      })
      await landed(h)
      await idle(h)
      expect(lastLanding(h)).toMatchObject({ number: 7, headSha: HEAD, status: 'not-landable', reason: 'gate-lag', triggers: 0 })
      expect(w.t).toBe(GATE_LAG_BOUND_MS)
      expect(new Set(w.slept)).toEqual(new Set([POLL_INTERVAL_MS]))
      expect(w.dispatches).toEqual([])
      expect(w.calls).toHaveLength(1)
      expect(h.reviewed).toEqual([`${A}#7`])
    })

    it('ST-95/AC-3: other pending checks gain no wait: a check still missing once the status is success ends not-landable at once', async () => {
      const w = pilotWorld({ review: (t) => (t < POLL_INTERVAL_MS ? 'pending' : 'success') })
      const h = attempt({
        repos: [A], settings: landOn(['test'], A), listings: { [A]: [eligible(A, 7)] }, reply: passed(), attemptOptions: w.options,
      })
      await landed(h)
      expect(lastLanding(h)).toMatchObject({ number: 7, status: 'not-landable', triggers: 0 })
      expect(lastLanding(h).reason).toMatch(/^checks-pending/)
      expect(w.slept).toEqual([POLL_INTERVAL_MS])
      expect(w.dispatches).toEqual([])
    })

    it('ST-95/AC-2, ST-95/AC-5: with no fresh pass the real pilot keeps its one look: a status not yet success ends at once, having slept and dispatched nothing', async () => {
      for (const [state, status] of [['pending', 'not-landable'], ['failure', 'review-failed']]) {
        const w = pilotWorld({ review: () => state })
        const h = attempt({
          repos: [A], settings: landOn('all-checks', A), listings: { [A]: [reviewed(A, 7)] }, attemptOptions: w.options,
        })
        await landed(h)
        expect(lastLanding(h), state).toMatchObject({ number: 7, status, triggers: 0 })
        expect(w.slept, state).toEqual([])
        expect(w.dispatches, state).toEqual([])
        expect(statusReads(w), state).toBe(1)
      }
    })

    it('ST-95/AC-4: a head that moves after the pass is refused by the recheck, and one that moves inside the pilot gets no wait for the old head', async () => {
      const moved = attempt({
        repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: passed(),
        pulls: { [`${A}#7`]: { state: 'open', headSha: HEAD2 } },
      })
      await landed(moved)
      expect(moved.land).not.toHaveBeenCalled()
      expect(lastLanding(moved)).toMatchObject({ status: 'not-attempted', reason: `the head is now ${HEAD2}` })

      // The pilot reads HEAD2 where the pass was for HEAD: its `passedAt` is then not the head it
      // reads, so a status of failure is final at once and nothing waits.
      const w = pilotWorld({ review: () => 'failure' })
      const read = w.options.createLand
      w.options.createLand = (options) => {
        const ctx = read(options)
        return { ...ctx, send: async (request) => { const json = await ctx.send(request); return json?.head ? { ...json, head: { sha: HEAD2 } } : json } }
      }
      const inside = attempt({
        repos: [A], settings: landOn('all-checks', A), listings: { [A]: [eligible(A, 7)] }, reply: passed(), attemptOptions: w.options,
      })
      await landed(inside)
      expect(w.calls.map((args) => args.passedAt)).toEqual([HEAD])
      expect(lastLanding(inside)).toMatchObject({ status: 'review-failed', triggers: 0 })
      expect(w.slept).toEqual([])
      expect(w.dispatches).toEqual([])
    })
  })
})

describe('ST-93: the coordinator codes one approved handoff at a time, after what is due', () => {
  const MERGED = (number) => ({ status: 'merged', pr: number, headSha: HEAD, mode: 'unattended', triggers: 1 })
  const turnsOf = (h) => h.turn.mock.calls.length
  const done = { status: 'completed', handoffId: 'H-1', repo: A, branch: 'handoff/H-1-x', pr: { number: 3, url: 'https://github.com/crew/alpha/pull/3' } }

  /** A scheduler whose coding turns are `turn`, a stand-in; `over` is as for `schedule`. */
  function coded(turn, over = {}) {
    const fn = vi.fn(turn)
    const h = schedule({ ...over, coding: { turn: fn } })
    return Object.assign(h, { turn: fn })
  }
  const gate = () => {
    let release
    const held = new Promise((resolve) => { release = resolve })
    return { held, release }
  }

  it('ST-93/AC-1: in a pass, the due review and the landing attempt run first, then one coding turn', async () => {
    const order = []
    const home = freshHome()
    const h = coded(async () => { order.push('turn'); return { status: 'none' } }, {
      home, repos: [A], listings: { [A]: [eligible(A, 1)] }, reply: () => { order.push('review'); return { status: 'recorded', sessions: 1 } },
      readSettings: async () => fixtureSettings({ repo: A, land: true }),
      landing: { attempt: { land: async ({ number }) => { order.push('land'); return MERGED(number) }, readPull: async () => ({ state: 'open', headSha: HEAD }) } },
    })
    await idle(h)
    expect(order).toEqual(['review', 'land', 'turn'])
  })

  it('ST-93/AC-1: a landing scan that comes due during a review turn is run before coding is admitted', async () => {
    const order = []
    let h
    h = coded(async () => { order.push('turn'); return { status: 'none' } }, {
      repos: [A], listings: { [A]: [eligible(A, 1)] },
      // The review takes longer than the landing interval of 5 minutes.
      reply: () => { order.push('review'); h.clock.advance(6 * 60_000); return { status: 'recorded', sessions: 1 } },
      landing: { intervalMinutes: 5, onCandidates: () => { order.push('landing-scan') } },
    })
    await idle(h)
    expect(order).toEqual(['landing-scan', 'review', 'landing-scan', 'turn'])
  })

  it('ST-93/AC-1: a pass has one coding turn, and the next waits for the next scan', async () => {
    const h = coded(async () => ({ status: 'none' }), { repos: [A] })
    await idle(h)
    expect(turnsOf(h)).toBe(1)
    await sleep(50)
    expect(turnsOf(h)).toBe(1)
    await nextScan(h, 2)
    expect(turnsOf(h)).toBe(2)
  })

  it('ST-85/AC-2: a coding turn runs at most once per pass; an ending that could start another waits for the next scan', async () => {
    const answers = [done, { ...done, status: 'stopped' }, { ...done, status: 'held' }, { status: 'none' }]
    const h = coded(async () => answers.shift(), { repos: [A] })
    await idle(h)
    expect(turnsOf(h)).toBe(1)
    expect(recordOf(h).lastCoding).toMatchObject({ repo: A, handoffId: 'H-1', status: 'completed' })
    await nextScan(h, 2)
    expect(turnsOf(h)).toBe(2)
    expect(recordOf(h).lastCoding).toMatchObject({ status: 'stopped' })
    await nextScan(h, 3)
    expect(turnsOf(h)).toBe(3)
    expect(recordOf(h).lastCoding).toMatchObject({ status: 'held' })
    await nextScan(h, 4)
    expect(turnsOf(h)).toBe(4)
  })

  it('ST-85/AC-1: a long coding session does not delay a scan that comes due while it runs, and admits no second turn until it ends', async () => {
    const long = gate()
    let ended = 0
    const h = coded(async () => {
      await long.held
      ended += 1
      return done
    }, { repos: [A] })
    await idle(h)
    expect(turnsOf(h)).toBe(1)
    expect(h.listCandidates).toHaveBeenCalledTimes(1)
    await nextScan(h, 2)
    expect(h.listCandidates).toHaveBeenCalledTimes(2)
    expect(turnsOf(h)).toBe(1)
    long.release()
    await until(() => ended === 1)
    await nextScan(h, 3)
    expect(turnsOf(h)).toBe(2)
  })

  it('ST-85/AC-1, AC-7: a landing attempt runs while a coding turn is held', async () => {
    const long = gate()
    const landed = []
    const home = freshHome()
    const listings = {}
    const h = coded(async () => { await long.held; return done }, {
      home, repos: [A], listings,
      readSettings: async () => fixtureSettings({ repo: A, land: true }),
      landing: { attempt: { land: async ({ number }) => { landed.push(number); return MERGED(number) }, readPull: async () => ({ state: 'open', headSha: HEAD }) } },
    })
    await idle(h)
    expect(turnsOf(h)).toBe(1)
    expect(landed).toEqual([])
    listings[A] = [{ ...eligible(A, 7), status: 'already-reviewed' }]
    await nextScan(h, 2)
    expect(landed).toEqual([7])
    expect(recordOf(h).lastLanding).toMatchObject({ repo: A, number: 7, status: 'merged' })
    // The turn is still the first one, and has not ended.
    expect(turnsOf(h)).toBe(1)
    expect(recordOf(h).lastCoding).toBeUndefined()
    long.release()
    await until(() => recordOf(h).lastCoding?.status === 'completed')
  })

  it('ST-85/AC-2: however many passes find it eligible, only one coding turn runs at a time', async () => {
    let open = 0
    let most = 0
    let ended = 0
    const gates = [gate(), gate(), gate()]
    let call = 0
    const h = coded(async () => {
      const g = gates[call]
      call += 1
      open += 1
      most = Math.max(most, open)
      await g.held
      open -= 1
      ended += 1
      return { status: 'none' }
    }, { repos: [A] })
    await idle(h)
    expect(turnsOf(h)).toBe(1)
    await nextScan(h, 2)
    await nextScan(h, 3)
    // The first turn has not ended, so later passes admitted no other.
    expect(turnsOf(h)).toBe(1)
    expect(most).toBe(1)
    gates[0].release()
    await until(() => ended === 1)
    await nextScan(h, 4)
    expect(turnsOf(h)).toBe(2)
    expect(most).toBe(1)
  })

  it('ST-93/AC-5: a handoff returned to pending is reconsidered at a later scan, never in a busy loop', async () => {
    const h = coded(async () => ({ status: 'retry-later', handoffId: 'H-1', repo: A, reason: 'over-usage: the weekly window is at 99%' }), { repos: [A] })
    await idle(h)
    await sleep(100)
    expect(turnsOf(h)).toBe(1)
    expect(recordOf(h).lastCoding).toMatchObject({ handoffId: 'H-1', status: 'retry-later', reason: 'over-usage: the weekly window is at 99%' })
    expect(recordOf(h).nextScanAt).toBe(new Date(h.clock.now().getTime() + INTERVAL_MS).toISOString())
    await nextScan(h, 2)
    expect(turnsOf(h)).toBe(2)
  })

  it('ST-93/AC-2, ST-93/AC-5: a blocked turn ends all coding until a restart, reports why, and leaves reviews and landing running', async () => {
    const h = coded(async () => ({ status: 'blocked', handoffId: 'H-1', repo: A, reason: 'the admission of H-1 could not be written to handoffs.json' }), {
      repos: [A], listings: { [A]: [eligible(A, 1)] },
    })
    await idle(h)
    expect(recordOf(h).codingProblem).toBe('no handoff is coded until the coordinator is restarted: the admission of H-1 could not be written to handoffs.json')
    expect(recordOf(h).lastCoding).toMatchObject({ handoffId: 'H-1', status: 'blocked' })
    h.listings[A] = [eligible(A, 2)]
    const before = h.reviewed.length
    await nextScan(h, 2)
    await nextScan(h, 3)
    expect(turnsOf(h)).toBe(1)
    expect(h.reviewed.length).toBe(before + 2)
    expect(h.reviewed.slice(before)).toEqual([`${A}#2`, `${A}#2`])
  })

  it('ST-93/AC-3, ST-93/AC-6: the evidence of a run whose ending could not be written is in the record and in status, in words and as JSON, while the coordinator runs', async () => {
    const evidence = {
      outcome: 'session-failed', branch: 'handoff/H-1-x', headSha: null, pr: null,
      retained: { repoDir: '/owned/crew/alpha', worktree: '/tmp/steward-handoff-x/tree', branch: 'handoff/H-1-x' },
    }
    const h = coded(async () => ({ status: 'blocked', handoffId: 'H-1', repo: A, reason: 'H-1 ended as stopped, but the record of it could not be written', evidence }), { repos: [A] })
    await idle(h)
    expect(recordOf(h).lastCoding).toMatchObject({ handoffId: 'H-1', status: 'blocked', evidence })
    const text = (await command(['status'], h.home)).out
    expect(text).toContain('Known of it: outcome session-failed, branch handoff/H-1-x, work kept at worktree /tmp/steward-handoff-x/tree (branch handoff/H-1-x) in /owned/crew/alpha.')
    const json = JSON.parse((await command(['status', '--json'], h.home)).out)
    expect(json.lastCoding.evidence).toEqual(evidence)
  })

  it('ST-93/AC-1: a turn that throws blocks coding and does not end the coordinator', async () => {
    const h = coded(async () => { throw new Error('boom') }, { repos: [A], listings: { [A]: [eligible(A, 1)] } })
    await idle(h)
    expect(recordOf(h).codingProblem).toContain('the coding turn failed: boom')
    expect(recordOf(h).state).toBe('running')
    const before = h.reviewed.length
    await nextScan(h, 2)
    expect(turnsOf(h)).toBe(1)
    expect(h.reviewed.length).toBe(before + 1)
  })

  it('ST-93/AC-1: a selection that failed is reported, looked at again at the next scan, and cleared once one succeeds', async () => {
    const answers = [{ status: 'select-failed', reason: 'handoffs.json is malformed' }, { status: 'none' }]
    const h = coded(async () => answers.shift(), { repos: [A] })
    await idle(h)
    expect(recordOf(h).codingProblem).toBe('no handoff is coded until a later scan: handoffs.json is malformed')
    await nextScan(h, 2)
    expect(recordOf(h).codingProblem).toBe(null)
    expect(turnsOf(h)).toBe(2)
  })

  describe('with the real turn', () => {
    const firstPending = (home) => async () => {
      const found = readRaw(home).find((x) => x.status === 'pending')
      if (found === undefined) return { result: 'no-eligible-handoffs', skipped: [] }
      const { version, approvedAt, text, provenance } = found
      return { result: 'selected', handoff: found, version: { version, approvedAt, text, provenance }, skipped: [] }
    }
    const pushed = (home, args) => {
      const record = readRaw(home).find((x) => x.id === args.handoffId)
      return {
        status: 'pushed', repo: record.repo, handoffId: record.id, version: record.version, branch: handoffBranch(record), headSha: 'd'.repeat(40),
        proposedPr: { title: 't', body: 'b', draft: false }, choice: { tool: 'claude', name: 'opus', model: 'claude-opus-4' },
      }
    }
    const pr = { status: 'published', pr: { number: 5, url: 'https://github.com/crew/alpha/pull/5' }, draft: false }

    /** A scheduler whose coding turn is `codeNextHandoff` with stand-ins, over `handoffs` in a new home. */
    function real({ execute, publish = async () => pr, handoffs, ...over }) {
      const home = freshHome()
      writeProjects(home, [A, B])
      writeHandoffs(home, handoffs)
      const exec = vi.fn((args) => execute(args, home))
      let h
      const turn = (args) => codeNextHandoff({ homedir: home, select: firstPending(home), execute: exec, publish, now: h.clock.now, ...args })
      h = schedule({ ...over, home, repos: [A, B], coding: { turn } })
      return Object.assign(h, { exec })
    }

    it('ST-85/AC-2, ST-93/AC-8: handoffs of different repositories are coded oldest first, one per pass', async () => {
      let open = 0
      let most = 0
      const h = real({
        handoffs: [handoffRecord({ order: 1, repo: B }), handoffRecord({ order: 2, repo: A }), handoffRecord({ order: 3, repo: B })],
        execute: async (args, home) => {
          open += 1
          most = Math.max(most, open)
          await sleep(5)
          open -= 1
          return pushed(home, args)
        },
      })
      await idle(h)
      await until(() => h.exec.mock.calls.length === 1 && readRaw(h.home).find((x) => x.id === 'H-1').status === 'completed')
      await nextScan(h, 2)
      await until(() => h.exec.mock.calls.length === 2 && readRaw(h.home).find((x) => x.id === 'H-2').status === 'completed')
      await nextScan(h, 3)
      await until(() => h.exec.mock.calls.length === 3 && readRaw(h.home).find((x) => x.id === 'H-3').status === 'completed')
      expect(h.exec.mock.calls.map(([args]) => args.handoffId)).toEqual(['H-1', 'H-2', 'H-3'])
      expect(most).toBe(1)
      expect(readRaw(h.home).map((x) => x.status)).toEqual(['completed', 'completed', 'completed'])
      expect(recordOf(h).lastCoding).toMatchObject({ handoffId: 'H-3', status: 'completed', pr: { number: 5 } })
      expect(recordOf(h).codingActive).toBe(null)
    })

    it('ST-85/AC-1, ST-85/AC-5, ST-93/AC-6: while a handoff is coded the coordinator reports it beside a next scan that still runs on time', async () => {
      const long = gate()
      const h = real({ handoffs: [handoffRecord({ order: 1, repo: A })], execute: async (args, home) => { await long.held; return pushed(home, args) } })
      await until(() => recordOf(h)?.codingActive)
      expect(recordOf(h).codingActive).toMatchObject({ repo: A, handoffId: 'H-1', branch: 'handoff/H-1-docs-unit-1-md', admissionId: expect.any(String), admittedAt: expect.any(String) })
      expect(recordOf(h).nextScanAt).toBe(new Date(h.clock.now().getTime() + INTERVAL_MS).toISOString())
      const lines = (await command(['status'], h.home)).out
      expect(lines).toContain('Coding: H-1 of crew/alpha, on branch handoff/H-1-docs-unit-1-md')
      expect(lines).toContain('Coding running: H-1, file docs/unit-1.md of crew/alpha, version 1.')
      // A scan due while the coding turn is held still runs, beside it (ST-85/AC-1).
      await nextScan(h, 2)
      expect(recordOf(h).codingActive).toMatchObject({ repo: A, handoffId: 'H-1' })
      long.release()
      await until(() => recordOf(h).codingActive === null)
    })

    it('ST-85/AC-5: status shows a held review and a held coding session at the same time', async () => {
      const heldCoding = gate()
      const heldReview = gate()
      let currentReply = () => ({ status: 'recorded', sessions: 1 })
      const h = real({
        handoffs: [handoffRecord({ order: 1, repo: A })],
        execute: async (args, home) => { await heldCoding.held; return pushed(home, args) },
        listings: { [B]: [eligible(B, 1)] },
        reply: (...args) => currentReply(...args),
      })
      // Pass 1: B#1 is reviewed at once, and H-1's coding turn is admitted and held.
      await until(() => recordOf(h)?.codingActive)
      // Pass 2: a new head is eligible, and its review is held while the coding turn still runs.
      h.listings[B] = [eligible(B, 2)]
      currentReply = async () => { await heldReview.held; return { status: 'recorded', sessions: 1 } }
      // Pass 2's review holds, so it never reaches its own `wait`; polling for both fields running
      // at once, rather than `nextScan`, is how the test sees them together.
      h.clock.elapse()
      await until(() => recordOf(h)?.active && recordOf(h)?.codingActive)
      const lines = (await command(['status'], h.home)).out
      expect(lines).toContain(`Reviewing: ${B} pull request #2, head ${HEAD}.`)
      expect(lines).toContain('Coding: H-1 of crew/alpha, on branch handoff/H-1-docs-unit-1-md')
      heldReview.release()
      heldCoding.release()
      await until(() => recordOf(h)?.active === null && recordOf(h)?.codingActive === null)
    })

    it('ST-85/AC-4, AC-7: a graceful stop exits only once both a held review and a held coding turn have ended', async () => {
      const heldCoding = gate()
      const heldReview = gate()
      let currentReply = () => ({ status: 'recorded', sessions: 1 })
      const h = real({
        handoffs: [handoffRecord({ order: 1, repo: A })],
        execute: async (args, home) => { await heldCoding.held; return pushed(home, args) },
        listings: { [B]: [eligible(B, 1)] },
        reply: (...args) => currentReply(...args),
      })
      await until(() => recordOf(h)?.codingActive)
      h.listings[B] = [eligible(B, 2)]
      currentReply = async () => { await heldReview.held; return { status: 'recorded', sessions: 1 } }
      h.clock.elapse()
      await until(() => recordOf(h)?.active && recordOf(h)?.codingActive)
      writeFileSync(stopRequestPath(h.home), 'stop\n')
      await until(() => recordOf(h)?.state === 'stopping')
      heldReview.release()
      await sleep(50)
      expect(existsSync(coordinatorPath(h.home))).toBe(true)
      heldCoding.release()
      expect(await h.coordinator.done).toBe(null)
      await h.scheduling
      expect(existsSync(coordinatorPath(h.home))).toBe(false)
      expect(readRaw(h.home)[0].status).toBe('completed')
    })

    it('ST-93/AC-7: after a stop is acknowledged, the coding in progress is finished and recorded, and no other handoff is admitted', async () => {
      const long = gate()
      const h = real({
        handoffs: [handoffRecord({ order: 1, repo: A }), handoffRecord({ order: 2, repo: B })],
        execute: async (args, home) => { await long.held; return pushed(home, args) },
      })
      await until(() => recordOf(h)?.codingActive)
      writeFileSync(stopRequestPath(h.home), 'stop\n')
      await until(() => recordOf(h)?.state === 'stopping')
      expect(readRaw(h.home)[0].status).toBe('admitted')
      long.release()
      expect(await h.coordinator.done).toBe(null)
      await h.scheduling
      expect(readRaw(h.home).map((x) => x.status)).toEqual(['completed', 'pending'])
      expect(h.exec).toHaveBeenCalledTimes(1)
      expect(existsSync(coordinatorPath(h.home))).toBe(false)
    })

    it('ST-93/AC-7: once admission is closed, a turn admits nothing and leaves every handoff pending', async () => {
      const home = freshHome()
      writeProjects(home, [A])
      writeHandoffs(home, [handoffRecord({ order: 1, repo: A })])
      const exec = vi.fn()
      const coordinator = runCoordinator({ homedir: home, pollMs: 10, now: controllableClock().now })
      coordinator.fail(new Error('stopped'))
      const outcome = await codeNextHandoff({ homedir: home, admit: coordinator.admit, select: firstPending(home), execute: exec })
      expect(outcome).toEqual({ status: 'admission-closed' })
      expect(exec).not.toHaveBeenCalled()
      expect(readRaw(home)[0].status).toBe('pending')
      await coordinator.done
    })
  })
})
