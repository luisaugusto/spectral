import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  findDesignReferences,
  copyDesignReferences,
  designImageArgs,
  visualReferencePrompt,
} from './design-references.mjs';
import { PNG_HEADER } from './screenshot-delivery.mjs';

const jobId = (n) => `12345678-0000-0000-0000-${String(n).padStart(12, '0')}`;
const design = (n, fields = {}) => ({
  id: jobId(n),
  issue: 164,
  repo: 'owner/ledger',
  kind: 'design',
  state: 'complete',
  started: `2026-12-15T12:0${n}:00Z`,
  shots: ['a-picker.png'],
  ...fields,
});
const implementation = (fields = {}) => ({
  issue: 164,
  repo: 'owner/ledger',
  kind: 'implement',
  started: '2026-12-15T12:06:00Z',
  ...fields,
});

test('a new implementation gets the latest completed design from the same issue and repository only', () => {
  const designs = [
    design(1),
    design(2, { shots: ['a-row.png', 'a-picker.png', 'a-picker.png', '../escape.png'] }),
    design(3, { repo: 'other/ledger' }),
    design(4, { issue: 173 }),
    design(5, { state: 'running' }),
    design(7),
  ];
  assert.deepEqual(
    findDesignReferences(implementation(), designs),
    ['a-row.png', 'a-picker.png'].map((name) => ({ issue: 164, designId: jobId(2), name })),
  );
  assert.deepEqual(findDesignReferences(implementation({ kind: 'design' }), designs), []);
  assert.deepEqual(findDesignReferences(implementation(), [...designs, design(6, { shots: [] })]), []);
});

test('completed automatic design stages supply references without treating implementation PRs as designs', () => {
  const rows = [
    design(1),
    design(3, { kind: 'implement', stage: 'design', shots: ['new-design.png'] }),
    design(4, { kind: 'implement', stage: 'implement', shots: ['unrelated.png'] }),
  ];
  assert.deepEqual(findDesignReferences(implementation(), rows), [
    { issue: 164, designId: jobId(3), name: 'new-design.png' },
  ]);
});

test('a batched design only offers an issue the images explicitly labeled for it', () => {
  const impl = implementation({ issues: [164, 173] });
  const b = design(1, {
    issues: [173, 164],
    shots: [
      'issue-164-a.png',
      'issue-173-dialog.png',
      'issue-164-b.png',
      'issue-173-settings.png',
      'unassigned.png',
    ],
  });
  assert.deepEqual(
    findDesignReferences(impl, [b]).map((r) => [r.issue, r.name]),
    [
      [164, 'issue-164-a.png'],
      [173, 'issue-173-dialog.png'],
      [164, 'issue-164-b.png'],
      [173, 'issue-173-settings.png'],
    ],
  );
  assert.deepEqual(
    findDesignReferences(implementation(), [b]).map((r) => r.name),
    ['issue-164-a.png', 'issue-164-b.png'],
  );
});

test('only real, scoped local PNG inputs become native Codex image arguments and ordered references', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'spectral-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'runs', jobId(1)),
    legacy = path.join(dir, 'old'),
    run = path.join(dir, 'runs', jobId(2));
  mkdirSync(source, { recursive: true });
  mkdirSync(legacy);
  const png = Buffer.concat([PNG_HEADER, Buffer.from('known capture')]);
  writeFileSync(path.join(source, 'a-picker.png'), png);
  writeFileSync(path.join(source, 'invalid.png'), 'text');
  writeFileSync(path.join(legacy, 'secret.png'), png);
  symlinkSync(path.join(legacy, 'secret.png'), path.join(source, 'link.png'));
  symlinkSync(legacy, path.join(dir, 'runs', jobId(3)));
  const results = copyDesignReferences(dir, run, [
    ...['a-picker.png', 'invalid.png', 'link.png', 'missing.png', '../secret.png'].map((name) => ({
      issue: 164,
      designId: jobId(1),
      name,
    })),
    { issue: 173, designId: jobId(3), name: 'secret.png' },
  ]);
  assert.equal(results.length, 1);
  assert.deepEqual(readFileSync(results[0].localFile), png);
  assert.deepEqual(designImageArgs(results), ['--image=' + results[0].localFile]);
  const prompt = visualReferencePrompt(results);
  assert.match(prompt, /Issue #164: a-picker.png/);
  assert.match(prompt, /newest written feedback/);
  assert.ok(!prompt.includes(dir));
});
