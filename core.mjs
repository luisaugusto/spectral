export const columns = ['Backlog', 'Todo', 'In progress', 'In review', 'Done'];
export const statusName = (i) =>
  i.state === 'closed' ? 'Done' : columns.includes(i.status?.name) ? i.status.name : 'Backlog';
export const DONE_LIMIT = 10;
export const recentDone = (issues) =>
  issues
    .filter((i) => statusName(i) === 'Done')
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || b.number - a.number)
    .slice(0, DONE_LIMIT);
export const closedIssuesUrl = (repo) =>
  validRepo(repo) && repo !== 'demo/spectral'
    ? 'https://github.com/' + repo + '/issues?q=' + encodeURIComponent('is:issue is:closed sort:updated-desc')
    : null;
export const JOBS = {
  design: 'design pending',
  implement: 'implementing',
  'fix-checks': 'Fixing Signals',
  'fix-conflicts': 'Fixing Conflicts',
  'fix-both': 'Fixing Conflicts and Signals',
  'fix-comments': 'Addressing Review Comments',
  'fix-checks-comments': 'Fixing Checks and Review Comments',
  'fix-conflicts-comments': 'Fixing Conflicts and Review Comments',
  'fix-all': 'Fixing PR and Review Comments',
};
const transientJobLabels = new Set(['automation error', ...Object.values(JOBS).map((n) => n.toLowerCase())]);
export const staleJobLabels = (labels, kind) =>
  labels
    .map((l) => l.name)
    .filter(
      (name) =>
        transientJobLabels.has(name.toLowerCase()) ||
        (kind === 'design' && name.toLowerCase() === 'design ready'),
    );

// GitHub reports UNSTABLE when a non-passing status does not block merging.
// Check the merge state, not the rollup of optional and required checks combined.
const mergeAllowed = (p) =>
  p?.state === 'OPEN' &&
  !p.draft &&
  p.mergeable === 'MERGEABLE' &&
  ['CLEAN', 'HAS_HOOKS', 'UNSTABLE'].includes(p.mergeState) &&
  !['REVIEW_REQUIRED', 'CHANGES_REQUESTED'].includes(p.review);

// A failed removal is a historical queue-specific signal; a successfully
// rerun group or a rerun still in progress is not an actionable failure.
export const queueFailureRepairable = (p) =>
  !!p?.queueFailure && !['SUCCESS', 'PENDING', 'EXPECTED'].includes(p.queueFailure.rollup);
export const queueAttemptKey = (p) =>
  p?.queueFailure ? JSON.stringify([p.queueFailure.id, p.queueFailure.sha, p.queueFailure.rollup]) : null;
export function prState(p) {
  const conflict = p.mergeable === 'CONFLICTING',
    failed = p.rollup === 'FAILURE' || p.rollup === 'ERROR',
    running = p.rollup === 'PENDING' || p.rollup === 'EXPECTED';
  const merge = mergeAllowed(p),
    queueFailed = queueFailureRepairable(p),
    repairFailed = failed || queueFailed;
  return {
    conflict,
    failed,
    queueFailed,
    running,
    merge,
    repair:
      conflict && repairFailed ? 'fix-both' : conflict ? 'fix-conflicts' : repairFailed ? 'fix-checks' : null,
  };
}
// Presentation identity only: a refreshed menu should not use a stale PR
// head, status, base, queue state or merge eligibility. Live authorization
// remains the independent server-side precondition for every mutation.
export const prActionVersion = (p) =>
  JSON.stringify([
    p.number,
    p.sha,
    p.updatedAt,
    p.state,
    p.draft,
    p.queued,
    p.queue?.position,
    p.queue?.state,
    p.auto,
    p.queueEnabled,
    p.mergeState,
    p.mergeable,
    p.review,
    p.rollup,
    queueAttemptKey(p),
    p.head,
    p.headRepo,
    p.base,
    p.baseSha,
  ]);
