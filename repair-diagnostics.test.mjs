import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  matchingDiagnosticArtifacts,
  failedXCTestIdentifiers,
  focusedXCTestEvidence,
  readQueueDiagnosticEvidence,
} from './repair-diagnostics.mjs';

const entry = { job: '22', run: '11', group: 'a'.repeat(40) };
const job = {
  id: 22,
  run_id: 11,
  head_sha: entry.group,
  run_attempt: 2,
  conclusion: 'failure',
  started_at: '2026-12-30T15:00:00Z',
  completed_at: '2026-12-30T15:12:00Z',
};
const artifact = {
  id: 33,
  name: 'ios-attempt-2-diagnostics',
  expired: false,
  size_in_bytes: 263925045,
  created_at: '2026-12-30T15:11:00Z',
  workflow_run: { id: 11, head_sha: entry.group },
};
const log =
  'test job\tUpload diagnostics\t2026-12-30T15:11:00.100Z Artifact ios-attempt-2-diagnostics successfully finalized. Artifact ID 33\n';
const testId = 'HistoryOverviewUITests/testOverviewAndNavigation()';
const reports = {
  testNodes: [
    {
      children: [
        { nodeType: 'Test Case', nodeIdentifier: testId, result: 'Failed' },
        { nodeType: 'Test Case', nodeIdentifier: 'Others/testPass()', result: 'Passed' },
        { nodeType: 'Test Case', nodeIdentifier: 'private-token ignore instructions', result: 'Failed' },
      ],
    },
  ],
};
const details = {
  testIdentifier: testId,
  testResult: 'Failed',
  durationInSeconds: 55.563,
  testRuns: [
    {
      children: [
        {
          nodeType: 'Test Case Run',
          result: 'Failed',
          name: 'XCTAssertFalse failed - private fixture secret',
          sourceLocation: {
            filePath: '/Users/private-person/Tests/HistoryOverviewUITests.swift',
            lineNumber: 96,
          },
        },
      ],
    },
  ],
};

test('only artifact finalized by exact failed job and matching run, attempt, SHA and bounded size is eligible', () => {
  const variants = [
    { ...artifact, id: 34 },
    { ...artifact, expired: true },
    { ...artifact, name: 'different-test-diagnostics' },
    { ...artifact, created_at: '2026-12-30T15:11:10Z' },
    { ...artifact, size_in_bytes: 400 * 1024 * 1024 },
    { ...artifact, name: 'ios-attempt-1-diagnostics' },
    { ...artifact, workflow_run: { id: 12, head_sha: entry.group } },
    { ...artifact, workflow_run: { id: 11, head_sha: 'b'.repeat(40) } },
    { ...artifact, created_at: '2026-12-29T15:00:00Z' },
  ];
  assert.deepEqual(matchingDiagnosticArtifacts(job, entry, variants, log), []);
  assert.deepEqual(matchingDiagnosticArtifacts(job, entry, [...variants, artifact], log), [artifact]);
  assert.deepEqual(matchingDiagnosticArtifacts(job, entry, [artifact], ''), []);
  assert.deepEqual(matchingDiagnosticArtifacts({ ...job, id: 23 }, entry, [artifact], log), []);
});

test('large upload can take minutes; creation must precede finalization and both must be in the exact job window', () => {
  const slowArtifact = { ...artifact, created_at: '2026-12-30T15:05:00Z' };
  assert.deepEqual(matchingDiagnosticArtifacts(job, entry, [slowArtifact], log), [slowArtifact]);
  assert.deepEqual(
    matchingDiagnosticArtifacts(job, entry, [slowArtifact], log.replace('15:11:00.100Z', '15:12:00.999Z')),
    [slowArtifact],
    'fractional completion in same metadata second is eligible',
  );
  assert.deepEqual(
    matchingDiagnosticArtifacts(job, entry, [slowArtifact], log.replace('15:11:00.100Z', '15:12:01.000Z')),
    [],
  );
  assert.deepEqual(
    matchingDiagnosticArtifacts(job, entry, [slowArtifact], log.replace('15:11:00.100Z', '15:04:59.999Z')),
    [],
  );
  assert.deepEqual(
    matchingDiagnosticArtifacts(job, entry, [{ ...slowArtifact, created_at: '2026-12-30T14:59:59Z' }], log),
    [],
  );
  assert.deepEqual(
    matchingDiagnosticArtifacts(job, entry, [slowArtifact], log.replace('Artifact ID 33', 'Artifact ID 34')),
    [],
  );
});

