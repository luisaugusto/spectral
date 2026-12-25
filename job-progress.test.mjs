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
