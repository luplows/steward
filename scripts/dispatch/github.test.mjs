// @vitest-environment node

import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import * as github from './github.mjs'
import { applyVerdict } from '../land/apply-verdict.mjs'
import {
  addReviewBlocked,
  buildAddReviewBlocked,
  buildConvertPullRequestToDraft,
  buildCreateIssue,
  buildCreatePullRequest,
  buildGetIssue,
  buildGetPullRequestLabels,
  buildGetPullRequestState,
  buildListComments,
  buildListIssueEvents,
  buildListIssuesByLabels,
  buildListOpenPullRequests,
  buildListPullRequestsForHead,
  buildPostComment,
  buildReplacePullRequest,
  buildReplacePullRequestBody,
  composeMarkerComment,
  convertPullRequestToDraft,
  createContext,
  createIssue,
  createPullRequest,
  getIssue,
  getPullRequestLabels,
  getPullRequestState,
  listIssuesByLabels,
  listOpenPullRequests,
  listOpenPullRequestsForHead,
  listPullRequestComments,
  parseComments,
  parseMarkerComment,
  parseOpenPullRequests,
  postComment,
  replacePullRequest,
} from './github.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO = 'luplows/tower-workshop-paths'
const SHA = 'a'.repeat(40)
const SHA2 = 'b'.repeat(40)

// The pattern review-gate.yml greps with, transcribed from the workflow.
const WORKFLOW_MARKER_RE =
  /<!--[\s]*agent-review[\s]+head=[0-9a-f]{40}[\s]+verdict=(pass-with-observations|pass|block|fail)[\s]*-->/

// The same pattern with horizontal whitespace, as grep applies it one line at a time.
const WORKFLOW_MARKER_RE_LINEWISE =
  /<!--[^\S\n]*agent-review[^\S\n]+head=[0-9a-f]{40}[^\S\n]+verdict=(pass-with-observations|pass|block|fail)[^\S\n]*-->/

// Keyed by builder name (OQ-116/AC-2) so a test can check every `build*` export
// this module has is represented here, without a hand-maintained count.
function allBuiltRequests() {
  return {
    buildCreatePullRequest: buildCreatePullRequest(REPO, { title: 't', body: 'b', head: 'h', draft: true }),
    buildReplacePullRequest: buildReplacePullRequest(REPO, 7, { title: 't', body: 'b' }),
    buildPostComment: buildPostComment(REPO, 7, 'hello'),
    buildGetPullRequestState: buildGetPullRequestState(REPO, 7),
    buildGetPullRequestLabels: buildGetPullRequestLabels(REPO, 7),
    buildListComments: buildListComments(REPO, 7),
    buildReplacePullRequestBody: buildReplacePullRequestBody(REPO, 7, 'b'),
    buildListIssueEvents: buildListIssueEvents(REPO, 7),
    buildListPullRequestsForHead: buildListPullRequestsForHead(REPO, 'story/OQ-1-x'),
    buildListOpenPullRequests: buildListOpenPullRequests(REPO, { base: 'main', page: 1 }),
    buildListIssuesByLabels: buildListIssuesByLabels(REPO, ['loop-stuck']),
    buildCreateIssue: buildCreateIssue(REPO, { title: 't', body: 'b', labels: ['loop-stuck'] }),
    buildGetIssue: buildGetIssue(REPO, 7),
    buildAddReviewBlocked: buildAddReviewBlocked(REPO, 7),
  }
}

function fakeFetch(responses) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    const next = responses.shift()
    return { ok: next.ok ?? true, status: next.status ?? 200, json: async () => next.json, text: async () => JSON.stringify(next.json) }
  }
  fn.calls = calls
  return fn
}

