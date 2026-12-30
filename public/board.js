import { pendingActions } from './pending.js';
import {
  canQueue,
  canEnableAutoMerge,
  canEnableAutoMergeDuringRepair,
  prState as pstatus,
  repairAction,
  JOBS,
  statusName,
  jobTouches,
  canImplementIssue,
  validRepo,
  normalizeRepositorySelection,
  canPublishDraft,
  createWorkspaceRouter,
  prActionVersion,
  queueAttemptKey,
  prCardActions,
  prActionReflected,
  applyPRCardSnapshot,
} from './core.mjs';
import { initTestHealth } from './health-dashboard.js';
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const $ = (id) => document.getElementById(id),
  board = $('board'),
  dialog = $('dialog'),
  body = $('dialog-body'),
  dropdown = $('card-actions');
const col = ['Not Started', 'In Progress', 'In Review', 'In Queue'],
  colors = ['todo', 'progress', 'review', 'done'];
const names = {
  'publish-draft': 'Publish draft PR',
  implement: 'Implement',
  'fix-checks': 'Fix Failing Checks',
  'fix-conflicts': 'Fix Conflicts',
  'fix-both': 'Fix Checks & Conflicts',
  'fix-comments': 'Address Review Comments',
  'fix-checks-comments': 'Fix Checks & Address Comments',
  'fix-conflicts-comments': 'Fix Conflicts & Address Comments',
  'fix-all': 'Fix Checks, Conflicts & Address Comments',
  ready: 'Merge when Ready',
  'disable-auto': 'Disable auto-merge',
  merge: 'Merge',
  queue: 'Add to Merge Queue',
  'close-done': 'Close as Done',
  'not-planned': 'Close as Not Planned',
  duplicate: 'Close as Duplicate',
};
const jobsLabels = {
  'investigate-tests': 'Investigating test health',
  'fix-test': 'Optimizing test',
  design: 'Design in progress',
  implement: 'Implementing',
  'fix-checks': 'Fixing checks',
  'fix-conflicts': 'Fixing conflicts',
  'fix-both': 'Fixing checks and conflicts',
  'fix-comments': 'Addressing review comments',
  'fix-checks-comments': 'Fixing checks and addressing comments',
  'fix-conflicts-comments': 'Fixing conflicts and addressing comments',
  'fix-all': 'Fixing checks, conflicts and addressing comments',
};
const jobStatus = (j) =>
  j.stage === 'design' && j.state === 'complete'
    ? 'Design ready'
    : j.phase === 'waiting-for-mac'
      ? 'Waiting for a Mac'
      : j.phase === 'starting-mac'
        ? 'Starting Mac'
        : j.state === 'publishing'
          ? 'Publishing changes'
          : j.state === 'submitting'
            ? 'Starting job'
            : jobsLabels[j.kind] || j.kind;
const activeLabels = Object.values(JOBS);
let token,
  reviewFeedback,
  refreshPending = false,
  showBlocked = false;
let repositories = [],
  menuAnchor = null,
  testHealth = null,
  workspaceRouter = null;
const availableRepos = new Set();
const boards = new Map(),
  errors = new Map(),
  feedbackCache = new Map(),
  refreshTickets = new Map(),
  cardRevisions = new Map();
const normalize = (r) => r.toLowerCase(),
  refKey = (r, n) => normalize(r) + ':' + n;
const repoData = (r) => boards.get(normalize(r));
const activeJobs = (r) =>
  (repoData(r)?.jobs || []).filter((j) => ['running', 'publishing', 'queued'].includes(j.state));
const jobMatches = (j, i, p) =>
  (i?.number != null && jobTouches(j, i.number)) || (p?.number != null && j.pr === p.number);
