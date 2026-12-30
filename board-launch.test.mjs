import { pendingActions } from './public/pending.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext as vm } from 'node:vm';
import {
  JOBS,
  prState as pstatus,
  repairAction,
  canQueue,
  canEnableAutoMerge,
  canEnableAutoMergeDuringRepair,
  statusName,
  recentDone,
  closedIssuesUrl,
  jobIssues,
  jobTouches,
  issueActions,
  commonBatchActions,
  canImplementIssue,
  validRepo,
  normalizeRepositorySelection,
  canPublishDraft,
  prActionVersion,
  queueAttemptKey,
  prCardActions,
  prActionReflected,
  applyPRCardSnapshot,
} from './core.mjs';
const runInNewContext = (src, ctx) =>
  vm(src, {
    pendingActions,
    JOBS,
    pstatus,
    repairAction,
    canQueue,
    canEnableAutoMerge,
    canEnableAutoMergeDuringRepair,
    statusName,
    recentDone,
    closedIssuesUrl,
    jobIssues,
    jobTouches,
    issueActions,
    commonBatchActions,
    canImplementIssue,
    validRepo,
    normalizeRepositorySelection,
    canPublishDraft,
    prActionVersion,
    queueAttemptKey,
    prCardActions,
    prActionReflected,
    applyPRCardSnapshot,
    ...ctx,
  });

const source = readFileSync(new URL('./public/board.js', import.meta.url), 'utf8').replace(
  /^import\s+[^;]+;\s*/gm,
  '',
);
function setup() {
  const node = {
    addEventListener() {},
    matches() {
      return false;
    },
  };
  const calls = [],
    notices = [];
  const context = {
    document: { getElementById: () => node },
    window: { addEventListener() {} },
    fetch: () => new Promise(() => {}),
    calls,
    notices,
  };
  const invoke = runInNewContext(
    source +
      `
 repositories=['org/project','other/project'];boards.set('org/project',{repo:'org/project',writable:true,jobs:[],workerReady:true});boards.set('other/project',{repo:'other/project',writable:true,jobs:[],workerReady:true});
 draw=()=>{};load=async()=>{};
 notice=(msg,bad)=>notices.push({msg,bad});
 req=async (path,body)=>{
  calls.push({path,body});
  if(body.kind==='fix-conflicts')throw Object.assign(Error('NoMac unavailable'),{definitive:true});
  return {run:{id:'new-job-'+body.issue,state:'running',issue:body.issue,pr:body.pr}};
 };
 (kind,issue,pr,feedback,r='org/project')=>act(r,kind,issue==null?null:{number:issue},pr?{number:pr,sha:'expected'}:null,undefined,feedback);
 `,
    context,
  );
  return { invoke, calls, notices };
}
test('all live workflow buttons dispatch directly and show no launch banner', async () => {
  const { invoke, calls, notices } = setup();
  const jobs = Object.keys(JOBS);
  for (const [idx, kind] of jobs.entries())
    await invoke(kind, idx + 1, idx >= 2 ? idx + 11 : undefined, idx >= 5 ? 'feedback-snapshot' : undefined);
  assert.deepEqual(
    calls.map((c) => c.body.kind),
    jobs,
  );
  assert.ok(calls.every((c) => c.path === '/api/action'));
  assert.equal(calls[4].body.sha, 'expected');
  assert.deepEqual(
    notices.filter((n) => n.msg).map((n) => [n.msg, n.bad]),
    [['NoMac unavailable. Check the current state and try again.', true]],
  );
  assert.equal(calls[5].body.feedback, 'feedback-snapshot');
  await invoke('fix-both', 5, 15);
  assert.equal(calls.length, jobs.length, 'does not launch another repair on an active issue');
  await invoke('fix-both', 5, 15, undefined, 'other/project');
  assert.equal(
    calls.at(-1).body.repo,
    'other/project',
    'same issue number in another repository is independent',
  );
  await invoke('fix-comments', null, 81, 'feedback');
  assert.equal(calls.at(-1).body.issue, null);
  assert.equal(calls.at(-1).body.pr, 81);
});
test('merge, queue, and close actions send on the first click without confirmation', async () => {
  const { invoke, calls } = setup();
  const actions = ['merge', 'queue', 'not-planned', 'duplicate', 'disable-auto', 'close-done'];
  for (const kind of actions)
    await invoke(kind, 1, ['not-planned', 'duplicate', 'close-done'].includes(kind) ? undefined : 10);
  assert.deepEqual(
    calls.map((c) => c.body.kind),
    actions,
  );
  assert.equal(calls[0].body.sha, 'expected');
  assert.doesNotMatch(source, /confirmInline|Confirm discard/);
});
test('Merge when Ready enables auto-merge directly with no banner', async () => {
  const { invoke, calls, notices } = setup();
  await invoke('ready', 1, 10);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.kind, 'ready');
  assert.equal(calls[0].body.sha, 'expected');
  assert.ok(notices.some((n) => /waiting for GitHub to confirm/i.test(n.msg)));
});

