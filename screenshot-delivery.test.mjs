import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createImplementationPR,
  publishScreenshots,
  issueScreenshots,
  MAX_SCREENSHOT_BYTES,
  PNG_HEADER,
} from './screenshot-delivery.mjs';

const png = Buffer.concat([PNG_HEADER, Buffer.from('simulator fixture')]);
function fixture(t) {
  const run = mkdtempSync(path.join(tmpdir(), 'spectral-shots-'));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  writeFileSync(path.join(run, 'set-main.png'), png);
  return { repo: 'owner/repo', number: 42, target: 'pr', run };
}

test('attaches declared UI screenshots to the exact PR via GitHub CLI', async (t) => {
  const input = fixture(t),
    calls = [];
  const note = await publishScreenshots(
    { ...input, shots: ['set-main.png', 'set-main.png'], commit: 'a'.repeat(40) },
    async (...args) => calls.push(args),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 6), ['pr', 'comment', '42', '-R', 'owner/repo', '--body']);
  assert.match(calls[0][6], /a{40}/);
  assert.deepEqual(calls[0].slice(7), ['--attach', path.join(input.run, 'set-main.png') + '#set main']);
  assert.match(note, /Posted 1 UI screenshot/);
});

test('routes batched design screenshots only to their named issue', async (t) => {
  const input = fixture(t),
    calls = [];
  for (const file of ['issue-42-summary.png', 'issue-420-summary.png', 'unassigned.png'])
    writeFileSync(path.join(input.run, file), png);
  const shots = issueScreenshots(['issue-42-summary.png', 'issue-420-summary.png', 'unassigned.png'], 42);
  await publishScreenshots({ ...input, target: 'issue', shots }, async (...args) => calls.push(args));
  assert.equal(calls[0][0], 'issue');
  assert.equal(calls[0].filter((v) => v === '--attach').length, 1);
  assert.match(calls[0].at(-1), /issue-42-summary\.png#/);
});

test('does not attach missing, oversized, non-PNG, symlink or outside files', async (t) => {
  const input = fixture(t),
    calls = [];
  symlinkSync(path.join(input.run, 'set-main.png'), path.join(input.run, 'symlink.png'));
  writeFileSync(path.join(input.run, 'bad.png'), 'not PNG');
  writeFileSync(path.join(input.run, 'large.png'), png);
  truncateSync(path.join(input.run, 'large.png'), MAX_SCREENSHOT_BYTES + 1);
  const message = await publishScreenshots(
    { ...input, shots: ['../other.png', 'symlink.png', 'bad.png', 'large.png', 'missing.png'] },
    async (...args) => calls.push(args),
  );
  assert.equal(calls.length, 0);
  assert.match(message, /remain in the job details/);
});

test('does not retry an uncertain comment write or block a successful source push', async (t) => {
  const input = fixture(t);
  let attempts = 0;
  const message = await publishScreenshots({ ...input, shots: ['set-main.png'] }, async () => {
    attempts++;
    throw Error('upload not confirmed');
  });
  assert.equal(attempts, 1);
  assert.match(message, /could not be confirmed/);
});

test('does not publish captures from a change that was reapplied without revalidation', async (t) => {
  const input = fixture(t);
  const note = await publishScreenshots(
    { ...input, shots: ['set-main.png'], capturedBeforeRefresh: true },
    async () => assert.fail('unexpected comment'),
  );
  assert.match(note, /before the target branch update/);
});

const newPR = (input) => ({
  ...input,
  title: 'Update photo picker',
  body: 'Changes\n\nCloses #3',
  target: 'spectral/issue-3-test',
  baseRef: 'main',
  head: 'a'.repeat(40),
});
const prURL = 'https://github.com/owner/repo/pull/42';
test('adds validated screenshots to the original PR creation, not a comment', async (t) => {
  const input = newPR(fixture(t)),
    calls = [];
  const result = await createImplementationPR(
    { ...input, shots: ['set-main.png'], visualChanged: true },
    {
      cli: async (...args) => {
        calls.push(args);
        return prURL + '\n';
      },
    },
  );
  assert.equal(result.url, prURL);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ['pr', 'create', '-R', input.repo]);
  assert.match(calls[0][calls[0].indexOf('--body') + 1], /Closes #3[\s\S]+### Visual review/);
  assert.deepEqual(calls[0].slice(-2), ['--attach', path.join(input.run, 'set-main.png') + '#set main']);
});
test('reports missing or stale UI screenshots and does not attach them', async (t) => {
  const input = newPR(fixture(t));
  for (const opts of [{ visualChanged: true }, { shots: ['set-main.png'], refreshed: true }]) {
    const result = await createImplementationPR(
      { ...input, ...opts },
      {
        cli: async (...args) => {
          assert.ok(!args.includes('--attach'));
          assert.match(args[args.indexOf('--body') + 1], /Visual review[\s\S]+job details/);
          return prURL;
        },
      },
    );
    assert.match(result.visual, /job details/);
  }
  await createImplementationPR(input, {
    cli: async (...args) => {
      assert.doesNotMatch(args[args.indexOf('--body') + 1], /Visual review/);
      return prURL;
    },
  });
});
test('recovers an exact PR after a partial upload without retrying creation', async (t) => {
  const input = newPR(fixture(t));
  let writes = 0,
    reads = 0;
  const opts = {
    cli: async () => {
      writes++;
      throw Error('attachment failure');
    },
    request: async (endpoint) => {
      reads++;
      assert.match(endpoint, /repos\/owner\/repo\/pulls\?/);
      const repo = { full_name: input.repo };
      return [
        {
          head: { sha: input.head, ref: input.target, repo },
          base: { ref: input.baseRef, repo },
          html_url: prURL,
        },
      ];
    },
  };
  const result = await createImplementationPR({ ...input, shots: ['set-main.png'] }, opts);
  assert.equal(result.url, prURL);
  assert.match(result.visual, /may not have uploaded/);
  assert.equal(writes, 1);
  assert.equal(reads, 1);
  await assert.rejects(
    createImplementationPR(input, { cli: opts.cli, request: async () => [] }),
    /attachment failure/,
  );
  assert.equal(writes, 2);
});
