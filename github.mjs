import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DONE_LIMIT,recentDone} from './core.mjs';
const exec=promisify(execFile);
export async function cmd(bin,args,opt={}){const {stdout}=await exec(bin,args,{maxBuffer:24*1024*1024,timeout:90000,...opt});return stdout}
export function githubError(e){
 const raw=String(e.stderr||e.message).trim();
 const status=Number(raw.match(/\bHTTP (\d{3})\b/)?.[1])||undefined;
 let detail='';
 try{
  const payload=JSON.parse(e.stdout);
  detail=Array.isArray(payload.errors)?payload.errors.slice(0,4).map(x=>
   typeof x==='object'&&x!==null?[x.resource,x.field,x.code].filter(v=>typeof v==='string'&&/^[\w.-]{1,60}$/.test(v)).join(' '):''
  ).filter(Boolean).join('; '):'';
 }catch{}
 const err=Error(raw.slice(0,400)+(detail?' ['+detail+']':''));
 err.status=status;return err;
}
export async function gh(...args){try{return await cmd('gh',args)}catch(e){throw githubError(e)}}
export const api=async(path,...args)=>JSON.parse(await gh('api','-H','X-GitHub-Api-Version: 2026-03-10',path,...args)||'null');
export const pages=async path=>(JSON.parse(await gh('api','--paginate','--slurp','-H','X-GitHub-Api-Version: 2026-03-10',path))).flat();
export async function graph(query,vars={}){
 const args=Object.entries(vars).flatMap(([k,v])=>[typeof v==='number'||v===null?'-F':'-f',k+'='+(v??'null')]);
 const r=JSON.parse(await gh('api','graphql','-f','query='+query,...args));if(r.errors?.length)throw Error(r.errors.map(e=>e.message).join('; '));return r.data;
}
const fields=`id number title url state isDraft mergeable mergeStateStatus reviewDecision headRefName headRefOid baseRefName baseRefOid isInMergeQueue isMergeQueueEnabled mergeQueueEntry{position state} autoMergeRequest{enabledAt} headRepository{nameWithOwner} commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:50){nodes{... on CheckRun{name conclusion status detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}`;
export function norm(p){return {id:p.id,number:p.number,title:p.title,url:p.url,state:p.state,draft:p.isDraft,mergeable:p.mergeable,mergeState:p.mergeStateStatus,review:p.reviewDecision,head:p.headRefName,sha:p.headRefOid,base:p.baseRefName,baseSha:p.baseRefOid,headRepo:p.headRepository?.nameWithOwner,auto:!!p.autoMergeRequest,queued:p.isInMergeQueue,queueEnabled:p.isMergeQueueEnabled,queue:p.mergeQueueEntry,rollup:p.commits.nodes[0]?.commit.statusCheckRollup?.state,checks:p.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes||[]}}
export const deps=(repo,id)=>pages(`repos/${repo}/issues/${id}/dependencies/blocked_by?per_page=100`).then(v=>v.filter(d=>d.state==='open').map(d=>({number:d.number,title:d.title,url:d.html_url})));
function eventLinks(issue){return (issue.timelineItems?.nodes||[]).map(x=>x.subject).filter(x=>x?.__typename==='PullRequest')}
function issuePRs(x){
 return [...new Map([...x?.closedByPullRequestsReferences?.nodes||[],...eventLinks(x||{})].map(p=>[p.url,norm(p)])).values()];
}
export async function recentClosedIssues(repo,request=graph){
 const [o,r]=repo.split('/');
 const q=`query($o:String!,$r:String!,$limit:Int!){repository(owner:$o,name:$r){issues(first:$limit,states:[CLOSED],orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url updatedAt stateReason issueType{name} labels(first:50){nodes{name color}} closedByPullRequestsReferences(first:12,includeClosedPrs:true){nodes{${fields}}} timelineItems(last:30,itemTypes:[CONNECTED_EVENT]){nodes{... on ConnectedEvent{subject{__typename ... on PullRequest{${fields}}}}}}}}}}`;
 const data=(await request(q,{o,r,limit:DONE_LIMIT})).repository;
 if(!data)throw Error('Repository not accessible.');
 return data.issues.nodes.map(i=>({number:i.number,title:i.title,url:i.url,updatedAt:i.updatedAt,state:'closed',
  reason:i.stateReason?.toLowerCase(),labels:i.labels?.nodes||[],type:i.issueType?.name,blockKnown:true,blockers:[],prs:issuePRs(i)}));
}
export async function board(repo,closed=false){
 const [owner,name]=repo.split('/');const results=[];let cursor=null;
 do {
 const q=`query($o:String!,$r:String!,$cursor:String){repository(owner:$o,name:$r){nameWithOwner autoMergeAllowed defaultBranchRef{name} issues(first:20,states:[OPEN],after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number blockedBy(first:30){totalCount nodes{number title url state}} closedByPullRequestsReferences(first:12,includeClosedPrs:true){nodes{${fields}}} timelineItems(last:30,itemTypes:[CONNECTED_EVENT]){nodes{... on ConnectedEvent{subject{__typename ... on PullRequest{${fields}}}}}}}}}}`;
 const data=(await graph(q,{o:owner,r:name,...(cursor?{cursor}:{})})).repository;
 if(!data)throw Error('Repository not accessible.');
 results.push(...data.issues.nodes);cursor=data.issues.pageInfo.hasNextPage?data.issues.pageInfo.endCursor:null;
 if(results.length>1000)throw Error('This preview supports up to 1,000 issues per view.');
 }while(cursor);
 const [raw,meta,recent]=await Promise.all([pages(`repos/${repo}/issues?state=open&per_page=100`),api(`repos/${repo}`),closed?recentClosedIssues(repo):[]]);
 const lookup=new Map(results.map(x=>[x.number,x]));
 const issues=raw.filter(i=>!i.pull_request).map(i=>{
 const x=lookup.get(i.number), dep=x?.blockedBy;
 const prs=issuePRs(x);
 return {number:i.number,title:i.title,url:i.html_url,state:i.state,updatedAt:i.updated_at,reason:i.state_reason,status:i.status,labels:i.labels,type:i.type?.name,blockKnown:!!dep&&dep.totalCount===dep.nodes.length,blockers:dep?.nodes.filter(d=>d.state==='OPEN')||[],prs};
 });
 return {repo,default:meta.default_branch,auto:meta.allow_auto_merge,visibility:meta.visibility,issues:closed?[...issues.filter(i=>i.state==='open'&&i.status?.name!=='Done'),...recentDone([...issues,...recent])]:issues};
}
export const pr=async(repo,n)=>{const [o,r]=repo.split('/');return norm((await graph(`query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){${fields}}}}`,{o,r,n})).repository.pullRequest)};
// Use an auto-merge-only mutation during a repair; never fall back to an
// immediate merge or queue entry if the base advances between checks.
export async function enableAutoMergeOnly(id,sha,method,request=graph){
 if(typeof id!=='string'||!id||!/^[a-f0-9]{40}$/.test(sha||''))throw Error('Could not identify the GitHub pull request and head commit.');
 if(method&&!['SQUASH','MERGE','REBASE'].includes(method))throw Error('Unknown GitHub merge method.');
 const methodVar=method?',$method:PullRequestMergeMethod':'';
 const methodField=method?',mergeMethod:$method':'';
 const data=await request(`mutation($id:ID!,$head:GitObjectID!${methodVar}){enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$head${methodField}}){pullRequest{id autoMergeRequest{enabledAt}}}}`,{id,head:sha,...(method?{method}:{})});
 const p=data?.enablePullRequestAutoMerge?.pullRequest;
 if(p?.id!==id||!p.autoMergeRequest?.enabledAt)throw Error('GitHub did not confirm that auto-merge was enabled.');
}
export async function disableAutoMerge(id,request=graph){
 if(typeof id!=='string'||!id)throw Error('Could not identify the GitHub pull request.');
 const data=await request(`mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id autoMergeRequest{enabledAt}}}}`,{id});
 const p=data?.disablePullRequestAutoMerge?.pullRequest;
 if(p?.id!==id||p.autoMergeRequest!==null)throw Error('GitHub did not confirm that auto-merge was disabled.');
}
const json=async(path,method,obj)=>{const args=Object.entries(obj).flatMap(([k,v])=>[typeof v==='number'?'-F':'-f',k+'='+v]);return api(path,'-X',method,...args);}
export const status=(repo,n,id)=>json(`repos/${repo}/issues/${n}`,'PATCH',{status:id});
export const comment=(repo,n,body)=>json(`repos/${repo}/issues/${n}/comments`,'POST',{body});
export function labelWriter(request=api,cli=gh,write=json){
 const known=new Set();
 return async (repo,n,name,add)=>{
  const base=`repos/${repo}/issues/${n}/labels`;
  const endpoint=`repos/${repo}/labels/${encodeURIComponent(name)}`;
  if(!add){try{await cli('api','-X','DELETE',base+'/'+encodeURIComponent(name))}catch(e){if(e.status!==404)throw e}return}
  const cacheKey=repo.toLowerCase()+'|'+name.toLowerCase();
  if(!known.has(cacheKey)){
   try{await request(endpoint)}catch(e){
    if(e.status!==404)throw e;
    try{await write(`repos/${repo}/labels`,'POST',{name,color:name==='Automation Error'?'d93f42':'7354ce'})}
    catch(create){
     if(create.status!==422)throw create;
     // Another job may have created the label since our lookup. Verify before reusing it.
     try{await request(endpoint)}catch{throw create}
    }
   }
   known.add(cacheKey);
  }
  return write(base,'POST',{'labels[]':name});
 };
}
export const label=labelWriter();
