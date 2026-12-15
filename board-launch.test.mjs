import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('./public/board.js',import.meta.url),'utf8').replace(/^import[^\n]+\n/,'');
function setup(){
 const node={addEventListener(){},matches(){return false}};
 const calls=[],notices=[],confirmations=[];
 const context={
  document:{getElementById:()=>node},window:{addEventListener(){}},
  fetch:()=>new Promise(()=>{}),calls,notices,confirmations,
 };
 const invoke=runInNewContext(source+`
 repo='org/project';data={repo,writable:true,jobs:[]};
 draw=()=>{};load=async()=>{};
 notice=(msg,bad)=>notices.push({msg,bad});
 confirmInline=(...args)=>confirmations.push(args);
 req=async (path,body)=>{
  calls.push({path,body});
  if(body.kind==='fix-conflicts')throw Error('NoMac unavailable');
  return {run:{id:'new-job-'+body.issue,state:'running',issue:body.issue,pr:body.pr}};
 };
 (kind,issue,pr)=>act(kind,{number:issue},pr?{number:pr,sha:'expected'}:null);
 `,context);
 return {invoke,calls,notices,confirmations};
}
test('all live workflow buttons dispatch directly and show no launch banner',async()=>{
 const {invoke,calls,notices,confirmations}=setup();
 const jobs=['design','implement','fix-checks','fix-conflicts','fix-both'];
 for(const [idx,kind] of jobs.entries())await invoke(kind,idx+1,idx>=2?idx+11:undefined);
 assert.deepEqual(calls.map(c=>c.body.kind),jobs);
 assert.ok(calls.every(c=>c.path==='/api/action'));
 assert.equal(calls[4].body.sha,'expected');
 assert.equal(confirmations.length,0);
 assert.deepEqual(notices.filter(n=>n.msg).map(n=>[n.msg,n.bad]),[['NoMac unavailable',true]]);
 await invoke('fix-both',5,15);
 assert.equal(calls.length,5,'does not launch another repair on an active issue');
});
test('keep confirmations for merging, auto-merge, queueing, and closing not planned',async()=>{
 const {invoke,calls,confirmations}=setup();
 for(const kind of ['merge','ready','queue','not-planned'])await invoke(kind,1,kind==='not-planned'?undefined:10);
 assert.equal(calls.length,0);
 assert.equal(confirmations.length,4);
});
