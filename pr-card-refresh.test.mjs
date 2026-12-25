import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

test(
  'live PR action responds with one exact post-mutation read, or an accepted receipt if GitHub is delayed',
  { timeout: 20000 },
  async () => {
    const port = 4507,
      origin = 'http://127.0.0.1:' + port;
    const dir = mkdtempSync(tmpdir() + '/spectral-card-'),
      bin = dir + '/bin',
      log = dir + '/calls',
      state = dir + '/pr';
    const repo = 'org/project',
      sha = 'a'.repeat(40);
    mkdirSync(bin);
    writeFileSync(
      bin + '/gh',
      `#!/usr/bin/env node
const fs=require('fs'),args=process.argv.slice(2),out=x=>console.log(JSON.stringify(x));
const repo=${JSON.stringify(repo)},sha=${JSON.stringify(sha)},file=${JSON.stringify(state)},log=${JSON.stringify(log)};
const pageInfo={hasNextPage:false,endCursor:null};
const raw=JSON.parse(fs.readFileSync(file,'utf8'));
const p={id:'id',number:17,title:'PR',url:'https://github.com/'+repo+'/pull/17',state:'OPEN',updatedAt:'2026-01-01T00:00:00Z',repository:{nameWithOwner:repo},isDraft:false,isInMergeQueue:false,isMergeQueueEnabled:false,headRepository:{nameWithOwner:repo},headRefName:'feature',baseRefName:'main',headRefOid:sha,mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',closingIssuesReferences:{pageInfo,nodes:[]},...raw};
const write=p=>fs.writeFileSync(file,JSON.stringify(p)),record=x=>fs.appendFileSync(log,x+'\\n');
const query=args.find(x=>x.startsWith('query='))||'';
if(args[0]==='pr'&&args[1]==='merge'){
  record('mutation');
  if(args.includes('--auto')) p.autoMergeRequest={enabledAt:'now'};
  else if(p.isMergeQueueEnabled){p.isInMergeQueue=true;p.mergeQueueEntry={state:'QUEUED'};}
  else {p.state='MERGED';p.mergedAt='2026-01-01T00:00:01Z';}
  p.mutated=true;write(p);out({});
}else if(args[1]==='graphql'){
  if(query.includes('markPullRequestReadyForReview')){
    record('mutation');p.isDraft=false;p.mutated=true;write(p);out({data:{markPullRequestReadyForReview:{pullRequest:p}}});
  }else if(query.includes('disablePullRequestAutoMerge')){
    record('mutation');p.autoMergeRequest=null;p.mutated=true;write(p);out({data:{disablePullRequestAutoMerge:{pullRequest:p}}});
  }else if(query.includes('pullRequest(number:')){
    record(p.mutated?'post-read':'pre-read');
    if(p.mutated&&p.failRead){console.error('Connection failed');process.exit(1)}
    out({data:{repository:{pullRequest:p}}});
  }else if(query.includes('pullRequests(first:')){
    record('board');out({data:{repository:{pullRequests:{pageInfo,nodes:query.includes('states:[OPEN]')?[p]:[]}}}});
  }else{record('board');out({data:{repository:{nameWithOwner:repo,issues:{pageInfo,nodes:[]}}}})}
}else if(args.includes('repos/'+repo)){
  out({full_name:repo,default_branch:'main',permissions:{push:true},allow_auto_merge:true,allow_squash_merge:true});
}else if(args.some(x=>x.includes('/issues?')))out([[]]);
else if(args.includes('user'))out({login:'owner'});
else{record('unexpected');process.exit(1)}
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
      const post = (path, input) =>
        fetch(origin + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify(input),
        });
      for (const [kind, initial, expected] of [
        ['publish-draft', { isDraft: true }, { draft: false }],
        ['ready', { mergeStateStatus: 'BLOCKED' }, { auto: true }],
        ['disable-auto', { autoMergeRequest: { enabledAt: 'now' } }, { auto: false }],
        ['queue', { isMergeQueueEnabled: true }, { queued: true }],
        ['merge', {}, { state: 'MERGED' }],
        ['merge', { failRead: true }, null],
      ]) {
        writeFileSync(state, JSON.stringify(initial));
        writeFileSync(log, '');
        const operationId = crypto.randomUUID();
        const response = await post('/api/action', { repo, pr: 17, kind, sha, operationId });
        assert.equal(response.status, 200, kind);
        const result = await response.json();
        assert.equal(result.ok, true);
        if (expected) {
          assert.equal(result.pullRequest.number, 17);
          assert.equal(result.pullRequest.repo, repo);
          for (const [k, v] of Object.entries(expected)) assert.equal(result.pullRequest[k], v);
        } else assert.equal(result.pullRequest, undefined, 'failed confirmation is not a failed mutation');
        assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').slice(-3), [
          'pre-read',
          'mutation',
          'post-read',
        ]);
        const receipt = await (await post('/api/action-status', { operationId })).json();
        assert.equal(receipt.state, 'accepted');
        assert.equal(receipt.pullRequest, undefined, 'receipts retain no PR payload');
        assert.equal((await post('/api/action', { repo, pr: 17, kind, sha, operationId })).status, 503);
        assert.equal(readFileSync(log, 'utf8').match(/mutation/g).length, 1);
      }
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
