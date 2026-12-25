import { pendingActions } from './public/pending.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { validRepo } from './core.mjs';

// The browser module is routed through the production server's /core.mjs URL.
// A minimal DOM drives the same exported controller without a browser binary
// or external network. This is a behavior/contract check, not a visual test.
const source = readFileSync(new URL('./public/health-dashboard.js', import.meta.url), 'utf8')
  .replace(/^import\s+[^;]+;\s*/gm, '')
  .replace(/^export /gm, '');
class DOMNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.listeners = {};
    this.attrs = {};
    this.hidden = false;
    this._text = '';
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((n) => n.textContent ?? '').join('');
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this._text = '';
    this.children = nodes;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(k, v) {
    this.listeners[k] = v;
  }
  fire(k) {
    return this.listeners[k]?.({ preventDefault() {}, currentTarget: this });
  }
}
const doc = {
  createElement: (t) => new DOMNode(t),
  createElementNS: (_ns, t) => new DOMNode(t),
  createTextNode: (t) => {
    const n = new DOMNode('#text');
    n.textContent = t;
    return n;
  },
  hidden: false,
};
const walk = (n, allowHidden = false) =>
  n.hidden && !allowHidden ? [] : [n, ...n.children.flatMap((c) => walk(c, allowHidden))];
const button = (root, name) => walk(root).find((n) => n.tag === 'button' && n.textContent === name);
const contains = (root, s) => walk(root).some((n) => n.textContent.includes(s));
const settle = () => new Promise((resolve) => setImmediate(resolve));
const run = {
  lane: 'suite',
  laneReason: 'Report imported',
  repo: 'example/project',
  runId: 101,
  attempt: 2,
  sha: 'a'.repeat(40),
  branch: 'gh-readonly-queue/main/x',
  event: 'merge_group',
  branchScope: 'queue',
  workflow: 'PR tests',
  status: 'completed',
  conclusion: 'failure',
  startedAt: '2026-11-20T12:34:00Z',
  durationSeconds: 2400,
  durationBasis: 'job-window',
  runnerMinutes: 39,
  estimatedCostUsd: 0.59,
  costBasis: 'NoMac rate estimate',
  coveragePct: null,
  selectionScope: 'unknown',
  reportStatus: 'imported',
  environment: { xcode: '27.2', simulator: 'iPhone 16 Pro' },
  phases: [
    { name: 'build', durationSeconds: 90, statusCode: 0 },
    { name: 'UI tests', durationSeconds: 2210, statusCode: 65 },
  ],
};
const missing = {
  ...run,
  runId: 100,
  attempt: 1,
  conclusion: 'cancelled',
  durationSeconds: null,
  durationBasis: null,
  estimatedCostUsd: 0.18,
  reportStatus: 'missing',
  phases: [],
  reportIssue: 'Artifact was not uploaded.',
};
const unhealthy = {
  id: 'Example/Slow',
  outcome: 'Passed',
  durationSeconds: 140,
  health: {
    status: 'unhealthy',
    regression: true,
    actionable: true,
    reason: 'Above the comparable p95',
    baselineMedianSeconds: 105,
    baselineP95Seconds: 110,
    baselineSamples: 12,
    deltaPct: 33,
    estimatedRecoverableSeconds: 35,
  },
};
const healthy = {
  id: 'Example/Healthy',
  outcome: 'Passed',
  durationSeconds: 22,
  health: {
    status: 'healthy',
    reason: 'Within baseline',
    baselineMedianSeconds: 25,
    baselineP95Seconds: 31,
    baselineSamples: 8,
  },
};
const unknown = {
  id: 'Example/Unknown',
  outcome: 'Skipped',
  durationSeconds: null,
  health: { status: 'unknown', reason: 'No matching cohort', baselineSamples: 0 },
};
const warnings = ['Duration increased across the comparable cohort'];
function setup({
  syncSnapshot,
  jobs = [],
  expensiveOnly = false,
  chartRuns = null,
  holdDetail = null,
  suiteOverride = {},
} = {}) {
  const root = new DOMNode('main'),
    calls = [],
    notices = [],
    routes = [],
    timers = new Map();
  let nth = 0,
    synced = false;
  const env = { crypto, document: { querySelectorAll: () => walk(root), getElementById: () => null } };
  const context = {
    pendingActions: (...args) => pendingActions(...args, env),
    validRepo,
    document: doc,
    URLSearchParams,
    Intl,
    Date,
    Math,
    setInterval: (fn) => {
      timers.set(++nth, fn);
      return nth;
    },
    clearInterval: (n) => timers.delete(n),
    setTimeout: (fn) => {
      timers.set(++nth, fn);
      return nth;
    },
    clearTimeout: (n) => timers.delete(n),
  };
  const api = runInNewContext(source + '\n({initTestHealth,runLane,trendDelta,duration,currency});', context);
  const expensive = {
    ...unhealthy,
    health: {
      status: 'unhealthy',
      expensive: true,
      regression: false,
      actionable: false,
      reason: 'Top p95 cost',
      actionReason: 'At least one prior comparable run required.',
      hypotheticalSeconds: 14,
      hypotheticalPercent: 10,
    },
  };
  const signal = expensiveOnly ? expensive : unhealthy;
  const request = async (path, payload) => {
    calls.push({ path, payload });
    const url = new URL(path, 'http://local.test');
    if (url.pathname.endsWith('/summary')) {
      const main = url.searchParams.get('scope') === 'main';
      return {
        repo: 'example/project',
        scope: url.searchParams.get('scope'),
        period: url.searchParams.get('period'),
        buckets: main
          ? []
          : [
              {
                date: '2026-11-19',
                coveragePct: 78,
                durationSeconds: 1200,
                averageEstimatedCostUsd: 0.1,
                costKnownCount: 1,
                costPartialCount: 0,
                workflowCount: 1,
              },
              {
                date: '2026-11-20',
                coveragePct: null,
                durationSeconds: 2400,
                averageEstimatedCostUsd: 0.77,
                costKnownCount: 2,
                costPartialCount: 1,
                workflowCount: 3,
              },
            ],
        latest: main ? null : run,
        branches: [{ name: run.branch, count: 2, scope: 'queue' }],
        warnings: main ? [] : ['Cost estimate only'],
        alerts:
          main || expensiveOnly
            ? []
            : [{ id: 'duration-alert', message: warnings[0], runId: 101, attempt: 2 }],
        slowSuites: main
          ? []
          : [
              {
                ...signal.health,
                id: 'ExampleSuite',
                caseCount: 3,
                measuredCount: 2,
                sharePct: 85,
                latestSeconds: 140,
                ...suiteOverride,
              },
            ],
        laneCounts: { suite: 2, checks: 1, metadata: 1, all: 4 },
        counts: { runs: main ? 0 : 2, reports: main ? 0 : 1, costKnown: main ? 0 : 2 },
        sync: syncSnapshot?.() ?? { state: synced ? 'complete' : 'idle', watched: synced },
        webhook: { configured: false, pending: 0, failed: 0 },
      };
    }
    if (url.pathname.endsWith('/runs'))
      return {
        items:
          url.searchParams.get('scope') === 'main'
            ? []
            : (chartRuns ?? (url.searchParams.get('page') === '2' ? [missing] : [run])),
        page: Number(url.searchParams.get('page')),
        pageSize: chartRuns ? chartRuns.length : 1,
        total: url.searchParams.get('scope') === 'main' ? 0 : (chartRuns?.length ?? 2),
        hasMore:
          !chartRuns && url.searchParams.get('scope') !== 'main' && url.searchParams.get('page') === '1',
      };
    if (url.pathname.endsWith('/detail') && holdDetail) await holdDetail(url);
    if (url.pathname.endsWith('/detail'))
      return url.searchParams.get('runId') === '101'
        ? { ...run, healthAction: { actionable: !expensiveOnly }, tests: [unknown, healthy, signal] }
        : { ...missing, tests: [] };
    if (url.pathname.endsWith('/jobs')) return { jobs: [...jobs] };
    if (url.pathname.endsWith('/sync')) {
      synced = true;
      return { status: 'running' };
    }
    if (url.pathname.endsWith('/action'))
      return {
        job: 'id-123',
        run: { id: 'id-123', state: 'running', kind: payload.kind, testId: payload.testId },
      };
    throw Error('Unexpected ' + path);
  };
  const c = api.initTestHealth({
    request,
    showJob() {},
    defaultRepo: 'example/project',
    repoChoices: ['example/project', 'example/other'],
    notify: (...args) => notices.push(args),
    onRoute: (route, options) => routes.push({ route, options }),
    root,
  });
  return { api, c, root, calls, notices, timers, routes };
}
test('Test Monitoring defaults to merge queue, filters branch, distinguishes merge queue, renders missing metrics and paginates actual runs', async () => {
  const { c, root, calls } = setup();
  await c.refresh();
  assert.equal(button(root, 'Merge queue').attrs['aria-pressed'], 'true');
  assert.equal(
    new URL(calls.find((x) => x.path.includes('/runs')).path, 'http://local').searchParams.get('scope'),
    'queue',
  );
  assert.ok(contains(root, 'HTTPS relay'));
  assert.ok(
    calls.every((c) => !c.payload),
    'initial view starts no paid jobs or sync',
  );
  button(root, 'Default branch').fire('click');
  await settle();
  assert.ok(contains(root, 'No default-branch test runs'));
  button(root, 'All runs').fire('click');
  await settle();
  const branchPicker = walk(root).find(
    (n) => n.tag === 'select' && n.attrs['aria-label'] === 'Filter by branch',
  );
  branchPicker.value = run.branch;
  branchPicker.fire('change');
  await settle();
  assert.ok(calls.some((c) => new URL(c.path, 'http://local').searchParams.get('branch') === run.branch));
  assert.ok(contains(root, 'Merge queue'));
  assert.ok(contains(root, 'No usable coverage report'));
  assert.ok(contains(root, '$0.59'));
  assert.ok(contains(root, '40m 0s'));
  assert.ok(contains(root, 'Failure'));
  assert.ok(contains(root, 'Compared') || contains(root, 'comparable'));
  button(root, 'Next').fire('click');
  await settle();
  assert.ok(contains(root, 'Cancelled'));
  assert.ok(contains(root, '$0.18'));
  assert.ok(contains(root, 'Page 2 of 2'));
  assert.ok(contains(root, 'No wall durations on this page'));
  button(root, 'Details →').fire('click');
  await settle();
  assert.ok(contains(root, 'Artifact was not uploaded.'));
  assert.ok(contains(root, 'No individual test results'));
  assert.equal(button(root, 'Fix'), undefined);
  button(root, '← Back to test health').fire('click');
  assert.ok(contains(root, 'Recent workflow runs'));
});
test('ranked detail filters tests and submits exact run attempt, scope and case ID', async () => {
  const { c, root, calls } = setup();
  await c.refresh();
  assert.ok(contains(root, 'Test suite health'));
  assert.ok(contains(root, 'ExampleSuite'));
  assert.ok(!contains(root, 'Example/Slow'));
  const investigate = button(root, 'Investigate');
  investigate.fire('click');
  await settle();
  const warningAction = calls.find((c) => c.path.endsWith('/action'));
  assert.equal(warningAction.payload.warningId, 'duration-alert');
  assert.equal(warningAction.payload.scope, 'queue');
  button(root, 'Details →').fire('click');
  await settle();
  assert.ok(
    walk(root).some((n) => n.href === 'https://github.com/example/project/actions/runs/101/attempts/2'),
  );
  assert.ok(contains(root, 'Timing breakdown'));
  assert.ok(contains(root, 'UI tests'));
  assert.ok(contains(root, 'Exit 65'));
  assert.ok(contains(root, 'Above the comparable p95'));
  assert.ok(contains(root, 'Within baseline'));
  assert.ok(contains(root, 'No matching cohort'));
  assert.ok(contains(root, '1 unhealthy'));
  const cases = walk(root)
    .filter((n) => n.attrs.class === 'th-test-name' || n.className === 'th-test-name')
    .map((n) => n.textContent);
  assert.deepEqual(cases.slice(-3), ['Example/Slow', 'Example/Healthy', 'Example/Unknown']);
  button(root, 'Unhealthy').fire('click');
  assert.ok(!contains(root, 'No matching cohort'));
  button(root, 'Fix').fire('click');
  await settle();
  const action = calls.filter((c) => c.path.endsWith('/action')).at(-1).payload;
  assert.equal(action.kind, 'fix-test');
  assert.equal(action.repo, 'example/project');
  assert.equal(action.runId, 101);
  assert.equal(action.attempt, 2);
  assert.equal(action.testId, 'Example/Slow');
  assert.equal(action.period, 'day');
  assert.equal(action.lane, 'suite');
});
test('sync is an explicit existing-report import; initiated background sync does not claim early completion', async () => {
  const { c, root, calls, notices, timers } = setup();
  await c.refresh();
  button(root, 'Sync reports').fire('click');
  await settle();
  assert.ok(contains(root, 'Report sync queued'));
  assert.ok(!notices.some((n) => n[0] === 'Report sync complete.'));
  assert.equal(calls.filter((c) => c.path.endsWith('/sync')).length, 1);
  const pending = [...timers.values()];
  assert.equal(pending.length, 1);
  await pending[0]();
  await settle();
  assert.ok(contains(root, 'Report sync complete.'));
  assert.ok(notices.some((n) => n[0] === 'Report sync complete.'));
});
test('missing periods and values are not interpreted as zero or a comparison', () => {
  const { api } = setup(),
    coverage = { key: 'coveragePct', delta: (a, b) => String(a - b), direction: 'up' };
  assert.equal(api.currency(null), '—');
  assert.equal(api.duration(null), '—');
  assert.equal(api.duration(0), '0s');
  assert.equal(api.currency(0), '$0.00');
  assert.equal(
    api.trendDelta(
      [
        { date: '2026-11-01', coveragePct: 80 },
        { date: '2026-11-03', coveragePct: 76 },
      ],
      'day',
      coverage,
    ),
    null,
  );
  assert.equal(
    api.trendDelta(
      [
        { date: '2026-11-02', coveragePct: 80 },
        { date: '2026-11-03', coveragePct: null },
      ],
      'day',
      coverage,
    ),
    null,
  );
  assert.equal(
    api.trendDelta(
      [
        { date: '2026-11-02', coveragePct: 80 },
        { date: '2026-11-03', coveragePct: 76 },
      ],
      'day',
      coverage,
    ).tone,
    'bad',
  );
  assert.equal(api.runLane({ branch: 'main', branchScope: 'queue', event: 'merge_group' }), 'Merge queue');
  assert.equal(api.runLane({ branchScope: 'main' }), 'Default branch');
});

