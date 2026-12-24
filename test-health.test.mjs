import { healthActionSnapshot } from './test-health-service.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateRawSync } from 'node:zlib';
import {
  readReportZip,
  parseReportArchive,
  parseJUnit,
  createTestHealthStore,
  assessTests,
  assessSuites,
  costBucket,
  testHealthCohortKey,
  classifyRunLane,
} from './test-health.mjs';

const repo = 'org/project',
  sha = 'a'.repeat(40),
  iso = (n) => new Date(Date.UTC(2026, 11, 23, 12, n)).toISOString();
const crc = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
};
function zip(files, { compression = 8 } = {}) {
  const locals = [],
    central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name),
      data = Buffer.from(text),
      packed = compression === 8 ? deflateRawSync(data) : data,
      c = crc(data);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(compression, 8);
    l.writeUInt32LE(c, 14);
    l.writeUInt32LE(packed.length, 18);
    l.writeUInt32LE(data.length, 22);
    l.writeUInt16LE(n.length, 26);
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(compression, 10);
    h.writeUInt32LE(c, 16);
    h.writeUInt32LE(packed.length, 20);
    h.writeUInt32LE(data.length, 24);
    h.writeUInt16LE(n.length, 28);
    h.writeUInt32LE(offset, 42);
    locals.push(l, n, packed);
    central.push(h, n);
    offset += l.length + n.length + packed.length;
  }
  const directory = Buffer.concat(central),
    e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50);
  e.writeUInt16LE(Object.keys(files).length, 8);
  e.writeUInt16LE(Object.keys(files).length, 10);
  e.writeUInt32LE(directory.length, 12);
  e.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, e]);
}
const junit = (time = 2) =>
  `<?xml version="1.0"?><testsuites><testsuite name="suite"><testcase classname="Example" name="case &amp; one" time="${time}"/><testcase classname="Example" name="skip"><skipped/></testcase></testsuite></testsuites>`;

