import { lstatSync, openSync, readSync, closeSync, constants } from 'node:fs';
import path from 'node:path';
import { api, gh } from './github.mjs';
import { publishedPRNumber } from './review-feedback.mjs';
import { validRepo } from './core.mjs';

export const MAX_SCREENSHOTS = 6;
export const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
export const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');
const filename = /^[a-zA-Z0-9_-]{1,120}\.png$/;
export const issueScreenshots = (shots, issue) =>
  shots.filter((name) => name.startsWith('issue-' + issue + '-'));

function isLocalPng(file) {
  let fd;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size <= PNG_HEADER.length || info.size > MAX_SCREENSHOT_BYTES) return false;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const header = Buffer.alloc(PNG_HEADER.length);
    return readSync(fd, header) === header.length && header.equals(PNG_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export async function publishScreenshots(
  { repo, number, target, run, shots, commit, capturedBeforeRefresh },
  cli = gh,
) {
  const requested = [...new Set(shots || [])].slice(0, MAX_SCREENSHOTS);
  if (!requested.length) return '';
  if (capturedBeforeRefresh)
    return ' Screenshots stay in the job details because they were captured before the target branch update.';
  const fallback = ' Screenshots could not be confirmed on GitHub; they remain in the job details.';
  if (!validRepo(repo) || !Number.isSafeInteger(number) || number < 1 || !['issue', 'pr'].includes(target))
    return fallback;
  const files = requested
    .filter((name) => typeof name === 'string' && filename.test(name))
    .map((name) => path.resolve(run, name))
    .filter(isLocalPng);
  if (!files.length) return fallback;
  const revision = /^[a-f0-9]{40}$/.test(commit || '') ? ' for commit `' + commit + '`' : '';
  const body = '### Spectral UI screenshots\n\nCaptured with synthetic data' + revision + '.';
  try {
    await cli(
      target,
      'comment',
      String(number),
      '-R',
      repo,
      '--body',
      body,
      ...files.flatMap((file) => [
        '--attach',
        file + '#' + path.basename(file, '.png').replace(/[-_]+/g, ' '),
      ]),
    );
    return (
      ' Posted ' +
      files.length +
      ' UI screenshot' +
      (files.length === 1 ? '' : 's') +
      ' to GitHub.' +
      (files.length < requested.length ? ' Some captures could not be attached.' : '')
    );
  } catch {
    return fallback;
  }
}

// A partial attachment upload can create the PR and still make gh exit nonzero.
// Confirm the exact published head instead of attempting a second PR creation.
export async function createImplementationPR(
  { repo, target, baseRef, title, body, head, run, shots, visualChanged, refreshed },
  { cli = gh, request = api } = {},
) {
  const captures = [...new Set(shots || [])].slice(0, MAX_SCREENSHOTS);
  const files = refreshed
    ? []
    : captures
        .filter((name) => typeof name === 'string' && filename.test(name))
        .map((name) => path.resolve(run, name))
        .filter(isLocalPng);
  const wantsVisual = visualChanged || captures.length > 0;
  const missing =
    refreshed && captures.length
      ? 'Screenshots were captured before the target branch update and remain in the job details.'
      : 'No verified UI screenshots are available for this revision. See the Spectral job details.';
  const section = files.length
    ? 'UI screenshots from this revision, using synthetic data.' +
      (files.length < captures.length ? ' Some captures could not be included; see the job details.' : '')
    : missing;
  const description = wantsVisual ? body + '\n\n### Visual review\n\n' + section : body;
  const args = [
    'pr',
    'create',
    '-R',
    repo,
    '--head',
    target,
    '--base',
    baseRef,
    '--title',
    title,
    '--body',
    description,
    ...files.flatMap((file) => ['--attach', file + '#' + path.basename(file, '.png').replace(/[-_]+/g, ' ')]),
  ];
  try {
    const url = (await cli(...args)).trim();
    publishedPRNumber(repo, url);
    return {
      url,
      visual: files.length
        ? ' Added UI screenshots to the PR description.'
        : wantsVisual
          ? ' ' + missing
          : '',
    };
  } catch (e) {
    const filter = new URLSearchParams({
      head: repo.split('/')[0] + ':' + target,
      base: baseRef,
      state: 'all',
    });
    let matches;
    try {
      const rows = await request('repos/' + repo + '/pulls?' + filter);
      matches = rows.filter(
        (row) =>
          row.head?.sha === head &&
          row.head?.ref === target &&
          row.base?.ref === baseRef &&
          row.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase() &&
          row.base?.repo?.full_name?.toLowerCase() === repo.toLowerCase(),
      );
    } catch {}
    if (matches?.length !== 1) throw e;
    const row = matches[0];
    publishedPRNumber(repo, row.html_url);
    return {
      url: row.html_url,
      visual: wantsVisual
        ? ' GitHub opened the PR, but some or all screenshots may not have uploaded. See the PR description and job details.'
        : '',
    };
  }
}