test('suite lane defaults independently of branch, expenses show a free scenario, and detail has no run investigate without a regression', async () => {
  const { c, root, calls } = setup({ expensiveOnly: true });
  await c.refresh();
  assert.equal(
    new URL(calls.find((x) => x.path.includes('/summary')).path, 'http://local').searchParams.get('lane'),
    'suite',
  );
  assert.ok(contains(root, 'No paid investigation is required'));
  assert.ok(contains(root, 'Estimated savings (hypothetical) if 10% faster: 14s'));
  assert.ok(contains(root, 'Share of measured test work (not savings)'));
  assert.ok(contains(root, 'hypothetical'));
  assert.ok(contains(root, 'No actionable regression'));
  assert.ok(contains(root, 'At least one prior comparable run required'));
  const investigate = button(root, 'Investigate');
  assert.equal(investigate.disabled, true);
  button(root, 'Fast checks').fire('click');
  await settle();
  assert.ok(calls.some((x) => new URL(x.path, 'http://local').searchParams.get('lane') === 'checks'));
  button(root, 'All workflows').fire('click');
  await settle();
  assert.ok(calls.some((x) => new URL(x.path, 'http://local').searchParams.get('lane') === 'all'));
  button(root, 'Test suites').fire('click');
  await settle();
  button(root, 'Details →').fire('click');
  await settle();
  assert.equal(button(root, 'Investigate'), undefined);
  assert.equal(button(root, 'Fix').disabled, true);
  assert.ok(contains(root, 'At least one prior comparable run required'));
  assert.ok(calls.every((x) => !x.path.endsWith('/action')));
});

