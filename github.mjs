import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DONE_LIMIT, recentDone } from './core.mjs';
import { createRateGuard, splitResponse } from './github-rate.mjs';
const rate = createRateGuard();
export const githubCooldown = () => Math.max(rate.delayFor('graphql'), rate.delayFor('rest'));
const exec = promisify(execFile);
export async function cmd(bin, args, opt = {}) {
  const resource = bin === 'gh' ? (args[0] === 'api' && args[1] === 'graphql' ? 'graphql' : 'rest') : null;
  if (resource) rate.assertAvailable(resource);
  try {
    const { stdout } = await exec(bin, args, { maxBuffer: 24 * 1024 * 1024, timeout: 90000, ...opt });
    return stdout;
  } catch (e) {
    if (resource) {
      const response = splitResponse(e.stdout);
      rate.observe(resource, {
        headers: response.headers,
        error: String(e.stderr || e.message) + ' ' + response.body,
      });
      if (rate.delayFor(resource)) e.retryAt = Date.now() + rate.delayFor(resource);
    }
    throw e;
  }
}
export function githubError(e) {
  const raw = String(e.stderr || e.message).trim();
  const status = Number(raw.match(/\bHTTP (\d{3})\b/)?.[1]) || undefined;
  let detail = '';
  try {
    const payload = JSON.parse(e.stdout);
    detail = Array.isArray(payload.errors)
      ? payload.errors
          .slice(0, 4)
          .map((x) =>
            typeof x === 'object' && x !== null
              ? [x.resource, x.field, x.code]
                  .filter((v) => typeof v === 'string' && /^[\w.-]{1,60}$/.test(v))
                  .join(' ')
              : '',
          )
          .filter(Boolean)
          .join('; ')
      : '';
  } catch {}
  const err = Error(raw.slice(0, 400) + (detail ? ' [' + detail + ']' : ''));
  err.status = status;
  err.killed = e.killed;
  err.signal = e.signal;
  err.code = e.code;
  return err;
}
export const gh = (...args) => ghWithOptions(args);
async function ghWithOptions(args, options) {
  try {
    return await cmd('gh', args, options);
  } catch (e) {
    if (e.retryAt && e.status === 429) throw e;
    e.stdout = splitResponse(e.stdout).body;
    const err = githubError(e);
    if (e.retryAt) err.retryAt = e.retryAt;
    throw err;
  }
}
export const api = async (path, ...args) => {
  const response = splitResponse(
    await gh('api', '-H', 'X-GitHub-Api-Version: 2026-03-10', path, ...args, '--include'),
  );
  rate.observe('rest', { headers: response.headers });
  return JSON.parse(response.body || 'null');
};
export const pages = async (path) =>
  JSON.parse(await gh('api', '--paginate', '--slurp', '-H', 'X-GitHub-Api-Version: 2026-03-10', path)).flat();
export async function graph(query, vars = {}, options) {
  const args = Object.entries(vars).flatMap(([k, v]) => [
    typeof v === 'number' || v === null ? '-F' : '-f',
    k + '=' + (v ?? 'null'),
  ]);
  const response = splitResponse(
    await ghWithOptions(['api', 'graphql', '-f', 'query=' + query, ...args, '--include'], options),
  );
  const r = JSON.parse(response.body);
  const error = r.errors?.map((e) => e.message).join('; ') || '';
  rate.observe('graphql', { headers: response.headers, error });
  if (error) {
    const e = Error(error);
    if (rate.delayFor('graphql')) e.retryAt = Date.now() + rate.delayFor('graphql');
    throw e;
  }
  return r.data;
}
const fields = `id number title url state updatedAt mergedAt repository{nameWithOwner} isDraft mergeable mergeStateStatus reviewDecision headRefName headRefOid baseRefName baseRefOid isInMergeQueue isMergeQueueEnabled mergeQueueEntry{position state} autoMergeRequest{enabledAt} headRepository{nameWithOwner} commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:50){nodes{... on CheckRun{name conclusion status detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}`;
const issueLinkFields = 'number title url repository{nameWithOwner}';
const boardPRFields = `${fields} closingIssuesReferences(first:100){pageInfo{hasNextPage endCursor} nodes{${issueLinkFields}}}`;
const repoFromUrl = (url) => {
  try {
    const u = new URL(url);
    return u.hostname === 'github.com' ? u.pathname.split('/').slice(1, 3).join('/') : undefined;
  } catch {
    return undefined;
  }
};
const repositoryName = (x) => x?.repository?.nameWithOwner || repoFromUrl(x?.url);
const numberKey = (x) =>
  x?.repo && Number.isSafeInteger(x.number) && x.number > 0 ? `${x.repo.toLowerCase()}#${x.number}` : null;
