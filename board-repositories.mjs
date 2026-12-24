import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { normalizeRepositorySelection } from './core.mjs';

const operation = (value) =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const revision = (value) => Number.isSafeInteger(value) && value >= 0;
const file = (dir) => path.join(dir, 'board-repositories.json');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function readBoardRepositories(dir) {
  let saved;
  try {
    saved = JSON.parse(readFileSync(file(dir), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { repositories: null, revision: 0, operationId: null };
    throw Error('Saved board repository selections could not be read.');
  }
  const repositories = normalizeRepositorySelection(saved?.repositories);
  if (
    repositories === null ||
    !revision(saved?.revision) ||
    saved.revision === 0 ||
    !operation(saved?.operationId)
  )
    throw Error('Saved board repository selections are invalid.');
  return { repositories, revision: saved.revision, operationId: saved.operationId };
}
export function saveBoardRepositories(dir, input) {
  const repositories = normalizeRepositorySelection(input?.repositories);
  if (
    repositories === null ||
    !operation(input?.operationId) ||
    !revision(input?.baseRevision) ||
    !(input?.predecessor == null || operation(input.predecessor))
  )
    throw Error('Choose up to 50 valid owner/repository names and a valid selection revision.');
  const current = readBoardRepositories(dir);
  if (current.operationId === input.operationId) {
    if (!same(current.repositories, repositories))
      throw Error('Selection operation was reused with different repositories.');
    return { ...current, accepted: true };
  }
  // A pending edit from the same tab can name the previous in-flight write.
  // This lets the last edit survive a reload even when that write committed
  // just before the configuration request. An unrelated newer edit wins.
  const follows = current.operationId !== null && input.predecessor === current.operationId;
  if (input.baseRevision !== current.revision && !follows) return { ...current, accepted: false };
  if (!Number.isSafeInteger(current.revision + 1))
    throw Error('Repository selection revision limit reached.');
  const saved = { repositories, revision: current.revision + 1, operationId: input.operationId };
  const destination = file(dir),
    tmp = destination + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, destination);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  return { ...saved, accepted: true };
}
