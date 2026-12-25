/**
 * Builds a coder or reviewer `claude -p` invocation without running anything
 * (OQ-74): the argument list, the environment, the allowlists and the
 * rendered prompt. Pure -- it starts no process, reads no session output and
 * performs no GitHub operation. Starting and supervising the process is
 * OQ-65's; classifying how it ended is OQ-75's (`outcome.mjs`); deciding that
 * a retry happens is OQ-48's.
 *
 * The prompt is returned as its own value and never appears in an argument:
 * it is far too large for a command line, and OQ-65 delivers it on stdin.
 *
 * Every allowlist the session needs is built here and passed on the command
 * line. `permissions.allow` in `.claude/settings.json` is ignored without
 * warning when the workspace is not trusted, so a role that relied on it would
 * lose those tools silently; each role's list is complete on its own.
 */

import { coderAllowedTools, coderEnv, CODER_DISALLOWED_TOOLS, READ_ONLY_SHELL_UTILS } from './coder-env.mjs'
import { render, wrapInjectedBlock } from './render.mjs'
import { RELEASE_BRANCH_RE } from '../land/release-branch.mjs'
import { isRulesFilePath } from './rules-file-path.mjs'

export const ROLES = ['coder', 'reviewer']

/**
 * The pinned value of `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` for
 * both roles (OQ-107), one exported constant rather than two literals so the
 * two cannot drift apart. The OQ-106 spike found the installed CLI's per-call
 * Bash timeout is `Math.max(BASH_MAX_TIMEOUT_MS ?? 600000, BASH_DEFAULT_TIMEOUT_MS ?? 120000)`,
 * and that a `BASH_DEFAULT_TIMEOUT_MS` left at its 120000 default loses a
 * command between 2 and 10 minutes long to the background, where it is killed
 * with no notification when the session ends. Pinning both to this value lets
 * such a command finish in the foreground while keeping the longest single
 * call -- and so the longest stretch in which a session emits no output -- at
 * 10 minutes. `docs/agent-workflow-design.md`, "A long shell command in a
 * headless session", Recommendation item 6, is why the value is `600000` and
 * not higher: raising `BASH_MAX_TIMEOUT_MS` further is out of this story's
 * scope.
 */
export const SHELL_TIMEOUT_MS = '600000'

// Each role's budget, from docs/agent-workflow-design.md, "Invocation shape"; the caller can
// override it. The model and the effort are the user config (`user-config.mjs`, ST-34),
// which the caller passes.
export const ROLE_DEFAULTS = {
  coder: { maxBudgetUsd: 6 },
  reviewer: { maxBudgetUsd: 3 },
}

const REVIEWER_GIT_TOOLS = [
  'Bash(git fetch:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git rev-parse:*)',
  'Bash(git merge-base:*)',
  'Bash(git grep:*)',
  'Bash(git cat-file:*)',
  'Bash(git ls-files:*)',
  'Bash(git status:*)',
  'Bash(git branch:*)',
  'Bash(git ls-remote:*)',
  'Bash(git ls-tree:*)',
]

// The one reviewer `git` verb that writes, kept apart so the list above stays
// honestly read-only. `git merge-tree --write-tree` adds tree and blob objects
// to the shared object store. It moves no ref and touches no index or working
// tree, and nothing references what it writes, so `git gc` eventually prunes
// it. It is granted so the reviewer can check a claim that two branches merge
// cleanly instead of leaving that to whoever ran it.
const REVIEWER_GIT_OBJECT_WRITERS = [
  'Bash(git merge-tree:*)',
]

/**
 * The reviewer's `--allowedTools` list. `git` verbs are enumerated rather than
 * granting `Bash(git:*)`, so `git push` is absent from the list before
 * `REVIEWER_DISALLOWED_TOOLS` also removes it. All are read-only except
 * `git merge-tree`, which writes unreferenced objects (see above). The
 * reviewer runs no test, lint or other check (reviewer.md, "Verify rather than
 * accept"), so there is no `npm` or `npx`. `node` is granted for
 * `review-tools.mjs` and `node -e`; that is arbitrary execution, so this is
 * defence in depth, not containment (see reviewer.md). The read-only shell
 * utilities are `coder-env.mjs`'s `READ_ONLY_SHELL_UTILS`, imported so the two
 * roles cannot drift apart on which utilities are safe. No `gh`, no `git push`.
 */
