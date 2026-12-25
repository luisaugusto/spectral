import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubError, labelWriter, disableAutoMerge } from './github.mjs';

const err = (status) => Object.assign(Error('gh: Validation Failed (HTTP ' + status + ')'), { status });
test('existing GitHub labels are reused after a Spectral restart', async () => {
  const calls = [];
  const label = labelWriter(
    async (path) => calls.push(['get', path]),
    null,
    async (path, method, data) => calls.push([method, path, data]),
  );
  await label('org/repo', 135, 'Fixing Conflicts', true);
  await label('org/repo', 135, 'Fixing Conflicts', true);
  assert.deepEqual(calls, [
    ['get', 'repos/org/repo/labels/Fixing%20Conflicts'],
    ['POST', 'repos/org/repo/issues/135/labels', { 'labels[]': 'Fixing Conflicts' }],
    ['POST', 'repos/org/repo/issues/135/labels', { 'labels[]': 'Fixing Conflicts' }],
  ]);
});
test('a 422 while creating a label is accepted only if the label now exists', async () => {
  for (const present of [true, false]) {
    let reads = 0,
      attaches = 0;
    const label = labelWriter(
      async () => {
        if (++reads === 1 || !present) throw err(404);
        return { name: 'Fixing Conflicts' };
      },
      null,
      async (path) => {
        if (path === 'repos/org/repo/labels') throw err(422);
        attaches++;
      },
    );
    if (present) await label('org/repo', 135, 'Fixing Conflicts', true);
    else await assert.rejects(label('org/repo', 135, 'Fixing Conflicts', true), { status: 422 });
    assert.equal(reads, 2);
    assert.equal(attaches, Number(present));
  }
});
test('GitHub errors keep safe structured validation codes', () => {
  const e = githubError({
    stderr: 'gh: Validation Failed (HTTP 422)',
    stdout: JSON.stringify({
      errors: [{ resource: 'Label', field: 'name', code: 'already_exists', message: 'do not echo values' }],
    }),
  });
  assert.equal(e.status, 422);
  assert.match(e.message, /Label name already_exists/);
  assert.doesNotMatch(e.message, /do not echo/);
});

test('disable auto-merge uses only the standalone GitHub mutation', async () => {
  const request = async (query, vars) => {
    assert.match(query, /disablePullRequestAutoMerge/);
    assert.doesNotMatch(query, /dequeuePullRequest|mergePullRequest/);
    assert.deepEqual(vars, { id: 'PR_test' });
    return { disablePullRequestAutoMerge: { pullRequest: { id: 'PR_test', autoMergeRequest: null } } };
  };
  await disableAutoMerge('PR_test', request);
  await assert.rejects(
    disableAutoMerge('PR_test', async () => ({})),
    /did not confirm/,
  );
});

test('closed issue lookup requests only the ten most recently updated issues, preserving card fields', async () => {
  const { recentClosedIssues } = await import('./github.mjs');
  const found = await recentClosedIssues('org/project', async (query, vars) => {
    assert.deepEqual(vars, { o: 'org', r: 'project', limit: 10 });
    assert.match(query, /states:\[CLOSED\]/);
    assert.match(query, /UPDATED_AT,direction:DESC/);
    return {
      repository: {
        issues: {
          nodes: [
            {
              number: 7,
              title: 'Done',
              stateReason: 'COMPLETED',
              updatedAt: '2026-12-15',
              issueType: { name: 'Task' },
              labels: { nodes: [{ name: 'ci', color: '000000' }] },
            },
          ],
        },
      },
    };
  });
  assert.deepEqual(
    found.map((x) => [x.number, x.state, x.updatedAt, x.reason, x.type, x.labels[0].name]),
    [[7, 'closed', '2026-12-15', 'completed', 'Task', 'ci']],
  );
});

test('auto-merge during a repair uses the standalone mutation pinned to the current head', async () => {
  const { enableAutoMergeOnly } = await import('./github.mjs');
  const head = 'a'.repeat(40);
  await enableAutoMergeOnly('PR_test', head, null, async (query, vars) => {
    assert.match(query, /enablePullRequestAutoMerge/);
    assert.match(query, /expectedHeadOid:\$head/);
    assert.doesNotMatch(query, /mergePullRequest|enqueuePullRequest|mergeMethod/);
    assert.deepEqual(vars, { id: 'PR_test', head });
    return {
      enablePullRequestAutoMerge: { pullRequest: { id: 'PR_test', autoMergeRequest: { enabledAt: 'now' } } },
    };
  });
  await assert.rejects(
    enableAutoMergeOnly('PR_test', head, 'SQUASH', async () => ({})),
    /did not confirm/,
  );
});

