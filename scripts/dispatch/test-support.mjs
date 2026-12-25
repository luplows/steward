// Shared across the test files that poll for an asynchronous condition. A single generous bound
// means a loaded machine makes a slow test fail with this module's own message, naming what it
// waited for, rather than with Vitest's own timeout.
export const UNTIL_TIMEOUT_MS = 60_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Waits for `check()` to become truthy, polling every 25 ms. Fails after `ms`, naming `label` when given. */
export async function until(check, ms = UNTIL_TIMEOUT_MS, label) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(label ? `timed out after ${ms} ms waiting for ${label}` : `timed out after ${ms} ms`)
    await sleep(25)
  }
}