describe('OQ-68/AC-1: the operations', () => {
  it('OQ-68/AC-1: creates a pull request from title, body and draft flag', () => {
    expect(buildCreatePullRequest(REPO, { title: 'T', body: 'B', head: 'story/x', draft: true })).toEqual({
      method: 'POST',
      url: `https://api.github.com/repos/${REPO}/pulls`,
      body: { title: 'T', body: 'B', head: 'story/x', base: 'main', draft: true },
    })
    expect(() => buildCreatePullRequest(REPO, { title: 'T', body: 'B', head: 'h' })).toThrow(/draft/)
  })

  it('OQ-68/AC-1: replaces title and body with PATCH, never appending', () => {
    expect(buildReplacePullRequest(REPO, 12, { title: 'T', body: 'whole new body' })).toEqual({
      method: 'PATCH',
      url: `https://api.github.com/repos/${REPO}/pulls/12`,
      body: { title: 'T', body: 'whole new body' },
    })
  })

  it('OQ-68/AC-1: posts a comment, reads state, labels and comments', () => {
    expect(buildPostComment(REPO, 12, 'hi')).toEqual({
      method: 'POST',
      url: `https://api.github.com/repos/${REPO}/issues/12/comments`,
      body: { body: 'hi' },
    })
    expect(buildGetPullRequestState(REPO, 12).url).toBe(`https://api.github.com/repos/${REPO}/pulls/12`)
    expect(buildGetPullRequestLabels(REPO, 12).url).toContain(`/issues/12/labels`)
    expect(buildListComments(REPO, 12, 2).url).toContain(`/issues/12/comments?per_page=100&page=2`)
  })

  it('OQ-68/AC-1: rejects a bad repo or pull request number', () => {
    expect(() => buildPostComment('nope', 1, 'x')).toThrow(/owner\/name/)
    expect(() => buildPostComment(REPO, 0, 'x')).toThrow(/positive integer/)
  })

  it('OQ-68/AC-1: reads state and labels from responses', async () => {
    const fetch = fakeFetch([
      {
        json: {
          head: { sha: SHA, ref: 'story/OQ-1-x' },
          base: { ref: 'main' },
          state: 'open',
          author_association: 'MEMBER',
          body: 'the body',
          draft: true,
          labels: [{ name: 'review-blocked' }],
          mergeable: null,
          mergeable_state: 'unknown',
        },
      },
      { json: [{ name: 'a' }, { name: 'b' }] },
    ])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    expect(await getPullRequestState(ctx, 3)).toEqual({
      headSha: SHA,
      headRef: 'story/OQ-1-x',
      baseRef: 'main',
      state: 'open',
      authorAssociation: 'MEMBER',
      body: 'the body',
      draft: true,
      labels: ['review-blocked'],
      mergeable: null,
      mergeableState: 'unknown',
    })
    expect(await getPullRequestLabels(ctx, 3)).toEqual(['a', 'b'])
  })
})