test('all Spectral job kinds use short, comma-free GitHub labels', async () => {
  const { JOBS, staleJobLabels } = await import('./core.mjs');
  assert.equal(JOBS['fix-all'], 'Fixing PR and Review Comments');
  for (const name of Object.values(JOBS)) {
    assert.match(name, /^[A-Za-z ]{1,40}$/);
    assert.deepEqual(staleJobLabels([{ name }], 'fix-all'), [name]);
  }
});

const rawIssue = (number, repo = 'org/project') => ({
  number,
  title: 'Issue ' + repo + ' #' + number,
  url: 'https://github.com/' + repo + '/issues/' + number,
  repository: { nameWithOwner: repo },
});
const rawPR = (
  number,
  {
    repo = 'org/project',
    state = 'OPEN',
    updatedAt = '2026-12-24T12:00:00Z',
    mergedAt = null,
    queued = false,
    queue = null,
    links = [],
    nextLinks = null,
    ...extra
  } = {},
) => ({
  id: repo + '#' + number,
  number,
  title: 'PR ' + number,
  url: 'https://github.com/' + repo + '/pull/' + number,
  repository: { nameWithOwner: repo },
  state,
  updatedAt,
  mergedAt,
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  isInMergeQueue: queued,
  isMergeQueueEnabled: true,
  mergeQueueEntry: queue,
  autoMergeRequest: null,
  headRepository: { nameWithOwner: repo },
  headRefOid: 'a'.repeat(40),
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
  closingIssuesReferences: { nodes: links, pageInfo: { hasNextPage: !!nextLinks, endCursor: nextLinks } },
  ...extra,
});
const prPage = (nodes, cursor = null) => ({
  repository: { pullRequests: { nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor } } },
});

test('open PR collection includes unlinked PRs, real queue entry, cross-repo issue identity, and subsequent pages', async () => {
  const { openPullRequests } = await import('./github.mjs');
  const calls = [];
  const result = await openPullRequests('org/project', async (query, vars) => {
    calls.push(vars);
    assert.match(query, /closingIssuesReferences/);
    if (query.includes('pullRequest(number:')) {
      assert.deepEqual(vars, { o: 'org', r: 'project', n: 12, cursor: 'issues-next' });
      return {
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: [rawIssue(5, 'other/project')],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      };
    }
    assert.match(query, /states:\[OPEN\]/);
    assert.match(query, /isInMergeQueue/);
    if (!vars.cursor)
      return prPage(
        [
          rawPR(11),
          rawPR(12, {
            queued: true,
            queue: { position: 3, state: 'AWAITING_CHECKS' },
            links: [rawIssue(5)],
            nextLinks: 'issues-next',
          }),
        ],
        'prs-next',
      );
    assert.equal(vars.cursor, 'prs-next');
    return prPage([rawPR(13)]);
  });
  assert.deepEqual(
    result.map((p) => p.number),
    [11, 12, 13],
  );
  assert.deepEqual(result[0].linkedIssues, []);
  assert.equal(result[1].queued, true);
  assert.deepEqual(result[1].queue, { position: 3, state: 'AWAITING_CHECKS' });
  assert.deepEqual(
    result[1].linkedIssues.map((i) => [i.repo, i.number]),
    [
      ['org/project', 5],
      ['other/project', 5],
    ],
  );
  assert.equal(calls.length, 3);
});

test('recent merged PRs rank by actual merge time rather than last activity, including later pages', async () => {
  const { recentMergedPullRequests } = await import('./github.mjs');
  const make = (n, mergedAt, updatedAt) => rawPR(n, { state: 'MERGED', mergedAt, updatedAt });
  const first = Array.from({ length: 12 }, (_, i) =>
    make(i + 1, '2026-11-' + String(i + 1).padStart(2, '0') + 'T01:00:00Z', '2026-12-24T11:00:00Z'),
  );
  const later = Array.from({ length: 10 }, (_, i) =>
    make(i + 21, '2026-12-' + String(i + 1).padStart(2, '0') + 'T01:00:00Z', '2026-12-20T11:00:00Z'),
  );
  const old = make(91, '2026-10-01T01:00:00Z', '2026-11-01T11:00:00Z');
  let calls = 0;
  const found = await recentMergedPullRequests('org/project', async (query, vars) => {
    calls++;
    assert.match(query, /states:\[MERGED\]/);
    assert.match(query, /UPDATED_AT,direction:DESC/);
    if (!vars.cursor) return prPage(first, 'second');
    assert.equal(vars.cursor, 'second');
    return prPage([...later, old], 'third');
  });
  assert.equal(calls, 2);
  assert.deepEqual(
    found.map((p) => p.number),
    [30, 29, 28, 27, 26, 25, 24, 23, 22, 21],
  );
});

