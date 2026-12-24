import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingActions } from './public/pending.js';
import { actionReceipts } from './action-receipts.mjs';

function browser() {
  const buttons = [],
    data = new Map();
  const env = {
    crypto,
    document: { querySelectorAll: () => buttons, getElementById: () => null },
    sessionStorage: { setItem: (k, v) => data.set(k, v), getItem: (k) => data.get(k) },
  };
  function button() {
    const b = {
      textContent: 'Implement',
      disabled: false,
      setAttribute(k, v) {
        this[k] = v;
      },
    };
    buttons.push(b);
    return b;
  }
  return { env, button };
}
test('equivalent controls lock synchronously and survive stale results and navigation', async () => {
  const { env, button } = browser(),
    calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const request = async (path, body) => {
    if (path === '/api/job-details') return { progress: { state: 'running' } };
    calls.push(body);
    return promise;
  };
  const tracker = pendingActions('board', request, assert.fail, () => {}, env);
  const key = 'org/project:issue-1:implement';
  const a = tracker.bind(button(), key),
    b = tracker.bind(button(), key),
    other = tracker.bind(button(), 'other');
  const activate = () => tracker.send(key, { repo: 'org/project' }, '/api/action', { kind: 'implement' });
  const first = activate();
  assert.ok(a.disabled && b.disabled && !other.disabled);
  assert.equal(a['aria-busy'], 'true');
  assert.equal(b.textContent, 'Starting…');
  await activate();
  assert.equal(calls.length, 1);
  resolve({ run: { id: 'new' } });
  await first;
  tracker.reconcile('org/project', (item) => item.job === 'old');
  assert.equal(a.textContent, 'Confirming…');
  assert.ok(b.disabled);
  const restored = pendingActions('board', request, assert.fail, () => {}, env);
  const c = restored.bind(button(), key);
  await restored.send(key, {}, '/api/action', {});
  assert.equal(calls.length, 1);
  assert.ok(c.disabled);
  restored.reconcile('org/project', (item) => item.job === 'new');
  assert.equal(c.disabled, false);
  assert.equal(c.textContent, 'Implement');
});
test('lost response checks receipts and exact job without resubmission', async () => {
  const { env } = browser(),
    calls = [];
  let state = 'pending',
    job = 'prior';
  const tracker = pendingActions(
    'health',
    async (path) => {
      calls.push(path);
      if (path === '/api/job-details') return { progress: { state: 'running' } };
      if (path === '/api/action-status') return { state, job: 'new' };
      throw Error('Timeout');
    },
    () => {},
    () => tracker.reconcile('org/project', (item) => item.job === job),
    env,
  );
  await tracker.send('key', { repo: 'org/project' }, '/api/test-health/action', {});
  await tracker.poll();
  assert.ok(tracker.has('key'));
  state = 'accepted';
  await tracker.poll();
  assert.ok(tracker.has('key'));
  job = 'new';
  await tracker.poll();
  assert.ok(!tracker.has('key'));
  assert.deepEqual(calls, [
    '/api/test-health/action',
    '/api/action-status',
    '/api/action-status',
    '/api/job-details',
  ]);
});
test('definitive failure restores eligibility, announces retry and uses a fresh ID', async () => {
  const { env } = browser(),
    ids = [],
    messages = [];
  const tracker = pendingActions(
    'board',
    async (_, body) => {
      ids.push(body.operationId);
      if (ids.length === 1) throw Object.assign(Error('Denied.'), { definitive: true });
      return { ok: true };
    },
    (msg) => messages.push(msg),
    () => {},
    env,
  );
  await tracker.send('key', {}, '/api/action', {});
  assert.ok(!tracker.has('key'));
  assert.match(messages[0], /try again/i);
  await tracker.send('key', {}, '/api/action', {});
  assert.equal(new Set(ids).size, 2);
  assert.ok(tracker.has('key'));
});
test('server rejects simultaneous and completed replays and exposes only a receipt', async () => {
  const receipts = actionReceipts(),
    input = { operationId: crypto.randomUUID() };
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  const run = () =>
    receipts.run(input, () => {
      calls++;
      return promise;
    });
  const first = run();
  await assert.rejects(run(), /Already submitted/);
  assert.equal(receipts.status(input.operationId).state, 'pending');
  resolve({ run: { id: 'new' }, diff: 'synthetic' });
  await first;
  await assert.rejects(run(), /Already submitted/);
  assert.equal(calls, 1);
  const status = receipts.status(input.operationId);
  assert.equal(status.job, 'new');
  assert.equal(status.diff, undefined);
});
test('server distinguishes a timeout from an explicit rejection without repeating work', async () => {
  const receipts = actionReceipts();
  for (const [message, expected] of [
    ['Connection timed out', 'uncertain'],
    ['Invalid target', 'failed'],
  ]) {
    const input = { operationId: crypto.randomUUID() };
    await assert.rejects(
      receipts.run(input, () => {
        throw Error(message);
      }),
    );
    assert.equal(receipts.status(input.operationId).state, expected);
    await assert.rejects(receipts.run(input, assert.fail), /Already submitted/);
  }
});

import { githubError } from './github.mjs';
test('GitHub process termination retains uncertainty even without timeout text', async () => {
  for (const fields of [{ killed: true }, { signal: 'SIGTERM' }, { code: 'ETIMEDOUT' }, { code: 1 }]) {
    const receipts = actionReceipts(),
      input = { operationId: crypto.randomUUID() };
    const error = githubError({ message: 'Command failed', ...fields });
    await assert.rejects(
      receipts.run(input, async () => {
        throw error;
      }),
      /Command failed/,
    );
    assert.equal(receipts.status(input.operationId).state, fields.code === 1 ? 'failed' : 'uncertain');
    assert.equal(!!error.uncertain, fields.code !== 1);
  }
});
for (const scope of ['board', 'health'])
  test(scope + ' restores an accepted job outside recent history', async () => {
    const { env, button } = browser(),
      calls = [];
    const original = pendingActions(
      scope,
      async () => ({ run: { id: 'archived' } }),
      assert.fail,
      () => {},
      env,
    );
    await original.send('key', { repo: 'demo/project' }, '/api/action', {});
    let state;
    const restored = pendingActions(
      scope,
      async (path, body) => {
        calls.push([path, body]);
        if (!state) throw Error('Unavailable');
        return { progress: { state } };
      },
      assert.fail,
      () => restored.reconcile('demo/project', () => false),
      env,
    );
    const control = restored.bind(button(), 'key');
    await restored.poll();
    assert.ok(control.disabled);
    state = 'running';
    await restored.poll();
    assert.ok(control.disabled);
    state = scope === 'board' ? 'complete' : 'failed';
    await restored.poll();
    assert.equal(control.disabled, false);
    assert.deepEqual(calls, Array(3).fill(['/api/job-details', { id: 'archived' }]));
  });