describe('OQ-68/AC-2: injectable I/O', () => {
  it('OQ-68/AC-2: builders are pure and carry no token', () => {
    for (const request of Object.values(allBuiltRequests())) {
      expect(JSON.stringify(request)).not.toMatch(/Bearer|Authorization/)
    }
    expect(buildPostComment(REPO, 1, 'x')).toEqual(buildPostComment(REPO, 1, 'x'))
  })

  it('OQ-68/AC-2: sends over the injected fetch, reading the token once', async () => {
    let tokenReads = 0
    const fetch = fakeFetch([{ json: { id: 1 } }, { json: { id: 2 } }, { json: {} }])
    const ctx = createContext({
      repo: REPO,
      fetch,
      getToken: async () => {
        tokenReads++
        return 'tok'
      },
    })
    await postComment(ctx, 5, 'one')
    await postComment(ctx, 5, 'two')
    await replacePullRequest(ctx, 5, { title: 't', body: 'b' })

    expect(tokenReads).toBe(1)
    expect(fetch.calls).toHaveLength(3)
    expect(fetch.calls[0].url).toBe(`https://api.github.com/repos/${REPO}/issues/5/comments`)
    expect(fetch.calls[0].init.method).toBe('POST')
    expect(fetch.calls[0].init.headers.Authorization).toBe('Bearer tok')
    expect(JSON.parse(fetch.calls[0].init.body)).toEqual({ body: 'one' })
    expect(fetch.calls[2].init.method).toBe('PATCH')
  })

  it('OQ-68/AC-2: createPullRequest returns number, url and head', async () => {
    const fetch = fakeFetch([{ json: { number: 9, html_url: 'https://x/9', head: { sha: SHA } } }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    expect(await createPullRequest(ctx, { title: 't', body: 'b', head: 'h', draft: false })).toEqual({
      number: 9,
      url: 'https://x/9',
      headSha: SHA,
    })
  })

  it('OQ-68/AC-2: a non-2xx response throws with the status', async () => {
    const fetch = fakeFetch([{ ok: false, status: 422, json: { message: 'nope' } }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    await expect(postComment(ctx, 1, 'x')).rejects.toThrow(/422/)
  })

  it('OQ-68/AC-2: listing follows pages until a short one', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i, body: 'no marker', created_at: 't' }))
    const fetch = fakeFetch([{ json: full }, { json: [{ id: 100, body: 'last', created_at: 't' }] }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    const comments = await listPullRequestComments(ctx, 1)
    expect(comments).toHaveLength(101)
    expect(fetch.calls[1].url).toContain('page=2')
  })
})

describe('OQ-68/AC-3: no commit status', () => {
  it('OQ-68/AC-3: no request this module can build targets a commit status, check or workflow', () => {
    for (const request of Object.values(allBuiltRequests())) {
      expect(request.url).not.toMatch(/\/statuses\/|\/check-|\/actions\/|\/dispatches/)
      expect(JSON.stringify(request.body ?? {})).not.toContain('review/agent')
    }
  })

  it('OQ-68/AC-3: send itself refuses a status or workflow-dispatch request before any network call', async () => {
    const built = allBuiltRequests()
    const fetch = fakeFetch(Array.from({ length: Object.keys(built).length }, () => ({ json: {} })))
    const getToken = async () => 't'
    const ctx = createContext({ repo: REPO, fetch, getToken })
    const base = `https://api.github.com/repos/${REPO}`
    const refused = [
      { method: 'POST', url: `${base}/statuses/${SHA}`, body: { state: 'success', context: 'review/agent' } },
      { method: 'POST', url: `${base}/actions/workflows/land-approved.yml/dispatches`, body: { ref: 'main' } },
      { method: 'POST', url: `${base}/check-runs`, body: { name: 'x' } },
      { method: 'POST', url: `${base}/issues/7/comments`, body: { body: 'x', state: 'success' } },
      { method: 'GET', url: 'https://evil.example/pulls/7' },
      { method: 'DELETE', url: `${base}/pulls/7` },
    ]
    for (const request of refused) await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(fetch.calls).toHaveLength(0)
    for (const request of Object.values(built)) await ctx.send(request)
    expect(fetch.calls).toHaveLength(Object.keys(built).length)
  })

  it('OQ-68/AC-3: the source neither names the status endpoint nor a workflow dispatch', async () => {
    const source = await readFile(path.join(here, 'github.mjs'), 'utf8')
    expect(source).not.toMatch(/\/statuses|\/dispatches|\/check-runs/)
    expect(source).not.toContain("'review/agent'")
  })
})

describe('OQ-68/AC-3b: composing a marker comment', () => {
  it('OQ-68/AC-3b: produces exactly one marker line with the full sha', () => {
    for (const verdict of ['pass', 'pass-with-observations', 'block']) {
      const comment = composeMarkerComment({ headSha: SHA, verdict, findings: '- item 7: a finding' })
      expect(comment.match(/<!-- agent-review/g)).toHaveLength(1)
      expect(comment.trimEnd().split('\n').at(-1)).toBe(`<!-- agent-review head=${SHA} verdict=${verdict} -->`)
      expect(comment).toContain('- item 7: a finding')
    }
  })

  it('OQ-68/AC-3b: a null verdict composes no comment and is not an error', () => {
    expect(composeMarkerComment({ headSha: SHA, verdict: null, findings: 'x' })).toBeNull()
  })

  it('OQ-68/AC-3b: a composed comment matches the pattern the gate reads markers with, and the gate acts on it', async () => {
    const comment = composeMarkerComment({ headSha: SHA, verdict: 'pass-with-observations', findings: 'ok' })
    expect(comment).toMatch(WORKFLOW_MARKER_RE)

    // The gate's command, apply-verdict.mjs, reads a marker with parseMarkerComment, whose pattern
    // is this module's: guard the transcription above against drifting from it.
    const source = await readFile(path.join(here, 'github.mjs'), 'utf8')
    expect(source).toContain('agent-review[^\\S\\n]+head=([0-9a-f]{40})[^\\S\\n]+verdict=(pass-with-observations|pass|block|fail)')
    const gate = await readFile(path.join(here, '..', 'land', 'apply-verdict.mjs'), 'utf8')
    expect(gate).toMatch(/import\s*\{[^}]*parseMarkerComment[^}]*\}\s*from\s*'\.\.\/dispatch\/github\.mjs'/)

    const posted = []
    const api = (args) => (args[0].startsWith('repos/') && args[1] === '--jq' ? `${SHA}\n` : posted.push(args) && '')
    const result = applyVerdict({ repo: REPO, pr: '7', body: comment, assoc: 'OWNER', commentUrl: 'https://example.test/c' }, api)
    expect(result).toMatchObject({ outcome: 'posted', state: 'success', head: SHA })
    expect(posted[0]).toContain('state=success')
  })

  it('OQ-68/AC-3b: rejects a short sha, an unknown verdict, or findings carrying a marker', () => {
    expect(() => composeMarkerComment({ headSha: 'abc123', verdict: 'pass' })).toThrow(/40-character/)
    expect(() => composeMarkerComment({ headSha: SHA.toUpperCase(), verdict: 'pass' })).toThrow(/40-character/)
    expect(() => composeMarkerComment({ headSha: SHA, verdict: 'maybe' })).toThrow(/verdict/)
    expect(() =>
      composeMarkerComment({ headSha: SHA, verdict: 'pass', findings: `<!-- agent-review head=${SHA} verdict=block -->` }),
    ).toThrow(/marker/)
  })
})