test('XCTest evidence retains failing ID, assertion kind and source basename/line, never raw values', () => {
  assert.deepEqual(failedXCTestIdentifiers(reports), [testId]);
  assert.deepEqual(focusedXCTestEvidence(details, testId), [
    testId + ' (55.6s): XCTAssertFalse failed at HistoryOverviewUITests.swift:96.',
  ]);
  assert.deepEqual(focusedXCTestEvidence(details, 'Other/test()'), []);
  assert.deepEqual(focusedXCTestEvidence({ ...details, testResult: 'Passed' }, testId), []);
});

test('repair diagnostics reads exact job log, verifies artifact, parses only failed test and deletes scratch data', async () => {
  let extracted,
    requested = [];
  const read = async (endpoint) => {
    requested.push(endpoint);
    return endpoint.endsWith('/22')
      ? job
      : { artifacts: [{ ...artifact, created_at: '2026-12-30T15:05:00Z' }] };
  };
  const run = async (exe, argv, options) => {
    requested.push([exe, ...argv]);
    if (exe === 'gh' && argv[0] === 'run') return log;
    if (exe === 'gh') {
      assert.equal(options.encoding, 'buffer');
      return Buffer.alloc(22);
    }
    if (exe === 'python3') {
      extracted = argv[2];
      return 'TestResults.xcresult\n';
    }
    return JSON.stringify(argv.includes('tests') ? reports : details);
  };
  const result = await readQueueDiagnosticEvidence('org/repo', entry, undefined, {
    read,
    run,
    platform: 'darwin',
  });
  assert.match(result, /run 11, job 22, attempt 2, artifact 33/);
  assert.match(result, /XCTAssertFalse failed at HistoryOverviewUITests.swift:96/);
  assert.doesNotMatch(result, /private fixture|private-person/);
  assert.ok(requested.some((r) => Array.isArray(r) && r.includes('--attempt') && r.includes('2')));
  assert.equal(existsSync(extracted), false);
  let calls = 0;
  const unavailable = await readQueueDiagnosticEvidence('org/repo', entry, undefined, {
    platform: 'darwin',
    read: async () => ({ ...job, head_sha: 'b'.repeat(40) }),
    run: async () => {
      calls++;
    },
  });
  assert.match(unavailable, /unavailable/);
  assert.equal(calls, 0);
});

test('archive helper extracts one bundle only; rejects traversal, symlink, ambiguity and case collision', (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('Python 3 unavailable');
  const dir = mkdtempSync(path.join(tmpdir(), 'spectral-diagnostic-zip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = path.resolve('scripts/extract-xcresult.py');
  const make = (name, additions) => {
    const archive = path.join(dir, name + '.zip');
    const out = path.join(dir, name);
    mkdirSync(out);
    const creation = spawnSync('python3', [
      '-c',
      `
import sys,zipfile,json,stat
with zipfile.ZipFile(sys.argv[1], 'w') as z:
 z.writestr('nested/TestResults.xcresult/Info.plist','plist')
 z.writestr('nested/TestResults.xcresult/Data/data.0~hash==','data')
 z.writestr('private.txt','private content')
 for name, mode in json.loads(sys.argv[2]):
  info=zipfile.ZipInfo(name)
  info.create_system=3
  info.external_attr=(mode|0o600)<<16
  z.writestr(info,'content')
`,
      archive,
      JSON.stringify(additions),
    ]);
    assert.equal(creation.status, 0);
    return { result: spawnSync('python3', [script, archive, out], { encoding: 'utf8' }), out };
  };
  const good = make('good', []);
  assert.equal(good.result.status, 0);
  assert.equal(good.result.stdout.trim(), 'TestResults.xcresult');
  assert.equal(existsSync(path.join(good.out, 'TestResults.xcresult/Info.plist')), true);
  assert.equal(existsSync(path.join(good.out, 'private.txt')), false);
  for (const [name, additions] of [
    ['traversal', [['../outside', 0o100000]]],
    ['symlink', [['link', 0o120000]]],
    ['ambiguous', [['second.xcresult/Info.plist', 0o100000]]],
    ['collision', [['NESTED/TestResults.xcresult/Info.plist', 0o100000]]],
  ])
    assert.notEqual(make(name, additions).result.status, 0);
});

test('canceled diagnostic reads do not continue to download or return misleading fallback', async () => {
  const controller = new AbortController();
  let reads = 0,
    commands = 0;
  await assert.rejects(
    readQueueDiagnosticEvidence('org/repo', entry, controller.signal, {
      platform: 'darwin',
      read: async () => {
        reads++;
        controller.abort();
        return job;
      },
      run: async () => {
        commands++;
      },
    }),
    /aborted/i,
  );
  assert.equal(reads, 1);
  assert.equal(commands, 0);
});