const runnerReady = (r) => !!repoData(r)?.workerReady;
const menuOpen = () => dropdown.matches(':popover-open');
function closeMenu(restore = false) {
  if (!menuOpen()) return;
  const anchor = menuAnchor;
  dropdown.hidePopover();
  if (restore && anchor?.isConnected) anchor.focus({ preventScroll: true });
}
function placeMenu() {
  if (!menuOpen() || !menuAnchor?.isConnected) return;
  const rect = menuAnchor.getBoundingClientRect(),
    gap = 6,
    margin = 8;
  const w = dropdown.offsetWidth;
  dropdown.style.left = Math.max(margin, Math.min(rect.left, innerWidth - w - margin)) + 'px';
  const below = innerHeight - rect.bottom - gap - margin,
    above = rect.top - gap - margin;
  const flip = below < Math.min(dropdown.scrollHeight, 240) && above > below;
  dropdown.style.maxHeight = Math.max(40, flip ? above : below) + 'px';
  dropdown.style.top =
    (flip ? Math.max(margin, rect.top - gap - dropdown.offsetHeight) : rect.bottom + gap) + 'px';
}
function menuHeading(title) {
  dropdown.replaceChildren(el('div', 'dropdown-title', title));
  return dropdown;
}
function showMenu(anchor, title, render) {
  if (menuOpen() && menuAnchor === anchor) {
    closeMenu(true);
    return;
  }
  closeMenu();
  menuAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  const d = menuHeading(title);
  render(d);
  dropdown.style.maxHeight = '';
  dropdown.showPopover({ source: anchor });
  placeMenu();
  (dropdown.querySelector('button:not(:disabled),a[href],input') || dropdown).focus({ preventScroll: true });
}
dropdown.addEventListener('beforetoggle', (e) => {
  if (e.newState === 'closed' && menuAnchor) {
    menuAnchor.setAttribute('aria-expanded', 'false');
    menuAnchor = null;
  }
});
dropdown.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeMenu(true);
  }
});
window.addEventListener('resize', placeMenu);
window.addEventListener(
  'scroll',
  () => {
    if (menuOpen()) placeMenu();
  },
  { capture: true, passive: true },
);
function markTrigger(b) {
  b.setAttribute('aria-controls', dropdown.id);
  b.setAttribute('aria-expanded', 'false');
  return b;
}
let toastTimer;
function notice(msg, bad = false) {
  clearTimeout(toastTimer);
  const toast = $('notice'),
    message = $('toast-message');
  toast.className = 'toast' + (bad ? ' error' : '');
  toast.hidden = !msg;
  message.setAttribute('role', bad ? 'alert' : 'status');
  message.textContent = msg;
  if (msg && !bad) toastTimer = setTimeout(() => notice(''), 5000);
}
$('toast-dismiss').addEventListener('click', () => notice(''));
async function req(url, payload) {
  const response = await fetch(
    url,
    payload
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Spectral-Token': token },
          body: JSON.stringify(payload),
          ...(payload.operationId ? { signal: AbortSignal.timeout(45000) } : {}),
        }
      : {},
  );
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(Error(result.error), {
      definitive: response.status < 500 && response.status !== 408,
    });
  return result;
}
function link(label, url, cls) {
  const a = el('a', cls, label);
  if (typeof url === 'string' && /^https:\/\/github\.com\//.test(url)) {
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  }
  return a;
}
function btn(label, f, cls = '', disabled = false, title) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.disabled = disabled;
  if (title) b.title = title;
  b.addEventListener('click', f);
  return b;
}
let dialogJob;
function show(title, id) {
  dialogJob = id;
  closeMenu();
  dialog.classList.toggle('review-dialog', title === 'Review changes');
  $('dialog-title').textContent = title;
  body.replaceChildren();
  if (!dialog.open) dialog.showModal();
  return body;
}
const jobPending = pendingActions(
  'jobs',
  (...args) => req(...args),
  (...args) => notice(...args),
  async () => {
    await Promise.allSettled(
      jobPending.keys().map(async (id) => {
        const { progress } = await req('/api/job-details', { id });
        const done = jobPending.reconcile(id, (item) =>
          item.choice === 'cancel'
            ? progress.state !== 'running'
            : !['needs-review', 'publishing'].includes(progress.state),
        );
        if (done && dialog.open && dialogJob === id) dialog.close();
      }),
    );
    await load(true);
  },
);
async function reviewNote(j) {
  const d = show('Review changes', j.id);
  d.append(el('p', 'dialog-note', 'Loading saved diff…'));
  try {
    const review = await req('/api/review', { id: j.id, choice: 'show' });
    if (!dialog.open || dialogJob !== j.id || $('dialog-title').textContent !== 'Review changes') return;
    const { diff, digest, paths, target, repo, refreshed, repair, includesBase, baseDiff, partial } = review;
    d.replaceChildren(
      el(
        'p',
        'dialog-note',
        'Nothing has been pushed. Review the exact changes for ' + repo + ' → ' + target + '.',
      ),
    );
    if (partial) {
      const warning = el('div', 'partial-review-warning');
      warning.append(
        el('strong', 'error', 'Partial repair — not fully verified'),
        el(
          'p',
          'dialog-note',
          'The agent reported a blocked outcome. Review the saved changes, including the remaining unverified checks and findings. Publishing is optional and will not resolve review feedback or bypass GitHub checks.',
        ),
      );
      if (partial.summary) warning.append(el('p', '', 'Agent report: ' + partial.summary));
      if (partial.evidence)
        warning.append(el('p', '', 'Validation / remaining blockers: ' + partial.evidence));
      for (const finding of partial.findings || [])
        warning.append(
          el(
            'p',
            'hint',
            (finding.path ? finding.path + ' · ' : '') +
              'Reported ' +
              String(finding.reported || 'unverified').replaceAll('-', ' ') +
              ' (not verified): ' +
              finding.note,
          ),
        );
      d.append(warning);
    }
    if (refreshed)
      d.append(
        el(
          'p',
          'dialog-note',
          'Updated against the latest target branch. Review this diff and approve again. Prior checks ran on the earlier base.',
        ),
      );
    if (refreshed && repair && includesBase) {
      d.append(
        el(
          'p',
          'dialog-note',
          'The exact branch update below includes upstream base changes as well as your saved repair. Upstream files are not new repair edits.',
        ),
      );
      if (baseDiff !== null && baseDiff !== undefined) {
        const details = el('details', '');
        details.append(el('summary', '', 'PR content relative to the updated base (original PR + repair)'));
        const scoped = el(
          'pre',
          'review-diff',
          baseDiff || 'No remaining differences from the updated base.',
        );
        scoped.tabIndex = 0;
        scoped.setAttribute('aria-label', 'PR content relative to latest base');
        details.append(scoped);
        d.append(details);
      } else
        d.append(
          el(
            'p',
            'hint',
            'The PR-content-only comparison is unavailable here. The full exact proposed branch update is shown below.',
          ),
        );
    } else if (refreshed && repair)
      d.append(
        el(
          'p',
          'dialog-note',
          'Original repair patch retained exactly. Its merge with the new base was checked without adding unrelated base changes.',
        ),
      );

    if (paths.length) d.append(el('p', 'hint', 'Needs review: ' + paths.join(', ')));
    if (refreshed && repair)
      d.append(el('p', 'hint', 'Exact proposed update relative to the current PR head'));
    const patch = el('pre', 'review-diff', diff);
    patch.tabIndex = 0;
    patch.setAttribute('aria-label', 'Proposed Git diff');
    d.append(patch);
    d.append(
      el('p', 'hint', 'Publishing can start GitHub Actions. Existing auto-merge settings stay in effect.'),
    );
    const message = el('p', 'dialog-note', '');
    message.setAttribute('role', 'status');
    const m = el('div', 'menu');
    const run = async (choice) => {
      if (jobPending.has(j.id)) return;
      message.textContent = choice === 'approve' ? 'Publishing approved diff…' : 'Discarding…';
      try {
        const x = await jobPending.send(
          j.id,
          { repo: j.id, choice },
          '/api/review',
          {
            id: j.id,
            choice,
            acknowledgePartial: choice === 'approve' && !!partial,
            digest: choice === 'approve' ? digest : undefined,
          },
          choice === 'approve' ? 'Publishing…' : 'Discarding…',
        );
        if (!x) {
          message.textContent = jobPending.has(j.id)
            ? 'Checking status…'
            : 'Action failed. Check status and try again.';
          return;
        }
        if (x.needsReview) {
          if (dialog.open && dialogJob === j.id) await reviewNote(j);
          return;
        }
        if (dialogJob === j.id) dialog.close();
        notice(x.note);
        await load(true);
      } catch (e) {
        message.textContent = e.message;
      }
    };
    const publish = btn(
      partial ? 'Approve and publish partial repair' : 'Approve and publish',
      () => run('approve'),
      'primary',
    );
    const discard = btn('Discard saved changes', () => run('discard'), 'quiet');
    m.append(jobPending.bind(publish, j.id), jobPending.bind(discard, j.id));
    d.append(m, message);
  } catch (e) {
    if (dialog.open && dialogJob === j.id && $('dialog-title').textContent === 'Review changes')
      d.replaceChildren(el('p', 'error', e.message));
  }
}
function progressCard(p) {
  const panel = el('dl', 'job-diagnostics');
  const time = (s) =>
    s ? new Date(s).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '';
  const row = (name, value) => panel.append(el('dt', '', name), el('dd', '', value));
  row('Current step', p.step + (p.stepSince ? ' · since ' + time(p.stepSince) : ''));
  const c = p.command;
  row(
    'Last Mac command',
    c ? c.label + ' · ' + c.state + (c.startedAt ? ' · ' + time(c.startedAt) : '') : 'None recorded',
  );
  const failure = p.lastFailure;
  if (failure)
    row(
      'Last command error',
      failure.label +
        ' · ' +
        failure.category +
        (failure.exitCode == null ? '' : ' · exit ' + failure.exitCode) +
        ' · ' +
        time(failure.at),
    );
  row('Last log output seen', p.lastOutputAt ? time(p.lastOutputAt) : 'None observed yet');
  row(
    'Patch saved locally',
    p.kind === 'design' || p.stage === 'design'
      ? 'Not part of a design job'
      : p.patchSavedAt
        ? 'Yes · ' + time(p.patchSavedAt)
        : 'No',
  );
  return panel;
}
function workNote(j) {
  if (j.state === 'needs-review') {
    void reviewNote(j);
    return;
  }
  const d = show(
    'Workflow · ' + (j.stage === 'design' ? 'Design ready' : jobsLabels[j.kind] || j.kind),
    j.id,
  );
  const status = el('div', 'job-detail'),
    note = el('p', 'dialog-note', j.note || j.state);
  const diagnostics = el('div', ''),
    actions = el('div', 'menu'),
    images = el('div', ''),
    feedback = el('p', 'hint', 'Loading job details…');
  const pollIsCurrent = () => dialog.open && status.isConnected;
  if (j.issues?.length > 1)
    status.append(el('p', 'hint', 'Batch: ' + j.issues.map((n) => '#' + n).join(', ')));
  status.append(diagnostics, note, actions, feedback, images);
  d.append(status);
  let timer,
    shotKey = '';
  const onClose = () => clearTimeout(timer);
  dialog.addEventListener('close', onClose, { once: true });
  const updateShots = (shots) => {
    if (JSON.stringify(shots) === shotKey) return;
    shotKey = JSON.stringify(shots);
    images.replaceChildren();
    for (const s of shots) {
      const img = el('img', 'shot');
      img.alt = 'UI screenshot';
      img.src = '/artifact/' + j.id + '/' + s;
      images.append(img);
    }
  };
  const renderActions = (p) => {
    actions.replaceChildren();
    if (p.state === 'needs-review') {
      actions.append(btn('Review changes', () => reviewNote(j), 'primary'));
      return;
    }
    if (p.state === 'running')
      actions.append(
        jobPending.bind(
          btn(p.phase === 'waiting-for-mac' ? 'Cancel queued job' : 'Cancel job', async () => {
            if (
              await jobPending.send(
                j.id,
                { repo: j.id, choice: 'cancel' },
                '/api/cancel',
                { id: j.id },
                'Canceling…',
              )
            ) {
              if (dialogJob === j.id) dialog.close();
              await load(true);
            }
          }),
          j.id,
        ),
      );
  };
  renderActions(j);
  updateShots(j.shots || []);
  async function poll() {
    if (!pollIsCurrent()) return;
    try {
      const r = await req('/api/job-details', { id: j.id });
      if (!pollIsCurrent()) return;
      const p = r.progress;
      note.textContent = r.detail;
      feedback.textContent = '';
      if (p) {
        const next = JSON.stringify(p);
        if (next !== diagnostics.dataset.snapshot) {
          diagnostics.dataset.snapshot = next;
          diagnostics.replaceChildren(progressCard(p));
          renderActions(p);
          updateShots(p.shots || []);
        }
        if (!['running', 'publishing'].includes(p.state)) {
          dialog.removeEventListener('close', onClose);
          return;
        }
      } else {
        dialog.removeEventListener('close', onClose);
        return;
      }
    } catch (e) {
      if (!pollIsCurrent()) return;
      feedback.textContent = 'Couldn’t refresh job details. ' + e.message;
      if (!['running', 'publishing'].includes(j.state)) {
        dialog.removeEventListener('close', onClose);
        return;
      }
    }
    timer = setTimeout(poll, 4000);
  }
  void poll();
}

