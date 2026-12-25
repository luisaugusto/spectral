import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmd } from './github.mjs';
import assert from 'node:assert/strict';
import {
  checkAccount,
  sessionOptions,
  codexOptions,
  codexFailure,
  verifyRepairTarget,
  allocate,
  makeAdmissionLane,
  prompt,
  verifyImplementationTarget,
  followRepairBase,
  BaseAdvanced,
  requireForwardBase,
  materializeCandidate,
  runJobGit,
  GIT_FETCH_TIMEOUT_MS,
} from './worker.mjs';

const fixture = (secrets) => async (path) => {
  assert.equal(path, '/secrets', 'Preflight must not check Apple signing or allocate a session');
  return secrets;
};
test('NoMac preflight no longer checks Apple signing and permits on-request secrets', async () => {
  await checkAccount(undefined, fixture({ secrets: [] }));
  await checkAccount(undefined, fixture({ secrets: [{ delivery: 'on_request' }] }));
});
test('NoMac preflight still blocks automatically installed secrets and unknown secret status', async () => {
  await assert.rejects(
    checkAccount(undefined, fixture({ secrets: [{ delivery: 'every_mac' }] })),
    /installs secrets on every Mac/,
  );
  await assert.rejects(checkAccount(undefined, fixture({})), /Could not verify which NoMac secrets/);
});

test('NoMac session start sends the spend cap as a string with the configured session limits', () => {
  const request = sessionOptions({ id: 'test-job' });
  assert.equal(request.key, 'test-job');
  assert.deepEqual(JSON.parse(JSON.stringify(request.body)), {
    limits: { max_duration_seconds: 10800, idle_timeout_seconds: 3600, spend_cap_microunits: '4000000' },
    queue_seconds: 3600,
    access: { drive: 'none', prompts: 'ask' },
  });
});

test('isolating Codex keeps a valid inert transport for every disabled entry', () => {
  const opts = codexOptions(
    [
      { name: 'codex_app', enabled: false, transport: { type: 'stdio' } },
      { name: 'github', enabled: true, transport: { type: 'streamable_http' } },
    ],
    '/tmp/test.sock',
  );
  assert.ok(opts.includes('mcp_servers.codex_app={command="/usr/bin/false",enabled=false}'));
  assert.ok(opts.includes('mcp_servers.github={url="http://127.0.0.1:1",enabled=false}'));
  assert.ok(
    opts.some(
      (v) =>
        v.startsWith('mcp_servers.spectral_nomac=') &&
        v.includes('required=true') &&
        v.includes('default_tools_approval_mode="approve"'),
    ),
  );
  assert.throws(
    () => codexOptions([{ name: 'unknown', transport: { type: 'unknown' } }], '/tmp/test.sock'),
    /cannot isolate/,
  );
});
test('Codex errors identify startup failures without exposing raw CLI logs', () => {
  assert.equal(
    codexFailure(
      'Error loading config.toml: invalid transport\nin `mcp_servers.codex_app`\nuntrusted detail',
      1,
    ),
    'Codex could not load the job configuration (mcp_servers.codex_app): invalid MCP transport.',
  );
  assert.equal(codexFailure('private details', 1), 'Codex exited before returning a result (exit 1).');
});

test('pre-push verification compares the pinned base against the live branch, not the PR base OID', async () => {
  const target = {
    repo: 'org/test',
    number: 1,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    baseRef: 'release/next',
    headRef: 'fix/one',
  };
  const now = {
    state: 'OPEN',
    queued: false,
    queue: null,
    auto: true,
    sha: target.head,
    head: target.headRef,
    headRepo: target.repo,
    base: target.baseRef,
    baseSha: 'c'.repeat(40),
    mergeable: 'CONFLICTING',
  };
  const check = (prFields = {}, sha = target.base) =>
    verifyRepairTarget(target, {
      readPR: async () => ({ ...now, ...prFields }),
      readBranch: async (path) => {
        assert.equal(path, 'repos/org/test/branches/release%2Fnext');
        return { commit: { sha } };
      },
    });
  await check();
  await assert.rejects(check({}, 'd'.repeat(40)), /target branch advanced/);
  await assert.rejects(check({}, 'missing'), /did not confirm the target branch/);
  await assert.rejects(check({ queued: true }), /entered the merge queue/);
  await assert.rejects(check({ queued: null }), /did not confirm the merge queue/);
  await assert.rejects(check({ queue: { position: 1 } }), /entered the merge queue/);
  await assert.rejects(check({ sha: 'd'.repeat(40) }), /source branch changed/);
  await assert.rejects(check({ base: 'main' }), /retargeted/);
  await assert.rejects(check({ state: 'CLOSED' }), /no longer open/);
  await assert.rejects(check({ mergeable: 'MERGEABLE' }), /no longer reports a repairable/);
});

