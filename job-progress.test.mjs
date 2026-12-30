import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandLabel, createCommandTracker, updateJobProgress } from './job-progress.mjs';

test('command progress shows activity, deduplicates unchanged output and excludes args, IDs and logs', () => {
  const events = [],
    progress = {};
  let clock = 0;
  const tracker = createCommandTracker(
    (e) => {
      events.push(e);
      updateJobProgress(progress, e);
    },
    {
      now: () => new Date(Date.UTC(2026, 11, 15, 17, 0, clock++)).toISOString(),
      makeId: () => '11111111-1111-4111-8111-111111111111',
    },
  );
  const c = tracker.started(['/bin/sh', '-c', 'API_KEY=sample-secret; xcodebuild test > .spectral/full.log']);
  assert.equal(progress.command.label, 'Xcode build or test');
  assert.equal(progress.command.state, 'running');
  assert.equal(progress.lastOutputAt, undefined);
  tracker.received({ id: 'private-provider-job', state: 'running' }, c);
  tracker.received({ id: 'private-provider-job', state: 'running', stdout: 'Private log data' });
  const last = progress.lastOutputAt;
  assert.ok(last);
  tracker.received({ id: 'private-provider-job', state: 'running', stdout: 'Private log data' });
  assert.equal(progress.lastOutputAt, last);
  tracker.received({ id: 'private-provider-job', exit_code: 0, stdout: 'Private log data' });
  assert.equal(progress.command.state, 'succeeded');
  assert.equal(progress.lastOutputAt, last);
  tracker.received({ id: 'private-provider-job', exit_code: 0, stdout: 'Private log data' });
  assert.equal(events.length, 3);
  assert.doesNotMatch(
    JSON.stringify(events),
    /private-provider-job|Private log data|sample-secret|full\.log/,
  );
});

test('older completions cannot clear the latest running command; failures and patch saves are distinct', () => {
  const progress = {};
  const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const at = '2026-12-15T17:00:00.000Z',
    later = '2026-12-15T17:00:01.000Z';
  assert.equal(commandLabel(['/tmp/token-like-unknown-program', 'secret']), 'Remote command');
  updateJobProgress(progress, { kind: 'commandStarted', id: a, label: 'Git command', at });
  updateJobProgress(progress, { kind: 'commandStarted', id: b, label: 'Xcode tool', at: later });
  updateJobProgress(progress, {
    kind: 'commandObserved',
    id: a,
    at: later,
    hasOutput: true,
    done: true,
    exitCode: 0,
  });
  assert.equal(progress.command.state, 'running');
  assert.equal(progress.lastOutputAt, later);
  updateJobProgress(progress, {
    kind: 'commandObserved',
    id: b,
    at: later,
    hasOutput: false,
    done: true,
    exitCode: 65,
  });
  assert.equal(progress.command.state, 'failed');
  updateJobProgress(progress, { kind: 'patchSaved', at: later });
  assert.equal(progress.patchSavedAt, later);
  assert.equal(
    updateJobProgress(progress, { kind: 'commandStarted', id: a, at: later, label: 'user-supplied-secret' }),
    false,
  );
});

test('last failure preserves safe diagnostic category and exit status after subsequent commands, never raw error text', () => {
  const events = [],
    progress = {};
  let n = 0;
  const tracker = createCommandTracker(
    (e) => {
      events.push(e);
      updateJobProgress(progress, e);
    },
    { makeId: () => String(++n).repeat(8) + '-1111-4111-8111-111111111111' },
  );
  const failed = tracker.started(['xcodebuild', 'test', 'secret argument']);
  tracker.received(
    {
      job_id: 'private-job-id',
      state: 'failed',
      exit_code: 65,
      stderr: 'XCTAssertFalse failed: private content ghp_12345678901234567890',
    },
    failed,
  );
  assert.deepEqual(progress.lastFailure, {
    label: 'Xcode build or test',
    at: progress.command.finishedAt,
    exitCode: 65,
    category: 'XCTAssertFalse failed',
  });
  const successful = tracker.started(['git', 'status']);
  tracker.received({ job_id: 'another-private-id', exit_code: 0 }, successful);
  assert.equal(progress.command.state, 'succeeded');
  assert.equal(progress.lastFailure.category, 'XCTAssertFalse failed');
  assert.doesNotMatch(JSON.stringify({ events, progress }), /private|ghp_|secret argument/);
  const failure = tracker.started(['bash']);
  tracker.failed(failure, new Error('Permission denied: arbitrary sensitive input'));
  assert.equal(progress.command.state, 'failed');
  assert.equal(progress.lastFailure.category, 'Permission or authentication failure');
  assert.doesNotMatch(JSON.stringify({ events, progress }), /sensitive input/);
});

test('late async test failures retain their own safe label without overwriting newer command state or newer failure', () => {
  const events = [];
  const progress = {};
  let n = 0,
    tick = 0;
  const tracker = createCommandTracker(
    (event) => {
      events.push(event);
      updateJobProgress(progress, event);
    },
    {
      makeId: () => String(++n).repeat(8) + '-1111-4111-8111-111111111111',
      now: () => new Date(Date.UTC(2026, 11, 30, 20, 0, tick++)).toISOString(),
    },
  );
  const testCommand = tracker.started(['xcodebuild', 'test', 'sensitive']);
  tracker.received({ job_id: 'private-test-job', state: 'running' }, testCommand);
  const git = tracker.started(['git', 'diff']);
  tracker.received({ job_id: 'private-git-job', exit_code: 0 }, git);
  tracker.received({ job_id: 'private-test-job', exit_code: 65, stderr: 'XCTAssertFalse failed: sensitive' });
  assert.deepEqual(progress.lastFailure, {
    label: 'Xcode build or test',
    at: events.at(-1).at,
    exitCode: 65,
    category: 'XCTAssertFalse failed',
  });
  assert.equal(progress.command.id, git.id);
  assert.equal(progress.command.state, 'succeeded');
  const later = tracker.started(['bash']);
  tracker.failed(later, new Error('Permission denied: sensitive'));
  const latestFailure = { ...progress.lastFailure };
  tracker.received({
    job_id: 'private-test-job',
    exit_code: 65,
    stderr: 'XCTAssertFalse failed: extra sensitive output',
  });
  assert.deepEqual(
    progress.lastFailure,
    latestFailure,
    'duplicate completed poll does not replace newer failure',
  );
  assert.equal(events.at(-1).done, false);
  updateJobProgress(progress, {
    kind: 'commandObserved',
    id: testCommand.id,
    label: 'Xcode build or test',
    at: '2026-12-30T19:59:59.000Z',
    done: true,
    exitCode: 65,
  });
  assert.deepEqual(
    progress.lastFailure,
    latestFailure,
    'out-of-order observation cannot replace newer failure',
  );
  updateJobProgress(progress, {
    kind: 'commandObserved',
    id: testCommand.id,
    label: 'sensitive arbitrary label',
    at: '2026-12-30T21:00:00.000Z',
    done: true,
    exitCode: 1,
    errorCategory: 'sensitive raw error',
  });
  assert.deepEqual(progress.lastFailure, latestFailure, 'unrecognized labels cannot be persisted');
  assert.doesNotMatch(JSON.stringify({ events, progress }), /private-|sensitive/);
});
