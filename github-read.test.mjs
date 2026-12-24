import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubReader, redactGitHubText } from './github-read.mjs';

test('Codex can follow issue, review, run and job reads using only the bound repository', async () => {
  const prefix = 'repos/acme/widget/';
  const data = {
    'issues/13': { number: 13, title: 'Issue', body: 'notes' },
    'pulls/20': { number: 20, title: 'Fix', head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } },
    'pulls/20/comments?per_page=30&page=2': [{ body: 'One review', user: { login: 'reviewer' } }],
    ['actions/runs?per_page=30&page=1&head_sha=' + 'a'.repeat(40)]: {
      total_count: 1,
      workflow_runs: [{ id: 45 }],
    },
    'actions/runs/45/jobs?per_page=30&page=1': {
      total_count: 1,
      jobs: [{ id: 90, steps: [{ name: 'Tests', conclusion: 'failure' }] }],
    },
    'actions/jobs/90': { id: 90, run_id: 45, run_attempt: 2 },
  };
  const read = githubReader({ repo: 'acme/widget', issue: 13, pull: 20 }, async (bin, args) => {
    assert.equal(bin, 'gh');
    if (args[0] === 'api') {
      assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET']);
      assert.ok(args[5].startsWith(prefix));
      const key = args[5].slice(prefix.length);
      assert.ok(Object.hasOwn(data, key), key);
      return JSON.stringify(data[key]);
    }
    assert.deepEqual(args, [
      'run',
      'view',
      '45',
      '--repo',
      'github.com/acme/widget',
      '--job',
      '90',
      '--log-failed',
    ]);
    return 'TOKEN=plain-secret\nAssertion failed';
  });
  assert.equal((await read('github_issue', {})).number, 13);
  const pull = await read('github_pull', {});
  assert.equal(pull.number, 20);
  assert.equal(
    (await read('github_comments', { number: 20, kind: 'inline', page: 2 }))[0].author,
    'reviewer',
  );
  const runs = await read('github_runs', { sha: pull.head });
  assert.equal(runs.runs[0].id, 45);
  assert.equal((await read('github_jobs', { run: 45 })).jobs[0].steps[0].conclusion, 'failure');
  const log = await read('github_log', { job: 90, attempt: 2, failed_only: true, offset: 0 });
  assert.equal(log.log, 'TOKEN=[redacted]\nAssertion failed');
  assert.equal(log.next, null);
});

test('rejects arbitrary CLI, cross-repo overrides, path injection and unverified job logs', async () => {
  let calls = 0;
  const read = githubReader({ repo: 'acme/widget', issue: 13 }, async (bin, args) => {
    calls++;
    assert.equal(args[5], 'repos/acme/widget/actions/jobs/999');
    throw Error('404 with secret details');
  });
  await assert.rejects(read('github_api', { path: '/user' }), /Invalid/);
  await assert.rejects(read('github_runs', { repo: 'elsewhere/repo' }), /Invalid/);
  await assert.rejects(read('github_issue', { number: '1/../../actions' }), /Invalid/);
  await assert.rejects(read('github_runs', { sha: 'aa&event=push' }), /full commit/);
  await assert.rejects(read('github_log', { job: 999 }), /permissions/);
  assert.equal(calls, 1);
  assert.equal(
    redactGitHubText('https://user:password@example.test abc ghp_abcdefghijklmnop'),
    'https://[redacted]@example.test abc [redacted token]',
  );
});