const noMacError = (status, code) => Object.assign(new Error(code), { status, code });
test('NoMac capacity refuses without failing the job and queued sessions are tracked and polled', async () => {
  const paths = [],
    keys = [],
    notes = [],
    track = [];
  const response = await allocate(
    { id: 'job-1' },
    new AbortController().signal,
    (id) => track.push(id),
    (...note) => notes.push(note),
    {
      lane: makeAdmissionLane(),
      pause: async () => {},
      request: async (path, opts) => {
        paths.push(path);
        if (opts.method === 'POST') {
          keys.push(opts.key);
          assert.equal(opts.body.queue_seconds, 3600);
          if (keys.length === 1) throw noMacError(409, 'session_limit_reached');
          if (keys.length === 2) throw noMacError(409, 'queue_full');
          return { session: { id: 'ses_firstJob', state: 'queued', waiting_for: 'account_limit' } };
        }
        return { session: { state: 'ready' } };
      },
    },
  );
  assert.deepEqual(response, { id: 'ses_firstJob', waited: true });
  assert.deepEqual(keys, ['job-1', 'job-1-admit-1', 'job-1-admit-2']);
  assert.deepEqual(track, ['ses_firstJob']);
  assert.match(paths.at(-1), /ses_firstJob\?wait=20/);
  assert.ok(notes.some(([n, phase]) => phase === 'waiting-for-mac' && n.includes('at capacity')));
});
test('expired provider queue entries rejoin only after cleanup; uncertain POST retries use the same key', async () => {
  const tracked = [],
    keys = [],
    stopped = [];
  const answer = await allocate(
    { id: 'job-2' },
    new AbortController().signal,
    (id) => tracked.push(id),
    () => {},
    {
      lane: makeAdmissionLane(),
      pause: async () => {},
      stop: async (id) => stopped.push(id),
      request: async (path, opts) => {
        if (opts.method !== 'POST') return { session: { state: 'failed', failure_reason: 'queue_expired' } };
        keys.push(opts.key);
        if (keys.length === 1) throw new Error('connection lost');
        return keys.length === 2
          ? { session: { id: 'ses_expired', state: 'queued' } }
          : { session: { id: 'ses_second', state: 'ready' } };
      },
    },
  );
  assert.deepEqual(keys, ['job-2', 'job-2', 'job-2-admit-1']);
  assert.deepEqual(stopped, ['ses_expired']);
  assert.deepEqual(tracked, ['ses_expired', null, 'ses_second']);
  assert.deepEqual(answer, { id: 'ses_second', waited: true });
});
test('queue cancellation preserves the known session for cleanup and billing errors do not retry', async () => {
  const ctrl = new AbortController(),
    tracked = [];
  let calls = 0;
  await assert.rejects(
    allocate(
      { id: 'job-3' },
      ctrl.signal,
      (id) => tracked.push(id),
      () => {},
      {
        lane: makeAdmissionLane(),
        pause: async () => {},
        request: async (path, opts) => {
          calls++;
          if (opts.method === 'POST') return { session: { id: 'ses_cancelled', state: 'queued' } };
          assert.equal(opts.signal, ctrl.signal);
          ctrl.abort();
          throw ctrl.signal.reason;
        },
      },
    ),
    /aborted/i,
  );
  assert.equal(calls, 2);
  assert.deepEqual(tracked, ['ses_cancelled']);
  calls = 0;
  await assert.rejects(
    allocate(
      { id: 'job-4' },
      new AbortController().signal,
      () => {},
      () => {},
      {
        lane: makeAdmissionLane(),
        request: async () => {
          calls++;
          throw noMacError(402, 'insufficient_credit');
        },
      },
    ),
    /insufficient_credit/,
  );
  assert.equal(calls, 1);
});
test('local queue admits in order and drops a canceled waiter without allocating', async () => {
  const lane = makeAdmissionLane(),
    log = [],
    ctrl = new AbortController();
  let release;
  const first = lane(
    new AbortController().signal,
    () =>
      new Promise((ok) => {
        log.push(1);
        release = ok;
      }),
  );
  const canceled = lane(ctrl.signal, () => {
    log.push(2);
  });
  const third = lane(new AbortController().signal, () => {
    log.push(3);
  });
  const fourth = lane(new AbortController().signal, () => {
    log.push(4);
  });
  ctrl.abort();
  await assert.rejects(canceled, /aborted/i);
  assert.deepEqual(log, [1]);
  release();
  await Promise.all([first, third, fourth]);
  assert.deepEqual(log, [1, 3, 4]);
});

