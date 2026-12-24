// Presentation-only snapshots. Fresh reads for actions use the original
// GitHub functions directly, never this cache.
export function createDashboardCache({
  now = Date.now,
  ttl = 90000,
  maxEntries = 1000,
  cooldown = () => 0,
} = {}) {
  const rows = new Map();
  let tail = Promise.resolve();
  const serialize = (fn) => {
    const task = tail.then(fn);
    tail = task.catch(() => {});
    return task;
  };
  function peek(key) {
    return rows.get(key)?.value;
  }
  // Preserve last known data and any genuine retry deadline. An invalidation
  // during an in-flight request must not make older data fresh again.
  function invalidate(prefix) {
    for (const [key, row] of rows)
      if (key.startsWith(prefix)) {
        row.generation = (row.generation || 0) + 1;
        row.dirty = true;
      }
  }
  async function read(key, fetch, { force = false, revision } = {}) {
    let row = rows.get(key);
    if (!row) {
      row = {};
      rows.set(key, row);
      if (rows.size > maxEntries) {
        for (const [k, v] of rows) {
          if (k !== key && !v.pending) {
            rows.delete(k);
            break;
          }
        }
      }
    }
    const snapshot = () => ({
      value: row.value,
      stale: !!row.error || !!row.dirty || row.revision !== revision,
      generation: row.generation || 0,
      asOf: row.asOf ?? null,
      retryAt: row.retryAt ?? null,
      error: row.error ?? (row.dirty ? 'Repository changed; refresh pending.' : null),
    });
    if (row.pending) {
      await row.pending;
      return snapshot();
    }
    const rateWait = cooldown(),
      wait = Math.max(rateWait, (row.retryAt || 0) - now());
    if (wait) {
      row.retryAt = now() + wait;
      row.error = rateWait
        ? 'GitHub rate limit reached; refresh delayed.'
        : row.error || 'GitHub refresh delayed.';
      return snapshot();
    }
    if (
      !force &&
      !row.dirty &&
      !row.error &&
      row.value !== undefined &&
      row.revision === revision &&
      now() - row.asOf < ttl
    )
      return snapshot();
    row.pending = serialize(async () => {
      try {
        const wait = cooldown();
        if (wait) {
          const e = Error('GitHub rate limit reached; refresh delayed.');
          e.retryAt = now() + wait;
          throw e;
        }
        const generation = row.generation || 0;
        const value = await fetch();
        row.value = value;
        row.asOf = now();
        row.revision = revision;
        row.error = null;
        row.retryAt = null;
        if ((row.generation || 0) === generation) row.dirty = false;
      } catch (e) {
        const rateLimited = cooldown() > 0 || (Number.isSafeInteger(e?.retryAt) && e.retryAt > now());
        row.error = rateLimited
          ? 'GitHub rate limit reached; refresh delayed.'
          : 'GitHub could not refresh this data. Check access or connectivity and try again.';
        row.retryAt = Math.max(
          now() + 60000,
          Number.isSafeInteger(e?.retryAt) ? e.retryAt : 0,
          now() + cooldown(),
        );
      } finally {
        delete row.pending;
      }
      return snapshot();
    });
    return row.pending;
  }
  const isCurrent = (key, snapshot) => {
    const row = rows.get(key);
    return (
      !!row &&
      !row.dirty &&
      !row.error &&
      row.value === snapshot?.value &&
      (row.generation || 0) === snapshot?.generation
    );
  };
  return { read, peek, invalidate, isCurrent };
}
