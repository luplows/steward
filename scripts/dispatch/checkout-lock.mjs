/**
 * Runs the coordinator's own Git commands on one repository one at a time (ST-85/AC-3), as a coding
 * turn runs beside reviews and landing attempts and they share a project's owned checkout.
 *
 * What takes the lock is each function through which the coordinator starts Git there: `git` in
 * `coder.mjs` (handoffs and fixes: fetches, worktrees, pushes), `git` in `review.mjs`, `readRules`
 * (`rules.mjs`), `readUnit` (`unit.mjs`), `readSource` (`handoff.mjs`) and `updateOwnedCheckout`
 * (`project.mjs`). New code that starts Git in an owned
 * checkout, or in a worktree of one, takes it too.
 *
 * The lock is the repository's, not the directory's: a worktree shares its checkout's refs and
 * objects, so a push from a worktree waits for a fetch in the owned checkout. A command that a coder
 * or reviewer session runs itself is started by that session, not here, and takes no lock. The lock
 * is in this process's memory, for one coordinator on one machine.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

const queues = new Map()

/**
 * The Git directory that `dir`, the top of a checkout or of a linked worktree, shares with every
 * other worktree of its repository; `dir` itself when it is neither. Read from the files Git keeps
 * (gitrepository-layout: a worktree's `.git` file names its own directory, whose `commondir` names
 * the shared one), so that finding the lock starts no Git command.
 */
export function lockKey(dir) {
  try {
    const dotGit = path.join(dir, '.git')
    if (statSync(dotGit).isDirectory()) return realpathSync.native(dotGit)
    const own = path.resolve(dir, readFileSync(dotGit, 'utf8').replace(/^gitdir:/, '').trim())
    return realpathSync.native(path.resolve(own, readFileSync(path.join(own, 'commondir'), 'utf8').trim()))
  } catch {
    return path.resolve(dir)
  }
}

/**
 * Runs `fn` once every earlier call for the repository of `dir` has settled, whatever it resolved or
 * threw, and settles as `fn` does. `fn` must not call this for the same repository, as it would wait
 * for itself. A repository's queue is removed once it is empty.
 */
export function withCheckoutLock(dir, fn) {
  const key = lockKey(dir)
  const previous = queues.get(key) ?? Promise.resolve()
  const turn = previous.then(fn, fn)
  const settled = turn.then(() => {}, () => {})
  queues.set(key, settled)
  settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return turn
}
