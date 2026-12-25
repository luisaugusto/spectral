import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { createWebhookInbox } from './test-health-webhook.mjs';
import { validRepo } from './core.mjs';
import { classifyRunLane, suiteIdForCase } from './test-health.mjs';

const minute = 60_000,
  WATCH_INTERVAL = 5 * minute,
  MAX_WATCHES = 50;
const normalize = (r) => r.toLowerCase();
const positive = (n) => Number.isSafeInteger(Number(n)) && Number(n) > 0;
export function healthQuery(input) {
  const repo = input.repo;
  if (!validRepo(repo)) throw Error('Choose owner/repository.');
  const scope = input.scope ?? 'all',
    period = input.period ?? 'day',
    branch = input.branch ?? '',
    lane = input.lane ?? 'suite';
  if (
    !['main', 'all', 'queue', 'other'].includes(scope) ||
    !['day', 'week', 'month'].includes(period) ||
    !['suite', 'checks', 'all'].includes(lane)
  )
    throw Error('Invalid trend period, branch scope or workflow lane.');
  if (typeof branch !== 'string' || branch.length > 300 || /[\x00-\x1f\x7f]/.test(branch))
    throw Error('Invalid branch filter.');
  return { repo: normalize(repo), scope, period, branch, lane };
}
export function createTestHealthService(
  dir,
  {
    store,
    readRepository,
    webhookSecret,
    clock = () => Date.now(),
    redact = (e) => String(e?.message || e).slice(0, 240),
  } = {},
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'watched-repositories.json');
  let watched = {};
  try {
    watched = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const active = new Map();
  let polling = false;
  const save = () => {
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(watched), { mode: 0o600 });
    renameSync(tmp, file);
  };
  const readAccess = async (repo) => {
    const meta = await readRepository(repo);
    if (!meta || (!meta.permissions?.pull && !meta.permissions?.push))
      throw Error('GitHub did not confirm access to this repository.');
    return meta;
  };
  function syncStatus(repo) {
    const row = watched[repo];
    return {
      state: active.has(repo) ? 'running' : row?.error ? 'failed' : row?.lastChecked ? 'complete' : 'idle',
      watched: !!row,
      lastChecked: row?.lastChecked ?? null,
      error: row?.error ?? null,
    };
  }
  async function startSync(repo, { limit = 30, before } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw Error('Choose a sync limit from 1 through 100.');
    if (before !== undefined && (typeof before !== 'string' || !Number.isFinite(Date.parse(before))))
      throw Error('Choose a valid historical end date.');
    const meta = await readAccess(repo);
    if (!positive(meta.id)) throw Error('GitHub did not confirm repository identity.');
    if (!Object.hasOwn(watched, repo) && Object.keys(watched).length >= MAX_WATCHES)
      throw Error('Monitoring supports up to 50 repositories per local workspace.');
    if (!watched[repo]) {
      watched[repo] = { repositoryId: meta.id, lastChecked: null, error: null };
      save();
    }
    if (watched[repo].repositoryId !== meta.id)
      throw Error('Repository identity changed. Remove and resubscribe before syncing.');
    if (active.has(repo)) return { status: 'running' };
    const controller = new AbortController();
    const done = (async () => {
      try {
        const result = await store.backfill(repo, {
          limit,
          ...(before ? { before } : {}),
          signal: controller.signal,
        });
        watched[repo].lastChecked = new Date(clock()).toISOString();
        watched[repo].error = result?.errors?.length
          ? result.errors.length + ' run attempts could not be read; other imported reports are retained.'
          : null;
      } catch (e) {
        watched[repo].lastChecked = new Date(clock()).toISOString();
        watched[repo].error = redact(e);
      } finally {
        active.delete(repo);
        if (watched[repo]) save();
      }
    })();
    active.set(repo, { controller, done });
    return { status: 'running' };
  }
  const webhook = createWebhookInbox(dir, {
    secret: webhookSecret,
    watched: (r) => Object.hasOwn(watched, r),
    clock,
    ingest: async (event) => {
      const meta = await readAccess(event.repo);
      if (meta.id !== event.repositoryId || watched[event.repo]?.repositoryId !== meta.id)
        throw Error('Repository identity mismatch.');
      if (active.has(event.repo)) await active.get(event.repo).done;
      // Never use URLs from GitHub's webhook payload; the configured client fetches the exact scoped run.
      await store.ingestRun(event.repo, event.runId, { attempt: event.attempt });
    },
  });
  async function tick() {
    if (polling) return;
    polling = true;
    try {
      await webhook.drain();
      // Catch up when the laptop restarts or misses a webhook. Bound work and keep it read-only.
      for (const repo of Object.keys(watched).filter(validRepo).slice(0, MAX_WATCHES)) {
        if (active.has(repo) || (Date.parse(watched[repo].lastChecked) || 0) > clock() - WATCH_INTERVAL)
          continue;
        try {
          await startSync(repo, { limit: 12 });
          await active.get(repo)?.done;
        } catch (e) {
          watched[repo].lastChecked = new Date(clock()).toISOString();
          watched[repo].error = redact(e);
          save();
        }
      }
    } finally {
      polling = false;
    }
  }
  function stop() {
    for (const x of active.values()) x.controller.abort();
  }
  return { startSync, syncStatus, tick, webhook, stop, readAccess, watchedRepos: () => Object.keys(watched) };
}
// Take only selected evidence, not arbitrary request text or full logs, into a paid worker.
export function compactRun(run, suiteId) {
  if (!run || !positive(run.runId) || !positive(run.attempt) || !/^([a-f0-9]{40})$/i.test(run.sha || ''))
    return null;
  const {
    repo,
    runId,
    attempt,
    sha,
    branch,
    event,
    workflow,
    conclusion,
    startedAt,
    completedAt,
    durationSeconds,
    runnerMinutes,
    estimatedCostUsd,
    costBasis,
    coveragePct,
    coverageScope,
    reportStatus,
    reportKind,
    environment,
    phases,
    cohortKey,
    testResult,
    selectionScope,
    reportedAt,
    createdAt,
    source,
  } = run;
  return {
    repo,
    runId,
    attempt,
    sha,
    branch,
    event,
    workflow,
    conclusion,
    startedAt,
    completedAt,
    durationSeconds,
    runnerMinutes,
    estimatedCostUsd,
    costBasis,
    coveragePct,
    coverageScope,
    reportStatus,
    reportKind,
    environment,
    phases,
    cohortKey,
    testResult,
    selectionScope,
    reportedAt,
    createdAt,
    source,
    tests: [...(run.tests || [])]
      .filter(
        (t) =>
          Number.isFinite(t.durationSeconds) && (!suiteId || suiteIdForCase(t, run.reportKind) === suiteId),
      )
      .sort((a, b) => b.durationSeconds - a.durationSeconds)
      .slice(0, 15)
      .map(({ id, durationSeconds, outcome }) => ({ id, durationSeconds, outcome })),
  };
}
export function healthActionSnapshot(store, input) {
  const { repo, scope, period, branch, lane } = healthQuery(input),
    kind = input.kind;
  if (!['investigate-tests', 'fix-test'].includes(kind) || !positive(input.runId) || !positive(input.attempt))
    throw Error('Choose a supported test-health action and exact run attempt.');
  const summary = store.summary(repo, { scope, period, lane, ...(branch ? { branch } : {}) }),
    detail = store.detail(repo, Number(input.runId), Number(input.attempt));
  if (
    !detail ||
    (branch && detail.branch !== branch) ||
    (scope !== 'all' && detail.branchScope && detail.branchScope !== scope) ||
    classifyRunLane(detail).lane !== 'suite' ||
    (lane !== 'all' && lane !== 'suite')
  )
    throw Error('Test run is no longer available in this view. Sync and try again.');
  if (
    input.suiteId != null &&
    (kind !== 'investigate-tests' ||
      input.testId != null ||
      input.warningId != null ||
      typeof input.suiteId !== 'string' ||
      input.suiteId.length > 400)
  )
    throw Error('Choose one suite to investigate.');
  const run = compactRun(detail, input.suiteId);
  if (!run || run.repo?.toLowerCase() !== repo) throw Error('Run identity could not be verified.');
  let warning, selectedTest, selectedSuite;
  const selected = input.testId != null ? detail.tests?.find((x) => x.id === input.testId) : null;
  if (input.testId != null && (typeof input.testId !== 'string' || input.testId.length > 400))
    throw Error('Choose a test.');
  if (kind === 'investigate-tests') {
    if (input.suiteId != null) {
      const suite = detail.suites?.find((s) => s.id === input.suiteId);
      if (suite?.status !== 'unhealthy' || suite.actionable !== true || !suite.baselineRuns?.length)
        throw Error(suite?.actionReason || 'Suite no longer meets actionable criteria.');
      const { baselineRuns, ...metrics } = suite;
      selectedSuite = metrics;
      warning = 'Suite ' + suite.id + ': ' + suite.reason;
    } else if (input.testId != null) {
      if (selected?.health?.status !== 'unhealthy' || selected.health.actionable !== true)
        throw Error(
          selected?.health?.actionReason ||
            'The test no longer meets actionable unhealthy criteria. Refresh first.',
        );
      warning = selected.health.reason;
    } else if (typeof input.warningId === 'string') {
      const alert = summary.alerts?.find(
        (a) =>
          a.id === input.warningId &&
          String(a.runId) === String(run.runId) &&
          Number(a.attempt) === Number(run.attempt),
      );
      if (!alert) throw Error('The trend changed. Refresh before investigating.');
      warning = alert.message;
    } else if (
      summary.alerts?.some(
        (a) => String(a.runId) === String(run.runId) && Number(a.attempt) === Number(run.attempt),
      )
    )
      warning = summary.alerts.find(
        (a) => String(a.runId) === String(run.runId) && Number(a.attempt) === Number(run.attempt),
      ).message;
    else {
      const flagged = detail.tests?.find(
        (t) => t.health?.regression === true && t.health.actionable === true,
      );
      if (!flagged) throw Error('No actionable test regression or current trend to investigate.');
      warning = flagged.health.reason;
    }
  } else {
    if (selected?.health?.status !== 'unhealthy' || selected.health.actionable !== true)
      throw Error(
        selected?.health?.actionReason ||
          'The test no longer meets actionable unhealthy criteria. Refresh first.',
      );
    const t = selected;
    selectedTest = {
      id: t.id,
      reason: t.health.reason,
      latestSeconds: t.durationSeconds ?? t.health.latestSeconds,
      baselineMedianSeconds: t.health.baselineMedianSeconds,
      baselineP95Seconds: t.health.baselineP95Seconds,
      baselineSamples: t.health.baselineSamples,
      deltaSeconds: t.health.deltaSeconds,
      deltaPct: t.health.deltaPct,
      estimatedRecoverableSeconds: t.health.estimatedRecoverableSeconds,
    };
  }
  // Use the same attempt identities as the assessment, even for older runs.
  const matches = selectedSuite
    ? detail.suites.find((s) => s.id === selectedSuite.id).baselineRuns
    : detail.baselineRuns;
  const baseline = [];
  if (matches?.length) {
    for (const x of matches) {
      const prior = compactRun(store.detail(repo, x.runId, x.attempt), selectedSuite?.id);
      if (prior) baseline.push(prior);
    }
  } else {
    // Trend alerts can also compare attempts without a complete case report.
    const seen = new Set([String(run.runId)]);
    const dateOf = (x) => Date.parse(x.completedAt ?? x.reportedAt ?? x.createdAt);
    for (let page = 1; baseline.length < 20; page++) {
      const history = store.runs(repo, { scope: 'all', lane: 'suite', page, pageSize: 100 });
      for (const x of history.items) {
        if (seen.has(String(x.runId)) || !(dateOf(x) < dateOf(run))) continue;
        const passed =
          (x.conclusion === 'success' && (!x.testResult || x.testResult === 'Passed')) ||
          (x.source === 'ledger-baseline' &&
            x.conclusion === null &&
            x.reportStatus === 'available' &&
            x.testResult === 'Passed' &&
            x.jobs?.some((j) => j.conclusion === 'success'));
        const comparable = run.cohortKey
          ? x.cohortKey === run.cohortKey
          : x.workflow === run.workflow &&
            x.workflowPath === detail.workflowPath &&
            x.event === run.event &&
            x.coverageScope === run.coverageScope &&
            x.reportKind === run.reportKind &&
            JSON.stringify(x.environment) === JSON.stringify(run.environment);
        if (!passed || !comparable) continue;
        seen.add(String(x.runId));
        baseline.push(compactRun(store.detail(repo, x.runId, x.attempt) || x));
        if (baseline.length === 20) break;
      }
      if (!history.hasMore || history.page < page) break;
    }
  }
  if (!baseline.length) throw Error('There is not enough recorded history to support this investigation.');
  return {
    repo,
    kind,
    scope: (branch ? scope + ' · ' + branch : scope) + ' · ' + lane,
    period,
    warning,
    selectedTest,
    selectedSuite,
    run,
    baseline,
  };
}