test('suite health groups readable identity, metrics and actions without losing disabled details', async () => {
  const suiteId = 'GameJournalUITests/SessionRecapUITests';
  const reason = 'Inventory changed; compare only matching suites.';
  const actionReason = 'A prior comparable run is required. ' + 'LongUnbrokenExplanation'.repeat(8);
  const { c, root, calls } = setup({
    expensiveOnly: true,
    suiteOverride: { id: suiteId, changedInventory: true, reason, actionReason },
  });
  await c.refresh();
  const panel = walk(root).find((n) => n.className?.split(' ').includes('th-suite-panel'));
  assert.ok(panel);
  const row = walk(panel).find((n) => n.className?.split(' ').includes('th-suite-row'));
  assert.deepEqual(
    row.children.map((n) => n.className),
    ['th-suite-info', 'th-regression', 'th-suite-actions'],
  );
  const [info, metrics, actions] = row.children;
  assert.ok(contains(info, 'Inventory changed'));
  assert.ok(contains(info, suiteId));
  assert.ok(contains(info, reason));
  assert.ok(contains(info, '3 cases'));
  assert.ok(contains(metrics, 'Not billed savings'));
  assert.ok(contains(actions, actionReason));
  assert.equal(button(actions, 'Investigate').disabled, true);
  button(actions, 'Suite details').fire('click');
  await settle();
  assert.ok(calls.some((x) => x.path.includes('/detail')));
  assert.ok(calls.every((x) => !x.path.endsWith('/action')));
});

