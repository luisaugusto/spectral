import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceRouter, parseWorkspaceRoute, workspaceRouteHash } from './core.mjs';

const project = { tab: 'project-management' };
const overview = {
  tab: 'test-monitoring',
  repo: 'example/project',
  scope: 'queue',
  lane: 'suite',
  period: 'day',
  branch: '',
  page: 1,
};
const filtered = {
  ...overview,
  scope: 'all',
  lane: 'checks',
  period: 'week',
  branch: 'release/test+one',
  page: 3,
};
const detail = { ...filtered, runId: 12345678901, attempt: 2 };

function fakeBrowser(initial = '') {
  const stack = [{ hash: initial, state: null }],
    events = new Map();
  let i = 0;
  const location = {
    get hash() {
      return stack[i].hash;
    },
  };
  const fire = () => {
    for (const name of ['popstate', 'hashchange']) for (const cb of events.get(name) || []) cb();
  };
  const history = {
    get state() {
      return stack[i].state;
    },
    pushState(state, _unused, hash) {
      stack.splice(i + 1);
      stack.push({ hash, state });
      i++;
    },
    replaceState(state, _unused, hash) {
      stack[i] = { hash, state };
    },
    back() {
      if (i > 0) {
        i--;
        fire();
      }
    },
    forward() {
      if (i < stack.length - 1) {
        i++;
        fire();
      }
    },
  };
  const subscribe = (event, fn) => {
    events.set(event, [...(events.get(event) || []), fn]);
  };
  const start = () => {
    events.clear();
    const seen = [];
    const router = createWorkspaceRouter({
      location,
      history,
      subscribe,
      onRoute: (route) => seen.push(route),
    });
    router.start();
    return { router, seen };
  };
  return { location, history, stack, start };
}
test('workspace routes round-trip exact repository, source, lane, period, branch, page, run and attempt', () => {
  assert.deepEqual(parseWorkspaceRoute(''), project);
  assert.deepEqual(parseWorkspaceRoute(workspaceRouteHash(overview)), overview);
  assert.deepEqual(parseWorkspaceRoute(workspaceRouteHash(detail)), detail);
  assert.match(workspaceRouteHash(detail), /^#\/test-monitoring\/run\/12345678901\/2\?/);
  assert.doesNotMatch(
    workspaceRouteHash({ ...detail, token: 'secret', content: 'private' }),
    /secret|private|token/,
  );
  assert.deepEqual(parseWorkspaceRoute('#/test-monitoring?repo=EXAMPLE%2FPROJECT'), overview);
});
test('invalid hashes and run identities safely fall back, invalid filters normalize to defaults', () => {
  for (const hash of [
    '#/bad',
    '#/test-monitoring/run/abc/1?repo=example%2Fproject',
    '#/test-monitoring/run/1/0?repo=example%2Fproject',
    '#/test-monitoring/run/9007199254740992/1?repo=example%2Fproject',
    '#/test-monitoring/run/1/1?repo=bad',
  ])
    assert.deepEqual(parseWorkspaceRoute(hash), project);
  assert.deepEqual(
    parseWorkspaceRoute(
      '#/test-monitoring?repo=example%2Fproject&scope=bad&lane=bad&period=bad&page=-1&branch=%00&token=secret',
    ),
    overview,
  );
  const b = fakeBrowser('#/bad');
  const { seen } = b.start();
  assert.deepEqual(seen, [project]);
  assert.equal(b.location.hash, '#/project-management');
  assert.equal(b.stack.length, 1);
});
test('tab, filters, exact detail, browser back/forward and refresh all preserve state without duplicate entries', () => {
  const b = fakeBrowser();
  let { router, seen } = b.start();
  router.navigate(overview);
  router.navigate(filtered, { update: false });
  router.navigate(detail, { update: false });
  router.navigate(detail, { update: false });
  assert.equal(b.stack.length, 4);
  assert.deepEqual(seen, [project, overview]);
  assert.equal(b.location.hash, workspaceRouteHash(detail));
  // A fresh controller on the exact deep link must restore that detail, not the project tab.
  ({ router, seen } = b.start());
  assert.deepEqual(seen, [detail]);
  b.history.back();
  assert.deepEqual(seen, [detail, filtered]);
  b.history.back();
  assert.deepEqual(seen.at(-1), overview);
  b.history.back();
  assert.deepEqual(seen.at(-1), project);
  b.history.forward();
  b.history.forward();
  b.history.forward();
  assert.deepEqual(seen.at(-1), detail);
  assert.equal(b.stack.length, 4);
  const count = seen.length;
  router.navigate(filtered, { back: true, update: false });
  assert.deepEqual(seen.at(-1), filtered);
  assert.equal(seen.length, count + 1);
  assert.equal(b.stack.length, 4);
  b.history.forward();
  assert.deepEqual(seen.at(-1), detail);
});
test('Back to test health from a directly loaded detail replaces only the current entry', () => {
  const b = fakeBrowser(workspaceRouteHash(detail));
  const { router, seen } = b.start();
  router.navigate(filtered, { back: true });
  assert.deepEqual(seen, [detail, filtered]);
  assert.equal(b.stack.length, 1);
  const reloaded = b.start();
  assert.deepEqual(reloaded.seen, [filtered]);
});
