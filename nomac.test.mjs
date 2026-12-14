import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {transferBundle} from './nomac.mjs';

test('binary source crosses the authenticated files endpoint in size-limited, ordered parts',async()=>{
 const input=randomBytes(3846606),files=new Map();
 await transferBundle('ses_example',input,undefined,{
  write:async(url,{method,body})=>{
   assert.equal(url,'/mac/sessions/ses_example/files');assert.equal(method,'POST');
   assert.ok(JSON.stringify(body).length<3*1024*1024);
   files.set(body.path,Buffer.from(body.content_base64,'base64'));
  },
  run:async(id,argv)=>{
   assert.equal(id,'ses_example');assert.equal(argv[0],'/bin/sh');
   const received=Buffer.concat(argv.slice(5).map(p=>files.get(p)));
   assert.deepEqual(received,input);
   return {exit_code:0,stdout:createHash('sha256').update(received).digest('hex')+'  '+argv[4]};
  },
  wait:async(id,r)=>r,
 });
 assert.equal(files.size,2);
});

test('a corrupt or unassembled bundle cannot proceed to checkout',async()=>{
 await assert.rejects(transferBundle('ses_example',Buffer.from('source'),undefined,{
  write:async()=>({}),run:async()=>({exit_code:0,stdout:'wrong'}),wait:async(id,r)=>r,
 }),/could not assemble or verify/);
});
