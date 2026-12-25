import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { publishDraftPR } from './github.mjs';

test(
  'repository selections persist across a real server restart and draft publishing stays a separate action',
  { timeout: 20000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'spectral-board-prefs-')),
      port = 4499,
      origin = 'http://127.0.0.1:' + port;
    const preferences = { defaultRepository: 'demo/spectral', testHealth: { runnerRates: { nomac: 1.23 } } };
    writeFileSync(path.join(dir, 'preferences.json'), JSON.stringify(preferences), { mode: 0o600 });
    let server, token;
    const start = async () => {
      server = spawn(process.execPath, ['server.mjs'], {
        env: {
          ...process.env,
          PORT: String(port),
          SPECTRAL_DATA: dir,
          SPECTRAL_LIVE_REPOS: '',
          SPECTRAL_GITHUB_WEBHOOK_SECRET: '',
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await Promise.race([once(server.stdout, 'data'), sleep(1500)]);
      const config = await fetch(origin + '/api/config').then((r) => r.json());
      token = config.token;
      return config;
    };
    const stop = async () => {
      if (server && server.exitCode === null) {
        server.kill('SIGTERM');
        await once(server, 'exit');
      }
      server = null;
    };
    const config = () => fetch(origin + '/api/config').then((r) => r.json());
    const post = (route, body, { site = origin, key = token } = {}) =>
      fetch(origin + route, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: site, 'x-spectral-token': key },
        body: JSON.stringify(body),
      });
    const save = (body, options) => post('/api/board-repositories', body, options);
    const action = (body) => post('/api/action', { repo: 'demo/spectral', ...body });
    try {
      let c = await start();
      assert.deepEqual(c.boardSelection, { repositories: null, revision: 0, operationId: null });
      const a = {
        repositories: [' Org/Project ', 'org/project', 'Demo/Spectral'],
        operationId: randomUUID(),
        baseRevision: 0,
        predecessor: null,
      };
      assert.equal((await save(a, { key: 'wrong' })).status, 403);
      assert.equal((await save(a, { site: 'https://wrong.example' })).status, 403);
      const result = await (await save(a)).json();
      assert.deepEqual(result.repositories, ['org/project', 'demo/spectral']);
      assert.equal(result.revision, 1);
      assert.equal(result.accepted, true);
      assert.equal((await save({ ...a, repositories: ['https://github.com/org/project'] })).status, 400);
      assert.equal(
        (await save({ ...a, repositories: ['different/project'] })).status,
        400,
        'same operation cannot change payload',
      );
      assert.equal(
        (await save({ ...a, baseRevision: 1, operationId: randomUUID(), repositories: ['org/project', 3] }))
          .status,
        400,
      );
      assert.equal(
        (
          await save({
            ...a,
            baseRevision: 1,
            operationId: randomUUID(),
            repositories: Array.from({ length: 51 }, (_, i) => 'org/repo' + i),
          })
        ).status,
        400,
      );
      assert.equal(
        (await (await save(a)).json()).revision,
        1,
        'idempotent replay does not increment revision',
      );
      const stale = {
        repositories: ['elsewhere/project'],
        operationId: randomUUID(),
        baseRevision: 0,
        predecessor: null,
      };
      const conflicting = await save(stale);
      assert.equal(conflicting.status, 409);
      assert.deepEqual((await conflicting.json()).repositories, result.repositories);
      const b = { repositories: [], operationId: randomUUID(), baseRevision: 0, predecessor: a.operationId };
      const empty = await (await save(b)).json();
      assert.deepEqual(empty.repositories, []);
      assert.equal(empty.revision, 2);
      assert.equal(
        (await save(stale)).status,
        409,
        'an older tab cannot overwrite the explicit empty selection',
      );
      assert.equal(statSync(path.join(dir, 'board-repositories.json')).mode & 0o777, 0o600);
      assert.deepEqual(
        JSON.parse(readFileSync(path.join(dir, 'preferences.json'))),
        preferences,
        'existing preferences are independent',
      );
      const oldToken = token;
      await stop();
      c = await start();
      assert.notEqual(oldToken, token);
      assert.deepEqual(c.boardSelection, { repositories: [], revision: 2, operationId: b.operationId });
      const selected = {
        repositories: ['demo/spectral'],
        operationId: randomUUID(),
        baseRevision: 2,
        predecessor: null,
      };
      assert.equal((await save(selected)).status, 200);
      assert.deepEqual((await config()).boardSelection.repositories, ['demo/spectral']);
      const board = () => fetch(origin + '/api/board?repo=demo/spectral').then((r) => r.json());
      assert.equal((await board()).pullRequests.find((p) => p.number === 97).draft, true);
      assert.equal((await action({ kind: 'publish-draft', pr: 97, sha: 'stale' })).status, 400);
      assert.equal((await action({ kind: 'merge', pr: 97, sha: 'example' })).status, 400);
      assert.equal((await action({ kind: 'queue', pr: 97, sha: 'example' })).status, 400);
      const published = await action({ kind: 'publish-draft', pr: 97, sha: 'example' });
      assert.equal(published.status, 200);
      assert.equal((await published.json()).pullRequest.draft, false);
      const after = (await board()).pullRequests.find((p) => p.number === 97);
      assert.equal(after.draft, false);
      assert.equal(after.state, 'OPEN');
      assert.equal(after.queued, false);
      assert.equal(after.auto, false);
      assert.equal((await action({ kind: 'publish-draft', pr: 97, sha: 'example' })).status, 400);
    } finally {
      await stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
test('publishing a draft uses only the ready-for-review mutation and verifies its identity', async () => {
  const id = 'PR_node',
    sha = 'a'.repeat(40),
    repo = 'org/project',
    calls = [];
  const success = {
    id,
    state: 'OPEN',
    isDraft: false,
    headRefOid: sha,
    repository: { nameWithOwner: repo },
    isInMergeQueue: false,
    mergeQueueEntry: null,
    autoMergeRequest: null,
  };
  const request = async (query, variables) => {
    calls.push({ query, variables });
    return { markPullRequestReadyForReview: { pullRequest: success } };
  };
  await publishDraftPR({ id, sha, repo }, request);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].variables, { id });
  assert.match(calls[0].query, /markPullRequestReadyForReview/);
  assert.doesNotMatch(calls[0].query, /mergePullRequest|enqueuePullRequest|enablePullRequestAutoMerge/);
  await assert.rejects(
    publishDraftPR({ id, sha, repo }, async () => ({
      markPullRequestReadyForReview: { pullRequest: { ...success, headRefOid: 'b'.repeat(40) } },
    })),
    /expected ready-for-review/,
  );
  await assert.rejects(
    publishDraftPR({ id, sha, repo }, async () => ({
      markPullRequestReadyForReview: { pullRequest: { ...success, isInMergeQueue: true } },
    })),
    /expected ready-for-review/,
  );
  await assert.rejects(publishDraftPR({ id, sha: 'invalid', repo }, request), /verify/);
});