test('desktop alerts are opt-in, generic and not repeated by the next poll', async () => {
  const stub = { addEventListener() {} };
  const storage = new Map(),
    shown = [];
  // Initialize from the current feed on first view and never replay its history.
  const context = {
    document: { getElementById: () => stub },
    window: { addEventListener() {} },
    fetch: () => new Promise(() => {}),
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    Notification: class {
      static permission = 'granted';
      constructor(title, options) {
        shown.push({ title, ...options });
      }
    },
    events: [{ id: 1, kind: 'issue', to: 'Sensitive title' }],
  };
  const app = runInNewContext(
    source +
      `
 repositories=['org/project'];drawNotifications=()=>{};
 req=async()=>({events,issueSync:true,supported:true});
 ({pollNotifications,enable:()=>writeLocal(notifySettings,'on')});
 `,
    context,
  );
  await app.pollNotifications();
  context.events.push({ id: 2, kind: 'job', title: 'Job completed' });
  await app.pollNotifications();
  assert.equal(shown.length, 0);
  app.enable();
  context.events.push({ id: 3, kind: 'issue', to: 'Sensitive title' });
  await app.pollNotifications();
  await app.pollNotifications();
  assert.equal(shown.length, 1);
  assert.equal(shown[0].body, 'An issue moved to a different status.');
});

test('toasts dismiss or expire without hiding errors on a timer', () => {
  const nodes = new Map();
  const lookup = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        addEventListener() {},
        setAttribute(key, value) {
          this[key] = value;
        },
      });
    return nodes.get(id);
  };
  const timers = new Map();
  let id = 0;
  const open = runInNewContext(source + '\nnotice;', {
    document: { getElementById: lookup },
    window: { addEventListener() {} },
    fetch: () => new Promise(() => {}),
    setTimeout: (callback) => {
      timers.set(++id, callback);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  open('Saved');
  assert.equal(lookup('notice').className, 'toast');
  assert.equal(lookup('notice').hidden, false);
  assert.equal(lookup('toast-message').textContent, 'Saved');
  assert.equal(lookup('toast-message').role, 'status');
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  assert.equal(lookup('notice').hidden, true);
  open('Could not save', true);
  assert.equal(lookup('toast-message').role, 'alert');
  assert.equal(timers.size, 0);
  open('');
  assert.equal(lookup('notice').hidden, true);
});

test('Legacy closed issue helper is capped at ten by update timestamp, not issue number or input order', () => {
  const oldest = { number: 999, state: 'closed', updatedAt: '2025-01-01' };
  const closed = Array.from({ length: 12 }, (_, i) => ({
    number: 100 - i,
    state: 'closed',
    updatedAt: '2026-12-' + String(i + 1).padStart(2, '0'),
  }));
  const open = { number: 1500, state: 'open', updatedAt: '2026-12-30' };
  assert.deepEqual(
    recentDone([oldest, open, ...closed]).map((i) => i.number),
    [89, 90, 91, 92, 93, 94, 95, 96, 97, 98],
  );
  const url = new URL(closedIssuesUrl('owner/my-repo'));
  assert.equal(url.pathname, '/owner/my-repo/issues');
  assert.equal(url.searchParams.get('q'), 'is:issue is:closed sort:updated-desc');
  assert.equal(closedIssuesUrl('demo/spectral'), null);
  assert.doesNotMatch(
    readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'),
    /Include closed|id="closed"/,
  );
});

test('combined projection separates issues, open PRs, queue, and blocked issue visibility', () => {
  const stub = { addEventListener() {} };
  const rows = runInNewContext(
    source +
      `
 repositories=['org/a','org/b'];
 const issue=(number,opts={})=>({number,title:'Shared title',state:'open',status:{name:'Backlog'},type:'Task',labels:[],blockers:[],prs:[],...opts});
 const pull=(number,opts={})=>({number,title:'Proposed change',state:'OPEN',linkedIssues:[],...opts});
 boards.set('org/a',{issues:[issue(1),issue(2,{blockers:[{number:1}]}),issue(3,{prs:[pull(100)]}),issue(4,{status:{name:'In progress'}})],pullRequests:[pull(100),pull(101,{queued:true})],jobs:[]});
 boards.set('org/b',{issues:[issue(1)],pullRequests:[pull(100)],jobs:[]});
 const a=visibleRows('');showBlocked=true;const b=visibleRows('');({a:a.result.map(x=>x.map(row=>row.r+':'+(row.i||row.p).number)),blocked:a.blocked.length,b:b.result.map(x=>x.length)});`,
    {
      document: { getElementById: () => stub },
      window: { addEventListener() {} },
      fetch: () => new Promise(() => {}),
    },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), {
    a: [['org/a:1', 'org/b:1'], ['org/a:4'], ['org/a:100', 'org/b:100'], ['org/a:101']],
    blocked: 1,
    b: [3, 1, 2, 1],
  });
});

