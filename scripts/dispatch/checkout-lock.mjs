/**
 * Serializes the coordinator's own Git commands against a project's owned checkout (ST-85/AC-3):
 * the update to `main`, a worktree's creation or removal, a fetch and a push all run through `git`
 * or `gitOrNull` (`coder.mjs`) or `updateOwnedCheckout` (`project.mjs`), each of which takes this
 * lock, keyed by the directory the command runs in, before running. Two calls keyed by the same
 * directory never run at once; calls keyed by different directories, such as a coder or reviewer
 * session's own worktree, never wait on each other. The lock lives only in this process's memory,
 * matching the threat model of one coordinator on one machine.
 */
const queues = new Map()

/**
 * Runs `fn` once every earlier call keyed by `dir` has settled, whatever it resolved or threw.
 * Removes `dir` from the map once its queue is empty again, so a directory used once, such as a
 * worktree, is not kept forever.
 */
export function withCheckoutLock(dir, fn) {
  const previous = queues.get(dir) ?? Promise.resolve()
  const turn = previous.then(fn, fn)
  const settled = turn.then(() => {}, () => {})
  queues.set(dir, settled)
  settled.then(() => {
    if (queues.get(dir) === settled) queues.delete(dir)
  })
  return turn
}