function issueMenu(anchor, r, i) {
  const b = repoData(r);
  showMenu(anchor, r + ' · Issue #' + i.number, (d) => {
    const m = el('div', 'menu');
    if (i.url) m.append(link('Open issue on GitHub ↗', i.url));
    if (i.state === 'open') {
      const disabled = !b.writable || errors.has(r) || activeJobs(r).some((j) => jobMatches(j, i));
      for (const kind of ['close-done', 'not-planned'])
        m.append(actionButton(r, kind, i, null, names[kind], () => act(r, kind, i), '', disabled));
      m.append(
        btn(
          names.duplicate,
          () => {
            const n = el('input', 'original');
            n.type = 'number';
            n.min = '1';
            n.placeholder = 'Original issue number';
            n.setAttribute('aria-label', n.placeholder);
            n.required = true;
            n.step = '1';
            const go = actionButton(r, 'duplicate', i, null, 'Close as Duplicate', () => {
              if (n.reportValidity()) act(r, 'duplicate', i, null, Number(n.value));
            });
            m.replaceChildren(
              n,
              go,
              btn('Cancel', () => closeMenu(true), 'quiet'),
            );
            placeMenu();
            n.focus({ preventScroll: true });
          },
          '',
          disabled,
        ),
      );
    }
    d.append(m);
  });
}
const pending = pendingActions(
  'board',
  (...args) => req(...args),
  (...args) => notice(...args),
  () => {
    const affected = repositories.filter((r) => pending.any(r));
    if (affected.length) return load(true, affected);
  },
);
function actionKey(r, kind, i, p) {
  const operation = kind.startsWith('fix-') ? 'repair' : kind;
  return refKey(r, (p ? 'pr-' + p.number : 'issue-' + i.number) + ':' + operation);
}
function actionButton(r, kind, i, p, ...args) {
  return pending.bind(btn(...args), actionKey(r, kind, i, p));
}
function reflected(b, item) {
  const { pr, issue, kind, job, previous } = item;
  if (job) return b.jobs.some((j) => j.id === job);
  if (Object.hasOwn(JOBS, kind))
    return b.jobs.some(
      (j) => j.kind === kind && !previous.includes(j.id) && (pr ? j.pr === pr : jobTouches(j, issue)),
    );
  if (!pr) return !b.issues.some((i) => i.number === issue && i.state === 'open');
  const p = b.pullRequests.find((p) => p.number === pr);
  // An authoritative complete open-PR list also releases a guard on a
  // disappeared card. Its absence alone is never used for a success toast.
  return !p || prActionReflected(p, kind);
}
async function act(r, kind, i, p, duplicate, feedback) {
  const b = repoData(r),
    key = actionKey(r, kind, i, p);
  if (!b?.writable || errors.has(r) || pending.has(key)) return;
  const isJob = Object.hasOwn(JOBS, kind),
    isPublish = kind === 'publish-draft';
  if ((isJob || isPublish) && activeJobs(r).some((j) => jobMatches(j, i, p))) return;
  if (dialog.open) dialog.close();
  notice('');
  const target = { repo: normalize(r), issue: i?.number ?? null, kind, pr: p?.number };
  const result = await pending.send(
    key,
    { ...target, previous: isJob ? b.jobs.map((j) => j.id) : undefined },
    '/api/action',
    { ...target, sha: p?.sha, duplicate, feedback, queueAttempt: queueAttemptKey(p) },
    isPublish ? 'Publishing…' : 'Starting…',
  );
  if (!result) return;
  if (!isJob && p && prCardActions.has(kind)) {
    const current = repoData(r);
    const fresh = result.pullRequest;
    const patched = prActionReflected(fresh, kind) && applyPRCardSnapshot(current, fresh, p.number);
    if (patched) {
      // Ignore any ordinary board request that started before this confirmed
      // card update, without dropping responses from other repositories.
      cardRevisions.set(r, (cardRevisions.get(r) || 0) + 1);
      boards.set(r, patched);
      pending.reconcile(r, (item) => item.pr === p.number && prActionReflected(fresh, item.kind));
      draw();
      notice(
        fresh.state === 'MERGED'
          ? 'PR merged.'
          : fresh.queued || fresh.queue
            ? 'PR added to merge queue.'
            : kind === 'ready'
              ? 'Auto-merge enabled.'
              : kind === 'disable-auto'
                ? 'Auto-merge disabled.'
                : 'Draft PR published.',
      );
      return;
    }
    // GitHub may still be propagating the accepted change. Keep the action
    // locked until a fresh response verifies it, rather than showing success.
    draw();
    notice(names[kind] + ' requested. Waiting for GitHub to confirm.');
    await load(true, [r]);
    return;
  }
  if (!p && !isJob) closeMenu();
  if (!isJob) notice(names[kind] + ' requested.');
  await load(true, [r]);
}
const jobFor = (r, i, p) => activeJobs(r).find((j) => jobMatches(j, i, p));
const lastJob = (r, i, p) => [...(repoData(r)?.jobs || [])].reverse().find((j) => jobMatches(j, i, p));
function cardTop(r, number, url, extra) {
  const row = el('div', 'card-top'),
    left = el('div', 'card-identity');
  left.append(el('span', 'repo-label', r), link(number, url, 'number-link'));
  row.append(left);
  if (extra) row.append(extra);
  return row;
}
function issueCard(r, i) {
  const b = repoData(r),
    card = el('article', 'card issue-card'),
    status = el('div', 'card-status'),
    running = jobFor(r, i),
    last = lastJob(r, i);
  const menu = markTrigger(
    btn('⋯', (e) => issueMenu(e.currentTarget, r, i), 'compact', false, 'Issue actions'),
  );
  menu.setAttribute('aria-label', 'Actions for ' + r + ' issue #' + i.number);
  card.append(cardTop(r, '#' + i.number, i.url, menu));
  if (!running && last?.state === 'needs-review') status.append(el('span', 'pending', '◷ Review changes'));
  if (!running && i.labels.some((l) => l.name.toLowerCase() === 'automation error'))
    status.append(el('span', 'error', '● Error'));
  if (i.blockers.length) status.append(el('span', 'pending', '⊘ Blocked'));
  if (running) status.append(el('span', 'busy', '◷ ' + jobStatus(running)));
  if (status.childElementCount) card.append(status);
  card.append(link(i.title, i.url, 'issue-link'));
  const tags = el('div', 'chips');
  if (i.type) tags.append(el('span', 'tag type', i.type));
  i.labels
    .filter(
      (l) =>
        !running ||
        !['automation error', ...activeLabels.map((n) => n.toLowerCase())].includes(l.name.toLowerCase()),
    )
    .forEach((l) => tags.append(el('span', 'tag', l.name)));
  if (tags.childElementCount) card.append(tags);
  if (i.blockers.length) {
    const wait = el('div', 'hint');
    wait.append(document.createTextNode('Waiting on '));
    i.blockers.forEach((d, n) => {
      if (n) wait.append(document.createTextNode(', '));
      wait.append(link((d.repo && d.repo !== r ? d.repo + ' ' : '') + '#' + d.number, d.url));
    });
    card.append(wait);
  }
  if (!i.blockKnown) card.append(el('div', 'hint', 'Blockers not verified'));
  const actions = el('div', 'actions');
  if (canImplementIssue(i, !!running || last?.state === 'needs-review'))
    actions.append(
      actionButton(
        r,
        'implement',
        i,
        null,
        'Implement',
        () => act(r, 'implement', i),
        'small primary',
        !b.writable || errors.has(r) || !runnerReady(r),
        !runnerReady(r) ? 'Connect NoMac first' : undefined,
      ),
    );
  if (running?.id || (!running && last))
    actions.append(
      btn(
        running ? 'View job' : last.state === 'needs-review' ? 'Review changes' : 'Last job',
        () => workNote(running || last),
        'small',
      ),
    );
  if (actions.childElementCount) card.append(actions);
  if (i.prs.some((p) => p.state === 'OPEN')) {
    const refs = el('div', 'chips');
    for (const p of i.prs.filter((p) => p.state === 'OPEN'))
      refs.append(link('PR #' + p.number, p.url, 'tag'));
    card.append(refs);
  }
  return card;
}
// Queue failure links are tied to the actual historical merge-group check,
// not to the PR head. Fall back to that group's checks if details expired.
function queueChecksLink(r, p) {
  const failure = p.queueFailure;
  if (!failure) return null;
  const run = (failure.checks || [])
    .map((c) => c.detailsUrl || c.targetUrl)
    .find((url) => {
      const m =
        typeof url === 'string' &&
        url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/actions\/runs\/\d+(?:\/job\/\d+)?$/);
      return m && normalize(m[1]) === normalize(r);
    });
  return run || 'https://github.com/' + r + '/commit/' + failure.sha + '/checks';
}
const prFeedbackKey = (r, p) =>
  refKey(r, p.number) + ':' + p.sha + ':' + p.updatedAt + ':' + (queueAttemptKey(p) || '');
