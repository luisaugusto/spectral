// Shared per-process GitHub budget. Never substitutes cached data for a live
// mutation/precondition. CLI failures can be GraphQL errors with HTTP 200.
export function splitResponse(raw) {
  let rest = String(raw ?? ''),
    headers = {};
  while (/^HTTP\/\S+ \d{3}/.test(rest)) {
    const boundary = rest.match(/\r?\n\r?\n/);
    if (!boundary) break;
    const block = rest.slice(0, boundary.index);
    rest = rest.slice(boundary.index + boundary[0].length);
    headers = {};
    for (const line of block.split(/\r?\n/).slice(1)) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  return { headers, body: rest };
}
export function createRateGuard({ now = Date.now } = {}) {
  const deadlines = new Map(),
    failures = new Map();
  function delayFor(resource) {
    return Math.max(0, (deadlines.get('all') || 0) - now(), (deadlines.get(resource) || 0) - now());
  }
  function assertAvailable(resource) {
    const delay = delayFor(resource);
    if (delay) {
      const e = Error(
        'GitHub rate limit reached. Retry after ' + new Date(now() + delay).toISOString() + '.',
      );
      e.retryAt = now() + delay;
      e.status = 429;
      throw e;
    }
  }
  function observe(resource, { headers = {}, error = '' } = {}) {
    const secondary = /secondary rate limit|abuse detection/i.test(error);
    const limited =
      secondary ||
      /rate.?limit|HTTP 429/i.test(error) ||
      headers['x-ratelimit-remaining'] === '0' ||
      headers['retry-after'] !== undefined;
    if (!limited) {
      if (!delayFor(resource)) failures.delete(resource);
      return;
    }
    const key = secondary || headers['retry-after'] !== undefined ? 'all' : resource;
    const count = (failures.get(key) || 0) + 1;
    failures.set(key, count);
    const retry = headers['retry-after'];
    const seconds = Number(retry);
    const retryAt =
      retry !== undefined
        ? Number.isFinite(seconds)
          ? now() + Math.max(0, seconds) * 1000
          : Date.parse(retry)
        : 0;
    const reset = Number(headers['x-ratelimit-reset']) * 1000;
    const explicit = Math.max(retryAt || 0, !secondary ? reset || 0 : 0);
    const until =
      explicit > now() ? explicit + 1000 : now() + Math.min(900000, 60000 * 2 ** Math.min(count - 1, 4));
    deadlines.set(key, Math.max(deadlines.get(key) || 0, until));
  }
  return { assertAvailable, observe, delayFor };
}
