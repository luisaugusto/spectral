const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e};
const $=id=>document.getElementById(id), board=$('board'),dialog=$('dialog'),body=$('dialog-body'), dropdown=$('card-actions');
const col=['Backlog','Todo','In progress','In review','Done'], colors=['','todo','progress','review','done'];
const names={todo:'Move to Todo',design:'Start Design',implement:'Implement','fix-checks':'Fix Failing Checks','fix-conflicts':'Fix Conflicts','fix-both':'Fix Checks & Conflicts',ready:'Merge when Ready',merge:'Merge',queue:'Add to Merge Queue','not-planned':'Close as Not Planned',duplicate:'Close as Duplicate'};
const jobsLabels={design:'Design in progress',implement:'Implementing','fix-checks':'Fixing checks','fix-conflicts':'Fixing conflicts','fix-both':'Fixing checks and conflicts'};
const activeLabels=['design pending','implementing','Fixing Conflicts','Fixing Signals','Fixing Conflicts and Signals'];
let data,repo,token,lastPayload,loading=false,seq=0,refreshPending=false;
let menuAnchor=null;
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
 if(e.newState==='closed'&&menuAnchor){menuAnchor.setAttribute('aria-expanded','false');menuAnchor=null;}
});
dropdown.addEventListener('keydown',e=>{
 if(e.key==='Escape'){e.preventDefault();closeMenu(true);}
});
window.addEventListener('resize',placeMenu);
window.addEventListener('scroll',()=>{if(menuOpen())placeMenu()},{capture:true,passive:true});
function markTrigger(b){
 b.setAttribute('aria-controls',dropdown.id);b.setAttribute('aria-expanded','false');return b;
}
function confirmInline(anchor,title,message,confirm){
 const render=d=>{
 d.append(el('p','dropdown-note',message));
 const m=el('div','menu');m.append(btn(title,confirm),btn('Cancel',()=>closeMenu(true),'quiet'));
 d.append(m);
 };
 if(menuOpen()&&dropdown.contains(anchor)){render(menuHeading(title));placeMenu();dropdown.querySelector('.quiet').focus({preventScroll:true});}
 else showMenu(anchor,title,render);
}

