import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext as vm} from 'node:vm';
import {JOBS,prState as pstatus,repairAction,canQueue,canEnableAutoMerge} from './core.mjs';
const runInNewContext=(src,ctx)=>vm(src,{JOBS,pstatus,repairAction,canQueue,canEnableAutoMerge,...ctx});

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
 (kind,issue,pr,feedback)=>act(kind,{number:issue},pr?{number:pr,sha:'expected'}:null,undefined,null,false,feedback);
 `,context);
 return {invoke,calls,notices,confirmations};
}
test('all live workflow buttons dispatch directly and show no launch banner',async()=>{
 const {invoke,calls,notices,confirmations}=setup();
 const jobs=Object.keys(JOBS);
 for(const [idx,kind] of jobs.entries())await invoke(kind,idx+1,idx>=2?idx+11:undefined,idx>=5?'feedback-snapshot':undefined);
 assert.deepEqual(calls.map(c=>c.body.kind),jobs);
 assert.ok(calls.every(c=>c.path==='/api/action'));
 assert.equal(calls[4].body.sha,'expected');
 assert.equal(confirmations.length,0);
 assert.deepEqual(notices.filter(n=>n.msg).map(n=>[n.msg,n.bad]),[['NoMac unavailable',true]]);
 assert.equal(calls[5].body.feedback,'feedback-snapshot');
 await invoke('fix-both',5,15);
 assert.equal(calls.length,jobs.length,'does not launch another repair on an active issue');
});
test('keep confirmations for merging, queueing, and closing not planned',async()=>{
 const {invoke,calls,confirmations}=setup();
 for(const kind of ['merge','queue','not-planned'])await invoke(kind,1,kind==='not-planned'?undefined:10);
 assert.equal(calls.length,0);
 assert.equal(confirmations.length,3);
});

test('Merge when Ready enables auto-merge directly with no banner',async()=>{
 const {invoke,calls,notices,confirmations}=setup();
 await invoke('ready',1,10);
 assert.equal(calls.length,1);
 assert.equal(calls[0].body.kind,'ready');
 assert.equal(calls[0].body.sha,'expected');
 assert.equal(confirmations.length,0);
 assert.ok(notices.every(n=>!n.msg));
});

test('desktop alerts are opt-in, generic and not repeated by the next poll',async()=>{
 const stub={addEventListener(){}};
 const storage=new Map(), shown=[];
 // Initialize from the current feed on first view and never replay its history.
 const context={
  document:{getElementById:()=>stub},window:{addEventListener(){}},fetch:()=>new Promise(()=>{}),
  localStorage:{getItem:key=>storage.get(key)??null,setItem:(k,v)=>storage.set(k,String(v))},
  Notification:class{static permission='granted';constructor(title,options){shown.push({title,...options})}},
  events:[{id:1,kind:'issue',to:'Sensitive title'}],
 };
 const app=runInNewContext(source+`
 repo='org/project';drawNotifications=()=>{};
 req=async()=>({events,issueSync:true,supported:true});
 ({pollNotifications,enable:()=>writeLocal(notifySettings,'on')});
 `,context);
 await app.pollNotifications();
 context.events.push({id:2,kind:'job',title:'Job completed'});
 await app.pollNotifications();
 assert.equal(shown.length,0);
 app.enable();
 context.events.push({id:3,kind:'issue',to:'Sensitive title'});
 await app.pollNotifications();await app.pollNotifications();
 assert.equal(shown.length,1);
 assert.equal(shown[0].body,'An issue moved to a different status.');
});

test('toasts dismiss or expire without hiding errors on a timer',()=>{
 const nodes=new Map();
 const lookup=id=>{
  if(!nodes.has(id))nodes.set(id,{addEventListener(){},setAttribute(key,value){this[key]=value;}});
  return nodes.get(id);
 };
 const timers=new Map();let id=0;
 const open=runInNewContext(source+'\nnotice;',{
  document:{getElementById:lookup},window:{addEventListener(){}},fetch:()=>new Promise(()=>{}),
  setTimeout:callback=>{timers.set(++id,callback);return id;},clearTimeout:id=>timers.delete(id),
 });
 open('Saved');
 assert.equal(lookup('notice').className,'toast');
 assert.equal(lookup('notice').hidden,false);
 assert.equal(lookup('toast-message').textContent,'Saved');
 assert.equal(lookup('toast-message').role,'status');
 assert.equal(timers.size,1);
 [...timers.values()][0]();
 assert.equal(lookup('notice').hidden,true);
 open('Could not save',true);
 assert.equal(lookup('toast-message').role,'alert');
 assert.equal(timers.size,0);
 open('');
 assert.equal(lookup('notice').hidden,true);
});