test('changing repositories restores merge queue and suite defaults without restricting manual scope', async () => {
  const { c, root, calls } = setup();
  await c.refresh();
  button(root, 'All runs').fire('click');
  await settle();
  button(root, 'Fast checks').fire('click');
  await settle();
  assert.equal(button(root, 'All runs').attrs['aria-pressed'], 'true');
  c.chooseRepo('example/other');
  await settle();
  const q = new URL(calls.filter((x) => x.path.includes('/runs')).at(-1).path, 'http://local').searchParams;
  assert.equal(q.get('repo'), 'example/other');
  assert.equal(q.get('scope'), 'queue');
  assert.equal(q.get('lane'), 'suite');
  assert.equal(q.get('page'), '1');
  assert.equal(button(root, 'Merge queue').attrs['aria-pressed'], 'true');
  assert.equal(button(root, 'Test suites').attrs['aria-pressed'], 'true');
});
test('recent duration chart mirrors listed attempts chronologically, distinguishing measured, approximation, true zero and missing', async () => {
  const records = [
    {
      ...run,
      runId: 105,
      attempt: 3,
      startedAt: '2026-11-23T12:00:00Z',
      durationSeconds: 900,
      durationBasis: 'run-timestamps-approximate',
    },
    {
      ...run,
      runId: 102,
      attempt: 1,
      startedAt: '2026-11-22T12:00:00Z',
      durationSeconds: 0,
      durationBasis: 'job-window',
    },
    run,
    { ...missing, runId: 101, attempt: 1, startedAt: '2026-11-19T12:00:00Z' },
  ];
  const { c, root } = setup({ chartRuns: records });
  await c.refresh();
  const chart = walk(root).find((n) => n.tag === 'svg' && n.attrs.class === 'th-run-chart');
  assert.ok(chart);
  assert.match(chart.attrs['aria-label'], /attempt 2.*40m 0s \(Measured job window\)/);
  assert.match(chart.attrs['aria-label'], /attempt 3.*15m 0s \(Approximate run timestamps\)/);
  const marks = chart.children.filter((n) => n.tag === 'g');
  assert.deepEqual(
    marks.map((n) => [n.attrs['data-run-id'], n.attrs['data-attempt']]),
    [
      ['101', '1'],
      ['101', '2'],
      ['102', '1'],
      ['105', '3'],
    ],
  );
  assert.equal(walk(marks[0]).filter((n) => n.tag === 'rect' || n.tag === 'line').length, 0);
  assert.match(marks[0].textContent, /N\/A/);
  assert.equal(walk(marks[1]).find((n) => n.attrs.class === 'th-run-bar measured').tag, 'rect');
  assert.equal(walk(marks[2]).find((n) => n.attrs.class === 'th-run-bar measured zero').tag, 'line');
  assert.equal(walk(marks[3]).find((n) => n.attrs.class === 'th-run-bar approximate').tag, 'rect');
  assert.ok(contains(root, '3 / 4 attempts have wall duration'));
  assert.ok(contains(root, 'Same results as the table on this page'));
  button(root, 'Default branch').fire('click');
  await settle();
  assert.equal(
    walk(root).find((n) => n.tag === 'svg' && n.attrs.class === 'th-run-chart'),
    undefined,
  );
  assert.ok(contains(root, 'No runs in this view'));
});