// A completed mutation is not the same as an observed GitHub state.
export const prCardActions = new Set(['publish-draft', 'ready', 'disable-auto', 'merge', 'queue']);
export function prActionReflected(p, kind) {
  if (!p || !prCardActions.has(kind)) return false;
  if (p.state === 'MERGED') return ['ready', 'merge', 'queue'].includes(kind);
  if (p.state !== 'OPEN') return false;
  switch (kind) {
    case 'publish-draft':
      return p.draft === false;
    case 'disable-auto':
      return p.auto === false;
    case 'ready':
      return p.auto === true || p.queued === true || !!p.queue;
    case 'queue':
      return p.queued === true || !!p.queue;
    default:
      return false;
  }
}
// Patch only the affected PR, including its linked issue references. Issue
// closure and all unrelated cards still come from the full board snapshot.
export function applyPRCardSnapshot(board, fresh, number) {
  const existing = board?.pullRequests?.find((p) => p.number === number);
  if (
    !existing ||
    fresh?.number !== number ||
    fresh.repo?.toLowerCase() !== board.repo?.toLowerCase() ||
    (existing.id && fresh.id !== existing.id) ||
    (existing.sha && fresh.sha !== existing.sha) ||
    Date.parse(existing.updatedAt) > Date.parse(fresh.updatedAt) ||
    !['OPEN', 'MERGED'].includes(fresh.state)
  )
    return null;
  const same = (p) =>
    p.number === number && (p.repo || board.repo).toLowerCase() === board.repo.toLowerCase();
  const links = new Map(
    [...(existing.linkedIssues || []), ...(fresh.linkedIssues || [])].map((i) => [
      (i.repo || board.repo).toLowerCase() + '#' + i.number,
      i,
    ]),
  );
  const card = { ...fresh, linkedIssues: [...links.values()] };
  return {
    ...board,
    pullRequests: board.pullRequests.flatMap((p) => (same(p) ? (card.state === 'OPEN' ? [card] : []) : [p])),
    mergedPullRequests:
      card.state === 'MERGED'
        ? [card, ...(board.mergedPullRequests || []).filter((p) => !same(p))]
            .sort(
              (a, b) => (Date.parse(b.mergedAt) || 0) - (Date.parse(a.mergedAt) || 0) || b.number - a.number,
            )
            .slice(0, DONE_LIMIT)
        : board.mergedPullRequests,
    issues: (board.issues || []).map((i) => ({
      ...i,
      prs: (i.prs || []).map((p) => (same(p) ? card : p)),
    })),
  };
}
export const includesFeedback = (kind) =>
  ['fix-comments', 'fix-checks-comments', 'fix-conflicts-comments', 'fix-all'].includes(kind);
export const includesConflicts = (kind) =>
  ['fix-conflicts', 'fix-both', 'fix-conflicts-comments', 'fix-all'].includes(kind);
export const includesChecks = (kind) =>
  ['fix-checks', 'fix-both', 'fix-checks-comments', 'fix-all'].includes(kind);
export function repairAction(p, count = 0) {
  const { repair } = prState(p);
  if (!count) return repair;
  return (
    { 'fix-both': 'fix-all', 'fix-checks': 'fix-checks-comments', 'fix-conflicts': 'fix-conflicts-comments' }[
      repair
    ] || 'fix-comments'
  );
}
export function issueActions(i, busy) {
  if (busy || i.state === 'closed') return [];
  if (statusName(i) === 'Backlog') return i.blockKnown && !i.blockers.length ? ['todo'] : [];
  if (
    ['Todo', 'In progress'].includes(statusName(i)) &&
    !i.prs.some((p) => p.state === 'OPEN') &&
    !i.labels.some((l) => Object.values(JOBS).includes(l.name))
  )
    return ['design', 'implement'];
  return [];
}
export const canImplementIssue = (i, busy = false) =>
  !busy &&
  i?.state === 'open' &&
  ['Backlog', 'Todo', 'In progress', 'In review'].includes(statusName(i)) &&
  i.blockKnown === true &&
  Array.isArray(i.blockers) &&
  !i.blockers.length &&
  !(i.prs || []).some((p) => p.state === 'OPEN') &&
  !(i.labels || []).some((l) => Object.values(JOBS).includes(l.name));
