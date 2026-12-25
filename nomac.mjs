import { readFileSync, createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
export const NOMAC_LIMITS = Object.freeze({
  max_duration_seconds: 10800,
  idle_timeout_seconds: 3600,
  spend_cap_microunits: '4000000',
});
export function nomacKey() {
  if (process.env.NOMAC_API_KEY?.startsWith('nmk_')) return process.env.NOMAC_API_KEY;
  try {
    const x = JSON.parse(readFileSync(homedir() + '/.nomac/credentials.json', 'utf8'));
    return Object.values(x).find((v) => typeof v === 'string' && /^nmk_[A-Za-z0-9_-]+$/.test(v)) || null;
  } catch {
    return null;
  }
}
export async function mac(url, { method = 'GET', body, key, signal } = {}) {
  const token = nomacKey();
  if (!token) throw Error('NoMac is not connected.');
  const timeout = AbortSignal.timeout(65000);
  const r = await fetch('https://nomac.app/api/v1' + url, {
    method,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = Error(
      'NoMac ' +
        r.status +
        ': ' +
        (d.error?.code || 'request failed') +
        (d.error?.message ? ' (' + d.error.message + ')' : ''),
    );
    e.status = r.status;
    e.code = d.error?.code;
    throw e;
  }
  return d;
}
export const sessionPath = (id) => {
  if (typeof id !== 'string' || !/^ses_[\w-]{6,120}$/.test(id)) throw Error('Invalid NoMac session ID.');
  return '/mac/sessions/' + id;
};
export async function remote(id, argv, options = {}) {
  const d = await mac(sessionPath(id) + '/jobs?wait=35', {
    method: 'POST',
    key: randomUUID(),
    body: { argv, cwd: options.cwd, timeout_seconds: options.timeout || 300 },
    signal: options.signal,
  });
  return { ...(d.job || {}), ...d };
}
export async function waitJob(id, d, signal) {
  for (let n = 0; n < 100 && typeof d.exit_code !== 'number'; n++) {
    const j = d.job_id || d.job?.id || d.id;
    if (!j || !/^[\w-]+$/.test(j) || ['failed', 'canceled', 'cancelled', 'timed_out'].includes(d.state))
      throw Error('NoMac command did not complete.');
    const x = await mac(sessionPath(id) + '/jobs/' + j + '?wait=35', { signal });
    d = { ...(x.job || {}), ...x };
  }
  if (typeof d.exit_code !== 'number') throw Error('NoMac command timed out.');
  return d;
}
export function bytes(d) {
  return d.content_base64
    ? Buffer.from(d.content_base64, 'base64')
    : Buffer.from(d.content || '', d.encoding === 'base64' ? 'base64' : 'utf8');
}
export async function readRemote(id, p, { signal, max = 3 * 1024 * 1024 } = {}) {
  const d = await mac(sessionPath(id) + '/files?path=' + encodeURIComponent(p) + '&max_bytes=' + max, {
    signal,
  });
  if (d.truncated) throw Error('Remote file exceeds the preview limit.');
  return bytes(d);
}

const SOURCE = '/tmp/spectral-source.bundle';
const CHUNK_BYTES = 2 * 1024 * 1024;
// Keep repo bytes on NoMac's authenticated API; do not follow public upload links.
export async function transferBundle(id, source, signal, { write = mac, run = remote, wait = waitJob } = {}) {
  const isBuffer = Buffer.isBuffer(source);
  if (!isBuffer && typeof source !== 'string') throw Error('Invalid source bundle.');
  const endpoint = sessionPath(id) + '/files';
  const hash = createHash('sha256');
  const chunks = [];
  let count = 0,
    first = true;
  const parts = isBuffer
    ? (function* () {
        for (let i = 0; i < source.length; i += CHUNK_BYTES) yield source.subarray(i, i + CHUNK_BYTES);
      })()
    : createReadStream(source, { highWaterMark: CHUNK_BYTES, signal });
  async function appendParts() {
    if (!chunks.length) return;
    const script =
      'umask 077; destination="$1"; mode="$2"; shift 2; if [ "$mode" = first ]; then /bin/cat "$@" > "$destination"; else /bin/cat "$@" >> "$destination"; fi && /bin/rm -f "$@"';
    const result = await wait(
      id,
      await run(
        id,
        ['/bin/sh', '-c', script, 'spectral-transfer', SOURCE, first ? 'first' : 'append', ...chunks],
        { signal },
      ),
      signal,
    );
    if (result.exit_code !== 0)
      throw Error('NoMac could not assemble the source bundle; repository code was not run.');
    first = false;
    chunks.length = 0;
  }
  for await (const part of parts) {
    signal?.throwIfAborted();
    const path = SOURCE + '.part-' + count++;
    hash.update(part);
    try {
      await write(endpoint, {
        method: 'POST',
        body: { path, content_base64: part.toString('base64') },
        signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw Error('NoMac source transfer failed on part ' + count + ': ' + e.message);
    }
    chunks.push(path);
    if (chunks.length === 32) await appendParts();
  }
  if (!count) throw Error('The source bundle is empty.');
  await appendParts();
  const result = await wait(id, await run(id, ['/usr/bin/shasum', '-a', '256', SOURCE], { signal }), signal);
  if (
    result.exit_code !== 0 ||
    String(result.stdout || '')
      .trim()
      .split(/\s+/)[0] !== hash.digest('hex')
  )
    throw Error('NoMac could not assemble or verify the source bundle; repository code was not run.');
}
