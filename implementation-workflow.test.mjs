import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  designDecisionContext,
  validateImplementationStage,
  verifyDesignApprovals,
} from './implementation-workflow.mjs';
import { execute, loadWorkInputs, prompt, diffDigest } from './worker.mjs';

const issue = (n = 7, ready = true) => ({
  number: n,
  state: 'open',
  title: 'Update the settings page',
  body: 'A visible change.',
  labels: ready ? [{ name: 'design ready' }] : [],
});
const comment = (id, body, login = 'owner') => ({
  id,
  user: { login },
  body,
  created_at: '2026-12-24T08:00:00Z',
  updated_at: '2026-12-24T08:00:00Z',
});
const proposal = comment(20, '### Spectral design proposal\n\nOption A or B.');
const choice = comment(21, 'Implement option B.');

test('unsupported runner requests are rejected before contacting GitHub or starting a NoMac rental', async () => {
  for (const runner of ['codex-cloud', 'nonsense', null]) {
    await assert.rejects(
      execute({ repo: 'owner/repo', runner }, null, null, null, null, null),
      /Unsupported runner/,
    );
  }
});

test('only authenticated owner replies after the latest real proposal count as decision evidence', () => {
  const ordered = designDecisionContext(
    issue(),
    [choice, proposal, comment(22, 'Use A', 'stranger'), comment(23, '### Spectral implementation\nResult')],
    'owner',
  );
  // Input order does not matter; IDs distinguish equal timestamps.
  assert.equal(ordered.ready, true); // choice #21 follows proposal #20
  assert.deepEqual(
    ordered.replies.map((c) => c.id),
    [21],
  );
  assert.equal(
    designDecisionContext(
      issue(),
      [proposal, comment(19, 'Use A'), comment(22, 'Use B', 'stranger')],
      'owner',
    ).ready,
    false,
  );
  assert.equal(designDecisionContext(issue(7, false), [proposal, choice], 'owner').ready, false);
  assert.equal(
    designDecisionContext(issue(), [comment(20, proposal.body, 'stranger'), choice], 'owner').ready,
    false,
  );
  assert.equal(
    designDecisionContext(issue(), [proposal, choice, comment(24, proposal.body)], 'owner').ready,
    false,
  );
});

test('new backend work implements, new UI proposals stop at design, and a chosen direction enables UI implementation', () => {
  const none = designDecisionContext(issue(), [], 'owner');
  const selected = designDecisionContext(issue(), [proposal, choice], 'owner');
  const design = { stage: 'design', uiIssues: [7], uiDecisions: [], visualChanged: true };
  assert.deepEqual(validateImplementationStage(design, [none]), { stage: 'design', approvals: [] });
  const backend = { stage: 'implement', uiIssues: [], uiDecisions: [], visualChanged: false };
  assert.deepEqual(validateImplementationStage(backend, [none]), { stage: 'implement', approvals: [] });
  const ui = {
    stage: 'implement',
    uiIssues: [7],
    uiDecisions: [{ issue: 7, commentId: 21 }],
    visualChanged: true,
  };
  assert.throws(() => validateImplementationStage(ui, [none]), /requires a design proposal/);
  assert.deepEqual(validateImplementationStage(ui, [selected]).approvals, [
    { issue: 7, commentId: 21, digest: selected.digest },
  ]);
  assert.throws(
    () => validateImplementationStage({ ...ui, uiDecisions: [{ issue: 7, commentId: 20 }] }, [selected]),
    /verified owner decision/,
  );
  assert.throws(
    () => validateImplementationStage({ ...ui, visualChanged: false }, [selected]),
    /consistently report/,
  );
  assert.throws(() => validateImplementationStage({ ...ui, uiIssues: [9] }, [selected]), /issue scope/);
  assert.throws(
    () => validateImplementationStage(design, [selected], { continuation: true }),
    /invalid design stage/,
  );
});

