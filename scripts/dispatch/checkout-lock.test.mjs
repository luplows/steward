import { describe, expect, it } from 'vitest'
import { withCheckoutLock } from './checkout-lock.mjs'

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
})
