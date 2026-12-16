import {test} from 'node:test';
import assert from 'node:assert/strict';
import {githubError,labelWriter,disableAutoMerge} from './github.mjs';

const err=status=>Object.assign(Error('gh: Validation Failed (HTTP '+status+')'),{status});
test('existing GitHub labels are reused after a Spectral restart',async()=>{
 const calls=[];
 const label=labelWriter(async(path)=>calls.push(['get',path]),null,async(path,method,data)=>calls.push([method,path,data]));
 await label('org/repo',135,'Fixing Conflicts',true);
 await label('org/repo',135,'Fixing Conflicts',true);
 assert.deepEqual(calls,[
  ['get','repos/org/repo/labels/Fixing%20Conflicts'],
  ['POST','repos/org/repo/issues/135/labels',{'labels[]':'Fixing Conflicts'}],
  ['POST','repos/org/repo/issues/135/labels',{'labels[]':'Fixing Conflicts'}],
 ]);
});
test('a 422 while creating a label is accepted only if the label now exists',async()=>{
 for(const present of [true,false]){
  let reads=0, attaches=0;
  const label=labelWriter(async()=>{if(++reads===1||!present)throw err(404);return {name:'Fixing Conflicts'}},null,async path=>{
   if(path==='repos/org/repo/labels')throw err(422);
   attaches++;
  });
  if(present)await label('org/repo',135,'Fixing Conflicts',true);
  else await assert.rejects(label('org/repo',135,'Fixing Conflicts',true),{status:422});
  assert.equal(reads,2);assert.equal(attaches,Number(present));
 }
});
test('GitHub errors keep safe structured validation codes',()=>{
 const e=githubError({stderr:'gh: Validation Failed (HTTP 422)',stdout:JSON.stringify({errors:[{resource:'Label',field:'name',code:'already_exists',message:'do not echo values'}]})});
 assert.equal(e.status,422);assert.match(e.message,/Label name already_exists/);assert.doesNotMatch(e.message,/do not echo/);
});

test('disable auto-merge uses only the standalone GitHub mutation',async()=>{
 const request=async(query,vars)=>{
  assert.match(query,/disablePullRequestAutoMerge/);
  assert.doesNotMatch(query,/dequeuePullRequest|mergePullRequest/);
  assert.deepEqual(vars,{id:'PR_test'});
  return {disablePullRequestAutoMerge:{pullRequest:{id:'PR_test',autoMergeRequest:null}}};
 };
 await disableAutoMerge('PR_test',request);
 await assert.rejects(disableAutoMerge('PR_test',async()=>({})),/did not confirm/);
});


test('closed issue lookup requests only the ten most recently updated issues, preserving card fields',async()=>{
 const {recentClosedIssues}=await import('./github.mjs');
 const found=await recentClosedIssues('org/project',async(query,vars)=>{
  assert.deepEqual(vars,{o:'org',r:'project',limit:10});
  assert.match(query,/states:\[CLOSED\]/);
  assert.match(query,/UPDATED_AT,direction:DESC/);
  return {repository:{issues:{nodes:[{number:7,title:'Done',stateReason:'COMPLETED',updatedAt:'2026-12-15',issueType:{name:'Task'},labels:{nodes:[{name:'ci',color:'000000'}]}}]}}};
 });
 assert.deepEqual(found.map(x=>[x.number,x.state,x.updatedAt,x.reason,x.type,x.labels[0].name]),[[7,'closed','2026-12-15','completed','Task','ci']]);
});

test('auto-merge during a repair uses the standalone mutation pinned to the current head',async()=>{
 const {enableAutoMergeOnly}=await import('./github.mjs');
 const head='a'.repeat(40);
 await enableAutoMergeOnly('PR_test',head,null,async(query,vars)=>{
  assert.match(query,/enablePullRequestAutoMerge/);
  assert.match(query,/expectedHeadOid:\$head/);
  assert.doesNotMatch(query,/mergePullRequest|enqueuePullRequest|mergeMethod/);
  assert.deepEqual(vars,{id:'PR_test',head});
  return {enablePullRequestAutoMerge:{pullRequest:{id:'PR_test',autoMergeRequest:{enabledAt:'now'}}}};
 });
 await assert.rejects(enableAutoMergeOnly('PR_test',head,'SQUASH',async()=>({})),/did not confirm/);
});

test('all Spectral job kinds use short, comma-free GitHub labels',async()=>{
 const {JOBS,staleJobLabels}=await import('./core.mjs');
 assert.equal(JOBS['fix-all'],'Fixing PR and Review Comments');
 for(const name of Object.values(JOBS)){
  assert.match(name,/^[A-Za-z ]{1,40}$/);
  assert.deepEqual(staleJobLabels([{name}], 'fix-all'),[name]);
 }
});
