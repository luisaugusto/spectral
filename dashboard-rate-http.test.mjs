import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { prActionVersion } from './core.mjs';

test(
  'board and on-demand feedback share cached reads; GraphQL exhaustion retains stale snapshot and blocks live action',
  { timeout: 20000 },
  async () => {
    const port = 4498,
      origin = 'http://127.0.0.1:' + port,
      dir = mkdtempSync(tmpdir() + '/spectral-rate-'),
      bin = dir + '/bin',
      calls = dir + '/calls';
    mkdirSync(bin);
    const sha = 'a'.repeat(40);
    writeFileSync(
      bin + '/gh',
      `#!/usr/bin/env node
const fs=require('fs'),args=process.argv.slice(2),out=x=>console.log(JSON.stringify(x)),path=${JSON.stringify(calls)},flag=${JSON.stringify(dir + '/limited')};
const broken=${JSON.stringify(dir + '/broken')};
const endpoint=args.find(x=>x.startsWith('repos/')),repo='org/project';
const pageInfo={hasNextPage:false,endCursor:null},p={id:'id',number:17,title:'PR',url:'https://github.com/org/project/pull/17',state:'OPEN',updatedAt:'2026-01-01T00:00:00Z',repository:{nameWithOwner:repo},isDraft:false,isInMergeQueue:false,headRepository:{nameWithOwner:repo},headRefOid:${JSON.stringify(sha)},closingIssuesReferences:{pageInfo,nodes:[]}};
if(args[1]==='graphql'){
 const query=args.find(x=>x.startsWith('query='))||'';
 const mode=query.includes('reviewThreads')?'feedback':'board';fs.appendFileSync(path,mode+'\\n');
 if(fs.existsSync(broken)){console.error('ENOENT: /Users/private/workspace/secret.json at openSync (node:fs:123)');process.exit(1);}
 if(fs.existsSync(flag)){console.log('HTTP/2.0 200 OK\\nX-Ratelimit-Remaining: 0\\nX-Ratelimit-Reset: '+Math.ceil(Date.now()/1000+600)+'\\n');out({errors:[{message:'API rate limit already exceeded'}]});}
 else if(mode==='feedback')out({data:{repository:{pullRequest:{reviewThreads:{pageInfo,nodes:[]}}}}});
 else if(query.includes('pullRequests(first:'))out({data:{repository:{pullRequests:{pageInfo,nodes:query.includes('states:[OPEN]')?[p]:[]}}}});
 else out({data:{repository:{nameWithOwner:repo,issues:{pageInfo,nodes:[]}}}});
}else if(endpoint==='repos/'+repo){fs.appendFileSync(path,'meta\\n');out({full_name:repo,default_branch:'main',permissions:{push:true},allow_auto_merge:true})}
else if(endpoint?.includes('/comments?')||endpoint?.includes('/reviews?'))out([[]]);
else if(endpoint?.includes('/issues?'))out([[{number:1,title:'Unrelated issue',state:'open',labels:[],html_url:'https://github.com/org/project/issues/1'}]]);
else if(endpoint?.endsWith('/issues/1'))out(args.includes('PATCH')?{number:1,state:'closed',state_reason:'completed'}:{number:1,state:'open'});
else if(args.includes('user'))out({login:'owner'});
else{fs.appendFileSync(path,'unexpected\\n');process.exit(1)}
`,
      { mode: 0o700 },
    );
    const env = {
      ...process.env,
      PORT: String(port),
      SPECTRAL_DATA: dir,
      PATH: bin + ':' + process.env.PATH,
    };
    delete env.SPECTRAL_LIVE_REPOS;
    const server = spawn(process.execPath, ['server.mjs'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await Promise.race([once(server.stdout, 'data'), sleep(1000)]);
      const { token } = await (await fetch(origin + '/api/config')).json();
      const board = (fresh = false) =>
        fetch(origin + '/api/board?repo=org%2Fproject&closed=1' + (fresh ? '&fresh=1' : '')).then((r) =>
          r.json(),
        );
      const post = (url, data) =>
        fetch(origin + url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ repo: 'org/project', ...data }),
        });
      const entries = () => readFileSync(calls, 'utf8').trim().split('\n');
      const initial = await Promise.all([board(), board(), board(true)]);
      assert.ok(initial.every((b) => b.pullRequests.length === 1 && b.refresh.stale === false));
      const first = entries();
      assert.equal(first.filter((x) => x === 'board').length, 4);
      assert.equal(first.filter((x) => x === 'feedback').length, 0);
      const version = prActionVersion(initial[0].pullRequests[0]);
      const feedback = () => post('/api/pr-feedback', { pr: 17, prVersion: version }).then((r) => r.json());
      const rows = await Promise.all([feedback(), feedback(), feedback()]);
      assert.ok(rows.every((r) => r.count === 0 && !r.stale && r.digest));
      assert.equal(
        entries().filter((x) => x === 'board').length,
        4,
        'no redundant board query for review feedback',
      );
      assert.equal(entries().filter((x) => x === 'feedback').length, 1, 'coalesced per-PR review request');
      // Another action in the same repository invalidates the dashboard during
      // a still-open PR menu. No manual page reload or 60-second wait is needed.
      assert.equal((await post('/api/action', { issue: 1, kind: 'close-done' })).status, 200);
      const afterAction = entries().filter((x) => x === 'board').length;
      const recovered = await Promise.all([feedback(), feedback(), board()]);
      assert.ok(recovered[0].digest && recovered[1].digest && !recovered[0].stale && !recovered[1].stale);
      assert.equal(
        entries().filter((x) => x === 'board').length,
        afterAction + 4,
        'one shared closed=true presentation refresh',
      );
      assert.equal(
        entries().filter((x) => x === 'feedback').length,
        2,
        'only requested PR feedback refreshed',
      );
      const changedCard = await post('/api/pr-feedback', { pr: 17, prVersion: 'old card' }).then((r) =>
        r.json(),
      );
      assert.equal(changedCard.refreshBoard, true);
      assert.equal(changedCard.stale, true);
      assert.equal(changedCard.retryAt, null);

      writeFileSync(dir + '/broken', '1');
      const rawFailure = await post('/api/action', { pr: 17, sha, kind: 'queue' });
      assert.equal(rawFailure.status, 400);
      const rawError = (await rawFailure.json()).error;
      assert.match(rawError, /operation could not be completed/);
      assert.doesNotMatch(rawError, /private|secret|openSync|ENOENT/);
      rmSync(dir + '/broken');
      writeFileSync(dir + '/limited', '1');
      const stale = await board(true);
      assert.equal(stale.refresh.stale, true);
      assert.equal(stale.pullRequests[0].number, 17);
      assert.ok(stale.refresh.retryAt > Date.now());
      const count = entries().length;
      await Promise.all([board(true), board(), board()]);
      assert.equal(entries().length, count, 'cooldown suppresses repeated GraphQL reads');
      const staleMenu = await feedback();
      assert.equal(staleMenu.stale, true);
      assert.equal(staleMenu.boardStale, true);
      assert.ok(staleMenu.retryAt > Date.now());
      assert.match(staleMenu.error, /rate limit/i);
      assert.equal(staleMenu.count, undefined, 'not silently zero');
      assert.equal(entries().length, count, 'menu does not bypass cooldown');
      const denied = await post('/api/action', { pr: 17, sha, kind: 'queue' });
      assert.equal(denied.status, 400, 'stale board never authorizes mutation');
      assert.equal(entries().filter((x) => x === 'unexpected').length, 0);
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