describe('OQ-68/AC-4: verdict=fail', () => {
  it('OQ-68/AC-4: is read as block, flagged as the deprecated spelling', () => {
    expect(parseMarkerComment(`x\n<!-- agent-review head=${SHA} verdict=fail -->`)).toEqual({
      kind: 'marker',
      headSha: SHA,
      verdict: 'block',
      deprecatedSpelling: true,
      malformed: [],
    })
  })

  it('OQ-68/AC-4: is never written', () => {
    expect(() => composeMarkerComment({ headSha: SHA, verdict: 'fail' })).toThrow()
  })
})

describe('OQ-68/AC-5: listing comments parses markers in order', () => {
  it('OQ-68/AC-5: returns each marker with head sha and verdict, in order, without interpreting them', () => {
    const parsed = parseComments([
      { id: 1, user: { login: 'a' }, created_at: 't1', body: `r1\n<!-- agent-review head=${SHA} verdict=block -->` },
      { id: 2, user: { login: 'b' }, created_at: 't2', body: 'a discussion comment' },
      { id: 3, user: { login: 'a' }, created_at: 't3', body: `<!-- agent-review head=${SHA2} verdict=pass -->` },
    ])
    expect(parsed.map((c) => c.id)).toEqual([1, 2, 3])
    expect(parsed[0].marker).toMatchObject({ kind: 'marker', headSha: SHA, verdict: 'block' })
    expect(parsed[0].body).toBe(`r1\n<!-- agent-review head=${SHA} verdict=block -->`)
    expect(parsed[1].marker).toEqual({ kind: 'absent' })
    expect(parsed[2].marker).toMatchObject({ kind: 'marker', headSha: SHA2, verdict: 'pass' })
  })
})

describe('OQ-68/AC-6: a verdict is read by the gate\'s rule', () => {
  it('OQ-68/AC-6: absent is reported as absent, not defaulted', () => {
    expect(parseMarkerComment('nothing here')).toEqual({ kind: 'absent' })
    expect(parseMarkerComment(undefined)).toEqual({ kind: 'absent' })
  })

  it('OQ-68/AC-6: a short sha is malformed', () => {
    expect(parseMarkerComment('<!-- agent-review head=abc123 verdict=pass -->')).toMatchObject({
      kind: 'malformed',
      malformed: [{ reason: 'bad-head-sha' }],
    })
  })

  it('OQ-68/AC-6: an unrecognised verdict is malformed, not defaulted', () => {
    expect(parseMarkerComment(`<!-- agent-review head=${SHA} verdict=approve -->`)).toMatchObject({
      kind: 'malformed',
      malformed: [{ reason: 'unrecognised-verdict' }],
    })
  })

  it('OQ-68/AC-6: an unparseable marker is malformed', () => {
    expect(parseMarkerComment('<!-- agent-review verdict=pass -->')).toMatchObject({
      kind: 'malformed',
      malformed: [{ reason: 'unparseable-marker' }],
    })
  })

  it('OQ-68/AC-6: a marker split across lines is not a verdict, as the gate finds none', () => {
    for (const body of [
      `<!-- agent-review\nhead=${SHA}\nverdict=pass -->`,
      `<!-- agent-review head=${SHA}\nverdict=pass -->`,
      `<!-- agent-review head=${SHA} verdict=pass\n-->`,
    ]) {
      expect(body).not.toMatch(WORKFLOW_MARKER_RE_LINEWISE)
      expect(parseMarkerComment(body)).toMatchObject({
        kind: 'malformed',
        malformed: [{ reason: 'unparseable-marker' }],
      })
    }
  })

  it('OQ-68/AC-6: a quoted malformed marker before a real one does not hide the real verdict', () => {
    // The shape of the runner's round-1 comment on #133: `\\n` in the template literals below is a literal backslash-n.
    const quoted = `<!-- agent-review\\nhead=${SHA}\\nverdict=pass -->`
    const real = `<!-- agent-review head=${SHA2} verdict=pass-with-observations -->`
    const body = `Findings. The marker ${quoted} was malformed.\n\n${real}`
    expect(body).toMatch(WORKFLOW_MARKER_RE_LINEWISE)
    expect(parseMarkerComment(body)).toMatchObject({
      kind: 'marker',
      headSha: SHA2,
      verdict: 'pass-with-observations',
      malformed: [{ reason: 'unparseable-marker', raw: quoted }],
    })
  })

  it('OQ-68/AC-6: the last well-formed marker wins, and a malformed one after it does not replace it', () => {
    const body =
      `<!-- agent-review head=${SHA} verdict=block -->\n<!-- agent-review head=${SHA2} verdict=pass -->\n` +
      `<!-- agent-review head=${SHA} verdict=nope -->`
    expect(parseMarkerComment(body)).toMatchObject({
      kind: 'marker',
      headSha: SHA2,
      verdict: 'pass',
      malformed: [{ reason: 'unrecognised-verdict' }],
    })
  })
})

