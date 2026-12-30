import { actionReceipts } from './action-receipts.mjs';
const receipts = actionReceipts();
import http from 'node:http';
import { readFileSync, mkdirSync, writeFileSync, renameSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  api,
  pages,
  gh,
  board,
  pr,
  status,
  comment,
  label,
  deps,
  disableAutoMerge,
  enableAutoMergeOnly,
  publishDraftPR,
  closeCompletedIssue,
  githubCooldown,
} from './github.mjs';
import {
  JOBS,
  validRepo,
  issueActions,
  canImplementIssue,
  statusName,
  prState,
  staleJobLabels,
  canQueue,
  canEnableAutoMerge,
  canEnableAutoMergeDuringRepair,
  canPublishDraft,
  workflowCount,
  includesFeedback,
  repairAction,
  jobIssues,
  jobTouches,
  batchKinds,
  batchIssueNumbers,
  commonBatchActions,
  prActionVersion,
  queueAttemptKey,
  prCardActions,
  prActionReflected,
} from './core.mjs';
import { createDashboardCache } from './dashboard-cache.mjs';
import { publicHttpError } from './http-errors.mjs';
import { loadFeedback, feedbackDigest } from './review-feedback.mjs';
import { sample } from './demo.mjs';
import { publishScreenshots } from './screenshot-delivery.mjs';
import { findDesignReferences } from './design-references.mjs';
import { redactGitHubText } from './github-read.mjs';
import { updateJobProgress } from './job-progress.mjs';
import { execute, cleanup, nomacKey, readReview, approveReview, NOMAC_QUEUE_SECONDS } from './worker.mjs';
import { NOMAC_LIMITS } from './nomac.mjs';
import { recordJobNotification, observeIssueStatuses } from './notifications.mjs';
import { createTestHealthStore } from './test-health.mjs';
import { createTestHealthService, healthQuery, healthActionSnapshot } from './test-health-service.mjs';
import { MAX_WEBHOOK_BYTES } from './test-health-webhook.mjs';
import { readBoardRepositories, saveBoardRepositories } from './board-repositories.mjs';
const root = path.dirname(fileURLToPath(import.meta.url)),
  dir = path.resolve(process.env.SPECTRAL_DATA || path.join(root, '.spectral'));
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = path.join(dir, 'state.json'),
  liveSetting = process.env.SPECTRAL_LIVE_REPOS,
  allWritable = liveSetting === undefined || liveSetting.trim() === '*',
  live = new Set(
    (liveSetting || '')
      .toLowerCase()
      .split(',')
      .map((x) => x.trim())
      .filter(validRepo),
  );
let db = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { demo: sample(), jobs: [] };
const token = randomUUID();
const cached = createDashboardCache({ ttl: 120000, cooldown: githubCooldown }),
  feedbackCached = createDashboardCache({ ttl: 180000, cooldown: githubCooldown }),
  active = new Map(),
  gates = new Set();
function save() {
  writeFileSync(file + '.tmp', JSON.stringify(db), { mode: 0o600 });
  renameSync(file + '.tmp', file);
}
const demoID = 'demo/spectral',
  isDemo = (r) => r === demoID;
function preferences() {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    return {};
  }
}
function defaultRepo() {
  try {
    const preferred = preferences().defaultRepository;
    if (validRepo(preferred)) return preferred;
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
  }
  return live.values().next().value || demoID;
}
const isLive = (r) => validRepo(r) && (allWritable || live.has(r.toLowerCase()));
const hasWrite = async (r) => {
  if (!isLive(r)) return false;
  try {
    const meta = await api(`repos/${r}`);
    return meta?.permissions?.push === true && meta.archived !== true && meta.disabled !== true;
  } catch {
    return false;
  }
};
const sameRepo = (a, b) => a.toLowerCase() === b.toLowerCase();
const busy = (r, n, p) =>
  db.jobs.some(
    (j) =>
      sameRepo(j.repo, r) &&
      (['running', 'publishing', 'queued'].includes(j.state) || j.session || active.has(j.id)) &&
      (jobTouches(j, n) || (p && j.pr === p)),
  );
const safeFailure = (e) =>
  redactGitHubText(String(e?.message || e))
    .replace(
      /(?:https:\/\/[^\s]+\?[^\s]+|(?:nmk_|gh[pousr]_)[A-Za-z0-9_]+|\bses_[A-Za-z0-9_-]{6,}\b)/g,
      '[redacted]',
    )
    .trim();
const brief = (text) => (text.length > 420 ? text.slice(0, 419).trimEnd() + '…' : text);
const fail = (e) => brief(safeFailure(e));
const healthPreferences = preferences().testHealth || {};
const rates = Object.fromEntries(
  Object.entries(healthPreferences.runnerRates || {}).filter(
    ([key, value]) =>
      /^[\w.-]{1,80}$/.test(key) &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= 100,
  ),
);
const artifactNames = Array.isArray(healthPreferences.artifactNames)
  ? healthPreferences.artifactNames.filter((x) => typeof x === 'string' && x.length <= 160).slice(0, 30)
  : [];
const healthDir = path.join(dir, 'test-health'),
  healthStore = createTestHealthStore(healthDir, { runnerRates: { nomac: 0.9, ...rates }, artifactNames });
const healthService = createTestHealthService(healthDir, {
  store: healthStore,
  readRepository: (repo) => api(`repos/${repo}`),
  webhookSecret: process.env.SPECTRAL_GITHUB_WEBHOOK_SECRET,
  redact: fail,
});
const healthKinds = new Set(['investigate-tests', 'fix-test']);
const healthBusy = (repo, except) =>
  db.jobs.some(
    (j) =>
      j.id !== except &&
      sameRepo(j.repo, repo) &&
      healthKinds.has(j.kind) &&
      (['running', 'publishing', 'needs-review', 'queued'].includes(j.state) ||
        j.session ||
        active.has(j.id)),
  );
