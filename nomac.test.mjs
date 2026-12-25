import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, truncateSync, createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { transferBundle } from './nomac.mjs';

test('binary source crosses the authenticated files endpoint in size-limited, ordered parts', async () => {
  const input = randomBytes(3846606),
    files = new Map();
  let received;
  await transferBundle('ses_example', input, undefined, {
    write: async (url, { method, body }) => {
      assert.equal(url, '/mac/sessions/ses_example/files');
      assert.equal(method, 'POST');
      assert.ok(JSON.stringify(body).length < 3 * 1024 * 1024);
      files.set(body.path, Buffer.from(body.content_base64, 'base64'));
    },
    run: async (id, argv) => {
      assert.equal(id, 'ses_example');
      if (argv[0] === '/bin/sh') {
        assert.equal(argv[5], 'first');
        received = Buffer.concat(argv.slice(6).map((p) => files.get(p)));
        assert.deepEqual(received, input);
        return { exit_code: 0 };
      }
      assert.equal(argv[0], '/usr/bin/shasum');
      return { exit_code: 0, stdout: createHash('sha256').update(received).digest('hex') + '  ' + argv[3] };
    },
    wait: async (id, r) => r,
  });
  assert.equal(files.size, 2);
});

test('a corrupt or unassembled bundle cannot proceed to checkout', async () => {
  await assert.rejects(
    transferBundle('ses_example', Buffer.from('source'), undefined, {
      write: async () => ({}),
      run: async () => ({ exit_code: 0, stdout: 'wrong' }),
      wait: async (id, r) => r,
    }),
    /could not assemble or verify/,
  );
});

test('streamed source can exceed the former 75 MiB pilot cap without a giant command', async () => {
  const dir = mkdtempSync(tmpdir() + '/spectral-bundle-'),
    file = dir + '/source',
    size = 76 * 1024 * 1024 + 1;
  writeFileSync(file, 'fixture');
  truncateSync(file, size);
  const expected = createHash('sha256');
  for await (const chunk of createReadStream(file)) expected.update(chunk);
  const files = new Map(),
    actual = createHash('sha256');
  let bytes = 0,
    batches = 0;
  try {
    await transferBundle('ses_example', file, undefined, {
      write: async (_, { body }) => files.set(body.path, body.content_base64),
      run: async (_, argv) => {
        if (argv[0] === '/usr/bin/shasum') return { exit_code: 0, stdout: actual.digest('hex') };
        assert.ok(argv.slice(6).length <= 32);
        assert.equal(argv[5], batches++ === 0 ? 'first' : 'append');
        for (const p of argv.slice(6)) {
          const part = Buffer.from(files.get(p), 'base64');
          bytes += part.length;
          actual.update(part);
          files.delete(p);
        }
        return { exit_code: 0 };
      },
      wait: async (_, r) => r,
    });
    assert.equal(bytes, size);
    assert.equal(batches, 2);
    assert.equal(files.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
