export const columns=['Backlog','Todo','In progress','In review','Done'];
export const statusName=i=>i.state==='closed'?'Done':(columns.includes(i.status?.name)?i.status.name:'Backlog');
export const DONE_LIMIT=10;
export const recentDone=issues=>issues.filter(i=>statusName(i)==='Done').sort((a,b)=>
 (Date.parse(b.updatedAt)||0)-(Date.parse(a.updatedAt)||0)||b.number-a.number).slice(0,DONE_LIMIT);
export const closedIssuesUrl=repo=>validRepo(repo)&&repo!=='demo/spectral'?
 'https://github.com/'+repo+'/issues?q='+encodeURIComponent('is:issue is:closed sort:updated-desc'):null;
export const JOBS={'design':'design pending','implement':'implementing','fix-checks':'Fixing Signals','fix-conflicts':'Fixing Conflicts','fix-both':'Fixing Conflicts and Signals','fix-comments':'Addressing Review Comments','fix-checks-comments':'Fixing Checks and Review Comments','fix-conflicts-comments':'Fixing Conflicts and Review Comments','fix-all':'Fixing PR and Review Comments'};
const transientJobLabels=new Set(['automation error',...Object.values(JOBS).map(n=>n.toLowerCase())]);
export const staleJobLabels=(labels,kind)=>labels.map(l=>l.name).filter(name=>transientJobLabels.has(name.toLowerCase())||(kind==='design'&&name.toLowerCase()==='design ready'));

// GitHub reports UNSTABLE when a non-passing status does not block merging.
// Check the merge state, not the rollup of optional and required checks combined.
const mergeAllowed=p=>p?.state==='OPEN'&&!p.draft&&p.mergeable==='MERGEABLE'&&
 ['CLEAN','HAS_HOOKS','UNSTABLE'].includes(p.mergeState)&&!['REVIEW_REQUIRED','CHANGES_REQUESTED'].includes(p.review);

export function prState(p){
 const conflict=p.mergeable==='CONFLICTING', failed=p.rollup==='FAILURE'||p.rollup==='ERROR', running=p.rollup==='PENDING'||p.rollup==='EXPECTED';
 const merge=mergeAllowed(p);
 return {conflict,failed,running,merge,repair:conflict&&failed?'fix-both':conflict?'fix-conflicts':failed?'fix-checks':null};
}
export const includesFeedback=kind=>['fix-comments','fix-checks-comments','fix-conflicts-comments','fix-all'].includes(kind);
export const includesConflicts=kind=>['fix-conflicts','fix-both','fix-conflicts-comments','fix-all'].includes(kind);
export const includesChecks=kind=>['fix-checks','fix-both','fix-checks-comments','fix-all'].includes(kind);
export function repairAction(p,count=0){
 const {repair}=prState(p);
 if(!count)return repair;
 return ({'fix-both':'fix-all','fix-checks':'fix-checks-comments','fix-conflicts':'fix-conflicts-comments'})[repair]||'fix-comments';
}
export function issueActions(i,busy){
 if(busy||i.state==='closed')return [];
 if(statusName(i)==='Backlog')return i.blockKnown&&!i.blockers.length?['todo']:[];
 if(['Todo','In progress'].includes(statusName(i))&&!i.prs.some(p=>p.state==='OPEN')&&!i.labels.some(l=>Object.values(JOBS).includes(l.name)))return ['design','implement'];
 return [];
}
export const canImplementIssue=(i,busy=false)=>!busy&&i?.state==='open'&&
 ['Backlog','Todo','In progress','In review'].includes(statusName(i))&&i.blockKnown===true&&Array.isArray(i.blockers)&&!i.blockers.length&&
 !(i.prs||[]).some(p=>p.state==='OPEN')&&!(i.labels||[]).some(l=>Object.values(JOBS).includes(l.name));
export const jobIssues=j=>[...new Set((j.issues?.length?j.issues:[j.issue]).filter(n=>Number.isSafeInteger(n)&&n>0))];
export const jobTouches=(j,n)=>jobIssues(j).includes(n);
export const batchKinds=['todo','design','implement'];
export function commonBatchActions(items,isBusy=()=>false){
 if(items.length<2)return [];
 return batchKinds.filter(kind=>items.every(i=>!i.blockers.length&&i.blockKnown&&issueActions(i,isBusy(i)).includes(kind)));
}
export function batchIssueNumbers(values){
 if(!Array.isArray(values)||values.length<2||values.some(n=>!Number.isSafeInteger(n)||n<1)||new Set(values).size!==values.length)
  throw Error('Select at least two different issues in the same repository.');
 return [...values].sort((a,b)=>a-b);
}
export const validRepo=v=>typeof v==='string'&&/^[\w][\w.-]*\/[\w][\w.-]*$/.test(v);
// Board selections are preferences only. The GitHub authorization checks
// remain independent of the list, including when the list is empty.
export function normalizeRepositorySelection(value){
 if(!Array.isArray(value)||value.length>50||value.some(x=>typeof x!=='string'||x.length>200||!validRepo(x.trim())))return null;
 return [...new Set(value.map(x=>x.trim().toLowerCase()))];
}
export const canPublishDraft=p=>p?.state==='OPEN'&&p.draft===true&&p.queued===false&&!p.queue&&!p.auto;

export const safeOutputPath=p=>typeof p==='string'&&/^\.spectral\/[a-zA-Z0-9_-]+\.(png|jpg|txt|patch)$/.test(p);
export function validateEdits(entries,{baselineChanges=entries,allowEmpty=false,holdForReview=false}={}){
 if(!entries.length&&!allowEmpty)throw Error('No source changes were returned.');
 for(const e of entries){
  if(e.split('/').some(s=>s==='..'||s.toLowerCase()==='.git')||/(^|\/)\.spectral(\/|$)/i.test(e))throw Error('Unsafe patch path: '+e);
 }
 const reviewPaths=baselineChanges.filter(e=>/^\.github\/(workflows|actions)(\/|$)/i.test(e)||/(^|\/)(?:\.gitmodules|\.gitattributes)(\/|$)/i.test(e));
 if(reviewPaths.length&&!holdForReview)throw Error('Change to CI or Git configuration requires manual review: '+reviewPaths[0]);
 return reviewPaths;
}

export const canEnableAutoMerge=(p,repoAllowsAuto)=>!!repoAllowsAuto&&p?.state==='OPEN'&&
 !p.draft&&!p.auto&&p.queued===false&&!p.queue&&!mergeAllowed(p);

// Optional failing checks and review comments do not guarantee a merge block.
export const canEnableAutoMergeDuringRepair=(p,repoAllowsAuto,job)=>
 job?.state==='running'&&job.pr===p?.number&&includesConflicts(job.kind)&&
 p?.queued===false&&p.mergeable==='CONFLICTING'&&canEnableAutoMerge(p,repoAllowsAuto);

export const canQueue=p=>p?.queueEnabled===true&&p.queued===false&&!p.queue&&!p.auto&&!p.draft&&
 mergeAllowed(p);

export function workflowCount(jobs,repo){
 const demo=repo.toLowerCase()==='demo/spectral';
 return jobs.filter(j=>(j.repo.toLowerCase()==='demo/spectral')===demo&&(j.state==='running'||j.session)).length;
}