test('draft PR status shows checks without redundant visual Draft text and retains the publish-only action', () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this._text = '';
    }
    set textContent(value) {
      this._text = String(value);
    }
    get textContent() {
      return this._text + this.children.map((n) => n.textContent).join('');
    }
    get childElementCount() {
      return this.children.length;
    }
    addEventListener() {}
    setAttribute(key, value) {
      this.attrs[key] = value;
    }
    append(...children) {
      this.children.push(...children);
    }
  }
  const stub = new Node('div'),
    document = { getElementById: () => stub, createElement: (tag) => new Node(tag) };
  const { card, menu } = runInNewContext(
    source +
      `
 const repo='org/project';boards.set(repo,{repo,writable:true,workerReady:true,jobs:[],issues:[]});
 const p={number:97,title:'Example draft',state:'OPEN',draft:true,queued:false,auto:false,mergeable:'MERGEABLE',mergeState:'CLEAN',rollup:'SUCCESS',linkedIssues:[]};
 const card=prCard(repo,p),menu=document.createElement('div');
 showMenu=(anchor,title,render)=>render(menu);document.getElementById().matches=()=>false;
 prMenu({},repo,p);({card,menu});
 `,
    { document, window: { addEventListener() {} }, fetch: () => new Promise(() => {}) },
  );
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  assert.equal(card.attrs['aria-label'], 'Draft pull request #97');
  assert.equal(walk(card).find((n) => n.className === 'card-status').textContent, '✓ Checks passed');
  assert.ok(!walk(card).some((n) => n.tag === 'button' && n.textContent === 'Publish draft PR'));
  assert.ok(
    walk(menu).some((n) => n.tag === 'button' && n.textContent === 'Publish draft PR' && !n.disabled),
  );
  assert.ok(
    !walk(menu).some(
      (n) =>
        n.tag === 'button' && ['Merge', 'Merge when Ready', 'Add to Merge Queue'].includes(n.textContent),
    ),
  );
});

