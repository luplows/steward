import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Every test here is a Node script test. Seven test files have no
    // `@vitest-environment node` pragma; tower-workshop-paths ran them under
    // its jsdom default and setup file, neither of which moved.
    environment: 'node',
    // Above `UNTIL_TIMEOUT_MS` (`scripts/dispatch/test-support.mjs`), so a slow wait fails with
    // that module's own message rather than Vitest's, even on a loaded machine.
    testTimeout: 90_000,
    hookTimeout: 90_000,
  },
})