function notice(msg,bad=false){const n=$('notice');n.textContent=msg;n.className='notice'+(bad?' error':'');n.hidden=!msg}
async function req(url,payload){const r=await fetch(url,payload?{method:'POST',headers:{'Content-Type':'application/json','X-Spectral-Token':token},body:JSON.stringify(payload)}:{});const x=await r.json();if(!r.ok)throw Error(x.error);return x}
function link(label,url,cls){const a=el('a',cls,label);if(typeof url==='string'&&/^https:\/\/github\.com\//.test(url)){a.href=url;a.target='_blank';a.rel='noopener noreferrer'}return a}
function btn(label,f,cls='',disabled=false,title){const b=el('button',cls,label);b.type='button';b.disabled=disabled;if(title)b.title=title;b.addEventListener('click',f);return b}
function show(title){closeMenu();$('dialog-title').textContent=title;body.replaceChildren();if(!dialog.open)dialog.showModal();return body}
function workNote(j){const d=show('Workflow · '+(jobsLabels[j.kind]||j.kind));d.append(el('p','dialog-note',j.note||j.state));if(j.state==='running')d.append(btn('Cancel job',async()=>{try{await req('/api/cancel',{id:j.id});dialog.close();await load(true)}catch(e){notice(e.message,true)}}));for(const s of j.shots||[]){const img=el('img','shot');img.alt='Simulator screenshot';img.src='/artifact/'+j.id+'/'+s;d.append(img)}}
const pstatus=p=>{
 const conflict=p.mergeable==='CONFLICTING',failed=['FAILURE','ERROR'].includes(p.rollup),running=['PENDING','EXPECTED'].includes(p.rollup);
 const merge=!p.draft&&p.mergeable==='MERGEABLE'&&['CLEAN','HAS_HOOKS'].includes(p.mergeState)&&!failed&&!running&&!['REVIEW_REQUIRED','CHANGES_REQUESTED'].includes(p.review);
 return {conflict,failed,running,merge,repair:conflict&&failed?'fix-both':conflict?'fix-conflicts':failed?'fix-checks':null}
};
function badge(p,i,j){
 const st=pstatus(p), d=el('button','badge');d.type='button';const v=el('span','symbols');
 const indicators=[];
 if(p.queued)indicators.push(['◷','pending','In merge queue']);
 else if(p.state==='MERGED')indicators.push(['✓','ok','Merged']);
 else if(p.state==='CLOSED')indicators.push(['×','','Closed']);
 else{if(st.conflict)indicators.push(['⚡','conflict','Merge conflict']);if(st.failed)indicators.push(['×','error','Checks failed']);if(st.running)indicators.push(['◷','pending','Checks running']);if(p.rollup==='SUCCESS')indicators.push(['✓','ok','Checks passed']);if(p.auto)indicators.push(['↪','ok','Auto-merge enabled']);if(!indicators.length)indicators.push(['◇','','No check result']);}
 for(const [symbol,cl] of indicators)v.append(el('span',cl,symbol+' '));
 d.append(v,document.createTextNode('PR #'+p.number));d.title=indicators.map(x=>x[2]).join(' · ');
 d.setAttribute('aria-label','Pull request '+p.number+': '+d.title+'. Open actions');markTrigger(d);
 d.addEventListener('click',()=>prMenu(d,p,i,j));return d;
}
function prMenu(anchor,p,i,j){
 showMenu(anchor,'PR #'+p.number+' · '+p.title,d=>{
 const st=pstatus(p);
 if(p.url)d.append(link('Open on GitHub ↗',p.url,'hint'));
 if(p.queued){d.append(el('p','pending','◷ In merge queue'+(p.queue?.position?' · position '+p.queue.position:'')+(p.queue?.state?' · '+p.queue.state.replaceAll('_',' ').toLowerCase():'')));return}
 if(p.state!=='OPEN'){d.append(el('p','hint',p.state==='MERGED'?'Merged':'Closed'));return}
 if(p.draft){d.append(el('p','hint','Draft pull request'));return}
 if(p.auto)d.append(el('p','ok','↪ GitHub auto-merge enabled'));
 const summary=[st.conflict?'Merge conflicts':null,st.failed?'Checks failed':st.running?'Checks running':p.rollup==='SUCCESS'?'Checks passed':null].filter(Boolean).join(' · ');
 if(summary)d.append(el('p','hint',summary));
 const m=el('div','menu');const add=(k,disabled=false,tip)=>m.append(btn(names[k],e=>act(k,i,p,undefined,e.currentTarget),'',!data.writable||!!j||disabled,tip));
 const external=p.url&&!new URL(p.url).pathname.toLowerCase().startsWith('/'+data.repo.toLowerCase()+'/pull/');
 if(!external){
 if(p.queueEnabled&&!st.conflict)add('queue');
 else if(!p.queueEnabled&&st.merge)add('merge');
 else if(!p.queueEnabled&&data.auto&&!p.auto)add('ready');
 if(st.repair)add(st.repair,!data.workerReady||(p.headRepo&&p.headRepo.toLowerCase()!==data.repo.toLowerCase()),'Requires a connected NoMac and a same-repository PR branch');
 }
 d.append(m);
 for(const l of (p.checks||[]).filter(x=>['FAILURE','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED'].includes(x.conclusion||x.state)).slice(0,8)){
 const row=el('div','prcheck');row.append(el('span','error','×'),link(l.name||l.context,l.detailsUrl||l.targetUrl));d.append(row);
 }
});
}
function issueMenu(anchor,i){
 showMenu(anchor,'Issue #'+i.number,d=>{
 const m=el('div','menu');if(i.url)m.append(link('Open issue on GitHub ↗',i.url));
 if(i.state==='open'){
 m.append(btn(names['not-planned'],e=>act('not-planned',i,null,undefined,e.currentTarget),'',!data.writable));
 m.append(btn(names.duplicate,()=>{
 const n=el('input','original');n.type='number';n.min='1';n.placeholder='Original issue number';n.setAttribute('aria-label',n.placeholder);
 const go=btn('Confirm duplicate',()=>{if(n.reportValidity())act('duplicate',i,null,Number(n.value))});
 n.required=true;n.step='1';n.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();go.click()}});
 m.replaceChildren(n,go,btn('Cancel',()=>closeMenu(true),'quiet'));placeMenu();n.focus({preventScroll:true});
 },'',!data.writable));
 }
 d.append(m);
 });
}
async function act(kind,i,p,duplicate,anchor,confirmed=false){
 if(!data.writable)return;
 const paid=jobsLabels[kind]&&repo!=='demo/spectral';
 if(!confirmed&&(paid||['merge','ready','queue','not-planned'].includes(kind))){
 const msg=paid?'Start a paid NoMac session? This pilot caps a session at 30 minutes and $0.65.':names[kind]+' for '+(p?'PR #'+p.number:'issue #'+i.number)+'?';
 confirmInline(anchor,names[kind],msg,()=>act(kind,i,p,duplicate,null,true));return;
 }
 closeMenu();if(dialog.open)dialog.close();notice('Applying '+names[kind].toLowerCase()+'…');
 try{await req('/api/action',{repo,issue:i.number,kind,pr:p?.number,sha:p?.sha,duplicate});notice('');await load(true)}catch(e){notice(e.message,true)}
}
function card(i){
 const card=el('article','card'), meta=el('div','meta');meta.append(link('#'+i.number,i.url));
 const running=data.jobs?.find(j=>j.issue===i.number&&j.state==='running')||data.jobs?.find(j=>i.prs.some(p=>p.number===j.pr)&&j.state==='running');
 const last=[...(data.jobs||[])].reverse().find(j=>j.issue===i.number);
 if(i.labels.some(l=>l.name==='Automation Error'))meta.append(el('span','error','● Error'));
 if(i.blockers.length)meta.append(el('span','pending','⊘ Blocked'));
 if(running)meta.append(el('span','busy','◷ '+jobsLabels[running.kind]));
 meta.append(el('span','spacer'),markTrigger(btn('⋯',e=>issueMenu(e.currentTarget,i),'compact',false,'Issue actions')));card.append(meta,link(i.title,i.url,'issue-link'));
 const tags=el('div','chips');if(i.type)tags.append(el('span','tag type',i.type));i.labels.forEach(l=>tags.append(el('span','tag',l.name)));if(tags.childElementCount)card.append(tags);
 const columns=el('div','actions');const stage=i.state==='closed'?'Done':i.status?.name||'Backlog';
 if(i.blockers.length){const b=el('div','hint');b.append(document.createTextNode('Waiting on '));i.blockers.forEach((d,n)=>{if(n)b.append(document.createTextNode(', '));b.append(link('#'+d.number,d.url))});card.append(b)}
 if(stage==='Backlog'&&i.blockKnown&&!i.blockers.length)columns.append(btn(names.todo,()=>act('todo',i),'small primary',!data.writable));
 if(stage==='Backlog'&&!i.blockKnown)card.append(el('div','hint','Blockers not verified'));
 if(['Todo','In progress'].includes(stage)&&!i.prs.some(p=>p.state==='OPEN')){
 const off=!data.writable||!data.workerReady||!!running||i.labels.some(l=>activeLabels.includes(l.name));const title=!data.workerReady?'Connect NoMac to start: see Spectral README':'';
 columns.append(markTrigger(btn(names.design,e=>act('design',i,null,undefined,e.currentTarget),'small',off,title)),markTrigger(btn(names.implement,e=>act('implement',i,null,undefined,e.currentTarget),'small primary',off,title)));
 }
 if(running||last)columns.append(btn(running?'View job':'Last job',()=>workNote(running||last),'small'));
 if(columns.childElementCount)card.append(columns);
 if(i.prs.length){const p=el('div','prs');for(const x of i.prs)p.append(badge(x,i,running));card.append(p)}
 return card;
}
function draw(){
 if(!data)return;
 closeMenu();
 const q=$('search').value.trim().toLowerCase(), scroll=board.scrollLeft;
 board.replaceChildren();$('mode').textContent=repo==='demo/spectral'?'Demo · no changes online':data.writable?(data.workerReady?'Live enabled':'Writes enabled · NoMac not connected'):'GitHub · read only';
 $('subtitle').textContent=repo==='demo/spectral'?'Try the issue and PR workflows with sample data. No GitHub changes or NoMac charges.':data.issues.length+' GitHub issues · '+data.repo;
 for(const [n,s] of col.entries()){
 const sect=el('section','column'), head=el('div','col-top');
 const matches=data.issues.filter(i=>(i.state==='closed'?'Done':col.includes(i.status?.name)?i.status.name:'Backlog')===s).filter(i=>!q||[i.title,i.number,i.type,...i.labels.map(l=>l.name),...i.prs.map(p=>'PR #'+p.number)].join(' ').toLowerCase().includes(q));
 head.append(el('span','dot '+colors[n]),el('span','',s),el('span','count',String(matches.length)));sect.append(head);
 const stack=el('div','cards');if(matches.length)matches.forEach(i=>stack.append(card(i)));else stack.append(el('div','empty',s==='Done'&&!$('closed').checked&&repo!=='demo/spectral'?'Enable Include closed':'No matching issues'));
 sect.append(stack);board.append(sect);
 }board.scrollLeft=scroll;
}
async function load(force=false){
 if(loading&&!force){refreshPending=true;return}
 const c=++seq,current=repo;loading=true;
 try{const x=await req('/api/board?repo='+encodeURIComponent(current)+'&closed='+($('closed').checked?1:0)+(force?'&fresh=1':''));if(c===seq){const next=JSON.stringify(x);data=x;if(force||next!==lastPayload){lastPayload=next;draw()}}}catch(e){if(c===seq){notice(e.message,true);if(data?.repo!==current){data=null;board.replaceChildren()}}}finally{if(c===seq){loading=false;if(refreshPending){refreshPending=false;void load()}}}
}
$('repos').addEventListener('submit',e=>{e.preventDefault();repo=$('repo').value.trim();dialog.close();notice('Loading repository…');load(true).then(()=>{if(data?.repo.toLowerCase()===repo.toLowerCase())notice('')})});
$('search').addEventListener('input',draw);$('closed').addEventListener('change',()=>load(true));$('refresh').addEventListener('click',()=>{notice('');load(true)});
(async()=>{try{const c=await req('/api/config');token=c.token;repo=c.default;$('repo').value=repo;const dl=$('repo-list');const add=s=>{const o=el('option');o.value=s;dl.append(o)};add('demo/spectral');await load();req('/api/repos').then(x=>x.forEach(add)).catch(()=>{});setInterval(()=>{if(!dialog.open&&!menuOpen()&&!document.hidden)load()},6500)}catch(e){notice(e.message,true)}})();
