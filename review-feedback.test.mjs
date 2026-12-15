import {test} from 'node:test';
import assert from 'node:assert/strict';
import {selectFeedback,loadFeedback,verifyFeedback,reviewResults,publishFeedback,feedbackDigest} from './review-feedback.mjs';
import {repairAction,includesChecks,includesConflicts} from './core.mjs';
import {prompt,verifyRepairTarget} from './worker.mjs';

const repo='owner/project',n=4,owner='luis',link='https://github.com/'+repo+'/pull/'+n;
const comment=(id,login,body)=>
 ({id,user:{login},body,html_url:link+'#issuecomment-'+id});
const thread=(id,login,body,extras={})=>({id,path:'App.swift',line:4,isOutdated:false,isResolved:false,viewerCanResolve:true,comments:{nodes:[
 {id:id+'-root',author:{login},body,url:link+'#discussion_'+id}]},...extras});
const pick=(threads=[],discussion=[],reviews=[])=>selectFeedback({repo,n,owner,threads,discussion,reviews});
test('selects owner and reviewer feedback, ignores bot chatter and resolved threads, keeps outdated open threads',()=>{
 const t=[thread('rt1','claude','Empty values should stay empty.',{isOutdated:true}),thread('rt2','luis','Already fixed.',{isResolved:true}),thread('rt3','stranger','A suggestion')];
 const d=[comment(1,'luis','Please preserve the old default.'),comment(2,'claude[bot]','## Code review\n\nNo issues found. Checked the diff.'),comment(3,'github-actions[bot]','Looks like an error'),comment(4,'chatgpt-codex-connector[bot]','<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"has_any_findings":false,"has_unresolved_findings":false}} -->\nReview complete.'),
 comment(5,'luis','Thanks!'),comment(6,'chatgpt-codex-connector[bot]','The default case crashes on an empty list.')];
 const selected=pick(t,d,[{...comment(7,'luis','Use the existing transform.'),state:'CHANGES_REQUESTED'}]);
 assert.deepEqual(selected.map(c=>[c.type,c.id]),[['thread','rt1'],['comment','1'],['comment','6'],['review','7']]);
 assert.equal(selected[0].outdated,true);
 const next=pick(t,d.map(c=>c.id===1?{...c,body:'Different fix.'}:c));
 assert.notEqual(next[1].key,selected[1].key);
 assert.notEqual(feedbackDigest(next),feedbackDigest(selected));
 const marker='### Spectral review feedback\n\n<!-- spectral-handled:'+selected[1].key+' -->';
 assert.equal(pick(t,[...d,comment(8,'someone-else',marker)]).length,3);
 assert.equal(pick(t,[...d,comment(8,'luis',marker)]).length,2);
});
test('paginates native threads and keeps partially loaded threads ineligible for auto-resolution',async()=>{
 const first=thread('first','claude','Guard the empty input.'),last=thread('last','luis','Keep the sort stable.');
 first.comments.pageInfo={hasNextPage:true};
 const cursors=[];
 const result=await loadFeedback(repo,n,{
  user:async()=>({login:owner}),rest:async()=>[],
  request:async(_q,{cursor})=>{
   cursors.push(cursor);
   return {repository:{pullRequest:{reviewThreads:{nodes:cursor?[last]:[first],pageInfo:{hasNextPage:!cursor,endCursor:cursor?null:'next'}}}}};
  },
 });
 assert.deepEqual(cursors,[undefined,'next']);assert.deepEqual(result.map(c=>c.canResolve),[false,true]);
});
test('one action for any combination and feedback-only repair gets focused validation',()=>{
 const pending={rollup:'PENDING'},checks={rollup:'FAILURE'},conflicts={mergeable:'CONFLICTING'},both={...checks,...conflicts};
 assert.deepEqual([pending,checks,conflicts,both].map(p=>repairAction(p,1)),['fix-comments','fix-checks-comments','fix-conflicts-comments','fix-all']);
 assert.equal(repairAction(both,0),'fix-both');assert.ok(includesChecks('fix-all')&&includesConflicts('fix-all'));
 const selected=pick([thread('id','luis','Fix the empty input.')]);
 const work=prompt({kind:'fix-all'},{number:n},[],owner,'head','base',{},'','/tmp/checkout',false,selected);
 assert.match(work,/Merge the pinned base first/);assert.match(work,/Fix the empty input/);assert.match(work,/needs-decision/);
});
test('does not publish work for stale feedback or fix reviews on a queued PR',async()=>{
 const a=pick([thread('1','claude','Fix old behavior.')]), b=pick([thread('1','claude','New request.')]);
 await assert.rejects(verifyFeedback(repo,n,a,async()=>b),/Nothing was pushed/);
 await verifyFeedback(repo,n,a,async()=>a);
 const head='a'.repeat(40),info={repo,number:n,head,base:head,baseRef:'main',headRef:'work',reviewFeedback:true};
 const p={state:'OPEN',queued:false,sha:head,head:'work',base:'main',headRepo:repo,rollup:'SUCCESS'};
 await verifyRepairTarget(info,{readPR:async()=>p,readBranch:async()=>({commit:{sha:head}})});
 await assert.rejects(verifyRepairTarget(info,{readPR:async()=>({...p,queued:true})}),/entered the merge queue/);
});
test('publishes one summary, accounts for changes in the meantime, and resolves only verified published fixes',async()=>{
 const items=pick([thread('1','claude','Fix nil.'),thread('2','luis','Pick the fallback.'),thread('3','claude','Skips sharing.'),thread('4','claude','Fix the order.')],[comment(1,'luis','Keep the accent.')]);
 const valid=(i,status,paths=['App.swift'])=>({key:items[i].key,status,note:'Confirmed with AppTests.',paths});
 const rows=reviewResults(items,[valid(0,'fixed'),valid(1,'needs-decision'),valid(2,'fixed',['Other.swift']),valid(3,'fixed'),valid(4,'already-fixed',[])],
  {hasChanges:true,paths:['App.swift'],evidence:'Passed AppTests'});
 assert.deepEqual(rows.map(r=>r.status),['fixed','needs-decision','left-open','fixed','already-fixed']);
 const posts=[],calls=[];
 const skipped=await publishFeedback({repo,pull:n,expectedHead:'new',rows,evidence:'Passed AppTests',commit:'new'},{
  readPR:async()=>({state:'OPEN',queued:false,sha:'new'}),
  load:async()=>posts.length?items.filter(c=>c.id!=='4'):items,
  write:async(_r,_n,body)=>posts.push(body),
  request:async(_query,{id})=>{calls.push(id);return {resolveReviewThread:{thread:{isResolved:true}}};},
 });
 assert.deepEqual(calls,['1']);assert.equal(skipped,1);assert.equal(posts.length,1);
 assert.match(posts[0],/Needs your decision/);
 assert.match(posts[0],new RegExp('spectral-handled:'+items[4].key));
 assert.doesNotMatch(posts[0],new RegExp('spectral-handled:'+items[1].key));
});
