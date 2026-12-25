import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectFeedback,
  loadFeedback,
  verifyFeedback,
  reviewResults,
  publishFeedback,
  feedbackDigest,
} from './review-feedback.mjs';
import { repairAction, includesChecks, includesConflicts } from './core.mjs';
import { prompt, verifyRepairTarget } from './worker.mjs';

const repo = 'owner/project',
  n = 4,
  owner = 'luis',
  link = 'https://github.com/' + repo + '/pull/' + n;
const comment = (id, login, body) => ({ id, user: { login }, body, html_url: link + '#issuecomment-' + id });
const thread = (id, login, body, extras = {}) => ({
  id,
  path: 'App.swift',
  line: 4,
  isOutdated: false,
  isResolved: false,
  viewerCanResolve: true,
  comments: { nodes: [{ id: id + '-root', author: { login }, body, url: link + '#discussion_' + id }] },
  ...extras,
});
const pick = (threads = [], discussion = [], reviews = []) =>
  selectFeedback({ repo, n, owner, threads, discussion, reviews });
test('selects owner and reviewer feedback, ignores bot chatter and resolved threads, keeps outdated open threads', () => {
  const t = [
    thread('rt1', 'claude', 'Empty values should stay empty.', { isOutdated: true }),
    thread('rt2', 'luis', 'Already fixed.', { isResolved: true }),
    thread('rt3', 'stranger', 'A suggestion'),
  ];
  const d = [
    comment(1, 'luis', 'Please preserve the old default.'),
    comment(2, 'claude[bot]', '## Code review\n\nNo issues found. Checked the diff.'),
    comment(3, 'github-actions[bot]', 'Looks like an error'),
    comment(
      4,
      'chatgpt-codex-connector[bot]',
      '<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"has_any_findings":false,"has_unresolved_findings":false}} -->\nReview complete.',
    ),
    comment(5, 'luis', 'Thanks!'),
    comment(6, 'chatgpt-codex-connector[bot]', 'The default case crashes on an empty list.'),
  ];
  const selected = pick(t, d, [
    { ...comment(7, 'luis', 'Use the existing transform.'), state: 'CHANGES_REQUESTED' },
  ]);
  assert.deepEqual(
    selected.map((c) => [c.type, c.id]),
    [
      ['thread', 'rt1'],
      ['comment', '1'],
      ['comment', '6'],
      ['review', '7'],
    ],
  );
  assert.equal(selected[0].outdated, true);
  const next = pick(
    t,
    d.map((c) => (c.id === 1 ? { ...c, body: 'Different fix.' } : c)),
  );
  assert.notEqual(next[1].key, selected[1].key);
  assert.notEqual(feedbackDigest(next), feedbackDigest(selected));
  const marker = '### Spectral review feedback\n\n<!-- spectral-handled:' + selected[1].key + ' -->';
  assert.equal(pick(t, [...d, comment(8, 'someone-else', marker)]).length, 3);
  assert.equal(pick(t, [...d, comment(8, 'luis', marker)]).length, 2);
});
test('paginates native threads and keeps partially loaded threads ineligible for auto-resolution', async () => {
  const first = thread('first', 'claude', 'Guard the empty input.'),
    last = thread('last', 'luis', 'Keep the sort stable.');
  first.comments.pageInfo = { hasNextPage: true };
  const cursors = [];
  const result = await loadFeedback(repo, n, {
    user: async () => ({ login: owner }),
    rest: async () => [],
    request: async (_q, { cursor }) => {
      cursors.push(cursor);
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: cursor ? [last] : [first],
              pageInfo: { hasNextPage: !cursor, endCursor: cursor ? null : 'next' },
            },
          },
        },
      };
    },
  });
  assert.deepEqual(cursors, [undefined, 'next']);
  assert.deepEqual(
    result.map((c) => c.canResolve),
    [false, true],
  );
});
test('one action for any combination and feedback-only repair gets focused validation', () => {
  const pending = { rollup: 'PENDING' },
    checks = { rollup: 'FAILURE' },
    conflicts = { mergeable: 'CONFLICTING' },
    both = { ...checks, ...conflicts };
  assert.deepEqual(
    [pending, checks, conflicts, both].map((p) => repairAction(p, 1)),
    ['fix-comments', 'fix-checks-comments', 'fix-conflicts-comments', 'fix-all'],
  );
  assert.equal(repairAction(both, 0), 'fix-both');
  assert.ok(includesChecks('fix-all') && includesConflicts('fix-all'));
  const selected = pick([thread('id', 'luis', 'Fix the empty input.')]);
  const work = prompt(
    { kind: 'fix-all' },
    { number: n },
    [],
    owner,
    'head',
    'base',
    {},
    '',
    '/tmp/checkout',
    false,
    selected,
  );
  assert.match(work, /Merge the pinned base first/);
  assert.match(work, /Fix the empty input/);
  assert.match(work, /needs-decision/);
});
test('does not publish work for stale feedback or fix reviews on a queued PR', async () => {
  const a = pick([thread('1', 'claude', 'Fix old behavior.')]),
    b = pick([thread('1', 'claude', 'New request.')]);
  await assert.rejects(
    verifyFeedback(repo, n, a, async () => b),
    /Nothing was pushed/,
  );
  await verifyFeedback(repo, n, a, async () => a);
  const head = 'a'.repeat(40),
    info = { repo, number: n, head, base: head, baseRef: 'main', headRef: 'work', reviewFeedback: true };
  const p = {
    state: 'OPEN',
    queued: false,
    sha: head,
    head: 'work',
    base: 'main',
    headRepo: repo,
    rollup: 'SUCCESS',
  };
  await verifyRepairTarget(info, {
    readPR: async () => p,
    readBranch: async () => ({ commit: { sha: head } }),
  });
  await assert.rejects(
    verifyRepairTarget(info, { readPR: async () => ({ ...p, queued: true }) }),
    /entered the merge queue/,
  );
});
test('publishes one summary, accounts for changes in the meantime, and resolves only verified published fixes', async () => {
  const items = pick(
    [
      thread('1', 'claude', 'Fix nil.'),
      thread('2', 'luis', 'Pick the fallback.'),
      thread('3', 'claude', 'Skips sharing.'),
      thread('4', 'claude', 'Fix the order.'),
    ],
    [comment(1, 'luis', 'Keep the accent.')],
  );
  const valid = (i, status, paths = ['App.swift']) => ({
    key: items[i].key,
    status,
    note: 'Confirmed with AppTests.',
    paths,
  });
  const rows = reviewResults(
    items,
    [
      valid(0, 'fixed'),
      valid(1, 'needs-decision'),
      valid(2, 'fixed', ['Other.swift']),
      valid(3, 'fixed'),
      valid(4, 'already-fixed', []),
    ],
    { hasChanges: true, paths: ['App.swift'], evidence: 'Passed AppTests' },
  );
  assert.deepEqual(
    rows.map((r) => r.status),
    ['fixed', 'needs-decision', 'left-open', 'fixed', 'already-fixed'],
  );
  const posts = [],
    calls = [];
  const skipped = await publishFeedback(
    { repo, pull: n, expectedHead: 'new', rows, evidence: 'Passed AppTests', commit: 'new' },
    {
      readPR: async () => ({ state: 'OPEN', queued: false, sha: 'new' }),
      load: async () => (posts.length ? items.filter((c) => c.id !== '4') : items),
      write: async (_r, _n, body) => posts.push(body),
      request: async (_query, { id }) => {
        calls.push(id);
        return { resolveReviewThread: { thread: { isResolved: true } } };
      },
    },
  );
  assert.deepEqual(calls, ['1']);
  assert.equal(skipped, 1);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /Needs your decision/);
  assert.match(posts[0], new RegExp('spectral-handled:' + items[4].key));
  assert.doesNotMatch(posts[0], new RegExp('spectral-handled:' + items[1].key));
});