const healthRepo = async (input) => {
  const { repo, scope, period, branch, lane } = healthQuery(input);
  if (isDemo(repo)) return { repo, scope, period, branch, lane, demo: true };
  await healthService.readAccess(repo);
  return { repo, scope, period, branch, lane, demo: false };
};
function rememberFailure(j, e) {
  j.errorDetail = safeFailure(e);
  j.note = brief(j.errorDetail);
  save();
}
function jobDetail(j) {
  const note = j.note || j.state;
  let detail = j.errorDetail;
  if (!detail && j.state === 'failed') {
    // Older runs kept only a summary in board state; restore structured errors
    // only when they match that summary. Never expose the raw terminal log.
    try {
      const r = JSON.parse(readFileSync(path.join(dir, 'runs', j.id, 'codex', 'result.json'), 'utf8'));
      const legacy = [r.summary, r.evidence].map((x) => String(x ?? '')).join(' ');
      const raw = legacy.replace(
        /(?:https:\/\/[^\s]+\?[^\s]+|(?:nmk_|gh[pousr]_)[A-Za-z0-9_]+)/g,
        '[redacted]',
      );
      if (r.outcome === 'blocked' && note.startsWith(raw.slice(0, 420)))
        detail = safeFailure([r.summary, r.evidence].filter(Boolean).join('\n\n'));
    } catch {}
  }
  if (!detail) return safeFailure(note);
  const summary = j.errorDetail ? brief(j.errorDetail) : note.slice(0, 420);
  const suffix = note.startsWith(summary) ? note.slice(summary.length).trim() : '';
  return safeFailure(suffix ? detail + '\n\n' + suffix : detail);
}
function publicProgress(j) {
  const p = j.progress || {},
    command = p.command;
  let patchSavedAt = null;
  if (j.kind !== 'design' && j.stage !== 'design') {
    try {
      const patch = statSync(path.join(dir, 'runs', j.id, 'changes.patch'));
      if (patch.isFile()) patchSavedAt = p.patchSavedAt || patch.mtime.toISOString();
    } catch {}
  }
  return {
    state: j.state,
    phase: j.phase ?? null,
    kind: j.kind,
    stage: j.stage ?? null,
    runner: j.runner ?? 'nomac',
    step: fail(
      j.state === 'running' || j.state === 'publishing'
        ? j.note
        : j.state === 'needs-review'
          ? j.review?.partial
            ? 'Partial repair ready for review'
            : 'Ready for review'
          : j.state === 'complete'
            ? j.partialPublished
              ? 'Partial repair published'
              : 'Completed'
            : j.state === 'failed'
              ? 'Failed'
              : j.state === 'canceled'
                ? 'Canceled'
                : j.state,
    ),
    stepSince: j.stepSince || j.started || null,
    command: command
      ? {
          label: command.label,
          state: command.state,
          startedAt: command.startedAt,
          finishedAt: command.finishedAt ?? null,
        }
      : null,
    lastFailure: p.lastFailure ?? null,
    lastOutputAt: p.lastOutputAt ?? null,
    patchSavedAt,
    shots: j.shots || [],
  };
}
async function getBoard(repo, closed) {
  if (isDemo(repo)) {
    // Legacy demo files stored PRs under issue cards; derive the new board without losing them.
    const b = db.demo,
      prs = new Map();
    for (const p of b.standalonePullRequests || []) prs.set(p.number, { p, linkedIssues: [] });
    for (const i of b.issues)
      for (const p of i.prs) {
        if (!prs.has(p.number)) prs.set(p.number, { p, linkedIssues: [] });
        prs.get(p.number).linkedIssues.push({ repo, number: i.number, title: i.title, url: i.url });
      }
    for (const { p, linkedIssues } of prs.values()) {
      p.repo = repo;
      p.linkedIssues = linkedIssues;
    }
    return {
      ...b,
      pullRequests: [...prs.values()].map((v) => v.p).filter((p) => p.state === 'OPEN'),
      mergedPullRequests: [...prs.values()]
        .map((v) => v.p)
        .filter((p) => p.state === 'MERGED')
        .sort((a, b) => (Date.parse(b.mergedAt) || 0) - (Date.parse(a.mergedAt) || 0))
        .slice(0, 10),
    };
  }
  // Action and approval checks always fetch from GitHub directly.
  return board(repo, closed);
}
const readBoardSnapshot = (repo, closed = true, force = false) =>
  cached.read(repo + ':' + closed, () => board(repo, closed), { force: force && githubCooldown() === 0 });
