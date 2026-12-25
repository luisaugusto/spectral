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

test('check runs and annotation pages are restricted to the pinned repair PR and head, bounded and redacted', async () => {
  const repo = 'acme/widget',
    head = 'a'.repeat(40),
    pull = 20;
  const link = {
    number: pull,
    url: 'https://api.github.com/repos/' + repo + '/pulls/' + pull,
    head: { sha: head },
  };
  const check = {
    id: 901,
    head_sha: head,
    pull_requests: [link],
    name: 'CodeQL',
    status: 'completed',
    conclusion: 'failure',
    app: { slug: 'github-advanced-security' },
    output: { annotations_count: 11, title: 'Security warning' },
  };
  let changed = false,
    denied = false,
    annotationCalls = 0;
  const read = githubReader({ repo, pull, head }, async (bin, args) => {
    assert.equal(bin, 'gh');
    assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET']);
    const key = args[5];
    assert.ok(key.startsWith('repos/' + repo + '/'));
    if (key.endsWith('/pulls/20'))
      return JSON.stringify({
        number: pull,
        state: 'open',
        head: { sha: changed ? 'b'.repeat(40) : head, repo: { full_name: repo } },
      });
    if (key.includes('/check-runs?'))
      return JSON.stringify({
        total_count: 4,
        check_runs: [
          check,
          { ...check, id: 902, head_sha: 'b'.repeat(40) },
          { ...check, id: 903, pull_requests: [{ ...link, number: 21 }] },
          { ...check, id: 904, pull_requests: [] },
        ],
      });
    if (key.endsWith('/check-runs/901')) return JSON.stringify(check);
    if (key.includes('/check-runs/901/annotations?')) {
      annotationCalls++;
      if (denied) throw Error('403: private ghp_abcdefghijklmnop');
      assert.match(key, /per_page=10&page=2$/);
      return JSON.stringify([
        {
          path: 'server.mjs',
          start_line: 393,
          end_line: 394,
          annotation_level: 'warning',
          title: 'Information exposure through a stack trace',
          message:
            'TOKEN=plain-secret ghp_abcdefghijklmnop https://host.test/path?token=abc ' + 'a'.repeat(3000),
          raw_details: 'b'.repeat(2000),
        },
      ]);
    }
    assert.fail(key);
  });
  await assert.rejects(read('github_check_annotations', { check: 901 }), /List checks/);
  const list = await read('github_check_runs', {});
  assert.deepEqual(
    list.checks.map((x) => x.id),
    [901, 904],
  );
  assert.equal(list.checks[0].association, 'repair-pr');
  assert.equal(list.checks[1].association, 'pinned-head');
  await assert.rejects(read('github_check_annotations', { check: 903 }), /List checks/);
  await assert.rejects(read('github_check_annotations', { check: 901, repo: 'other/repo' }), /Invalid/);
  const result = await read('github_check_annotations', { check: 901, page: 2 });
  assert.equal(result.total, 11);
  assert.equal(result.hasMore, false);
  assert.equal(result.annotations[0].start_line, 393);
  assert.doesNotMatch(result.annotations[0].message, /plain-secret|abcdefghijklmnop|token=abc/);
  assert.ok(result.annotations[0].message.length <= 2400);
  assert.equal(result.annotations[0].raw_details.length, 1000);
  denied = true;
  await assert.rejects(
    read('github_check_annotations', { check: 901, page: 2 }),
    (e) => /permissions/.test(e.message) && !/private|ghp_/.test(e.message),
  );
  changed = true;
  await assert.rejects(read('github_check_annotations', { check: 901, page: 2 }), /original repair PR head/);
  assert.equal(annotationCalls, 2);
  const noRepair = githubReader({ repo, issue: 1 }, () => assert.fail('No arbitrary check access'));
  await assert.rejects(noRepair('github_check_runs', {}), /pinned repair PR/);
});

test(
  'actual remote MCP bridge lists pinned CodeQL aggregate and annotations via read-only fixture',
  { timeout: 10000 },
  async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs'),
      { tmpdir } = await import('node:os'),
      { join } = await import('node:path'),
      { spawn } = await import('node:child_process'),
      { once } = await import('node:events'),
      { createInterface } = await import('node:readline');
    const dir = mkdtempSync(join(tmpdir(), 'spectral-check-mcp-')),
      bin = join(dir, 'bin');
    mkdirSync(bin);
    const repo = 'acme/widget',
      head = 'a'.repeat(40),
      pull = 20,
      c = {
        id: 901,
        head_sha: head,
        pull_requests: [
          {
            number: pull,
            url: 'https://api.github.com/repos/' + repo + '/pulls/' + pull,
            head: { sha: head },
          },
        ],
        name: 'CodeQL',
        status: 'completed',
        conclusion: 'failure',
        output: { annotations_count: 1 },
      };
    const paths = {
      'repos/acme/widget/pulls/20': {
        number: 20,
        state: 'open',
        head: { sha: head, repo: { full_name: repo } },
      },
      ['repos/acme/widget/commits/' + head + '/check-runs?per_page=30&page=1&filter=latest']: {
        total_count: 1,
        check_runs: [c],
      },
      'repos/acme/widget/check-runs/901': c,
      'repos/acme/widget/check-runs/901/annotations?per_page=10&page=1': [
        { path: 'server.mjs', start_line: 393, message: 'Diagnostic text', title: 'Stack trace exposure' },
      ],
    };
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const args=process.argv.slice(2),paths=${JSON.stringify(paths)};
if(args.slice(0,5).join(' ')!=='api --hostname github.com --method GET'||!Object.hasOwn(paths,args[5]))process.exit(99);
console.log(JSON.stringify(paths[args[5]]));
`,
      { mode: 0o700 },
    );
    const child = spawn(process.execPath, ['remote-mcp.mjs'], {
      env: {
        PATH: bin + ':' + process.env.PATH,
        HOME: dir,
        SPECTRAL_JOB_REPO: repo,
        SPECTRAL_JOB_PR: String(pull),
        SPECTRAL_JOB_HEAD: head,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines = createInterface({ input: child.stdout });
    let id = 0;
    const request = async (method, params) => {
      const response = once(lines, 'line');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      return JSON.parse((await response)[0]).result;
    };
    try {
      const tools = await request('tools/list', {});
      assert.ok(tools.tools.some((t) => t.name === 'github_check_annotations'));
      const check = await request('tools/call', { name: 'github_check_runs', arguments: {} });
      assert.equal(JSON.parse(check.content[0].text).checks[0].name, 'CodeQL');
      const annotation = await request('tools/call', {
        name: 'github_check_annotations',
        arguments: { check: 901 },
      });
      assert.equal(JSON.parse(annotation.content[0].text).annotations[0].start_line, 393);
    } finally {
      child.kill();
      await once(child, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