test('PR cards do not fetch feedback until the requested menu opens; loading and stale review data cannot start a repair', async () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this._text = '';
    }
    set textContent(value) {
      this._text = String(value);
    }
    get textContent() {
      return this._text + this.children.map((n) => n.textContent).join('');
    }
    get childElementCount() {
      return this.children.length;
    }
    addEventListener() {}
    setAttribute(key, value) {
      this.attrs[key] = value;
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    matches() {
      return this.open === true;
    }
    querySelector() {
      return this;
    }
    focus() {}
  }
  const stub = new Node('div'),
    document = { getElementById: () => stub, createElement: (tag) => new Node(tag) },
    calls = [];
  const app = runInNewContext(
    source +
      `
 const repo='org/project';boards.set(repo,{repo,writable:true,workerReady:true,jobs:[],issues:[]});
 const p=n=>({number:n,title:'PR',url:'https://github.com/org/project/pull/'+n,state:'OPEN',draft:false,queued:false,auto:false,headRepo:repo,sha:'head',mergeable:'MERGEABLE',mergeState:'BLOCKED',rollup:'FAILURE',linkedIssues:[]});
 reviewFeedback=true;draw=()=>{};placeMenu=()=>{};
 showMenu=(anchor,title,render)=>{menuAnchor=anchor;dropdown.open=true;render(menuHeading(title))};
 let answer;
 req=async (path,body)=>{calls.push({path,body});return new Promise(r=>answer=r)};
 ({render:()=>{prCard(repo,p(1));prCard(repo,p(2));},open:n=>prMenu({},repo,p(n)),answer:x=>answer(x),menu:dropdown});
 `,
    { document, window: { addEventListener() {} }, fetch: () => new Promise(() => {}), calls },
  );
  app.render();
  app.render();
  assert.equal(calls.length, 0);
  app.open(2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.pr, 2);
  assert.match(app.menu.textContent, /Loading review feedback/);
  app.answer({ count: 3, digest: 'old', stale: true, retryAt: Date.now() + 60000, error: 'Rate limited' });
  await new Promise((r) => setImmediate(r));
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  assert.match(app.menu.textContent, /3 unaddressed review items · last known/);
  assert.ok(
    walk(app.menu).some(
      (n) => n.tag === 'button' && n.textContent === 'Fix Checks & Address Comments' && n.disabled,
    ),
  );
  app.render();
  assert.equal(calls.length, 1);
});

test('refreshed repair review labels base updates separately and renders complete proposal with an explicit approval', async () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this._text = '';
      this.events = {};
    }
    get textContent() {
      return this._text + this.children.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v);
    }
    addEventListener(name, fn) {
      this.events[name] = fn;
    }
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    matches() {
      return false;
    }
  }
  const nodes = new Map(),
    document = {
      getElementById: (id) => {
        if (!nodes.has(id)) nodes.set(id, new Node('div'));
        return nodes.get(id);
      },
      createElement: (tag) => new Node(tag),
    },
    calls = [];
  const app = runInNewContext(
    source +
      `
 const panel=document.createElement('div');
 show=(title,id)=>{dialogJob=id;dialog.open=true;$('dialog-title').textContent=title;return panel};
 req=async(path,payload)=>{
  calls.push(payload);
  return {refreshed:true,repair:true,includesBase:true,baseDiff:'PR scope only',diff:'FULL: includes base update',digest:'new-digest',paths:['.github/workflows/review.yml'],target:'pr',repo:'org/project'};
 };
 ({open:()=>reviewNote({id:'saved'}),panel});
 `,
    { document, window: { addEventListener() {} }, fetch: () => new Promise(() => {}), calls },
  );
  await app.open();
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  assert.deepEqual(
    calls.map((x) => x.choice),
    ['show'],
  );
  assert.match(app.panel.textContent, /Upstream files are not new repair edits/);
  assert.match(app.panel.textContent, /Prior checks ran on the earlier base/);
  const full = walk(app.panel).find((n) => n.attrs['aria-label'] === 'Proposed Git diff');
  const scoped = walk(app.panel).find((n) => n.attrs['aria-label'] === 'PR content relative to latest base');
  assert.equal(full.textContent, 'FULL: includes base update');
  assert.equal(scoped.textContent, 'PR scope only');
  assert.ok(
    walk(app.panel).some((n) => n.tag === 'button' && n.textContent === 'Approve and publish' && !n.disabled),
  );
});