function queueRepairLabel(kind, st) {
  if (!st.queueFailed || !['fix-checks', 'fix-both', 'fix-checks-comments', 'fix-all'].includes(kind))
    return names[kind];
  const scope = st.failed ? 'PR & Merge Queue Checks' : 'Merge Queue Checks';
  return (
    'Fix ' +
    scope +
    (['fix-both', 'fix-all'].includes(kind) ? ' & Conflicts' : '') +
    (['fix-checks-comments', 'fix-all'].includes(kind) ? ' & Address Comments' : '')
  );
}
// Cards are always keyed by repository + PR number; issue badges are optional.
function prCard(r, p, { merged = false } = {}) {
  const card = el('article', 'card pr-card'),
    st = pstatus(p);
  const linked = (p.linkedIssues || []).filter((i) => normalize(i.repo || r) === normalize(r));
  const running =
      jobFor(r, null, p) || activeJobs(r).find((j) => linked.some((i) => jobTouches(j, i.number))),
    last = lastJob(r, null, p);
  if (merged) {
    const top = el('div', 'card-top');
    top.append(el('span', 'repo-label', r), link('PR #' + p.number, p.url, 'number-link'));
    card.append(top);
  } else {
    const menu = markTrigger(
      btn('⋯', (e) => prMenu(e.currentTarget, r, p), 'compact', false, 'Pull request actions'),
    );
    menu.setAttribute('aria-label', 'Actions for ' + r + ' PR #' + p.number);
    card.append(cardTop(r, 'PR #' + p.number, p.url, menu));
  }
  const status = el('div', 'card-status');
  if (merged)
    status.append(
      el('span', 'ok', '✓ Merged' + (p.mergedAt ? ' · ' + new Date(p.mergedAt).toLocaleDateString() : '')),
    );
  else if (p.queued || p.queue)
    status.append(
      el(
        'span',
        'pending',
        '◷ In queue' +
          (p.queue?.position ? ' · position ' + p.queue.position : '') +
          (p.queue?.state ? ' · ' + p.queue.state.replaceAll('_', ' ').toLowerCase() : ''),
      ),
    );
  else {
    if (p.draft) card.setAttribute('aria-label', 'Draft pull request #' + p.number);
    if (st.conflict) status.append(el('span', 'conflict', '⚡ Merge conflict'));
    if (p.queueFailure) {
      const rerunPassed = p.queueFailure.rollup === 'SUCCESS';
      const label = st.queueFailed
        ? '× Merge queue checks failed'
        : rerunPassed
          ? 'Merge queue checks passed (after removal)'
          : 'Last queue failure · checks rerunning';
      const signal = link(label, queueChecksLink(r, p), st.queueFailed ? 'error' : 'pending');
      signal.title =
        'Removed from merge queue after failed checks · ' +
        new Date(p.queueFailure.removedAt).toLocaleString();
      status.append(signal);
    } else if (p.queueEnabled && !p.draft && p.queued === false) {
      status.append(el('span', 'queue-status', 'Merge queue · not queued'));
    }
    const scope = p.queueEnabled || p.queueFailure ? 'PR checks' : 'Checks';
    if (st.failed) status.append(el('span', 'error', '× ' + scope + ' failed'));
    if (st.running) status.append(el('span', 'pending', '◷ ' + scope + ' running'));
    if (p.rollup === 'SUCCESS') status.append(el('span', 'ok', '✓ ' + scope + ' passed'));
    if (p.auto) status.append(el('span', 'ok', '↪ Auto-merge enabled'));
    if (running) status.append(el('span', 'busy', '◷ ' + jobStatus(running)));
  }
  if (!merged && [...prCardActions].some((kind) => pending.has(actionKey(r, kind, null, p))))
    status.append(el('span', 'pending', '◷ Updating PR…'));
  if (status.childElementCount) card.append(status);
  card.append(link(p.title, p.url, 'issue-link'));
  const related = p.linkedIssues || [];
  if (related.length) {
    const tags = el('div', 'chips');
    for (const i of related) {
      const a = link(
        (i.repo && normalize(i.repo) !== normalize(r) ? i.repo + ' ' : '') + '#' + i.number,
        i.url,
        'tag',
      );
      a.title = i.title || 'Related issue';
      tags.append(a);
    }
    card.append(tags);
  } else if (!merged) card.append(el('p', 'hint', 'No linked issue'));
  if (merged || p.queued || p.queue || p.state !== 'OPEN') return card;
  if (p.queued !== false) {
    card.append(el('p', 'hint', 'Queue state not verified'));
    return card;
  }
  if (running?.id) card.append(btn('View job', () => workNote(running), 'small'));
  else if (last?.state === 'needs-review') {
    if (last.partial) card.append(el('p', 'error', 'Partial repair · unverified'));
    card.append(
      btn(
        last.partial ? 'Review partial changes' : 'Review changes',
        () => reviewNote(last),
        'small primary',
      ),
    );
  } else if (last?.partial && last.state === 'complete')
    card.append(el('p', 'hint', 'Partial repair published · check remaining findings'));
  const known = feedbackCache.get(prFeedbackKey(r, p))?.result;
  if (known?.count)
    card.append(
      el('p', 'hint', known.count + ' last known unaddressed review item' + (known.count === 1 ? '' : 's')),
    );
  if (st.queueFailed) {
    const url = queueChecksLink(r, p);
    const check = p.queueFailure.checks?.find((c) => (c.detailsUrl || c.targetUrl) === url);
    const row = el('div', 'prcheck');
    row.append(
      el('span', 'error', '×'),
      link(check?.name || check?.context || 'View merge queue checks', url),
    );
    card.append(row);
    if (p.queueFailure.detailsUnavailable)
      card.append(el('p', 'hint', 'Queue check details are unavailable.'));
  }
  for (const check of (p.checks || [])
    .filter((x) =>
      ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(x.conclusion || x.state),
    )
    .slice(0, 3)) {
    const row = el('div', 'prcheck');
    row.append(
      el('span', 'error', '×'),
      link(check.name || check.context, check.detailsUrl || check.targetUrl),
    );
    card.append(row);
  }
  return card;
}
// Opening a PR menu is the only trigger for feedback reads. Redrawing cards,
// refreshing boards, or switching tabs does not query review threads.
function prMenu(anchor, r, p) {
  const b = repoData(r),
    st = pstatus(p),
    related = p.linkedIssues || [],
    linked = related.filter((i) => normalize(i.repo || r) === normalize(r));
  const running =
      jobFor(r, null, p) || activeJobs(r).find((j) => linked.some((i) => jobTouches(j, i.number))),
    last = lastJob(r, null, p);
  const cacheKey = prFeedbackKey(r, p);
  const local = related.find(
    (i) =>
      normalize(i.repo || r) === normalize(r) &&
      b.issues.some((row) => row.number === i.number && row.state === 'open'),
  );
  const current = local ? b.issues.find((row) => row.number === local.number) : null;
  const eligible = () =>
    p.state === 'OPEN' &&
    !p.draft &&
    p.queued === false &&
    !p.queue &&
    !running &&
    last?.state !== 'needs-review' &&
    reviewFeedback &&
    b.writable &&
    !errors.has(r) &&
    runnerReady(r) &&
    (!p.headRepo || normalize(p.headRepo) === normalize(r));
  const stillOpen = () => menuOpen() && menuAnchor === anchor;
  const refresh = async () => {
    if (!eligible()) return;
    const old = feedbackCache.get(cacheKey);
    if (old?.pending) return;
    feedbackCache.set(cacheKey, { ...old, pending: true, next: Date.now() + 180000 });
    if (stillOpen()) {
      render(menuHeading(r + ' · PR #' + p.number));
      placeMenu();
    }
    try {
      const result = await req('/api/pr-feedback', {
        repo: r,
        issue: current?.number ?? null,
        pr: p.number,
        prVersion: prActionVersion(p),
      });
      feedbackCache.set(cacheKey, {
        result: { ...old?.result, refreshBoard: false, boardStale: false, ...result },
        next: result.stale ? result.retryAt || Date.now() : Date.now() + 180000,
      });
    } catch (e) {
      const refreshBoard = e.message === 'Refresh the project board before loading review feedback.';
      feedbackCache.set(cacheKey, {
        result: { ...old?.result, stale: true, refreshBoard, error: e.message, retryAt: null },
        error: e.message,
        next: Date.now() + (refreshBoard ? 0 : 60000),
      });
    }
    if (stillOpen()) {
      render(menuHeading(r + ' · PR #' + p.number));
      placeMenu();
      (dropdown.querySelector('button:not(:disabled),a[href]') || dropdown).focus({ preventScroll: true });
    } else if (!dialog.open && !menuOpen()) draw();
  };
  const render = (d) => {
    d.append(link('Open PR on GitHub ↗', p.url));
    if (p.state !== 'OPEN' || p.queued !== false || p.queue) {
      d.append(el('p', 'hint', 'No actions while queue state is unverified or PR is queued.'));
      return;
    }
    if (p.queueFailure) {
      d.append(link('View last merge queue checks ↗', queueChecksLink(r, p)));
      if (st.queueFailed)
        d.append(
          el(
            'p',
            'error',
            'The last merge attempt failed on this PR revision. PR checks are separate. Repair the queue failure before retrying, unless you know the failure was transient.',
          ),
        );
      else
        d.append(
          el(
            'p',
            'hint',
            'This revision was removed after failed queue checks. The historical group checks have since ' +
              (p.queueFailure.rollup === 'SUCCESS' ? 'passed.' : 'started again.'),
          ),
        );
    }
    const localIssue = related.find(
      (i) =>
        normalize(i.repo || r) === normalize(r) &&
        b.issues.some((row) => row.number === i.number && row.state === 'open'),
    );
    const i = localIssue ? b.issues.find((row) => row.number === localIssue.number) : null;
    const menuResult = feedbackCache.get(cacheKey)?.result;
    const requiresBoardRefresh = !!(menuResult?.refreshBoard || menuResult?.boardStale);
    const actions = el('div', 'actions pr-actions');
    const add = (kind, disabled = false, digest) =>
      actions.append(
        actionButton(
          r,
          kind,
          i,
          p,
          kind === 'queue' && p.queueFailure ? 'Retry merge queue' : queueRepairLabel(kind, st),
          () => act(r, kind, i, p, undefined, digest),
          'small',
          !b.writable || errors.has(r) || requiresBoardRefresh || disabled,
        ),
      );
    if (p.auto && b.supportsDisableAutoMerge) add('disable-auto');
    if (p.draft) {
      const held = [...(repoData(r)?.jobs || [])]
        .reverse()
        .find(
          (j) =>
            j.state === 'needs-review' && (j.pr === p.number || linked.some((i) => jobTouches(j, i.number))),
        );
      if (running?.id) actions.append(btn('View job', () => workNote(running), 'small'));
      else if (held)
        actions.append(
          btn(
            held.partial ? 'Review partial changes' : 'Review changes',
            () => reviewNote(held),
            'small primary',
          ),
        );
      else
        actions.append(
          actionButton(
            r,
            'publish-draft',
            null,
            p,
            names['publish-draft'],
            () => act(r, 'publish-draft', null, p),
            'small primary',
            !b.writable || errors.has(r) || requiresBoardRefresh || !!running || !canPublishDraft(p),
            'Mark ready for review. GitHub may run PR checks; Spectral will not merge or queue it.',
          ),
        );
    } else {
      if (running) {
        if (running.id) actions.append(btn('View job', () => workNote(running), 'small'));
        if (canEnableAutoMergeDuringRepair(p, b.auto, running)) add('ready');
      } else if (last?.state === 'needs-review')
        actions.append(
          btn(
            last.partial ? 'Review partial changes' : 'Review changes',
            () => reviewNote(last),
            'small primary',
          ),
        );
      else {
        if (canQueue(p)) add('queue');
        else if (!p.queueEnabled && st.merge) add('merge');
        else if (canEnableAutoMerge(p, b.auto)) add('ready');
        if (last?.state === 'failed')
          actions.append(el('p', 'error job-progress', 'Last repair failed: ' + last.note));
        const disabled = !runnerReady(r) || (p.headRepo && normalize(p.headRepo) !== normalize(r));
        if (reviewFeedback && b.writable && !disabled) {
          const cached = feedbackCache.get(cacheKey),
            result = cached?.result;
          if (result && Number.isInteger(result.count)) {
            const kind = repairAction(p, result.count);
            if (kind) add(kind, !!result.stale || !!cached.pending, result.digest);
            if (result.count)
              actions.append(
                el(
                  'p',
                  'hint',
                  result.count +
                    ' unaddressed review item' +
                    (result.count === 1 ? '' : 's') +
                    (result.stale ? ' · last known' : ''),
                ),
              );
          } else if (st.repair) add(st.repair, true);
          if (cached?.pending) actions.append(el('p', 'hint', 'Loading review feedback…'));
          if (result?.stale || cached?.error)
            actions.append(
              el('p', 'hint', result?.error || cached.error || 'Review feedback stale. Refresh pending.'),
            );
          if (result?.retryAt)
            actions.append(el('p', 'hint', 'Retry after ' + new Date(result.retryAt).toLocaleTimeString()));
          if (cached && !cached.pending && (cached.error || result?.stale)) {
            if (result?.refreshBoard)
              actions.append(
                btn(
                  'Refresh project board',
                  () => {
                    feedbackCache.delete(cacheKey);
                    closeMenu(true);
                    void load();
                  },
                  'quiet',
                ),
              );
            else
              actions.append(
                btn(
                  'Retry review feedback',
                  refresh,
                  'quiet',
                  !!errors.get(r) || Date.now() < (result?.retryAt || cached.next || 0),
                ),
              );
          }
        } else if (st.repair) add(st.repair, disabled);
      }
    }
    if (actions.childElementCount) d.append(actions);
  };
  const wasOpen = stillOpen();
  showMenu(anchor, r + ' · PR #' + p.number, render);
  if (!wasOpen && stillOpen() && eligible()) {
    const cached = feedbackCache.get(cacheKey);
    if (
      !cached?.pending &&
      (!cached?.result?.retryAt || Date.now() >= cached.result.retryAt) &&
      (!cached?.error || Date.now() >= cached.next)
    )
      void refresh();
  }
}
function drawRepoPicker() {
  const chips = $('repo-chips');
  chips.replaceChildren();
  for (const r of repositories) {
    const chip = el('div', 'repo-chip');
    const remove = btn(
      '×',
      () => setRepos(repositories.filter((n) => n !== r)),
      'compact',
      false,
      'Remove ' + r,
    );
    remove.setAttribute('aria-label', 'Remove ' + r);
    chip.append(el('span', '', r), remove);
    chips.append(chip);
  }
}
function visibleRows(q) {
  const result = [[], [], [], []],
    blocked = [];
  const matches = (r, item, details = []) =>
    !q || [r, item.title, item.number, ...details].join(' ').toLowerCase().includes(q);
  for (const r of repositories) {
    const b = repoData(r);
    if (!b) continue;
    for (const i of b.issues) {
      if (i.state !== 'open') continue;
      const hasVisiblePR = i.prs.some(
        (p) =>
          p.state === 'OPEN' &&
          repositories.some((target) =>
            (repoData(target)?.pullRequests || []).some(
              (row) =>
                row.state === 'OPEN' && (p.url ? row.url === p.url : target === r && row.number === p.number),
            ),
          ),
      );
      if (hasVisiblePR) continue;
      if (!matches(r, i, [i.type, ...i.labels.map((l) => l.name)])) continue;
      const active = jobFor(r, i),
        isBlocked = i.blockers.length > 0,
        inProgress =
          !!active ||
          (!isBlocked &&
            (['In progress', 'In review'].includes(statusName(i)) || i.prs.some((p) => p.state === 'OPEN')));
      if (!active && isBlocked) {
        blocked.push({ r, i });
        if (!showBlocked) continue;
      }
      result[inProgress ? 1 : 0].push({ r, i });
    }
    for (const p of b.pullRequests || []) {
      if (
        p.state !== 'OPEN' ||
        !matches(
          r,
          p,
          (p.linkedIssues || []).map((i) => i.title + ' #' + i.number),
        )
      )
        continue;
      result[p.queued || p.queue ? 3 : 2].push({ r, p });
    }
  }
  result[3].sort(
    (a, b) =>
      repositories.indexOf(a.r) - repositories.indexOf(b.r) ||
      (a.p.queue?.position ?? Infinity) - (b.p.queue?.position ?? Infinity),
  );
  return { result, blocked };
}
function draw() {
  closeMenu();
  const q = $('search').value.trim().toLowerCase(),
    scroll = board.scrollLeft;
  const { result, blocked } = visibleRows(q);
  const visibleKeys = new Set(result[2].map(({ r, p }) => prFeedbackKey(r, p)));
  for (const k of feedbackCache.keys()) if (!visibleKeys.has(k)) feedbackCache.delete(k);
  board.replaceChildren();
  drawRepoPicker();
  const counts = repositories.map(repoData).filter(Boolean);
  $('mode').textContent =
    repositories.length === 1 && repositories[0] === 'demo/spectral'
      ? 'Demo · no changes online'
      : counts.some((b) => b.writable && b.repo !== 'demo/spectral')
        ? 'Live workspace'
        : 'GitHub · read only';
  $('subtitle').textContent =
    repositories.length +
    ' repositories · ' +
    counts.reduce((n, b) => n + b.issues.filter((i) => i.state === 'open').length, 0) +
    ' open issues · ' +
    result[2].length +
    ' in review · ' +
    result[3].length +
    ' in queue';
  const problems = $('repo-errors');
  problems.replaceChildren();
  for (const [r, e] of errors) problems.append(el('p', 'error', r + ': ' + e));
  for (const [idx, name] of col.entries()) {
    const sect = el('section', 'column' + (idx === 2 ? ' pr-boundary' : '')),
      head = el('div', 'col-top');
    head.append(
      el('span', 'dot ' + colors[idx]),
      el('span', '', name),
      el('span', 'count', String(result[idx].length)),
    );
    sect.append(head);
    const stack = el('div', 'cards');
    if (result[idx].length)
      for (const { r, i, p } of result[idx]) stack.append(i ? issueCard(r, i) : prCard(r, p));
    else
      stack.append(
        el(
          'div',
          'empty',
          repositories.some((r) => refreshTickets.has(r) && !boards.has(r) && !errors.has(r))
            ? 'Loading repositories…'
            : 'No matching ' + (idx < 2 ? 'issues' : 'pull requests'),
        ),
      );
    sect.append(stack);
    if (idx === 0 && blocked.length)
      sect.append(
        btn(
          (showBlocked ? 'Hide' : 'Show') +
            ' ' +
            blocked.length +
            ' blocked issue' +
            (blocked.length === 1 ? '' : 's'),
          () => {
            showBlocked = !showBlocked;
            draw();
          },
          'blocked-toggle',
        ),
      );
    board.append(sect);
  }
  board.scrollLeft = scroll;
  drawMerged();
}
function drawMerged() {
  if ($('merged-sidebar').hidden) return;
  const cards = $('merged-cards');
  cards.replaceChildren();
  const recent = repositories
    .flatMap((r) => (repoData(r)?.mergedPullRequests || []).map((p) => ({ r, p })))
    .sort((a, b) => (Date.parse(b.p.mergedAt) || 0) - (Date.parse(a.p.mergedAt) || 0))
    .slice(0, 10);
  if (!recent.length) cards.append(el('div', 'empty', 'No recently merged pull requests'));
  else for (const { r, p } of recent) cards.append(prCard(r, p, { merged: true }));
}
function toggleMerged(open) {
  $('merged-sidebar').hidden = !open;
  $('recent-merged').setAttribute('aria-expanded', String(open));
  if (open) drawMerged();
}
const readLocal = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const writeLocal = (k, v) => {
  try {
    localStorage.setItem(k, v);
  } catch {}
};
const selectionKey = 'spectral:repositories',
  pendingSelectionKey = 'spectral:repository-selection-pending';
