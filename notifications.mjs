const outcomes = {
  complete: 'Job completed',
  failed: 'Job failed',
  'needs-review': 'Changes ready for review',
  canceled: 'Job canceled',
};
export function addNotification(feed, event, at = new Date().toISOString()) {
  feed.seq = (feed.seq || 0) + 1;
  (feed.events ??= []).push({ ...event, id: feed.seq, at });
  if (feed.events.length > 100) feed.events.splice(0, feed.events.length - 100);
}
export function recordJobNotification(feed, job, previous, at) {
  if (job.state === previous || !Object.hasOwn(outcomes, job.state)) return false;
  addNotification(
    feed,
    {
      kind: 'job',
      title:
        job.state === 'needs-review' && job.review?.partial
          ? 'Partial repair ready for review'
          : job.state === 'complete' && job.partialPublished
            ? 'Partial repair published'
            : outcomes[job.state],
      issue: job.issue,
      ...(job.issues?.length > 1 ? { issues: job.issues } : {}),
      pr: job.pr ?? null,
      job: job.id,
      workflow: job.kind,
    },
    at,
  );
  return true;
}
function issueStatus(i) {
  if (i.state === 'closed')
    return i.state_reason === 'duplicate' || i.reason === 'duplicate'
      ? 'Closed as duplicate'
      : i.state_reason === 'not_planned' || i.reason === 'not-planned'
        ? 'Closed as not planned'
        : 'Done';
  return i.status?.name || 'Backlog';
}
export function observeIssueStatuses(feed, issues, at) {
  const prior = feed.statuses;
  const current = Object.fromEntries(
    issues
      .filter((i) => !i.pull_request && Number.isSafeInteger(i.number))
      .map((i) => [i.number, issueStatus(i)]),
  );
  let changed = !prior;
  if (prior)
    for (const [n, to] of Object.entries(current)) {
      if (prior[n] !== undefined && prior[n] !== to) {
        addNotification(
          feed,
          { kind: 'issue', title: 'Issue moved', issue: Number(n), from: prior[n], to },
          at,
        );
        changed = true;
      }
    }
  // A newly observed issue is a baseline, not a move. Missing issues are not closed by inference.
  if (
    prior &&
    (Object.keys(current).length !== Object.keys(prior).length ||
      Object.keys(current).some((n) => !Object.hasOwn(prior, n)))
  )
    changed = true;
  if (changed) feed.statuses = current;
  return changed;
}
