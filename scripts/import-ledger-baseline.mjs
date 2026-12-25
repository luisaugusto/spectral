#!/usr/bin/env node
// Local migration helper. Never copies the source archive into the repository.
import path from 'node:path';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createTestHealthStore } from '../test-health.mjs';
const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error('Usage: node scripts/import-ledger-baseline.mjs /path/to/preserved-baseline.json');
  process.exit(2);
}
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = path.join(path.resolve(process.env.SPECTRAL_DATA || path.join(root, '.spectral')), 'test-health');
const source = JSON.parse(readFileSync(path.resolve(args[0]), 'utf8'));
const ids = new Set(source.runs?.map((r) => r.repository_id));
if (ids.size !== 1 || !Number.isSafeInteger([...ids][0]) || [...ids][0] < 1)
  throw Error('The baseline needs one verified repository ID.');
const store = createTestHealthStore(dir),
  result = store.importLedgerBaseline(source);
const watchFile = path.join(dir, 'watched-repositories.json');
let watched = {};
try {
  watched = JSON.parse(readFileSync(watchFile, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
}
if (!watched[result.repo]) {
  watched[result.repo] = { repositoryId: [...ids][0], lastChecked: null, error: null };
  const tmp = watchFile + '.tmp';
  writeFileSync(tmp, JSON.stringify(watched), { mode: 0o600 });
  renameSync(tmp, watchFile);
}
console.log(JSON.stringify(result, null, 2));