test('after a push, reporting waits for GitHub to catch up and posts even if auto-merge queued the exact commit', async () => {
  const [item] = pick([thread('1', 'claude', 'Handle empty input.')]);
  const rows = [{ key: item.key, status: 'fixed', note: 'Handled in App.swift.' }];
  const responses = [
      { state: 'OPEN', sha: 'old', queued: false },
      { state: 'OPEN', sha: 'new', queued: true, queue: { position: 1 } },
    ],
    posts = [],
    waits = [];
  const pending = {
    repo,
    pull: n,
    expectedHead: 'new',
    previousHead: 'old',
    rows,
    evidence: 'Passed focused test.',
    commit: 'new',
  };
  await publishFeedback(pending, {
    readPR: async () => responses.shift(),
    pause: async (ms) => waits.push(ms),
    load: async () => [item],
    write: async (_r, _n, body) => posts.push(body),
    request: async () => assert.fail('Queued PR threads must not be resolved'),
  });
  assert.equal(waits.length, 1);
  assert.equal(posts.length, 1);
  assert.match(posts[0], /Fixed/);
  await publishFeedback(pending, {
    readPR: async () => ({ state: 'MERGED', sha: 'new', queued: false }),
    load: async () => [item],
    write: async (_r, _n, body) => posts.push(body),
    request: async () => assert.fail('Do not resolve a thread after merge'),
  });
  assert.equal(posts.length, 2);
  await assert.rejects(
    publishFeedback(pending, {
      readPR: async () => ({ state: 'OPEN', sha: 'somebody-elses-push' }),
      write: async () => assert.fail('Never report against a different commit'),
      pause: async () => assert.fail('Never wait on someone else’s branch change'),
    }),
    /did not confirm the published commit/,
  );
});