test('board loads independent PRs and enriches both directions without joining same numbers across repositories', async () => {
  const { board, norm } = await import('./github.mjs');
  const issue = rawIssue(5),
    sameNumberOther = rawIssue(5, 'other/project');
  const linked = rawPR(11, { links: [issue, sameNumberOther] });
  const standalone = rawPR(12);
  const crossPR = rawPR(11, { repo: 'other/project' });
  const disconnected = rawPR(13);
  const event = (name, p) => ({ __typename: name, subject: { ...p, __typename: 'PullRequest' } });
  const result = await board('org/project', false, {
    request: async (query) => {
      if (query.includes('pullRequests(')) {
        return query.includes('states:[MERGED]')
          ? prPage([rawPR(8, { state: 'MERGED', mergedAt: '2026-12-23T12:00:00Z' })])
          : prPage([linked, standalone, disconnected]);
      }
      assert.match(query, /DISCONNECTED_EVENT/);
      return {
        repository: {
          issues: {
            nodes: [
              {
                number: 5,
                blockedBy: { totalCount: 0, nodes: [] },
                closedByPullRequestsReferences: { nodes: [crossPR] },
                timelineItems: {
                  nodes: [event('ConnectedEvent', disconnected), event('DisconnectedEvent', disconnected)],
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
        },
      };
    },
    list: async () => [
      { number: 5, title: issue.title, html_url: issue.url, state: 'open', labels: [] },
      { number: 12, pull_request: {}, state: 'open' },
    ],
    read: async () => ({ default_branch: 'main', allow_auto_merge: true, visibility: 'public' }),
  });
  assert.deepEqual(
    result.pullRequests.map((p) => p.number),
    [11, 12, 13],
  );
  assert.deepEqual(
    result.mergedPullRequests.map((p) => p.number),
    [8],
  );
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].repo, 'org/project');
  assert.deepEqual(
    result.issues[0].prs.map((p) => [p.repo, p.number]),
    [
      ['other/project', 11],
      ['org/project', 11],
    ],
  );
  assert.deepEqual(result.pullRequests[1].linkedIssues, []);
  assert.deepEqual(result.pullRequests[2].linkedIssues, []);
  assert.equal(norm(linked).repo, 'org/project');
});

test('close-as-done uses completed reason and requires actual GitHub confirmation', async () => {
  const { closeCompletedIssue } = await import('./github.mjs');
  const done = { number: 9, state: 'closed', state_reason: 'completed' };
  assert.deepEqual(
    await closeCompletedIssue('org/project', 9, async (path, method, value) => {
      assert.equal(path, 'repos/org/project/issues/9');
      assert.equal(method, 'PATCH');
      assert.deepEqual(value, { state: 'closed', state_reason: 'completed' });
      return done;
    }),
    done,
  );
  for (const result of [
    { ...done, state_reason: 'not_planned' },
    { ...done, number: 10 },
    { ...done, pull_request: {} },
  ])
    await assert.rejects(
      closeCompletedIssue('org/project', 9, async () => result),
      /did not confirm/,
    );
});

test('implementation eligibility and standalone job identities stay conservative', async () => {
  const { canImplementIssue, jobIssues, jobTouches, canQueue, canEnableAutoMerge } =
    await import('./core.mjs');
  const i = {
    number: 1,
    state: 'open',
    status: { name: 'Backlog' },
    blockKnown: true,
    blockers: [],
    labels: [],
    prs: [],
  };
  for (const name of ['Backlog', 'Todo', 'In progress', 'In review'])
    assert.equal(canImplementIssue({ ...i, status: { name } }), true);
  for (const change of [
    { state: 'closed' },
    { blockKnown: false },
    { blockers: [{ number: 2 }] },
    { blockers: undefined },
    { status: { name: 'Done' } },
    { prs: [{ state: 'OPEN' }] },
    { labels: [{ name: 'implementing' }] },
  ])
    assert.equal(canImplementIssue({ ...i, ...change }), false);
  assert.equal(canImplementIssue(i, true), false);
  assert.deepEqual(jobIssues({ pr: 20 }), []);
  assert.equal(jobTouches({ pr: 20 }, undefined), false);
  assert.deepEqual(jobIssues({ issue: 1, issues: [2, 3, 2, null, 0] }), [2, 3]);
  const pr = {
    state: 'OPEN',
    queued: false,
    queueEnabled: true,
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
  };
  assert.equal(canQueue(pr), true);
  for (const change of [
    { state: 'MERGED' },
    { queued: undefined },
    { queued: true },
    { queue: { position: 1 } },
    { mergeState: 'BLOCKED' },
  ])
    assert.equal(canQueue({ ...pr, ...change }), false);
  assert.equal(canEnableAutoMerge({ ...pr, mergeable: 'CONFLICTING', queued: undefined }, true), false);
});