test('suite investigation targets the suite, with details available and no case-level overview', async () => {
  const { c, root, calls } = setup();
  await c.refresh();
  const buttons = walk(root).filter((n) => n.tag === 'button' && n.textContent === 'Investigate');
  buttons[1].fire('click');
  await settle();
  const action = calls.find((c) => c.path.endsWith('/action')).payload;
  assert.equal(action.suiteId, 'ExampleSuite');
  assert.equal(action.runId, 101);
  assert.equal(action.attempt, 2);
  assert.equal(action.testId, undefined);
  button(root, 'Suite details').fire('click');
  await settle();
  assert.ok(contains(root, 'Ranked individual tests'));
});
test('cost comparison skips unpriced periods without treating them as zero', () => {
  const { api } = setup(),
    m = { key: 'averageEstimatedCostUsd', skipGaps: true, direction: 'down', delta: (a, b) => String(a - b) };
  const rows = [
    { date: '2026-11-01', averageEstimatedCostUsd: 2 },
    { date: '2026-11-02', averageEstimatedCostUsd: null },
    { date: '2026-11-03', averageEstimatedCostUsd: 0 },
    { date: '2026-11-04', averageEstimatedCostUsd: null },
  ];
  assert.equal(api.trendDelta(rows, 'day', m).label, '-2');
  assert.equal(api.trendDelta(rows, 'day', { ...m, skipGaps: false }), null);
});