let selectionReady = false,
  selection = { repositories: null, revision: 0, operationId: null },
  pendingSelection = null,
  savingSelection = null,
  selectionRetryAt = 0;
const selectionID = (value) =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const readJSON = (key) => {
  try {
    return JSON.parse(readLocal(key));
  } catch {
    return null;
  }
};
function parseSelection(value) {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0) return null;
  if (value.revision === 0 && value.repositories === null && value.operationId === null) return value;
  const repos = normalizeRepositorySelection(value.repositories);
  return repos !== null && value.revision > 0 && selectionID(value.operationId)
    ? { repositories: repos, revision: value.revision, operationId: value.operationId }
    : null;
}
function readPendingSelection() {
  const value = readJSON(pendingSelectionKey),
    repos = normalizeRepositorySelection(value?.repositories);
  return repos !== null &&
    selectionID(value?.operationId) &&
    Number.isSafeInteger(value.baseRevision) &&
    value.baseRevision >= 0 &&
    (value.predecessor == null || selectionID(value.predecessor))
    ? { ...value, repositories: repos }
    : null;
}
function storePending(value) {
  pendingSelection = value;
  writeLocal(pendingSelectionKey, JSON.stringify(value));
}
function clearPending(value) {
  if (pendingSelection?.operationId === value?.operationId) pendingSelection = null;
  if (readPendingSelection()?.operationId === value?.operationId)
    try {
      localStorage.removeItem(pendingSelectionKey);
    } catch {}
}
function applyRepoSelection(next, { refresh = true } = {}) {
  repositories = next;
  writeLocal(selectionKey, JSON.stringify(next));
  testHealth?.setRepositories([...availableRepos, ...repositories]);
  for (const r of boards.keys())
    if (!repositories.includes(r)) {
      boards.delete(r);
      errors.delete(r);
      cardRevisions.delete(r);
    }
  draw();
  drawNotifications();
  if (refresh && selectionReady) {
    void load(true);
    void pollNotifications();
  }
}
function queueSelectionSave(next) {
  storePending({
    repositories: [...next],
    operationId: crypto.randomUUID(),
    baseRevision: selection.revision,
    predecessor: savingSelection?.operationId ?? null,
  });
  selectionRetryAt = 0;
  void flushSelectionSave();
}
async function flushSelectionSave() {
  if (!selectionReady || !token || savingSelection || !pendingSelection || Date.now() < selectionRetryAt)
    return;
  const request = (savingSelection = { ...pendingSelection });
  try {
    // keepalive plus the pending record lets explicit changes survive a reload
    // before the server response. The revision/predecessor guards reject stale
    // writes from another tab or out-of-order requests.
    const response = await fetch('/api/board-repositories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Spectral-Token': token },
      body: JSON.stringify(request),
      keepalive: true,
    });
    const result = await response.json();
    if (!response.ok && response.status !== 409)
      throw Error(result.error || 'Could not save repository selections.');
    const server = parseSelection(result);
    if (!server) throw Error('Could not verify saved repository selections.');
    selection = server;
    if (result.accepted !== true) {
      const latest = pendingSelection;
      if (latest) clearPending(latest);
      applyRepoSelection(server.repositories ?? []);
      notice('Repository selections changed in another tab. Loaded the saved workspace selection.', true);
    } else if (pendingSelection?.operationId === request.operationId) clearPending(request);
    else if (pendingSelection) {
      storePending({ ...pendingSelection, baseRevision: server.revision, predecessor: null });
    }
    selectionRetryAt = 0;
  } catch {
    selectionRetryAt = Date.now() + 6000;
    notice(
      'Repository selection could not sync to the workspace. The browser copy is retained; retrying on refresh.',
      true,
    );
  } finally {
    savingSelection = null;
    if (pendingSelection && selectionRetryAt === 0) void flushSelectionSave();
  }
}
function restoreRepoSelection(config) {
  const server = parseSelection(config.boardSelection),
    cached = normalizeRepositorySelection(readJSON(selectionKey)),
    pending = readPendingSelection();
  // If the upgraded server cannot supply its saved selection, retain browser
  // preferences without sending a speculative mutation.
  if (!server) {
    applyRepoSelection(cached ?? [normalize(config.default)], { refresh: false });
    return;
  }
  selection = server;
  selectionReady = true;
  if (pending) {
    const matches =
      server.operationId === pending.operationId ||
      (server.repositories !== null &&
        JSON.stringify(server.repositories) === JSON.stringify(pending.repositories));
    if (matches) clearPending(pending);
    else if (
      pending.baseRevision === server.revision ||
      (server.operationId !== null && pending.predecessor === server.operationId)
    ) {
      storePending(pending);
      applyRepoSelection(pending.repositories, { refresh: false });
      void flushSelectionSave();
      return;
    } else clearPending(pending);
  }
  if (server.repositories !== null) {
    applyRepoSelection(server.repositories, { refresh: false });
    return;
  }
  const initial = cached ?? [normalize(config.default)];
  applyRepoSelection(initial, { refresh: false });
  queueSelectionSave(initial);
}
function setRepos(next) {
  if (!selectionReady) {
    notice('Workspace repository selections are still loading. Refresh and try again.', true);
    return;
  }
  const normalized = normalizeRepositorySelection(next);
  if (normalized === null) {
    notice('Choose up to 50 valid repositories.', true);
    return;
  }
  applyRepoSelection(normalized);
  queueSelectionSave(normalized);
}
async function load(force = false, only = null) {
  if (refreshTickets.size && !force) {
    refreshPending = true;
    return;
  }
  const ticket = Symbol(),
    selected = only ? repositories.filter((r) => only.includes(r)) : [...repositories],
    revisions = selected.map((r) => cardRevisions.get(r) || 0);
  let changed = false,
    confirmed = false;
  for (const r of selected) refreshTickets.set(r, ticket);
  try {
    const responses = await Promise.allSettled(
      selected.map((r) =>
        req('/api/board?repo=' + encodeURIComponent(r) + '&closed=1' + (force ? '&fresh=1' : '')),
      ),
    );
    responses.forEach((value, n) => {
      const r = selected[n];
      if (refreshTickets.get(r) !== ticket) return;
      if (revisions[n] !== (cardRevisions.get(r) || 0) || !repositories.includes(r)) return;
      if (force) changed = true;
      if (value.status === 'fulfilled') {
        if (JSON.stringify(boards.get(r)) !== JSON.stringify(value.value) || errors.has(r)) changed = true;
        // A refresh joining an invalidated in-flight cache request may be
        // explicitly stale. Preserve a confirmed action result until a fresh
        // snapshot arrives, while showing the usual repository error.
        if (!value.value.refresh?.stale || !cardRevisions.get(r)) boards.set(r, value.value);
        if (value.value.refresh?.stale) {
          const info = value.value.refresh;
          errors.set(
            r,
            'Showing last known data from ' +
              new Date(info.asOf).toLocaleTimeString() +
              '. ' +
              (info.error || 'Refresh delayed.') +
              (info.retryAt ? ' Retry after ' + new Date(info.retryAt).toLocaleTimeString() + '.' : ''),
          );
        } else {
          errors.delete(r);
          if (force && pending.reconcile(r, (item) => reflected(value.value, item))) confirmed = true;
        }
      } else {
        if (errors.get(r) !== value.reason.message) changed = true;
        errors.set(r, value.reason.message);
      }
    });
  } finally {
    for (const r of selected) {
      if (refreshTickets.get(r) === ticket) refreshTickets.delete(r);
    }
    if (confirmed || (changed && !dialog.open && !menuOpen())) draw();
    if (!refreshTickets.size && refreshPending) {
      refreshPending = false;
      void load();
    }
  }
}
const notifySettings = 'spectral:desktop-notifications',
  feeds = new Map(),
  notifyPending = new Set();