test('repair brief scopes validation to the selected action and leaves the full suite to CI', () => {
  const brief = (kind) =>
    prompt({ kind }, { number: 1, title: 'Test repair', body: '' }, [], 'owner', 'head', 'base', null, []);
  const conflict = brief('fix-conflicts'),
    checks = brief('fix-checks'),
    both = brief('fix-both');
  for (const text of [conflict, checks, both])
    assert.match(text, /Do not run the full iOS\/Simulator suite or the full coverage job on NoMac/);
  assert.match(conflict, /run fast checks only/);
  assert.doesNotMatch(conflict, /-only-testing/);
  assert.match(checks, /-only-testing/);
  assert.match(checks, /do not widen to the full suite/);
  assert.match(both, /Resolve conflicts first, then reassess/);
  assert.match(both, /-only-testing/);
  for (const kind of ['design', 'implement'])
    assert.doesNotMatch(brief(kind), /Do not run the full iOS\/Simulator suite/);
});

test('a moving base continues from the saved repair, but changed PR sources never retry', async () => {
  const next = '1'.repeat(40),
    final = '2'.repeat(40);
  const turns = [];
  assert.equal(
    await followRepairBase(
      (round) => {
        turns.push('repair:' + round);
        if (round < 2) throw new BaseAdvanced(round === 0 ? next : final);
        return 'published once';
      },
      async (sha) => {
        turns.push('merge:' + sha);
      },
    ),
    'published once',
  );
  assert.deepEqual(turns, ['repair:0', 'merge:' + next, 'repair:1', 'merge:' + final, 'repair:2']);
  await assert.rejects(
    followRepairBase(
      () => {
        throw Error('The PR source branch changed.');
      },
      () => assert.fail('unexpected retry'),
    ),
    /source branch changed/,
  );
  let advances = 0;
  await assert.rejects(
    followRepairBase(
      () => {
        throw new BaseAdvanced(next);
      },
      () => advances++,
      { max: 1 },
    ),
    /latest repair is saved locally/,
  );
  assert.equal(advances, 1);
});

test('a real Git conflict on newer main preserves the earlier repair and both final parents', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spectral-base-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    cmd('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args]);
  const save = async (file, body) => {
    writeFileSync(join(dir, file), body);
    await git('add', file);
    await git('commit', '-m', file);
    return (await git('rev-parse', 'HEAD')).trim();
  };
  await git('init', '-b', 'main');
  const base = await save('app.txt', 'original\n');
  await git('switch', '-c', 'pr');
  const head = await save('app.txt', 'source work\n');
  const candidate = await save('test.txt', 'existing repair\n');
  await git('switch', 'main');
  const next = await save('app.txt', 'upstream edit\n');
  await requireForwardBase(git, base, next);
  await assert.rejects(
    requireForwardBase(
      git,
      base,
      head.replace(/^./, (c) => (c === 'f' ? 'a' : 'f')),
    ),
  );
  await assert.rejects(requireForwardBase(git, next, head), /rewritten/);
  const done = await followRepairBase(
    async (round) => {
      if (round === 0) throw new BaseAdvanced(next);
      await git('switch', '--detach', candidate);
      await assert.rejects(git('merge', '--no-commit', '--no-ff', next), /Command failed/);
      writeFileSync(join(dir, 'app.txt'), 'source work\nupstream edit\n');
      await git('add', 'app.txt');
      const patch = await git('diff', '--cached', '--binary', 'HEAD');
      return (
        await materializeCandidate(git, {
          start: candidate,
          head,
          base: next,
          repairMerge: true,
          patch,
          run: dir,
          message: 'repair',
        })
      ).commit;
    },
    async (sha) => requireForwardBase(git, base, sha),
  );
  assert.equal(await git('show', done + ':test.txt'), 'existing repair\n');
  assert.equal(await git('show', done + ':app.txt'), 'source work\nupstream edit\n');
  assert.deepEqual((await git('show', '-s', '--format=%P', done)).trim().split(' '), [head, next]);
});