test('route restoration deep-links to exact run attempt without republishing or resetting the parent filters', async () => {
  const { c, root, calls, routes } = setup();
  const route = {
    tab: 'test-monitoring',
    repo: 'example/project',
    scope: 'all',
    lane: 'suite',
    period: 'week',
    branch: run.branch,
    page: 2,
    runId: 101,
    attempt: 2,
  };
  c.restoreRoute(route);
  c.show();
  await settle();
  assert.ok(contains(root, 'Ranked individual tests'));
  assert.equal(routes.length, 0);
  const q = new URL(calls.find((x) => x.path.includes('/detail')).path, 'http://local').searchParams;
  assert.equal(q.get('repo'), 'example/project');
  assert.equal(q.get('runId'), '101');
  assert.equal(q.get('attempt'), '2');
  assert.equal(q.get('branch'), run.branch);
  button(root, '← Back to test health').fire('click');
  await settle();
  assert.ok(contains(root, 'Page 2 of 2'));
  assert.equal(routes.at(-1).options.back, true);
  assert.equal(routes.at(-1).route.runId, undefined);
  assert.equal(routes.at(-1).route.scope, 'all');
  assert.equal(routes.at(-1).route.period, 'week');
  assert.equal(routes.at(-1).route.branch, run.branch);
  assert.equal(routes.at(-1).route.page, 2);
});
test('a delayed detail response cannot overwrite the restored overview after browser back', async () => {
  let release;
  const wait = new Promise((resolve) => (release = resolve));
  const { c, root, calls, routes } = setup({ holdDetail: () => wait });
  c.show();
  await settle();
  const base = {
    tab: 'test-monitoring',
    repo: 'example/project',
    scope: 'queue',
    lane: 'suite',
    period: 'day',
    branch: '',
    page: 1,
  };
  button(root, 'Details →').fire('click');
  await settle();
  assert.ok(contains(root, 'Loading run report'));
  c.restoreRoute(base);
  await settle();
  assert.ok(contains(root, 'Recent workflow runs'));
  release();
  await settle();
  assert.ok(contains(root, 'Recent workflow runs'));
  assert.ok(!contains(root, 'Ranked individual tests'));
  assert.equal(routes.length, 1);
  assert.equal(routes[0].route.runId, 101);
  assert.ok(calls.some((x) => x.path.includes('/detail')));
});
test('recent jobs appear newest first and older actionable jobs remain accessible', async () => {
  const jobs = Array.from({ length: 14 }, (_, id) => ({
    id: String(id),
    state: id === 0 ? 'running' : id === 13 ? 'needs-review' : 'complete',
    note: 'Activity ' + id + '!',
  }));
  jobs[12].openedIssue = { number: 42 };
  jobs[11].openedPR = { number: 43 };
  const { c, root } = setup({ jobs });
  await c.refresh();
  await settle();
  assert.ok(button(root, 'Review changes'));
  assert.ok(walk(root).some((n) => n.href === 'https://github.com/example/project/issues/42'));
  assert.ok(walk(root).some((n) => n.href === 'https://github.com/example/project/pull/43'));
  assert.ok(contains(root, 'Activity 0!'));
  assert.ok(!contains(root, 'Activity 1!'));
  assert.ok(root.textContent.indexOf('Activity 13!') < root.textContent.indexOf('Activity 12!'));
});