test('partial review shows reported evidence, does not claim verified findings and sends explicit partial acknowledgement only upon click', async () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this._text = '';
      this.events = {};
    }
    get textContent() {
      return this._text + this.children.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v);
    }
    addEventListener(name, fn) {
      this.events[name] = fn;
    }
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    matches() {
      return false;
    }
  }
  const nodes = new Map(),
    document = {
      getElementById: (id) => {
        if (!nodes.has(id)) nodes.set(id, new Node('div'));
        return nodes.get(id);
      },
      createElement: (tag) => new Node(tag),
    },
    calls = [];
  const app = runInNewContext(
    source +
      `
 const panel=document.createElement('div');
 show=(title,id)=>{dialogJob=id;dialog.open=true;$('dialog-title').textContent=title;return panel};
 req=async(path,payload)=>{
  calls.push(payload);
  if(payload.choice!=='show')throw Error('Mock publication failure');
  return {repair:true,partial:{summary:'Some changes staged',evidence:'CodeQL still unverified',findings:[{path:'source.txt',reported:'fixed',note:'Agent claimed a fix'}]},diff:'full exact patch',digest:'partial-digest',paths:[],target:'pr',repo:'org/project'};
 };
 ({open:()=>reviewNote({id:'saved'}),panel});
 `,
    { document, window: { addEventListener() {} }, fetch: () => new Promise(() => {}), calls },
  );
  await app.open();
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  assert.deepEqual(
    calls.map((x) => x.choice),
    ['show'],
  );
  assert.match(app.panel.textContent, /Partial repair — not fully verified/);
  assert.match(app.panel.textContent, /CodeQL still unverified/);
  assert.match(app.panel.textContent, /Reported fixed \(not verified\)/);
  assert.match(app.panel.textContent, /full exact patch/);
  const button = walk(app.panel).find(
    (n) => n.tag === 'button' && n.textContent === 'Approve and publish partial repair',
  );
  assert.ok(button);
  await button.events.click();
  assert.equal(calls[1].acknowledgePartial, true);
  assert.equal(calls[1].digest, 'partial-digest');
});

test('PR menu recovers from board invalidation without an artificial feedback cooldown and keeps stale actions disabled', async () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this._text = '';
      this.events = {};
    }
    get textContent() {
      return this._text + this.children.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v);
    }
    get childElementCount() {
      return this.children.length;
    }
    addEventListener(name, fn) {
      this.events[name] = fn;
    }
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    matches() {
      return this.open === true;
    }
    querySelector() {
      return this;
    }
    focus() {}
  }
  const stub = new Node('div'),
    document = { getElementById: () => stub, createElement: (tag) => new Node(tag) },
    calls = [];
  const app = runInNewContext(
    source +
      `
 const r='org/project';boards.set(r,{repo:r,writable:true,workerReady:true,auto:true,jobs:[{id:'other',repo:r,state:'running',pr:8,issue:2}],issues:[]});
 const p={number:11,title:'PR',url:'https://github.com/org/project/pull/11',state:'OPEN',draft:false,queued:false,auto:false,queueEnabled:true,headRepo:r,sha:'head',mergeable:'CONFLICTING',mergeState:'DIRTY',rollup:'FAILURE',linkedIssues:[]};
 reviewFeedback=true;draw=()=>{};placeMenu=()=>{};
 closeMenu=()=>{dropdown.open=false;menuAnchor=null};
 showMenu=(anchor,title,render)=>{menuAnchor=anchor;dropdown.open=true;render(menuHeading(title))};
 load=async()=>calls.push({path:'board'});
 let answer;
 req=async(path,body)=>{calls.push({path,body});return new Promise(r=>answer=r)};
 ({open:()=>prMenu({},r,p),answer:x=>answer(x),menu:dropdown});
 `,
    { document, window: { addEventListener() {} }, fetch: () => new Promise(() => {}), calls },
  );
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  app.open();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].body.prVersion);
  app.answer({ stale: true, boardStale: true, retryAt: null, error: 'Repository changed; refresh pending.' });
  await new Promise((r) => setImmediate(r));
  assert.ok(
    walk(app.menu).some(
      (n) => n.tag === 'button' && n.textContent === 'Fix Checks & Conflicts' && n.disabled,
    ),
  );
  const retry = walk(app.menu).find((n) => n.tag === 'button' && n.textContent === 'Retry review feedback');
  assert.ok(retry && !retry.disabled);
  const retrying = retry.events.click();
  assert.equal(calls.length, 2);
  app.answer({
    stale: true,
    refreshBoard: true,
    retryAt: null,
    error: 'PR changed. Refresh the project board.',
  });
  await retrying;
  const refreshBoard = walk(app.menu).find(
    (n) => n.tag === 'button' && n.textContent === 'Refresh project board',
  );
  assert.ok(refreshBoard && !refreshBoard.disabled);
  assert.ok(
    walk(app.menu).some((n) => n.tag === 'button' && n.textContent === 'Merge when Ready' && n.disabled),
  );
  refreshBoard.events.click();
  assert.equal(calls[2].path, 'board');
  assert.equal(app.menu.open, false);
  app.open();
  assert.equal(calls.length, 4);
  app.answer({
    count: 2,
    digest: 'fresh-digest',
    stale: false,
    refreshBoard: false,
    retryAt: null,
    error: null,
  });
  await new Promise((r) => setImmediate(r));
  assert.ok(
    walk(app.menu).some(
      (n) =>
        n.tag === 'button' && n.textContent === 'Fix Checks, Conflicts & Address Comments' && !n.disabled,
    ),
  );
});

