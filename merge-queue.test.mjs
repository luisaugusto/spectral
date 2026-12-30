import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lastMergeQueueFailure, norm, openPullRequests } from './github.mjs';
import {
  prState,
  queueAttemptKey,
  repairAction,
  canQueue,
  canEnableAutoMerge,
  prActionVersion,
} from './core.mjs';
import {
  preflightRepair,
  repairCheckJobs,
  verifyQueueCheckJob,
  verifyRepairTarget,
  diffDigest,
} from './worker.mjs';
import { sample } from './demo.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const repo = 'org/project',
  head = 'a'.repeat(40),
  group = 'b'.repeat(40),
  base = 'c'.repeat(40),
  later = 'd'.repeat(40);
const queueAdded = { __typename: 'AddedToMergeQueueEvent', id: 'added', createdAt: '2026-12-30T14:52:51Z' };
const queueRemoved = {
  __typename: 'RemovedFromMergeQueueEvent',
  id: 'removed',
  reason: 'failed_checks',
  createdAt: '2026-12-30T15:19:48Z',
  beforeCommit: { oid: group, statusCheckRollup: { state: 'FAILURE' } },
};
const source = { __typename: 'PullRequestCommit', commit: { oid: head } };
const nodes = [source, queueAdded, queueRemoved];
const queueCheck = {
  name: 'Integration suite',
  conclusion: 'FAILURE',
  status: 'COMPLETED',
  detailsUrl: 'https://github.com/org/project/actions/runs/100/job/101',
};
const prCheck = {
  name: 'PR check',
  conclusion: 'FAILURE',
  detailsUrl: 'https://github.com/org/project/actions/runs/120/job/121',
};
const raw = (overrides = {}) => ({
  id: 'PR-ID',
  number: 290,
  title: 'Release note fix',
  url: 'https://github.com/org/project/pull/290',
  state: 'OPEN',
  updatedAt: '2026-12-30T14:56:37Z',
  repository: { nameWithOwner: repo },
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  headRefName: 'feature',
  headRefOid: head,
  headRepository: { nameWithOwner: repo },
  baseRefName: 'main',
  baseRefOid: base,
  isMergeQueueEnabled: true,
  isInMergeQueue: false,
  mergeQueueEntry: null,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] },
  queueTimeline: { nodes },
  ...overrides,
});
const history = (events, overrides) => raw({ queueTimeline: { nodes: events }, ...overrides });

