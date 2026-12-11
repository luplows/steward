---
id: ST-117
title: Give the tests one generous wait bound, so a loaded Windows machine does not fail them
tier: next
kind: workflow
depends_on: []
model: null
blocked: null
---

## Intent

As a member of the crew running `npm test` on this Windows machine while other work runs, I want
the suite not to fail on tests that only ran slowly, so that a red local run means something is
broken and verification does not need "passes when run alone" notes.

## Acceptance criteria

- [ ] **AC-1** — **One wait helper.** The five copies of `until(check, ms = 15_000)`, in
      `scripts/dispatch/coordinator.test.mjs`, `coordinator-scheduler.test.mjs`,
      `review-admission.test.mjs`, `review-admission-write.test.mjs` and `state-file.test.mjs`,
      are replaced by one exported from a shared test-support module, whose default bound is
      60 seconds, set once as a named constant. Its error names what it was waiting for, when the
      caller says, and the bound.
- [ ] **AC-2** — **One test timeout.** `vitest.config.mjs` sets `testTimeout` and `hookTimeout` to
      a value above AC-1's bound, so that a slow wait fails with the helper's message rather than
      Vitest's. A per-test timeout in a test file that is lower than that value is removed, unless
      the test is about a timeout itself; the removed ones are listed in the pull request.
- [ ] **AC-3** — **Evidence.** The pull request's Verification gives the results of three full
      `npm test` runs on Windows, with their durations, and of `npm run lint`.

## Out of scope

- Making the suite faster, or running it in parallel differently.
- Changing what any test checks.
- CI's own timeouts.

## Constraints

*(none)*

## Context

- Timeouts seen on this machine under load, each passing when run alone: on 2026-12-10, while
  #206 (ST-111) was verified, `ST-93/AC-1: the process start launches schedules coding: a handoff
  it cannot select is reported in its record` in `coordinator.test.mjs` timed out after 15160 ms;
  while #204 was verified, two full runs each had two timeouts, in different tests among
  `coordinator.test.mjs`, `handoff.test.mjs`, `init.test.mjs` and `inspect.test.mjs`. A full run
  on 2026-12-11 at `origin/main` 0a3e54a passed: 2907 tests in 582 s.
- `vitest.config.mjs` sets only `environment: 'node'` now, so Vitest's default test timeout
  applies wherever a test sets none.

## Open questions

*(none)*