export function reviewerAllowedTools() {
  return [
    'Read', 'Glob', 'Grep', 'TodoWrite',
    ...REVIEWER_GIT_TOOLS,
    ...REVIEWER_GIT_OBJECT_WRITERS,
    'Bash(node:*)',
    ...READ_ONLY_SHELL_UTILS,
  ]
}

export const REVIEWER_DISALLOWED_TOOLS = [
  'Edit', 'Write', 'NotebookEdit', 'Bash(git push:*)', 'Bash(gh:*)',
]

/**
 * The `claude -p` argument list for `role`. The prompt is not part of it.
 * `allowedTools` and `disallowedTools` come last because both flags are
 * variadic.
 */
export function buildArgs({ role, model, effort, maxBudgetUsd, branch }) {
  if (!ROLES.includes(role)) throw new Error(`unknown role: ${JSON.stringify(role)}`)
  if (!model) throw new Error('buildArgs requires a model')
  if (!effort) throw new Error('buildArgs requires an effort level')
  if (!(typeof maxBudgetUsd === 'number' && maxBudgetUsd > 0)) {
    throw new Error('buildArgs requires a positive maxBudgetUsd')
  }

  const common = [
    '-p',
    '--permission-prompts', 'none',
    '--max-budget-usd', String(maxBudgetUsd),
    '--output-format', 'stream-json',
    '--verbose',
    '--model', model,
    '--effort', effort,
  ]

  if (role === 'coder') {
    return [
      ...common,
      '--permission-mode', 'acceptEdits',
      '--allowedTools', ...coderAllowedTools(branch),
      '--disallowedTools', ...CODER_DISALLOWED_TOOLS,
    ]
  }
  return [
    ...common,
    '--allowedTools', ...reviewerAllowedTools(),
    '--disallowedTools', ...REVIEWER_DISALLOWED_TOOLS,
  ]
}