test('mixed batch cannot silently implement unreviewed UI or cite a decision from another issue', () => {
  const reviewed = designDecisionContext(issue(7), [proposal, choice], 'owner');
  const unreviewed = designDecisionContext(issue(8), [], 'owner');
  const backend = designDecisionContext(issue(9), [], 'owner');
  const contexts = [reviewed, unreviewed, backend];
  const ui = {
    stage: 'implement',
    uiIssues: [7, 8],
    uiDecisions: [
      { issue: 7, commentId: 21 },
      { issue: 8, commentId: 21 },
    ],
    visualChanged: true,
  };
  assert.throws(() => validateImplementationStage(ui, contexts), /requires a design proposal/);
  assert.equal(
    validateImplementationStage(
      { stage: 'design', uiIssues: [7, 8], uiDecisions: [], visualChanged: true },
      contexts,
    ).stage,
    'design',
  );
  assert.equal(
    validateImplementationStage({ ...ui, uiIssues: [7], uiDecisions: [{ issue: 7, commentId: 21 }] }, [
      reviewed,
      backend,
    ]).stage,
    'implement',
  );
});

test('selected owner decision digest is checked again before publication and binds review approval', async () => {
  const context = designDecisionContext(issue(), [proposal, choice], 'owner');
  const spec = {
    repo: 'owner/repo',
    owner: 'owner',
    designApprovals: [{ issue: 7, commentId: 21, digest: context.digest }],
  };
  const calls = [];
  const read = async (route) => {
    calls.push(route);
    return issue();
  };
  const readPages = async (route) => {
    calls.push(route);
    return [proposal, choice];
  };
  await verifyDesignApprovals(spec, { read, readPages });
  assert.deepEqual(calls, ['repos/owner/repo/issues/7', 'repos/owner/repo/issues/7/comments?per_page=100']);
  for (const discussion of [
    [proposal, { ...choice, body: 'Use A now' }],
    [proposal, choice, comment(30, 'Hold off')],
    [proposal],
  ]) {
    await assert.rejects(
      verifyDesignApprovals(spec, { read, readPages: async () => discussion }),
      /changed during the job/,
    );
  }
  assert.notEqual(
    diffDigest(spec, 'patch'),
    diffDigest({ ...spec, designApprovals: [{ ...spec.designApprovals[0], commentId: 20 }] }, 'patch'),
  );
});

test('standalone PR repair uses PR verified head and PR discussion only, not issue comment receipts', async () => {
  const head = 'a'.repeat(40),
    p = { number: 90, sha: head, head: 'fix', base: 'main' };
  const job = { repo: 'owner/repo', kind: 'fix-checks', issue: null, pr: 90 };
  const row = {
    number: 90,
    state: 'open',
    title: 'Bot release',
    body: 'PR description',
    head: { sha: head, ref: 'fix', repo: { full_name: 'owner/repo' } },
    base: { ref: 'main' },
  };
  const calls = [];
  const read = async (route) => {
    calls.push(route);
    return row;
  };
  const readPages = async (route) => {
    calls.push(route);
    return [choice];
  };
  const data = await loadWorkInputs(job, p, 'owner', { read, readPages });
  assert.deepEqual(data.numbers, []);
  assert.deepEqual(data.issueNotes, []);
  assert.equal(data.issueData.title, 'Bot release');
  assert.deepEqual(calls, ['repos/owner/repo/pulls/90', 'repos/owner/repo/issues/90/comments?per_page=100']);
  const message = prompt(job, row, data.comments, 'owner', head, 'base', p, '');
  assert.match(message, /"issue":null,"pullRequest":90/);
  assert.doesNotMatch(message, /If you implemented a concrete request from an issue comment/);
  await assert.rejects(
    loadWorkInputs(job, p, 'owner', {
      read: async () => ({ ...row, head: { ...row.head, sha: 'b'.repeat(40) } }),
      readPages,
    }),
    /selected PR changed/,
  );
  await assert.rejects(
    loadWorkInputs({ ...job, kind: 'implement' }, p, 'owner', { read, readPages }),
    /Choose an issue/,
  );
});

test('unified prompt explicitly asks for UI evaluation and a clear cited choice before implementing', () => {
  const text = prompt(
    { kind: 'implement', issue: 7 },
    issue(),
    [proposal, choice],
    'owner',
    'head',
    'base',
    null,
    '',
  );
  assert.match(text, /Unified Implement workflow/);
  assert.match(text, /clear subsequent owner choice/);
  assert.match(text, /uiDecisions/);
  assert.match(text, /Implement option B/);
  assert.match(text, /never the design stage/);
  assert.match(text, /For non-iOS repositories do not boot an unrelated Simulator/);
  assert.match(text, /web or desktop UI/);
});
