import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  captureTree,
  createHealthMeasurer,
  validateMeasureArgv,
  selectedPass,
  verifyMeasurement,
  rejectObviousWeakening,
} from './health-measure.mjs';
const head = 'a'.repeat(40),
  baseTree = 'b'.repeat(40),
  candidateTree = 'c'.repeat(40);
const testId = 'GameJournalUITests/SessionEditorUITests/testSlow';
const argv = ['xcodebuild', '-project', 'GameJournal.xcodeproj', 'test', '-only-testing:' + testId];
const pass = (seconds, id = 'job1') => ({
  id,
  exit_code: 0,
  stdout: "Test Case '-[SessionEditorUITests testSlow]' passed (" + seconds + ' seconds).',
});
const proofFixture = () => {
  const commandDigest = createHash('sha256').update(JSON.stringify(argv)).digest('hex');
  return [
    {
      phase: 'baseline',
      testId,
      head,
      tree: baseTree,
      baseTree,
      commandDigest,
      wallSeconds: 20,
      caseSeconds: 10,
      passed: true,
    },
    {
      phase: 'candidate',
      testId,
      head,
      tree: candidateTree,
      baseTree,
      commandDigest,
      wallSeconds: 16,
      caseSeconds: 7,
      passed: true,
    },
  ];
};
const expected = { testId, head, baseTree, candidateTree };
test('focused selector and result must name the selected case and not bypass test execution', () => {
  assert.match(validateMeasureArgv(argv, testId), /^[a-f0-9]{64}$/);
  for (const cmd of [
    ['bash', '-c', 'echo testSlow passed'],
    ['xcodebuild', 'test'],
    ['xcodebuild', 'test-without-building', '-only-testing:' + testId],
    ['xcodebuild', 'test', '-skip-testing:testSlow'],
    ['npm', 'test', '--passWithNoTests', 'testSlow'],
    ['node', '--test', 'anotherTest'],
  ])
    assert.throws(() => validateMeasureArgv(cmd, testId));
  assert.equal(selectedPass(pass(10).stdout, testId).caseSeconds, 10);
  assert.equal(selectedPass('Tests passed, 0 failed', testId), null);
  assert.equal(selectedPass('testSlow skipped (2 seconds)', testId), null);
  assert.equal(selectedPass('testSlow failed\ntestSlow passed', testId), null);
  assert.equal(selectedPass('pkg.TestSuite/testFaster passed', 'pkg.TestSuite/test'), null);
  assert.notEqual(selectedPass('pkg.Suite/testName PASSED', 'pkg.Suite/testName'), null);
});
test('one paired measurement is host-observed, requires staged candidate tree, and rejects extra trials', async () => {
  let tree = baseTree,
    clock = 0;
  const calls = [],
    proofs = [];
  const measurer = createHealthMeasurer({
    testId,
    head,
    now: () => clock,
    send: (p) => proofs.push(p),
    run: async (args) => {
      calls.push(args);
      return { exit_code: 0, stdout: [head, baseTree, tree].join('\n') + '\n' };
    },
    wait: async () => pass(10, 'job-baseline'),
    execute: async (args, timeout) => {
      assert.deepEqual(args, argv);
      assert.equal(timeout, 600);
      clock += 10000;
      return tree === baseTree ? { id: 'job-baseline', state: 'running' } : pass(7, 'job-candidate');
    },
  });
  await assert.rejects(measurer.start('candidate', argv, 600), /baseline first/);
  const first = await measurer.start('baseline', argv, 600);
  assert.equal(first.id, 'job-baseline');
  assert.equal(proofs.length, 0);
  clock += 5000;
  await measurer.observe(pass(10, 'job-baseline'));
  assert.equal(proofs.length, 1);
  assert.equal(proofs[0].tree, baseTree);
  await assert.rejects(measurer.start('baseline', argv, 600), /Only one/);
  tree = candidateTree;
  await assert.rejects(measurer.start('candidate', [...argv, '-quiet'], 600), /identical/);
  await measurer.start('candidate', argv, 600);
  assert.equal(proofs.length, 2);
  assert.equal(proofs[1].tree, candidateTree);
  assert.equal(verifyMeasurement(proofs, expected).afterSeconds, 7);
  assert.equal(calls.length, 4);
  await assert.rejects(measurer.start('candidate', argv, 600), /Only one/);
});
test('baseline must be pristine, measurement cannot mutate tree, no visible selected pass gives no proof', async () => {
  const setup = (initial, mutate = false, output = pass(10)) => {
    let tree = initial,
      clock = 0;
    const proofs = [];
    const measurer = createHealthMeasurer({
      testId,
      head,
      now: () => clock,
      send: (p) => proofs.push(p),
      run: async () => ({ exit_code: 0, stdout: [head, baseTree, tree].join('\n') }),
      execute: async () => {
        clock += 10000;
        if (mutate) tree = candidateTree;
        return output;
      },
    });
    return { measurer, proofs };
  };
  const dirty = setup(candidateTree);
  await assert.rejects(dirty.measurer.start('baseline', argv, 600), /unchanged pinned source/);
  const mutated = setup(baseTree, true);
  await assert.rejects(mutated.measurer.start('baseline', argv, 600), /unchanged pinned source/);
  assert.equal(mutated.proofs.length, 0);
  const skipped = setup(baseTree, false, { exit_code: 0, id: 'job', stdout: 'testSlow skipped' });
  await assert.rejects(skipped.measurer.start('baseline', argv, 600), /did not show/);
  assert.equal(skipped.proofs.length, 0);
  await assert.rejects(
    captureTree(async () => ({ exit_code: 1, stdout: '' })),
    /unstaged or untracked/,
  );
});
test('measurement must match exact materialized patch, same command and meaningful speed gain', () => {
  const proofs = proofFixture();
  const m = verifyMeasurement(proofs, expected);
  assert.equal(m.metric, 'reported selected-case duration');
  assert.ok(Math.abs(m.savedPct - 30) < 1e-8);
  for (const bad of [
    [proofs[0]],
    [proofs[0], { ...proofs[1], tree: 'd'.repeat(40) }],
    [proofs[0], { ...proofs[1], commandDigest: 'd'.repeat(64) }],
    [proofs[0], { ...proofs[1], caseSeconds: 10 }],
    [proofs[0], { ...proofs[1], passed: false }],
    [proofs[0], { ...proofs[1], testId: 'other/test' }],
  ])
    assert.throws(() => verifyMeasurement(bad, expected));
  assert.throws(() => rejectObviousWeakening('+    throw XCTSkip("skip this slow test")'), /test skip/);
  assert.throws(() => rejectObviousWeakening('+test.only("fast", ()=>{})'), /test skip/);
  assert.doesNotThrow(() => rejectObviousWeakening('-    wait()\n+    await condition()'));
});
test('selectors and passing output distinguish suites with identical method names', () => {
  const other = testId.replace('SessionEditorUITests', 'ListUITests');
  assert.throws(() => validateMeasureArgv(['xcodebuild', 'test', '-only-testing:' + other], testId));
  assert.equal(selectedPass('ListUITests.testSlow passed (1 second)', testId), null);
  assert.equal(selectedPass('-[ListUITests testSlow] passed (1 second)', testId), null);
  assert.equal(selectedPass('SessionEditorUITests.testSlow passed (1 second)', testId).caseSeconds, 1);
  assert.equal(selectedPass('other.Suite.testSlow PASSED', 'pkg.Suite/testSlow'), null);
  assert.ok(selectedPass('pkg.Suite.testSlow PASSED', 'pkg.Suite/testSlow'));
});
test('pending elapsed measurements stop at independent completion even with late job requests', async () => {
  let clock = 0,
    tree = baseTree;
  const proofs = [],
    cmd = ['node', '--test', '--test-name-pattern=sample'];
  const m = createHealthMeasurer({
    testId: 'sample',
    head,
    now: () => clock,
    send: (p) => proofs.push(p),
    run: async () => ({ exit_code: 0, stdout: [head, baseTree, tree].join('\n') }),
    execute: async () => ({ id: 'pending', state: 'running' }),
    wait: async () => {
      clock += 40000;
      return { exit_code: 0, stdout: 'ok sample' };
    },
  });
  for (const phase of ['baseline', 'candidate']) {
    await m.start(phase, cmd, 90);
    if (phase === 'baseline') clock += 80000;
    await m.observe({ id: 'pending', exit_code: 0, stdout: 'ok sample' });
    tree = candidateTree;
  }
  assert.deepEqual(
    proofs.map((p) => p.wallSeconds),
    [40, 40],
  );
  assert.throws(() => verifyMeasurement(proofs, { ...expected, testId: 'sample' }), /meaningful/);
});