async function boardSnapshot(repo, closed, force) {
  if (isDemo(repo)) return decorate(await getBoard(repo, closed));
  const result = await readBoardSnapshot(repo, closed, force);
  if (!result.value) {
    const error = Error('GitHub board is unavailable.');
    error.retryAt = result.retryAt;
    throw error;
  }
  return {
    ...decorate(result.value),
    refresh: { stale: result.stale, asOf: result.asOf, retryAt: result.retryAt, error: result.error },
  };
}
const notificationFetches = new Map();
const notificationFeed = (repo) => ((db.notifications ??= {})[repo] ??= { seq: 0, events: [] });
async function refreshIssueNotifications(repo) {
  const feed = notificationFeed(repo);
  if (isDemo(repo)) {
    if (observeIssueStatuses(feed, db.demo.issues)) save();
    return;
  }
  const existing = notificationFetches.get(repo);
  if (existing && (existing.pending || Date.now() - existing.time < 120000)) return existing.promise;
  const entry = { time: Date.now(), pending: true };
  entry.promise = pages(`repos/${repo}/issues?state=all&per_page=100`)
    .then((issues) => {
      if (observeIssueStatuses(feed, issues)) save();
      return true;
    })
    .catch(() => false)
    .finally(() => {
      entry.pending = false;
    });
  notificationFetches.set(repo, entry);
  return entry.promise;
}
const flush = (repo) => {
  cached.invalidate(repo + ':');
  feedbackCached.invalidate(repo + ':');
};
const describeJob = ({
  issue,
  issues,
  pr,
  kind,
  state,
  id,
  note,
  shots,
  started,
  phase,
  runner,
  stage,
  health,
  openedIssue,
  openedPR,
  review,
  partialPublished,
}) => ({
  issue,
  issues,
  pr,
  kind,
  state,
  id,
  note: fail(note),
  shots,
  started,
  phase,
  runner,
  stage,
  partial: !!review?.partial || !!partialPublished,
  health: health
    ? {
        testId: health.selectedTest?.id,
        suiteId: health.selectedSuite?.id,
        runId: health.run?.runId,
        attempt: health.run?.attempt,
      }
    : undefined,
  openedIssue,
  openedPR,
  runId: health?.run?.runId,
  attempt: health?.run?.attempt,
  testId: health?.selectedTest?.id,
  suiteId: health?.selectedSuite?.id,
});
function decorate(b) {
  const jobs = db.jobs.filter((j) => sameRepo(j.repo, b.repo));
  return {
    ...b,
    runningWorkflows: workflowCount(db.jobs, b.repo),
    supportsDisableAutoMerge: true,
    writable: isDemo(b.repo) || (isLive(b.repo) && b.canWrite === true),
    workerReady: isDemo(b.repo) || !!nomacKey(),
    jobs: jobs
      .filter((j, n) => n >= jobs.length - 40 || j.state === 'needs-review' || active.has(j.id))
      .map(describeJob),
  };
}
async function markBatchInReview(j) {
  if (j.kind !== 'implement' || jobIssues(j).length < 2) return '';
  const results = await Promise.allSettled(
    jobIssues(j).map(async (n) => {
      const previous = await api(`repos/${j.repo}/issues/${n}`);
      if (
        previous.state === 'open' &&
        previous.status?.name === 'In progress' &&
        (await status(j.repo, n, 'In review')).status?.name !== 'In review'
      )
        throw Error('GitHub did not confirm the status.');
    }),
  );
  return results.some((x) => x.status === 'rejected')
    ? ' Some issue statuses could not be moved to In review.'
    : '';
}
async function finish(j, ctx, controller) {
  const demo = isDemo(j.repo);
  const event = (s, phase) => {
    if (j.note !== s || j.phase !== phase) {
      j.note = s;
      j.phase = phase;
      j.stepSince = new Date().toISOString();
      save();
    }
  };
  let result;
  try {
    const numbers = jobIssues(j),
      items = numbers.map((n) => ctx.board.issues.find((i) => i.number === n));
    const stale = (i) => staleJobLabels(i.labels, j.kind);
    if (demo) {
      for (const item of items) {
        const labels = stale(item);
        item.labels = item.labels.filter((l) => !labels.includes(l.name));
      }
      save();
      await new Promise((ok, bad) => {
        const t = setTimeout(ok, 2200);
        controller.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            bad(Error('Canceled'));
          },
          { once: true },
        );
      });
      const i = db.demo.issues.find((i) => i.number === j.issue),
        p = ctx.pr;
      if (
        j.kind === 'design' ||
        (j.kind === 'implement' &&
          !j.issues &&
          i?.labels.some((l) => l.name.toLowerCase() === 'ui') &&
          !i.labels.some((l) => l.name.toLowerCase() === 'design ready'))
      ) {
        if (j.kind === 'implement') j.stage = 'design';
        for (const item of items) {
          item.labels = item.labels.filter((l) => l.name !== 'design ready');
          item.labels.push({ name: 'design ready', color: '2D9E87' });
        }
        result = {
          note:
            numbers.length > 1
              ? 'Design proposals ready for ' + numbers.map((n) => '#' + n).join(', ') + '.'
              : 'Design ready. Suggested approach: show the most recent activity first; group older entries by day.',
        };
      } else if (j.kind === 'implement') {
        const next =
          numbers.length === 1
            ? 100 + j.issue
            : Math.max(100, ...db.demo.issues.flatMap((x) => x.prs.map((v) => v.number))) + 1;
        const shared = {
          number: next,
          title:
            numbers.length === 1
              ? 'Implement ' + i.title
              : 'Implement ' + numbers.map((n) => '#' + n).join(', '),
          state: 'OPEN',
          queued: false,
          sha: 'example',
          mergeable: 'MERGEABLE',
          mergeState: 'BLOCKED',
          rollup: 'PENDING',
        };
        for (const item of items) {
          item.status.name = 'In review';
          item.prs.push(shared);
        }
      } else if (p) {
        p.mergeable = 'MERGEABLE';
        p.mergeState = 'BLOCKED';
        p.rollup = 'PENDING';
        p.queueFailure = null;
        if (includesFeedback(j.kind)) p.feedbackCount = 0;
      }
    } else {
      for (const item of items) {
        controller.signal.throwIfAborted();
        await Promise.all(stale(item).map((name) => label(j.repo, item.number, name, false)));
        await label(j.repo, item.number, JOBS[j.kind], true);
        if (!j.pr) await status(j.repo, item.number, 'In progress');
      }
      flush(j.repo);
      const designReferences = findDesignReferences(j, db.jobs);
      result = await execute(
        j,
        ctx,
        dir,
        controller.signal,
        event,
        (s) => {
          j.session = s;
          save();
        },
        (detail) => {
          const p = (j.progress ??= {});
          if (updateJobProgress(p, detail)) save();
        },
        designReferences,
      );
      if (result.opened && numbers.length > 1) result.note += await markBatchInReview(j);
      if (j.kind === 'design' || result.stage === 'design') {
        controller.signal.throwIfAborted();
        const reports = result.designs || [{ issue: j.issue, body: result.comment }];
        const sent = [],
          missed = [];
        j.shots = result.shots || [];
        for (const proposal of reports) {
          try {
            controller.signal.throwIfAborted();
            await comment(j.repo, proposal.issue, proposal.body);
            sent.push(proposal.issue);
            result.note += await publishScreenshots({
              repo: j.repo,
              number: proposal.issue,
              target: 'issue',
              run: path.join(dir, 'runs', j.id),
              shots: proposal.shots ?? result.shots,
            });
            await label(j.repo, proposal.issue, 'design ready', true);
          } catch {
            missed.push(proposal.issue);
          }
        }
        if (missed.length)
          throw Error(
            'Design delivery incomplete. Comments posted on ' +
              (sent.map((n) => '#' + n).join(', ') || 'no issues') +
              '; could not finish ' +
              missed.map((n) => '#' + n).join(', ') +
              '.',
          );
        j.stage = 'design';
      }
    }
    j.shots = result?.shots || [];
    j.state = result?.review ? 'needs-review' : 'complete';
    if (result?.review) j.review = result.review;
    j.note = result?.note || 'Complete. GitHub checks may still be running.';
    // Save review metadata before removing the remote session, including a
    // partial repair. On restart recovery can finish cleanup, not lose the diff.
    if (result?.review) save();
  } catch (e) {
    j.state = controller.signal.aborted ? 'canceled' : 'failed';
    rememberFailure(j, e);
    if (demo) {
      if (j.state === 'failed')
        for (const n of jobIssues(j)) {
          const i = db.demo.issues.find((i) => i.number === n);
          if (!i.labels.some((l) => l.name === 'Automation Error'))
            i.labels.push({ name: 'Automation Error', color: 'D85D68' });
        }
    } else if (j.state === 'failed') {
      const body =
        '### Spectral: ' +
        j.kind +
        ' did not complete\n\n' +
        j.note +
        '\n\nOpen the issue in Spectral to review the run and retry. Run ID: `' +
        j.id +
        '`.';
      const outcomes = await Promise.allSettled(
        jobIssues(j).length
          ? jobIssues(j).flatMap((n) => [
              label(j.repo, n, 'Automation Error', true),
              comment(j.repo, n, body),
            ])
          : j.pr
            ? [comment(j.repo, j.pr, body)]
            : [],
      );
      if (outcomes.some((x) => x.status === 'rejected')) j.note += ' GitHub error reporting also failed.';
    }
  } finally {
    if (!demo) {
      const drops = await Promise.allSettled(jobIssues(j).map((n) => label(j.repo, n, JOBS[j.kind], false)));
      if (drops.some((d) => d.status === 'rejected')) j.note += ' Could not clear every running label.';
      if (j.session) {
        try {
          await cleanup(j.session);
          j.session = null;
        } catch {
          j.note +=
            ' NoMac stop could not be confirmed. Check your NoMac dashboard; the session has a time and spend cap.';
        }
      }
    }
    if (demo) observeIssueStatuses(notificationFeed(j.repo), db.demo.issues);
    recordJobNotification(notificationFeed(j.repo), j, 'running');
    j.stepSince = new Date().toISOString();
    delete j.phase;
    active.delete(j.id);
    flush(j.repo);
    save();
  }
}
async function action(x) {
  let { repo, issue: n, kind, pr: pnum, sha, duplicate } = x;
  if (
    !validRepo(repo) ||
    (pnum !== undefined && (!Number.isSafeInteger(pnum) || pnum < 1)) ||
    (!pnum && (!Number.isSafeInteger(n) || n < 1)) ||
    (n != null && (!Number.isSafeInteger(n) || n < 1))
  )
    throw Error('Choose an issue or pull request.');
  repo = repo.toLowerCase();
  if (!isDemo(repo) && !(await hasWrite(repo)))
    throw Error('This repository is read-only or GitHub did not confirm write access.');
  const gate = n != null ? repo + ':' + n : repo + ':pr-only:' + pnum,
    pg = repo + ':pr:' + pnum;
  if (gates.has(gate) || (pnum && gates.has(pg))) throw Error('Another action is already being checked.');
  gates.add(gate);
  if (pnum) gates.add(pg);
  try {
    const demo = isDemo(repo);
    if (demo) await refreshIssueNotifications(repo);
    const b = await getBoard(repo, false);
    const i = n == null ? null : b.issues.find((i) => i.number === n && i.state === 'open');
    if (!pnum && !i) throw Error('Issue is no longer open.');
    const p = pnum ? b.pullRequests.find((p) => p.number === pnum && p.state === 'OPEN') : null;
    if (
      pnum &&
      (!p ||
        (n != null && (!i || !p.linkedIssues.some((row) => row.number === n && sameRepo(row.repo, repo)))))
    )
      throw Error('Pull request is no longer open or the issue link changed.');
    let actual = p;
    if (p && !demo) {
      actual = await pr(repo, pnum);
      if (actual.state !== 'OPEN' || !sha || actual.sha !== sha)
        throw Error('This PR changed. Refresh and try again.');
    }
    if (pnum && (!actual || actual.queued !== false || actual.queue))
      throw Error('Queued pull requests or PRs with unverified queue state cannot be changed here.');
    // An action selected for a removed queue attempt must not run against a
    // different attempt, even if the PR head and its own checks are unchanged.
    if (
      actual &&
      (kind?.startsWith('fix-') || ['queue', 'ready', 'merge'].includes(kind)) &&
      queueAttemptKey(actual) !== (x.queueAttempt ?? null)
    )
      throw Error('Merge queue status changed. Reopen the PR menu and try again.');
    if (pnum && ['todo', 'design', 'implement', 'close-done', 'not-planned', 'duplicate'].includes(kind))
      throw Error('Choose an issue action on an issue card.');
    const related = ((kind === 'publish-draft' ? actual : p)?.linkedIssues || []).filter((row) =>
      sameRepo(row.repo, repo),
    );
    const working = busy(repo, n, pnum) || related.some((row) => busy(repo, row.number, pnum));
    if (kind !== 'disable-auto' && kind !== 'ready' && working)
      throw Error('A job is already running on this issue or PR.');
    const repair =
      working && kind === 'ready'
        ? db.jobs.find((j) => sameRepo(j.repo, repo) && j.pr === pnum && j.state === 'running')
        : null;
    if (kind === 'ready' && working && !canEnableAutoMergeDuringRepair(actual, b.auto, repair))
      throw Error(
        'A job is already running. Auto-merge is only available during this repair while GitHub confirms a merge conflict.',
      );

    if (kind === 'todo') {
      if (statusName(i) !== 'Backlog' || (demo ? i.blockers : await deps(repo, n)).length)
        throw Error('Resolve blocking issues first.');
      if (demo) i.status.name = 'Todo';
      else if ((await status(repo, n, 'Todo')).status?.name !== 'Todo')
        throw Error('GitHub did not accept the Todo status.');
    } else if (kind === 'not-planned' || kind === 'duplicate' || kind === 'close-done') {
      if (kind === 'duplicate' && (!Number.isSafeInteger(duplicate) || duplicate < 1 || duplicate === n))
        throw Error('Enter the original issue number.');
      if (demo) {
        i.state = 'closed';
        i.reason = kind === 'close-done' ? 'completed' : kind;
        i.updatedAt = new Date().toISOString();
      } else if (kind === 'duplicate') {
        await api(`repos/${repo}/issues/${n}`);
        const d = await api(`repos/${repo}/issues/${duplicate}`);
        if (d.pull_request) throw Error('Choose an original issue, not a pull request.');
        await gh('issue', 'close', String(n), '-R', repo, '--duplicate-of', String(duplicate));
      } else if (kind === 'close-done') {
        const current = await api(`repos/${repo}/issues/${n}`);
        if (current.state !== 'open' || current.pull_request) throw Error('Issue is no longer open.');
        await closeCompletedIssue(repo, n);
      } else await gh('issue', 'close', String(n), '-R', repo, '--reason', 'not planned');
    } else if (kind === 'disable-auto') {
      if (!actual || !actual.auto) throw Error('Auto-merge is not enabled on this PR.');
      if (demo) actual.auto = false;
      else await disableAutoMerge(actual.id);
    } else if (kind === 'publish-draft') {
      if (!pnum || !canPublishDraft(actual) || !sha || actual.sha !== sha)
        throw Error('Only an open draft PR with verified queue state and no auto-merge can be published.');
      if (
        db.jobs.some(
          (j) =>
            sameRepo(j.repo, repo) &&
            j.state === 'needs-review' &&
            (j.pr === pnum || jobTouches(j, n) || related.some((row) => jobTouches(j, row.number))),
        )
      )
        throw Error('Review or discard the saved changes before publishing this PR.');
      if (
        !demo &&
        (actual.id !== p.id ||
          !actual.id ||
          !actual.repo ||
          !sameRepo(actual.repo, repo) ||
          actual.headRepo !== p.headRepo ||
          actual.head !== p.head ||
          actual.base !== p.base ||
          !actual.headRepo ||
          !actual.head ||
          !actual.base)
      )
        throw Error('This PR identity changed. Refresh and try again.');
      if (demo) actual.draft = false;
      else await publishDraftPR({ id: actual.id, sha: actual.sha, repo });
    } else if (['merge', 'ready', 'queue'].includes(kind)) {
      if (!actual || actual.draft) throw Error('This PR is not ready for review.');
      const s = prState(actual);
      if (kind === 'merge' && (!s.merge || actual.queueEnabled))
        throw Error('GitHub is not ready to merge this PR directly.');
      if (kind === 'ready' && !canEnableAutoMerge(actual, b.auto))
        throw Error('Auto-merge is not available right now.');
      if (kind === 'queue' && !canQueue(actual))
        throw Error(
          'The PR is not eligible for manual queueing. Required checks or other branch rules may still be blocking it, or auto-merge may be enabled.',
        );
      if (demo) {
        if (kind === 'merge') {
          actual.state = 'MERGED';
          actual.mergedAt = new Date().toISOString();
          for (const item of b.issues.filter((row) => row.prs.some((p) => p.number === pnum))) {
            item.prs.find((p) => p.number === pnum).state = 'MERGED';
            if (!item.prs.some((p) => p.state === 'OPEN')) {
              item.state = 'closed';
              item.updatedAt = new Date().toISOString();
            }
          }
        } else if (kind === 'queue') {
          actual.queued = true;
          actual.queue = { state: 'QUEUED' };
        } else actual.auto = true;
      } else {
        const meta = actual.queueEnabled ? null : await api(`repos/${repo}`);
        const method = actual.queueEnabled
          ? null
          : meta.allow_squash_merge
            ? 'SQUASH'
            : meta.allow_merge_commit
              ? 'MERGE'
              : 'REBASE';
        if (repair) await enableAutoMergeOnly(actual.id, actual.sha, method);
        else {
          const flags = method ? ['--' + method.toLowerCase()] : [];
          if (kind === 'ready') flags.push('--auto');
          await gh('pr', 'merge', String(pnum), '-R', repo, '--match-head-commit', actual.sha, ...flags);
        }
      }
    } else if (Object.hasOwn(JOBS, kind)) {
      if (
        db.jobs.some(
          (j) =>
            sameRepo(j.repo, repo) &&
            j.state === 'needs-review' &&
            (jobTouches(j, n) || (pnum && j.pr === pnum) || related.some((row) => jobTouches(j, row.number))),
        )
      )
        throw Error('Review or discard the saved changes before starting another job.');
      let feedback = [];
      if (kind.startsWith('fix-')) {
        if (
          !actual ||
          actual.draft ||
          (!demo && (actual.queued !== false || actual.headRepo?.toLowerCase() !== repo.toLowerCase()))
        )
          throw Error('That repair is not available for this PR.');
        if (!demo) {
          feedback = await loadFeedback(repo, pnum);
          if ((includesFeedback(kind) || x.feedback !== undefined) && feedbackDigest(feedback) !== x.feedback)
            throw Error('PR feedback changed. Reopen the PR menu and try again.');
        }
        const count = demo ? (includesFeedback(kind) ? actual.feedbackCount : 0) : feedback.length;
        if (repairAction(actual, count) !== kind)
          throw Error('The PR status changed. Reopen the PR menu and try again.');
      }
      if (
        !kind.startsWith('fix-') &&
        !(kind === 'implement' ? canImplementIssue(i, false) : issueActions(i, false).includes(kind))
      )
        throw Error('That issue action is no longer available.');
      if (!pnum && !demo && (await deps(repo, n)).length) throw Error('Resolve blocking issues first.');
      if (x.runner != null && x.runner !== 'nomac') throw Error('Spectral supports NoMac sessions only.');
      if (!demo && !nomacKey())
        throw Error('Connect NoMac before starting a real job. See setup in the README.');
      const runner = 'nomac';
      const j = {
        repo,
        issue: n ?? null,
        pr: pnum,
        kind,
        runner,
        id: randomUUID(),
        state: 'running',
        started: new Date().toISOString(),
        note: 'Starting…',
      };
      const controller = new AbortController();
      db.jobs.push(j);
      save();
      active.set(j.id, controller);
      if (demo && !pnum) {
        i.status.name = 'In progress';
        observeIssueStatuses(notificationFeed(repo), db.demo.issues);
        save();
      }
      void finish(j, { board: b, pr: actual, feedback }, controller);
      return { job: j.id, run: describeJob(j) };
    } else throw Error('Unknown action.');
    if (demo) await refreshIssueNotifications(repo);
    save();
    flush(repo);
    // The mutation has succeeded. Read just this PR to render its verified
    // state immediately, even if unrelated repositories are slow. A read
    // failure must never turn an accepted mutation into a retryable failure.
    let pullRequest;
    if (pnum && prCardActions.has(kind)) {
      try {
        const current = demo ? actual : await pr(repo, pnum, { timeout: 5000 });
        if (
          current?.number === pnum &&
          current.repo?.toLowerCase() === repo &&
          (demo || (current.id === actual.id && current.sha === actual.sha)) &&
          prActionReflected(current, kind)
        )
          pullRequest = current;
      } catch {
        // Let the board reconcile from its next fresh snapshot.
      } finally {
        // A snapshot may have started while GitHub propagated the change.
        flush(repo);
      }
    }
    return { ok: true, ...(pullRequest ? { pullRequest } : {}) };
  } finally {
    gates.delete(gate);
    if (pnum) gates.delete(pg);
  }
}
async function batchAction({ repo, issues, kind }) {
  if (!validRepo(repo) || !batchKinds.includes(kind))
    throw Error('Choose a repository and a shared issue action.');
  repo = repo.toLowerCase();
  const demo = isDemo(repo);
  if (!demo && !(await hasWrite(repo)))
    throw Error('This repository is read-only or GitHub did not confirm write access.');
  const numbers = batchIssueNumbers(issues),
    keys = numbers.map((n) => repo + ':' + n);
  if (keys.some((k) => gates.has(k)))
    throw Error('Another action is already being checked for one of these issues.');
  keys.forEach((k) => gates.add(k));
  try {
    const b = await getBoard(repo, false);
    const items = numbers.map((n) => b.issues.find((i) => i.number === n));
    if (items.some((i) => !i || i.state !== 'open'))
      throw Error('One of the selected issues is no longer open. No changes were made.');
    const blocked = (i) =>
      busy(repo, i.number, null) ||
      db.jobs.some((j) => sameRepo(j.repo, repo) && j.state === 'needs-review' && jobTouches(j, i.number));
    if (!commonBatchActions(items, blocked).includes(kind))
      throw Error('The selected issues no longer share this action. Nothing was started.');
    if (!demo) {
      const current = await Promise.all(items.map((i) => deps(repo, i.number)));
      if (current.some((ds) => ds.length)) throw Error('A selected issue is blocked. Nothing was started.');
    }
    if (kind === 'todo') {
      const moved = [],
        failed = [];
      if (demo) await refreshIssueNotifications(repo);
      for (const n of numbers) {
        try {
          if (demo) items.find((i) => i.number === n).status.name = 'Todo';
          else if ((await status(repo, n, 'Todo')).status?.name !== 'Todo')
            throw Error('GitHub did not confirm Todo.');
          moved.push(n);
        } catch (e) {
          failed.push({ issue: n, error: publicHttpError(e) });
        }
      }
      if (demo) await refreshIssueNotifications(repo);
      save();
      flush(repo);
      return { moved, failed };
    }
    if (!demo && !nomacKey()) throw Error('Connect NoMac before starting a real job.');
    const j = {
      repo,
      issue: numbers[0],
      issues: numbers,
      kind,
      id: randomUUID(),
      state: 'running',
      started: new Date().toISOString(),
      note: 'Starting one workflow for ' + numbers.length + ' issues…',
    };
    const controller = new AbortController();
    db.jobs.push(j);
    save();
    active.set(j.id, controller);
    if (demo) {
      for (const item of items) item.status.name = 'In progress';
      observeIssueStatuses(notificationFeed(repo), db.demo.issues);
      save();
    }
    void finish(j, { board: b, pr: null, feedback: [] }, controller);
    return { job: j.id, run: describeJob(j) };
  } finally {
    keys.forEach((k) => gates.delete(k));
  }
}
async function finishHealth(j, controller) {
  const event = (s, phase) => {
    if (j.note !== s || j.phase !== phase) {
      j.note = s;
      j.phase = phase;
      j.stepSince = new Date().toISOString();
      save();
    }
  };
  try {
    const result = await execute(
      j,
      { health: j.health },
      dir,
      controller.signal,
      event,
      (session) => {
        j.session = session;
        save();
      },
      (detail) => {
        if (updateJobProgress((j.progress ??= {}), detail)) save();
      },
    );
    j.shots = result.shots || [];
    j.note = result.note || 'Complete.';
    j.state = result.review ? 'needs-review' : 'complete';
    if (result.review) j.review = result.review;
    if (result.openedIssue) j.openedIssue = result.openedIssue;
    if (result.openedPR) j.openedPR = result.openedPR;
  } catch (e) {
    j.state = controller.signal.aborted ? 'canceled' : 'failed';
    rememberFailure(j, e);
  } finally {
    if (j.session) {
      try {
        await cleanup(j.session);
        j.session = null;
      } catch {
        j.note +=
          ' NoMac stop could not be confirmed. Check your NoMac dashboard; the session has a time and spend cap.';
      }
    }
    recordJobNotification(notificationFeed(j.repo), j, 'running');
    delete j.phase;
    j.stepSince = new Date().toISOString();
    active.delete(j.id);
    flush(j.repo);
    save();
  }
}
async function startHealthAction(input) {
  const { repo, demo } = await healthRepo(input);
  if (demo || !(await hasWrite(repo)))
    throw Error('GitHub write access is required to start a test health workflow.');
  if (!nomacKey()) throw Error('Connect NoMac before starting a workflow.');
  const key = repo + ':health';
  if (gates.has(key) || healthBusy(repo))
    throw Error('A test-health workflow is already running or awaiting review.');
  gates.add(key);
  try {
    const health = healthActionSnapshot(healthStore, input),
      j = {
        repo,
        issue: null,
        pr: null,
        kind: input.kind,
        health,
        runner: 'nomac',
        id: randomUUID(),
        state: 'running',
        started: new Date().toISOString(),
        note: 'Preparing verified test history…',
      };
    const controller = new AbortController();
    db.jobs.push(j);
    save();
    active.set(j.id, controller);
    void finishHealth(j, controller);
    return { job: j.id, run: describeJob(j) };
  } finally {
    gates.delete(key);
  }
}
async function reviewAction({ id, choice, digest, acknowledgePartial }) {
  const j = db.jobs.find((x) => x.id === id);
  if (
    !j ||
    !(await hasWrite(j.repo)) ||
    j.state !== 'needs-review' ||
    !j.review ||
    j.session ||
    active.has(id)
  )
    throw Error('No saved review is available, or the NoMac session has not stopped.');
  if (choice === 'show') return readReview(j, dir);
  if (!['approve', 'discard'].includes(choice)) throw Error('Choose a review action.');
  const workRepo = j.repo.toLowerCase();
  const keys = [
    ...jobIssues(j).map((n) => workRepo + ':' + n),
    ...(j.pr ? [workRepo + ':pr:' + j.pr] : []),
    ...(healthKinds.has(j.kind) ? [workRepo + ':health'] : []),
  ];
  if (
    keys.some((k) => gates.has(k)) ||
    (healthKinds.has(j.kind) && healthBusy(j.repo, j.id)) ||
    busy(j.repo, null, j.pr) ||
    jobIssues(j).some((n) => busy(j.repo, n, j.pr))
  )
    throw Error('Another action is active for this issue or PR.');
  if (choice === 'discard') {
    j.state = 'discarded';
    j.note = 'Saved changes discarded. Nothing was pushed.';
    delete j.review;
    save();
    return { ok: true, note: j.note };
  }
  if (typeof digest !== 'string' || digest !== j.review.digest)
    throw Error('Open the saved diff before approving.');
  if (j.review.partial && acknowledgePartial !== true)
    throw Error('Confirm that the partial repair has unverified checks or findings before publishing.');
  for (const k of keys) gates.add(k);
  const controller = new AbortController();
  active.set(id, controller);
  // Persist the attempt first. If interrupted, never silently replay a push.
  j.state = 'publishing';
  j.note = 'Publishing the approved diff…';
  save();
  try {
    const result = await approveReview(j, dir, digest, controller.signal, { acknowledgePartial });
    if (result.review) {
      j.state = 'needs-review';
      j.review = result.review;
      j.note = result.note;
      delete j.errorDetail;
      return { ok: true, needsReview: true, note: j.note };
    }
    j.state = 'complete';
    if (result.partialPublished) j.partialPublished = true;
    if (result.openedPR) j.openedPR = result.openedPR;
    j.note = result.note + (result.opened ? await markBatchInReview(j) : '');
    delete j.review;
    delete j.errorDetail;
    return { ok: true, note: j.note };
  } catch (e) {
    j.state = e.branchPublished ? 'failed' : 'needs-review';
    if (e.branchPublished) delete j.review;
    rememberFailure(j, e);
    throw e;
  } finally {
    if (j.state !== 'needs-review') recordJobNotification(notificationFeed(j.repo), j, 'publishing');
    for (const k of keys) gates.delete(k);
    active.delete(id);
    flush(j.repo);
    save();
  }
}
const host = '127.0.0.1',
  port = Number(process.env.PORT || 4317);
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const assets = {
  '/pending.js': ['pending.js', 'text/javascript'],
  '/': ['index.html', 'text/html'],
  '/board.js': ['board.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/health-dashboard.js': ['health-dashboard.js', 'text/javascript'],
  '/test-health.css': ['test-health.css', 'text/css'],
};
async function body(req) {
  let s = '';
  for await (const c of req) {
    s += c;
    if (s.length > 12000) throw Error('Request too large.');
  }
  return JSON.parse(s || '{}');
}
async function rawWebhook(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_WEBHOOK_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const listener = http.createServer(async (req, res) => {
  function out(c, data) {
    res.writeHead(c, { ...headers, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }
  try {
    if (req.headers.host !== host + ':' + port)
      return out(403, { error: 'Open Spectral at its local address.' });
    const u = new URL(req.url, 'http://' + host + ':' + port);
    if (req.method === 'POST' && u.pathname === '/api/webhooks/github') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json'))
        return out(415, { error: 'Expected JSON webhook.' });
      const raw = await rawWebhook(req);
      if (!raw) return out(413, { error: 'Webhook payload too large.' });
      const receipt = healthService.webhook.receive(req.headers, raw);
      const { status: code, ...result } = receipt;
      out(code, result);
      if (result.queued) void healthService.webhook.drain();
      return;
    }
    if (
      req.method === 'POST' &&
      (req.headers.origin !== 'http://' + host + ':' + port ||
        req.headers['x-spectral-token'] !== token ||
        req.headers['content-type'] !== 'application/json')
    )
      return out(403, { error: 'Only this local Spectral tab can make changes.' });
    if (req.method === 'POST' && u.pathname === '/api/action-status')
      return out(200, receipts.status((await body(req)).operationId));
    if (req.method === 'GET' && u.pathname === '/core.mjs') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/javascript' });
      res.end(readFileSync(path.join(root, 'core.mjs')));
      return;
    }
    if (req.method === 'GET' && assets[u.pathname]) {
      const [f, m] = assets[u.pathname];
      res.writeHead(200, { ...headers, 'Content-Type': m });
      res.end(readFileSync(path.join(root, 'public', f)));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/config')
      return out(200, {
        token,
        default: defaultRepo(),
        boardSelection: readBoardRepositories(dir),
        healthDefault: healthService.watchedRepos()[0] || defaultRepo(),
        nomacLimits: NOMAC_LIMITS,
        nomacQueueSeconds: NOMAC_QUEUE_SECONDS,
        jobProgress: true,
        reviewFeedback: true,
        commentReceipts: true,
        batchWorkflows: false,
      });
    if (req.method === 'POST' && u.pathname === '/api/board-repositories') {
      const result = saveBoardRepositories(dir, await body(req));
      return out(result.accepted ? 200 : 409, result);
    }
    if (req.method === 'GET' && u.pathname === '/api/repos') {
      const names = await pages(
        'user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member',
      );
      return out(200, names.map((r) => r.full_name).filter(validRepo));
    }
    if (u.pathname.startsWith('/api/test-health/')) {
      const operation = u.pathname.slice('/api/test-health/'.length),
        input = req.method === 'GET' ? Object.fromEntries(u.searchParams) : await body(req);
      const { repo, scope, period, branch, lane, demo } = await healthRepo(input);
      if (req.method === 'GET' && operation === 'summary')
        return out(200, {
          ...healthStore.summary(repo, { scope, period, lane, ...(branch ? { branch } : {}) }),
          sync: healthService.syncStatus(repo),
          webhook: healthService.webhook.status(),
          canAct: !demo && (await hasWrite(repo)) && !!nomacKey(),
        });
      if (req.method === 'GET' && operation === 'runs')
        return out(
          200,
          healthStore.runs(repo, {
            scope,
            lane,
            page: Number(input.page || 1),
            pageSize: 20,
            ...(branch ? { branch } : {}),
          }),
        );
      if (req.method === 'GET' && operation === 'detail') {
        const runId = Number(input.runId),
          attempt = Number(input.attempt);
        if (!Number.isSafeInteger(runId) || runId < 1 || !Number.isSafeInteger(attempt) || attempt < 1)
          throw Error('Choose a workflow run attempt.');
        const detail = healthStore.detail(repo, runId, attempt);
        return detail
          ? out(200, { ...detail, canAct: !demo && (await hasWrite(repo)) && !!nomacKey() })
          : out(404, { error: 'Test run not found. Sync run history first.' });
      }
      if (req.method === 'GET' && operation === 'jobs')
        return out(200, {
          jobs: db.jobs
            .filter((j) => sameRepo(j.repo, repo) && healthKinds.has(j.kind))
            .filter(
              (j, i, list) =>
                i >= list.length - 30 ||
                ['running', 'publishing', 'queued', 'submitting', 'needs-review'].includes(j.state),
            )
            .map(describeJob),
        });
      if (req.method === 'POST' && operation === 'sync') {
        if (demo) throw Error('Choose a real GitHub repository to import reports.');
        return out(
          202,
          await receipts.run(input, () =>
            healthService.startSync(repo, { limit: input.limit ?? 30, before: input.before }),
          ),
        );
      }
      if (req.method === 'POST' && operation === 'action')
        return out(200, await receipts.run(input, startHealthAction));
      return out(404, { error: 'Test health endpoint not found.' });
    }
    if (req.method === 'POST' && u.pathname === '/api/pr-feedback') {
      const input = await body(req),
        repo = typeof input.repo === 'string' ? input.repo.toLowerCase() : '';
      if (
        !validRepo(repo) ||
        !Number.isSafeInteger(input.pr) ||
        input.pr < 1 ||
        (input.issue != null && (!Number.isSafeInteger(input.issue) || input.issue < 1))
      )
        throw Error('Choose a pull request.');
      // Use the same presentation snapshot as the dashboard. Menu-driven
      // recovery joins an in-flight refresh or refreshes this repository once
      // when its snapshot was invalidated; it never queries every open PR.
      if (
        input.prVersion !== undefined &&
        (typeof input.prVersion !== 'string' || input.prVersion.length > 3000)
      )
        throw Error('Choose a pull request.');
      const changed = () =>
        out(200, {
          stale: true,
          refreshBoard: true,
          retryAt: null,
          error: 'PR or local job status changed. Refresh the project board before choosing an action.',
        });
      let b, snapshot;
      if (isDemo(repo)) b = await getBoard(repo, false);
      else {
        if (!isLive(repo)) return changed();
        snapshot = await readBoardSnapshot(repo);
        if (snapshot.stale || !snapshot.value)
          return out(200, {
            stale: true,
            boardStale: true,
            asOf: snapshot.asOf,
            retryAt: snapshot.retryAt,
            error: snapshot.error || 'GitHub board is unavailable.',
          });
        b = snapshot.value;
        if (b.canWrite !== true) return changed();
      }
      const p = b.pullRequests.find(
        (p) =>
          p.number === input.pr &&
          p.state === 'OPEN' &&
          (input.issue == null ||
            p.linkedIssues.some((row) => sameRepo(row.repo, repo) && row.number === input.issue)),
      );
      if (isDemo(repo))
        return out(200, { count: !p || p.draft || p.queued || p.queue ? 0 : p.feedbackCount || 0 });
      if (
        !p ||
        p.draft ||
        p.queued !== false ||
        p.queue ||
        (input.prVersion !== undefined && input.prVersion !== prActionVersion(p))
      )
        return changed();
      if (
        p.headRepo?.toLowerCase() !== repo ||
        new URL(p.url).pathname.toLowerCase().split('/pull/')[0] !== '/' + repo
      )
        return changed();
      const linked = (p.linkedIssues || []).filter((i) => sameRepo(i.repo, repo));
      const unavailable = () =>
        busy(repo, input.issue, p.number) ||
        linked.some((i) => busy(repo, i.number, p.number)) ||
        db.jobs.some(
          (j) =>
            sameRepo(j.repo, repo) &&
            j.state === 'needs-review' &&
            (j.pr === p.number || jobTouches(j, input.issue) || linked.some((i) => jobTouches(j, i.number))),
        );
      if (unavailable()) return changed();
      const result = await feedbackCached.read(
        repo + ':' + p.number,
        async () => {
          if (!(await hasWrite(repo)))
            throw Error('GitHub did not confirm write access for review feedback.');
          const items = await loadFeedback(repo, p.number);
          return { count: items.length, digest: feedbackDigest(items) };
        },
        { revision: p.sha + ':' + p.updatedAt + ':' + (queueAttemptKey(p) || '') },
      );
      if (unavailable()) return changed();
      if (!cached.isCurrent(repo + ':true', snapshot))
        return out(200, {
          ...result.value,
          stale: true,
          boardStale: true,
          refreshBoard: false,
          asOf: result.asOf,
          retryAt: result.retryAt,
          error:
            result.error || 'Repository changed during review feedback refresh. Retry to load current data.',
        });
      return out(200, {
        ...result.value,
        stale: result.stale,
        boardStale: false,
        refreshBoard: false,
        asOf: result.asOf,
        retryAt: result.retryAt,
        error: result.error,
      });
    }
    if (req.method === 'POST' && u.pathname === '/api/notifications') {
      const input = await body(req),
        repo = typeof input.repo === 'string' ? input.repo.toLowerCase() : '';
      if (!validRepo(repo)) throw Error('Enter owner/repository.');
      // Notification tracking is limited to the selected local demo or enabled live repositories.
      if (!isDemo(repo) && !(await hasWrite(repo)))
        return out(200, { events: [], supported: false, issueSync: true });
      const issueSync = (await refreshIssueNotifications(repo)) !== false;
      return out(200, { events: notificationFeed(repo).events, supported: true, issueSync });
    }
    if (req.method === 'GET' && u.pathname === '/api/board') {
      const repo = u.searchParams.get('repo') || demoID;
      if (!validRepo(repo)) throw Error('Enter owner/repository.');
      return out(
        200,
        await boardSnapshot(
          repo.toLowerCase(),
          u.searchParams.get('closed') !== '0',
          u.searchParams.get('fresh') === '1',
        ),
      );
    }
    if (req.method === 'GET' && /^\/artifact\/[0-9a-f-]{36}\/[a-zA-Z0-9_-]+\.(png|jpg)$/.test(u.pathname)) {
      const [, , id, f] = u.pathname.split('/');
      const j = db.jobs.find((j) => j.id === id);
      if (!j?.shots?.includes(f) || (!isDemo(j.repo) && !(await hasWrite(j.repo))))
        return out(404, { error: 'No screenshot.' });
      res.writeHead(200, { ...headers, 'Content-Type': f.endsWith('.png') ? 'image/png' : 'image/jpeg' });
      res.end(readFileSync(path.join(dir, 'runs', id, f)));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/job-details') {
      const { id } = await body(req);
      const j = typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) && db.jobs.find((j) => j.id === id);
      if (!j || (!isDemo(j.repo) && !(await hasWrite(j.repo)))) return out(404, { error: 'No job details.' });
      return out(200, { detail: jobDetail(j), progress: publicProgress(j) });
    }
    if (req.method === 'POST' && u.pathname === '/api/review')
      return out(200, await receipts.run(await body(req), reviewAction));
    if (req.method === 'POST' && u.pathname === '/api/batch')
      return out(200, await receipts.run(await body(req), batchAction));
    if (req.method === 'POST' && u.pathname === '/api/action')
      return out(200, await receipts.run(await body(req), action));
    if (req.method === 'POST' && u.pathname === '/api/cancel') {
      return out(
        200,
        await receipts.run(await body(req), ({ id }) => {
          const c = active.get(id);
          if (!c) throw Error('No active job.');
          c.abort();
          return { ok: true };
        }),
      );
    }
    return out(404, { error: 'Not found.' });
  } catch (e) {
    if (!res.headersSent) out(e.uncertain ? 503 : 400, { error: publicHttpError(e) });
    else res.destroy();
  }
});
listener.listen(port, host, () => console.log('Spectral: http://' + host + ':' + port));
async function recover() {
  for (const j of db.jobs.filter((j) => j.state === 'running' || j.state === 'publishing' || j.session)) {
    const previous = j.state;
    if (j.state === 'publishing') {
      j.state = 'failed';
      j.note = 'Spectral stopped during publishing. Check GitHub before trying again.';
      delete j.review;
    }
    if (j.state === 'running') {
      j.state = 'failed';
      j.note = 'Spectral restarted during this job. Recheck GitHub before retrying.';
    }
    if (!isDemo(j.repo)) {
      if (j.session) {
        try {
          await cleanup(j.session);
          j.session = null;
        } catch {
          j.note += ' NoMac stop unconfirmed.';
        }
      }
      if (await hasWrite(j.repo))
        await Promise.allSettled(jobIssues(j).map((n) => label(j.repo, n, JOBS[j.kind], false)));
    }
    recordJobNotification(notificationFeed(j.repo), j, previous);
    save();
  }
}
void recover();
const healthPoll = setInterval(() => void healthService.tick().catch(() => {}), 30000);
healthPoll.unref();
const initialHealthPoll = setTimeout(() => void healthService.tick().catch(() => {}), 5000);
initialHealthPoll.unref();
for (const sig of ['SIGTERM', 'SIGINT'])
  process.on(sig, () => {
    clearInterval(healthPoll);
    clearTimeout(initialHealthPoll);
    healthService.stop();
    for (const c of active.values()) c.abort();
    listener.close();
    const wait = setInterval(() => {
      if (!active.size) {
        clearInterval(wait);
        process.exit();
      }
    }, 250);
    setTimeout(() => process.exit(1), 30000).unref();
  });