// Placeholders whose values are substituted inline into a sentence and cannot
// be bounded as a block. Each is validated against a pattern that cannot carry
// a newline, a marker or a heading. Every placeholder NOT named here is
// wrapped with `wrapInjectedBlock`: the default fails closed, so a new
// placeholder (a `{{FINDINGS}}`) is bounded unless someone declares it
// trusted, rather than unbounded unless someone remembers to wrap it.
const TRUSTED_INLINE = {
  // The coder's alone: the reviewer is given the unit as bounded blocks
  // (`{{UNIT_NOTE}}`, `{{UNIT}}`; ST-22), not a story's id and path.
  STORY_ID: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  STORY_PATH: /^[A-Za-z0-9][A-Za-z0-9._/-]*$/,
  BRANCH: /^[A-Za-z0-9][A-Za-z0-9._/-]*$/,
  // ST-91: a handoff's ID and approved version (`handoff.mjs`), the coder's alone. The unit's
  // source and text are not here, so they are bounded blocks.
  HANDOFF_ID: /^H-[1-9][0-9]*$/,
  HANDOFF_VERSION: /^[1-9][0-9]*$/,
  HEAD_BRANCH: /^[A-Za-z0-9][A-Za-z0-9._/-]*$/,
  HEAD_SHA: /^[0-9a-f]{40}$/,
  PR_NUMBER: /^[0-9]+$/,
  // ST-45/AC-7: the pull request's base, which steward reviews only when it is `main` or a
  // release branch (`release-branch.mjs`).
  BASE_BRANCH: new RegExp(`^(?:main|${RELEASE_BRANCH_RE.source.slice(1, -1)})$`),
  // ST-40/AC-2: the repository the run works on, both roles'. Only `owner/name`, in the
  // characters GitHub allows in either part; narrower than `settings.mjs`'s `REPO_RE`, which
  // admits anything but a slash or a space in each.
  REPO: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  // ST-40/AC-3: the absolute path of steward's `review-tools.mjs`, which the prompt gives inside
  // single quotes: PowerShell (the Codex reviewer's shell) and Bash both take everything there
  // literally, `$`, `%` and backslashes included, except a quote. Bash ends single quotes only at
  // `'`; PowerShell at any of its single quotes, `'` and U+2018 to U+201B (‘ ’ ‚ ‛), and Windows
  // PowerShell 5.1 mangles its double quotes, `"` and U+201C to U+201E (“ ” „), in a native
  // command's argument. So it may hold a space, `$`, `%` or any other letter, but none of those
  // nine quotes, no control character, no backtick (which would end the inline code it sits in)
  // and no angle bracket.
  REVIEW_TOOLS: /^[^\p{Cc}'"`<>\u2018-\u201E]+review-tools\.mjs$/u,
  // ST-40/AC-4: the settings' `rulesFile`, in exactly the form `readSettings` allows: both check
  // it with `isRulesFilePath`, which refuses a newline, a backtick, `<` and `>`.
  RULES_FILE: { test: isRulesFilePath },
}

/**
 * `render` with the injection boundary applied by name (OQ-51's guarantee,
 * which `render` deliberately leaves to its caller). `values` maps placeholder
 * name to string; names in `TRUSTED_INLINE` are validated and passed through,
 * all others are wrapped as injected blocks.
 */
export function renderBounded(fileText, values) {
  const bounded = {}
  for (const [name, value] of Object.entries(values)) {
    if (typeof value !== 'string') throw new Error(`value for ${name} must be a string`)
    const pattern = TRUSTED_INLINE[name]
    if (pattern) {
      if (!pattern.test(value)) throw new Error(`value for trusted placeholder ${name} is not a plain token`)
      bounded[name] = value
    } else {
      bounded[name] = wrapInjectedBlock(name, value)
    }
  }
  return render(fileText, bounded)
}

function checkCount(name, n) {
  if (!Number.isInteger(n) || n < 0) throw new Error(`retry.${name} must be a non-negative integer`)
}

// A retry has already moved its story file, so its path is under done/.
function donePath(storyPath) {
  return storyPath.startsWith('stories/done/') ? storyPath : storyPath.replace(/^stories\//, 'stories/done/')
}

// Where a retry's findings came from: a blocking review, or a red CI run (OQ-79).
export const RETRY_SOURCES = ['review', 'ci']

/**
 * The section appended to a retry's prompt. It carries the contract a retry
 * previously depended on a person writing by hand: which round this is, what
 * already exists, and that the emitted PR body replaces rather than appends.
 * It is built here, in code, rather than kept as prompt text, because its
 * fields (round, roundsRemaining, findings, branch) are computed per retry.
 * The findings are an injected block like any other.
 *
 * It tells the coder to commit and that the dispatcher pushes (OQ-84): the
 * coder's allowlist grants no push (`coderAllowedTools`), and telling it to push
 * invited a denied `git push`, as in #133's round 2.
 */
export function retrySection({ round, roundsRemaining, findings, branch, source = 'review', storyMoved = true, hasStory = true }) {
  if (!RETRY_SOURCES.includes(source)) throw new Error(`retry.source must be one of ${RETRY_SOURCES.join(', ')}`)
  checkCount('round', round)
  checkCount('roundsRemaining', roundsRemaining)
  if (typeof findings !== 'string' || findings.trim() === '') {
    throw new Error('retry.findings must be a non-empty string')
  }
  if (typeof branch !== 'string' || branch === '') {
    throw new Error('retrySection requires the branch, to name it in the commit instruction')
  }
  return [
    '## This is a retry',
    '',
    `This is round ${round}. ${roundsRemaining} round(s) remain after this one.`,
    '',
    'Your earlier work is not lost, and you are not starting over:',
    '',
    '- Your branch already exists and already carries your earlier commits. Continue on it.',
    '- A pull request for that branch already exists. Do not try to open another; you cannot open one in any case. Commit on the existing branch and the pull request updates.',
    `- Commit on \`${branch}\` and stop. Do not push: the dispatcher pushes the branch after your session ends, and pushing is denied to you.`,
    ...(hasStory ? [storyMoved
      ? '- The story file has already been moved to `stories/done/` on that branch. Do not move it again.'
      : '- The story file has not been moved to `stories/done/` on that branch yet. Move it there with `git mv` once the work is done, as the instructions above say.'] : []),
    '- The `## PR body` you emit will **replace** the existing description, not be appended to it. Write it complete, covering the whole change so far, not only what this round changed. Keep all three sections of `.github/pull_request_template.md` (What changed, Verification, Docs check): a replacement that drops one is a missing section, and review blocks on it.',
    '',
    source === 'ci'
      ? 'CI failed on your branch. The CI failure output to address is below; no reviewer wrote it. Fix the genuine causes with a new commit. The `## Response to review` heading in your final report is also where a response to a CI failure goes: if you believe a failure was not caused by your change, such as a flaky test, say so under that heading with the evidence.'
      : 'The review findings to address are below. Fix the genuine ones with a new commit. If you believe one is wrong, say so under a `## Response to review` heading in your final report.',
    '',
    wrapInjectedBlock('FINDINGS', findings),
  ].join('\n')
}

/** `repo`, checked present: both roles' prompts name it (ST-40/AC-2). */
function requireRepo(repo) {
  if (typeof repo !== 'string' || repo === '') throw new Error('an invocation requires the repository, repo')
  return repo
}

/** The handoff coder prompt's placeholder values (ST-91); throws on a missing or malformed part. */
function handoffValues({ repo, handoff, branch }) {
  const { id, version, source, text, rulesFile } = handoff
  if (typeof source !== 'string' || source === '') throw new Error("a handoff coder invocation requires the unit's source")
  if (typeof text !== 'string') throw new Error("a handoff coder invocation requires the unit's text")
  if (typeof rulesFile !== 'string') throw new Error("a handoff coder invocation requires the project's checklist path, rulesFile")
  return {
    REPO: requireRepo(repo),
    RULES_FILE: rulesFile,
    HANDOFF_ID: String(id),
    HANDOFF_VERSION: String(version),
    UNIT_SOURCE: source,
    UNIT: text,
    BRANCH: branch,
  }
}

/**
 * The reviewer prompt's placeholder values; throws on a missing `repo`, `pr`, base, `rules`,
 * `rulesFile` or `reviewTools`.
 */
function reviewerValues({ repo, unit, branch, pr, rules, rulesFile, reviewTools }) {
  requireRepo(repo)
  if (!unit) throw new Error('a reviewer invocation requires a unit')
  if (!pr) throw new Error('a reviewer invocation requires pr')
  if (typeof pr.baseRef !== 'string') throw new Error("a reviewer invocation requires the pull request's base")
  if (typeof rules !== 'string') throw new Error('a reviewer invocation requires rules')
  if (typeof rulesFile !== 'string') throw new Error("a reviewer invocation requires the checklist's path, rulesFile")
  if (typeof reviewTools !== 'string') throw new Error("a reviewer invocation requires review-tools.mjs's path, reviewTools")
  return {
    REPO: repo,
    PR_NUMBER: String(pr.number),
    HEAD_BRANCH: branch,
    HEAD_SHA: pr.headSha,
    BASE_BRANCH: pr.baseRef,
    UNIT_NOTE: unit.note,
    UNIT: unit.text,
    PR_BODY: pr.body,
    RULES: rules,
    RULES_FILE: rulesFile,
    REVIEW_TOOLS: reviewTools,
  }
}

/**
 * The reviewer prompt, rendered exactly as `buildInvocation` renders it, for a reviewer that is
 * not started with Claude Code's arguments: the Codex CLI's (`codex.mjs`, ST-32).
 */
export function renderReviewerPrompt({ promptTemplate, repo, unit, branch, pr, rules, rulesFile, reviewTools }) {
  return renderBounded(promptTemplate, reviewerValues({ repo, unit, branch, pr, rules, rulesFile, reviewTools })).text
}

/**
 * Builds everything needed to start one session, and starts nothing.
 *
 *   role            'coder' | 'reviewer'
 *   promptTemplate  the text of the role's prompt file (the caller reads it)
 *   repo            required: the repository the run works on, `owner/name`, rendered as
 *                   `{{REPO}}` in both roles' prompts (ST-40)
 *   story           coder only: { id, path, text, model }
 *   handoff         coder only, instead of `story` (ST-91): { id, version, source, text, rulesFile }, an
 *                   approved handoff (`handoff.mjs`) as the project-neutral coder is given it:
 *                   `source` words where the unit came from ("file docs/plan.md", "Issue #7"),
 *                   `text` is the exact approved text, `rulesFile` the project's setting. Rendered as `{{RULES_FILE}}`, `{{HANDOFF_ID}}`,
 *                   `{{HANDOFF_VERSION}}`, `{{UNIT_SOURCE}}` and `{{UNIT}}`, the last two as
 *                   bounded blocks
 *   unit            reviewer only: { note, text }, the note `describeUnit`
 *                   words and the unit's text, rendered as `{{UNIT_NOTE}}` and
 *                   `{{UNIT}}` (ST-22)
 *   branch          coder: the branch it works on. reviewer: the PR's head branch
 *   pr              reviewer only: { number, headSha, body, baseRef }, `baseRef` rendered as
 *                   `{{BASE_BRANCH}}` (ST-45)
 *   rules           reviewer only: the project's checklist as read from `main`, whatever the base
 *                   (`readRules`'s `text`), rendered as `{{RULES}}` (ST-21)
 *   rulesFile       reviewer only: the settings' `rulesFile`, rendered as `{{RULES_FILE}}` (ST-40)
 *   reviewTools     reviewer only: the absolute path of steward's `review-tools.mjs`, rendered as
 *                   `{{REVIEW_TOOLS}}` (ST-40)
 *   retry          coder only, optional: { round, roundsRemaining, findings, source, storyMoved }
 *                   (`source` is 'review' or 'ci'; `storyMoved` is false when the story file is still under stories/)
 *   handoffRetry   coder with a handoff only, optional: { round, roundsRemaining, findings, source } (ST-111);
 *                   the retry section of a fix of the handoff's pull request, with no story file in it
 *   baseEnv         the environment to derive the process environment from
 *   emptyGhConfigDir  coder only: see `coderEnv`
 *   model, effort  required: the role's choice from the user config (ST-34)
 *   maxBudgetUsd   optional override of `ROLE_DEFAULTS`
 *
 * Returns `{ args, env, prompt }`. `prompt` is for stdin (OQ-65) and appears
 * in no element of `args`. The coder's `env` is `coderEnv`'s, so no GitHub
 * credential survives into it. The reviewer's is a copy of `baseEnv`:
 * removing the reviewer's credentials is OQ-62's, not this story's. Both
 * roles' `env` then has `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`
 * set to `SHELL_TIMEOUT_MS`, overriding whatever `baseEnv` carried, and
 * `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` removed so background commands stay
 * available (OQ-107).
 */
export function buildInvocation(options) {
  const { role, promptTemplate, repo, story, handoff, unit, branch, pr, rules, rulesFile, reviewTools, retry, baseEnv, emptyGhConfigDir } = options
  if (!ROLES.includes(role)) throw new Error(`unknown role: ${JSON.stringify(role)}`)
  if (role === 'coder' && !story && !handoff) throw new Error('a coder invocation requires a story or a handoff')
  if (role === 'coder' && story && handoff) throw new Error('a coder invocation takes a story or a handoff, not both')
  if (role === 'coder' && handoff && options.retry) throw new Error('a handoff coder invocation takes no retry')
  if (role === 'reviewer' && handoff) throw new Error('a reviewer invocation takes no handoff')
  if (role === 'coder' && unit) throw new Error('a coder invocation takes no unit')
  if (role === 'reviewer' && !unit) throw new Error('a reviewer invocation requires a unit')
  if (role === 'reviewer' && story) throw new Error('a reviewer invocation takes no story')

  const defaults = ROLE_DEFAULTS[role]
  const args = buildArgs({
    role,
    branch,
    model: options.model,
    effort: options.effort,
    maxBudgetUsd: options.maxBudgetUsd ?? defaults.maxBudgetUsd,
  })

  let values
  let env
  if (role === 'coder') {
    if (pr) throw new Error('a coder invocation takes no pr')
    if (rules !== undefined) throw new Error('a coder invocation takes no rules')
    if (rulesFile !== undefined || reviewTools !== undefined) {
      throw new Error('a coder invocation takes no rulesFile or reviewTools')
    }
    values = handoff
      ? handoffValues({ repo, handoff, branch })
      : {
        REPO: requireRepo(repo),
        STORY_ID: story.id,
        STORY_PATH: retry && retry.storyMoved !== false ? donePath(story.path) : story.path,
        STORY: story.text,
        BRANCH: branch,
      }
    env = coderEnv(baseEnv ?? {}, emptyGhConfigDir)
    env.BASH_DEFAULT_TIMEOUT_MS = SHELL_TIMEOUT_MS
    env.BASH_MAX_TIMEOUT_MS = SHELL_TIMEOUT_MS
    delete env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
  } else {
    if (retry) throw new Error('a reviewer invocation takes no retry')
    values = reviewerValues({ repo, unit, branch, pr, rules, rulesFile, reviewTools })
    env = { ...(baseEnv ?? {}) }
    env.BASH_DEFAULT_TIMEOUT_MS = SHELL_TIMEOUT_MS
    env.BASH_MAX_TIMEOUT_MS = SHELL_TIMEOUT_MS
    delete env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
  }

  let { text: prompt } = renderBounded(promptTemplate, values)
  if (retry) prompt = `${prompt}\n\n${retrySection({ ...retry, branch })}\n`
  // ST-111: a fix of a handoff's pull request. A handoff takes no `retry` (a story's), and has no story file.
  if (role === 'coder' && handoff && options.handoffRetry) {
    prompt = `${prompt}\n\n${retrySection({ ...options.handoffRetry, branch, hasStory: false })}\n`
  }

  return { args, env, prompt }
}
