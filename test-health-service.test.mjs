import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { createTestHealthService, healthActionSnapshot } from './test-health-service.mjs';
const repo = 'org/dev',
  secret = 'test-secret-'.repeat(4);
const run = {
  repo,
  runId: 2,
  attempt: 1,
  sha: 'a'.repeat(40),
  workflow: 'CI',
  event: 'push',
  conclusion: 'success',
  completedAt: '2026-12-24T00:00:00Z',
  coverageScope: 'application',
  reportKind: 'junit',
  environment: { os: 'mac' },
  tests: [
    {
      id: 'testFoo',
      durationSeconds: 9,
      health: {
        status: 'unhealthy',
        actionable: true,
        regression: true,
        reason: 'regressed',
        baselineMedianSeconds: 3,
        baselineSamples: 10,
      },
    },
    { id: 'testBar', durationSeconds: 1, health: { status: 'healthy' } },
  ],
};
const previous = { ...run, runId: 1, sha: 'b'.repeat(40), completedAt: '2026-12-23T00:00:00Z' };
const store = {
  summary: () => ({
    warnings: [],
    alerts: [{ id: 'duration-alert', message: 'Duration regressed', runId: 2, attempt: 1 }],
    latest: run,
  }),
  detail: (r, id) => (r === repo ? (id === 2 ? run : id === 1 ? previous : null) : null),
  runs: () => ({ items: [run, previous] }),
};
test('test health actions derive scope and evidence on server, not supplied user text', () => {
  const input = { repo, scope: 'main', period: 'day', runId: 2, attempt: 1 };
  const fix = healthActionSnapshot(store, {
    ...input,
    kind: 'fix-test',
    testId: 'testFoo',
    reason: 'untrusted',
  });
  assert.equal(fix.selectedTest.reason, 'regressed');
  assert.equal(fix.run.sha, run.sha);
  assert.equal(fix.baseline.length, 1);
  assert.throws(
    () => healthActionSnapshot(store, { ...input, kind: 'fix-test', testId: 'testBar' }),
    /unhealthy/,
  );
  assert.throws(
    () => healthActionSnapshot(store, { ...input, kind: 'investigate-tests', warningId: 'invented' }),
    /trend changed/,
  );
  assert.equal(
    healthActionSnapshot(store, { ...input, kind: 'investigate-tests', warningId: 'duration-alert' }).warning,
    'Duration regressed',
  );
});
test('sync reads authorized history, persists subscriptions, validates webhook repository identity and catches up', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'health-service-'));
  let now = Date.parse('2026-12-24T00:00:00Z'),
    syncs = 0,
    ingests = 0;
  const mock = {
    backfill: async () => {
      syncs++;
    },
    ingestRun: async (r, id, o) => {
      assert.deepEqual([r, id, o.attempt], [repo, 2, 1]);
      ingests++;
    },
  };
  try {
    const options = {
      store: mock,
      readRepository: async (r) => ({ id: r === repo ? 17 : 18, permissions: { pull: r === repo } }),
      webhookSecret: secret,
      clock: () => now,
    };
    const svc = createTestHealthService(dir, options);
    await assert.rejects(svc.startSync('org/readonly'), /access/);
    await svc.startSync(repo);
    await new Promise((r) => setImmediate(r));
    assert.equal(svc.syncStatus(repo).state, 'complete');
    assert.equal(syncs, 1);
    const resumed = createTestHealthService(dir, options);
    assert.deepEqual(resumed.watchedRepos(), [repo]);
    const raw = Buffer.from(
      JSON.stringify({
        action: 'completed',
        repository: { id: 17, full_name: repo },
        workflow_run: { id: 2, run_attempt: 1, status: 'completed' },
      }),
    );
    const headers = {
      'x-github-event': 'workflow_run',
      'x-github-delivery': 'abc',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'),
    };
    assert.equal(resumed.webhook.receive(headers, raw).queued, true);
    await resumed.tick();
    assert.equal(ingests, 1);
    assert.equal(syncs, 1);
    now += 6 * 60_000;
    await resumed.tick();
    assert.equal(syncs, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expensive-only cases may be optimized with prior evidence but cannot trigger a run investigation', () => {
  const expense = {
    ...run,
    tests: [
      {
        id: 'testFoo',
        durationSeconds: 9,
        health: {
          status: 'unhealthy',
          expensive: true,
          regression: false,
          actionable: true,
          reason: 'Top p95',
          baselineSamples: 1,
          hypotheticalSeconds: 0.9,
        },
      },
    ],
  };
  const scoped = {
    summary: () => ({ alerts: [] }),
    detail: (r, id) => (r === repo ? (id === 2 ? expense : id === 1 ? previous : null) : null),
    runs: () => ({ items: [expense, previous] }),
  };
  const input = { repo, scope: 'all', period: 'day', lane: 'suite', runId: 2, attempt: 1 };
  assert.throws(() => healthActionSnapshot(scoped, { ...input, kind: 'investigate-tests' }), /No actionable/);
  assert.equal(
    healthActionSnapshot(scoped, { ...input, kind: 'fix-test', testId: 'testFoo' }).selectedTest.id,
    'testFoo',
  );
  assert.throws(
    () => healthActionSnapshot(scoped, { ...input, lane: 'checks', kind: 'fix-test', testId: 'testFoo' }),
    /no longer available/,
  );
  expense.tests[0].health.actionable = false;
  expense.tests[0].health.actionReason = 'No prior comparable run.';
  assert.throws(
    () => healthActionSnapshot(scoped, { ...input, kind: 'fix-test', testId: 'testFoo' }),
    /No prior comparable run/,
  );
});

test('suite investigation snapshots only the selected parser group and exact verified baseline attempts', () => {
  const cases = [
    { id: 'ClassA/test', kind: 'ClassA', durationSeconds: 9, outcome: 'Passed' },
    { id: 'ClassB/other', kind: 'ClassB', durationSeconds: 100, outcome: 'Passed' },
  ];
  const now = {
    ...run,
    tests: cases,
    suites: [
      {
        id: 'ClassA',
        status: 'unhealthy',
        actionable: true,
        reason: 'Measured suite work',
        baselineRuns: [{ runId: 1, attempt: 1 }],
      },
    ],
  };
  const prior = { ...previous, tests: cases };
  const local = {
    ...store,
    detail: (r, id) => (r === repo ? (id === 2 ? now : id === 1 ? prior : null) : null),
  };
  const input = { repo, kind: 'investigate-tests', scope: 'all', runId: 2, attempt: 1, suiteId: 'ClassA' };
  const output = healthActionSnapshot(local, input);
  assert.equal(output.selectedSuite.id, 'ClassA');
  assert.equal(output.baseline.length, 1);
  assert.deepEqual(
    output.run.tests.map((t) => t.id),
    ['ClassA/test'],
  );
  assert.deepEqual(
    output.baseline[0].tests.map((t) => t.id),
    ['ClassA/test'],
  );
  assert.throws(() => healthActionSnapshot(local, { ...input, suiteId: 'ClassB' }), /actionable/);
  assert.throws(() => healthActionSnapshot(local, { ...input, testId: 'ClassA/test' }), /Choose one suite/);
  now.suites[0].actionable = false;
  now.suites[0].actionReason = 'Matching inventory unavailable';
  assert.throws(() => healthActionSnapshot(local, input), /Matching inventory unavailable/);
});