test('GitHub failed-check removal binds the historical merge-group SHA to the current PR revision, not PR checks', () => {
  const p = norm(raw());
  assert.equal(p.rollup, 'SUCCESS');
  assert.equal(p.queueFailure.sha, group);
  assert.equal(prState(p).failed, false);
  assert.equal(prState(p).queueFailed, true);
  assert.equal(repairAction(p), 'fix-checks');
  assert.equal(repairAction(p, 1), 'fix-checks-comments');
  assert.equal(repairAction({ ...p, mergeable: 'CONFLICTING' }, 1), 'fix-all');
  assert.equal(canQueue(p), true, 'an explicit retry remains possible');
  assert.equal(canEnableAutoMerge({ ...p, mergeState: 'BLOCKED' }, true), false);
  assert.notEqual(prActionVersion(p), prActionVersion({ ...p, queueFailure: null }));
  assert.notEqual(
    queueAttemptKey(p),
    queueAttemptKey({ ...p, queueFailure: { ...p.queueFailure, id: 'another attempt' } }),
  );
});
test('do not infer failure from cancellation, manual dequeuing, missing history, new head, changed base, or a later attempt', () => {
  for (const candidate of [
    history([source, queueAdded, { ...queueRemoved, reason: 'manual' }]),
    history([source, queueAdded, { ...queueRemoved, reason: 'cancelled' }]),
    history([queueAdded, queueRemoved]),
    history([source, queueAdded, queueRemoved, { __typename: 'PullRequestCommit', commit: { oid: later } }]),
    history(nodes, { headRefOid: later }),
    history([...nodes, { __typename: 'BaseRefChangedEvent' }]),
    history([...nodes, { ...queueAdded, id: 'later' }]),
    history([
      ...nodes,
      { ...queueAdded, id: 'later' },
      { ...queueRemoved, id: 'later removed', reason: 'manual' },
    ]),
    history(nodes, { isInMergeQueue: true, mergeQueueEntry: { state: 'AWAITING_CHECKS' } }),
    history(nodes, { isInMergeQueue: null }),
    history(nodes, { state: 'MERGED' }),
    history(nodes, { isMergeQueueEnabled: false }),
    history([source, queueAdded, { ...queueRemoved, beforeCommit: null }]),
  ])
    assert.equal(lastMergeQueueFailure(candidate), null);
  assert.equal(
    lastMergeQueueFailure(
      history([
        { __typename: 'HeadRefForcePushedEvent', afterCommit: { oid: head } },
        queueAdded,
        queueRemoved,
      ]),
    ).sha,
    group,
  );
  const passed = norm(
    history([
      source,
      queueAdded,
      { ...queueRemoved, beforeCommit: { oid: group, statusCheckRollup: { state: 'SUCCESS' } } },
    ]),
  );
  assert.equal(prState(passed).queueFailed, false);
  assert.equal(repairAction(passed), null);
  assert.equal(
    prState({ ...passed, queueFailure: { ...passed.queueFailure, rollup: 'PENDING' } }).queueFailed,
    false,
  );
});
test('open PR query batches exact group-check lookups and retains removal evidence if details unavailable', async () => {
  const calls = [];
  const other = raw({ number: 291, queueTimeline: { nodes: [] } });
  const sameGroup = raw({ number: 292 });
  const request = async (query, vars) => {
    calls.push(query);
    assert.deepEqual([vars.o, vars.r], ['org', 'project']);
    if (query.includes('pullRequests(first:')) {
      assert.match(query, /queueTimeline:timelineItems/);
      return {
        repository: {
          pullRequests: {
            nodes: [raw(), other, sameGroup],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    assert.match(query, new RegExp('object\\(oid:"' + group + '"\\)'));
    assert.equal(query.match(/object\(oid:/g).length, 1);
    return {
      repository: {
        group0: {
          oid: group,
          statusCheckRollup: {
            state: 'FAILURE',
            contexts: { nodes: [queueCheck, { name: 'OK', conclusion: 'SUCCESS' }] },
          },
        },
      },
    };
  };
  const result = await openPullRequests(repo, request);
  assert.equal(calls.length, 2);
  assert.deepEqual(result[0].queueFailure.checks, [queueCheck]);
  assert.equal(result[1].queueFailure, null);
  assert.deepEqual(result[2].queueFailure.checks, [queueCheck]);
  const missing = await openPullRequests(repo, async (query, vars) => {
    if (query.includes('pullRequests(first:')) return request(query, vars);
    throw Error('check data unavailable');
  });
  assert.equal(missing[0].queueFailure.detailsUnavailable, true);
  assert.equal(prState(missing[0]).queueFailed, true);
  const healthyCalls = [];
  await openPullRequests(repo, async (query) => {
    healthyCalls.push(query);
    return { repository: { pullRequests: { nodes: [other], pageInfo: { hasNextPage: false } } } };
  });
  assert.equal(healthyCalls.length, 1);
});
test('queue preflight refreshes an advanced base and rechecks the pinned attempt', async () => {
  const p = norm(raw());
  const queueAttempt = queueAttemptKey(p);
  let pinned = base;
  const target = () => ({
    repo,
    number: p.number,
    head,
    base: pinned,
    baseRef: p.base,
    headRef: p.head,
    queueAttempt,
  });
  const refresh = async (next) => {
    assert.equal(pinned, base);
    pinned = next;
  };
  const readers = {
    readPR: async () => p,
    readBranch: async () => ({ commit: { sha: later } }),
  };
  await preflightRepair(target, refresh, readers);
  assert.equal(pinned, later);

  pinned = base;
  await assert.rejects(
    preflightRepair(target, refresh, {
      ...readers,
      readPR: async () => (pinned === base ? p : { ...p, queueFailure: null }),
    }),
    /merge queue failure changed/,
  );
});

test('repair diagnostics prioritize the exact queue-group logs and the worker lease rejects a changed attempt', async () => {
  const p = norm(raw());
  p.queueFailure.checks = [
    queueCheck,
    { ...queueCheck, detailsUrl: 'https://github.com/other/project/actions/runs/199/job/198' },
    queueCheck,
  ];
  p.checks = [prCheck];
  assert.deepEqual(
    repairCheckJobs(p, repo).map(({ run, job, group: g }) => [run, job, g]),
    [
      ['100', '101', group],
      ['120', '121', null],
    ],
  );
  const [entry] = repairCheckJobs(p, repo);
  const read = async (path) => {
    assert.equal(path, 'repos/org/project/actions/jobs/101');
    return { id: 101, run_id: 100, head_sha: group };
  };
  assert.equal(await verifyQueueCheckJob(repo, entry, read), true);
  assert.equal(
    await verifyQueueCheckJob(repo, entry, async () => ({ id: 101, run_id: 100, head_sha: head })),
    false,
  );
  assert.equal(
    await verifyQueueCheckJob(repo, entry, async () => ({ id: 101, run_id: 999, head_sha: group })),
    false,
  );
  const target = {
    repo,
    number: p.number,
    head,
    base,
    baseRef: 'main',
    headRef: 'feature',
    queueAttempt: queueAttemptKey(p),
  };
  const readBranch = async () => ({ commit: { sha: base } });
  await verifyRepairTarget(target, { readPR: async () => p, readBranch });
  for (const changed of [
    { ...p, queueFailure: null },
    { ...p, queueFailure: { ...p.queueFailure, id: 'new-attempt' } },
    { ...p, queueFailure: { ...p.queueFailure, rollup: 'SUCCESS' } },
  ])
    await assert.rejects(
      verifyRepairTarget(target, { readPR: async () => changed, readBranch }),
      /merge queue failure changed/,
    );
  assert.notEqual(
    diffDigest({ ...target, pull: 290 }, 'patch'),
    diffDigest({ ...target, queueAttempt: 'another', pull: 290 }, 'patch'),
  );
});
test(
  'a verified queue-only repair dispatches through the board API in demo mode without renting a Mac',
  { timeout: 15000 },
  async () => {
    const port = 4539,
      origin = 'http://127.0.0.1:' + port,
      dir = mkdtempSync(tmpdir() + '/spectral-queue-test-');
    const demo = sample(),
      p = { ...norm(raw()), repo: 'demo/spectral' };
    p.queueFailure.checks = [queueCheck];
    demo.standalonePullRequests.push(p);
    writeFileSync(dir + '/state.json', JSON.stringify({ demo, jobs: [] }), { mode: 0o600 });
    const server = spawn(process.execPath, ['server.mjs'], {
      env: {
        ...process.env,
        PORT: String(port),
        SPECTRAL_DATA: dir,
        SPECTRAL_LIVE_REPOS: '',
        HOME: dir,
        NOMAC_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await Promise.race([once(server.stdout, 'data'), sleep(1000)]);
      const { token } = await (await fetch(origin + '/api/config')).json();
      const load = () => fetch(origin + '/api/board').then((r) => r.json());
      const post = (kind, queueAttempt) =>
        fetch(origin + '/api/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ repo: 'demo/spectral', pr: 290, kind, sha: head, queueAttempt }),
        });
      const before = await load();
      const card = before.pullRequests.find((row) => row.number === 290);
      assert.equal(card.rollup, 'SUCCESS');
      assert.equal(card.queueFailure.sha, group);
      assert.equal((await post('fix-checks', 'obsolete')).status, 400);
      assert.equal((await post('fix-checks', queueAttemptKey(card))).status, 200);
      assert.equal((await post('fix-checks', queueAttemptKey(card))).status, 400);
      let result;
      for (let i = 0; i < 55; i++) {
        result = await load();
        if (result.jobs.some((j) => j.pr === 290 && j.state === 'complete')) break;
        await sleep(80);
      }
      assert.ok(result.jobs.some((j) => j.pr === 290 && j.kind === 'fix-checks' && j.state === 'complete'));
      assert.equal(result.pullRequests.find((row) => row.number === 290).queueFailure, null);
      assert.equal(result.pullRequests.find((row) => row.number === 290).queued, false);
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