test('new PR receipts link just the unchanged owner comments backed by a published diff', async () => {
  const { issueFeedback, postIssueFeedback, publishedPRNumber } = await import('./review-feedback.mjs');
  const original = 'https://github.com/' + repo + '/issues/41#issuecomment-';
  const note = (id, login, body) => ({ id, user: { login }, body, html_url: original + id });
  const comments = [
    note(1, owner, 'Keep portrait mode.'),
    note(2, owner, 'Use the compact layout.'),
    note(3, 'claude[bot]', 'Apply this.'),
    note(4, owner, 'Thanks!'),
    note(5, owner, 'Use the native picker.'),
  ];
  const selected = issueFeedback(repo, 41, comments, owner);
  assert.deepEqual(
    selected.map((c) => c.id),
    [1, 2, 5],
  );
  const rows = reviewResults(
    selected,
    [
      { key: selected[0].key, status: 'fixed', paths: ['App.swift'], note: 'Preserved portrait mode.' },
      { key: selected[1].key, status: 'fixed', paths: ['App.swift'], note: 'Uses compact layout.' },
      {
        key: selected[2].key,
        status: 'fixed',
        paths: ['Unchanged.swift'],
        note: 'Someone said it was done.',
      },
    ],
    { hasChanges: true, paths: ['App.swift'], evidence: 'Swift checks passed' },
  );
  const posts = [];
  const params = {
    repo,
    pull: publishedPRNumber(repo, link),
    expectedHead: 'new',
    issue: 41,
    owner,
    issueRows: rows,
    commit: 'new',
  };
  await postIssueFeedback(params, {
    read: async () => comments.map((x) => (x.id === 2 ? { ...x, body: 'Updated design request.' } : x)),
    readPR: async () => ({ state: 'OPEN', queued: false, sha: 'new' }),
    write: async (_repo, _pr, body) => posts.push(body),
  });
  assert.equal(posts.length, 1);
  assert.match(posts[0], /issuecomment-1/);
  assert.doesNotMatch(posts[0], /issuecomment-(?:2|3|4|5)/);
  assert.throws(() => publishedPRNumber(repo, 'https://github.com/other/project/pull/4'));
});

