import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

test(
  'default live mode enables multiple writable repos, but rechecks push permission before writes',
  { timeout: 12000 },
  async () => {
    const port = 4491,
      origin = 'http://127.0.0.1:' + port,
      dir = mkdtempSync(tmpdir() + '/spectral-access-'),
      bin = dir + '/bin',
      calls = dir + '/events';
    mkdirSync(bin);
    writeFileSync(
      bin + '/gh',
      `#!/usr/bin/env node
const fs=require('node:fs');const args=process.argv.slice(2);const out=x=>console.log(JSON.stringify(x));
const key=args.find(x=>x.startsWith('repos/'));
const repo=key?.split('/').slice(1,3).join('/');
if(args[1]==='graphql'){
 const query=args.find(x=>x.startsWith('query=')),owner=args.find(x=>x.startsWith('o='))?.slice(2),name=args.find(x=>x.startsWith('r='))?.slice(2),r=owner+'/'+name;
 const pageInfo={hasNextPage:false,endCursor:null};
 if(query.includes('pullRequests(first:'))out({data:{repository:{pullRequests:{pageInfo,nodes:[]}}}});
 else if(query.includes('states:[CLOSED]'))out({data:{repository:{issues:{nodes:[]}}}});
 else out({data:{repository:{nameWithOwner:r,issues:{pageInfo,nodes:[{number:1,blockedBy:{totalCount:0,nodes:[]}}]}}}});
}else if(key&&key===('repos/'+repo)){
 if(repo==='org/missing')process.exit(1);
 const push=repo!=='org/readonly'&&!(fs.existsSync(${JSON.stringify(dir + '/revoked')})&&repo==='org/first');
 out({full_name:repo,default_branch:'main',permissions:{push},archived:repo==='org/archived',allow_auto_merge:true,visibility:'private'});
}else if(key&&key.endsWith('/issues/1')&&args.includes('PATCH')){
 fs.appendFileSync(${JSON.stringify(calls)},repo+'\\n');out({number:1,state:'closed',state_reason:'completed'});
}else if(key&&key.endsWith('/issues/1'))out({number:1,state:'open'});
else if(key&&key.includes('/issues?'))out([[{number:1,title:'Task',html_url:'https://github.com/'+repo+'/issues/1',state:'open',labels:[]}]]);
else process.exit(1);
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
      const board = (repo) =>
        fetch(origin + '/api/board?repo=' + encodeURIComponent(repo)).then((r) => r.json());
      const close = (repo) =>
        fetch(origin + '/api/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, 'x-spectral-token': token },
          body: JSON.stringify({ repo, issue: 1, kind: 'close-done' }),
        });
      assert.equal((await board('org/first')).writable, true);
      assert.equal((await board('org/second')).writable, true);
      assert.equal((await board('org/readonly')).writable, false);
      assert.equal((await board('org/archived')).writable, false);
      assert.equal((await close('org/first')).status, 200);
      assert.equal((await close('org/second')).status, 200);
      assert.equal((await close('org/readonly')).status, 400);
      assert.equal((await close('org/archived')).status, 400);
      assert.equal((await close('org/missing')).status, 400);
      writeFileSync(dir + '/revoked', '1');
      assert.equal(
        (await close('org/first')).status,
        400,
        'cached writable board must not authorize revoked access',
      );
      assert.equal(readFileSync(calls, 'utf8'), 'org/first\norg/second\n');
    } finally {
      server.kill('SIGTERM');
      await once(server, 'exit');
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
