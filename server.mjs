import http from 'node:http';
import {readFileSync,mkdirSync,writeFileSync,renameSync,existsSync,statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {api,pages,gh,board,pr,status,comment,label,deps,disableAutoMerge} from './github.mjs';
import {JOBS,validRepo,issueActions,statusName,prState,staleJobLabels,canQueue,canEnableAutoMerge,workflowCount,includesFeedback,repairAction} from './core.mjs';
import {loadFeedback,feedbackDigest} from './review-feedback.mjs';
import {sample} from './demo.mjs';
import {redactGitHubText} from './github-read.mjs';
import {updateJobProgress} from './job-progress.mjs';
import {execute,cleanup,nomacKey,readReview,approveReview,NOMAC_QUEUE_SECONDS} from './worker.mjs';
import {NOMAC_LIMITS} from './nomac.mjs';
import {recordJobNotification,observeIssueStatuses} from './notifications.mjs';
const root=path.dirname(fileURLToPath(import.meta.url)), dir=path.resolve(process.env.SPECTRAL_DATA||path.join(root,'.spectral'));
mkdirSync(dir,{recursive:true,mode:0o700});
const file=path.join(dir,'state.json'), live=new Set((process.env.SPECTRAL_LIVE_REPOS||'').toLowerCase().split(',').map(x=>x.trim()).filter(validRepo));
let db=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{demo:sample(),jobs:[]};
const token=randomUUID(); const cached=new Map(), active=new Map(), gates=new Set();
function save(){writeFileSync(file+'.tmp',JSON.stringify(db),{mode:0o600});renameSync(file+'.tmp',file)}
const demoID='demo/spectral', isDemo=r=>r===demoID;
function defaultRepo(){
 try{
 const preferred=JSON.parse(readFileSync(path.join(dir,'preferences.json'),'utf8')).defaultRepository;
 if(validRepo(preferred))return preferred;
 }catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e}
 return live.values().next().value||demoID;
}
const isLive=r=>live.has(r.toLowerCase());
const sameRepo=(a,b)=>a.toLowerCase()===b.toLowerCase();
const busy=(r,n,p)=>db.jobs.some(j=>sameRepo(j.repo,r)&&(j.state==='running'||j.session||active.has(j.id))&&(j.issue===n||(p&&j.pr===p)));
const safeFailure=e=>redactGitHubText(String(e?.message||e)).replace(/(?:https:\/\/[^\s]+\?[^\s]+|(?:nmk_|gh[pousr]_)[A-Za-z0-9_]+|\bses_[A-Za-z0-9_-]{6,}\b)/g,'[redacted]').trim();
const brief=text=>text.length>420?text.slice(0,419).trimEnd()+'…':text;
const fail=e=>brief(safeFailure(e));
function rememberFailure(j,e){
 j.errorDetail=safeFailure(e);
 j.note=brief(j.errorDetail);
 save();
}
function jobDetail(j){
 const note=j.note||j.state;
 let detail=j.errorDetail;
 if(!detail&&j.state==='failed'){
  // Older runs kept only a summary in board state; restore structured errors
  // only when they match that summary. Never expose the raw terminal log.
  try{
   const r=JSON.parse(readFileSync(path.join(dir,'runs',j.id,'codex','result.json'),'utf8'));
   const legacy=[r.summary,r.evidence].map(x=>String(x??'')).join(' ');
   const raw=legacy.replace(/(?:https:\/\/[^\s]+\?[^\s]+|(?:nmk_|gh[pousr]_)[A-Za-z0-9_]+)/g,'[redacted]');
   if(r.outcome==='blocked'&&note.startsWith(raw.slice(0,420)))detail=safeFailure([r.summary,r.evidence].filter(Boolean).join('\n\n'));
  }catch{}
 }
 if(!detail)return safeFailure(note);
 const summary=j.errorDetail?brief(j.errorDetail):note.slice(0,420);
 const suffix=note.startsWith(summary)?note.slice(summary.length).trim():'';
 return safeFailure(suffix?detail+'\n\n'+suffix:detail);
}
function publicProgress(j){
 const p=j.progress||{}, command=p.command;
 let patchSavedAt=null;
 if(!['design'].includes(j.kind)){
  try{
   const patch=statSync(path.join(dir,'runs',j.id,'changes.patch'));
   if(patch.isFile())patchSavedAt=p.patchSavedAt||patch.mtime.toISOString();
  }catch{}
 }
 return {
  state:j.state,phase:j.phase??null,kind:j.kind,
  step:fail(j.state==='running'||j.state==='publishing'?j.note:j.state==='needs-review'?'Ready for review':j.state==='complete'?'Completed':j.state==='failed'?'Failed':j.state==='canceled'?'Canceled':j.state),
  stepSince:j.stepSince||j.started||null,
  command:command?{label:command.label,state:command.state,startedAt:command.startedAt,finishedAt:command.finishedAt??null}:null,
  lastOutputAt:p.lastOutputAt??null,patchSavedAt,shots:j.shots||[],
 };
}
async function getBoard(repo,closed,force=false){
 if(isDemo(repo))return db.demo;
 const k=repo+':'+closed;
 if(force||!cached.has(k)||Date.now()-cached.get(k).time>22000){
 const v={time:Date.now(),promise:board(repo,closed)};cached.set(k,v);
 try{return await v.promise}catch(e){if(cached.get(k)===v)cached.delete(k);throw e}
 }
 return cached.get(k).promise;
}
const notificationFetches=new Map();
const notificationFeed=repo=>((db.notifications??={})[repo]??={seq:0,events:[]});
async function refreshIssueNotifications(repo){
 const feed=notificationFeed(repo);
 if(isDemo(repo)){
  if(observeIssueStatuses(feed,db.demo.issues))save();
  return;
 }
 const existing=notificationFetches.get(repo);
 if(existing&&(existing.pending||Date.now()-existing.time<30000))return existing.promise;
 const entry={time:Date.now(),pending:true};
 entry.promise=pages(`repos/${repo}/issues?state=all&per_page=100`)
  .then(issues=>{if(observeIssueStatuses(feed,issues))save();return true;})
  .catch(()=>false).finally(()=>{entry.pending=false;});
 notificationFetches.set(repo,entry);
 return entry.promise;
}
const flush=repo=>{for(const k of cached.keys())if(k.startsWith(repo+':'))cached.delete(k)};
const describeJob=({issue,pr,kind,state,id,note,shots,started,phase})=>({issue,pr,kind,state,id,note:fail(note),shots,started,phase});
function decorate(b){
 const jobs=db.jobs.filter(j=>sameRepo(j.repo,b.repo));
 return {...b,runningWorkflows:workflowCount(db.jobs,b.repo),supportsDisableAutoMerge:true,writable:isDemo(b.repo)||isLive(b.repo),workerReady:isDemo(b.repo)||!!nomacKey(),
  jobs:jobs.filter((j,n)=>n>=jobs.length-40||j.state==='needs-review'||active.has(j.id)).map(describeJob)};
}
async function finish(j,ctx,controller){
 const demo=isDemo(j.repo); const event=(s,phase)=>{if(j.note!==s||j.phase!==phase){j.note=s;j.phase=phase;j.stepSince=new Date().toISOString();save()}};
 let result;
 try{
 const item=ctx.board.issues.find(i=>i.number===j.issue);
 const stale=staleJobLabels(item.labels,j.kind);
 if(demo){
 item.labels=item.labels.filter(l=>!stale.includes(l.name));
 save();
 await new Promise((ok,bad)=>{const t=setTimeout(ok,2200);controller.signal.addEventListener('abort',()=>{clearTimeout(t);bad(Error('Canceled'))},{once:true})});
 const i=db.demo.issues.find(i=>i.number===j.issue),p=i.prs.find(p=>p.number===j.pr);
 if(j.kind==='design'){i.labels=i.labels.filter(l=>l.name!=='design ready');i.labels.push({name:'design ready',color:'2D9E87'});result={note:'Design ready. Suggested approach: show the most recent activity first; group older entries by day.'}}
 else if(j.kind==='implement'){i.status.name='In review';i.prs.push({number:100+j.issue,title:'Implement '+i.title,state:'OPEN',mergeable:'MERGEABLE',mergeState:'BLOCKED',rollup:'PENDING'})}
 else if(p){p.mergeable='MERGEABLE';p.mergeState='BLOCKED';p.rollup='PENDING';if(includesFeedback(j.kind))p.feedbackCount=0}
 }else{
 await Promise.all(stale.map(name=>label(j.repo,j.issue,name,false)));
 await label(j.repo,j.issue,JOBS[j.kind],true);
 flush(j.repo);
 if(!j.pr)await status(j.repo,j.issue,'In progress');
 result=await execute(j,ctx,dir,controller.signal,event,s=>{j.session=s;save()},detail=>{
  const p=j.progress??={};if(updateJobProgress(p,detail))save();
 });
 if(j.kind==='design'){await comment(j.repo,j.issue,result.comment);await label(j.repo,j.issue,'design ready',true)}
 }
 j.shots=result?.shots||[];j.state=result?.review?'needs-review':'complete';if(result?.review)j.review=result.review;j.note=result?.note||'Complete. GitHub checks may still be running.';
 }catch(e){
 j.state=controller.signal.aborted?'canceled':'failed';rememberFailure(j,e);
 if(demo){if(j.state==='failed'){const i=db.demo.issues.find(i=>i.number===j.issue);if(!i.labels.some(l=>l.name==='Automation Error'))i.labels.push({name:'Automation Error',color:'D85D68'})}}
 else if(j.state==='failed'){
 const body='### Spectral: '+j.kind+' did not complete\n\n'+j.note+'\n\nOpen the issue in Spectral to review the run and retry. Run ID: `'+j.id+'`.';
 const outcomes=await Promise.allSettled([label(j.repo,j.issue,'Automation Error',true),comment(j.repo,j.issue,body)]);
 if(outcomes.some(x=>x.status==='rejected'))j.note+=' GitHub error reporting also failed.';
 }
 }finally{
 if(!demo){
 try{await label(j.repo,j.issue,JOBS[j.kind],false)}catch{j.note+=' Could not clear the running label.'}
 if(j.session){try{await cleanup(j.session);j.session=null}catch{j.note+=' NoMac stop could not be confirmed. Check your NoMac dashboard; the session has a time and spend cap.'}}
 }
 if(demo)observeIssueStatuses(notificationFeed(j.repo),db.demo.issues);
 recordJobNotification(notificationFeed(j.repo),j,'running');
 j.stepSince=new Date().toISOString();delete j.phase;active.delete(j.id);flush(j.repo);save();
 }
}
async function action(x){
 let {repo,issue:n,kind,pr:pnum,sha,duplicate}=x;
 if(!validRepo(repo)||!Number.isSafeInteger(n)||n<1)throw Error('Choose an issue.');
 repo=repo.toLowerCase();
 if(!isDemo(repo)&&!isLive(repo))throw Error('This repository is read-only. Enable it explicitly before making changes.');
 const gate=repo+':'+n,pg=repo+':pr:'+pnum;
 if(gates.has(gate)||(pnum&&gates.has(pg)))throw Error('Another action is already being checked.');
 gates.add(gate);if(pnum)gates.add(pg);
 try{
 const demo=isDemo(repo); if(demo)await refreshIssueNotifications(repo); const b=await getBoard(repo,false,!demo);
 const i=b.issues.find(i=>i.number===n);
 if(!i||i.state==='closed')throw Error('Issue is no longer open.');
 if(kind!=='disable-auto'&&busy(repo,n,pnum))throw Error('A job is already running on this issue or PR.');
 const p=i.prs.find(p=>p.number===pnum&&p.state==='OPEN');
 let actual=p;
 if(p&&!demo){
 if(new URL(p.url).pathname.toLowerCase().split('/pull/')[0]!=='/'+repo.toLowerCase())throw Error('Open cross-repository pull requests on GitHub.');
 actual=await pr(repo,pnum);if(actual.state!=='OPEN'||!sha||actual.sha!==sha)throw Error('This PR changed. Refresh and try again.');
 }
 if(pnum&&(!actual||actual.queued||actual.queue))throw Error('Queued or unlinked pull requests cannot be changed here.');
 if(kind==='todo'){
 if(statusName(i)!=='Backlog'||(demo?i.blockers:await deps(repo,n)).length)throw Error('Resolve blocking issues first.');
 if(demo)i.status.name='Todo';else if((await status(repo,n,'Todo')).status?.name!=='Todo')throw Error('GitHub did not accept the Todo status.');
 }else if(kind==='not-planned'||kind==='duplicate'){
 if(kind==='duplicate'&&(!Number.isSafeInteger(duplicate)||duplicate<1||duplicate===n))throw Error('Enter the original issue number.');
 if(demo){i.state='closed';i.reason=kind;i.updatedAt=new Date().toISOString()}
 else if(kind==='duplicate'){
 const a=await api(`repos/${repo}/issues/${n}`),d=await api(`repos/${repo}/issues/${duplicate}`);
 if(d.pull_request)throw Error('Choose an original issue, not a pull request.');
 await gh('issue','close',String(n),'-R',repo,'--duplicate-of',String(duplicate));
 }else await gh('issue','close',String(n),'-R',repo,'--reason','not planned');
 }else if(kind==='disable-auto'){
 if(!actual||!actual.auto)throw Error('Auto-merge is not enabled on this PR.');
 if(demo)actual.auto=false;else await disableAutoMerge(actual.id);
 }else if(['merge','ready','queue'].includes(kind)){
 if(!actual||actual.draft)throw Error('This PR is not ready for review.');
 const s=prState(actual);
 if(kind==='merge'&&(!s.merge||actual.queueEnabled))throw Error('GitHub is not ready to merge this PR directly.');
 if(kind==='ready'&&!canEnableAutoMerge(actual,b.auto))throw Error('Auto-merge is not available right now.');
 if(kind==='queue'&&!canQueue(actual))throw Error('The PR is not eligible for manual queueing. Required checks or other branch rules may still be blocking it, or auto-merge may be enabled.');
 if(demo){if(kind==='merge'){actual.state='MERGED';if(!i.prs.some(p=>p.state==='OPEN')){i.state='closed';i.updatedAt=new Date().toISOString()}}else if(kind==='queue'){actual.queued=true;actual.queue={state:'QUEUED'}}else actual.auto=true}
 else{
 const meta=actual.queueEnabled?null:await api(`repos/${repo}`);
 const flags=actual.queueEnabled?[]:[meta.allow_squash_merge?'--squash':meta.allow_merge_commit?'--merge':'--rebase'];
 if(kind==='ready')flags.push('--auto');
 await gh('pr','merge',String(pnum),'-R',repo,'--match-head-commit',actual.sha,...flags);
 }
 }else if(Object.hasOwn(JOBS,kind)){
 if(db.jobs.some(j=>sameRepo(j.repo,repo)&&j.state==='needs-review'&&(j.issue===n||(pnum&&j.pr===pnum))))throw Error('Review or discard the saved changes before starting another job.');
 let feedback=[];
 if(kind.startsWith('fix-')){
  if(!actual||actual.draft||(!demo&&(actual.queued!==false||actual.headRepo?.toLowerCase()!==repo.toLowerCase())))throw Error('That repair is not available for this PR.');
  if(includesFeedback(kind)&&!demo){
   feedback=await loadFeedback(repo,pnum);
   if(!feedback.length||feedbackDigest(feedback)!==x.feedback)throw Error('PR feedback changed. Reopen the PR menu and try again.');
  }
  const count=includesFeedback(kind)?(demo?actual.feedbackCount:feedback.length):0;
  if(repairAction(actual,count)!==kind)throw Error('The PR status changed. Reopen the PR menu and try again.');
 }
 if(!kind.startsWith('fix-')&&!issueActions(i,false).includes(kind))throw Error('That issue action is no longer available.');
 if(!demo&&!nomacKey())throw Error('Connect NoMac before starting a real job. See setup in the README.');
 const j={repo,issue:n,pr:pnum,kind,id:randomUUID(),state:'running',started:new Date().toISOString(),note:'Starting…'};
 const controller=new AbortController();db.jobs.push(j);save();active.set(j.id,controller);
 if(demo&&!pnum){i.status.name='In progress';observeIssueStatuses(notificationFeed(repo),db.demo.issues);save();}
 void finish(j,{board:b,pr:actual,feedback},controller);
 return {job:j.id,run:describeJob(j)};
 }else throw Error('Unknown action.');
 if(demo)await refreshIssueNotifications(repo);
 save();flush(repo);return {ok:true};
 }finally{gates.delete(gate);if(pnum)gates.delete(pg)}
}
async function reviewAction({id,choice,digest}){
 const j=db.jobs.find(x=>x.id===id);
 if(!j||!isLive(j.repo)||j.state!=='needs-review'||!j.review||j.session||active.has(id))
  throw Error('No saved review is available, or the NoMac session has not stopped.');
 if(choice==='show')return readReview(j,dir);
 if(!['approve','discard'].includes(choice))throw Error('Choose a review action.');
 const workRepo=j.repo.toLowerCase();
 const keys=[workRepo+':'+j.issue,...(j.pr?[workRepo+':pr:'+j.pr]:[])];
 if(keys.some(k=>gates.has(k))||busy(j.repo,j.issue,j.pr))throw Error('Another action is active for this issue or PR.');
 if(choice==='discard'){j.state='discarded';j.note='Saved changes discarded. Nothing was pushed.';delete j.review;save();return {ok:true,note:j.note}}
 if(typeof digest!=='string'||digest!==j.review.digest)throw Error('Open the saved diff before approving.');
 for(const k of keys)gates.add(k);
 const controller=new AbortController();active.set(id,controller);
 // Persist the attempt first. If interrupted, never silently replay a push.
 j.state='publishing';j.note='Publishing the approved diff…';save();
 try{
  const result=await approveReview(j,dir,digest,controller.signal);
  j.state='complete';j.note=result.note;delete j.review;delete j.errorDetail;
  return {ok:true,note:j.note};
 }catch(e){j.state=e.branchPublished?'failed':'needs-review';if(e.branchPublished)delete j.review;rememberFailure(j,e);throw e}
 finally{if(j.state!=='needs-review')recordJobNotification(notificationFeed(j.repo),j,'publishing');for(const k of keys)gates.delete(k);active.delete(id);flush(j.repo);save()}
}
const host='127.0.0.1',port=Number(process.env.PORT||4317);
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};
const assets={'/':['index.html','text/html'], '/board.js':['board.js','text/javascript'], '/style.css':['style.css','text/css']};
async function body(req){let s='';for await(const c of req){s+=c;if(s.length>12000)throw Error('Request too large.')}return JSON.parse(s||'{}')}
const listener=http.createServer(async(req,res)=>{
 function out(c,data){res.writeHead(c,{...headers,'Content-Type':'application/json'});res.end(JSON.stringify(data))}
 try{
 if(req.headers.host!==host+':'+port)return out(403,{error:'Open Spectral at its local address.'});
 const u=new URL(req.url,'http://'+host+':'+port);
 if(req.method==='POST'&&(req.headers.origin!=='http://'+host+':'+port||req.headers['x-spectral-token']!==token||req.headers['content-type']!=='application/json'))return out(403,{error:'Only this local Spectral tab can make changes.'});
 if(req.method==='GET'&&u.pathname==='/core.mjs'){res.writeHead(200,{...headers,'Content-Type':'text/javascript'});res.end(readFileSync(path.join(root,'core.mjs')));return}
 if(req.method==='GET'&&assets[u.pathname]){const [f,m]=assets[u.pathname];res.writeHead(200,{...headers,'Content-Type':m});res.end(readFileSync(path.join(root,'public',f)));return}
 if(req.method==='GET'&&u.pathname==='/api/config')return out(200,{token,default:defaultRepo(),nomacLimits:NOMAC_LIMITS,nomacQueueSeconds:NOMAC_QUEUE_SECONDS,jobProgress:true,reviewFeedback:true,commentReceipts:true});
 if(req.method==='GET'&&u.pathname==='/api/repos'){
 const names=await pages('user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member');return out(200,names.map(r=>r.full_name).filter(validRepo))}
 if(req.method==='POST'&&u.pathname==='/api/pr-feedback'){
 const input=await body(req),repo=typeof input.repo==='string'?input.repo.toLowerCase():'';
 if(!validRepo(repo)||!Number.isSafeInteger(input.pr)||input.pr<1||!Number.isSafeInteger(input.issue)||input.issue<1)throw Error('Choose a linked PR.');
 if(!isDemo(repo)&&!isLive(repo))return out(200,{count:0});
 const b=await getBoard(repo,false);
 const p=b.issues.find(i=>i.number===input.issue&&i.state==='open')?.prs.find(p=>p.number===input.pr&&p.state==='OPEN');
 if(!p||p.draft||p.queued||p.queue)return out(200,{count:0});
 if(isDemo(repo))return out(200,{count:p.feedbackCount||0});
 if(p.headRepo?.toLowerCase()!==repo||new URL(p.url).pathname.toLowerCase().split('/pull/')[0]!=='/'+repo)return out(200,{count:0});
 const items=await loadFeedback(repo,p.number);
 return out(200,{count:items.length,digest:feedbackDigest(items)});
 }
 if(req.method==='POST'&&u.pathname==='/api/notifications'){
 const input=await body(req),repo=typeof input.repo==='string'?input.repo.toLowerCase():'';
 if(!validRepo(repo))throw Error('Enter owner/repository.');
 // Notification tracking is limited to the selected local demo or enabled live repositories.
 if(!isDemo(repo)&&!isLive(repo))return out(200,{events:[],supported:false,issueSync:true});
 const issueSync=(await refreshIssueNotifications(repo))!==false;
 return out(200,{events:notificationFeed(repo).events,supported:true,issueSync});
 }
 if(req.method==='GET'&&u.pathname==='/api/board'){
 const repo=u.searchParams.get('repo')||demoID;if(!validRepo(repo))throw Error('Enter owner/repository.');
 return out(200,decorate(await getBoard(repo.toLowerCase(),u.searchParams.get('closed')!=='0',u.searchParams.get('fresh')==='1')))}
 if(req.method==='GET'&&/^\/artifact\/[0-9a-f-]{36}\/[a-zA-Z0-9_-]+\.(png|jpg)$/.test(u.pathname)){
 const [, ,id,f]=u.pathname.split('/');const j=db.jobs.find(j=>j.id===id);
 if(!j?.shots?.includes(f))return out(404,{error:'No screenshot.'});
 res.writeHead(200,{...headers,'Content-Type':f.endsWith('.png')?'image/png':'image/jpeg'});res.end(readFileSync(path.join(dir,'runs',id,f)));return;
 }
 if(req.method==='POST'&&u.pathname==='/api/job-details'){
 const {id}=await body(req);
 const j=typeof id==='string'&&/^[0-9a-f-]{36}$/.test(id)&&db.jobs.find(j=>j.id===id&&(isDemo(j.repo)||isLive(j.repo)));
 if(!j)return out(404,{error:'No job details.'});
 return out(200,{detail:jobDetail(j),progress:publicProgress(j)});
 }
 if(req.method==='POST'&&u.pathname==='/api/review')return out(200,await reviewAction(await body(req)));
 if(req.method==='POST'&&u.pathname==='/api/action')return out(200,await action(await body(req)));
 if(req.method==='POST'&&u.pathname==='/api/cancel'){
 const {id}=await body(req),c=active.get(id);if(!c)throw Error('No active job.');c.abort();return out(200,{ok:true});
 }
 return out(404,{error:'Not found.'});
 }catch(e){if(!res.headersSent)out(400,{error:fail(e)});else res.destroy();}
});
listener.listen(port,host,()=>console.log('Spectral: http://'+host+':'+port));
async function recover(){
 for(const j of db.jobs.filter(j=>j.state==='running'||j.state==='publishing'||j.session)){
 const previous=j.state;
 if(j.state==='publishing'){j.state='failed';j.note='Spectral stopped during publishing. Check GitHub before trying again.';delete j.review}
 if(j.state==='running'){j.state='failed';j.note='Spectral restarted during this job. Recheck GitHub before retrying.'}
 if(!isDemo(j.repo)&&isLive(j.repo)){
 if(j.session){try{await cleanup(j.session);j.session=null}catch{j.note+=' NoMac stop unconfirmed.'}}
 try{await label(j.repo,j.issue,JOBS[j.kind],false)}catch{}
 }
 recordJobNotification(notificationFeed(j.repo),j,previous);
 save();
 }
}
void recover();
for(const sig of ['SIGTERM','SIGINT'])process.on(sig,()=>{for(const c of active.values())c.abort();listener.close();const wait=setInterval(()=>{if(!active.size){clearInterval(wait);process.exit()}},250);setTimeout(()=>process.exit(1),30000).unref()});
