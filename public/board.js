import {canQueue,canEnableAutoMerge,canEnableAutoMergeDuringRepair,prState as pstatus,repairAction,JOBS,statusName,recentDone,closedIssuesUrl,jobIssues,jobTouches,issueActions,commonBatchActions} from './core.mjs';
const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
const $=id=>document.getElementById(id), board=$('board'),dialog=$('dialog'),body=$('dialog-body'), dropdown=$('card-actions');
const col=['Backlog','Todo','In progress','In review','Done'], colors=['','todo','progress','review','done'];
const names={todo:'Move to Todo',design:'Start Design',implement:'Implement','fix-checks':'Fix Failing Checks','fix-conflicts':'Fix Conflicts','fix-both':'Fix Checks & Conflicts','fix-comments':'Address Review Comments','fix-checks-comments':'Fix Checks & Address Comments','fix-conflicts-comments':'Fix Conflicts & Address Comments','fix-all':'Fix Checks, Conflicts & Address Comments',ready:'Merge when Ready','disable-auto':'Disable auto-merge',merge:'Merge',queue:'Add to Merge Queue','not-planned':'Close as Not Planned',duplicate:'Close as Duplicate'};
const jobsLabels={design:'Design in progress',implement:'Implementing','fix-checks':'Fixing checks','fix-conflicts':'Fixing conflicts','fix-both':'Fixing checks and conflicts','fix-comments':'Addressing review comments','fix-checks-comments':'Fixing checks and addressing comments','fix-conflicts-comments':'Fixing conflicts and addressing comments','fix-all':'Fixing checks, conflicts and addressing comments'};
const jobStatus=j=>j.phase==='waiting-for-mac'?'Waiting for a Mac':j.phase==='starting-mac'?'Starting Mac':j.state==='publishing'?'Publishing changes':j.state==='submitting'?'Starting job':jobsLabels[j.kind]||j.kind;
const activeLabels=Object.values(JOBS);
let data,repo,token,reviewFeedback,batchWorkflows,lastPayload,loading=false,seq=0,refreshPending=false;
let menuAnchor=null, trackedPR=null;
const submissions=new Map();
const selectedIssues=new Set();
let selectionMode=false,batchPending=false;
const activeJobs=()=>[...submissions.values()].filter(j=>j.repo===data?.repo).concat((data?.jobs||[]).filter(j=>['running','publishing'].includes(j.state)));
const statusLine=text=>{const e=el('p','busy job-progress',text);e.setAttribute('role','status');return e};
const menuOpen=()=>dropdown.matches(':popover-open');
function closeMenu(restore=false){
 if(!menuOpen())return;
 const anchor=menuAnchor;dropdown.hidePopover();
 if(restore&&anchor?.isConnected)anchor.focus({preventScroll:true});
}
function placeMenu(){
 if(!menuOpen()||!menuAnchor?.isConnected)return;
 const rect=menuAnchor.getBoundingClientRect(), gap=6, margin=8;
 const w=dropdown.offsetWidth;
 dropdown.style.left=Math.max(margin,Math.min(rect.left,innerWidth-w-margin))+'px';
 const below=innerHeight-rect.bottom-gap-margin, above=rect.top-gap-margin;
 const flip=below<Math.min(dropdown.scrollHeight,240)&&above>below;
 dropdown.style.maxHeight=Math.max(40,flip?above:below)+'px';
 dropdown.style.top=(flip?Math.max(margin,rect.top-gap-dropdown.offsetHeight):rect.bottom+gap)+'px';
}
function menuHeading(title){dropdown.replaceChildren(el('div','dropdown-title',title));return dropdown}
function showMenu(anchor,title,render){
 if(menuOpen()&&menuAnchor===anchor){closeMenu(true);return}
 closeMenu();menuAnchor=anchor;anchor.setAttribute('aria-expanded','true');
 const d=menuHeading(title);render(d);
 dropdown.style.maxHeight='';dropdown.showPopover({source:anchor});placeMenu();
 (dropdown.querySelector('button:not(:disabled),a[href],input')||dropdown).focus({preventScroll:true});
}
dropdown.addEventListener('beforetoggle',e=>{
 if(e.newState==='closed'&&menuAnchor){menuAnchor.setAttribute('aria-expanded','false');menuAnchor=null;trackedPR=null;}
});
dropdown.addEventListener('keydown',e=>{
 if(e.key==='Escape'){e.preventDefault();closeMenu(true);}
});
window.addEventListener('resize',placeMenu);
window.addEventListener('scroll',()=>{if(menuOpen())placeMenu()},{capture:true,passive:true});
function markTrigger(b){
 b.setAttribute('aria-controls',dropdown.id);b.setAttribute('aria-expanded','false');return b;
}
let toastTimer;
function notice(msg,bad=false){
 clearTimeout(toastTimer);
 const toast=$('notice'), message=$('toast-message');
 toast.className='toast'+(bad?' error':'');
 toast.hidden=!msg;
 message.setAttribute('role',bad?'alert':'status');
 message.textContent=msg;
 if(msg&&!bad)toastTimer=setTimeout(()=>notice(''),5000);
}
$('toast-dismiss').addEventListener('click',()=>notice(''));
async function req(url,payload){const r=await fetch(url,payload?{method:'POST',headers:{'Content-Type':'application/json','X-Spectral-Token':token},body:JSON.stringify(payload)}:{});const x=await r.json();if(!r.ok)throw Error(x.error);return x}
function link(label,url,cls){const a=el('a',cls,label);if(typeof url==='string'&&/^https:\/\/github\.com\//.test(url)){a.href=url;a.target='_blank';a.rel='noopener noreferrer'}return a}
function btn(label,f,cls='',disabled=false,title){const b=el('button',cls,label);b.type='button';b.disabled=disabled;if(title)b.title=title;b.addEventListener('click',f);return b}
function show(title){closeMenu();dialog.classList.toggle('review-dialog',title==='Review changes');$('dialog-title').textContent=title;body.replaceChildren();if(!dialog.open)dialog.showModal();return body}
async function reviewNote(j){
 const d=show('Review changes'); d.append(el('p','dialog-note','Loading saved diff…'));
 try{
  const review=await req('/api/review',{id:j.id,choice:'show'});
  if(!dialog.open||$('dialog-title').textContent!=='Review changes')return;
  const {diff,digest,paths,target,repo,refreshed}=review;
  d.replaceChildren(el('p','dialog-note','Nothing has been pushed. Review the exact changes for '+repo+' → '+target+'.'));
  if(refreshed)d.append(el('p','dialog-note','Updated to the latest target branch. Review this diff and approve again. Prior checks ran on the earlier base.'));
  d.append(el('p','hint','Needs review: '+paths.join(', ')));
  const patch=el('pre','review-diff',diff);patch.tabIndex=0;patch.setAttribute('aria-label','Proposed Git diff');d.append(patch);
  d.append(el('p','hint','Publishing can start GitHub Actions. Existing auto-merge settings stay in effect.'));
  const message=el('p','dialog-note','');message.setAttribute('role','status');
  const m=el('div','menu');
  const run=async choice=>{
   publish.disabled=discard.disabled=true;message.textContent=choice==='approve'?'Publishing approved diff…':'Discarding…';
   try{
    const x=await req('/api/review',{id:j.id,choice,digest:choice==='approve'?digest:undefined});
    if(x.needsReview){await reviewNote(j);return}
    dialog.close();notice(x.note);await load(true);
   }
   catch(e){message.textContent=e.message;publish.disabled=discard.disabled=false;}
  };
  const publish=btn('Approve and publish',()=>run('approve'),'primary');
  const discard=btn('Discard saved changes',()=>run('discard'),'quiet');
  m.append(publish,discard);d.append(m,message);
 }catch(e){if(dialog.open&&$('dialog-title').textContent==='Review changes')d.replaceChildren(el('p','error',e.message));}
}
function progressCard(p){
 const panel=el('dl','job-diagnostics');
 const time=s=>s?new Date(s).toLocaleTimeString([], {hour:'numeric',minute:'2-digit',second:'2-digit'}):'';
 const row=(name,value)=>panel.append(el('dt','',name),el('dd','',value));
 row('Current step',p.step+(p.stepSince?' · since '+time(p.stepSince):''));
 const c=p.command;
 row('Last Mac command',c?c.label+' · '+c.state+(c.startedAt?' · '+time(c.startedAt):''):'None recorded');
 row('Last log output seen',p.lastOutputAt?time(p.lastOutputAt):'None observed yet');
 row('Patch saved locally',p.kind==='design'?'Not part of a design job':p.patchSavedAt?'Yes · '+time(p.patchSavedAt):'No');
 return panel;
}
function workNote(j){
 if(j.state==='needs-review'){void reviewNote(j);return}
 const d=show('Workflow · '+(jobsLabels[j.kind]||j.kind));
 const status=el('div','job-detail'), note=el('p','dialog-note',j.note||j.state);
 const diagnostics=el('div',''), actions=el('div','menu'), images=el('div',''), feedback=el('p','hint','Loading job details…');
 const pollIsCurrent=()=>dialog.open&&status.isConnected;
 if(j.issues?.length>1)status.append(el('p','hint','Batch: '+j.issues.map(n=>'#'+n).join(', ')));
 status.append(diagnostics,note,actions,feedback,images);d.append(status);
 let timer,shotKey='';
 const onClose=()=>clearTimeout(timer);
 dialog.addEventListener('close',onClose,{once:true});
 const updateShots=shots=>{
  if(JSON.stringify(shots)===shotKey)return;
  shotKey=JSON.stringify(shots);images.replaceChildren();
  for(const s of shots){const img=el('img','shot');img.alt='Simulator screenshot';img.src='/artifact/'+j.id+'/'+s;images.append(img)}
 };
 const renderActions=(p)=>{
  actions.replaceChildren();
  if(p.state==='needs-review'){actions.append(btn('Review changes',()=>reviewNote(j),'primary'));return;}
  if(p.state==='running')actions.append(btn(p.phase==='waiting-for-mac'?'Cancel queued job':'Cancel job',async e=>{
   const button=e.currentTarget;button.disabled=true;
   try{await req('/api/cancel',{id:j.id});dialog.close();await load(true)}
   catch(e){notice(e.message,true);button.disabled=false}
  }));
 };
 renderActions(j);updateShots(j.shots||[]);
 async function poll(){
  if(!pollIsCurrent())return;
  try{
   const r=await req('/api/job-details',{id:j.id});
   if(!pollIsCurrent())return;
   const p=r.progress;
   note.textContent=r.detail;feedback.textContent='';
   if(p){
    const next=JSON.stringify(p);
    if(next!==diagnostics.dataset.snapshot){
     diagnostics.dataset.snapshot=next;diagnostics.replaceChildren(progressCard(p));renderActions(p);updateShots(p.shots||[]);
    }
    if(!['running','publishing'].includes(p.state)){dialog.removeEventListener('close',onClose);return;}
   }else{dialog.removeEventListener('close',onClose);return;}
  }catch(e){
   if(!pollIsCurrent())return;
   feedback.textContent='Couldn’t refresh job details. '+e.message;
   if(!['running','publishing'].includes(j.state)){dialog.removeEventListener('close',onClose);return;}
  }
  timer=setTimeout(poll,4000);
 }
 void poll();
}

function badge(p,i,j){
 const st=pstatus(p), d=el('button','badge');d.type='button';const v=el('span','symbols');
 const indicators=[];
 if(p.queued||p.queue)indicators.push(['◷','pending','In merge queue']);
 else if(p.state==='MERGED')indicators.push(['✓','ok','Merged']);
 else if(p.state==='CLOSED')indicators.push(['×','','Closed']);
 else{if(j?.pr===p.number)indicators.push(['◷','busy',jobStatus(j)]);if(st.conflict)indicators.push(['⚡','conflict','Merge conflict']);if(st.failed)indicators.push(['×','error','Checks failed']);if(st.running)indicators.push(['◷','pending','Checks running']);if(p.rollup==='SUCCESS')indicators.push(['✓','ok','Checks passed']);if(p.auto)indicators.push(['↪','ok','Auto-merge enabled']);if(!indicators.length)indicators.push(['◇','','No check result']);}
 for(const [symbol,cl] of indicators)v.append(el('span',cl,symbol+' '));
 d.append(v,document.createTextNode('PR #'+p.number));d.title=indicators.map(x=>x[2]).join(' · ');
 d.dataset.issue=String(i.number);d.dataset.pr=String(p.number);
 d.setAttribute('aria-label','Pull request '+p.number+': '+d.title+'. Open actions');markTrigger(d);
 d.addEventListener('click',()=>prMenu(d,p,i,j));return d;
}
function prMenu(anchor,p,i,j){
 const wasOpen=menuOpen()&&menuAnchor===anchor;
 showMenu(anchor,'PR #'+p.number+' · '+p.title,d=>{
 const st=pstatus(p);
 if(p.url)d.append(link('Open on GitHub ↗',p.url,'hint'));
 if(p.queued||p.queue){d.append(el('p','pending','◷ In merge queue'+(p.queue?.position?' · position '+p.queue.position:'')+(p.queue?.state?' · '+p.queue.state.replaceAll('_',' ').toLowerCase():'')));return}
 if(p.state!=='OPEN'){d.append(el('p','hint',p.state==='MERGED'?'Merged':'Closed'));return}
 if(p.auto){
  d.append(el('p','ok','↪ GitHub auto-merge enabled'));
  const local=!p.url||new URL(p.url).pathname.toLowerCase().split('/pull/')[0]==='/'+data.repo.toLowerCase();
  if(data.writable&&local&&data.supportsDisableAutoMerge){
   const actions=el('div','menu');actions.append(btn(names['disable-auto'],()=>act('disable-auto',i,p)));d.append(actions);
  }
 }
 if(p.draft){d.append(el('p','hint','Draft pull request'));return}
 if(j){
  const same=j.pr===p.number;
  d.append(statusLine(same?'◷ '+jobStatus(j)+'…':'◷ Another job is active on this issue.'));
  if(j.note)d.append(el('p','hint',j.note));
  const m=el('div','menu');
  if(j.id)m.append(btn('View job',()=>workNote(j)));
  const local=!p.url||new URL(p.url).pathname.toLowerCase().startsWith('/'+data.repo.toLowerCase()+'/pull/');
  if(data.writable&&local&&canEnableAutoMergeDuringRepair(p,data.auto,j))
   m.append(btn(names.ready,e=>act('ready',i,p,undefined,e.currentTarget),'',false,'Enable GitHub auto-merge for this conflicted PR'));
  if(m.childNodes.length)d.append(m);
  return;
 }
 const previous=[...(data.jobs||[])].reverse().find(x=>x.pr===p.number);
 if(previous?.state==='needs-review'){
  d.append(el('p','pending','Changes awaiting review'),btn('Review changes',()=>reviewNote(previous),'primary'));
  return;
 }
 if(previous?.state==='failed')d.append(el('p','error job-progress','Last repair failed: '+previous.note));
 const summary=[st.conflict?'Merge conflicts':null,st.failed?'Checks failed':st.running?'Checks running':p.rollup==='SUCCESS'?'Checks passed':null].filter(Boolean).join(' · ');
 if(summary)d.append(el('p','hint',summary));
 const m=el('div','menu');const add=(k,disabled=false,tip)=>m.append(btn(names[k],e=>act(k,i,p,undefined,e.currentTarget),'',!data.writable||!!j||disabled,tip));
 const external=p.url&&!new URL(p.url).pathname.toLowerCase().startsWith('/'+data.repo.toLowerCase()+'/pull/');
 if(!external){
 if(canQueue(p))add('queue');
 else if(!p.queueEnabled&&st.merge)add('merge');
 else if(canEnableAutoMerge(p,data.auto))add('ready');
 const disabled=!data.workerReady||(p.headRepo&&p.headRepo.toLowerCase()!==data.repo.toLowerCase());
 const tip='Requires a connected NoMac and a same-repository PR branch';
 if(reviewFeedback&&data.writable&&!disabled){
  const actions=el('div','menu');
  const waiting=el('p','hint','Looking for review feedback…');
  actions.append(waiting);m.append(actions);
  const current=repo;
  const showRepair=({count=0,digest,error}={})=>{
   if(!actions.isConnected||menuAnchor!==anchor||repo!==current)return;
   actions.replaceChildren();
   if(error)actions.append(el('p','hint','Could not load review feedback.'));
   if(count)actions.append(el('p','hint',count+' unaddressed review '+(count===1?'item':'items')));
   const kind=repairAction(p,count);
   if(kind)actions.append(btn(kind==='fix-comments'?'Address '+count+' Review '+(count===1?'Comment':'Comments'):names[kind],e=>act(kind,i,p,undefined,e.currentTarget,digest),'',false));
   placeMenu();
  };
  req('/api/pr-feedback',{repo:current,issue:i.number,pr:p.number}).then(showRepair,()=>showRepair({error:true}));
 }else if(st.repair)add(st.repair,disabled,tip);
 }
 d.append(m);
 for(const l of (p.checks||[]).filter(x=>['FAILURE','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED'].includes(x.conclusion||x.state)).slice(0,8)){
 const row=el('div','prcheck');row.append(el('span','error','×'),link(l.name||l.context,l.detailsUrl||l.targetUrl));d.append(row);
 }
});
 if(!wasOpen&&j&&menuOpen())trackedPR={issue:i.number,pr:p.number};
}
function issueMenu(anchor,i){
 showMenu(anchor,'Issue #'+i.number,d=>{
 const m=el('div','menu');if(i.url)m.append(link('Open issue on GitHub ↗',i.url));
 if(i.state==='open'){
 m.append(btn(names['not-planned'],e=>act('not-planned',i,null,undefined,e.currentTarget),'',!data.writable));
 m.append(btn(names.duplicate,()=>{
 const n=el('input','original');n.type='number';n.min='1';n.placeholder='Original issue number';n.setAttribute('aria-label',n.placeholder);
 const go=btn('Close as Duplicate',()=>{if(n.reportValidity())act('duplicate',i,null,Number(n.value))});
 n.required=true;n.step='1';n.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();go.click()}});
 m.replaceChildren(n,go,btn('Cancel',()=>closeMenu(true),'quiet'));placeMenu();n.focus({preventScroll:true});
 },'',!data.writable));
 }
 d.append(m);
 });
}
async function act(kind,i,p,duplicate,anchor,feedback){
 if(!data.writable)return;
 const key=repo+':'+i.number+':'+(p?.number||''), isJob=!!jobsLabels[kind];
 if(isJob&&activeJobs().some(j=>jobTouches(j,i.number)||(p&&j.pr===p.number)))return;
 const runningRepo=repo;
 if(isJob){
  submissions.set(key,{repo,issue:i.number,pr:p?.number,state:'submitting',kind,note:'Checking the latest GitHub status before launch.'});
  if(p&&(menuOpen()||anchor))trackedPR={issue:i.number,pr:p.number};
  draw(true);
 }else closeMenu();
 if(dialog.open)dialog.close();notice(isJob||kind==='ready'?'':'Applying '+names[kind].toLowerCase()+'…');
 try{
  const result=await req('/api/action',{repo:runningRepo,issue:i.number,kind,pr:p?.number,sha:p?.sha,duplicate,feedback});
  submissions.delete(key);
  if(repo!==runningRepo)return;
  if(result.run&&data?.repo===runningRepo&&!data.jobs.some(j=>j.id===result.run.id))data.jobs.push(result.run);
  if(isJob)draw(true);
  notice(kind==='disable-auto'?'Auto-merge disabled for PR #'+p.number+'.':'');await load(true);
 }catch(e){
  submissions.delete(key);
  if(repo!==runningRepo)return;
  draw(true);notice(e.message,true);
 }
}
function unavailable(i){
 return activeJobs().some(j=>jobTouches(j,i.number))||(data.jobs||[]).some(j=>j.state==='needs-review'&&jobTouches(j,i.number));
}
function canSelect(i){
 return data.writable&&i.blockKnown&&!i.blockers.length&&issueActions(i,unavailable(i)).some(kind=>kind==='todo'||data.workerReady);
}
function drawBatch(){
 const trigger=$('select-issues'), bar=$('batch-actions');
 trigger.hidden=!batchWorkflows||!data?.writable;
 trigger.setAttribute('aria-pressed',String(selectionMode));
 trigger.textContent=selectionMode?'Exit selection':'Select issues';
 trigger.disabled=batchPending;
 bar.hidden=trigger.hidden||!selectionMode;
 bar.replaceChildren();
 if(bar.hidden)return;
 const items=[...selectedIssues].map(n=>data.issues.find(i=>i.number===n)).filter(Boolean);
 const shared=commonBatchActions(items,unavailable).filter(kind=>kind==='todo'||data.workerReady);
 const count=items.length;
 const title=el('span','batch-count',count+' selected');title.setAttribute('aria-live','polite');bar.append(title);
 if(count<2)bar.append(el('span','hint','Select two or more issues.'));
 else if(!shared.length)bar.append(el('span','hint','These issues don’t share an available action.'));
 if(batchPending)bar.append(el('span','hint','Checking the selected issues…'));
 const labels={todo:'Move selected to Todo',design:'Design selected',implement:'Implement in one PR'};
 for(const kind of shared)bar.append(btn(labels[kind],()=>runBatch(kind,items.map(i=>i.number)),kind==='implement'?'small primary':'small',batchPending));
 if(count)bar.append(btn('Clear selection',()=>{selectedIssues.clear();draw(true)},'small quiet',batchPending));
}
async function runBatch(kind,numbers){
 if(batchPending||numbers.length<2)return;
 batchPending=true;closeMenu();drawBatch();
 const runningRepo=repo,key=repo+':batch';
 if(kind!=='todo'){
  submissions.set(key,{repo,issue:numbers[0],issues:numbers,kind,state:'submitting',note:'Checking every selected issue before starting.'});
  draw(true);
 }
 try{
  const result=await req('/api/batch',{repo:runningRepo,issues:numbers,kind});
  if(repo!==runningRepo)return;
  if(result.run&&!data.jobs.some(j=>j.id===result.run.id))data.jobs.push(result.run);
  for(const n of result.moved||result.run?.issues||[])selectedIssues.delete(n);
  if(result.failed?.length){
   const moved=result.moved.length?result.moved.map(n=>'#'+n).join(', ')+' moved to Todo. ':'';
   notice(moved+'Not moved: '+result.failed.map(x=>'#'+x.issue).join(', ')+'. '+result.failed[0].error,true);
  }else{
   selectionMode=false;selectedIssues.clear();
   if(kind==='todo')notice(numbers.length+' issues moved to Todo.');
  }
  await load(true);
 }catch(e){if(repo===runningRepo)notice(e.message,true);}
 finally{submissions.delete(key);batchPending=false;draw(true);}
}
function card(i){
 const card=el('article','card'), meta=el('div','meta'), statuses=el('div','card-status');
 const menu=markTrigger(btn('⋯',e=>issueMenu(e.currentTarget,i),'compact',false,'Issue actions'));
 menu.setAttribute('aria-label','Actions for issue #'+i.number);
 const number=link('#'+i.number,i.url);
 if(selectionMode&&i.state==='open'&&(canSelect(i)||selectedIssues.has(i.number))){
  const start=el('div','card-selection'),box=el('input');box.type='checkbox';box.className='select-card';box.dataset.selectIssue=String(i.number);
  box.checked=selectedIssues.has(i.number);box.disabled=batchPending;
  box.setAttribute('aria-label','Select issue #'+i.number+': '+i.title);
  card.classList.toggle('selected-card',box.checked);
  box.addEventListener('change',()=>{
   if(box.checked)selectedIssues.add(i.number);else selectedIssues.delete(i.number);
   card.classList.toggle('selected-card',box.checked);drawBatch();
  });
  start.append(box,number);meta.append(start,menu);
 }else meta.append(number,menu);
 const jobs=activeJobs(), running=jobs.find(j=>jobTouches(j,i.number))||jobs.find(j=>i.prs.some(p=>p.number===j.pr));
 const last=[...(data.jobs||[])].reverse().find(j=>jobTouches(j,i.number));
 if(!running&&last?.state==='needs-review')statuses.append(el('span','pending','◷ Review changes'));
 if(!running&&i.labels.some(l=>l.name.toLowerCase()==='automation error'))statuses.append(el('span','error','● Error'));
 if(i.blockers.length)statuses.append(el('span','pending','⊘ Blocked'));
 if(running)statuses.append(el('span','busy','◷ '+jobStatus(running)));
 card.append(meta);
 if(statuses.childElementCount)card.append(statuses);
 card.append(link(i.title,i.url,'issue-link'));
 const tags=el('div','chips');if(i.type)tags.append(el('span','tag type',i.type));i.labels.filter(l=>!running||!['automation error',...activeLabels.map(n=>n.toLowerCase())].includes(l.name.toLowerCase())).forEach(l=>tags.append(el('span','tag',l.name)));if(tags.childElementCount)card.append(tags);
 const columns=el('div','actions');const stage=i.state==='closed'?'Done':i.status?.name||'Backlog';
 if(i.blockers.length){const b=el('div','hint');b.append(document.createTextNode('Waiting on '));i.blockers.forEach((d,n)=>{if(n)b.append(document.createTextNode(', '));b.append(link('#'+d.number,d.url))});card.append(b)}
 if(stage==='Backlog'&&i.blockKnown&&!i.blockers.length)columns.append(btn(names.todo,()=>act('todo',i),'small primary',!data.writable));
 if(stage==='Backlog'&&!i.blockKnown)card.append(el('div','hint','Blockers not verified'));
 if(['Todo','In progress'].includes(stage)&&!i.prs.some(p=>p.state==='OPEN')){
 const off=!data.writable||!data.workerReady||!!running||last?.state==='needs-review'||i.labels.some(l=>activeLabels.includes(l.name));const title=!data.workerReady?'Connect NoMac to start: see Spectral README':'';
 columns.append(markTrigger(btn(names.design,e=>act('design',i,null,undefined,e.currentTarget),'small',off,title)),markTrigger(btn(names.implement,e=>act('implement',i,null,undefined,e.currentTarget),'small primary',off,title)));
 }
 if(running?.id||(!running&&last))columns.append(btn(running?'View job':last.state==='needs-review'?'Review changes':'Last job',()=>workNote(running||last),'small'));
 if(columns.childElementCount)card.append(columns);
 if(i.prs.length){const p=el('div','prs');for(const x of i.prs)p.append(badge(x,i,jobs.find(j=>j.pr===x.number)||running));card.append(p)}
 return card;
}
function draw(keepOpen=false){
 if(!data)return;
 const track=keepOpen?trackedPR:null;
 closeMenu();
 const focusIssue=document.activeElement?.dataset?.selectIssue;
 const q=$('search').value.trim().toLowerCase(), scroll=board.scrollLeft;
 board.replaceChildren();$('mode').textContent=repo==='demo/spectral'?'Demo · no changes online':data.writable?(data.workerReady?'Live enabled':'Writes enabled · NoMac not connected'):'GitHub · read only';
 const running=data.runningWorkflows;
 $('subtitle').textContent=repo==='demo/spectral'?'Try the issue and PR workflows with sample data. No GitHub changes or NoMac charges.':data.issues.filter(i=>statusName(i)!=='Done').length+' open GitHub issues · '+data.repo+
  (data.writable&&Number.isSafeInteger(running)?' · '+running+' active workflow'+(running===1?'':'s'):'');
 for(const [n,s] of col.entries()){
 const sect=el('section','column'), head=el('div','col-top');
 const candidates=s==='Done'?recentDone(data.issues):data.issues.filter(i=>statusName(i)===s);
 const matches=candidates.filter(i=>!q||[i.title,i.number,i.type,...i.labels.map(l=>l.name),...i.prs.map(p=>'PR #'+p.number)].join(' ').toLowerCase().includes(q));
 head.append(el('span','dot '+colors[n]),el('span','',s),el('span','count',String(matches.length)));sect.append(head);
 const stack=el('div','cards');if(matches.length)matches.forEach(i=>stack.append(card(i)));else stack.append(el('div','empty',s==='Done'&&!q?'No closed issues yet':'No matching issues'));
 sect.append(stack);
 if(s==='Done'){const url=closedIssuesUrl(data.repo);if(url)sect.append(link('View all closed issues on GitHub ↗',url,'done-link'));}
 board.append(sect);
 }board.scrollLeft=scroll;drawBatch();
 if(focusIssue&&/^\d+$/.test(focusIssue))board.querySelector('[data-select-issue="'+focusIssue+'"]')?.focus({preventScroll:true});
 if(track){
  const i=data.issues.find(i=>i.number===track.issue), p=i?.prs.find(p=>p.number===track.pr);
  const anchor=p&&board.querySelector('[data-issue="'+i.number+'"][data-pr="'+p.number+'"]');
  if(anchor)prMenu(anchor,p,i,activeJobs().find(j=>j.pr===p.number)||activeJobs().find(j=>jobTouches(j,i.number)));
 }
}
async function load(force=false){
 if(loading&&!force){refreshPending=true;return}
 const c=++seq,current=repo;loading=true;
 try{const x=await req('/api/board?repo='+encodeURIComponent(current)+'&closed=1'+(force?'&fresh=1':''));if(c===seq){const next=JSON.stringify(x);data=x;if(force||next!==lastPayload){lastPayload=next;draw(true)}}}catch(e){if(c===seq){notice(e.message,true);if(data?.repo!==current){data=null;board.replaceChildren()}}}finally{if(c===seq){loading=false;if(refreshPending){refreshPending=false;void load()}}}
}
let notifyRepo,notifyFeed={events:[]},notifyPending,notifyError=false;
const notifySettings='spectral:desktop-notifications';
const readLocal=k=>{try{return localStorage.getItem(k)}catch{return null}};
const writeLocal=(k,v)=>{try{localStorage.setItem(k,v)}catch{}};
const notifyKey=(r,type)=>'spectral:notifications:'+r+':'+type;
const readCursor=(r,type)=>Number(readLocal(notifyKey(r,type)))||0;
const desktopsOn=()=>typeof Notification!=='undefined'&&Notification.permission==='granted'&&readLocal(notifySettings)==='on';
function drawNotifications(){
 const list=$('notification-list'), n=$('notification-count'), msg=$('notification-message'), desktop=$('notifications-desktop');
 const mine=notifyRepo===repo, events=mine?notifyFeed.events:[];
 const read=readCursor(repo,'read'), unread=events.filter(e=>e.id>read).length;
 n.textContent=unread>99?'99+':String(unread);n.hidden=!unread;
 $('notifications').setAttribute('aria-label',unread?'Notifications, '+unread+' unread':'Notifications');
 $('notifications-read').disabled=!unread;
 const unsupported=typeof Notification==='undefined'||!window.isSecureContext;
 desktop.disabled=unsupported||notifyFeed.supported===false||repo==='demo/spectral'||(!unsupported&&Notification.permission==='denied');
 desktop.textContent=unsupported?'Desktop alerts unavailable in this browser':Notification.permission==='denied'?'Desktop alerts blocked by browser':desktopsOn()?'Disable desktop alerts':'Enable desktop alerts';
 msg.textContent=notifyError?'Could not check for notifications. Trying again soon.':
  !mine?'Checking for updates…':notifyFeed.supported===false?'Notifications are available for writable repositories.':
  !notifyFeed.issueSync?'Could not refresh GitHub issue changes. Job updates are still shown.':
  !events.length?'No new activity yet.':'';
 msg.hidden=!msg.textContent;
 list.replaceChildren();
 for(const e of [...events].reverse()){
  const li=el('li',e.id>read?'unread':'');
  const title=e.kind==='issue'?'Issue #'+e.issue+' moved to '+e.to:e.title+' · '+(e.issues?.length>1?e.issues.length+' issues':e.pr?'PR #'+e.pr:'Issue #'+e.issue);
  li.append(el('strong','',title),el('span','hint',e.kind==='issue'?e.from+' → '+e.to:(jobsLabels[e.workflow]||e.workflow||'Spectral workflow')));
  const row=el('div','notification-row');
  row.append(el('time','hint',new Date(e.at).toLocaleString()));
  const job=e.job&&data?.jobs?.find(j=>j.id===e.job);
  if(job)row.append(btn('View job',()=>{$('notification-panel').hidePopover();workNote(job)},'quiet'));
  else if(repo!=='demo/spectral')row.append(link('Open on GitHub','https://github.com/'+repo+'/'+(e.pr?'pull/'+e.pr:'issues/'+e.issue)));
  li.append(row);list.append(li);
 }
}
function desktopAlert(event,current){
 try {
  const n=new Notification('Spectral', {body:event.kind==='issue'?'An issue moved to a different status.':event.title+'.',tag:'spectral:'+current+':'+event.id});
  n.onclick=()=>{window.focus();const panel=$('notification-panel');if(!panel.matches(':popover-open'))panel.showPopover();n.close();};
 }catch{} // The inbox remains usable when the OS or browser suppresses alerts.
}
async function pollNotifications(){
 if(!repo||notifyPending===repo)return;
 const current=repo;notifyPending=current;
 try{
  const fresh=await req('/api/notifications',{repo:current});
  if(repo!==current)return;
  notifyRepo=current;notifyFeed=fresh;notifyError=false;
  const max=fresh.events.at(-1)?.id;
  if(max!==undefined&&current!=='demo/spectral'){
   const raw=readLocal(notifyKey(current,'delivered'));
   const previous=Number(raw)||0;
   // Claim delivery before notifying, so another open tab sees the new cursor.
   if(raw===null||max>previous){
    writeLocal(notifyKey(current,'delivered'),max);
    if(raw!==null&&desktopsOn())for(const e of fresh.events.filter(e=>e.id>previous))desktopAlert(e,current);
   }
  }
 }catch{if(repo===current)notifyError=true;}
 finally{if(notifyPending===current)notifyPending=null;if(repo===current)drawNotifications();}
}
$('notifications').addEventListener('click',()=>{drawNotifications();void pollNotifications()});
$('notifications-read').addEventListener('click',()=>{
 if(notifyRepo===repo)writeLocal(notifyKey(repo,'read'),notifyFeed.events.at(-1)?.id||0);
 drawNotifications();
});
$('notifications-desktop').addEventListener('click',async()=>{
 if(desktopsOn())writeLocal(notifySettings,'off');
 else if(typeof Notification!=='undefined'){
  try{if(await Notification.requestPermission()==='granted')writeLocal(notifySettings,'on');}catch{}
 }
 drawNotifications();
});
window.addEventListener('storage',e=>{if(e.key?.startsWith('spectral:'))drawNotifications()});
window.addEventListener('focus',()=>{void pollNotifications()});
$('repos').addEventListener('submit',e=>{e.preventDefault();const next=$('repo').value.trim().toLowerCase();if(next!==repo){selectedIssues.clear();selectionMode=false;}repo=next;notifyError=false;drawNotifications();void pollNotifications();dialog.close();notice('Loading repository…');load(true).then(()=>{if(data?.repo.toLowerCase()===repo.toLowerCase())notice('')})});
$('select-issues').addEventListener('click',()=>{selectionMode=!selectionMode;if(!selectionMode)selectedIssues.clear();draw(true)});
$('search').addEventListener('input',()=>draw());$('refresh').addEventListener('click',()=>{notice('');load(true)});
(async()=>{try{const c=await req('/api/config');token=c.token;reviewFeedback=c.reviewFeedback;batchWorkflows=c.batchWorkflows;repo=c.default;$('repo').value=repo;const dl=$('repo-list');const add=s=>{const o=el('option');o.value=s;dl.append(o)};add('demo/spectral');void pollNotifications();setInterval(pollNotifications,12500);await load();req('/api/repos').then(x=>x.forEach(add)).catch(()=>{});setInterval(()=>{if(!dialog.open&&(!menuOpen()||trackedPR)&&!document.hidden)load()},6500)}catch(e){notice(e.message,true)}})();