describe('OQ-68/AC-7: module surface', () => {
  it('OQ-68/AC-7: exports exactly the GitHub operations and their pure helpers', () => {
    expect(Object.keys(github).sort()).toEqual(
      [
        'WRITABLE_VERDICTS',
        'addReviewBlocked',
        'assertAllowedRequest',
        'buildAddReviewBlocked',
        'buildConvertPullRequestToDraft',
        'buildCreateIssue',
        'buildCreatePullRequest',
        'buildGetIssue',
        'buildGetPullRequestLabels',
        'buildGetPullRequestState',
        'buildListComments',
        'buildListIssueEvents',
        'buildListIssuesByLabels',
        'buildListOpenPullRequests',
        'buildListPullRequestsForHead',
        'buildPostComment',
        'buildReplacePullRequest',
        'buildReplacePullRequestBody',
        'composeMarkerComment',
        'convertPullRequestToDraft',
        'createContext',
        'createIssue',
        'createPullRequest',
        'getPullRequestLabels',
        'getPullRequestState',
        'getIssue',
        'ghAuthToken',
        'listIssuesByLabels',
        'listOpenPullRequests',
        'listOpenPullRequestsForHead',
        'listPullRequestComments',
        'listReviewBlockedRemovals',
        'parseComments',
        'parseIssue',
        'parseIssues',
        'parseLabels',
        'parseMarkerComment',
        'parseOpenPullRequests',
        'parsePullRequestState',
        'parsePullRequests',
        'postComment',
        'replacePullRequest',
        'replacePullRequestBody',
      ].sort(),
    )
  })

  it('OQ-68/AC-7: imports nothing from the loop modules and exposes no spawn, prompt, story or workflow call', async () => {
    const source = await readFile(path.join(here, 'github.mjs'), 'utf8')
    expect(source).not.toMatch(/from '\.\/(spawn|invocation|dispatch|queue|render|outcome)\.mjs'/)
    for (const name of Object.keys(github)) {
      expect(name).not.toMatch(/spawn|prompt|render|story|stories|dispatch|workflow|status|label(?!s)|round/i)
    }
  })
})