export const jobIssues = (j) => [
  ...new Set((j.issues?.length ? j.issues : [j.issue]).filter((n) => Number.isSafeInteger(n) && n > 0)),
];
export const jobTouches = (j, n) => jobIssues(j).includes(n);
export const batchKinds = ['todo', 'design', 'implement'];
export function commonBatchActions(items, isBusy = () => false) {
  if (items.length < 2) return [];
  return batchKinds.filter((kind) =>
    items.every((i) => !i.blockers.length && i.blockKnown && issueActions(i, isBusy(i)).includes(kind)),
  );
}
export function batchIssueNumbers(values) {
  if (
    !Array.isArray(values) ||
    values.length < 2 ||
    values.some((n) => !Number.isSafeInteger(n) || n < 1) ||
    new Set(values).size !== values.length
  )
    throw Error('Select at least two different issues in the same repository.');
  return [...values].sort((a, b) => a - b);
}
export const validRepo = (v) => typeof v === 'string' && /^[\w][\w.-]*\/[\w][\w.-]*$/.test(v);
// Board selections are preferences only. The GitHub authorization checks
// remain independent of the list, including when the list is empty.
export function normalizeRepositorySelection(value) {
  if (
    !Array.isArray(value) ||
    value.length > 50 ||
    value.some((x) => typeof x !== 'string' || x.length > 200 || !validRepo(x.trim()))
  )
    return null;
  return [...new Set(value.map((x) => x.trim().toLowerCase()))];
}
export const canPublishDraft = (p) =>
  p?.state === 'OPEN' && p.draft === true && p.queued === false && !p.queue && !p.auto;

export const safeOutputPath = (p) =>
  typeof p === 'string' && /^\.spectral\/[a-zA-Z0-9_-]+\.(png|jpg|txt|patch)$/.test(p);
export function validateEdits(
  entries,
  { baselineChanges = entries, allowEmpty = false, holdForReview = false } = {},
) {
  if (!entries.length && !allowEmpty) throw Error('No source changes were returned.');
  for (const e of entries) {
    if (
      e.split('/').some((s) => s === '..' || s.toLowerCase() === '.git') ||
      /(^|\/)\.spectral(\/|$)/i.test(e)
    )
      throw Error('Unsafe patch path: ' + e);
  }
  const reviewPaths = baselineChanges.filter(
    (e) =>
      /^\.github\/(workflows|actions)(\/|$)/i.test(e) ||
      /(^|\/)(?:\.gitmodules|\.gitattributes)(\/|$)/i.test(e),
  );
  if (reviewPaths.length && !holdForReview)
    throw Error('Change to CI or Git configuration requires manual review: ' + reviewPaths[0]);
  return reviewPaths;
}

export const canEnableAutoMerge = (p, repoAllowsAuto) =>
  !!repoAllowsAuto &&
  p?.state === 'OPEN' &&
  !p.draft &&
  !p.auto &&
  p.queued === false &&
  !p.queue &&
  !queueFailureRepairable(p) &&
  !mergeAllowed(p);

// Optional failing checks and review comments do not guarantee a merge block.
export const canEnableAutoMergeDuringRepair = (p, repoAllowsAuto, job) =>
  job?.state === 'running' &&
  job.pr === p?.number &&
  includesConflicts(job.kind) &&
  p?.queued === false &&
  p.mergeable === 'CONFLICTING' &&
  canEnableAutoMerge(p, repoAllowsAuto);

export const canQueue = (p) =>
  p?.queueEnabled === true && p.queued === false && !p.queue && !p.auto && !p.draft && mergeAllowed(p);

export function workflowCount(jobs, repo) {
  const demo = repo.toLowerCase() === 'demo/spectral';
  return jobs.filter(
    (j) => (j.repo.toLowerCase() === 'demo/spectral') === demo && (j.state === 'running' || j.session),
  ).length;
}

