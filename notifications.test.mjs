import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observeIssueStatuses, recordJobNotification } from './notifications.mjs';

test('new issues seed silently, actual moves and closures notify only once', () => {
  const feed = {};
  const issue = { number: 12, state: 'open', status: { name: 'In review' } };
  assert.equal(observeIssueStatuses(feed, [issue]), true);
  assert.equal(observeIssueStatuses(feed, [issue]), false);
  assert.equal(feed.events, undefined);
  const closed = { ...issue, state: 'closed', state_reason: 'completed' };
  assert.equal(observeIssueStatuses(feed, [closed]), true);
  assert.equal(observeIssueStatuses(feed, [closed]), false);
  assert.deepEqual(
    feed.events.map(({ issue, from, to }) => ({ issue, from, to })),
    [{ issue: 12, from: 'In review', to: 'Done' }],
  );
  observeIssueStatuses(feed, [{ ...issue, number: 13 }, closed]);
  observeIssueStatuses(feed, [closed]);
  assert.equal(feed.events.length, 1);
});
test('job transitions are scoped to a feed, capped, and omit notes and logs', () => {
  const feed = {};
  const job = { id: 'job', issue: 12, pr: 24, state: 'running', kind: 'fix-checks', note: 'private logs' };
  assert.equal(recordJobNotification(feed, job, 'running'), false);
  for (let i = 0; i < 110; i++)
    assert.equal(recordJobNotification(feed, { ...job, state: 'complete' }, 'running'), true);
  assert.equal(feed.events.length, 100);
  assert.equal(feed.events[0].id, 11);
  assert.equal(feed.events.at(-1).id, 110);
  assert.doesNotMatch(JSON.stringify(feed.events), /private logs/);
  assert.equal(recordJobNotification(feed, { ...job, state: 'needs-review' }, 'running'), true);
  assert.equal(feed.events.at(-1).title, 'Changes ready for review');
});