test('draft publication guards equivalent PR controls through stale board refreshes', async () => {
  const stub = {
    addEventListener() {},
    matches() {
      return false;
    },
  };
  const calls = [],
    response = Promise.withResolvers();
  const ui = runInNewContext(
    source +
      `
 const repo='org/project',draft={number:10,state:'OPEN',draft:true,sha:'head'};
 repositories=[repo];boards.set(repo,{repo,writable:true,jobs:[],pullRequests:[draft]});
 notice=()=>{};draw=()=>{};
 req=async (path,payload)=>{
  if(path==='/api/action'){calls.push(payload);return response.promise}
  return {repo,writable:true,jobs:[],pullRequests:[{...draft}]};
 };
 ({publish:()=>act(repo,'publish-draft',null,draft),refresh:()=>load(true),
 pending:()=>pending.has(actionKey(repo,'publish-draft',null,draft)),complete:()=>draft.draft=false})
 `,
    {
      document: { getElementById: () => stub },
      window: { addEventListener() {} },
      fetch: () => new Promise(() => {}),
      calls,
      response,
    },
  );
  const first = ui.publish();
  await ui.publish();
  assert.equal(calls.length, 1);
  response.resolve({ ok: true });
  await first;
  await ui.refresh();
  await ui.publish();
  assert.ok(ui.pending());
  assert.equal(calls.length, 1);
  ui.complete();
  await ui.refresh();
  assert.ok(!ui.pending());
});

test('confirmed PR actions update just the affected card without waiting for other repositories', async () => {
  const stub = { addEventListener() {}, matches: () => false };
  for (const [kind, fields, message] of [
    ['publish-draft', { draft: false }, 'Draft PR published.'],
    ['ready', { auto: true }, 'Auto-merge enabled.'],
    ['disable-auto', { auto: false }, 'Auto-merge disabled.'],
    ['queue', { queued: true, queue: { state: 'QUEUED' } }, 'PR added to merge queue.'],
    ['merge', { state: 'MERGED', mergedAt: '2026-12-25T01:00:00Z' }, 'PR merged.'],
    ['ready', { state: 'MERGED', mergedAt: '2026-12-25T01:00:00Z' }, 'PR merged.'],
  ]) {
    const calls = [],
      notices = [],
      drawCount = [];
    const ui = runInNewContext(
      source +
        `
      const repo='org/project',other='other/project',
        original={repo,number:10,id:'id',sha:'sha',state:'OPEN',draft:true,auto:false,queued:false,linkedIssues:[]},
        unrelated={repo,number:11,state:'OPEN'},
        initial={repo,writable:true,jobs:[],issues:[{number:2,state:'open',prs:[original]}],
          pullRequests:[original,unrelated],mergedPullRequests:[]};
      repositories=[repo,other];boards.set(repo,initial);boards.set(other,{repo:other,pullRequests:[{number:10,state:'OPEN'}]});
      notice=(msg,bad)=>notices.push({msg,bad});draw=()=>drawCount.push(true);
      req=async (path,payload)=>{
        calls.push(path);
        if(path==='/api/action')return {ok:true,pullRequest:{...original,...fields}};
        throw Error('Unexpected full refresh');
      };
      ({run:()=>act(repo,kind,null,original),state:()=>repoData(repo),other:()=>repoData(other),locked:()=>pending.has(actionKey(repo,kind,null,original))});
      `,
      {
        document: { getElementById: () => stub },
        window: { addEventListener() {} },
        fetch: () => new Promise(() => {}),
        calls,
        notices,
        drawCount,
        fields,
        kind,
      },
    );
    await ui.run();
    assert.deepEqual(calls, ['/api/action']);
    assert.equal(ui.locked(), false);
    assert.equal(drawCount.length, 1);
    assert.equal(notices.at(-1).msg, message);
    const b = ui.state();
    const updated = [...b.pullRequests, ...b.mergedPullRequests].find((p) => p.number === 10);
    for (const [k, v] of Object.entries(fields)) assert.deepEqual(updated[k], v);
    assert.equal(b.issues[0].prs[0].state, updated.state);
    assert.equal(b.issues[0].state, 'open', 'never infer issue closure from PR merge');
    assert.ok(b.pullRequests.some((p) => p.number === 11));
    assert.equal(ui.other().pullRequests[0].state, 'OPEN');
    if (updated.state === 'MERGED')
      assert.equal(
        b.pullRequests.some((p) => p.number === 10),
        false,
      );
  }
});