const notifyKey = (r, type) => 'spectral:notifications:' + r + ':' + type;
const readCursor = (r, type) => Number(readLocal(notifyKey(r, type))) || 0;
const desktopsOn = () =>
  typeof Notification !== 'undefined' &&
  Notification.permission === 'granted' &&
  readLocal(notifySettings) === 'on';
function drawNotifications() {
  const list = $('notification-list'),
    n = $('notification-count'),
    msg = $('notification-message'),
    desktop = $('notifications-desktop');
  const events = repositories
    .flatMap((r) => (feeds.get(r)?.events || []).map((e) => ({ ...e, repo: r })))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const unread = events.filter((e) => e.id > readCursor(e.repo, 'read')).length;
  n.textContent = unread > 99 ? '99+' : String(unread);
  n.hidden = !unread;
  $('notifications').setAttribute(
    'aria-label',
    unread ? 'Notifications, ' + unread + ' unread' : 'Notifications',
  );
  $('notifications-read').disabled = !unread;
  const unsupported = typeof Notification === 'undefined' || !window.isSecureContext;
  desktop.disabled =
    unsupported || !repositories.some((r) => r !== 'demo/spectral') || Notification.permission === 'denied';
  desktop.textContent = unsupported
    ? 'Desktop alerts unavailable in this browser'
    : Notification.permission === 'denied'
      ? 'Desktop alerts blocked by browser'
      : desktopsOn()
        ? 'Disable desktop alerts'
        : 'Enable desktop alerts';
  msg.textContent = !events.length ? 'No new activity yet.' : '';
  msg.hidden = !!events.length;
  list.replaceChildren();
  for (const e of events) {
    const li = el('li', e.id > readCursor(e.repo, 'read') ? 'unread' : '');
    const title =
      e.kind === 'issue'
        ? 'Issue #' + e.issue + ' moved to ' + e.to
        : e.title + ' · ' + (e.pr ? 'PR #' + e.pr : e.issue ? 'Issue #' + e.issue : 'Test health');
    li.append(el('strong', '', title), el('span', 'hint', e.repo));
    const row = el('div', 'notification-row');
    row.append(el('time', 'hint', new Date(e.at).toLocaleString()));
    const job = e.job && repoData(e.repo)?.jobs?.find((j) => j.id === e.job);
    if (job)
      row.append(
        btn(
          'View job',
          () => {
            $('notification-panel').hidePopover();
            workNote(job);
          },
          'quiet',
        ),
      );
    else if (e.repo !== 'demo/spectral' && (e.pr || e.issue))
      row.append(
        link(
          'Open on GitHub',
          'https://github.com/' + e.repo + '/' + (e.pr ? 'pull/' + e.pr : 'issues/' + e.issue),
        ),
      );
    li.append(row);
    list.append(li);
  }
}
function desktopAlert(event, current) {
  try {
    const n = new Notification('Spectral', {
      body: event.kind === 'issue' ? 'An issue moved to a different status.' : event.title + '.',
      tag: 'spectral:' + current + ':' + event.id,
    });
    n.onclick = () => {
      window.focus();
      const panel = $('notification-panel');
      if (!panel.matches(':popover-open')) panel.showPopover();
      n.close();
    };
  } catch {}
}
async function pollNotifications() {
  await Promise.all(
    repositories.map(async (current) => {
      if (notifyPending.has(current)) return;
      notifyPending.add(current);
      try {
        const fresh = await req('/api/notifications', { repo: current });
        if (!repositories.includes(current)) return;
        feeds.set(current, fresh);
        const max = fresh.events.at(-1)?.id;
        if (max !== undefined && current !== 'demo/spectral') {
          const raw = readLocal(notifyKey(current, 'delivered')),
            previous = Number(raw) || 0;
          if (raw === null || max > previous) {
            writeLocal(notifyKey(current, 'delivered'), max);
            if (raw !== null && desktopsOn())
              for (const e of fresh.events.filter((e) => e.id > previous)) desktopAlert(e, current);
          }
        }
      } catch {
      } finally {
        notifyPending.delete(current);
      }
    }),
  );
  drawNotifications();
}
$('notifications').addEventListener('click', () => {
  drawNotifications();
  void pollNotifications();
});
$('notifications-read').addEventListener('click', () => {
  for (const r of repositories) writeLocal(notifyKey(r, 'read'), feeds.get(r)?.events.at(-1)?.id || 0);
  drawNotifications();
});
$('notifications-desktop').addEventListener('click', async () => {
  if (desktopsOn()) writeLocal(notifySettings, 'off');
  else if (typeof Notification !== 'undefined') {
    try {
      if ((await Notification.requestPermission()) === 'granted') writeLocal(notifySettings, 'on');
    } catch {}
  }
  drawNotifications();
});
window.addEventListener('storage', (e) => {
  if (e.key?.startsWith('spectral:')) drawNotifications();
});
window.addEventListener('focus', () => {
  void pollNotifications();
  selectionRetryAt = 0;
  void flushSelectionSave();
});
$('repos').addEventListener('submit', (e) => {
  e.preventDefault();
  const next = $('repo').value.trim();
  if (!validRepo(next)) {
    notice('Enter owner/repository.', true);
    return;
  }
  $('repo').value = '';
  setRepos([...repositories, next]);
});
$('search').addEventListener('input', draw);
$('refresh').addEventListener('click', () => {
  notice('');
  selectionRetryAt = 0;
  void flushSelectionSave();
  if ($('test-monitoring').hidden) void load(true);
  else void testHealth?.refresh();
});
$('recent-merged').addEventListener('click', () => toggleMerged($('merged-sidebar').hidden));
$('close-merged').addEventListener('click', () => toggleMerged(false));
function selectTab(project) {
  $('project-management').hidden = !project;
  $('test-monitoring').hidden = project;
  $('project-tab').setAttribute('aria-pressed', String(project));
  $('test-tab').setAttribute('aria-pressed', String(!project));
  document.title = project ? 'Spectral · Project board' : 'Spectral · Test monitoring';
  if (!project) {
    toggleMerged(false);
    testHealth?.show();
  } else testHealth?.hide();
}
function applyWorkspaceRoute(route) {
  if (route.tab === 'project-management') {
    selectTab(true);
    return;
  }
  testHealth.restoreRoute(route);
  // A route without a repository resolves to the current configured default.
  // Canonicalize it without creating extra history or triggering another fetch.
  if (!route.repo) workspaceRouter.navigate(testHealth.routeState(), { replace: true, update: false });
  selectTab(false);
}
function openTab(project) {
  if (workspaceRouter) {
    workspaceRouter.navigate(project ? { tab: 'project-management' } : testHealth.routeState());
    return;
  }
  window.location.hash = project ? '#/project-management' : '#/test-monitoring';
}
$('project-tab').addEventListener('click', () => openTab(true));
$('test-tab').addEventListener('click', () => openTab(false));
(async () => {
  try {
    const c = await req('/api/config');
    token = c.token;
    reviewFeedback = c.reviewFeedback;
    restoreRepoSelection(c);
    const dl = $('repo-list'),
      add = (s) => {
        const o = el('option');
        o.value = s;
        dl.append(o);
        availableRepos.add(s);
      };
    add('demo/spectral');
    testHealth = initTestHealth({
      request: req,
      showJob: workNote,
      defaultRepo: c.healthDefault || repositories[0] || c.default,
      repoChoices: [...availableRepos, ...repositories, c.healthDefault].filter(Boolean),
      notify: notice,
      onRoute: (route, options) => workspaceRouter?.navigate(route, { ...options, update: false }),
    });
    workspaceRouter = createWorkspaceRouter({
      location: window.location,
      history: window.history,
      subscribe: (event, fn) => window.addEventListener(event, fn),
      onRoute: applyWorkspaceRoute,
    });
    workspaceRouter.start();
    void pollNotifications();
    setInterval(pollNotifications, 60000);
    await load();
    req('/api/repos')
      .then((x) => {
        x.forEach(add);
        testHealth?.setRepositories([...availableRepos, ...repositories]);
      })
      .catch(() => {});
    setInterval(() => {
      if (!dialog.open && !menuOpen() && !document.hidden) {
        void flushSelectionSave();
        if ($('project-management').hidden) return;
        void load();
      }
    }, 10000);
  } catch (e) {
    const fallback = normalizeRepositorySelection(readJSON(selectionKey));
    if (fallback !== null) applyRepoSelection(fallback, { refresh: false });
    notice(e.message, true);
  }
})();
