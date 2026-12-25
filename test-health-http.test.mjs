import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { createTestHealthStore } from './test-health.mjs';
test(
  'local HTTP routes expose authorized imported history and branch filtering; webhooks require a valid secret, never launch jobs',
  { timeout: 12000 },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'health-http-')),
      bin = path.join(dir, 'bin'),
      repo = 'tabletop-ledger/tabletop-ledger',
      branch = 'gh-readonly-queue/main/pr-1-test',
      origin = 'http://127.0.0.1:4496',
      secret = 'test-secret-'.repeat(4);
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh\ncase "$4" in\nrepos/tabletop-ledger/tabletop-ledger) printf '%s\\n' '{"id":99,"full_name":"tabletop-ledger/tabletop-ledger","default_branch":"main","permissions":{"push":true,"pull":true}}';;\n*) exit 1;;\nesac\n`,
      { mode: 0o700 },
    );
    const store = createTestHealthStore(path.join(dir, 'test-health'));
    store.importLedgerBaseline({
      schema_version: 1,
      repo,
      case_columns: ['duration_seconds', 'result'],
      test_ids: ['GameJournalUITests/C/test'],
      runs: [
        {
          run: 700,
          artifact: 800,
          name: 'ledger-ios-attempt-1',
          created: new Date().toISOString(),
          sha: 'a'.repeat(40),
          branch,
          attempt: 1,
          job: { id: 900, name: 'Full iOS suite', conclusion: 'success' },
          cases: [[10, 'Passed']],
          counts: { Passed: 1, Failed: 0, Skipped: 0 },
          test_result: 'Passed',
          environment: { xcode: 'Xcode 27' },
          application_gate: 'PASS: 80/100 application lines covered (80.0000%); minimum 70.0%.',
        },
      ],
    });
    const server = spawn(process.execPath, ['server.mjs'], {
      env: {
        ...process.env,
        PORT: '4496',
        SPECTRAL_DATA: dir,
        PATH: bin + ':' + process.env.PATH,
        SPECTRAL_GITHUB_WEBHOOK_SECRET: secret,
        SPECTRAL_LIVE_REPOS: '',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await Promise.race([once(server.stdout, 'data'), sleep(1000)]);
      const cfg = await fetch(origin + '/api/config').then((r) => r.json());
      const api = (part, params = {}) =>
        fetch(origin + '/api/test-health/' + part + '?' + new URLSearchParams({ repo, ...params }));
      const s = await (await api('summary')).json();
      assert.equal(s.counts.reports, 1);
      assert.equal(s.scope, 'all');
      assert.ok(s.branches.some((b) => b.name === branch));
      assert.equal(s.canAct, false);
      assert.equal((await (await api('runs', { branch })).json()).total, 1);
      assert.equal((await (await api('runs', { branch: 'main' })).json()).total, 0);
      assert.equal((await (await api('runs', { scope: 'main' })).json()).total, 0);
      const d = await (await api('detail', { runId: 700, attempt: 1 })).json();
      assert.equal(d.tests.length, 1);
      assert.equal(d.coveragePct, 80);
      assert.equal((await api('detail', { runId: 701, attempt: 1 })).status, 404);
      assert.equal((await fetch(origin + '/test-health.css')).status, 200);
      assert.equal((await fetch(origin + '/health-dashboard.js')).status, 200);
      const action = await fetch(origin + '/api/test-health/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, 'x-spectral-token': cfg.token },
        body: JSON.stringify({
          repo,
          kind: 'fix-test',
          runId: 700,
          attempt: 1,
          testId: 'GameJournalUITests/C/test',
        }),
      });
      assert.equal(action.status, 400);
      const raw = JSON.stringify({
          action: 'completed',
          repository: { id: 99, full_name: repo },
          workflow_run: { id: 700, run_attempt: 1, status: 'completed' },
        }),
        base = {
          'content-type': 'application/json',
          'x-github-event': 'workflow_run',
          'x-github-delivery': 'fixture-uuid',
        };
      assert.equal(
        (await fetch(origin + '/api/webhooks/github', { method: 'POST', headers: base, body: raw })).status,
        401,
      );
      const valid = await fetch(origin + '/api/webhooks/github', {
        method: 'POST',
        headers: {
          ...base,
          'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'),
        },
        body: raw,
      });
      assert.equal(valid.status, 202);
      assert.equal((await valid.json()).ignored, true, 'unmonitored repository event ignored');
      assert.deepEqual((await (await api('jobs')).json()).jobs, []);
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