test('a pre-action board response cannot overwrite an immediately confirmed card', async () => {
  const stub = { addEventListener() {}, matches: () => false };
  const old = Promise.withResolvers();
  const calls = [];
  const ui = runInNewContext(
    source +
      `
    const repo='org/project',other='other/project',
      original={repo,number:10,id:'id',sha:'sha',state:'OPEN',draft:true,auto:false,queued:false},
      initial={repo,writable:true,jobs:[],issues:[],pullRequests:[original],mergedPullRequests:[]};
    repositories=[repo,other];boards.set(repo,initial);boards.set(other,{repo:other,writable:true,jobs:[],issues:[],pullRequests:[],mergedPullRequests:[]});
    notice=()=>{};draw=()=>{};
    req=async (path)=>{
      calls.push(path);
      if(path==='/api/action')return {ok:true,pullRequest:{...original,draft:false}};
      if(path.includes('other%2Fproject'))return {...repoData(other),marker:'other refreshed'};
      await old.promise;
      return initial;
    };
    ({load:()=>load(),run:()=>act(repo,'publish-draft',null,original),state:()=>repoData(repo),other:()=>repoData(other)})
    `,
    {
      document: { getElementById: () => stub },
      window: { addEventListener() {} },
      fetch: () => new Promise(() => {}),
      calls,
      old,
    },
  );
  const loading = ui.load();
  await ui.run();
  assert.equal(ui.state().pullRequests[0].draft, false);
  old.resolve();
  await loading;
  assert.equal(ui.state().pullRequests[0].draft, false);
  assert.equal(ui.other().marker, 'other refreshed');
});

for (const kind of ['publish-draft', 'disable-auto']) {
  test(
    kind + ' releases a merged card while an overlapping poll still updates other repositories',
    async () => {
      const old = Promise.withResolvers(),
        draws = [],
        notices = [];
      const stub = { addEventListener() {}, matches: () => false };
      const ui = runInNewContext(
        source +
          `
 const repo='org/project', other='other/project',
 p={number:10,state:'OPEN',draft:kind==='publish-draft',auto:kind==='disable-auto'},
 initial={repo,writable:true,jobs:[],issues:[],pullRequests:[p]};
 repositories=[repo,other];boards.set(repo,initial);
 draw=()=>draws.push(repoData(other)?.marker);
 notice=msg=>notices.push(msg);
 req=async path=>{
 if(path==='/api/action')return {ok:true};
 if(path.includes('other%2Fproject'))return {repo:other,marker:'updated'};
 if(path.includes('fresh=1'))return {...initial,pullRequests:[],mergedPullRequests:[{...p,state:'MERGED'}]};
 await old.promise;
 return initial;
 };
 ({load,run:()=>act(repo,kind,null,p),locked:()=>pending.any(repo),state:()=>repoData(repo)})
 `,
        {
          document: { getElementById: () => stub },
          window: { addEventListener() {} },
          fetch: () => new Promise(() => {}),
          kind,
          draws,
          notices,
          old,
        },
      );
      const poll = ui.load();
      await ui.run();
      old.resolve();
      await poll;
      assert.equal(draws.at(-1), 'updated');
      assert.equal(ui.state().pullRequests.length, 0);
      assert.equal(ui.locked(), false);
      assert.match(notices.at(-1), /Waiting for GitHub/);
      assert.equal(prActionReflected(ui.state().mergedPullRequests[0], kind), false);
    },
  );
}

