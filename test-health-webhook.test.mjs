import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyWebhook, createWebhookInbox, MAX_WEBHOOK_BYTES } from './test-health-webhook.mjs';
const secret = 'secret-for-local-test-only-'.repeat(2),
  repo = 'org/project';
const body = {
  action: 'completed',
  repository: { id: 12, full_name: repo },
  workflow_run: {
    id: 1,
    run_attempt: 2,
    status: 'completed',
    repository: { id: 12 },
    html_url: 'https://example.invalid/private',
  },
};
const sign = (raw, id = 'abc-123', event = 'workflow_run') => ({
  'x-github-delivery': id,
  'x-github-event': event,
  'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'),
});
test('signed webhook verifies raw bytes, event and exact run identity before queuing', () => {
  const raw = Buffer.from(JSON.stringify(body));
  assert.deepEqual(verifyWebhook({ secret, headers: sign(raw), raw }), {
    status: 202,
    delivery: 'abc-123',
    repo,
    repositoryId: 12,
    runId: 1,
    attempt: 2,
  });
  assert.equal(verifyWebhook({ secret, headers: sign(raw), raw: Buffer.from('{}') }).status, 401);
  assert.equal(verifyWebhook({ secret: 'short', headers: sign(raw), raw }).status, 503);
  assert.equal(
    verifyWebhook({ secret, headers: sign(raw), raw: Buffer.alloc(MAX_WEBHOOK_BYTES + 1) }).status,
    413,
  );
  const wrong = Buffer.from(
    JSON.stringify({ ...body, workflow_run: { ...body.workflow_run, repository: { id: 999 } } }),
  );
  assert.equal(verifyWebhook({ secret, headers: sign(wrong), raw: wrong }).status, 400);
});
test('receipt is durable, redelivery idempotent, failed pulls retry, unmonitored repos ignored', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'health-inbox-'));
  let now = 1000,
    calls = 0;
  const raw = Buffer.from(JSON.stringify(body));
  try {
    const inbox = createWebhookInbox(dir, {
      secret,
      watched: (r) => r === repo,
      clock: () => now,
      ingest: async (item) => {
        assert.equal(item.runId, 1);
        if (++calls === 1) throw Error('temporary');
      },
    });
    assert.equal(inbox.receive(sign(raw), raw).queued, true);
    assert.equal(inbox.receive(sign(raw), raw).duplicate, true);
    assert.doesNotMatch(readFileSync(path.join(dir, 'webhook-inbox.json'), 'utf8'), /example.invalid/);
    await inbox.drain();
    assert.equal(calls, 1);
    const restart = createWebhookInbox(dir, {
      secret,
      watched: (r) => r === repo,
      clock: () => now,
      ingest: async () => {
        calls++;
      },
    });
    await restart.drain();
    assert.equal(calls, 1);
    now += 31_000;
    await restart.drain();
    assert.equal(calls, 2);
    assert.equal(restart.receive(sign(raw), raw).duplicate, true);
    assert.equal(restart.status().pending, 0);
    const other = Buffer.from(JSON.stringify({ ...body, repository: { id: 12, full_name: 'org/other' } }));
    assert.equal(restart.receive(sign(other, 'other'), other).ignored, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
