import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { validRepo } from './core.mjs';

const validNumber = (n) => Number.isSafeInteger(n) && n > 0;
const deliveryPattern = /^[A-Za-z0-9-]{1,100}$/;
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const MAX_PENDING = 500,
  MAX_RECEIPTS = 2000,
  MAX_TRIES = 6;
const normalize = (repo) => repo.toLowerCase();
export function verifyWebhook({ secret, headers, raw }) {
  if (typeof secret !== 'string' || secret.length < 32)
    return { status: 503, error: 'GitHub webhook ingress is not configured.' };
  if (!Buffer.isBuffer(raw) || raw.length > MAX_WEBHOOK_BYTES)
    return { status: 413, error: 'Webhook payload too large.' };
  const signature = headers['x-hub-signature-256'];
  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature))
    return { status: 401, error: 'Invalid webhook signature.' };
  const expected = createHmac('sha256', secret).update(raw).digest(),
    actual = Buffer.from(signature.slice(7), 'hex');
  if (!timingSafeEqual(expected, actual)) return { status: 401, error: 'Invalid webhook signature.' };
  const delivery = headers['x-github-delivery'],
    event = headers['x-github-event'];
  if (typeof delivery !== 'string' || !deliveryPattern.test(delivery))
    return { status: 400, error: 'Invalid delivery ID.' };
  if (event === 'ping') return { status: 200, ping: true };
  if (event !== 'workflow_run') return { status: 202, ignored: true };
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return { status: 400, error: 'Invalid webhook JSON.' };
  }
  if (body?.action !== 'completed') return { status: 202, ignored: true };
  const repo = body.repository?.full_name,
    run = body.workflow_run,
    repoId = body.repository?.id;
  if (
    !validRepo(repo) ||
    !validNumber(repoId) ||
    !validNumber(run?.id) ||
    !validNumber(run?.run_attempt) ||
    run.status !== 'completed' ||
    (run.repository?.id != null && run.repository.id !== repoId)
  )
    return { status: 400, error: 'Invalid workflow run identity.' };
  // Discard the payload's arbitrary URLs, branch text, actor and message bodies.
  return {
    status: 202,
    delivery,
    repo: normalize(repo),
    repositoryId: repoId,
    runId: run.id,
    attempt: run.run_attempt,
  };
}
export function createWebhookInbox(
  dir,
  { secret, watched = () => false, ingest, clock = () => Date.now() } = {},
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'webhook-inbox.json');
  let state = { pending: [], receipts: [], failed: [] };
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  let draining = false;
  function persist(next) {
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, file);
    state = next;
  }
  function receive(headers, raw) {
    const result = verifyWebhook({ secret, headers, raw });
    if (result.error || result.ignored || result.ping) return result;
    if (!watched(result.repo)) return { status: 202, ignored: true };
    if (state.receipts.includes(result.delivery) || state.pending.some((p) => p.delivery === result.delivery))
      return { status: 202, duplicate: true };
    if (state.pending.length >= MAX_PENDING)
      return { status: 503, error: 'Webhook inbox full; retry later.' };
    const item = {
      delivery: result.delivery,
      repo: result.repo,
      repositoryId: result.repositoryId,
      runId: result.runId,
      attempt: result.attempt,
      tries: 0,
      nextAt: clock(),
    };
    // A delivery isn't acknowledged until its minimal identity has been durably written.
    persist({
      ...state,
      pending: [...state.pending, item],
      failed: (state.failed || []).filter((p) => p.delivery !== item.delivery),
    });
    return { status: 202, queued: true };
  }
  async function drain() {
    if (draining || typeof ingest !== 'function') return;
    draining = true;
    try {
      for (const item of [...state.pending]
        .filter((p) => p.nextAt <= clock() && p.tries < MAX_TRIES)
        .slice(0, 5)) {
        try {
          if (!watched(item.repo)) throw Error('Repository no longer monitored.');
          await ingest(item);
          persist({
            ...state,
            pending: state.pending.filter((p) => p.delivery !== item.delivery),
            receipts: [...state.receipts, item.delivery].slice(-MAX_RECEIPTS),
          });
        } catch {
          const updated = {
            ...item,
            tries: item.tries + 1,
            nextAt: clock() + Math.min(60 * 60_000, 30_000 * 2 ** item.tries),
          };
          if (updated.tries >= MAX_TRIES)
            persist({
              ...state,
              pending: state.pending.filter((p) => p.delivery !== item.delivery),
              failed: [...(state.failed || []), updated].slice(-MAX_PENDING),
            });
          else
            persist({
              ...state,
              pending: state.pending.map((p) => (p.delivery === item.delivery ? updated : p)),
            });
        }
      }
    } finally {
      draining = false;
    }
  }
  return {
    receive,
    drain,
    status: () => ({
      configured: typeof secret === 'string' && secret.length >= 32,
      pending: state.pending.filter((x) => x.tries < MAX_TRIES).length,
      failed: (state.failed || []).length + state.pending.filter((x) => x.tries >= MAX_TRIES).length,
    }),
  };
}
