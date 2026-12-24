// Keep only reconciliation metadata, never review content or request bodies.
export function pendingActions(scope, request, notify, refresh, env = globalThis) {
  const storageKey = 'spectral:pending:' + scope,
    entries = new Map(),
    controls = new WeakMap();
  const save = () => {
    try {
      env.sessionStorage.setItem(storageKey, JSON.stringify([...entries]));
    } catch {}
  };
  try {
    for (const [key, item] of JSON.parse(env.sessionStorage.getItem(storageKey) || '[]')) {
      item.confirming = true;
      entries.set(key, item);
    }
  } catch {}
  function paint(button, { key, label, disabled }) {
    const item = entries.get(key);
    button.disabled = disabled || !!item;
    button.setAttribute('aria-busy', String(!!item));
    button.setAttribute('data-workflow', '');
    const progress = item?.confirming ? 'Confirming…' : item?.label;
    button.textContent = progress || label;
    // Reserve the original label's space even on a fresh render.
    if (progress && button.ownerDocument) {
      const original = button.ownerDocument.createElement('span');
      original.textContent = label;
      original.setAttribute('aria-hidden', 'true');
      const status = button.ownerDocument.createElement('span');
      status.textContent = progress;
      button.replaceChildren(original, status);
    }
    button.setAttribute('aria-label', progress ? label + ' — ' + progress : label);
  }
  function bind(button, key) {
    const info = { key, label: button.textContent, disabled: button.disabled };
    controls.set(button, info);
    paint(button, info);
    return button;
  }
  function update(key) {
    save();
    for (const button of env.document?.querySelectorAll?.('button[data-workflow]') || []) {
      const info = controls.get(button);
      if (info?.key === key) paint(button, info);
    }
    const live = env.document?.getElementById('workflow-status'),
      item = entries.get(key);
    if (live && item) live.textContent = item.confirming ? 'Confirming…' : item.label;
  }
  function finish(key) {
    entries.delete(key);
    update(key);
  }
  function failed(key, message) {
    finish(key);
    notify(message.replace(/[.]?$/, '.') + ' Check the current state and try again.', true);
  }
  async function send(key, meta, url, payload, label = 'Starting…') {
    if (entries.has(key)) return;
    const item = { ...meta, label, operationId: env.crypto.randomUUID(), at: Date.now() };
    entries.set(key, item);
    update(key);
    try {
      const result = await request(url, { ...payload, operationId: item.operationId });
      item.job = result.run?.id;
      item.accepted = true;
      item.confirming = true;
      if (result.needsReview) finish(key);
      else update(key);
      return result;
    } catch (error) {
      if (error.definitive) {
        failed(key, error.message);
        return;
      }
      item.confirming = true;
      update(key);
      notify('Outcome uncertain. Checking current state before allowing another attempt.', true);
    }
  }
  // Finished jobs can fall outside both dashboard history windows.
  const lookingUp = new WeakSet();
  async function checkArchivedJob(key, item) {
    if (lookingUp.has(item)) return;
    lookingUp.add(item);
    try {
      const { progress } = await request('/api/job-details', { id: item.job });
      if (
        entries.get(key) === item &&
        ['complete', 'failed', 'canceled', 'discarded'].includes(progress?.state)
      )
        finish(key);
    } catch {
      /* Keep the guard until a later refresh confirms the job. */
    } finally {
      lookingUp.delete(item);
    }
  }
  // Unknown outcomes need a receipt check before an entity snapshot can release the guard.
  function reconcile(repo, reflected) {
    let changed = false;
    for (const [key, item] of entries) {
      if (item.repo !== repo || !item.confirming || (!item.accepted && !item.absent)) continue;
      if (reflected(item)) {
        finish(key);
        changed = true;
      } else if (item.accepted && item.job) void checkArchivedJob(key, item);
      else if (item.absent && Date.now() - item.at > 30000) failed(key, 'No matching action was found.');
    }
    return changed;
  }
  let checking = false;
  async function poll() {
    if (checking || ![...entries.values()].some((x) => x.confirming)) return;
    checking = true;
    try {
      for (const [key, item] of entries) {
        if (!item.confirming || item.accepted) continue;
        try {
          const status = await request('/api/action-status', { operationId: item.operationId });
          if (entries.get(key) !== item) continue;
          if (status.state === 'failed') {
            failed(key, 'Action failed.');
            continue;
          }
          if (status.state === 'review') {
            failed(key, 'The diff changed. Reopen the review');
            continue;
          }
          item.absent = (status.state === 'missing' || status.state === 'uncertain') && !item.accepted;
          if (status.state === 'accepted') {
            item.accepted = true;
            item.job = status.job;
            save();
          }
        } catch {
          item.absent = false;
        }
      }
      await refresh();
    } finally {
      checking = false;
    }
  }
  env.window?.setInterval?.(() => void poll(), 5000);
  return {
    keys: () => [...entries.keys()],
    bind,
    send,
    finish,
    reconcile,
    poll,
    has: (key) => entries.has(key),
    any: (repo) => [...entries.values()].some((x) => x.repo === repo),
  };
}