test('bounded ZIP reader never extracts paths and rejects unsafe, corrupted or truncated entries', () => {
  const valid = zip({ 'test-results/junit.xml': junit() });
  assert.equal(readReportZip(valid).read('test-results/junit.xml').toString(), junit());
  for (const name of ['../escape.xml', '/escape.xml', 'C:/file', 'a\\b.xml'])
    assert.throws(() => readReportZip(zip({ [name]: 'x' })), /Unsafe ZIP/);
  const corrupt = zip({ 'results.xml': junit() }, { compression: 0 });
  corrupt[30 + 'results.xml'.length] ^= 1;
  assert.throws(() => readReportZip(corrupt).read('results.xml'), /checksum/);
  assert.throws(() => readReportZip(valid.subarray(0, -1)), /directory|truncated/);
});
test('JUnit normalizes qualified IDs, escaped text, failures/skips, null unknown durations, duplicates', () => {
  const xml = `<testsuite name="suite"><testcase classname="A" name="test &amp; me" time="1"><failure>fake</failure></testcase>
 <testcase classname="A" name="test &amp; me" time="2"/><testcase name="empty"><skipped/></testcase></testsuite>`;
  const parsed = parseReportArchive(zip({ 'reports/junit.xml': xml }));
  assert.equal(parsed.kind, 'junit');
  assert.deepEqual(
    parsed.tests.map((t) => [t.id, t.durationSeconds, t.outcome, t.executions]),
    [
      ['A/test & me', 3, 'Failed', 2],
      ['suite/empty', null, 'Skipped', 1],
    ],
  );
  assert.throws(
    () =>
      parseJUnit(
        '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///secret">]><testsuite><testcase name="&e;"/></testsuite>',
      ),
    /declarations/,
  );
  assert.throws(() => parseJUnit('<testsuite><testcase name="x"/></broken>'), /Mismatched/);
});
test('Xcode reports distinguish application coverage from raw target coverage and ignore selected fallback bundle', () => {
  const nodes = {
    testNodes: [
      {
        nodeType: 'Test Suite',
        children: [
          {
            nodeType: 'Test Case',
            nodeIdentifierURL: 'test://com.apple.xcode/App/UITests/Class/testA()',
            durationInSeconds: 9,
            result: 'Passed',
          },
        ],
      },
    ],
  };
  const files = {
    'executed-tests.json': JSON.stringify(nodes),
    'summary.json': JSON.stringify({
      totalTestCount: 1,
      startTime: 1,
      finishTime: 10,
      devicesAndConfigurations: [{ device: { architecture: 'arm64', modelName: 'iPhone', osVersion: '27' } }],
    }),
    'coverage.md': 'PASS: 75/100 application lines covered (75.0000%); minimum 70.0%.',
    'coverage.json': JSON.stringify({ coveredLines: 90, executableLines: 100, lineCoverage: 0.9 }),
    'ios-timings.tsv': 'xcodebuild\t10\t0\n',
    'runtime.txt': 'iOS 27',
    'xcode-version.txt': 'Xcode 27',
    'selection-observation.json': JSON.stringify({ execution: 'full-fallback' }),
    'selected-candidate/executed-tests.json': JSON.stringify(nodes),
    'another.xml': junit(),
  };
  const report = parseReportArchive(zip(files));
  assert.equal(report.kind, 'xcode');
  assert.equal(report.tests.length, 1);
  assert.equal(report.tests[0].id, 'UITests/Class/testA');
  assert.equal(report.coverage.pct, 75);
  assert.equal(report.coverage.scope, 'application-full-denominator');
  assert.equal(report.selectionScope, 'full');
  assert.equal(report.phases[0].durationSeconds, 10);
  delete files['coverage.md'];
  assert.equal(parseReportArchive(zip(files)).coverage.scope, 'xccov-report');
});
const makeRun = (
  id,
  attempt,
  { event = 'push', branch = 'main', minute = 0, conclusion = 'success' } = {},
) => ({
  id,
  run_attempt: attempt,
  head_sha: sha,
  head_branch: branch,
  repository: { full_name: repo },
  head_repository: { full_name: repo },
  event,
  name: 'Tests',
  path: '.github/workflows/tests.yml',
  status: 'completed',
  conclusion,
  created_at: iso(minute),
  run_started_at: iso(minute),
  updated_at: iso(minute + 10),
});
const artifact = (id, name, minute, extra = {}) => ({
  id,
  name,
  created_at: iso(minute),
  expires_at: '2027-01-06T00:00:00Z',
  size_in_bytes: 200,
  ...extra,
});
const job = (id, label, start, end) => ({
  id,
  name: label === 'nomac' ? 'iOS tests' : 'Gate',
  labels: [label],
  status: 'completed',
  conclusion: 'success',
  started_at: iso(start),
  completed_at: iso(end),
});
test('exact attempt import, cost vs wall, queue identity, independent missing/expired/invalid reports, duplicate delivery', async () => {
  const dir = mkdtempSync(tmpdir() + '/spectral-health-test-');
  const calls = [];
  const runs = [
    makeRun(1, 2, { event: 'merge_group', branch: 'gh-readonly-queue/main/pr-7-' + sha, minute: 20 }),
    makeRun(2, 1, { minute: 40 }),
    makeRun(3, 1, { minute: 50 }),
    makeRun(4, 1, { minute: 60 }),
    makeRun(5, 1, { minute: 70 }),
  ];
  const client = {
    metadata: async () => ({ id: 123, full_name: repo, default_branch: 'main', visibility: 'public' }),
    listRuns: async () => ({ workflow_runs: runs }),
    getRun: async (_repo, id, { attempt }) => {
      if (id === 1 && attempt === 1)
        return makeRun(1, 1, { event: 'merge_group', branch: 'gh-readonly-queue/main/pr-7-' + sha });
      return runs.find((r) => r.id === id && r.run_attempt === attempt);
    },
    listJobs: async (_repo, id, attempt) => {
      const start = id === 1 ? (attempt === 2 ? 20 : 0) : id === 2 ? 40 : id === 3 ? 50 : id === 4 ? 60 : 70;
      return [
        job(id * 10 + attempt, 'nomac', start, start + 10),
        job(id * 100 + attempt, 'ubuntu-latest', start + 5, start + 10),
      ];
    },
    listArtifacts: async (_repo, id) =>
      id === 1
        ? [
            artifact(11, 'junit-attempt-1', 8),
            artifact(12, 'junit-attempt-2', 28),
            artifact(13, 'test-results', 12),
            artifact(14, 'junit-attempt-1', 27),
            artifact(15, 'test-results', 28, { workflow_run: { id: 999 } }),
          ]
        : id === 2
          ? [artifact(20, 'test-results', 45)]
          : id === 3
            ? [artifact(30, 'test-results', 55, { expired: true })]
            : id === 4
              ? [artifact(40, 'test-results', 65)]
              : [],
    downloadArtifact: async (_repo, id) => {
      calls.push(id);
      return id === 40 ? Buffer.from('broken') : zip({ 'junit.xml': junit() });
    },
    defaultBranchContains: async () => true,
  };
  try {
    const store = createTestHealthStore(dir, { client, now: () => Date.UTC(2026, 11, 24) });
    const result = await store.backfill(repo, { limit: 10 });
    assert.deepEqual(result.errors, []);
    assert.equal(result.imported, 6);
    assert.deepEqual(
      calls.sort((a, b) => a - b),
      [11, 12, 20, 40],
    );
    assert.equal(store.runs(repo, { scope: 'main' }).total, 4);
    assert.equal(store.runs(repo, { scope: 'queue' }).total, 2);
    assert.equal(store.runs(repo).total, 6);
    const branch = 'gh-readonly-queue/main/pr-7-' + sha;
    assert.equal(store.runs(repo, { branch }).total, 2);
    assert.equal(store.runs(repo, { branch: branch.slice(0, -1) }).total, 0);
    const branchSummary = store.summary(repo, { branch });
    assert.equal(branchSummary.counts.runs, 2);
    assert.equal(branchSummary.branches.find((b) => b.name === 'main').count, 4);
    assert.equal(branchSummary.branches.find((b) => b.name === branch).count, 2);
    const detail = store.detail(repo, 1, 2);
    assert.equal(detail.branchScope, 'queue');
    assert.equal(detail.defaultBranchContains, 'verified-ancestor');
    assert.equal(detail.durationSeconds, 600);
    assert.equal(detail.durationBasis, 'job-window');
    assert.equal(detail.runnerMinutes, 15);
    assert.equal(detail.macRunnerMinutes, 10);
    assert.equal(detail.estimatedCostUsd, 0.15);
    assert.equal(detail.costComplete, false);
    assert.equal(detail.artifacts.filter((a) => a.status === 'available').length, 1);
    assert.equal(store.detail(repo, 3, 1).reportStatus, 'expired');
    assert.equal(store.detail(repo, 4, 1).reportStatus, 'invalid');
    assert.equal(store.detail(repo, 5, 1).reportStatus, 'missing');
    const s = store.summary(repo, { scope: 'all', period: 'week', limit: 2 });
    assert.equal(s.counts.queue, 2);
    assert.equal(s.counts.main, 4);
    assert.equal(s.counts.reports, 3);
    assert.equal(s.counts.costKnown, 6);
    assert.equal(s.buckets.at(-1).runnerMinutes, 15);
    assert.equal(s.buckets.at(-1).durationSeconds, 600);
    assert.equal(s.buckets.at(-1).coveragePct, null);
    await store.ingestRun(repo, 1, { attempt: 2 });
    await store.backfill(repo, { limit: 10 });
    assert.deepEqual(calls, [11, 12, 20, 40]);
    const reloaded = createTestHealthStore(dir, { client });
    assert.equal(reloaded.runs(repo, { scope: 'all', pageSize: 2 }).total, 6);
    assert.equal(reloaded.runs(repo, { scope: 'all', pageSize: 2 }).hasMore, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function timingRun(id, n, { conclusion = 'success', workers = '1', duration = 10, executions = 1 } = {}) {
  return {
    repo,
    runId: id,
    attempt: 1,
    createdAt: iso(n),
    startedAt: iso(n),
    workflow: 'Test',
    event: 'merge_group',
    reportStatus: 'available',
    testResult: 'Passed',
    conclusion,
    reportKind: 'xcode',
    selectionScope: 'full',
    coverageScope: 'application-full-denominator',
    environment: { xcode: 'Xcode 27', runtime: 'iOS 27', workers, runnerLabels: ['nomac'] },
    tests: [
      { id: 'UITests/C/test', durationSeconds: duration, outcome: 'Passed', executions, kind: 'UITests' },
    ],
  };
}
test('relative slowdown flags use comparable prior successful attempts; no cross-worker or failure contamination', () => {
  const history = Array.from({ length: 6 }, (_, i) => timingRun(i + 1, i, { duration: 10 + i * 0.1 }));
  history.push(
    timingRun(7, 7, { duration: 200, conclusion: 'failure' }),
    timingRun(8, 8, { duration: 100, workers: '2' }),
    timingRun(9, 9, { duration: 100, executions: 2 }),
  );
  const current = timingRun(10, 10, { duration: 18 });
  let health = assessTests(current, [...history, current])[0].health;
  assert.equal(health.status, 'unhealthy');
  assert.equal(health.regression, true);
  assert.equal(health.baselineSamples, 6);
  assert.ok(health.baselineMedianSeconds < 11);
  assert.ok(health.deltaSeconds > 7);
  assert.ok(health.estimatedRecoverableSeconds > 7);
  health = assessTests(timingRun(11, 11, { duration: 12, workers: '2' }), history)[0].health;
  assert.equal(health.status, 'unknown');
  assert.equal(health.baselineSamples, 1);
  assert.notEqual(testHealthCohortKey(current), testHealthCohortKey(history[7]));
});

test('private Ledger seed validates identities; optional log span estimates runner occupancy without inventing workflow wall time', () => {
  const dir = mkdtempSync(tmpdir() + '/spectral-health-seed-');
  const baseline = {
    schema_version: 1,
    repo: 'tabletop-ledger/tabletop-ledger',
    case_columns: ['duration_seconds', 'result'],
    test_ids: ['GameJournalUITests/C/test'],
    runs: [
      {
        run: 700,
        artifact: 800,
        name: 'ledger-ios-attempt-1',
        created: iso(5),
        expires: '2027-01-06T00:00:00Z',
        sha,
        branch: 'gh-readonly-queue/main/pr-1-' + sha,
        attempt: 1,
        job: { id: 900, name: 'Full iOS suite', conclusion: 'success' },
        cases: [[10, 'Passed']],
        counts: { Passed: 1, Failed: 0, Skipped: 0 },
        test_result: 'Passed',
        environment: { xcode: 'Xcode 27', runtime: 'iOS 27' },
        phases: { xcodebuild: [10, 0] },
        application_gate: 'PASS: 80/100 application lines covered (80.0000%); minimum 70.0%.',
      },
    ],
  };
  try {
    const store = createTestHealthStore(dir, { now: () => Date.UTC(2026, 11, 24) });
    assert.equal(store.importLedgerBaseline(baseline).imported, 1);
    assert.equal(store.importLedgerBaseline(baseline).skipped, 1);
    baseline.runs[0].job = {
      ...baseline.runs[0].job,
      logged_start: iso(0),
      logged_end: iso(10),
      duration_basis: 'timestamped job logs (runner occupancy proxy)',
    };
    assert.equal(store.importLedgerBaseline(baseline).enriched, 1);
    const d = store.detail(baseline.repo, 700, 1);
    assert.equal(d.durationSeconds, null);
    assert.equal(d.runnerMinutes, 10);
    assert.equal(d.estimatedCostUsd, 0.15);
    assert.match(d.costBasis, /proxy/);
    assert.equal(d.coveragePct, 80);
    assert.equal(d.branchScope, 'queue');
    assert.equal(d.defaultBranchContains, 'unverified');
    assert.equal(store.runs(baseline.repo, { scope: 'main' }).total, 0);
    for (const period of ['day', 'week', 'month']) {
      const s = store.summary(baseline.repo, { scope: 'all', period, limit: 3 });
      const populated = s.buckets.find((b) => b.workflowCount > 0);
      assert.equal(populated.runnerMinutes, 10);
      assert.equal(populated.durationSeconds, null);
      assert.equal(populated.coveragePct, 80);
    }
    baseline.runs[0].sha = 'b'.repeat(40);
    assert.throws(() => store.importLedgerBaseline(baseline), /conflicts/);
    assert.equal(JSON.parse(readFileSync(dir + '/test-health.json', 'utf8')).version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('metadata enrichment preserves previously verified proxy cost if GitHub jobs cannot be read', async () => {
  const dir = mkdtempSync(tmpdir() + '/spectral-health-enrich-'),
    ledger = 'tabletop-ledger/tabletop-ledger';
  const privateBaseline = {
    schema_version: 1,
    repo: ledger,
    case_columns: ['duration_seconds', 'result'],
    test_ids: ['GameJournalUITests/C/test'],
    runs: [
      {
        run: 1,
        artifact: 2,
        name: 'ledger-ios-attempt-1',
        created: iso(5),
        sha,
        branch: 'gh-readonly-queue/main/pr-1-' + sha,
        attempt: 1,
        job: {
          id: 3,
          name: 'Full iOS suite',
          conclusion: 'success',
          logged_start: iso(0),
          logged_end: iso(10),
          duration_basis: 'timestamped job logs (runner occupancy proxy)',
        },
        cases: [[10, 'Passed']],
        counts: { Passed: 1, Failed: 0, Skipped: 0 },
        test_result: 'Passed',
        environment: { xcode: 'Xcode 27' },
        application_gate: 'PASS: 80/100 application lines covered (80.0000%); minimum 70.0%.',
      },
    ],
  };
  let fail = true;
  const client = {
    metadata: async () => ({ id: 9, full_name: ledger, default_branch: 'main' }),
    getRun: async () => ({
      ...makeRun(1, 1, { event: 'merge_group', branch: privateBaseline.runs[0].branch }),
      repository: { full_name: ledger },
      head_repository: { full_name: ledger },
    }),
    listJobs: async () => {
      if (fail) throw Error('unavailable');
      return [job(3, 'nomac', 0, 11)];
    },
    listArtifacts: async () => {
      throw Error('do not download duplicate report');
    },
  };
  try {
    const store = createTestHealthStore(dir, { client });
    store.importLedgerBaseline(privateBaseline);
    await store.ingestRun(ledger, 1, { attempt: 1 });
    let d = store.detail(ledger, 1, 1);
    assert.equal(d.estimatedCostUsd, 0.15);
    assert.match(d.runnerMinutesBasis, /proxy/);
    assert.equal(d.jobs[0].id, 3);
    fail = false;
    await store.ingestRun(ledger, 1, { attempt: 1 });
    d = store.detail(ledger, 1, 1);
    assert.equal(d.runnerMinutes, 11);
    assert.equal(d.runnerMinutesBasis, 'measured job duration');
    assert.equal(d.estimatedCostUsd, 0.165);
    assert.equal(d.durationSeconds, 660);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('actionable period alerts require adjacent comparable samples, absolute and relative degradation, matching cost basis', async () => {
  const { trendAlerts } = await import('./test-health.mjs');
  const row = (runId, date, changes = {}) => ({
    repo,
    runId,
    attempt: 1,
    sha,
    workflow: 'CI',
    event: 'push',
    reportKind: 'xcode',
    reportStatus: 'available',
    conclusion: 'success',
    testResult: 'Passed',
    coverageScope: 'application-full-denominator',
    selectionScope: 'full',
    environment: { xcode: '27.2' },
    completedAt: date,
    coveragePct: 80,
    durationSeconds: 1000,
    runnerMinutes: 20,
    estimatedCostUsd: 0.5,
    costBasis: 'NoMac estimate',
    runnerMinutesBasis: 'measured job duration',
    ...changes,
  });
  const before = [row(1, '2026-12-22T05:00:00Z'), row(2, '2026-12-22T09:00:00Z')],
    after = [
      row(3, '2026-12-23T05:00:00Z', {
        coveragePct: 77,
        durationSeconds: 1150,
        runnerMinutes: 24,
        estimatedCostUsd: 0.65,
      }),
      row(4, '2026-12-23T09:00:00Z', {
        coveragePct: 77,
        durationSeconds: 1150,
        runnerMinutes: 24,
        estimatedCostUsd: 0.65,
      }),
    ];
  assert.deepEqual(
    trendAlerts([...before, ...after], 'day')
      .map((a) => a.metric)
      .sort(),
    ['coveragePct', 'durationSeconds', 'estimatedCostUsd', 'runnerMinutes'],
  );
  assert.equal(trendAlerts([...before, after[0]], 'day').length, 0);
  assert.equal(
    trendAlerts([...before, ...after.map((x) => ({ ...x, environment: { xcode: '28' } }))], 'day').length,
    0,
  );
  assert.equal(
    trendAlerts([...before, ...after.map((x) => ({ ...x, costBasis: 'different estimate' }))], 'day').some(
      (a) => a.metric === 'estimatedCostUsd',
    ),
    false,
  );
});

test('workflow lane uses executed job/step evidence, not TestFlight or skipped suite names', () => {
  const start = '2026-12-23T00:00:00Z',
    end = '2026-12-23T00:10:00Z';
  const step = (name, conclusion = 'success') => ({ name, conclusion, startedAt: start, completedAt: end });
  const j = (name, conclusion = 'success', steps) => ({
    name,
    conclusion,
    startedAt: start,
    completedAt: end,
    ...(steps ? { steps } : {}),
  });
  const fast = j('Fast Swift and CI regression checks', 'success', [
    step('Run CI regressions'),
    step('Run fast tests'),
  ]);
  const full = j('Full iOS suite and 70% application coverage (merge queue)', 'success', [
    step('Run the complete iOS test suite'),
  ]);
  const skipped = { ...full, conclusion: 'skipped' };
  assert.equal(classifyRunLane({ jobs: [fast, skipped] }).lane, 'checks');
  assert.equal(classifyRunLane({ jobs: [full, fast], reportStatus: 'missing' }).lane, 'suite');
  assert.equal(
    classifyRunLane({
      jobs: [{ ...full, conclusion: 'failure', steps: [step('Run test suite', 'failure')] }],
      reportStatus: 'missing',
    }).lane,
    'suite',
  );
  assert.equal(
    classifyRunLane({
      jobs: [
        {
          ...full,
          conclusion: 'failure',
          steps: [step('Setup failed', 'failure'), step('Run tests', 'skipped')],
        },
      ],
      reportStatus: 'missing',
    }).lane,
    'metadata',
  );
  assert.equal(
    classifyRunLane({
      workflow: 'Production TestFlight',
      jobs: [j('Build Production TestFlight'), skipped],
      reportStatus: 'missing',
    }).lane,
    'metadata',
  );
  assert.equal(
    classifyRunLane({ jobs: [j('Build and test', 'success', [step('Run pytest')])] }).lane,
    'suite',
  );
  assert.equal(
    classifyRunLane({ reportStatus: 'expired', artifacts: [{ name: 'junit-test-results' }] }).lane,
    'suite',
  );
  assert.equal(
    classifyRunLane({ reportStatus: 'expired', artifacts: [{ name: 'TestFlight-upload-receipt' }] }).lane,
    'metadata',
  );
  assert.equal(classifyRunLane({ testCounts: { total: 10 }, jobs: [fast] }).lane, 'suite');
});

test('suite trends exclude checks and metadata while preserving all workflow history', async () => {
  const dir = mkdtempSync(tmpdir() + '/spectral-health-lanes-'),
    runs = [
      {
        ...makeRun(1, 1, { minute: 0, event: 'merge_group', branch: 'gh-readonly-queue/main/pr-1-' + sha }),
        name: 'PR tests',
      },
      { ...makeRun(2, 1, { minute: 15, event: 'pull_request', branch: 'feature' }), name: 'PR tests' },
      {
        ...makeRun(3, 1, { minute: 30 }),
        name: 'Production TestFlight',
        path: '.github/workflows/testflight.yml',
      },
      { ...makeRun(4, 1, { minute: 45 }), name: 'CI' },
    ];
  const mk = (id, name, start, end, conclusion = 'success', steps = []) => ({
    id,
    name,
    labels: ['nomac'],
    status: 'completed',
    conclusion,
    started_at: iso(start),
    completed_at: iso(end),
    steps,
  });
  const st = (name, start, end, conclusion = 'success') => ({
    name,
    status: 'completed',
    conclusion,
    started_at: iso(start),
    completed_at: iso(end),
  });
  const client = {
    metadata: async () => ({ id: 123, full_name: repo, default_branch: 'main' }),
    listRuns: async () => ({ workflow_runs: runs }),
    getRun: async (_r, id) => runs.find((r) => r.id === id),
    listArtifacts: async (_r, id) => (id === 1 ? [artifact(11, 'ledger-ios-attempt-1', 8)] : []),
    listJobs: async (_r, id) =>
      id === 1
        ? [mk(11, 'Full iOS suite', 0, 10, 'success', [st('Run complete test suite', 1, 9)])]
        : id === 2
          ? [mk(21, 'Fast Swift checks', 15, 17), mk(22, 'Full iOS suite', 15, 15, 'skipped')]
          : id === 3
            ? [mk(31, 'Build and upload Production TestFlight', 30, 35)]
            : [mk(41, 'CI', 45, 55, 'failure', [st('Run tests', 46, 55, 'failure')])],
    downloadArtifact: async () => zip({ 'junit.xml': junit() }),
  };
  try {
    const store = createTestHealthStore(dir, { client, now: () => Date.UTC(2026, 11, 24) });
    await store.backfill(repo, { limit: 4 });
    assert.deepEqual(
      store.runs(repo).items.map((x) => x.runId),
      [4, 1],
    );
    assert.deepEqual(
      store.runs(repo, { lane: 'checks' }).items.map((x) => x.runId),
      [2],
    );
    assert.equal(store.runs(repo, { lane: 'all' }).total, 4);
    const s = store.summary(repo);
    assert.deepEqual(s.laneCounts, { suite: 2, checks: 1, metadata: 1, all: 4 });
    assert.equal(s.counts.missing, 1);
    assert.equal(s.buckets.at(-2).durationSeconds, 600);
    assert.equal(
      store.summary(repo, { lane: 'all' }).buckets.at(-2).durationSeconds,
      (600 + 120 + 300 + 600) / 4,
    );
    assert.equal(store.detail(repo, 3, 1).reportStatus, 'not-applicable');
    assert.equal(store.detail(repo, 3, 1).lane, 'metadata');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expensive-only tests have hypothetical free savings, require one prior run for agent proof, and do not create a run-wide action', () => {
  const one = timingRun(1, 1, { duration: 40 });
  one.tests.push(
    ...Array.from({ length: 8 }, (_, i) => ({
      id: 'UITests/C/test' + i,
      durationSeconds: 5,
      outcome: 'Passed',
      executions: 1,
      kind: 'UITests',
    })),
  );
  const current = { ...one, runId: 2, createdAt: iso(2), startedAt: iso(2) };
  let h = assessTests(current, [one, current])[0].health;
  assert.equal(h.regression, false);
  assert.equal(h.expensive, true);
  assert.equal(h.actionable, true);
  assert.equal(h.hypotheticalSeconds, 4);
  assert.equal(h.estimatedRecoverableSeconds, null);
  h = assessTests(current, [current])[0].health;
  assert.equal(h.actionable, false);
  assert.match(h.actionReason, /one verified prior/);
});

test('older seeded report outside the recent list is enriched independently without downloading its archive', async () => {
  const dir = mkdtempSync(tmpdir() + '/spectral-health-old-seed-'),
    ledger = 'tabletop-ledger/tabletop-ledger';
  const baseline = {
    schema_version: 1,
    repo: ledger,
    case_columns: ['duration_seconds', 'result'],
    test_ids: ['UI/C/test'],
    runs: [
      {
        run: 700,
        artifact: 800,
        name: 'ledger-ios-attempt-1',
        created: iso(5),
        sha,
        branch: 'gh-readonly-queue/main/pr-1-' + sha,
        attempt: 1,
        job: { id: 900, name: 'Full iOS suite', conclusion: 'success' },
        cases: [[10, 'Passed']],
        counts: { Passed: 1, Failed: 0, Skipped: 0 },
        test_result: 'Passed',
        environment: { xcode: 'Xcode 27' },
        application_gate: 'PASS: 80/100 application lines covered (80.0000%); minimum 70.0%.',
      },
    ],
  };
  let lookedUp = [];
  const client = {
    metadata: async () => ({ id: 12, full_name: ledger, default_branch: 'main' }),
    listRuns: async () => ({ workflow_runs: [] }),
    getRun: async (_r, id, { attempt }) => {
      lookedUp.push([id, attempt]);
      return {
        ...makeRun(id, attempt, { event: 'merge_group', branch: baseline.runs[0].branch }),
        repository: { full_name: ledger },
        head_repository: { full_name: ledger },
      };
    },
    listJobs: async () => [job(900, 'nomac', 0, 10)],
    listArtifacts: async () => {
      throw Error('known old report must not be fetched again');
    },
  };
  try {
    const store = createTestHealthStore(dir, { client, now: () => Date.UTC(2026, 11, 24) });
    store.importLedgerBaseline(baseline);
    const sync = await store.backfill(ledger, { limit: 1 });
    assert.equal(sync.rechecked, 1);
    assert.deepEqual(lookedUp, [[700, 1]]);
    assert.equal(sync.errors.length, 0);
    const run = store.detail(ledger, 700, 1);
    assert.equal(run.durationSeconds, 600);
    assert.equal(run.coveragePct, 80);
    assert.equal(run.tests.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('suite work compares matching report inventory, outcomes and execution environment and ranks total contributions', () => {
  const history = Array.from({ length: 6 }, (_, i) => timingRun(i + 1, i, { duration: 10 }));
  const current = timingRun(10, 10, { duration: 20 });
  current.tests.push({ id: 'UITests/B/test', durationSeconds: 7, outcome: 'Passed', executions: 1 });
  const rows = assessSuites(current, history);
  assert.equal(rows[0].id, 'UITests/C');
  assert.equal(rows[0].latestSeconds, 20);
  assert.equal(rows[0].regression, true);
  assert.equal(rows[0].estimatedRecoverableSeconds, 10);
  assert.equal(rows[0].sharePct, (100 * 20) / 27);
  assert.equal(rows[0].baselineSamples, 6);
  assert.equal(rows[1].actionable, false);
  const grown = structuredClone(current);
  grown.tests[1].id = 'UITests/C/added';
  const growth = assessSuites(grown, history)[0];
  assert.equal(growth.regression, false);
  assert.equal(growth.changedInventory, true);
  assert.equal(growth.estimatedRecoverableSeconds, null);
  assert.equal(growth.actionable, false);
  const partial = { ...current, reportStatus: 'partial' };
  assert.equal(assessSuites(partial, history)[0].regression, false);
  const selected = { ...current, selectionScope: 'selected' },
    prior = history.map((r) => ({ ...r, selectionScope: 'selected' }));
  assert.equal(assessSuites(selected, prior)[0].actionable, false);
  const changed = structuredClone(current);
  changed.tests[0].outcome = 'Skipped';
  assert.equal(assessSuites(changed, history)[0].regression, false);
  const junit = {
    ...current,
    reportKind: 'junit',
    tests: [
      { id: 'org.Case/test/param', kind: 'org.Case', durationSeconds: 20, outcome: 'Passed', executions: 1 },
    ],
  };
  assert.equal(assessSuites(junit, [])[0].id, 'org.Case');
});
test('average cost per priced attempt is distinct from summed cost, including zero and partial estimates', () => {
  assert.deepEqual(costBucket([]), {
    estimatedCostUsd: null,
    averageEstimatedCostUsd: null,
    costKnownCount: 0,
    costPartialCount: 0,
  });
  assert.equal(costBucket([{ estimatedCostUsd: null }]).averageEstimatedCostUsd, null);
  const first = costBucket([
    { estimatedCostUsd: 1, costComplete: true },
    { estimatedCostUsd: 3, costComplete: false },
    { estimatedCostUsd: null },
  ]);
  const next = costBucket([{ estimatedCostUsd: 2, costComplete: true }]);
  assert.equal(first.estimatedCostUsd, 4);
  assert.equal(first.averageEstimatedCostUsd, next.averageEstimatedCostUsd);
  assert.equal(first.costKnownCount, 2);
  assert.equal(first.costPartialCount, 1);
  assert.equal(costBucket([{ estimatedCostUsd: 0, costComplete: true }]).averageEstimatedCostUsd, 0);
});

test('same workflow label on separate paths cannot supply comparison history', () => {
  const history = Array.from({ length: 6 }, (_, i) => ({ ...timingRun(i + 1, i), workflowPath: 'a.yml' }));
  const current = { ...timingRun(7, 7, { duration: 40 }), workflowPath: 'b.yml' };
  assert.notEqual(testHealthCohortKey(current), testHealthCohortKey(history[0]));
  assert.equal(assessTests(current, history)[0].health.baselineSamples, 0);
  assert.equal(assessSuites(current, history)[0].baselineSamples, 0);
});
test('older actions use the selected attempt’s comparison window', () => {
  const dir = mkdtempSync(tmpdir() + '/older-health-');
  try {
    const runs = {};
    for (let i = 1; i <= 110; i++)
      runs[repo + '#' + i + '#1'] = {
        ...timingRun(i, i, { duration: i === 7 ? 40 : 10 }),
        sha,
        branchScope: 'queue',
      };
    writeFileSync(dir + '/test-health.json', JSON.stringify({ version: 1, repositories: {}, runs }));
    const store = createTestHealthStore(dir);
    assert.equal(store.detail(repo, 7, 1).tests[0].health.actionable, true);
    const snapshot = healthActionSnapshot(store, {
      repo,
      scope: 'queue',
      period: 'day',
      kind: 'fix-test',
      runId: 7,
      attempt: 1,
      testId: 'UITests/C/test',
    });
    assert.deepEqual(
      snapshot.baseline.map((r) => r.runId),
      [6, 5, 4, 3, 2, 1],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// After upload, replay the downloaded XML through Sync reports with fictional
// Actions metadata. The download action extracts the ZIP, so rebuild it here.
if (process.env.NODE_REPORT)
  test('Node CI report imports into Test Monitoring', async (t) => {
    const dir = mkdtempSync(tmpdir() + '/node-report-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const xml = readFileSync(process.env.NODE_REPORT, 'utf8');
    const name = process.env.REPORT_NAME;
    const attempt = Number(name.match(/-attempt-(\d+)$/)[1]);
    const conclusion = process.env.TEST_OUTCOME;
    const client = {
      metadata: async () => ({ id: 123, full_name: repo, default_branch: 'main' }),
      getRun: async () => makeRun(2, attempt, { conclusion }),
      listJobs: async () => [{ ...job(12, 'ubuntu-latest', 1, 9), name: 'Node tests', conclusion }],
      listArtifacts: async () => [artifact(23, name, 8)],
      downloadArtifact: async () => zip({ 'junit.xml': xml }),
    };
    const store = createTestHealthStore(dir, { client, now: () => Date.UTC(2026, 11, 24) });
    await store.ingestRun(repo, 2, { attempt });
    const run = store.detail(repo, 2, attempt);
    assert.equal(run.reportStatus, 'available');
    assert.equal(run.reportKind, 'junit');
    assert.equal(run.durationSeconds, 480);
    assert.equal(run.testResult, conclusion === 'success' ? 'Passed' : 'Failed');
    assert.equal(run.tests.length, xml.match(/<testcase\s/g).length);
    assert.ok(run.suites.some((s) => s.latestSeconds !== null));
    for (const item of run.tests) {
      assert.match(item.id, /^test\/.+/);
      assert.ok(Number.isFinite(item.durationSeconds) && item.durationSeconds >= 0);
      assert.equal(item.health.baselineSamples, 0);
    }
    // Replay a successful inventory as an older attempt in a separate run.
    if (conclusion === 'success') {
      const prior = { ...run, runId: 1, startedAt: iso(-20) };
      for (const item of assessTests(run, [prior])) {
        if (item.outcome === 'Passed') assert.equal(item.health.baselineMedianSeconds, item.durationSeconds);
      }
      for (const suite of assessSuites(run, [prior])) assert.equal(suite.baselineSamples, 1);
    }
  });