test('queue failure card distinguishes passing PR checks and dispatches a pinned queue repair from the menu', async () => {
  class Node {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attrs = {};
      this._text = '';
      this.events = {};
    }
    get textContent() {
      return this._text + this.children.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v);
    }
    get childElementCount() {
      return this.children.length;
    }
    addEventListener(name, fn) {
      this.events[name] = fn;
    }
    setAttribute(k, v) {
      this.attrs[k] = v;
    }
    append(...children) {
      this.children.push(...children);
    }
    replaceChildren(...children) {
      this.children = children;
    }
    matches() {
      return this.open === true;
    }
    querySelector() {
      return this;
    }
    focus() {}
    close() {
      this.open = false;
    }
  }
  const stub = new Node('div'),
    document = { getElementById: () => stub, createElement: (tag) => new Node(tag) },
    calls = [];
  const app = runInNewContext(
    source +
      `
    const r='org/project', url='https://github.com/org/project/actions/runs/100/job/101';
    const p={number:290,title:'Release notes',url:'https://github.com/org/project/pull/290',state:'OPEN',draft:false,queued:false,auto:false,queueEnabled:true,headRepo:r,sha:'a'.repeat(40),mergeable:'MERGEABLE',mergeState:'CLEAN',rollup:'SUCCESS',linkedIssues:[],queueFailure:{id:'event',sha:'b'.repeat(40),removedAt:'2026-12-30T15:19:48Z',rollup:'FAILURE',checks:[{name:'Integration suite',conclusion:'FAILURE',detailsUrl:url}]}};
    repositories=[r];boards.set(r,{repo:r,writable:true,workerReady:true,auto:true,jobs:[],issues:[],pullRequests:[p],mergedPullRequests:[]});
    reviewFeedback=true;draw=()=>{};placeMenu=()=>{};notice=()=>{};load=async()=>{};
    showMenu=(anchor,title,render)=>{menuAnchor=anchor;dropdown.open=true;render(menuHeading(title))};
    let answer;
    req=async(path,body)=>{calls.push({path,body});if(path==='/api/pr-feedback')return new Promise(r=>answer=r);return {run:{id:'queue-job',state:'running',issue:null,pr:290}}};
    ({card:prCard(r,p),menu:dropdown,open:()=>prMenu({},r,p),answer:x=>answer(x),key:queueAttemptKey(p),url,rows:visibleRows(''),healthy:prCard(r,{...p,queueFailure:null}),queued:prCard(r,{...p,queueFailure:null,queued:true,queue:{state:'AWAITING_CHECKS'}})});
  `,
    { document, window: { addEventListener() {} }, fetch: () => new Promise(() => {}), calls },
  );
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const status = walk(app.card).find((n) => n.className === 'card-status');
  assert.match(status.textContent, /Merge queue checks failed/);
  assert.match(status.textContent, /PR checks passed/);
  assert.ok(walk(app.card).some((n) => n.href === app.url && n.textContent === 'Integration suite'));
  assert.equal(calls.length, 0, 'card rendering must not load review feedback');
  assert.equal(app.rows.result[2][0].p.number, 290, 'dequeued failed PR remains In Review');
  assert.equal(app.rows.result[3].length, 0);
  assert.match(app.healthy.textContent, /Merge queue · not queued/);
  assert.doesNotMatch(app.healthy.textContent, /Merge queue checks failed/);
  assert.match(app.queued.textContent, /In queue/);
  app.open();
  assert.equal(calls.length, 1);
  assert.ok(
    walk(app.menu).some(
      (n) => n.tag === 'button' && n.textContent === 'Fix Merge Queue Checks' && n.disabled,
    ),
  );
  app.answer({ count: 0, digest: 'current-feedback' });
  await new Promise((r) => setImmediate(r));
  const fix = walk(app.menu).find((n) => n.tag === 'button' && n.textContent === 'Fix Merge Queue Checks');
  assert.ok(fix && !fix.disabled);
  assert.ok(walk(app.menu).some((n) => n.tag === 'button' && n.textContent === 'Retry merge queue'));
  assert.ok(!walk(app.menu).some((n) => n.textContent === 'Merge when Ready'));
  await fix.events.click({ currentTarget: fix });
  assert.equal(calls[1].path, '/api/action');
  assert.equal(calls[1].body.kind, 'fix-checks');
  assert.equal(calls[1].body.queueAttempt, app.key);
  assert.equal(calls[1].body.feedback, 'current-feedback');
});
