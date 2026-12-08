// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fixtureSettings } from './settings-fixture.mjs'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { COMMANDS } from './cli.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const cliScript = path.join(here, 'cli.mjs')

function run(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [cliScript, ...args], { cwd, encoding: 'utf8' })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    return { status: err.status, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

describe('OQ-131/AC-1: cli.mjs dispatches to the module each command names', () => {
  it('lists loop, story, coder, review, land, rotation (ST-25/AC-1), queue, lint, inspect, init (ST-44/AC-1), upgrade (ST-69/AC-1), protect (ST-50/AC-3), project (ST-57/AC-7), coordinator (ST-58/AC-1), atc (ST-109/AC-2), handoff (ST-89/AC-3) and verdicts, then the gate\'s and the runway\'s five (ST-42/AC-1)', () => {
    expect(Object.keys(COMMANDS)).toEqual([
      'loop', 'story', 'coder', 'review', 'land', 'rotation', 'queue', 'lint', 'inspect', 'init', 'upgrade', 'protect', 'project', 'coordinator', 'atc', 'handoff', 'verdicts',
      'mark-pending', 'apply-verdict', 'apply-review-blocked', 'runway', 'delete-merged-heads',
    ])
  })

  it('ST-42/AC-1: each of the gate\'s and the runway\'s commands runs the module of its own name under scripts/land', () => {
    for (const name of ['mark-pending', 'apply-verdict', 'apply-review-blocked', 'runway', 'delete-merged-heads']) {
      expect(COMMANDS[name].endsWith(path.join('scripts', 'land', `${name}.mjs`))).toBe(true)
    }
  })

  it('runs lint-stories.mjs for `lint` and review-verdicts.mjs for `verdicts`, the other fourteen by their own module name', () => {
    expect(COMMANDS.lint.endsWith(path.join('scripts', 'lint-stories.mjs'))).toBe(true)
    expect(COMMANDS.verdicts.endsWith(path.join('scripts', 'report', 'review-verdicts.mjs'))).toBe(true)
    for (const name of ['loop', 'story', 'coder', 'review', 'land', 'rotation', 'queue', 'inspect', 'init', 'upgrade', 'protect', 'project', 'coordinator', 'handoff']) {
      expect(COMMANDS[name].endsWith(path.join('scripts', 'dispatch', `${name}.mjs`))).toBe(true)
    }
  })

  it('ST-109/AC-8: atc runs the same module as coordinator', () => {
    expect(COMMANDS.atc).toBe(COMMANDS.coordinator)
  })

  it('an unknown command prints the list of commands and exits non-zero', () => {
    const result = run(['bogus'], here)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/usage: node scripts\/dispatch\/cli\.mjs/)
    for (const name of Object.keys(COMMANDS)) {
      expect(result.stderr).toContain(name)
    }
  })

  it('a missing command prints the same list and exits non-zero', () => {
    const result = run([], here)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toMatch(/usage: node scripts\/dispatch\/cli\.mjs/)
    for (const name of Object.keys(COMMANDS)) {
      expect(result.stderr).toContain(name)
    }
  })
})

describe('ST-109/AC-8: steward atc is steward coordinator', () => {
  let home

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'cli-atc-'))
  })

  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  const runIn = (args) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home }
    try {
      return { status: 0, stdout: execFileSync(process.execPath, [cliScript, ...args], { cwd: home, env, encoding: 'utf8' }) }
    } catch (err) {
      return { status: err.status, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
    }
  }

  it('status, plain and --json, and a command neither takes give the same output and exit code', async () => {
    // A record of a stopped coordinator, so that status has something to say.
    await mkdir(path.join(home, '.steward', 'state'), { recursive: true })
    await writeFile(path.join(home, '.steward', 'state', 'coordinator.json'), JSON.stringify({ pid: 1, startedAt: '2026-12-08T00:00:00.000Z', state: 'stopped' }), 'utf8')
    for (const args of [['status'], ['status', '--json'], ['restart']]) {
      const [atc, coordinator] = [runIn(['atc', ...args]), runIn(['coordinator', ...args])]
      expect(atc).toEqual(coordinator)
      expect(atc.stdout + (atc.stderr ?? '')).not.toBe('')
    }
  })
})

describe('OQ-131/AC-2: cli.mjs runs the project in the working directory, not this repository', () => {
  let tmpRoot

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(tmpdir(), 'cli-test-'))
    execFileSync('git', ['init', '--quiet'], { cwd: tmpRoot })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRoot })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRoot })
    await writeFile(
      path.join(tmpRoot, 'steward.config.json'),
      JSON.stringify(fixtureSettings({ repo: 'owner/repo' })),
      'utf8',
    )
    const storiesDir = path.join(tmpRoot, 'stories')
    await mkdir(storiesDir, { recursive: true })
    await writeFile(path.join(storiesDir, 'stories.json'), JSON.stringify({ prefix: 'ST' }), 'utf8')
    const story = [
      '---',
      'id: ST-1',
      'title: A thing',
      'tier: normal',
      'kind: workflow',
      'depends_on: []',
      'model: sonnet',
      'blocked: null',
      '---',
      '',
      '## Intent',
      '',
      'As a tester, I want a fixture, so that the CLI can be exercised against another project.',
      '',
      '## Acceptance criteria',
      '',
      '- [ ] **AC-1** — Something observable.',
      '',
      '## Out of scope',
      '',
      '- Nothing in particular.',
      '',
      '## Constraints',
      '',
      '*(none)*',
      '',
      '## Context',
      '',
      '- nowhere in particular',
      '',
      '## Open questions',
      '',
      '*(none)*',
      '',
    ].join('\n')
    await writeFile(path.join(storiesDir, 'ST-1-thing.md'), story, 'utf8')
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('`queue` lists ST-1 from the temporary project and nothing from this repository', () => {
    const result = run(['queue'], tmpRoot)
    expect(result.status).toBe(0)
    const lines = result.stdout.trim().split('\n')
    expect(lines).toEqual(['ST-1  ready     A thing'])
  })

  it('`lint` checks the temporary project\'s stories, not this repository\'s', () => {
    const result = run(['lint'], tmpRoot)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
  })

  it('`lint` reports a violation from the temporary project\'s own story, naming its file', () => {
    const storiesDir = path.join(tmpRoot, 'stories')
    const broken = '## Intent\n\nNo frontmatter at all.\n'
    return writeFile(path.join(storiesDir, 'ST-2-broken.md'), broken, 'utf8').then(() => {
      const result = run(['lint'], tmpRoot)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toMatch(/ST-2-broken\.md/)
    })
  })
})
