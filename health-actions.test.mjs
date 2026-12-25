import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHealthJob,
  healthDigest,
  healthOutputSchema,
  healthPrompt,
  validateHealthResult,
  verifyHealthTarget,
  healthIssueDraft,
  healthPRDescription,
  createHealthIssue,
} from './health-actions.mjs';
import { execute, diffDigest, refreshImplementationReview } from './worker.mjs';
const sha = 'a'.repeat(40),
  other = 'b'.repeat(40);
const run = (runId, attempt = 1, rest = {}) => ({
  repo: 'owner/repo',
  runId,
  attempt,
  sha: runId === '100' ? sha : other,
  workflow: 'iOS tests',
  conclusion: 'success',
  durationSeconds: 2000,
  ...rest,
});
const selected = {
  id: 'GameJournalUITests/SessionEditorUITests/testSlow',
  latestSeconds: 14,
  baselineMedianSeconds: 8,
  baselineP95Seconds: 10,
  baselineSamples: 8,
};
const job = (kind, replace = {}) => ({
  repo: 'owner/repo',
  kind,
  issue: null,
  pr: null,
  id: 'test-job',
  health: {
    repo: 'owner/repo',
    kind,
    scope: 'iOS tests',
    period: 30,
    warning: { reason: 'duration is rising' },
    selectedTest: selected,
    run: run('100', 2),
    baseline: [run('99'), run('98')],
    ...replace,
  },
});
const citation = [
  { runId: '100', attempt: 2 },
  { runId: '99', attempt: 1 },
];
const proposal = {
  outcome: 'done',
  summary: 'UI wait grew after recent changes.',
  evidence: 'Current run exceeded comparable history.',
  sourceRuns: citation,
  solutions: [
    {
      proposal: 'Inspect wait helper',
      reason: 'Repeated waits account for time.',
      validation: 'Run the same selected test before and after.',
    },
  ],
};
const fix = {
  outcome: 'done',
  summary: 'Avoid redundant polling.',
  evidence: 'Measured focused test both times.',
  sourceRuns: citation,
  preservedAssertions: 'Same UI entry and persisted score assertions.',
  validationEvidence: 'The same named test passed on both snapshots.',
};

test('health job requires current repo-scoped evidence, exact run attempts, valid selected test and no linked issue', async () => {
  const normalized = normalizeHealthJob(job('fix-test'));
  assert.equal(normalized.latest.runId, '100');
  assert.equal(normalized.latest.attempt, 2);
  assert.equal(normalized.selectedTest.id, selected.id);
  for (const invalid of [
    { ...job('fix-test'), issue: 1 },
    job('fix-test', { repo: 'other/repo' }),
    job('fix-test', { run: run('100', 0) }),
    job('fix-test', { baseline: [run('99', 1, { repo: 'other/repo' })] }),
    job('fix-test', { baseline: [] }),
    job('fix-test', { selectedTest: { ...selected, id: 'foo\nbar' } }),
    job('fix-test', { selectedTest: null }),
    job('investigate-tests', { warning: null }),
  ]) {
    assert.throws(() => normalizeHealthJob(invalid));
    // No GitHub or NoMac calls: invalid job is rejected at actual worker entry.
    await assert.rejects(execute(invalid, { pr: null }, null, null, null, null));
  }
  assert.equal(healthDigest(normalized), healthDigest(normalizeHealthJob(job('fix-test'))));
});

