import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmd } from './github.mjs';
import {
  repairOutcome,
  collectRepairPatch,
  materializeCandidate,
  saveCandidatePatch,
  holdCandidateReview,
  partialReviewMetadata,
  diffDigest,
  readReview,
  refreshRepairReview,
} from './worker.mjs';

test('a blocked repair retains its verified staged patch, exact review and partial evidence after rental cleanup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spectral-partial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = join(dir, 'rental'),
    id = '11111111-1111-4111-8111-111111111111',
    run = join(dir, 'runs', id),
    bare = join(run, 'git');
  mkdirSync(remote);
  mkdirSync(run, { recursive: true });
  const original = (...args) =>
    cmd('git', ['-C', remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  await original('init', '-b', 'main');
  writeFileSync(join(remote, 'source.txt'), 'initial\n');
  await original('add', '.');
  await original('commit', '-m', 'base');
  const head = (await original('rev-parse', 'HEAD')).trim();
  await cmd('git', ['clone', '--bare', remote, bare]);
  const git = (...args) =>
    cmd('git', ['--git-dir=' + bare, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  writeFileSync(join(remote, 'source.txt'), 'partial repair\n');
  await original('add', 'source.txt');
  const artifact = Buffer.from(
    await original('diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD'),
  );
  const command = async (argv) => {
    try {
      return { exit_code: 0, stdout: await cmd(argv[0], argv.slice(1)) };
    } catch (e) {
      return { exit_code: e.code, stdout: e.stdout };
    }
  };
  const result = {
    outcome: 'blocked',
    summary: 'Conflicts resolved; CodeQL diagnostic unavailable.',
    evidence: '166 tests passed; CodeQL unverified.',
  };
  assert.throws(() => repairOutcome(result), /diagnostic unavailable/);
  const decision = repairOutcome(result, { repair: true });
  assert.equal(decision.partial, true);
  const inputs = { start: head, base: head, repairMerge: false, partial: true, worktree: remote };
  const options = { command, read: async () => artifact, baseIncluded: () => assert.fail() };
  const patch = await collectRepairPatch(inputs, options);
  await assert.rejects(
    collectRepairPatch(inputs, { ...options, read: async () => Buffer.from('bogus') }),
    /does not match the staged changes/,
  );
  await assert.rejects(
    collectRepairPatch(inputs, { ...options, read: async () => Buffer.alloc(0) }),
    /no source patch/,
  );
  await assert.rejects(
    collectRepairPatch(inputs, {
      ...options,
      read: async () => {
        throw Error('file unavailable');
      },
    }),
    /file unavailable/,
  );
  const candidate = await materializeCandidate(git, {
    start: head,
    head,
    base: head,
    repairMerge: false,
    patch,
    run,
    message: 'partial repair',
  });
  assert.deepEqual(
    candidate.reviewPaths,
    [],
    'Ordinary source changes still require explicit partial review',
  );
  const diff = await git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--full-index',
    '--no-renames',
    '--no-color',
    head,
    candidate.commit,
  );
  await saveCandidatePatch(join(run, 'changes.patch'), diff, candidate.commit, git);
  const partial = partialReviewMetadata(
    decision.summary,
    decision.evidence,
    [{ key: 'finding', status: 'fixed', note: 'Reported repaired; unverified' }],
    [{ key: 'finding', path: 'source.txt' }],
  );
  const r = {
    repo: 'org/test',
    issue: null,
    pull: 1,
    head,
    base: head,
    baseRef: 'main',
    target: 'pr',
    commit: candidate.commit,
    reviewPaths: [],
    partial,
  };
  const held = await holdCandidateReview(r, diff, git, []);
  assert.match(held.note, /Partial repair.*unverified.*Nothing was pushed/);
  assert.notEqual(
    held.review.digest,
    diffDigest({ ...r, partial: undefined }, diff),
    'Digest binds the partial disclosure',
  );
  rmSync(remote, { recursive: true, force: true });
  const view = await readReview({ id, repo: r.repo, issue: null, pr: 1, review: held.review }, dir);
  assert.equal(view.diff, readFileSync(join(run, 'changes.patch'), 'utf8'));
  assert.equal(view.partial.summary, result.summary);
  assert.equal(view.partial.findings[0].reported, 'fixed');
  assert.match(view.partial.evidence, /CodeQL unverified/);
  assert.equal(existsSync(remote), false);
  assert.equal((await git('rev-parse', 'refs/spectral/review')).trim(), candidate.commit);
  const tree = (await git('rev-parse', head + '^{tree}')).trim();
  const next = (await git('commit-tree', tree, '-p', head, '-m', 'new base')).trim();
  const refreshed = await refreshRepairReview(
    held.review,
    diff,
    async (...args) => (args[0] === 'fetch' ? '' : git(...args)),
    next,
    { verify: async () => {} },
  );
  assert.deepEqual(refreshed.reviewPaths, []);
  assert.deepEqual(refreshed.partial, partial);
  assert.notEqual(refreshed.digest, held.review.digest);
});

test(
  'partial review HTTP endpoint requires explicit acknowledgement and publishes only exact approved patch without feedback receipts',
  { timeout: 15000 },
  async () => {
    const { spawn, execFileSync } = await import('node:child_process'),
      { once } = await import('node:events'),
      { setTimeout: sleep } = await import('node:timers/promises');
    const { sample } = await import('./demo.mjs'),
      { selectFeedback } = await import('./review-feedback.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'spectral-partial-http-')),
      id = '22222222-2222-4222-8222-222222222222',
      run = join(dir, 'runs', id),
      src = join(dir, 'source'),
      bare = join(run, 'git'),
      remote = join(dir, 'remote.git'),
      bin = join(dir, 'bin'),
      calls = join(dir, 'calls');
    const port = 4488,
      origin = 'http://127.0.0.1:' + port,
      repo = 'org/testing',
      pull = 7;
    let server;
    try {
      mkdirSync(src);
      mkdirSync(run, { recursive: true });
      mkdirSync(bin);
      const git = (...args) =>
        execFileSync('git', ['-C', src, ...args], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      git('init', '-b', 'main');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', '12345+test-user@users.noreply.github.com');
      writeFileSync(join(src, 'source.txt'), 'old\n');
      git('add', '.');
      git('commit', '-m', 'base');
      const head = git('rev-parse', 'HEAD');
      writeFileSync(join(src, 'source.txt'), 'partial\n');
      git('add', '.');
      git('commit', '-m', 'proposal');
      const commit = git('rev-parse', 'HEAD');
      git('clone', '--bare', src, bare);
      git('clone', '--bare', src, remote);
      execFileSync('git', ['--git-dir=' + remote, 'update-ref', 'refs/heads/pr', head]);
      const published = () =>
        execFileSync('git', ['--git-dir=' + remote, 'rev-parse', 'refs/heads/pr'], {
          encoding: 'utf8',
        }).trim();
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
 if [ "$6" = push ]; then
  [ "$8" = 'https://github.com/org/testing.git' ] || exit 99
  exec /usr/bin/git "$1" "$2" "$3" "$4" "$5" "$6" "$7" '${remote}' "$9"
 fi
 exec /usr/bin/git "$@"
 `,
        { mode: 0o700 },
      );
      const discussion = [
        {
          id: 42,
          user: { login: 'test-user' },
          body: 'Please fix pending behavior.',
          html_url: 'https://github.com/' + repo + '/pull/7#issuecomment-42',
        },
      ];
      const selected = selectFeedback({
        repo,
        n: pull,
        owner: 'test-user',
        threads: [],
        discussion,
        reviews: [],
      });
      assert.equal(selected.length, 1);
      const diff = execFileSync(
        'git',
        [
          '--git-dir=' + bare,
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
      const partial = partialReviewMetadata(
        'Some changes staged; blocked.',
        'CodeQL still unverified.',
        [{ key: selected[0].key, status: 'fixed', note: 'Agent reported a fix' }],
        selected,
      );
      const review = {
        repo,
        issue: null,
        pull,
        head,
        base: head,
        baseRef: 'main',
        target: 'pr',
        commit,
        reviewPaths: [],
        shots: [],
        partial,
        feedback: [{ key: selected[0].key, status: 'left-open', note: 'Reported change; unverified' }],
      };
      review.digest = diffDigest(review, diff);
      writeFileSync(
        join(dir, 'state.json'),
        JSON.stringify({
          demo: sample(),
          jobs: [{ repo, issue: null, pr: pull, id, state: 'needs-review', review }],
        }),
      );
      writeFileSync(
        join(bin, 'gh'),
        `#!/usr/bin/env node
const fs=require('fs'),args=process.argv.slice(2),out=x=>console.log(JSON.stringify(x));
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
if(args[1]==='graphql'){
 const q=args.find(x=>x.startsWith('query='))||'';
 if(q.includes('reviewThreads'))out({data:{repository:{pullRequest:{reviewThreads:{pageInfo:{hasNextPage:false},nodes:[]}}}}});
 else if(q.includes('pullRequest(number:'))out({data:{repository:{pullRequest:{state:'OPEN',isInMergeQueue:false,headRefName:'pr',headRefOid:${JSON.stringify(head)},baseRefName:'main',headRepository:{nameWithOwner:'org/testing'},commits:{nodes:[]}}}}});
 else process.exit(99);
}else if(args.includes('user'))out({id:12345,login:'test-user'});
else if(args.includes('repos/org/testing'))out({permissions:{push:true}});
else if(args.includes('repos/org/testing/branches/main'))out({commit:{sha:${JSON.stringify(head)}}});
else if(args.some(x=>x.startsWith('repos/org/testing/issues/7/comments?')))out([${JSON.stringify(discussion)}]);
else if(args.some(x=>x.startsWith('repos/org/testing/pulls/7/reviews?')))out([[]]);
else process.exit(99);
`,
        { mode: 0o700 },
      );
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
      await Promise.race([once(server.stdout, 'data'), sleep(1200)]);
      const { token } = await (await fetch(origin + '/api/config')).json();
      const post = (data) =>
        fetch(origin + '/api/review', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ id, ...data }),
        });
      const shown = await (await post({ choice: 'show' })).json();
      assert.ok(shown.partial);
      assert.equal(shown.digest, review.digest);
      assert.equal(shown.diff, diff);
      assert.match(shown.partial.evidence, /unverified/);
      const noAck = await post({ choice: 'approve', digest: shown.digest });
      assert.equal(noAck.status, 400);
      assert.match((await noAck.json()).error, /Confirm.*partial repair/);
      assert.equal(published(), head);
      assert.equal(
        (await post({ choice: 'approve', digest: 'wrong', acknowledgePartial: true })).status,
        400,
      );
      assert.equal(published(), head);
      const approved = await post({ choice: 'approve', digest: shown.digest, acknowledgePartial: true });
      assert.equal(approved.status, 200, await approved.clone().text());
      assert.match((await approved.json()).note, /partial repair.*unverified.*no feedback was resolved/);
      assert.equal(published(), commit);
      const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).jobs[0];
      assert.equal(state.partialPublished, true);
      assert.equal(state.state, 'complete');
      const entries = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
      assert.ok(
        !entries.some(
          (a) =>
            a[0] === 'pr' ||
            a.includes('POST') ||
            a.includes('PATCH') ||
            a.some((v) => v.includes('mutation(')),
        ),
      );
      assert.equal(
        entries.filter((a) =>
          a.some(
            (v) =>
              v.startsWith('query=') && v.includes('pullRequest(number:') && !v.includes('reviewThreads'),
          ),
        ).length,
        1,
        'No feedback publication/verification loop after the explicit push',
      );
    } finally {
      if (server) {
        server.kill('SIGTERM');
        await once(server, 'exit');
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test('a clean base merge is not a source repair even when it changes PR-head files', async (t) => {
  const { requireMeaningfulRepair } = await import('./worker.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'spectral-noop-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    cmd('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  const sha = async () => (await git('rev-parse', 'HEAD')).trim();
  await git('init', '-b', 'main');
  writeFileSync(join(dir, 'source.txt'), 'original\n');
  await git('add', '.');
  await git('commit', '-m', 'base');
  await git('switch', '-c', 'feature');
  writeFileSync(join(dir, 'feature.txt'), 'original feature\n');
  await git('add', '.');
  await git('commit', '-m', 'feature');
  const head = await sha();
  await git('switch', 'main');
  writeFileSync(join(dir, 'source.txt'), 'upstream change\n');
  await git('add', '.');
  await git('commit', '-m', 'upstream');
  const base = await sha();
  await git('switch', 'feature');
  await git('merge', '--no-edit', base);
  const merge = await sha();
  assert.notEqual((await git('diff', head, merge)).trim(), '');
  await assert.rejects(
    requireMeaningfulRepair(git, { head, base, commit: merge, repairMerge: true }),
    /No repair changes beyond/,
  );
  await assert.rejects(
    requireMeaningfulRepair(git, { head, base, commit: head, repairMerge: false }),
    /No repair changes beyond/,
  );
  writeFileSync(join(dir, 'feature.txt'), 'genuine repair\n');
  await git('add', '.');
  await git('commit', '-m', 'repair');
  await requireMeaningfulRepair(git, { head, base, commit: await sha(), repairMerge: true });
  // A conflict resolution remains meaningful, even if Git cannot calculate a clean baseline.
  await git('switch', '-c', 'conflict', head);
  writeFileSync(join(dir, 'source.txt'), 'conflicting feature change\n');
  await git('add', '.');
  await git('commit', '-m', 'conflicting feature');
  const conflictHead = await sha();
  await assert.rejects(git('merge', '--no-edit', base));
  writeFileSync(join(dir, 'source.txt'), 'resolved conflict\n');
  await git('add', '.');
  await git('commit', '-m', 'resolve');
  await requireMeaningfulRepair(git, { head: conflictHead, base, commit: await sha(), repairMerge: true });
});
