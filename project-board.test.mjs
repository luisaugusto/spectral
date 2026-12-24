import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

test(
  'Project board API supports direct implementation, standalone PR repairs and recent merges without a paid session',
  { timeout: 15000 },
  async () => {
    const port = 4489,
      origin = 'http://127.0.0.1:' + port,
      dir = mkdtempSync(tmpdir() + '/spectral-project-board-');
    const server = spawn(process.execPath, ['server.mjs'], {
      env: { ...process.env, PORT: String(port), SPECTRAL_DATA: dir, SPECTRAL_LIVE_REPOS: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await Promise.race([once(server.stdout, 'data'), sleep(1000)]);
      const { token } = await (await fetch(origin + '/api/config')).json();
      const post = async (path, body) =>
        fetch(origin + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ repo: 'demo/spectral', ...body }),
        });
      const action = (body) => post('/api/action', body);
      const load = () => fetch(origin + '/api/board').then((r) => r.json());
      const wait = async (id) => {
        for (let k = 0; k < 55; k++) {
          const b = await load(),
            j = b.jobs.find((x) => x.id === id);
          if (j?.state !== 'running') return { b, j };
          await sleep(80);
        }
        throw Error('Demo job not complete');
      };
      const before = await load();
      assert.ok(before.pullRequests.some((p) => p.number === 92 && p.linkedIssues.length === 0));
      assert.ok(before.pullRequests.some((p) => p.number === 93 && p.queued));
      assert.ok(
        before.pullRequests.some((p) => p.number === 81 && p.linkedIssues.some((i) => i.number === 28)),
      );
      assert.equal(before.mergedPullRequests.length, 2);
      assert.equal(before.workerReady, true);
      assert.equal((await action({ issue: 42, kind: 'implement', runner: 'codex-cloud' })).status, 400);
      assert.equal((await action({ issue: 45, kind: 'implement', runner: 'nomac' })).status, 400);
      assert.equal((await action({ issue: null, pr: 93, kind: 'merge' })).status, 400);
      assert.equal(
        (await action({ issue: 42, pr: 92, kind: 'merge' })).status,
        400,
        'wrong linked issue cannot authorize a PR action',
      );
      assert.equal((await action({ issue: null, pr: 92, kind: 'merge' })).status, 200);
      assert.ok((await load()).mergedPullRequests.some((p) => p.number === 92));
      assert.equal((await post('/api/pr-feedback', { issue: null, pr: 94 })).status, 200);
      const repair = await (await action({ issue: null, pr: 94, kind: 'fix-all', runner: 'nomac' })).json();
      assert.ok(repair.job);
      assert.equal((await action({ issue: null, pr: 94, kind: 'fix-all', runner: 'nomac' })).status, 400);
      const end = await wait(repair.job);
      assert.equal(end.j.state, 'complete');
      assert.equal(end.j.issue, null);
      assert.equal(end.b.pullRequests.find((p) => p.number === 94).mergeable, 'MERGEABLE');
      const design = await (await action({ issue: 42, kind: 'implement', runner: 'nomac' })).json();
      assert.ok(design.job);
      const designed = await wait(design.job);
      assert.equal(designed.j.stage, 'design');
      assert.ok(designed.b.issues.find((i) => i.number === 42).labels.some((l) => l.name === 'design ready'));
      assert.equal(designed.b.issues.find((i) => i.number === 42).prs.length, 0);
      // In demo, the next click simulates the operator's design acceptance; live worker checks actual discussion.
      const impl = await (await action({ issue: 42, kind: 'implement', runner: 'nomac' })).json();
      assert.ok(impl.job);
      assert.ok(
        (await wait(impl.job)).b.pullRequests.some((p) => p.linkedIssues.some((i) => i.number === 42)),
      );
      assert.equal((await action({ issue: 41, kind: 'close-done' })).status, 200);
      assert.equal((await load()).issues.find((i) => i.number === 41).reason, 'completed');
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
