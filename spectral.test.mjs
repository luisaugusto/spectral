import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import {
  issueActions,
  prState,
  validateEdits,
  safeOutputPath,
  staleJobLabels,
  canQueue,
  canEnableAutoMerge,
  canEnableAutoMergeDuringRepair,
  workflowCount,
} from './core.mjs';
import { diffDigest } from './worker.mjs';
import { sample } from './demo.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
test('eligible issue promotes; open dependencies prevent promotion', () => {
  const d = sample();
  assert.deepEqual(issueActions(d.issues[0], false), ['todo']);
  assert.deepEqual(issueActions(d.issues[1], false), []);
  assert.deepEqual(issueActions(d.issues[2], false), ['design', 'implement']);
  assert.deepEqual(issueActions(d.issues[2], true), []);
});
test('checks and conflicts are independent and resolve in a single job', () => {
  const [one, both] = sample().issues.find((x) => x.number === 28).prs;
  assert.equal(prState(one).merge, true);
  assert.equal(prState(both).repair, 'fix-both');
  assert.equal(prState({ ...one, review: 'REVIEW_REQUIRED' }).merge, false);
});
test('live workflow count includes pending cleanup and excludes saved reviews and demo jobs', () => {
  const jobs = [
    { repo: 'org/one', state: 'running' },
    { repo: 'org/two', state: 'failed', session: 'stop-unconfirmed' },
    { repo: 'org/two', state: 'needs-review' },
    { repo: 'org/three', state: 'publishing' },
    { repo: 'demo/spectral', state: 'running' },
  ];
  assert.equal(workflowCount(jobs, 'org/one'), 2);
  assert.equal(workflowCount(jobs, 'demo/spectral'), 1);
});
test('manual queue follows GitHub merge eligibility, not optional check results', () => {
  const p = {
    state: 'OPEN',
    queued: false,
    queueEnabled: true,
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    rollup: 'SUCCESS',
  };
  assert.equal(canQueue(p), true);
  for (const rollup of ['FAILURE', 'PENDING']) {
    const allowed = { ...p, rollup, mergeState: 'UNSTABLE' };
    assert.equal(canQueue(allowed), true);
    assert.equal(prState(allowed).merge, true);
    assert.equal(canQueue({ ...allowed, mergeState: 'BLOCKED' }), false);
  }
  for (const change of [
    { auto: true },
    { mergeState: 'UNKNOWN' },
    { mergeable: 'CONFLICTING' },
    { queued: true },
    { queue: { position: 1 } },
    { review: 'REVIEW_REQUIRED' },
    { draft: true },
  ])
    assert.equal(canQueue({ ...p, ...change }), false, JSON.stringify(change));
});
test('Merge when Ready is offered on a conflicting queue-protected PR only when auto-merge is off', () => {
  const p = {
    state: 'OPEN',
    queueEnabled: true,
    mergeable: 'CONFLICTING',
    mergeState: 'DIRTY',
    auto: false,
    queued: false,
  };
  assert.equal(canEnableAutoMerge(p, true), true);
  assert.equal(canEnableAutoMerge(p, false), false);
  for (const change of [
    { auto: true },
    { queued: true },
    { queue: { position: 1 } },
    { draft: true },
    { state: 'CLOSED' },
    { mergeable: 'MERGEABLE', mergeState: 'UNSTABLE' },
  ])
    assert.equal(canEnableAutoMerge({ ...p, ...change }, true), false, JSON.stringify(change));
});
test('only upstream CI and Git configuration can pass through a repair merge', () => {
  assert.throws(() => validateEdits(['.github/workflows/test.yml']), /requires manual review/);
  assert.throws(() => validateEdits(['.gitmodules']), /requires manual review/);
  assert.deepEqual(validateEdits(['.github/workflows/test.yml'], { holdForReview: true }), [
    '.github/workflows/test.yml',
  ]);
  assert.throws(() => validateEdits(['.git/config'], { holdForReview: true }), /Unsafe patch path/);
  assert.doesNotThrow(() => validateEdits(['Sources/App.swift', 'Tests/AppTests.swift']));
  assert.doesNotThrow(() =>
    validateEdits(['.github/workflows/test.yml', 'Tests/AppTests.swift'], {
      baselineChanges: ['Tests/AppTests.swift'],
    }),
  );
  assert.throws(() => validateEdits(['.spectral/state.json'], { baselineChanges: [] }), /Unsafe patch path/);
  assert.throws(
    () => validateEdits([], { baselineChanges: ['.github/workflows/test.yml'], allowEmpty: true }),
    /requires manual review/,
  );
  assert.equal(safeOutputPath('.spectral/after.png'), true);
  assert.equal(safeOutputPath('.spectral/../secret.png'), false);
});
test('new jobs clear only obsolete Spectral workflow labels', () => {
  const labels = ['testing', 'Automation Error', 'Fixing Conflicts', 'Design Ready'].map((name) => ({
    name,
  }));
  assert.deepEqual(staleJobLabels(labels, 'fix-conflicts'), ['Automation Error', 'Fixing Conflicts']);
  assert.deepEqual(staleJobLabels(labels, 'design'), [
    'Automation Error',
    'Fixing Conflicts',
    'Design Ready',
  ]);
});
test(
  'HTTP: sample dependency gate, combined repair, queue lock, CSRF, design and implementation',
  { timeout: 18000 },
  async () => {
    const port = 4478,
      origin = 'http://127.0.0.1:' + port;
    const dir = mkdtempSync(tmpdir() + '/spectral-test-');
    const demo = sample();
    const model = demo.issues.find((i) => i.number === 28).prs[0];
    demo.issues.push({
      ...demo.issues[0],
      number: 99,
      status: { name: 'In review' },
      prs: [
        { ...model, number: 199, queueEnabled: true, rollup: 'FAILURE', mergeState: 'UNSTABLE' },
        { ...model, number: 200, queueEnabled: true, rollup: 'FAILURE', mergeState: 'BLOCKED' },
        { ...model, number: 201, queueEnabled: true, auto: true },
        {
          ...model,
          number: 202,
          queueEnabled: true,
          rollup: 'FAILURE',
          mergeable: 'CONFLICTING',
          mergeState: 'DIRTY',
        },
      ],
    });
    const legacyID = '33333333-3333-4333-8333-333333333333';
    const failureID = '44444444-4444-4444-8444-444444444444';
    const lastFailure = {
      label: 'Xcode build or test',
      at: '2026-12-30T12:00:00.000Z',
      exitCode: 65,
      category: 'XCTAssertFalse failed',
    };
    const detail = dir + '/runs/' + legacyID + '/codex';
    mkdirSync(detail, { recursive: true });
    const report = {
      outcome: 'blocked',
      summary: 'Source transfer failed.',
      evidence: 'Verification detail. '.repeat(35) + 'Final cause: Mac stopped. TOKEN=fixture-secret',
    };
    writeFileSync(detail + '/result.json', JSON.stringify(report));
    writeFileSync(dir + '/runs/' + legacyID + '/changes.patch', 'synthetic patch');
    writeFileSync(
      dir + '/state.json',
      JSON.stringify({
        demo,
        jobs: [
          {
            id: legacyID,
            repo: 'demo/spectral',
            issue: 32,
            kind: 'fix-both',
            state: 'failed',
            note: [report.summary, report.evidence].join(' ').slice(0, 420),
          },
          {
            id: failureID,
            repo: 'demo/spectral',
            issue: 32,
            kind: 'fix-checks',
            state: 'failed',
            note: 'No repair changes; original failure not reproduced.',
            progress: {
              lastFailure,
              command: {
                label: 'Git command',
                state: 'succeeded',
                startedAt: '2026-12-30T12:01:00.000Z',
                finishedAt: '2026-12-30T12:01:01.000Z',
              },
            },
          },
        ],
      }),
    );
    const server = spawn(process.execPath, ['server.mjs'], {
      env: { ...process.env, PORT: String(port), SPECTRAL_DATA: dir, SPECTRAL_LIVE_REPOS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await Promise.race([once(server.stdout, 'data'), sleep(1500)]);
      const {
        token,
        default: initial,
        nomacLimits,
        nomacQueueSeconds,
        reviewFeedback,
      } = await (await fetch(origin + '/api/config')).json();
      assert.equal(reviewFeedback, true);
      assert.equal(initial, 'demo/spectral');
      assert.equal(nomacQueueSeconds, 3600);
      assert.equal((await fetch(origin + '/core.mjs')).status, 200);
      assert.match(
        await (await fetch(origin + '/board.js')).text(),
        /if\s*\(canQueue\(p\)\)\s*add\('queue'\)/,
      );
      assert.equal(nomacLimits.spend_cap_microunits, '4000000');
      assert.equal(nomacLimits.max_duration_seconds, 10800);
      writeFileSync(dir + '/preferences.json', JSON.stringify({ defaultRepository: 'sample/projects' }));
      assert.equal((await (await fetch(origin + '/api/config')).json()).default, 'sample/projects');
      const post = async (data, site = origin) =>
        fetch(origin + '/api/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: site, 'x-spectral-token': token },
          body: JSON.stringify({ repo: 'demo/spectral', ...data }),
        });
      const load = async () => await (await fetch(origin + '/api/board')).json();
      const notifications = async (site = origin, repo = 'demo/spectral') =>
        fetch(origin + '/api/notifications', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: site, 'x-spectral-token': token },
          body: JSON.stringify({ repo }),
        });
      assert.equal((await notifications('https://example.invalid')).status, 403);
      assert.equal((await (await notifications(origin, 'org/readonly')).json()).supported, false);
      assert.deepEqual((await (await notifications()).json()).events, []);
      assert.match(await (await fetch(origin)).text(), /id="notification-panel"/);
      const jobDetails = async (site, id = legacyID) =>
        fetch(origin + '/api/job-details', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: site, 'x-spectral-token': token },
          body: JSON.stringify({ id }),
        });
      assert.equal((await jobDetails('https://example.invalid')).status, 403);
      const details = await (await jobDetails(origin)).json();
      assert.match(details.detail, /Final cause: Mac stopped/);
      assert.ok(details.progress.patchSavedAt);
      assert.equal(details.progress.step, 'Failed');
      assert.equal(details.progress.command, null);
      assert.equal(details.progress.lastOutputAt, null);
      assert.equal(details.progress.lastFailure, null);
      const failedDetails = await (await jobDetails(origin, failureID)).json();
      assert.deepEqual(failedDetails.progress.lastFailure, lastFailure);
      assert.equal(failedDetails.progress.command.state, 'succeeded');
      assert.match(failedDetails.detail, /No repair changes/);
      assert.doesNotMatch(JSON.stringify(details.progress), /synthetic patch/);
      assert.match(details.detail, /TOKEN=\[redacted\]/);
      assert.doesNotMatch(details.detail, /fixture-secret/);
      assert.ok((await load()).jobs.find((j) => j.id === legacyID).note.length <= 420);
      const wait = async (id) => {
        for (let k = 0; k < 30; k++) {
          const b = await load();
          const j = b.jobs.find((j) => j.id === id);
          if (j?.state !== 'running') return { b, j };
          await sleep(120);
        }
        throw Error('Timed out');
      };
      assert.equal((await post({ issue: 42, kind: 'todo' }, 'https://invalid.example')).status, 403);
      assert.equal((await post({ issue: 99, pr: 200, kind: 'queue' })).status, 400);
      assert.equal((await post({ issue: 99, pr: 201, kind: 'queue' })).status, 400);
      assert.equal((await post({ issue: 99, pr: 202, kind: 'queue' })).status, 400);
      assert.equal((await post({ issue: 99, pr: 202, kind: 'ready' })).status, 200);
      assert.equal(
        (await load()).issues.find((i) => i.number === 99).prs.find((p) => p.number === 202).auto,
        true,
      );
      assert.equal((await post({ issue: 99, pr: 202, kind: 'ready' })).status, 400);
      assert.equal((await post({ issue: 99, pr: 199, kind: 'queue' })).status, 200);
      assert.equal((await post({ issue: 45, kind: 'todo' })).status, 400);
      assert.equal((await post({ issue: 30, pr: 85, kind: 'fix-checks' })).status, 400);
      assert.equal((await post({ issue: 42, kind: 'todo' })).status, 200);
      const retry = await (await post({ issue: 41, kind: 'design' })).json();
      const parallel = await post({ repo: 'DEMO/SPECTRAL', issue: 36, kind: 'design' });
      assert.equal(parallel.status, 200);
      const other = await parallel.json();
      const third = await post({ issue: 38, kind: 'design' });
      assert.equal(third.status, 200);
      const another = await third.json();
      const same = await post({ repo: 'DEMO/SPECTRAL', issue: 41, kind: 'implement' });
      assert.equal(same.status, 400);
      assert.match((await same.json()).error, /already running/i);
      const during = await load();
      assert.equal(during.runningWorkflows, 3);
      assert.equal(during.jobs.find((j) => j.id === other.job).state, 'running');
      assert.equal(during.jobs.find((j) => j.id === retry.job).state, 'running');
      const activeDetail = await (
        await fetch(origin + '/api/job-details', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ id: retry.job }),
        })
      ).json();
      assert.equal(activeDetail.progress.state, 'running');
      assert.equal(activeDetail.progress.patchSavedAt, null);
      assert.equal(
        during.issues.find((i) => i.number === 41).labels.some((l) => l.name === 'Automation Error'),
        false,
      );
      await wait(retry.job);
      await wait(other.job);
      await wait(another.job);
      const started = await (await post({ issue: 28, pr: 82, kind: 'fix-all' })).json();
      assert.ok(started.job);
      assert.deepEqual(
        { id: started.run.id, state: started.run.state, kind: started.run.kind, pr: started.run.pr },
        { id: started.job, state: 'running', kind: 'fix-all', pr: 82 },
      );
      const duplicate = await post({ issue: 28, pr: 82, kind: 'fix-both' });
      assert.equal(duplicate.status, 400);
      assert.match((await duplicate.json()).error, /already running/);
      assert.equal((await post({ issue: 28, pr: 81, kind: 'merge' })).status, 400);
      assert.equal((await post({ issue: 28, pr: 81, kind: 'ready' })).status, 400);
      assert.equal((await post({ issue: 28, pr: 82, kind: 'ready' })).status, 200);
      const duringRepair = (await load()).issues
        .find((i) => i.number === 28)
        .prs.find((p) => p.number === 82);
      assert.equal(duringRepair.auto, true);
      assert.equal(duringRepair.state, 'OPEN');
      assert.equal(duringRepair.queued, false);
      const reviewItems = (issue, pr) =>
        fetch(origin + '/api/pr-feedback', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ repo: 'demo/spectral', issue, pr }),
        }).then((r) => r.json());
      assert.equal((await reviewItems(28, 81)).count, 2);
      assert.equal((await reviewItems(30, 85)).count, 0);
      let end = await wait(started.job);
      assert.equal(end.j.state, 'complete');
      assert.equal((await reviewItems(28, 82)).count, 0);
      assert.equal(end.b.issues.find((i) => i.number === 28).prs[1].rollup, 'PENDING');
      let step = await (await post({ issue: 42, kind: 'design' })).json();
      end = await wait(step.job);
      assert.ok(end.b.issues.find((i) => i.number === 42).labels.some((l) => l.name === 'design ready'));
      step = await (await post({ issue: 42, kind: 'implement' })).json();
      end = await wait(step.job);
      const issue = end.b.issues.find((i) => i.number === 42);
      assert.equal(issue.status.name, 'In review');
      assert.equal(issue.prs.length, 1);
      assert.equal((await post({ issue: 42, pr: 142, kind: 'ready' })).status, 200);
      assert.equal((await load()).issues.find((i) => i.number === 42).prs[0].auto, true);
      assert.equal((await post({ issue: 42, pr: 142, kind: 'disable-auto' })).status, 200);
      assert.equal((await load()).issues.find((i) => i.number === 42).prs[0].auto, false);
      assert.equal((await post({ issue: 42, pr: 142, kind: 'disable-auto' })).status, 400);
      assert.equal((await post({ issue: 30, pr: 85, kind: 'disable-auto' })).status, 400);
      assert.equal((await load()).issues.find((i) => i.number === 30).prs[0].queue.position, 2);
      const feed = await (await notifications()).json();
      assert.equal(feed.issueSync, true);
      assert.ok(
        feed.events.some(
          (e) => e.kind === 'issue' && e.issue === 42 && e.from === 'Backlog' && e.to === 'Todo',
        ),
      );
      assert.ok(feed.events.some((e) => e.kind === 'issue' && e.issue === 42 && e.to === 'In review'));
      assert.equal(feed.events.filter((e) => e.job === started.job && e.title === 'Job completed').length, 1);
      assert.deepEqual((await (await notifications()).json()).events, feed.events);
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'HTTP: saved diff is exact, token protected, fail-closed on stale PR, explicit publish and discard without NoMac',
  { timeout: 12000 },
  async () => {
    const dir = mkdtempSync(tmpdir() + '/spectral-review-test-'),
      id = '11111111-1111-4111-8111-111111111111';
    const port = 4479,
      origin = 'http://127.0.0.1:' + port,
      repo = 'org/testing';
    const gitDir = dir + '/runs/' + id + '/git',
      src = dir + '/source',
      bin = dir + '/bin',
      remote = dir + '/remote.git';
    let server;
    try {
      mkdirSync(gitDir, { recursive: true });
      mkdirSync(src);
      mkdirSync(bin);
      const git = (...args) =>
        execFileSync('git', ['-C', src, ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      git('init', '-b', 'main');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', '12345+test-user@users.noreply.github.com');
      mkdirSync(src + '/.github/workflows', { recursive: true });
      const w = src + '/.github/workflows/test.yml';
      writeFileSync(w, 'name: Old name\n');
      git('add', '.');
      git('commit', '-m', 'base');
      git('switch', '-c', 'pr-branch');
      writeFileSync(src + '/pr.txt', 'Original PR\n');
      git('add', '.');
      git('commit', '-m', 'PR');
      const head = git('rev-parse', 'HEAD');
      git('switch', 'main');
      writeFileSync(src + '/old-upstream.txt', 'Prior base\n');
      git('add', '.');
      git('commit', '-m', 'prior base');
      const base = git('rev-parse', 'HEAD');
      git('switch', '-c', 'repair', 'pr-branch');
      git('merge', '--no-ff', '--no-commit', base);
      writeFileSync(w, 'name: New name\n');
      git('add', '.');
      git('commit', '-m', 'proposal');
      const commit = git('rev-parse', 'HEAD');
      git('switch', 'main');
      writeFileSync(src + '/new-upstream.txt', 'Updated base\n');
      git('add', '.');
      git('commit', '-m', 'new base');
      const next = git('rev-parse', 'HEAD');
      git('clone', '--bare', src, gitDir);
      git('clone', '--bare', src, remote);
      execFileSync('git', ['--git-dir=' + remote, 'update-ref', 'refs/heads/pr-branch', head]);
      const published = () =>
        execFileSync('git', ['--git-dir=' + remote, 'rev-parse', 'refs/heads/pr-branch'], {
          encoding: 'utf8',
        }).trim();
      writeFileSync(
        bin + '/git',
        `#!/bin/sh
 if [ "$6" = fetch ]; then
  [ "$8" = 'https://github.com/org/testing.git' ] || exit 99
  exec /usr/bin/git "$1" "$2" "$3" "$4" "$5" "$6" "$7" '${remote}' "$9"
 fi
 if [ "$6" = push ]; then
  [ "$8" = 'https://github.com/org/testing.git' ] || exit 99
  exec /usr/bin/git "$1" "$2" "$3" "$4" "$5" "$6" "$7" '${remote}' "$9"
 fi
 exec /usr/bin/git "$@"
 `,
        { mode: 0o700 },
      );
      const diff = execFileSync(
        'git',
        [
          '--git-dir=' + gitDir,
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--binary',
          '--full-index',
          '--no-renames',
          '--no-color',
          head,
          commit,
        ],
        { encoding: 'utf8' },
      );
      const review = {
        repo,
        issue: 1,
        pull: 2,
        head,
        base,
        baseRef: 'main',
        target: 'pr-branch',
        commit,
        reviewPaths: ['.github/workflows/test.yml'],
        shots: [],
      };
      review.digest = diffDigest(review, diff);
      const discardID = '22222222-2222-4222-8222-222222222222';
      writeFileSync(
        dir + '/state.json',
        JSON.stringify({
          demo: sample(),
          jobs: [
            { repo, issue: 1, pr: 2, id, state: 'needs-review', review },
            { repo, issue: 1, pr: 2, id: discardID, state: 'needs-review', review },
          ],
        }),
      );
      const gh = {
        data: {
          repository: {
            pullRequest: {
              state: 'OPEN',
              isInMergeQueue: false,
              headRefName: 'pr-branch',
              headRefOid: 'b'.repeat(40),
              baseRefName: 'main',
              headRepository: { nameWithOwner: repo },
              commits: { nodes: [] },
            },
          },
        },
      };
      const stubGitHub = (sha, baseSha = base) => {
        gh.data.repository.pullRequest.headRefOid = sha;
        gh.data.repository.pullRequest.mergeable = 'CONFLICTING';
        writeFileSync(
          bin + '/gh',
          `#!/bin/sh
 case "$2" in
  graphql) printf '%s\\n' '${JSON.stringify(gh)}' ;;
  -H) if [ "$4" = user ]; then printf '%s\n' '{"id":12345,"login":"test-user"}'; exit 0; fi; if [ "$4" = 'repos/org/testing' ]; then printf '%s\n' '{"permissions":{"push":true}}'; exit 0; fi; [ "$4" = 'repos/org/testing/branches/main' ] || exit 99; printf '%s\\n' '${JSON.stringify({ commit: { sha: baseSha } })}' ;;
  *) exit 99 ;;
 esac
 `,
          { mode: 0o700 },
        );
      };
      stubGitHub('b'.repeat(40));
      server = spawn(process.execPath, ['server.mjs'], {
        env: {
          ...process.env,
          PATH: bin + ':' + process.env.PATH,
          PORT: String(port),
          SPECTRAL_DATA: dir,
          SPECTRAL_LIVE_REPOS: repo,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await Promise.race([once(server.stdout, 'data'), sleep(1500)]);
      const { token } = await (await fetch(origin + '/api/config')).json();
      const post = (choice, digest, site = origin, jobID = id) =>
        fetch(origin + '/api/review', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: site, 'x-spectral-token': token },
          body: JSON.stringify({ id: jobID, choice, digest }),
        });
      assert.equal((await post('show', null, 'https://example.invalid')).status, 403);
      const shown = await post('show');
      assert.equal(shown.status, 200);
      const draft = await shown.json();
      assert.equal(draft.diff, diff);
      assert.equal(draft.digest, review.digest);
      assert.deepEqual(draft.paths, review.reviewPaths);
      assert.equal((await post('approve', 'wrong')).status, 400);
      const stale = await post('approve', draft.digest);
      assert.equal(stale.status, 400);
      assert.match((await stale.json()).error, /source branch changed.*Nothing was pushed/);
      assert.equal((await post('show')).status, 200);
      assert.equal(published(), head);
      assert.equal((await post('discard', null, origin, discardID)).status, 200);
      assert.equal((await post('approve', draft.digest, origin, discardID)).status, 400);
      assert.equal(published(), head);
      stubGitHub(head, next);
      const refreshed = await post('approve', draft.digest);
      assert.equal(refreshed.status, 200, await refreshed.clone().text());
      assert.equal((await refreshed.json()).needsReview, true);
      assert.equal(published(), head, 'First approval refreshes only; nothing pushed');
      const updated = await (await post('show')).json();
      assert.equal(updated.refreshed, true);
      assert.equal(updated.includesBase, true);
      assert.notEqual(updated.digest, draft.digest);
      assert.match(updated.diff, /new-upstream\.txt/);
      assert.match(updated.diff, /New name/);
      assert.match(updated.baseDiff, /pr\.txt/);
      assert.match(updated.baseDiff, /New name/);
      assert.doesNotMatch(updated.baseDiff, /new-upstream\.txt/);
      assert.equal((await post('approve', draft.digest)).status, 400);
      assert.equal(published(), head, 'Original approval never authorizes new candidate');
      const approved = await post('approve', updated.digest);
      assert.equal(approved.status, 200, await approved.clone().text());
      assert.notEqual(published(), commit);
      assert.notEqual(published(), head);
      const actual = execFileSync('git', ['--git-dir=' + remote, 'show', '-s', '--format=%P', published()], {
        encoding: 'utf8',
      }).trim();
      assert.equal(actual, head + ' ' + next);
      assert.equal(
        execFileSync('git', ['--git-dir=' + remote, 'show', published() + ':.github/workflows/test.yml'], {
          encoding: 'utf8',
        }),
        'name: New name\n',
      );
      assert.equal((await post('show')).status, 400);
      assert.equal((await post('approve', draft.digest)).status, 400);
    } finally {
      if (server) {
        server.kill('SIGTERM');
        await once(server, 'exit');
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'HTTP: batches require common actions, lock each issue, and share one job and one PR',
  { timeout: 16000 },
  async () => {
    const port = 4483,
      origin = 'http://127.0.0.1:' + port;
    const dir = mkdtempSync(tmpdir() + '/spectral-batch-test-');
    const demo = sample();
    demo.issues.push({
      ...demo.issues.find((i) => i.number === 42),
      number: 50,
      title: 'Other unblocked task',
      status: { name: 'Backlog' },
      prs: [],
    });
    writeFileSync(dir + '/state.json', JSON.stringify({ demo, jobs: [] }));
    const server = spawn(process.execPath, ['server.mjs'], {
      env: { ...process.env, PORT: String(port), SPECTRAL_DATA: dir, SPECTRAL_LIVE_REPOS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await Promise.race([once(server.stdout, 'data'), sleep(1500)]);
      const { token, batchWorkflows } = await (await fetch(origin + '/api/config')).json();
      assert.equal(batchWorkflows, false);
      const post = (pathname, body, site = origin) =>
        fetch(origin + pathname, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: site, 'x-spectral-token': token },
          body: JSON.stringify({ repo: 'demo/spectral', ...body }),
        });
      const batch = (issues, kind) => post('/api/batch', { issues, kind });
      const board = () => fetch(origin + '/api/board?repo=demo/spectral').then((r) => r.json());
      const wait = async (id) => {
        for (let tries = 0; tries < 55; tries++) {
          const b = await board(),
            j = b.jobs.find((j) => j.id === id);
          if (j?.state === 'complete') return b;
          await sleep(75);
        }
        assert.fail('batch did not complete');
      };
      assert.equal(
        (await post('/api/batch', { issues: [42, 50], kind: 'todo' }, 'https://example.invalid')).status,
        403,
      );
      for (const selected of [[42, 45], [42, 36], [42, 42], [42], [42, 999]])
        assert.equal((await batch(selected, 'todo')).status, 400);
      assert.equal((await board()).issues.find((i) => i.number === 42).status.name, 'Backlog');
      assert.deepEqual(await (await batch([50, 42], 'todo')).json(), { moved: [42, 50], failed: [] });
      assert.equal((await batch([42, 50], 'merge')).status, 400);
      const design = await (await batch([50, 42], 'design')).json();
      assert.ok(design.job);
      assert.deepEqual(design.run.issues, [42, 50]);
      assert.equal((await batch([42, 50], 'implement')).status, 400);
      assert.equal((await post('/api/action', { issue: 50, kind: 'implement' })).status, 400);
      const designed = await wait(design.job);
      for (const n of [42, 50]) {
        const i = designed.issues.find((i) => i.number === n);
        assert.ok(i.labels.some((l) => l.name === 'design ready'));
        assert.equal(i.prs.length, 0);
      }
      const implementation = await (await batch([50, 42], 'implement')).json();
      assert.ok(implementation.job);
      assert.deepEqual(implementation.run.issues, [42, 50]);
      assert.equal((await post('/api/action', { issue: 50, kind: 'design' })).status, 400);
      const end = await wait(implementation.job);
      const selected = end.issues.filter((i) => [42, 50].includes(i.number));
      assert.ok(selected.every((i) => i.status.name === 'In review' && i.prs.length === 1));
      assert.ok(selected.every((i) => i.prs[0].number === selected[0].prs[0].number));
      assert.equal(end.jobs.filter((j) => j.kind === 'implement').length, 1);
      assert.equal((await batch([42, 50], 'implement')).status, 400);
      const feed = await (await post('/api/notifications', {})).json();
      assert.deepEqual(
        feed.events.filter((e) => e.job === implementation.job).map((e) => e.issues),
        [[42, 50]],
      );
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('auto-merge during a job requires the same active conflict repair and confirmed unqueued conflict', () => {
  const p = { number: 169, state: 'OPEN', mergeable: 'CONFLICTING', mergeState: 'DIRTY', queued: false };
  const j = { state: 'running', pr: 169, kind: 'fix-conflicts-comments' };
  assert.equal(canEnableAutoMergeDuringRepair(p, true, j), true);
  for (const condition of [
    { queued: null },
    { queued: true },
    { auto: true },
    { draft: true },
    { queue: { position: 1 } },
    { mergeable: 'UNKNOWN' },
    { mergeable: 'MERGEABLE', mergeState: 'BLOCKED' },
  ]) {
    assert.equal(
      canEnableAutoMergeDuringRepair({ ...p, ...condition }, true, j),
      false,
      JSON.stringify(condition),
    );
  }
  for (const condition of [
    { pr: 170 },
    { kind: 'fix-comments' },
    { state: 'publishing' },
    { state: 'needs-review' },
  ]) {
    assert.equal(
      canEnableAutoMergeDuringRepair(p, true, { ...j, ...condition }),
      false,
      JSON.stringify(condition),
    );
  }
  assert.equal(canEnableAutoMergeDuringRepair(p, false, j), false);
});
