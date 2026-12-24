import { cmd } from './github.mjs';

const str = { type: 'string' },
  integer = { type: 'integer', minimum: 1 };
const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
export const githubTools = [
  tool('github_issue', 'Read an issue in the job repository. Omit number for the current issue.', {
    number: integer,
  }),
  tool('github_pull', 'Read a pull request in the job repository. Omit number for the current repair PR.', {
    number: integer,
  }),
  tool(
    'github_comments',
    'Read issue discussion, PR reviews, or inline PR comments from the job repository. Page size: 30.',
    { number: integer, kind: { enum: ['discussion', 'reviews', 'inline'] }, page: integer },
    ['number'],
  ),
  tool(
    'github_runs',
    'List recent Actions runs in the job repository, optionally filtered by commit SHA. Page size: 30.',
    { sha: str, page: integer },
  ),
  tool(
    'github_jobs',
    'List Actions jobs and steps for a run in the job repository. Page size: 30.',
    { run: integer, page: integer },
    ['run'],
  ),
  tool(
    'github_log',
    'Read a bounded chunk of Actions job logs (default: last chunk; offset is a character index). Use the job ID from github_jobs.',
    {
      job: integer,
      attempt: integer,
      failed_only: { type: 'boolean' },
      offset: { type: 'integer', minimum: 0 },
    },
    ['job'],
  ),
];
const shape = new Map(githubTools.map((s) => [s.name, s.inputSchema]));
export function redactGitHubText(value) {
  return String(value ?? '')
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      '[redacted private key]',
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{15,}|github_pat_[A-Za-z0-9_]{15,}|sk-[A-Za-z0-9_-]{20,}|nmk_[A-Za-z0-9_-]{12,})\b/g,
      '[redacted token]',
    )
    .replace(/\bBearer[ \t]+[\w.\-+/=]{12,}/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(/\b([A-Z_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[A-Z_]*\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]');
}
const clean = (x, n = 3000) => redactGitHubText(x).slice(0, n);
const pick = (o, ...keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const comments = (items) =>
  items.map((c) => ({
    ...pick(c, 'id', 'html_url', 'created_at', 'updated_at', 'state', 'line'),
    path: clean(c.path, 512),
    author: c.user?.login,
    body: clean(c.body, 1800),
  }));
const entry = (x) => ({
  ...pick(x, 'number', 'state', 'state_reason', 'html_url', 'updated_at', 'merged', 'mergeable', 'draft'),
  title: clean(x.title, 400),
  body: clean(x.body, 10000),
  author: x.user?.login,
  labels: x.labels?.map((l) => l.name),
  ...(x.head
    ? { head: x.head.sha, head_branch: x.head.ref, base: x.base?.sha, base_branch: x.base?.ref }
    : {}),
});
export function githubReader({ repo, issue, pull }, run = cmd) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repo) || repo.split('/').some((x) => x === '.' || x === '..'))
    throw Error('Invalid job repository');
  const base = 'repos/' + repo;
  const gh = (args, maxBuffer = 3 * 1024 * 1024) => run('gh', args, { timeout: 24500, maxBuffer });
  const get = async (endpoint) =>
    JSON.parse(await gh(['api', '--hostname', 'github.com', '--method', 'GET', base + '/' + endpoint]));
  let calls = 0,
    active = 0;
  return async (name, a) => {
    const spec = shape.get(name);
    if (
      !spec ||
      !a ||
      typeof a !== 'object' ||
      Array.isArray(a) ||
      spec.required.some((k) => !Object.hasOwn(a, k)) ||
      Object.entries(a).some(([k, v]) => {
        if (!Object.hasOwn(spec.properties, k)) return true;
        const p = spec.properties[k];
        if (p.enum) return !p.enum.includes(v);
        if (p.type === 'integer') return !Number.isSafeInteger(v) || v < p.minimum;
        return typeof v !== p.type;
      })
    )
      throw Error('Invalid GitHub read request');
    if (a.sha && !/^[a-f0-9]{40}$/i.test(a.sha)) throw Error('Use a full commit SHA');
    if (a.sha === '') throw Error('Use a full commit SHA');
    if ((a.page || 1) > 100) throw Error('Page exceeds the job read limit');
    if (calls >= 80 || active >= 2) throw Error('GitHub read budget or concurrency limit reached');
    calls++;
    active++;
    const page = 'per_page=30&page=' + (a.page || 1);
    try {
      if (name === 'github_issue') {
        const n = a.number ?? issue;
        if (!Number.isSafeInteger(n) || n < 1) throw Error('Specify an issue number for this PR-only job');
        return entry(await get('issues/' + n));
      }
      if (name === 'github_pull') {
        const n = a.number ?? pull;
        if (!n) throw Error('Specify a pull request number');
        return entry(await get('pulls/' + n));
      }
      if (name === 'github_comments') {
        const route = {
          discussion: 'issues/' + a.number + '/comments',
          reviews: 'pulls/' + a.number + '/reviews',
          inline: 'pulls/' + a.number + '/comments',
        };
        return comments(await get(route[a.kind ?? 'discussion'] + '?' + page));
      }
      if (name === 'github_runs') {
        const d = await get('actions/runs?' + page + (a.sha ? '&head_sha=' + a.sha : ''));
        return {
          total: d.total_count,
          runs: d.workflow_runs.map((r) =>
            pick(
              r,
              'id',
              'name',
              'display_title',
              'html_url',
              'status',
              'conclusion',
              'event',
              'head_sha',
              'run_attempt',
              'created_at',
            ),
          ),
        };
      }
      if (name === 'github_jobs') {
        const d = await get('actions/runs/' + a.run + '/jobs?' + page);
        return {
          total: d.total_count,
          jobs: d.jobs.map((j) => ({
            ...pick(
              j,
              'id',
              'name',
              'html_url',
              'status',
              'conclusion',
              'run_attempt',
              'started_at',
              'completed_at',
            ),
            steps: j.steps?.map((s) =>
              pick(s, 'name', 'number', 'status', 'conclusion', 'started_at', 'completed_at'),
            ),
          })),
        };
      }
      // GitHub CLI treats --job as authoritative, so check repository ownership first.
      const j = await get('actions/jobs/' + a.job);
      if (j.id !== a.job || !Number.isSafeInteger(j.run_id) || j.run_id < 1)
        throw Error('Could not verify the job in this repository');
      if (a.attempt && j.run_attempt && a.attempt !== j.run_attempt)
        throw Error('Use the job ID for the desired attempt');
      const log = redactGitHubText(
        await gh(
          [
            'run',
            'view',
            String(j.run_id),
            '--repo',
            'github.com/' + repo,
            '--job',
            String(a.job),
            a.failed_only ? '--log-failed' : '--log',
          ],
          12 * 1024 * 1024,
        ),
      );
      const start = Math.min(a.offset ?? Math.max(0, log.length - 16000), log.length);
      return {
        start,
        total: log.length,
        next: start + 16000 < log.length ? start + 16000 : null,
        log: log.slice(start, start + 16000),
      };
    } catch (e) {
      // Do not return raw CLI errors, process environment, or command lines.
      if (/^Could not verify|^Use the job ID|^Specify a pull|^Specify an issue/.test(e.message)) throw e;
      throw Error('GitHub could not provide this data. Check the ID, permissions, or log retention.');
    } finally {
      active--;
    }
  };
}