function issueLink(x, repo) {
  if (!x) return null;
  const link = { number: x.number, title: x.title, url: x.url, repo: repositoryName(x) || repo };
  return numberKey(link) ? link : null;
}
function uniqueLinks(links) {
  return [...new Map(links.filter(Boolean).map((x) => [numberKey(x), x])).values()];
}
function prIssueLinks(p) {
  // This live connection includes manually linked issues by default; unlike
  // historical CONNECTED_EVENT records, disconnected links are not retained.
  return uniqueLinks((p.closingIssuesReferences?.nodes || []).map((x) => issueLink(x, repositoryName(p))));
}
export function norm(p) {
  return {
    id: p.id,
    number: p.number,
    title: p.title,
    url: p.url,
    state: p.state,
    repo: repositoryName(p),
    updatedAt: p.updatedAt,
    mergedAt: p.mergedAt,
    linkedIssues: prIssueLinks(p),
    draft: p.isDraft,
    mergeable: p.mergeable,
    mergeState: p.mergeStateStatus,
    review: p.reviewDecision,
    head: p.headRefName,
    sha: p.headRefOid,
    base: p.baseRefName,
    baseSha: p.baseRefOid,
    headRepo: p.headRepository?.nameWithOwner,
    auto: !!p.autoMergeRequest,
    queued: p.isInMergeQueue,
    queueEnabled: p.isMergeQueueEnabled,
    queue: p.mergeQueueEntry,
    rollup: p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state,
    checks: p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || [],
  };
}
export const deps = (repo, id) =>
  pages(`repos/${repo}/issues/${id}/dependencies/blocked_by?per_page=100`).then((v) =>
    v
      .filter((d) => d.state === 'open')
      .map((d) => ({ number: d.number, title: d.title, url: d.html_url, repo: repoFromUrl(d.html_url) })),
  );