test('verified GitHub Advanced Security sources contribute only actionable native CodeQL findings', async () => {
  const codeql = (id, overrides = {}) => {
    const row = thread(
      'codeql-' + id,
      'github-advanced-security',
      '## CodeQL / Incomplete multi-character sanitization\n\nThis string may still contain an unsafe token.\n\n[Show more details](https://github.com/' +
        repo +
        '/security/code-scanning/' +
        id +
        ')',
    );
    Object.assign(
      row.comments.nodes[0],
      {
        author: { login: 'github-advanced-security', __typename: 'Bot', databaseId: 62310815 },
        url: link + '#discussion_r' + id,
      },
      overrides,
    );
    return row;
  };
  const valid = codeql(9),
    second = codeql(10, {
      author: { login: 'github-advanced-security[bot]', __typename: 'Bot', databaseId: 62310815 },
    });
  const unrelated = codeql(11, {
    author: { login: 'github-actions', __typename: 'Bot', databaseId: 62310815 },
  });
  const impostor = codeql(12, {
    author: { login: 'github-advanced-security', __typename: 'User', databaseId: 62310815 },
  });
  const wrongId = codeql(13, {
    author: { login: 'github-advanced-security', __typename: 'Bot', databaseId: 42 },
  });
  const missingId = codeql(14, { author: { login: 'github-advanced-security' } });
  const noise = codeql(15, { body: 'No findings. Thanks!' });
  const differentRepo = codeql(16, {
    body: '## CodeQL / Finding\n\n[Show more details](https://github.com/other/project/security/code-scanning/16)',
  });
  const noDetails = codeql(17, { body: '## CodeQL / Please take an unrelated action' });
  const suspiciousURL = codeql(18, { url: link + '#issuecomment-18' });
  const resolved = codeql(19);
  resolved.isResolved = true;
  const generic = comment(20, 'github-advanced-security[bot]', 'CodeQL completed. Review the workflow.');
  const summary = comment(21, 'github-advanced-security[bot]', valid.comments.nodes[0].body);
  const selected = pick(
    [
      valid,
      second,
      valid,
      unrelated,
      impostor,
      wrongId,
      missingId,
      noise,
      differentRepo,
      noDetails,
      suspiciousURL,
      resolved,
    ],
    [generic, summary],
    [{ ...summary, state: 'COMMENTED' }],
  );
  assert.deepEqual(
    selected.map((x) => [x.id, x.type, x.messages[0].author]),
    [
      ['codeql-9', 'thread', 'github-advanced-security[bot]'],
      ['codeql-10', 'thread', 'github-advanced-security[bot]'],
    ],
  );
  assert.equal(selected[0].url, link + '#discussion_r9');
  assert.equal(selected[0].canResolve, true);
  assert.equal(repairAction({ rollup: 'FAILURE' }, selected.length), 'fix-checks-comments');
  assert.equal(repairAction({ rollup: 'SUCCESS' }, selected.length), 'fix-comments');
  assert.equal(feedbackDigest(selected), feedbackDigest(pick([valid, second])));
  await assert.rejects(
    verifyFeedback(repo, n, selected, async () => pick([{ ...valid, isResolved: true }, second])),
    /Nothing was pushed/,
  );
  const receipts = reviewResults(
    selected,
    [{ key: selected[0].key, status: 'fixed', paths: ['App.swift'], note: 'Claimed fix.' }],
    { hasChanges: false, paths: [], evidence: '' },
  );
  assert.equal(receipts[0].status, 'left-open', 'no verified code change means no fixed receipt');
  const posts = [],
    resolves = [];
  await publishFeedback(
    { repo, pull: n, expectedHead: 'new', rows: receipts, evidence: '', commit: null },
    {
      readPR: async () => ({ state: 'OPEN', queued: false, sha: 'new' }),
      load: async () => selected,
      write: async (_r, _n, body) => posts.push(body),
      request: async (...args) => resolves.push(args),
    },
  );
  assert.equal(posts.length, 1);
  assert.equal(resolves.length, 0, 'no automatic thread resolution without a published, verified fix');
});
test('loadFeedback fetches native bot type and ID for verified CodeQL comments', async () => {
  const body =
    '## CodeQL / Example\n\nFinding.\n\n[Show more details](https://github.com/' +
    repo +
    '/security/code-scanning/9)';
  const t = thread('codeql-9', 'github-advanced-security', body);
  Object.assign(t.comments.nodes[0], {
    author: { login: 'github-advanced-security', __typename: 'Bot', databaseId: 62310815 },
    url: link + '#discussion_r9',
  });
  let query;
  const selected = await loadFeedback(repo, n, {
    user: async () => ({ login: owner }),
    rest: async () => [],
    request: async (q) => {
      query = q;
      return {
        repository: { pullRequest: { reviewThreads: { nodes: [t], pageInfo: { hasNextPage: false } } } },
      };
    },
  });
  assert.match(query, /author\{login __typename \.\.\. on Bot \{databaseId\}\}/);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].messages[0].author, 'github-advanced-security[bot]');
});

test('Claude discussion feedback requires a successful workflow receipt for the exact PR, comment and body', async () => {
  const { createHash } = await import('node:crypto');
  const header = '### Claude review · ' + 'a'.repeat(40) + '\n\n<!-- claude-run:123 -->\n';
  const finding = {
    ...comment(91, 'github-actions[bot]', header + 'Check empty arrays.'),
    user: { login: 'github-actions[bot]', type: 'Bot' },
  };
  const receipt = (c) => 'Claude receipt 4/' + c.id + '/' + createHash('sha256').update(c.body).digest('hex');
  const run = {
    event: 'pull_request_target',
    path: '.github/workflows/claude-code-review.yml',
    repository: { full_name: repo },
    conclusion: 'success',
  };
  const load = (c = finding, metadata = run, name = receipt(finding)) =>
    loadFeedback(repo, n, {
      user: async (path) => {
        if (path === 'user') return { login: owner };
        if (path === 'repos/' + repo + '/actions/runs/123') return metadata;
        if (path === 'repos/' + repo + '/actions/runs/123/jobs')
          return { jobs: [{ name, conclusion: 'success' }] };
        throw Error('Unavailable');
      },
      rest: async (path) => (path.includes('/issues/') ? [c] : []),
      request: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: {} } } } }),
    });
  assert.deepEqual(pick([], [finding]), []);
  const items = await load();
  assert.deepEqual(
    items.map((i) => [i.type, i.id]),
    [['comment', '91']],
  );
  assert.match(items[0].messages[0].body, /Check empty arrays/);
  assert.deepEqual(await load({ ...finding, id: 92 }), []);
  assert.deepEqual(await load({ ...finding, body: header + 'Edited.' }), []);
  assert.deepEqual(await load(finding, run, receipt(finding).replace('4/', '5/')), []);
  for (const change of [
    { event: 'pull_request' },
    { event: 'push' },
    { path: 'other.yml' },
    { conclusion: 'failure' },
    { repository: { full_name: 'other/project' } },
  ]) {
    assert.deepEqual(await load(finding, { ...run, ...change }), []);
  }
  const clean = { ...finding, body: header + 'No actionable findings.' };
  assert.deepEqual(await load(clean, run, receipt(clean)), []);
});
