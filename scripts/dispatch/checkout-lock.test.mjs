import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { lockKey, withCheckoutLock } from './checkout-lock.mjs'
import { git as coderGit, pushBranch } from './coder.mjs'
import { assess } from './handoff.mjs'
import { git as syncGit } from './init.mjs'
import { ownedCheckoutPath, projectsPath, updateOwnedCheckout } from './project.mjs'
import { assertReviewableCheckout } from './review.mjs'
import { readRules } from './rules.mjs'
import { fixtureSettings } from './settings-fixture.mjs'
import { readUnit } from './unit.mjs'

// Its synchronous `git` stays real; the mock lets a test see when it is called.
vi.mock('./init.mjs', async (original) => {
  const real = await original()
  return { ...real, git: vi.fn(real.git) }
})

describe('ST-85/AC-3: the owned checkout is shared one step at a time', () => {
  it('two calls keyed by the same directory, started together, run one after the other', async () => {
    const order = []
    let open = 0
    let most = 0
    const step = (name, ms) => withCheckoutLock('/owned/crew/alpha', async () => {
      open += 1
      most = Math.max(most, open)
      order.push(`${name}-start`)
      await new Promise((resolve) => { setTimeout(resolve, ms) })
      order.push(`${name}-end`)
      open -= 1
    })
    await Promise.all([step('fetch', 20), step('push', 5)])
    expect(order).toEqual(['fetch-start', 'fetch-end', 'push-start', 'push-end'])
    expect(most).toBe(1)
  })

  it('calls keyed by different directories, such as a coder or reviewer session\'s own worktree, run at once', async () => {
    const order = []
    const step = (dir, name, ms) => withCheckoutLock(dir, async () => {
      order.push(`${name}-start`)
      await new Promise((resolve) => { setTimeout(resolve, ms) })
      order.push(`${name}-end`)
    })
    await Promise.all([step('/owned/crew/alpha', 'slow', 20), step('/tmp/worktree-1', 'fast', 5)])
    expect(order).toEqual(['slow-start', 'fast-start', 'fast-end', 'slow-end'])
  })

  it('a call that throws does not block the next call keyed by the same directory', async () => {
    const order = []
    await expect(withCheckoutLock('/owned/crew/alpha', async () => {
      order.push('first')
      throw new Error('boom')
    })).rejects.toThrow('boom')
    await withCheckoutLock('/owned/crew/alpha', async () => { order.push('second') })
    expect(order).toEqual(['first', 'second'])
  })

  describe('over a real checkout and a worktree of it', () => {
    let root, owned, tree, baseSha
    const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=crew', '-c', 'user.email=crew@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    beforeAll(() => {
      root = realpathSync(mkdtempSync(path.join(tmpdir(), 'steward-lock-')))
      const bare = path.join(root, 'origin.git')
      owned = ownedCheckoutPath(root, 'crew/alpha')
      mkdirSync(path.dirname(owned), { recursive: true })
      tree = path.join(root, 'tree')
      run(root, 'init', '-q', '--bare', '-b', 'main', bare)
      run(root, 'clone', '-q', bare, owned)
      run(owned, 'checkout', '-q', '-B', 'main')
      writeFileSync(path.join(owned, 'REVIEW.md'), '# Checklist\n\n## Policy\n\n1. Respect it.\n')
      writeFileSync(path.join(owned, 'steward.config.json'), JSON.stringify(fixtureSettings({ repo: 'crew/alpha', unitLinks: ['file'] })))
      run(owned, 'add', '.')
      run(owned, 'commit', '-qm', 'base')
      run(owned, 'push', '-q', 'origin', 'main')
      baseSha = run(owned, 'rev-parse', 'HEAD')
      run(owned, 'worktree', 'add', '-q', '-b', 'coded', tree)
      run(tree, 'commit', '-q', '--allow-empty', '-m', 'coded')
      run(owned, 'worktree', 'add', '-q', '--detach', path.join(root, 'review'), baseSha)
    })
    afterAll(() => { rmSync(root, { recursive: true, force: true }) })

    it('a checkout and its worktrees have one lock, and another checkout or a plain folder has its own', () => {
      const other = path.join(root, 'other')
      run(root, 'init', '-q', other)
      const plain = path.join(root, 'plain')
      mkdirSync(plain)
      expect(lockKey(tree)).toBe(lockKey(owned))
      expect(new Set([owned, other, plain].map(lockKey)).size).toBe(3)
      expect(lockKey(plain)).toBe(plain)
    })

    it.each([
      ['a fetch of a coding turn', () => coderGit(owned, ['fetch', 'origin', 'main'])],
      ['a push from a worktree', () => pushBranch({ cwd: tree, branch: 'coded', baseSha })],
      ['the update to main', () => updateOwnedCheckout(owned)],
      ["a review's Git command", () => assertReviewableCheckout(path.join(root, 'review'), baseSha, owned)],
      ['the read of the checklist', () => readRules({ repoDir: owned, base: 'main', rulesFile: 'REVIEW.md' })],
      ['the read of a unit', () => readUnit({ type: 'file', target: 'REVIEW.md' }, { repoDir: owned, base: 'main', ctx: null })],
    ])('%s waits for a command already running in the owned checkout', async (_what, command) => {
      let release
      const held = withCheckoutLock(owned, () => new Promise((resolve) => { release = resolve }))
      let ended = false
      const waiting = command().then((value) => { ended = true; return value })
      // Far longer than the command takes when nothing holds it back.
      await new Promise((resolve) => { setTimeout(resolve, 1000) })
      expect(ended).toBe(false)
      release()
      await held
      await waiting
      expect(ended).toBe(true)
    })

    it("the read of a handoff's source runs none of its Git commands while another runs in the owned checkout", async () => {
      writeFileSync(projectsPath(root), JSON.stringify({ projects: [{ repo: 'crew/alpha', checkout: path.join(root, 'work'), ownedCheckout: owned }] }))
      const text = '# Checklist\n\n## Policy\n\n1. Respect it.\n'
      const handoff = { id: 'H-1', repo: 'crew/alpha', source: { kind: 'file', path: 'REVIEW.md' }, version: 1, text }
      // Other commands hold the checkout one after another for as long as the source is being read.
      let holding = false, reading = true
      const others = Array.from({ length: 2 }, async () => {
        while (reading) {
          await withCheckoutLock(owned, async () => {
            holding = true
            await new Promise((resolve) => { setTimeout(resolve, 20) })
            holding = false
          })
        }
      })
      const real = syncGit.getMockImplementation()
      const heldAtCall = []
      syncGit.mockImplementation((...args) => { heldAtCall.push(holding); return real(...args) })
      try {
        expect(await assess(handoff, { homedir: root, createContext: () => null })).toEqual({ eligible: true })
      } finally {
        reading = false
        syncGit.mockImplementation(real)
        await Promise.all(others)
      }
      expect(heldAtCall).toEqual([false])
    })
  })
})