test('investigation evidence only cites supplied report attempts and creates one repo issue using verified links', async () => {
  const health = normalizeHealthJob(job('investigate-tests'));
  const verified = validateHealthResult(health, {
    ...proposal,
    summary: 'Check @stranger and https://unknown.example/log and Fixes #99.',
  });
  const draft = healthIssueDraft(health, verified, sha);
  assert.match(draft.body, /Proposed improvements/);
  assert.match(draft.body, /https:\/\/github.com\/owner\/repo\/actions\/runs\/100\/attempts\/2/);
  assert.doesNotMatch(draft.body, /https:\/\/unknown.example|@stranger|Fixes #99/);
  const calls = [];
  const opened = await createHealthIssue(health, verified, sha, {
    write: async (...args) => {
      calls.push(args);
      return { number: 12, html_url: 'https://github.com/owner/repo/issues/12' };
    },
  });
  assert.deepEqual(opened, { number: 12, url: 'https://github.com/owner/repo/issues/12' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'repos/owner/repo/issues');
  assert.ok(calls[0].includes('POST'));
  await assert.rejects(
    createHealthIssue(health, verified, sha, {
      write: async () => ({ number: 12, html_url: 'https://github.com/other/repo/issues/12' }),
    }),
    /did not confirm/,
  );
  for (const sourceRuns of [
    [citation[0]],
    [citation[0], citation[0]],
    [{ runId: '100', attempt: 1 }, citation[1]],
    [citation[1], { runId: '98', attempt: 1 }],
    [citation[0], { runId: 'no', attempt: 1 }],
  ]) {
    assert.throws(() => validateHealthResult(health, { ...proposal, sourceRuns }));
  }
  assert.throws(() => validateHealthResult(health, { ...proposal, solutions: [] }), /proposed solutions/);
});

test('fix drafts contain measured validation and exact report links, never issue closing directives', () => {
  const health = normalizeHealthJob(job('fix-test'));
  const verified = validateHealthResult(health, { ...fix, summary: 'Fixes #999: optimize selected test' });
  assert.throws(
    () => validateHealthResult(health, { ...fix, preservedAssertions: '' }),
    /Missing preserved assertions/,
  );
  assert.throws(() => healthPRDescription(health, verified, null, sha), /Missing verified test measurement/);
  const measurement = {
    testId: selected.id,
    metric: 'reported selected-case duration',
    beforeSeconds: 14,
    afterSeconds: 10,
    savedPct: 100 * (1 - 10 / 14),
  };
  const draft = healthPRDescription(health, verified, measurement, sha);
  assert.match(draft.body, /14\.000 s → 10\.000 s/);
  assert.match(draft.body, /normal CI suite and coverage gate/);
  assert.doesNotMatch(draft.body, /Fixes #999|Closes #null|Closes #999/);
  const review = { repo: 'owner/repo', issue: null, healthEvidence: { health, verified, measurement } };
  assert.notEqual(
    diffDigest(review, 'diff'),
    diffDigest(
      {
        ...review,
        healthEvidence: { ...review.healthEvidence, measurement: { ...measurement, afterSeconds: 12 } },
      },
      'diff',
    ),
  );
});

test('health fixes recheck exact default branch and may not refresh stale measured patches', async () => {
  const spec = { repo: 'owner/repo', base: sha, baseRef: 'trunk' };
  const call = [];
  const read = async (path) => {
    call.push(path);
    return path.includes('branches/')
      ? { commit: { sha } }
      : { permissions: { push: true }, default_branch: 'trunk' };
  };
  await verifyHealthTarget(spec, { read });
  assert.deepEqual(call, ['repos/owner/repo', 'repos/owner/repo/branches/trunk']);
  await assert.rejects(
    verifyHealthTarget(spec, {
      read: async (path) =>
        path.includes('branches/')
          ? { commit: { sha: other } }
          : { permissions: { push: true }, default_branch: 'trunk' },
    }),
    /branch advanced/,
  );
  await assert.rejects(
    verifyHealthTarget(spec, {
      read: async () => ({ permissions: { push: false }, default_branch: 'trunk' }),
    }),
    /write access/,
  );
  await assert.rejects(
    refreshImplementationReview({ healthEvidence: {}, head: sha, base: sha }, 'diff', null, null, other),
    /fresh paired measurement/,
  );
});
test('prompt and structured result schema make investigation read-only and fix proof mandatory', () => {
  const investigate = normalizeHealthJob(job('investigate-tests'));
  const repair = normalizeHealthJob(job('fix-test'));
  assert.match(
    healthPrompt(investigate, sha, 'trunk', '/tmp/spectral-checkout'),
    /No source changes, patch, commit/,
  );
  assert.doesNotMatch(
    healthPrompt(investigate, sha, 'trunk', '/tmp/spectral-checkout'),
    /measure_test phase candidate/,
  );
  assert.match(healthPrompt(repair, sha, 'trunk', '/tmp/spectral-checkout'), /measure_test phase candidate/);
  assert.match(healthPrompt(repair, sha, 'trunk', '/tmp/spectral-checkout'), /Do not run the entire suite/);
  assert.ok(
    healthOutputSchema({ properties: {}, required: [] }, repair.kind).required.includes(
      'preservedAssertions',
    ),
  );
});