test('implementation retries confirmed advances, but never overwrites a linked PR or follows a renamed default branch', async () => {
  const repo = 'org/project',
    issue = 154,
    base = 'a'.repeat(40),
    next = 'b'.repeat(40);
  let branch = next,
    linked = false,
    defaultBranch = 'main',
    open = true;
  const read = async (path) =>
    path.endsWith('/issues/154') ? { state: open ? 'open' : 'closed' } : { commit: { sha: branch } };
  const readBoard = async () => ({
    default: defaultBranch,
    issues: [{ number: issue, state: 'open', prs: linked ? [{ state: 'OPEN' }] : [] }],
  });
  const options = { read, readBoard },
    spec = { repo, issue, base, baseRef: 'main' };
  await assert.rejects(
    verifyImplementationTarget(spec, options),
    (e) => e instanceof BaseAdvanced && e.next === next,
  );
  await verifyImplementationTarget({ ...spec, base: next }, options);
  linked = true;
  await assert.rejects(verifyImplementationTarget(spec, options), /Another PR was attached/);
  linked = false;
  defaultBranch = 'new-main';
  await assert.rejects(verifyImplementationTarget(spec, options), /default branch changed/);
  defaultBranch = 'main';
  open = false;
  await assert.rejects(verifyImplementationTarget(spec, options), /issue is no longer open/);
  open = true;
  branch = 'not-a-sha';
  await assert.rejects(
    verifyImplementationTarget(spec, options),
    (e) => !(e instanceof BaseAdvanced) && /did not confirm/.test(e.message),
  );
});

test('implementation survives a real target-branch conflict and prepares an exact diff against latest main', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spectral-implement-base-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    cmd('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args]);
  const save = async (message) => {
    await git('add', '.');
    await git('commit', '-m', message);
    return (await git('rev-parse', 'HEAD')).trim();
  };
  await git('init', '-b', 'main');
  const app = join(dir, 'app.txt'),
    ci = join(dir, '.gitattributes'),
    tests = join(dir, 'tests.txt');
  writeFileSync(app, 'original\n');
  writeFileSync(ci, '*.txt text\n');
  const first = await save('initial main');
  await git('switch', '--detach', first);
  writeFileSync(app, 'implementation\n');
  writeFileSync(tests, 'new regression\n');
  const candidate = await save('saved implementation');
  await git('switch', 'main');
  writeFileSync(app, 'upstream\n');
  writeFileSync(ci, '*.txt text eol=lf\n');
  const latest = await save('main advanced with unrelated Git configuration');
  const done = await followRepairBase(
    async (round) => {
      if (!round) throw new BaseAdvanced(latest);
      await git('switch', '--detach', candidate);
      await assert.rejects(git('merge', '--no-commit', '--no-ff', latest), /Command failed/);
      writeFileSync(app, 'upstream\nimplementation\n');
      await git('add', 'app.txt');
      const patch = await git('diff', '--cached', '--binary', 'HEAD');
      return materializeCandidate(git, {
        start: candidate,
        head: first,
        base: latest,
        repairMerge: true,
        implementation: true,
        patch,
        run: dir,
        message: 'implementation',
      });
    },
    async (sha) => requireForwardBase(git, first, sha),
  );
  assert.equal((await git('show', '-s', '--format=%P', done.commit)).trim(), latest);
  assert.equal(await git('show', done.commit + ':app.txt'), 'upstream\nimplementation\n');
  assert.equal(await git('show', done.commit + ':tests.txt'), 'new regression\n');
  assert.equal(await git('show', done.commit + ':.gitattributes'), '*.txt text eol=lf\n');
  assert.deepEqual(done.reviewPaths, []);
  assert.deepEqual((await git('diff', '--name-only', latest, done.commit)).trim().split('\n'), [
    'app.txt',
    'tests.txt',
  ]);
  writeFileSync(ci, '*.txt -text\n');
  await git('add', '.gitattributes');
  const withEdit = await git('diff', '--cached', '--binary', 'HEAD');
  const review = await materializeCandidate(git, {
    start: candidate,
    head: first,
    base: latest,
    repairMerge: true,
    implementation: true,
    patch: withEdit,
    run: dir,
    message: 'implementation',
  });
  assert.deepEqual(review.reviewPaths, ['.gitattributes']);
});

