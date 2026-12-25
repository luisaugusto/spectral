import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { api, comment, graph, pages, pr } from './github.mjs';
import { redactGitHubText } from './github-read.mjs';

const bots = new Set(['claude[bot]', 'chatgpt-codex-connector[bot]']);
// GitHub GraphQL reports the CodeQL author's login without the REST [bot]
// suffix. Match the verified GitHub Advanced Security Bot identity and accept
// only its native inline CodeQL findings, not unrelated messages or summaries.
const codeqlBot = 'github-advanced-security[bot]';
const verifiedCodeQLBot = (c) =>
  c.author?.__typename === 'Bot' &&
  c.author.databaseId === 62310815 &&
  ['github-advanced-security', codeqlBot].includes(fold(c.author.login).toLowerCase());
function codeQLFinding(c, repo, n) {
  if (!verifiedCodeQLBot(c) || !/^## CodeQL\s*\/\s+\S/.test(fold(c.body))) return false;
  const anchor = safeLink(c.url, repo, n);
  if (!anchor.startsWith('https://github.com/' + repo + '/pull/' + n + '#discussion_r')) return false;
  const detail = fold(c.body).match(/\[Show more details\]\((https:\/\/[^\s)]+)\)/i)?.[1];
  if (!detail) return false;
  try {
    const url = new URL(detail),
      prefix = '/' + repo + '/security/code-scanning/';
    return (
      url.origin === 'https://github.com' &&
      url.pathname.startsWith(prefix) &&
      /^[1-9]\d*$/.test(url.pathname.slice(prefix.length)) &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
const botAlias = (a) => (bots.has(a) ? a : bots.has(a + '[bot]') ? a + '[bot]' : null);
const marker = /^<!-- spectral-handled:([a-f0-9]{64}) -->$/gm;
const heading = '### Spectral review feedback';
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const safeLink = (url, repo, n) =>
  typeof url === 'string' &&
  url.startsWith('https://github.com/' + repo + '/pull/' + n + '#') &&
  /^[\w-]+$/.test(url.split('#')[1])
    ? url
    : 'https://github.com/' + repo + '/pull/' + n;
const fold = (s) => String(s || '').trim();
const signalBody = (s) => {
  let out = fold(s);
  let prev;
  do {
    prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, '');
  } while (out !== prev);
  return out.trim();
};
const noise = (s) => {
  const clean = signalBody(s);
  return (
    !clean ||
    /^(?:thanks[!. ]*|lgtm[!. ]*|approved[!. ]*|looks good(?: to me)?[!. ]*|@(?:codex|claude)\s+(?:review|please review)[!. ]*)$/i.test(
      clean,
    ) ||
    /^(?:#{1,6}\s*(?:code review|codex review|review summary)[^\n]*\s+)?(?:[\uFE0F✅✔* ]*)?(?:no (?:issues|findings|actionable (?:issues|findings)) (?:were )?(?:found|identified)|(?:0|zero) findings|no actionable feedback)[.!\s]/i.test(
      clean + ' ',
    ) ||
    /^<!-- tabletop-ledger-simulator-build|^### (?:Spectral|Unsigned iOS Simulator build)/i.test(s)
  );
};
const codexSummary = (s) => /^<!-- codex-pull-request-review-summary -->/.test(fold(s));
function codexHasFindings(s) {
  try {
    const v = JSON.parse(s.match(/<!-- codex-review-state:v1\s+(\{[^\n]*\})\s*-->/)?.[1] || 'null');
    const reviews = Object.values(v || {}).filter((x) => typeof x?.has_any_findings === 'boolean');
    return !reviews.length || reviews.some((x) => x.has_unresolved_findings ?? x.has_any_findings);
  } catch {
    return true;
  }
}
export const feedbackDigest = (items) => hash(items.map((x) => x.key).sort());
// The Actions identity is shared across workflows. Only accept the exact
// comment recorded by the legacy trusted pull_request_target workflow in this repo.
// The official Claude App uses its own bot identity; never broaden this receipt
// verifier to ordinary pull_request runs.
async function claudeComments(repo, n, discussion, read) {
  const verified = new Set();
  const runs = new Map();
  for (const c of discussion) {
    if (c.user?.login !== 'github-actions[bot]' || c.user.type !== 'Bot' || !Number.isSafeInteger(c.id))
      continue;
    const match = c.body?.match(
      /^### Claude review · [a-f0-9]{40}\r?\n\r?\n<!-- claude-run:([1-9]\d{0,15}) -->\r?\n/,
    );
    if (!match) continue;
    const body = signalBody(c.body.slice(match[0].length));
    if (noise(body) || /^No actionable findings[.!]?$/i.test(body)) continue;
    const id = match[1],
      path = 'repos/' + repo + '/actions/runs/' + id;
    if (!runs.has(id)) {
      if (runs.size >= 10) continue;
      runs.set(id, []);
      try {
        const run = await read(path);
        if (
          run.event !== 'pull_request_target' ||
          run.path !== '.github/workflows/claude-code-review.yml' ||
          run.conclusion !== 'success' ||
          run.repository?.full_name?.toLowerCase() !== repo.toLowerCase()
        )
          continue;
        const { jobs } = await read(path + '/jobs');
        runs.set(
          id,
          jobs.filter((j) => j.conclusion === 'success').map((j) => j.name),
        );
      } catch {
        continue;
      } // Missing Actions access must not hide other reviewers.
    }
    const digest = createHash('sha256').update(c.body).digest('hex');
    if (runs.get(id).includes('Claude receipt ' + n + '/' + c.id + '/' + digest)) verified.add(c);
  }
  return verified;
}
export function selectFeedback({ repo, n, owner, threads, discussion, reviews, claude = new Set() }) {
  owner = owner.toLowerCase();
  const author = (c) => fold(c.author?.login || c.user?.login).toLowerCase();
  const trusted = (c) => author(c) === owner || !!botAlias(author(c));
  const done = new Set(
    discussion
      .filter((c) => author(c) === owner && fold(c.body).startsWith(heading + '\n'))
      .flatMap((c) => [...c.body.matchAll(marker)].map((m) => m[1])),
  );
  const items = [],
    seenKeys = new Set();
  const add = (type, id, comments, extra = {}, eligibleComment = trusted) => {
    const eligible = comments.filter(eligibleComment);
    if (!eligible.length || eligible.every((c) => noise(c.body))) return;
    const first = eligible.find((c) => !noise(c.body));
    const key = hash([
      type,
      id,
      comments.map((c) => [c.id, author(c), c.updatedAt ?? c.updated_at ?? null, c.body]),
    ]);
    if (done.has(key) || seenKeys.has(key)) return;
    seenKeys.add(key);
    items.push({
      key,
      type,
      id,
      url: safeLink(first.url || first.html_url, repo, n),
      ...extra,
      messages: eligible.map((c) => ({
        author: verifiedCodeQLBot(c) ? codeqlBot : author(c),
        body: redactGitHubText(signalBody(c.body)).slice(0, 4000),
      })),
    });
  };
  const botThreads = new Set();
  for (const t of threads) {
    if (t.isResolved || !t.comments?.nodes?.length) continue;
    const root = t.comments.nodes[0];
    const codeql = codeQLFinding(root, repo, n);
    if (!trusted(root) && !codeql) continue;
    if (botAlias(author(root))) botThreads.add(botAlias(author(root)));
    add(
      'thread',
      t.id,
      t.comments.nodes,
      {
        path: t.path,
        line: t.line ?? t.originalLine,
        outdated: t.isOutdated,
        canResolve: t.viewerCanResolve && !t.comments.pageInfo?.hasNextPage,
      },
      (c) => trusted(c) || (codeql && codeQLFinding(c, repo, n)),
    );
  }
  for (const c of discussion) {
    if (claude.has(c)) {
      add('comment', String(c.id), [c], {}, (item) => claude.has(item));
      continue;
    }
    if (!trusted(c) || noise(c.body)) continue;
    if (codexSummary(c.body) && (!codexHasFindings(c.body) || botThreads.has(botAlias(author(c))))) continue;
    add('comment', String(c.id), [c]);
  }
  for (const r of reviews) {
    if (!trusted(r) || r.state === 'PENDING' || r.state === 'DISMISSED' || noise(r.body)) continue;
    if (
      botAlias(author(r)) &&
      botThreads.has(botAlias(author(r))) &&
      /\b(?:inline|review) comments?\b/i.test(r.body) &&
      r.body.length < 320
    )
      continue;
    add('review', String(r.id), [r]);
  }
  return items;
}
export async function loadFeedback(repo, n, { request = graph, rest = pages, user = api } = {}) {
  const [o, r] = repo.split('/');
  const [account, discussion, reviews] = await Promise.all([
    user('user'),
    rest(`repos/${repo}/issues/${n}/comments?per_page=100`),
    rest(`repos/${repo}/pulls/${n}/reviews?per_page=100`),
  ]);
  if (!account?.login) throw Error('GitHub did not identify the signed-in reviewer.');
  const threads = [];
  let cursor;
  do {
    const result = await request(
      `query($o:String!,$r:String!,$n:Int!,$cursor:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:35,after:$cursor){pageInfo{endCursor hasNextPage} nodes{id path line originalLine isResolved isOutdated viewerCanResolve comments(first:35){pageInfo{hasNextPage} nodes{id author{login __typename ... on Bot {databaseId}} body url updatedAt}}}}}}}`,
      { o, r, n, ...(cursor ? { cursor } : {}) },
    );
    const connection = result?.repository?.pullRequest?.reviewThreads;
    if (!connection) throw Error('GitHub did not return PR review threads.');
    threads.push(...connection.nodes);
    cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    if (connection.pageInfo.hasNextPage && !cursor)
      throw Error('GitHub did not return the next review page.');
  } while (cursor);
  const claude = await claudeComments(repo, n, [...discussion].reverse(), user);
  return selectFeedback({ repo, n, owner: account.login, threads, discussion, reviews, claude });
}
export function reviewResults(items, rows, { hasChanges, paths = [], evidence = '' }) {
  const byKey = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.key !== 'string' || byKey.has(row.key)) continue;
    if (['fixed', 'already-fixed', 'left-open', 'needs-decision'].includes(row.status))
      byKey.set(row.key, row);
  }
  return items.map((item) => {
    const row = byKey.get(item.key);
    const note =
      typeof row?.note === 'string'
        ? redactGitHubText(row.note)
            .replace(/[\r\n]+/g, ' ')
            .trim()
            .slice(0, 420)
        : '';
    const verified =
      hasChanges && fold(evidence) && Array.isArray(row?.paths) && row.paths.some((p) => paths.includes(p));
    const status = !note || (row.status === 'fixed' && !verified) ? 'left-open' : row.status;
    return {
      key: item.key,
      status,
      note: !note
        ? 'No verified outcome was returned.'
        : row.status === 'fixed' && !verified
          ? 'A matching verified code change was not reported for this finding.'
          : note,
    };
  });
}
export async function verifyFeedback(repo, n, selected, load = loadFeedback) {
  const latest = new Set((await load(repo, n)).map((x) => x.key));
  if (selected.some((x) => !latest.has(x.key)))
    throw Error(
      'Selected PR feedback was edited, answered, or resolved during this run. Nothing was pushed. Reopen the PR menu to review the latest feedback.',
    );
}
const safeMarkdown = (s) =>
  redactGitHubText(String(s))
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}[\]()<>#!|@]/g, '\\$&');
export function issueFeedback(repo, n, comments, owner) {
  const expected = 'https://github.com/' + repo + '/issues/' + n + '#issuecomment-';
  return comments
    .slice(-30)
    .filter(
      (c) =>
        Number.isSafeInteger(c.id) &&
        c.user?.login?.toLowerCase() === owner.toLowerCase() &&
        c.html_url === expected + c.id &&
        !noise(c.body),
    )
    .map((c) => ({
      id: c.id,
      key: hash(['issue-comment', c.id, c.updated_at ?? null, c.body]),
      url: expected + c.id,
    }));
}
export async function issueFeedbackBullets({ repo, issue, issueRows, owner }, { read = pages } = {}) {
  if (!issueRows?.length) return [];
  const groups = [...new Set(issueRows.map((row) => row.issue || issue))];
  const live = new Map(
    (
      await Promise.all(
        groups.map(async (n) =>
          issueFeedback(repo, n, await read(`repos/${repo}/issues/${n}/comments?per_page=100`), owner),
        ),
      )
    )
      .flat()
      .map((i) => [i.key, i]),
  );
  return issueRows
    .filter((row) => row.status === 'fixed' && live.has(row.key))
    .map(
      (row) => '- [Issue comment](' + live.get(row.key).url + '): **Implemented.** ' + safeMarkdown(row.note),
    );
}
export function publishedPRNumber(repo, url) {
  const base = 'https://github.com/' + repo + '/pull/';
  if (typeof url !== 'string' || !url.startsWith(base) || !/^[1-9]\d*$/.test(url.slice(base.length)))
    throw Error('GitHub did not return the expected PR link.');
  const n = Number(url.slice(base.length));
  if (!Number.isSafeInteger(n)) throw Error('GitHub returned an invalid PR number.');
  return n;
}
export async function waitForReportedHead(
  { repo, pull, expectedHead, previousHead },
  { readPR = pr, pause = delay } = {},
) {
  for (const ms of [0, 300, 600, 1000, 1800, 3000, 4500, 5500]) {
    if (ms) await pause(ms);
    const now = await readPR(repo, pull);
    if (now.sha === expectedHead && ['OPEN', 'MERGED'].includes(now.state)) return now;
    if (!previousHead || now.sha !== previousHead || now.state !== 'OPEN') break;
  }
  throw Error('GitHub did not confirm the published commit on this PR.');
}
export async function postIssueFeedback(
  { repo, pull, expectedHead, previousHead, issue, owner, issueRows, commit },
  { write = comment, read = pages, readPR = pr, pause = delay } = {},
) {
  const bullets = await issueFeedbackBullets({ repo, issue, owner, issueRows }, { read });
  if (!bullets.length) return false;
  await waitForReportedHead({ repo, pull, expectedHead, previousHead }, { readPR, pause });
  await write(
    repo,
    pull,
    ['### Spectral implemented issue feedback', 'Commit: `' + commit + '`', ...bullets].join('\n\n'),
  );
  return true;
}
export async function publishFeedback(
  { repo, pull, expectedHead, previousHead, rows, evidence, commit, issue, issueRows, owner },
  { load = loadFeedback, write = comment, request = graph, readPR = pr, pause = delay, read = pages } = {},
) {
  const now = await waitForReportedHead({ repo, pull, expectedHead, previousHead }, { readPR, pause });
  const [currentFeedback, issueBullets] = await Promise.all([
    load(repo, pull),
    issueFeedbackBullets({ repo, issue, issueRows, owner }, { read }),
  ]);
  const live = new Map(currentFeedback.map((c) => [c.key, c]));
  const bullets = [],
    resolved = [],
    handled = [];
  for (const row of rows) {
    const item = live.get(row.key);
    if (!item) continue; // A reviewer edited, replied to, or already resolved it.
    const label = {
      fixed: 'Fixed',
      'already-fixed': 'Already addressed',
      'left-open': 'Left open',
      'needs-decision': 'Needs your decision',
    }[row.status];
    bullets.push(
      '- [' +
        (item.type === 'thread' ? 'Inline thread' : item.type === 'review' ? 'Review' : 'PR comment') +
        '](' +
        item.url +
        '): **' +
        label +
        '.** ' +
        safeMarkdown(row.note),
    );
    if (item.type !== 'thread' && ['fixed', 'already-fixed'].includes(row.status)) handled.push(row.key);
    if (
      commit &&
      now.state === 'OPEN' &&
      now.queued === false &&
      !now.queue &&
      item.type === 'thread' &&
      item.canResolve &&
      row.status === 'fixed'
    )
      resolved.push({ id: item.id, key: item.key });
  }
  const body = [
    heading,
    commit ? 'Commit: `' + commit + '`' : 'No code changes were pushed.',
    ...bullets,
    ...issueBullets,
    ...(bullets.length < rows.length
      ? ['Feedback changed during the job; changed or closed items were not marked handled.']
      : []),
    ...(evidence ? ['Validation: ' + safeMarkdown(evidence).slice(0, 1300)] : []),
    ...handled.map((k) => '<!-- spectral-handled:' + k + ' -->'),
  ].join('\n\n');
  await write(repo, pull, body);
  let unresolved = 0;
  if (resolved.length) {
    // Refresh after posting; never resolve a thread with newer review feedback.
    let current;
    try {
      const p = await readPR(repo, pull);
      if (p.state === 'OPEN' && p.queued === false && !p.queue && p.sha === expectedHead)
        current = new Map((await load(repo, pull)).map((c) => [c.key, c]));
    } catch {}
    for (const { id, key } of resolved) {
      if (!current?.get(key)?.canResolve) {
        unresolved++;
        continue;
      }
      try {
        const result = await request(
          'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}',
          { id },
        );
        if (result?.resolveReviewThread?.thread?.isResolved !== true) unresolved++;
      } catch {
        unresolved++;
      }
    }
  }
  return unresolved;
}
