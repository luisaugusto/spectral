import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicHttpError } from './http-errors.mjs';
import { createDashboardCache } from './dashboard-cache.mjs';

test('HTTP error responses keep only authored messages, never raw stack, command, or filesystem diagnostics', async () => {
  const raw = 'ENOENT: /Users/private/workspace/secret.json\n    at openSync (node:fs:123)';
  const error = Error(raw);
  error.stack = raw;
  error.stderr = 'gh cli command with secret';
  assert.match(publicHttpError(error), /The operation could not be completed/);
  assert.doesNotMatch(publicHttpError(error), /private|secret|ENOENT|openSync/);
  assert.equal(
    publicHttpError(Error('A job is already running on this issue or PR.')),
    'A job is already running on this issue or PR.',
  );
  assert.match(
    publicHttpError(Error('The PR source branch changed during the repair. Nothing was pushed.')),
    /source branch changed.*Nothing was pushed/,
  );
  const retry = Error(raw);
  retry.retryAt = Date.now() + 60000;
  assert.match(publicHttpError(retry), /Retry after \d{4}-\d{2}-\d{2}/);
  assert.doesNotMatch(publicHttpError(retry), /private|secret/);
  const cache = createDashboardCache();
  const result = await cache.read('repo', () => {
    throw error;
  });
  assert.equal(result.stale, true);
  assert.match(result.error, /could not refresh/);
  assert.doesNotMatch(result.error, /private|secret|openSync/);
});