test('investigation guards the same evidence through redraw while unrelated controls remain available', async () => {
  const jobs = [],
    { c, root, calls } = setup({ jobs });
  await c.refresh();
  await settle();
  const launch = button(root, 'Investigate');
  launch.fire('click');
  launch.fire('click');
  assert.equal(launch.disabled, true);
  assert.equal(launch.textContent, 'Starting…');
  await settle();
  await c.refresh();
  await settle();
  const guard = button(root, 'Confirming…');
  assert.ok(guard.disabled);
  assert.ok(!button(root, 'Investigate').disabled);
  guard.fire('click');
  await settle();
  assert.equal(calls.filter((c) => c.path.endsWith('/action')).length, 1);
  jobs.push({ id: 'id-123', kind: 'investigate-tests', state: 'complete' });
  await c.refresh();
  await settle();
  assert.equal(button(root, 'Confirming…'), undefined);
});

test('sync waits for a new completion even when the old snapshot was complete', async () => {
  let lastChecked = '2026-11-01T00:00:00Z';
  const { c, root, calls, timers, notices } = setup({
    syncSnapshot: () => ({ state: 'complete', lastChecked }),
  });
  await c.refresh();
  await settle();
  const sync = button(root, 'Sync reports');
  sync.fire('click');
  sync.fire('click');
  await settle();
  await [...timers.values()].at(-1)();
  await settle();
  assert.ok(sync.disabled);
  assert.equal(sync.textContent, 'Confirming…');
  assert.equal(calls.filter((c) => c.path.endsWith('/sync')).length, 1);
  assert.ok(!notices.some(([msg]) => msg === 'Report sync complete.'));
  lastChecked = '2026-11-02T00:00:00Z';
  await [...timers.values()].at(-1)();
  await settle();
  assert.ok(!sync.disabled);
  assert.equal(sync.textContent, 'Sync reports');
});