function eventLinks(issue) {
  const linked = new Map();
  for (const event of issue.timelineItems?.nodes || []) {
    const p = [event.subject, event.source].find((x) => x?.__typename === 'PullRequest');
    if (!p?.url) continue;
    if (event.__typename === 'DisconnectedEvent') linked.delete(p.url);
    else linked.set(p.url, p);
  }
  return [...linked.values()];
}
function issuePRs(x) {
  return [
    ...new Map(
      [...(x?.closedByPullRequestsReferences?.nodes || []), ...eventLinks(x || {})].map((p) => [
        p.url,
        norm(p),
      ]),
    ).values(),
  ];
}
export async function recentClosedIssues(repo, request = graph) {
  const [o, r] = repo.split('/');
  const q = `query($o:String!,$r:String!,$limit:Int!){repository(owner:$o,name:$r){issues(first:$limit,states:[CLOSED],orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url updatedAt stateReason issueType{name} labels(first:50){nodes{name color}} closedByPullRequestsReferences(first:12,includeClosedPrs:true){nodes{${fields}}} timelineItems(last:30,itemTypes:[CONNECTED_EVENT,DISCONNECTED_EVENT]){nodes{__typename ... on ConnectedEvent{source{__typename ... on PullRequest{${fields}}} subject{__typename ... on PullRequest{${fields}}}} ... on DisconnectedEvent{source{__typename ... on PullRequest{${fields}}} subject{__typename ... on PullRequest{${fields}}}}}}}}}}`;
  const data = (await request(q, { o, r, limit: DONE_LIMIT })).repository;
  if (!data) throw Error('Repository not accessible.');
  return data.issues.nodes.map((i) => ({
    repo,
    number: i.number,
    title: i.title,
    url: i.url,
    updatedAt: i.updatedAt,
    state: 'closed',
    reason: i.stateReason?.toLowerCase(),
    labels: i.labels?.nodes || [],
    type: i.issueType?.name,
    blockKnown: true,
    blockers: [],
    prs: issuePRs(i),
  }));
}
// PRs are an independent collection, not merely children of issue cards.
async function pullRequestPage(repo, state, cursor, request) {
  const [o, r] = repo.split('/');
  const q = `query($o:String!,$r:String!,$cursor:String,$first:Int!){repository(owner:$o,name:$r){pullRequests(first:$first,states:[${state}],after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{${boardPRFields}}}}}`;
  const data = (await request(q, { o, r, first: 20, ...(cursor ? { cursor } : {}) })).repository;
  if (!data?.pullRequests) throw Error('Repository pull requests are not accessible.');
  const result = data.pullRequests;
  if (!Array.isArray(result.nodes) || !result.pageInfo) throw Error('Incomplete pull request response.');
  if (
    result.pageInfo.hasNextPage &&
    (!result.nodes.length || !result.pageInfo.endCursor || result.pageInfo.endCursor === cursor)
  )
    throw Error('Invalid pull request page cursor.');
  const nodes = [];
  for (const raw of result.nodes) {
    const normalized = { ...norm(raw), repo: repositoryName(raw) || repo };
    if (
      !numberKey(normalized) ||
      normalized.state !== state ||
      normalized.repo.toLowerCase() !== repo.toLowerCase()
    )
      throw Error('Unexpected pull request identity or state.');
    if (
      state === 'MERGED' &&
      (!Number.isFinite(Date.parse(normalized.mergedAt)) ||
        !Number.isFinite(Date.parse(normalized.updatedAt)))
    )
      throw Error('Missing merge timestamp.');
    const links = raw.closingIssuesReferences?.pageInfo;
    if (links?.hasNextPage) {
      const seen = new Set();
      let next = links.endCursor;
      do {
        if (!next || seen.has(next)) throw Error('Invalid linked issue page cursor.');
        seen.add(next);
        const data = await request(
          `query($o:String!,$r:String!,$n:Int!,$cursor:String!){repository(owner:$o,name:$r){pullRequest(number:$n){closingIssuesReferences(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{${issueLinkFields}}}}}}`,
          { o, r, n: normalized.number, cursor: next },
        );
        const page = data.repository?.pullRequest?.closingIssuesReferences;
        if (
          !Array.isArray(page?.nodes) ||
          !page.pageInfo ||
          (page.pageInfo.hasNextPage && (!page.nodes.length || !page.pageInfo.endCursor))
        )
          throw Error('Linked issues are not accessible.');
        normalized.linkedIssues = uniqueLinks([
          ...normalized.linkedIssues,
          ...page.nodes.map((i) => issueLink(i, normalized.repo)),
        ]);
        next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (next);
    }
    nodes.push(normalized);
  }
  return { nodes, next: result.pageInfo.hasNextPage ? result.pageInfo.endCursor : null };
}
export async function openPullRequests(repo, request = graph) {
  let cursor = null;
  const items = new Map(),
    seen = new Set();
  do {
    if (seen.has(cursor)) throw Error('Repeated pull request page cursor.');
    seen.add(cursor);
    const page = await pullRequestPage(repo, 'OPEN', cursor, request);
    for (const p of page.nodes) items.set(numberKey(p), p);
    cursor = page.next;
    if (items.size > 1000) throw Error('This preview supports up to 1,000 open pull requests per view.');
  } while (cursor);
  return [...items.values()];
}
const mergeTime = (p) => Date.parse(p.mergedAt) || 0;
const latestMerged = (items) =>
  [...items].sort((a, b) => mergeTime(b) - mergeTime(a) || b.number - a.number).slice(0, DONE_LIMIT);
export async function recentMergedPullRequests(repo, request = graph) {
  // GitHub orders repository PRs by updatedAt (not mergedAt). A later merge
  // cannot have an earlier updatedAt, so keep paging until the oldest updated
  // timestamp seen is strictly earlier than the tenth newest merge time.
  let cursor = null;
  const items = new Map(),
    seen = new Set();
  do {
    if (seen.has(cursor)) throw Error('Repeated pull request page cursor.');
    seen.add(cursor);
    const page = await pullRequestPage(repo, 'MERGED', cursor, request);
    for (const p of page.nodes) items.set(numberKey(p), p);
    cursor = page.next;
    const latest = latestMerged(items.values()),
      last = page.nodes.at(-1);
    if (latest.length === DONE_LIMIT && last && Date.parse(last.updatedAt) < mergeTime(latest.at(-1)))
      return latest;
    if (items.size > 1000 && cursor) throw Error('Could not determine the ten latest merged pull requests.');
  } while (cursor);
  return latestMerged(items.values());
}

export function linkBoardPullRequests(repo, issues, pullRequests, mergedPullRequests) {
  const boardPRs = [...pullRequests, ...mergedPullRequests];
  const byKey = new Map(boardPRs.map((p) => [numberKey(p), p]));
  // Issue timelines include explicit connected events that may not be closing
  // references. Merge both directions, scoped by repository + number.
  for (const i of issues) {
    const issue = issueLink(i, i.repo || repo);
    for (const original of i.prs || []) {
      const p = byKey.get(numberKey(original));
      if (p && issue) p.linkedIssues = uniqueLinks([...(p.linkedIssues || []), issue]);
    }
  }
  for (const i of issues) {
    const key = numberKey({ repo: i.repo || repo, number: i.number });
    const attached = new Map((i.prs || []).map((p) => [numberKey(p) || p.url, p]));
    for (const p of boardPRs) {
      const pKey = numberKey(p);
      if (attached.has(pKey) || p.linkedIssues.some((link) => numberKey(link) === key)) attached.set(pKey, p);
    }
    i.prs = [...attached.values()];
  }
  return { issues, pullRequests, mergedPullRequests };
}
export async function board(repo, closed = false, { request = graph, list = pages, read = api } = {}) {
  const [owner, name] = repo.split('/');
  const results = [];
  let cursor = null;
  do {
    const q = `query($o:String!,$r:String!,$cursor:String){repository(owner:$o,name:$r){nameWithOwner autoMergeAllowed defaultBranchRef{name} issues(first:20,states:[OPEN],after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number blockedBy(first:30){totalCount nodes{number title url state repository{nameWithOwner}}} closedByPullRequestsReferences(first:12,includeClosedPrs:true){nodes{${fields}}} timelineItems(last:30,itemTypes:[CONNECTED_EVENT,DISCONNECTED_EVENT]){nodes{__typename ... on ConnectedEvent{source{__typename ... on PullRequest{${fields}}} subject{__typename ... on PullRequest{${fields}}}} ... on DisconnectedEvent{source{__typename ... on PullRequest{${fields}}} subject{__typename ... on PullRequest{${fields}}}}}}}}}}`;
    const data = (await request(q, { o: owner, r: name, ...(cursor ? { cursor } : {}) })).repository;
    if (!data) throw Error('Repository not accessible.');
    results.push(...data.issues.nodes);
    cursor = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
    if (results.length > 1000) throw Error('This preview supports up to 1,000 issues per view.');
  } while (cursor);
  const [raw, meta, recent, pullRequests, mergedPullRequests] = await Promise.all([
    list(`repos/${repo}/issues?state=open&per_page=100`),
    read(`repos/${repo}`),
    closed ? recentClosedIssues(repo, request) : [],
    openPullRequests(repo, request),
    recentMergedPullRequests(repo, request),
  ]);
  const lookup = new Map(results.map((x) => [x.number, x]));
  const issues = raw
    .filter((i) => !i.pull_request)
    .map((i) => {
      const x = lookup.get(i.number),
        dep = x?.blockedBy;
      const prs = issuePRs(x);
      return {
        repo,
        number: i.number,
        title: i.title,
        url: i.html_url,
        state: i.state,
        updatedAt: i.updated_at,
        reason: i.state_reason,
        status: i.status,
        labels: i.labels,
        type: i.type?.name,
        blockKnown: !!dep && dep.totalCount === dep.nodes.length,
        blockers:
          dep?.nodes
            .filter((d) => d.state === 'OPEN')
            .map((d) => ({ ...d, repo: repositoryName(d) || repo })) || [],
        prs,
      };
    });
  const visible = closed
    ? [
        ...issues.filter((i) => i.state === 'open' && i.status?.name !== 'Done'),
        ...recentDone([...issues, ...recent]),
      ]
    : issues;
  return {
    repo,
    default: meta.default_branch,
    auto: meta.allow_auto_merge,
    visibility: meta.visibility,
    canWrite: meta.permissions?.push === true && meta.archived !== true && meta.disabled !== true,
    ...linkBoardPullRequests(repo, visible, pullRequests, mergedPullRequests),
  };
}
export const pr = async (repo, n, options) => {
  const [o, r] = repo.split('/');
  return norm(
    (
      await graph(
        `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){${boardPRFields}}}}`,
        { o, r, n },
        options,
      )
    ).repository.pullRequest,
  );
};
// Use an auto-merge-only mutation during a repair; never fall back to an
// immediate merge or queue entry if the base advances between checks.
export async function enableAutoMergeOnly(id, sha, method, request = graph) {
  if (typeof id !== 'string' || !id || !/^[a-f0-9]{40}$/.test(sha || ''))
    throw Error('Could not identify the GitHub pull request and head commit.');
  if (method && !['SQUASH', 'MERGE', 'REBASE'].includes(method)) throw Error('Unknown GitHub merge method.');
  const methodVar = method ? ',$method:PullRequestMergeMethod' : '';
  const methodField = method ? ',mergeMethod:$method' : '';
  const data = await request(
    `mutation($id:ID!,$head:GitObjectID!${methodVar}){enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$head${methodField}}){pullRequest{id autoMergeRequest{enabledAt}}}}`,
    { id, head: sha, ...(method ? { method } : {}) },
  );
  const p = data?.enablePullRequestAutoMerge?.pullRequest;
  if (p?.id !== id || !p.autoMergeRequest?.enabledAt)
    throw Error('GitHub did not confirm that auto-merge was enabled.');
}
// GitHub's ready-for-review mutation does not take an expected head OID.
// The caller re-reads the PR immediately before the mutation; verify the
// returned identity and state too and never substitute a merge operation.
export async function publishDraftPR({ id, sha, repo }, request = graph) {
  if (
    typeof id !== 'string' ||
    !id ||
    !/^[a-f0-9]{40}$/.test(sha || '') ||
    !/^[\w][\w.-]*\/[\w][\w.-]*$/.test(repo || '')
  )
    throw Error('Could not verify the draft pull request identity.');
  const data = await request(
    'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id state isDraft headRefOid repository{nameWithOwner} isInMergeQueue mergeQueueEntry{state} autoMergeRequest{enabledAt}}}}',
    { id },
  );
  const p = data?.markPullRequestReadyForReview?.pullRequest;
  if (
    p?.id !== id ||
    p.state !== 'OPEN' ||
    p.isDraft !== false ||
    p.headRefOid !== sha ||
    p.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase() ||
    p.isInMergeQueue !== false ||
    p.mergeQueueEntry ||
    p.autoMergeRequest
  )
    throw Error(
      'GitHub did not confirm the expected ready-for-review state. Refresh the PR before retrying.',
    );
}
export async function disableAutoMerge(id, request = graph) {
  if (typeof id !== 'string' || !id) throw Error('Could not identify the GitHub pull request.');
  const data = await request(
    `mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id autoMergeRequest{enabledAt}}}}`,
    { id },
  );
  const p = data?.disablePullRequestAutoMerge?.pullRequest;
  if (p?.id !== id || p.autoMergeRequest !== null)
    throw Error('GitHub did not confirm that auto-merge was disabled.');
}
const json = async (path, method, obj) => {
  const args = Object.entries(obj).flatMap(([k, v]) => [typeof v === 'number' ? '-F' : '-f', k + '=' + v]);
  return api(path, '-X', method, ...args);
};
export async function closeCompletedIssue(repo, n, write = json) {
  if (!/^[\w][\w.-]*\/[\w][\w.-]*$/.test(repo) || !Number.isSafeInteger(n) || n < 1)
    throw Error('Choose an issue.');
  const issue = await write(`repos/${repo}/issues/${n}`, 'PATCH', {
    state: 'closed',
    state_reason: 'completed',
  });
  if (
    issue?.number !== n ||
    issue.pull_request ||
    issue.state !== 'closed' ||
    issue.state_reason !== 'completed'
  )
    throw Error('GitHub did not confirm the completed issue.');
  return issue;
}
export const status = (repo, n, id) => json(`repos/${repo}/issues/${n}`, 'PATCH', { status: id });
export const comment = (repo, n, body) => json(`repos/${repo}/issues/${n}/comments`, 'POST', { body });
export function labelWriter(request = api, cli = gh, write = json) {
  const known = new Set();
  return async (repo, n, name, add) => {
    const base = `repos/${repo}/issues/${n}/labels`;
    const endpoint = `repos/${repo}/labels/${encodeURIComponent(name)}`;
    if (!add) {
      try {
        await cli('api', '-X', 'DELETE', base + '/' + encodeURIComponent(name));
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      return;
    }
    const cacheKey = repo.toLowerCase() + '|' + name.toLowerCase();
    if (!known.has(cacheKey)) {
      try {
        await request(endpoint);
      } catch (e) {
        if (e.status !== 404) throw e;
        try {
          await write(`repos/${repo}/labels`, 'POST', {
            name,
            color: name === 'Automation Error' ? 'd93f42' : '7354ce',
          });
        } catch (create) {
          if (create.status !== 422) throw create;
          // Another job may have created the label since our lookup. Verify before reusing it.
          try {
            await request(endpoint);
          } catch {
            throw create;
          }
        }
      }
      known.add(cacheKey);
    }
    return write(base, 'POST', { 'labels[]': name });
  };
}
export const label = labelWriter();