describe('OQ-112/AC-1: three more operations', () => {
  it('OQ-112/AC-1: lists open pull requests for a head branch', async () => {
    expect(buildListPullRequestsForHead(REPO, 'story/OQ-1-x')).toEqual({
      method: 'GET',
      url: `https://api.github.com/repos/${REPO}/pulls?head=luplows%3Astory%2FOQ-1-x&state=open`,
    })
    const fetch = fakeFetch([{ json: [{ number: 9, head: { ref: 'story/OQ-1-x' } }] }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    expect(await listOpenPullRequestsForHead(ctx, 'story/OQ-1-x')).toEqual([{ number: 9, headRef: 'story/OQ-1-x' }])
  })

  it('OQ-112/AC-1: lists open issues by labels, paging until a short one', async () => {
    expect(buildListIssuesByLabels(REPO, ['loop-stuck'], 2)).toEqual({
      method: 'GET',
      url: `https://api.github.com/repos/${REPO}/issues?labels=loop-stuck&state=open&per_page=100&page=2`,
    })
    expect(() => buildListIssuesByLabels(REPO, [])).toThrow(/labels/)
    expect(() => buildListIssuesByLabels(REPO, [1])).toThrow(/labels/)

    const full = Array.from({ length: 100 }, (_, i) => ({ number: i, title: `Loop: OQ-${i} is stuck` }))
    const fetch = fakeFetch([{ json: full }, { json: [{ number: 100, title: 'Loop: OQ-100 is stuck' }] }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    const issues = await listIssuesByLabels(ctx, ['loop-stuck'])
    expect(issues).toHaveLength(101)
    expect(fetch.calls[1].url).toContain('page=2')
  })

  it('OQ-112/AC-1: creates an issue with a title, a body and labels', async () => {
    expect(buildCreateIssue(REPO, { title: 'Loop: OQ-1 is stuck', body: 'b', labels: ['loop-stuck'] })).toEqual({
      method: 'POST',
      url: `https://api.github.com/repos/${REPO}/issues`,
      body: { title: 'Loop: OQ-1 is stuck', body: 'b', labels: ['loop-stuck'] },
    })
    expect(() => buildCreateIssue(REPO, { title: 't', body: 'b', labels: 'loop-stuck' })).toThrow(/labels/)
    const fetch = fakeFetch([{ json: { number: 42, html_url: 'https://x/issues/42' } }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    expect(await createIssue(ctx, { title: 't', body: 'b', labels: ['loop-stuck'] })).toEqual({
      number: 42,
      url: 'https://x/issues/42',
    })
  })

  it('OQ-112/AC-1: a non-matching head or labels value is refused before the network', async () => {
    const fetch = fakeFetch([{ json: {} }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    const base = `https://api.github.com/repos/${REPO}`
    const refused = [
      { method: 'GET', url: `${base}/pulls?head=x&state=closed` },
      { method: 'GET', url: `${base}/pulls?head=x&state=open&extra=1` },
      { method: 'GET', url: `${base}/issues?labels=x&state=open&per_page=50&page=1` },
      { method: 'POST', url: `${base}/issues`, body: { title: 't', body: 'b', labels: ['x'], assignee: 'nope' } },
    ]
    for (const request of refused) await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(fetch.calls).toHaveLength(0)
  })
})

describe('ST-19/AC-4: getting one issue by number', () => {
  it('ST-19/AC-4: builds a GET of /issues/<n>, and reads the issue through the context', async () => {
    expect(buildGetIssue(REPO, 12)).toEqual({
      method: 'GET',
      url: `https://api.github.com/repos/${REPO}/issues/12`,
    })
    expect(() => buildGetIssue(REPO, 0)).toThrow(/positive integer/)
    const fetch = fakeFetch([
      { json: { number: 12, title: 'T', body: null } },
      { json: { number: 13, title: 'P', body: 'B', pull_request: { url: 'x' } } },
    ])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    expect(await getIssue(ctx, 12)).toEqual({ number: 12, title: 'T', body: '', isPullRequest: false })
    expect(await getIssue(ctx, 13)).toMatchObject({ number: 13, isPullRequest: true })
    expect(fetch.calls.map((c) => c.init.method)).toEqual(['GET', 'GET'])
  })

  it('ST-19/AC-4: the allowlist admits the read and still refuses any other new request', async () => {
    const fetch = fakeFetch([{ json: {} }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    const base = `https://api.github.com/repos/${REPO}`
    expect(() => github.assertAllowedRequest(REPO, buildGetIssue(REPO, 12))).not.toThrow()
    const refused = [
      { method: 'PATCH', url: `${base}/issues/12`, body: { state: 'closed' } },
      { method: 'DELETE', url: `${base}/issues/12` },
      { method: 'PUT', url: `${base}/issues/12` },
      { method: 'GET', url: `${base}/issues/12`, body: { x: 1 } },
      { method: 'GET', url: `${base}/issues/0` },
      { method: 'GET', url: `${base}/issues/12/events` },
      { method: 'GET', url: `${base}/issues/abc` },
      { method: 'GET', url: `${base}/issues/12?x=1` },
      { method: 'GET', url: `https://api.github.com/repos/other/repo/issues/12` },
    ]
    for (const request of refused) await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(fetch.calls).toHaveLength(0)
  })
})

describe('ST-114/AC-3: adding review-blocked', () => {
  const ctxWith = (responses) => {
    const fetch = fakeFetch(responses)
    return { fetch, ctx: createContext({ repo: REPO, fetch, getToken: async () => 't' }) }
  }
  const base = `https://api.github.com/repos/${REPO}`

  it('ST-114/AC-3: review-blocked is the one label that can be added, and none can be removed', async () => {
    const { fetch, ctx } = ctxWith([{ json: [] }])
    await addReviewBlocked(ctx, 7)
    expect(fetch.calls).toHaveLength(1)
    expect(fetch.calls[0].url).toBe(`${base}/issues/7/labels`)
    expect(fetch.calls[0].init.method).toBe('POST')
    expect(JSON.parse(fetch.calls[0].init.body)).toEqual({ labels: ['review-blocked'] })
    const refused = [
      { method: 'POST', url: `${base}/issues/7/labels`, body: { labels: ['other'] } },
      { method: 'POST', url: `${base}/issues/7/labels`, body: { labels: ['review-blocked', 'other'] } },
      { method: 'POST', url: `${base}/issues/7/labels` },
      { method: 'PUT', url: `${base}/issues/7/labels`, body: { labels: ['review-blocked'] } },
      { method: 'DELETE', url: `${base}/issues/7/labels/review-blocked` },
    ]
    for (const request of refused) await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(fetch.calls).toHaveLength(1)
  })
})

describe('OQ-116/AC-2: every builder is in allBuiltRequests', () => {
  it('OQ-116/AC-2: every build* export is a key in allBuiltRequests, except the GraphQL one', () => {
    // buildConvertPullRequestToDraft is the one GraphQL request; OQ-87/AC-2's own
    // tests cover its shape and allowlist entry, so it is excluded here.
    const excluded = ['buildConvertPullRequestToDraft']
    const builders = Object.keys(github).filter((name) => name.startsWith('build'))
    const covered = Object.keys(allBuiltRequests())
    for (const name of builders) {
      if (excluded.includes(name)) continue
      expect(covered).toContain(name)
    }
  })
})

describe('OQ-116/AC-3: buildListOpenPullRequests', () => {
  it('OQ-116/AC-3: builds the GET for an explicit base and page', () => {
    expect(buildListOpenPullRequests(REPO, { base: 'main', page: 2 })).toEqual({
      method: 'GET',
      url: `https://api.github.com/repos/${REPO}/pulls?base=main&state=open&per_page=100&page=2`,
    })
  })

  it('OQ-116/AC-3: defaults to base=main and page=1', () => {
    expect(buildListOpenPullRequests(REPO)).toEqual({
      method: 'GET',
      url: `https://api.github.com/repos/${REPO}/pulls?base=main&state=open&per_page=100&page=1`,
    })
    expect(buildListOpenPullRequests(REPO, {})).toEqual(buildListOpenPullRequests(REPO))
  })

  it('OQ-116/AC-3: a non-string base throws', () => {
    expect(() => buildListOpenPullRequests(REPO, { base: 7 })).toThrow(/base must be a string/)
  })

  it('OQ-116/AC-3: an empty base builds base=&, which send refuses before any network call', async () => {
    const request = buildListOpenPullRequests(REPO, { base: '' })
    expect(request.url).toBe(`https://api.github.com/repos/${REPO}/pulls?base=&state=open&per_page=100&page=1`)
    const fetch = fakeFetch([{ json: {} }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(fetch.calls).toHaveLength(0)
  })
})

describe('OQ-116/AC-4: the response side of listing open pull requests', () => {
  it('OQ-116/AC-4: parseOpenPullRequests reduces to number, headRef, headSha, draft and authorAssociation', () => {
    const json = [
      { number: 1, head: { ref: 'story/a', sha: SHA }, draft: true, author_association: 'OWNER' },
      { number: 2, draft: false },
    ]
    expect(parseOpenPullRequests(json)).toEqual([
      { number: 1, headRef: 'story/a', headSha: SHA, draft: true, authorAssociation: 'OWNER' },
      { number: 2, headRef: null, headSha: null, draft: false, authorAssociation: null },
    ])
  })

  it('OQ-116/AC-4: draft is true only when the response draft is exactly true', () => {
    expect(parseOpenPullRequests([{ number: 1, draft: 'true' }])[0].draft).toBe(false)
    expect(parseOpenPullRequests([{ number: 1 }])[0].draft).toBe(false)
    expect(parseOpenPullRequests([{ number: 1, draft: true }])[0].draft).toBe(true)
  })

  it('OQ-116/AC-4: listOpenPullRequests reads a page of 100, then the next, stopping after a short page', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ number: i, head: { ref: `r${i}`, sha: SHA } }))
    const short = [{ number: 100, head: { ref: 'r100', sha: SHA2 } }]
    const fetch = fakeFetch([{ json: full }, { json: short }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    const prs = await listOpenPullRequests(ctx, { base: 'main' })
    expect(prs.map((pr) => pr.number)).toEqual(Array.from({ length: 101 }, (_, i) => i))
    expect(fetch.calls).toHaveLength(2)
    expect(fetch.calls[0].url).toContain('page=1')
    expect(fetch.calls[1].url).toContain('page=2')
  })
})

const GRAPHQL = 'https://api.github.com/graphql'
const NODE_ID = 'PR_kwDOAbc123'

describe('OQ-87/AC-1: converting a pull request to a draft', () => {
  const ctxWith = (responses) => {
    const fetch = fakeFetch(responses)
    return { fetch, ctx: createContext({ repo: REPO, fetch, getToken: async () => 't' }) }
  }

  it('OQ-87/AC-1: a ready pull request is read, then converted with its node id', async () => {
    const { fetch, ctx } = ctxWith([
      { json: { number: 7, draft: false, node_id: NODE_ID, head: { sha: SHA } } },
      { json: { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } } },
    ])
    expect(await convertPullRequestToDraft(ctx, 7)).toEqual({ draft: true, alreadyDraft: false })
    expect(fetch.calls).toHaveLength(2)
    expect(fetch.calls[0].url).toBe(`https://api.github.com/repos/${REPO}/pulls/7`)
    expect(fetch.calls[0].init.method).toBe('GET')
    expect(fetch.calls[1].url).toBe(GRAPHQL)
    expect(JSON.parse(fetch.calls[1].init.body).variables).toEqual({ pullRequestId: NODE_ID })
  })

  it('OQ-87/AC-1: a pull request already a draft sends nothing more and says so', async () => {
    const { fetch, ctx } = ctxWith([{ json: { number: 7, draft: true, node_id: NODE_ID } }])
    expect(await convertPullRequestToDraft(ctx, 7)).toEqual({ draft: true, alreadyDraft: true })
    expect(fetch.calls).toHaveLength(1)
  })

  it('OQ-87/AC-1: a GraphQL error response throws, and a missing draft state is not taken as success', async () => {
    const errored = ctxWith([
      { json: { draft: false, node_id: NODE_ID } },
      { json: { errors: [{ message: 'Resource not accessible' }] } },
    ])
    await expect(convertPullRequestToDraft(errored.ctx, 7)).rejects.toThrow(/Resource not accessible/)
    const empty = ctxWith([{ json: { draft: false, node_id: NODE_ID } }, { json: { data: null } }])
    await expect(convertPullRequestToDraft(empty.ctx, 7)).rejects.toThrow(/unexpected response/)
  })
})

describe('OQ-87/AC-2: exactly one GraphQL request is allowed', () => {
  const allowed = () => buildConvertPullRequestToDraft(NODE_ID)
  const refuse = async (request) => {
    const fetch = fakeFetch([{ json: {} }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    await expect(ctx.send(request)).rejects.toThrow(/refusing/)
    expect(fetch.calls).toHaveLength(0)
  }

  it('OQ-87/AC-2: the one mutation, with only the node id, is admitted', async () => {
    const fetch = fakeFetch([{ json: {} }])
    const ctx = createContext({ repo: REPO, fetch, getToken: async () => 't' })
    expect(allowed().url).toBe(GRAPHQL)
    await ctx.send(allowed())
    expect(fetch.calls).toHaveLength(1)
  })

  it('OQ-87/AC-2: markPullRequestReadyForReview and mergePullRequest are refused before the network', async () => {
    for (const name of ['markPullRequestReadyForReview', 'mergePullRequest']) {
      await refuse({
        method: 'POST',
        url: GRAPHQL,
        body: {
          query: `mutation($pullRequestId: ID!) { ${name}(input: { pullRequestId: $pullRequestId }) { pullRequest { isDraft } } }`,
          variables: { pullRequestId: NODE_ID },
        },
      })
    }
  })

  it('OQ-87/AC-2: any GraphQL query is refused before the network', async () => {
    await refuse({ method: 'POST', url: GRAPHQL, body: { query: '{ viewer { login } }', variables: { pullRequestId: NODE_ID } } })
    await refuse({ method: 'POST', url: GRAPHQL, body: { query: '{ viewer { login } }' } })
  })

  it('OQ-87/AC-2: a changed mutation text, an extra variable, an extra body key or a non-string id is refused', async () => {
    const base = allowed()
    await refuse({ ...base, body: { ...base.body, query: `${base.body.query} ` } })
    await refuse({ ...base, body: { ...base.body, variables: { pullRequestId: NODE_ID, extra: 'x' } } })
    await refuse({ ...base, body: { ...base.body, operationName: 'ConvertToDraft' } })
    await refuse({ ...base, body: { ...base.body, variables: { pullRequestId: 7 } } })
    await refuse({ ...base, body: { ...base.body, variables: {} } })
    await refuse({ ...base, body: { query: base.body.query } })
  })

  it('OQ-87/AC-2: the allowed mutation sent to any other URL, or by any other method, is refused', async () => {
    const base = allowed()
    await refuse({ ...base, url: `${GRAPHQL}?x=1` })
    await refuse({ ...base, url: 'https://evil.example/graphql' })
    await refuse({ ...base, url: `https://api.github.com/repos/${REPO}/graphql` })
    await refuse({ ...base, url: `https://api.github.com/repos/${REPO}/pulls/7` })
    await refuse({ ...base, method: 'GET' })
  })
})
