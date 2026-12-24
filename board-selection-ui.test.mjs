import { pendingActions } from './public/pending.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { validRepo, normalizeRepositorySelection, canPublishDraft, JOBS } from './core.mjs';
const source = readFileSync(new URL('./public/board.js', import.meta.url), 'utf8').replace(
  /^import\s+[^;]+;\s*/gm,
  '',
);
const settle = () => new Promise((resolve) => setImmediate(resolve));
const snapshot = (repositories = null, revision = 0, operationId = null) => ({
  repositories,
  revision,
  operationId,
});
const key = 'spectral:repositories',
  pending = 'spectral:repository-selection-pending';
function setup({ stored, pendingValue, response } = {}) {
  const node = {
    addEventListener() {},
    matches() {
      return false;
    },
  };
  const browser = new Map(),
    calls = [],
    notices = [];
  if (stored !== undefined) browser.set(key, JSON.stringify(stored));
  if (pendingValue !== undefined) browser.set(pending, JSON.stringify(pendingValue));
  let count = 0;
  const fetch = (url, options) => {
    if (url === '/api/config') return new Promise(() => {});
    const input = JSON.parse(options.body);
    calls.push({ url, options, input });
    const n = ++count;
    return response
      ? response(input, n)
      : Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            ...snapshot(input.repositories, input.baseRevision + 1, input.operationId),
            accepted: true,
          }),
        });
  };
  const context = {
    pendingActions,
    JOBS,
    validRepo,
    normalizeRepositorySelection,
    canPublishDraft,
    document: { getElementById: () => node },
    window: { addEventListener() {} },
    fetch,
    crypto: { randomUUID },
    localStorage: {
      getItem: (k) => browser.get(k) ?? null,
      setItem: (k, v) => browser.set(k, String(v)),
      removeItem: (k) => browser.delete(k),
    },
    notices,
  };
  const c = runInNewContext(
    source +
      `
 token='test-token';draw=()=>{};drawNotifications=()=>{};load=async()=>{};pollNotifications=async()=>{};notice=(...args)=>notices.push(args);
 ({restore:s=>restoreRepoSelection({boardSelection:s,default:'demo/spectral'}),change:setRepos,current:()=>repositories,flush:flushSelectionSave})
 `,
    context,
  );
  return { c, calls, browser, notices };
}
test('server selection survives refresh, including an intentionally empty selection', async () => {
  const { c, calls, browser } = setup({ stored: ['stale/repo'] });
  c.restore(snapshot([], 4, randomUUID()));
  await settle();
  assert.deepEqual([...c.current()], []);
  assert.deepEqual(JSON.parse(browser.get(key)), []);
  assert.equal(calls.length, 0);
});
test('first upgraded load migrates the legacy browser selection, even if empty', async () => {
  const { c, calls, browser } = setup({ stored: [] });
  c.restore(snapshot());
  await settle();
  assert.deepEqual([...c.current()], []);
  assert.deepEqual(calls[0].input.repositories, []);
  assert.equal(calls[0].options.keepalive, true);
  assert.equal(calls[0].options.headers['X-Spectral-Token'], 'test-token');
  assert.ok(!browser.has(pending));
});
test('rapid changes coalesce and a refresh can replay the pending successor safely', async () => {
  let release;
  const a = randomUUID();
  const { c, calls, browser } = setup({
    response: (input, n) =>
      n === 1
        ? new Promise((resolve) => {
            release = () =>
              resolve({
                ok: true,
                status: 200,
                json: async () => ({ ...snapshot(input.repositories, 2, input.operationId), accepted: true }),
              });
          })
        : Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ ...snapshot(input.repositories, 3, input.operationId), accepted: true }),
          }),
  });
  c.restore(snapshot(['initial/project'], 1, a));
  c.change(['first/project']);
  c.change(['final/project']);
  assert.equal(calls.length, 1);
  const waiting = JSON.parse(browser.get(pending));
  assert.deepEqual(waiting.repositories, ['final/project']);
  assert.equal(waiting.predecessor, calls[0].input.operationId);
  // Simulate refreshing before the pending response: the preceding save has
  // reached the server, but the newer selection lives in the browser.
  const reloaded = setup({ stored: ['final/project'], pendingValue: waiting });
  reloaded.c.restore(snapshot(['first/project'], 2, calls[0].input.operationId));
  await settle();
  assert.deepEqual([...reloaded.c.current()], ['final/project']);
  assert.equal(reloaded.calls[0].input.predecessor, calls[0].input.operationId);
  release();
  await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input.repositories, ['final/project']);
  assert.equal(calls[1].input.baseRevision, 2);
  assert.ok(!browser.has(pending));
});
test('stale pending selection never replaces a newer unrelated server change', async () => {
  const { c, calls, browser } = setup({
    stored: ['old/project'],
    pendingValue: {
      repositories: ['old/project'],
      baseRevision: 1,
      operationId: randomUUID(),
      predecessor: null,
    },
  });
  c.restore(snapshot(['new/project'], 2, randomUUID()));
  await settle();
  assert.deepEqual([...c.current()], ['new/project']);
  assert.ok(!browser.has(pending));
  assert.equal(calls.length, 0);
});
test('network failure retains local selection and its pending retry', async () => {
  const { c, browser, notices } = setup({
    response: async () => {
      throw Error('offline');
    },
  });
  c.restore(snapshot(['initial/project'], 1, randomUUID()));
  c.change(['chosen/project']);
  await settle();
  assert.deepEqual([...c.current()], ['chosen/project']);
  assert.deepEqual(JSON.parse(browser.get(pending)).repositories, ['chosen/project']);
  assert.ok(notices.some((n) => n[0].includes('browser copy is retained')));
});