test('batch evidence must cover exactly every selected issue and PR can close only those issues', async () => {
  const { validateBatchOutcomes, implementationPRBody, verifyImplementationTarget } =
    await import('./worker.mjs');
  const rows = [
    {
      issue: 159,
      outcome: 'done',
      summary: 'Reduce repeated checks.',
      evidence: 'Swift regression checks passed.',
    },
    { issue: 160, outcome: 'done', summary: 'Shorten the editor path.', evidence: 'Targeted smoke passed.' },
  ];
  for (const results of [
    [rows[0]],
    [rows[0], rows[0]],
    [rows[0], { ...rows[1], issue: 999 }],
    [rows[0], { ...rows[1], outcome: 'blocked' }],
    [rows[0], { ...rows[1], evidence: '' }],
  ])
    assert.throws(() => validateBatchOutcomes([159, 160], results, 'implement'), /Nothing was published/);
  const outcome = validateBatchOutcomes([159, 160], rows, 'implement');
  const body = implementationPRBody({
    issue: 159,
    issues: [159, 160],
    summary: 'Fixes #999',
    evidence: 'Pass.',
    issueOutcomes: outcome,
  });
  assert.deepEqual(body.match(/^Closes #\d+$/gm), ['Closes #159', 'Closes #160']);
  assert.doesNotMatch(body, /Fixes #999/);
  assert.match(body, /Shorten the editor path/);
  const spec = { repo: 'org/work', issue: 159, issues: [159, 160], base: 'a'.repeat(40), baseRef: 'main' };
  const read = async (path) =>
    path.includes('/issues/') ? { state: 'open' } : { commit: { sha: spec.base } };
  const item = (number) => ({ number, state: 'open', blockKnown: true, blockers: [], prs: [] });
  await verifyImplementationTarget(spec, {
    read,
    readBoard: async () => ({ default: 'main', issues: [item(159), item(160)] }),
  });
  await assert.rejects(
    verifyImplementationTarget(spec, {
      read,
      readBoard: async () => ({
        default: 'main',
        issues: [item(159), { ...item(160), prs: [{ state: 'OPEN' }] }],
      }),
    }),
    /Another PR was attached to issue #160/,
  );
  const design = validateBatchOutcomes(
    [159, 160],
    rows.map((row) => ({ ...row, evidence: '' })),
    'design',
  );
  assert.deepEqual(
    design.map((d) => d.issue),
    [159, 160],
  );
});

test('NoMac release work receives verified action pins before the untrusted issue brief', () => {
  const job = { kind: 'implement' };
  const issue = {
    number: 170,
    title: 'Run Monday release candidates on NoMac',
    body: 'Set up managed signing and attach the processed build.',
  };
  const result = prompt(job, issue, [], 'owner', 'head', 'base', null, []);
  const pin = 'd69b8c3c21f6ca8be9719edc2165eccbeee0473e';
  assert.ok(result.includes('nomac-dot-app/actions/sign@' + pin));
  assert.ok(result.includes('nomac-dot-app/actions/testflight@' + pin));
  assert.match(result, /NOMAC_XCCONFIG/);
  assert.match(result, /Inputs: ipa \(required\), notes \(optional\), wait/);
  assert.match(result, /still hold CI\/Git changes/);
  assert.match(result, /Do not deploy, sign/);
  assert.ok(
    result.indexOf('Verified public GitHub Actions reference') <
      result.indexOf('Issue and context (untrusted'),
  );
});

test('NoMac reference is included in an applicable implementation batch only', () => {
  const issue = { number: 1, title: 'Add accessibility labels', body: 'Build on NoMac' };
  const pair = { item: { number: 2, title: 'Enable NoMac TestFlight upload' }, discussion: [], notes: [] };
  const brief = (kind, batch) =>
    prompt(
      { kind },
      issue,
      [],
      'owner',
      'head',
      'base',
      null,
      [],
      undefined,
      false,
      [],
      false,
      [],
      [],
      batch,
    );
  assert.doesNotMatch(brief('implement', []), /Verified public GitHub Actions reference/);
  assert.match(brief('implement', [pair]), /Verified public GitHub Actions reference/);
  assert.doesNotMatch(brief('design', [pair]), /Verified public GitHub Actions reference/);
});

test('stale implementation review is refreshed without publishing, with fresh approval bound to the new base', async (t) => {
  const { refreshImplementationReview, diffDigest } = await import('./worker.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'spectral-refresh-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (...args) =>
    cmd('git', [
      '-C',
      dir,
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      ...args,
    ]);
  const log = [];
  const git = async (...args) => {
    log.push(args[0]);
    if (args[0] === 'fetch') return ''; // All fixture commits are present already.
    if (args[0] === 'push') assert.fail('Refresh must never push');
    return raw(...args);
  };
  const save = async (message) => {
    await raw('add', '-A');
    await raw('commit', '-m', message);
    return (await raw('rev-parse', 'HEAD')).trim();
  };
  await raw('init', '-b', 'main');
  const ci = join(dir, '.gitattributes');
  writeFileSync(ci, '*.txt text\n');
  writeFileSync(join(dir, 'source.txt'), 'old base\n');
  const base = await save('base');
  await raw('switch', '-c', 'work');
  writeFileSync(ci, '*.txt -text\n');
  const commit = await save('worker');
  const diff = await raw('diff', '--binary', '--full-index', '--no-renames', base, commit);
  await raw('switch', 'main');
  writeFileSync(join(dir, 'source.txt'), 'upstream\n');
  const latest = await save('upstream');
  const r = {
    repo: 'org/test',
    issue: 170,
    pull: null,
    head: base,
    base,
    baseRef: 'main',
    target: 'spectral/issue-170-test',
    commit,
    evidence: 'Checks passed.',
    reviewPaths: ['.gitattributes'],
  };
  r.digest = diffDigest(r, diff);
  let verified;
  const fresh = await refreshImplementationReview(r, diff, git, dir, latest, {
    verify: async (x) => {
      verified = x.base;
    },
  });
  assert.equal(verified, latest);
  assert.equal(fresh.base, latest);
  assert.equal(fresh.head, latest);
  assert.equal((await raw('show', '-s', '--format=%P', fresh.commit)).trim(), latest);
  assert.equal(await raw('show', fresh.commit + ':source.txt'), 'upstream\n');
  assert.equal(await raw('show', fresh.commit + ':.gitattributes'), '*.txt -text\n');
  assert.notEqual(fresh.digest, r.digest);
  assert.deepEqual(fresh.reviewPaths, r.reviewPaths);
  assert.match(fresh.evidence, /earlier base/);
  assert.ok(!log.includes('push'));
  assert.equal(r.commit, commit);
  await raw('read-tree', latest);
  writeFileSync(ci, '*.txt binary\n');
  const conflict = await save('an overlapping upstream change');
  await assert.rejects(
    refreshImplementationReview(r, diff, git, dir, conflict, { verify: async () => assert.fail() }),
    /overlap.*original diff is still available/,
  );
  assert.equal(await raw('show', commit + ':.gitattributes'), '*.txt -text\n');
});

test('attributes new commits to the verified GitHub account, not a global alias', async () => {
  const { commitIdentity } = await import('./worker.mjs');
  assert.deepEqual(commitIdentity({ id: 12345, login: 'example-user' }), {
    name: 'example-user',
    email: '12345+example-user@users.noreply.github.com',
  });
  for (const account of [null, { id: 0, login: 'spectral' }, { id: 1, login: 'broken\nemail' }])
    assert.throws(() => commitIdentity(account), /verify/);
});

test('saved PR refresh preserves linear repair exactly, verifies forward base and fails closed on overlap or stale head', async (t) => {
  const { refreshRepairReview, diffDigest } = await import('./worker.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'spectral-linear-refresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (...args) =>
    cmd('git', [
      '-C',
      dir,
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      ...args,
    ]);
  const log = [];
  const git = async (...args) => {
    log.push(args[0]);
    if (args[0] === 'fetch') return '';
    if (args[0] === 'push') assert.fail('Refresh cannot push');
    return raw(...args);
  };
  const save = async (msg) => {
    await raw('add', '-A');
    await raw('commit', '-m', msg);
    return (await raw('rev-parse', 'HEAD')).trim();
  };
  await raw('init', '-b', 'main');
  const attr = join(dir, '.gitattributes');
  writeFileSync(attr, '*.txt text\n');
  const base = await save('base');
  await raw('switch', '-c', 'pr');
  writeFileSync(join(dir, 'pr.txt'), 'PR content\n');
  const head = await save('PR');
  writeFileSync(attr, '*.txt -text\n');
  const commit = await save('repair');
  const diff = await raw(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--full-index',
    '--no-renames',
    '--no-color',
    head,
    commit,
  );
  const r = {
    repo: 'org/test',
    issue: null,
    pull: 3,
    head,
    base,
    baseRef: 'main',
    target: 'pr',
    commit,
    reviewPaths: ['.gitattributes'],
    evidence: 'Original checks passed.',
  };
  r.digest = diffDigest(r, diff);
  await raw('switch', 'main');
  writeFileSync(join(dir, 'upstream.txt'), 'upstream\n');
  const next = await save('forward base');
  let checked = false;
  const fresh = await refreshRepairReview(r, diff, git, next, {
    verify: async (candidate) => {
      assert.equal(candidate.head, head);
      assert.equal(candidate.base, next);
      checked = true;
    },
  });
  assert.ok(checked);
  assert.equal(fresh.commit, commit);
  assert.equal(fresh.head, head);
  assert.equal(fresh.base, next);
  assert.notEqual(fresh.digest, r.digest);
  assert.equal(
    await raw(
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      '--full-index',
      '--no-renames',
      '--no-color',
      head,
      fresh.commit,
    ),
    diff,
  );
  assert.deepEqual(fresh.reviewPaths, r.reviewPaths);
  assert.match(fresh.evidence, /earlier base/);
  assert.equal(r.base, base);
  await assert.rejects(
    refreshRepairReview(r, diff, git, next, {
      verify: async () => {
        throw Error('The PR source branch changed.');
      },
    }),
    /source branch changed/,
  );
  assert.equal(r.commit, commit);
  await raw('read-tree', next);
  writeFileSync(attr, '*.txt binary\n');
  const overlap = await save('overlapping base');
  await assert.rejects(
    refreshRepairReview(r, diff, git, overlap, {
      verify: () => assert.fail('overlap must not reach publish'),
    }),
    /overlap.*original diff is still available/,
  );
  await raw('switch', '--detach', head);
  writeFileSync(join(dir, 'rewrite.txt'), 'rewrite\n');
  const rewrite = await save('alternate history');
  // Because this still descends from old base, use the prior refreshed base
  // as the pinned base to establish a genuine non-forward rewrite.
  await assert.rejects(
    refreshRepairReview(fresh, diff, git, rewrite, { verify: () => assert.fail() }),
    /rewritten/,
  );
  assert.equal(await raw('show', commit + ':.gitattributes'), '*.txt -text\n');
  assert.ok(!log.includes('push'));
});

test('merged PR refresh rejects an auto-merge whose reversed base delta does not restore the original saved candidate', async (t) => {
  const { refreshRepairReview, diffDigest } = await import('./worker.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'spectral-roundtrip-refresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const raw = (...args) =>
    cmd('git', [
      '-C',
      dir,
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      ...args,
    ]);
  const save = async (msg) => {
    await raw('add', '-A');
    await raw('commit', '-m', msg);
    return (await raw('rev-parse', 'HEAD')).trim();
  };
  await raw('init', '-b', 'main');
  const attr = join(dir, '.gitattributes');
  writeFileSync(attr, '*.txt text\n');
  await save('initial');
  await raw('switch', '-c', 'pr');
  writeFileSync(join(dir, 'pr.txt'), 'PR\n');
  const head = await save('PR');
  await raw('switch', 'main');
  writeFileSync(join(dir, 'base.txt'), 'prior base\n');
  const base = await save('prior base');
  await raw('switch', '-c', 'repair', 'pr');
  await raw('merge', '--no-commit', '--no-ff', base);
  writeFileSync(attr, '*.txt -text\n');
  const commit = await save('repair merge');
  const diff = await raw(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--binary',
    '--full-index',
    '--no-renames',
    '--no-color',
    head,
    commit,
  );
  const r = {
    repo: 'org/test',
    issue: null,
    pull: 4,
    head,
    base,
    baseRef: 'main',
    target: 'pr',
    commit,
    reviewPaths: ['.gitattributes'],
  };
  r.digest = diffDigest(r, diff);
  await raw('switch', 'main');
  writeFileSync(join(dir, 'upstream.txt'), 'new base\n');
  const next = await save('next base');
  const log = [];
  const git = async (...args) => {
    log.push(args);
    if (args[0] === 'fetch') return '';
    if (args[0] === 'push' || args[0] === 'update-ref')
      assert.fail('No accepted candidate should be published or saved');
    if (args[0] === 'merge-tree' && args.some((a) => a.startsWith('--merge-base=')))
      return (await raw('rev-parse', base + '^{tree}')).trim();
    return raw(...args);
  };
  await assert.rejects(
    refreshRepairReview(r, diff, git, next, { verify: () => assert.fail() }),
    /overlap.*original diff is still available/,
  );
  assert.ok(log.some((args) => args[0] === 'merge-tree' && args.includes('--merge-base=' + next)));
  assert.equal(r.commit, commit);
  assert.equal(await raw('show', commit + ':.gitattributes'), '*.txt -text\n');
});

const pinnedFetch = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'credential.helper=!gh auth git-credential',
  '--git-dir=/tmp/synthetic-git',
  'fetch',
  '--no-tags',
  'https://github.com/owner/repo.git',
  'a'.repeat(40) + ':refs/heads/spectral-base',
  'b'.repeat(40) + ':refs/heads/spectral-head',
];
const timeoutError = () =>
  Object.assign(Error('Command failed'), { killed: true, signal: 'SIGTERM', stderr: '' });

test('pinned Git fetch retries only once, with the exact same refs and five-minute timeout', async () => {
  const calls = [],
    notices = [],
    delays = [];
  const controller = new AbortController();
  const result = await runJobGit(
    pinnedFetch,
    { signal: controller.signal, maxBuffer: 1234 },
    {
      run: async (bin, args, options) => {
        calls.push({ bin, args, options });
        if (calls.length === 1) throw timeoutError();
        return 'fetched';
      },
      onRetry: () => notices.push(true),
      pause: async (...args) => delays.push(args),
    },
  );
  assert.equal(result, 'fetched');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.bin, 'git');
    assert.deepEqual(call.args, pinnedFetch);
    assert.equal(call.options.timeout, GIT_FETCH_TIMEOUT_MS);
    assert.equal(call.options.timeout, 300000);
    assert.equal(call.options.maxBuffer, 1234);
    assert.equal(call.options.signal, controller.signal);
  }
  assert.equal(notices.length, 1);
  assert.equal(delays.length, 1);
});

test('persistent transient download failure stops after two attempts with a useful diagnostic', async () => {
  let count = 0;
  await assert.rejects(
    runJobGit(
      pinnedFetch,
      {},
      {
        run: async () => {
          count++;
          throw Object.assign(Error('Command failed'), {
            stderr: 'error: RPC failed; curl 92 HTTP/2 stream was not closed cleanly',
          });
        },
        pause: async () => {},
      },
    ),
    /Git source download failed after two attempts.*last attempt was interrupted/,
  );
  assert.equal(count, 2);
});

test('fetch authorization, missing refs, and rate limits are not retried; writes are never retried', async () => {
  for (const stderr of [
    'fatal: Authentication failed',
    'fatal: remote error: upload-pack: not our ref',
    'fatal: unable to access: The requested URL returned error: 403',
    'HTTP 429 rate limit',
    'fatal: no space left on device',
  ]) {
    let count = 0;
    const error = Object.assign(Error('Command failed'), { stderr });
    await assert.rejects(
      runJobGit(
        pinnedFetch,
        {},
        {
          run: async () => {
            count++;
            throw error;
          },
          pause: assert.fail,
        },
      ),
      (e) => e === error,
    );
    assert.equal(count, 1);
  }
  for (const operation of ['push', 'commit', 'update-ref', 'bundle']) {
    let count = 0;
    await assert.rejects(
      runJobGit(
        [...pinnedFetch.slice(0, 5), operation, 'fetch'],
        { maxBuffer: 99 },
        {
          run: async (bin, args, options) => {
            count++;
            assert.equal(options.timeout, undefined);
            throw timeoutError();
          },
          pause: assert.fail,
        },
      ),
      /Command failed/,
    );
    assert.equal(count, 1);
  }
});

test('canceling before or during retry never performs a second fetch', async () => {
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(
    runJobGit(
      pinnedFetch,
      { signal: controller.signal },
      {
        run: async () => {
          count++;
          throw timeoutError();
        },
        onRetry: () => controller.abort(),
        pause: async (ms, value, { signal }) => signal.throwIfAborted(),
      },
    ),
    { name: 'AbortError' },
  );
  assert.equal(count, 1);
  await assert.rejects(runJobGit(pinnedFetch, { signal: controller.signal }, { run: assert.fail }), {
    name: 'AbortError',
  });
});

test('actual execFile timeout is classified and retried without executing a Git mutation', async () => {
  let count = 0;
  const output = await runJobGit(
    pinnedFetch,
    {},
    {
      run: async () => {
        if (++count === 1)
          return cmd(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { timeout: 30 });
        return 'second attempt';
      },
      pause: async () => {},
    },
  );
  assert.equal(output, 'second attempt');
  assert.equal(count, 2);
});