// Local UI routes contain only repository/filter identifiers, never tokens or
// report contents. A malformed route safely falls back to the project board.
const routeChoice = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
const positiveRouteId = (value) =>
  /^\d+$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
export function normalizeWorkspaceRoute(route) {
  if (route?.tab !== 'test-monitoring') return { tab: 'project-management' };
  const repo = validRepo(route.repo) && route.repo.length <= 201 ? route.repo.toLowerCase() : '';
  const branch =
    typeof route.branch === 'string' && route.branch.length <= 300 && !/[\x00-\x1f\x7f]/.test(route.branch)
      ? route.branch
      : '';
  const result = {
    tab: 'test-monitoring',
    repo,
    scope: routeChoice(route.scope, ['queue', 'main', 'all'], 'queue'),
    lane: routeChoice(route.lane, ['suite', 'checks', 'all'], 'suite'),
    period: routeChoice(route.period, ['day', 'week', 'month'], 'day'),
    branch,
    page: positiveRouteId(route.page) && Number(route.page) <= 10000 ? Number(route.page) : 1,
  };
  if (repo && positiveRouteId(route.runId) && positiveRouteId(route.attempt)) {
    result.runId = Number(route.runId);
    result.attempt = Number(route.attempt);
  }
  return result;
}
export function parseWorkspaceRoute(hash) {
  if (typeof hash !== 'string' || hash.length > 2000) return { tab: 'project-management' };
  const [path, query = ''] = hash.replace(/^#/, '').split('?');
  if (!path || path === '/project-management') return { tab: 'project-management' };
  const match = /^\/test-monitoring(?:\/run\/(\d+)\/(\d+))?$/.exec(path);
  if (!match) return { tab: 'project-management' };
  const params = new URLSearchParams(query),
    repo = params.get('repo');
  if (match[1] && (!validRepo(repo) || !positiveRouteId(match[1]) || !positiveRouteId(match[2])))
    return { tab: 'project-management' };
  return normalizeWorkspaceRoute({
    tab: 'test-monitoring',
    repo,
    scope: params.get('scope'),
    lane: params.get('lane'),
    period: params.get('period'),
    branch: params.get('branch'),
    page: params.get('page'),
    runId: match[1],
    attempt: match[2],
  });
}
export function workspaceRouteHash(route) {
  const r = normalizeWorkspaceRoute(route);
  if (r.tab === 'project-management') return '#/project-management';
  const query = new URLSearchParams();
  if (r.repo) query.set('repo', r.repo);
  if (r.scope !== 'queue') query.set('scope', r.scope);
  if (r.lane !== 'suite') query.set('lane', r.lane);
  if (r.period !== 'day') query.set('period', r.period);
  if (r.branch) query.set('branch', r.branch);
  if (r.page !== 1) query.set('page', String(r.page));
  const suffix = query.toString();
  return (
    '#/test-monitoring' + (r.runId ? '/run/' + r.runId + '/' + r.attempt : '') + (suffix ? '?' + suffix : '')
  );
}
export function createWorkspaceRouter({ location, history, onRoute, subscribe }) {
  let current = null;
  function apply() {
    const route = parseWorkspaceRoute(location.hash),
      hash = workspaceRouteHash(route);
    // No hash is intentionally the project board, not an extra history entry.
    if (location.hash && location.hash !== hash) history.replaceState(null, '', hash);
    if (hash === current) return;
    current = hash;
    onRoute(route);
  }
  function navigate(route, { back = false, update = true, replace = false } = {}) {
    const target = workspaceRouteHash(route),
      previous = current ?? workspaceRouteHash(parseWorkspaceRoute(location.hash));
    if (target === previous) return;
    if (back && history.state?.spectralParent === target) {
      history.back();
      return;
    }
    const method = replace || back ? 'replaceState' : 'pushState';
    const next = parseWorkspaceRoute(target);
    history[method]({ spectralParent: next.runId && !replace ? previous : null }, '', target);
    current = target;
    if (update) onRoute(next);
  }
  subscribe('popstate', apply);
  subscribe('hashchange', apply);
  return { start: apply, navigate };
}
