import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';

const readPublic = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const html = readPublic('index.html');
const scripts = [...html.matchAll(/<script src="\/(\w+\.js)"/g)].map(([, name]) => [name, readPublic(name)]);
const exampleId = 'A/验收 #1';
const exampleUrl = 'http://localhost:4173/#task=A%2F%E9%AA%8C%E6%94%B6%20%231';

function task(id, status = 'implementing', project = '甲') {
  return { id, status, project, title: '标题 ' + id, description: '说明 ' + id, updatedAt: '2026-11-27T01:00:00Z' };
}

// Preserve the page hierarchy so replacing a detail subtree also detaches its controls.
function loadPage({ hash = '', clipboard } = {}) {
  class Element extends EventTarget {
    constructor(tagName, attrs = {}) {
      super();
      this.tagName = tagName;
      this.attrs = attrs;
      this.id = attrs.id;
      this.hidden = 'hidden' in attrs;
      this.open = false;
      this.dataset = {};
      this.children = [];
      this.value = '';
      this.textContent = '';
    }
    append(...nodes) {
      for (const node of nodes) node.parentElement = this;
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      for (const node of this.children) node.parentElement = null;
      this.children = [];
      this.append(...nodes);
      if (this.tagName === 'select') this.value = nodes[0]?.value ?? '';
    }
    matches(selector) {
      if (selector === 'button[data-task]') return this.tagName === 'button' && this.dataset.task !== undefined;
      if (selector.startsWith('[')) return selector.slice(1, -1) in this.attrs;
      if (selector.startsWith('#')) return this.id === selector.slice(1);
      return this.tagName === selector;
    }
    closest(selector) {
      for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
      return null;
    }
    querySelectorAll(selector) {
      const result = [];
      for (const child of this.children) {
        if (child.matches(selector)) result.push(child);
        result.push(...child.querySelectorAll(selector));
      }
      return result;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
    focus() { document.activeElement = this; }
    select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
    showModal() { this.open = true; this.querySelector('[autofocus]')?.focus(); }
    close() { this.open = false; setImmediate(() => this.dispatchEvent(new Event('close'))); }
  }

  const document = new Element('document');
  const get = id => document.querySelector('#' + id);
  document.getElementById = get;
  document.createElement = tag => new Element(tag);
  let parent = document;
  for (const [, closing, tag, attrs, text] of html.matchAll(/<(\/?)(\w+)\b([^>]*)>([^<]*)/g)) {
    if (closing) parent = parent.parentElement;
    else {
      const attributes = Object.fromEntries([...attrs.matchAll(/\s+([\w-]+)(?:="([^"]*)")?/g)].map(([, k, v]) => [k, v ?? '']));
      const el = new Element(tag, attributes);
      parent.append(el);
      if (!['input', 'meta', 'link'].includes(tag)) parent = el;
    }
    parent.textContent += text.trim();
  }

  const location = new URL('http://localhost:4173/board?view=compact' + hash);
  const history = { replaceState(_state, _title, url) { location.href = new URL(url, location).href; } };
  const window = Object.assign(new EventTarget(), { location, history });
  const requests = [];
  let poll;
  const context = createContext({
    document, window, location, history, navigator: { clipboard },
    Option: class extends Element {
      constructor(text, value) { super('option'); this.textContent = text; this.value = value; }
    },
    fetch(path) {
      assert.equal(path, '/api/tasks');
      const request = Promise.withResolvers();
      requests.push(request);
      return request.promise;
    },
    setInterval(callback) { poll = callback; },
  });
  for (const [filename, source] of scripts) runInContext(source, context, { filename });

  const nextRequest = () => {
    assert.ok(requests.length, '应有待响应的任务列表请求');
    return requests.shift();
  };
  async function respond(payload, request = nextRequest()) {
    request.resolve({ ok: true, json: async () => payload });
    await settle();
  }
  const dialog = get('task-dialog');
  const closeButton = dialog.querySelector('[data-close]');
  return {
    document, get, location, dialog, closeButton, nextRequest, respond, poll,
    list: (tasks, request) => respond({ tasks }, request),
    async closeDetail() { click(closeButton); await settle(); },
    card: id => document.querySelectorAll('button[data-task]').find(node => node.dataset.task === id),
    navigate(newHash) { location.hash = newHash; window.dispatchEvent(new Event('hashchange')); },
  };
}

function click(target) {
  assert.ok(target && !target.disabled, '控件可操作');
  const path = [];
  for (let node = target; node; node = node.parentElement) {
    assert.equal(node.hidden, false, '控件可见');
    path.push(node);
  }
  for (const node of path) {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: target });
    node.dispatchEvent(event);
  }
}

function textOf(node) { return [node.textContent, ...node.children.map(textOf)].join(' ').trim(); }
function details(page) { return ['detail-content', 'detail-actions'].map(id => textOf(page.get(id))); }
function setFilters(page, project, blockedOnly) {
  page.get('project-filter').value = project;
  page.get('blocked-projects-only').checked = blockedOnly;
  page.get('project-filter').dispatchEvent(new Event('change'));
  page.get('blocked-projects-only').dispatchEvent(new Event('change'));
}

test('copy-link / CL-01、CL-02：从任务卡复制的链接原样定位，详情与审批按钮一致', async () => {
  const writes = [];
  const page = loadPage({ clipboard: { writeText: async value => { writes.push(value); } } });
  const tasks = [{ ...task(exampleId, 'awaiting_approval'), planVersion: 1, plan: { summary: '验收方案' } }];
  await page.list(tasks);
  click(page.card(exampleId));
  const fromCard = details(page);
  assert.match(fromCard[1], /确认 v1 并开始实施/);
  const copy = page.get('copy-task-link');
  assert.equal(copy.tagName, 'button');
  assert.equal(copy.attrs.type, 'button');
  assert.equal(copy.closest('#copy-link'), page.get('copy-link'));
  click(copy);
  await settle();
  assert.deepEqual(writes, [exampleUrl]);
  assert.match(page.get('copy-link-status').textContent, /已复制/);
  assert.equal(page.get('copy-link-status').attrs.role, 'status');
  await page.closeDetail();
  assert.equal(page.get('copy-link-status').textContent, '');

  page.navigate(new URL(writes[0]).hash);
  await page.list(tasks);
  assert.equal(page.dialog.open, true);
  assert.equal(page.document.activeElement, page.closeButton);
  assert.equal(page.get('detail-content').closest('#valid-link'), page.get('valid-link'));
  assert.deepEqual(details(page), fromCard);
  await page.closeDetail();
  assert.equal(page.document.activeElement, page.card(exampleId));
  assert.equal(page.location.hash, '');
});

test('copy-link / CL-03：拒绝或无剪贴板时聚焦并选中完整链接，轮询保留选区', async t => {
  for (const [name, clipboard] of [
    ['写入被拒', { writeText: async () => { throw new Error('denied'); } }],
    ['接口缺失', undefined],
  ]) await t.test(name, async () => {
    const page = loadPage({ clipboard });
    const item = task(exampleId, 'delivered');
    await page.list([item]);
    click(page.card(exampleId));
    assert.equal(page.get('detail-actions').hidden, true);
    click(page.get('copy-task-link'));
    await settle();
    const field = page.get('task-link-url');
    assert.equal(page.get('manual-link').hidden, false);
    assert.match(page.get('copy-link-status').textContent, /手动复制/);
    assert.ok('readonly' in field.attrs);
    assert.ok(page.document.querySelectorAll('label').some(label => label.attrs.for === field.id && textOf(label) === '任务链接'));
    assert.equal(page.document.activeElement, field);
    assert.equal(field.value, exampleUrl);
    assert.deepEqual([field.selectionStart, field.selectionEnd], [0, exampleUrl.length]);
    field.selectionStart = 5;
    page.poll();
    await page.list([{ ...item, title: '轮询后的标题' }]);
    assert.match(details(page)[0], /轮询后的标题/);
    assert.equal(page.get('task-link-url'), field);
    assert.equal(page.document.activeElement, field);
    assert.deepEqual([field.selectionStart, field.selectionEnd], [5, exampleUrl.length]);
    await page.closeDetail();
    assert.equal(page.document.activeElement, page.card(exampleId));
    assert.equal(page.get('manual-link').hidden, true);
  });
});

test('copy-link：关闭再打开同一任务后，迟到的复制失败不会污染当前详情', async () => {
  const write = Promise.withResolvers();
  const page = loadPage({ clipboard: { writeText: () => write.promise } });
  await page.list([task(exampleId, 'blocked')]);
  click(page.card(exampleId));
  assert.match(details(page)[1], /重试任务/);
  click(page.get('copy-task-link'));
  await page.closeDetail();
  click(page.card(exampleId));
  write.reject(new Error('denied'));
  await settle();
  assert.equal(page.get('manual-link').hidden, true);
  assert.equal(page.get('copy-link-status').textContent, '');
  assert.equal(page.document.activeElement, page.closeButton);
});

test('valid-link / VL-01、VL-03：首次失败后轮询命中，关闭回交付行并消费锚点', async () => {
  const page = loadPage({ hash: new URL(exampleUrl).hash });
  assert.equal(page.get('connection').textContent, '正在连接');
  assert.equal(page.dialog.open, false);
  assert.equal(page.get('missing-link').hidden, true);
  page.nextRequest().reject(new Error('offline'));
  await settle();
  assert.equal(page.get('connection').textContent, '连接异常');
  assert.equal(page.dialog.open, false);
  assert.equal(page.get('missing-link').hidden, true);

  const tasks = [task(exampleId, 'delivered')];
  page.poll();
  await page.list(tasks);
  assert.equal(page.dialog.open, true);
  assert.equal(page.document.activeElement, page.closeButton);
  assert.match(details(page)[0], /标题 A\/验收 #1/);
  await page.closeDetail();
  assert.equal(page.document.activeElement, page.card(exampleId));
  assert.equal(page.location.href, 'http://localhost:4173/board?view=compact');
  click(page.get('refresh'));
  await page.list(tasks);
  page.poll();
  await page.list(tasks);
  assert.equal(page.dialog.open, false);
});

test('valid-link / VL-02：仅解码一次，用完整列表打开筛选外的标准任务并保留操作', async () => {
  const id = 'literal%2F';
  const writes = [];
  const page = loadPage({ clipboard: { writeText: async value => { writes.push(value); } } });
  const standard = {
    ...task(id, 'awaiting_approval'), route: 'standard', planVersion: 1, plan: { summary: '实施步骤' },
    workflow: { phase: 'plan', team: { state: 'approved' }, product: { state: 'approved' }, design: { state: 'approved' } },
  };
  const tasks = [standard, task('literal/', 'blocked', '乙')];
  await page.list(tasks);
  click(page.card(id));
  const fromCard = details(page);
  assert.match(fromCard[0], /标准团队流程/);
  assert.match(fromCard[1], /确认 v1 并开始实施/);
  click(page.get('copy-task-link'));
  await settle();
  assert.deepEqual(writes, ['http://localhost:4173/#task=literal%252F']);
  await page.closeDetail();
  setFilters(page, '乙', true);
  assert.equal(page.card(id), undefined);
  page.navigate(new URL(writes[0]).hash);
  await page.list(tasks);
  assert.equal(page.dialog.open, true);
  assert.deepEqual(details(page), fromCard);
  assert.equal(page.get('missing-link').hidden, true);
  await page.closeDetail();
  assert.equal(page.document.activeElement, page.get('project-filter'));
  assert.equal(page.get('project-filter').value, '乙');
  assert.equal(page.get('blocked-projects-only').checked, true);
});

test('missing-link / ML-01、ML-02：等待、连接异常及非法列表保留请求，成功后才报告缺失', async t => {
  for (const hash of ['#task=no-match', '#task=', '#task=%E9%AA']) await t.test(hash, async () => {
    const page = loadPage({ hash });
    const banner = page.get('missing-link');
    assert.equal(page.get('connection').textContent, '正在连接');
    assert.equal(banner.hidden, true);
    page.nextRequest().reject(new Error('offline'));
    await settle();
    assert.equal(page.get('connection').textContent, '连接异常');
    assert.equal(banner.hidden, true);
    click(page.get('refresh'));
    await page.respond({ tasks: null });
    assert.equal(page.get('connection').textContent, '连接异常');
    assert.equal(banner.hidden, true);
    click(page.get('refresh'));
    await page.list([]);
    assert.equal(page.dialog.open, false);
    assert.equal(banner.hidden, false);
    assert.equal(banner.closest('main'), page.document.querySelector('main'));
    assert.match(textOf(banner), /找不到任务/);
    assert.match(textOf(banner), /任务列表中没有此链接对应的任务。你可以继续筛选或查看其他任务。/);
  });
});

test('missing-link / ML-03：横幅出现时可查看卡片，关闭后焦点还给筛选器，刷新不重复提示', async () => {
  const page = loadPage();
  const tasks = [task('other', 'blocked', '乙')];
  await page.list(tasks);
  setFilters(page, '乙', true);
  page.navigate('#task=missing');
  await page.list(tasks);
  const banner = page.get('missing-link');
  assert.equal(banner.hidden, false);
  click(page.card('other'));
  assert.equal(page.dialog.open, true);
  await page.closeDetail();
  assert.equal(page.location.hash, '#task=missing');

  const dismiss = page.get('dismiss-missing-link');
  assert.equal(dismiss.closest('#missing-link'), banner);
  assert.equal(dismiss.tagName, 'button');
  assert.equal(dismiss.attrs.type, 'button');
  click(dismiss);
  assert.equal(banner.hidden, true);
  assert.equal(page.document.activeElement, page.get('project-filter'));
  assert.equal(page.get('project-filter').value, '乙');
  assert.equal(page.get('blocked-projects-only').checked, true);
  assert.equal(page.location.href, 'http://localhost:4173/board?view=compact');
  page.poll();
  await page.list(tasks);
  click(page.get('refresh'));
  await page.list([]);
  assert.equal(banner.hidden, true);
});

test('valid-link、missing-link：旧请求挂起仍可重试，晚到结果不会覆盖新锚点', async () => {
  const page = loadPage({ hash: '#task=old' });
  const oldRequest = page.nextRequest();
  page.navigate('#task=new');
  page.nextRequest().reject(new Error('offline'));
  await settle();
  assert.equal(page.get('missing-link').hidden, true);
  assert.equal(page.get('refresh').disabled, false);
  const tasks = [task('new'), task('next')];
  click(page.get('refresh'));
  await page.list(tasks);
  await page.list([], oldRequest);
  assert.equal(page.dialog.open, true);
  assert.equal(page.get('missing-link').hidden, true);
  assert.match(details(page)[0], /标题 new/);
  await page.closeDetail();

  page.navigate('#task=missing');
  await page.list(tasks);
  assert.equal(page.get('missing-link').hidden, false);
  page.navigate('#task=new');
  assert.equal(page.get('missing-link').hidden, true);
  await page.list(tasks);
  assert.equal(page.dialog.open, true);

  // The previous dialog's close event is queued while the new list resolves.
  page.navigate('#task=next');
  await page.list(tasks);
  assert.equal(page.dialog.open, true);
  assert.match(details(page)[0], /标题 next/);
  assert.equal(page.document.activeElement, page.closeButton);
  assert.equal(page.location.hash, '#task=next');
  await page.closeDetail();
  assert.equal(page.document.activeElement, page.card('next'));
  assert.equal(page.location.hash, '');
});

test('自动协作卡显示只读结论与改派入口，提交新要求前不能按开发方案审批',async()=>{
  const page=loadPage();
  const read={...task('lead','answered'),route:'auto',lead:{pending:'answer',revision:3,history:[
    {kind:'answer',summary:'已核对影响，等待用户决定'}],assignments:[],work:[
    {id:'w1',owner:'接口分析',goal:'查证',modules:[],state:'done',summary:'接口可复用',threadId:'read-1'}]}};
  await page.list([read]);
  assert.match(textOf(page.card(read.id)),/主 Agent 已答复/);
  click(page.card(read.id));
  const [body,actions]=details(page);
  assert.match(body,/接口分析/);
  assert.match(body,/已核对影响/);
  assert.match(body,/交回主 Agent/);
  assert.doesNotMatch(actions,/开始实施/);
  const field=page.get('lead-note');
  field.value='继续调查';
  field.dispatchEvent(new Event('input'));
  page.poll();
  await page.list([{...read,updatedAt:'2026-11-27T01:10:00Z'}]);
  assert.equal(page.get('lead-note').value,'继续调查');
});

test('协作记录区分同伴答疑和主 Agent 调整，能核对每段的职责与上下游',async()=>{
  const page=loadPage();
  const read={...task('coordination','answered'),route:'auto',lead:{pending:'answer',revision:4,work:[],
    history:[{kind:'execution',summary:'无法同时维护两端',problems:[{owner:'开发',issue:'capability'}]},
      {kind:'resume',summary:'调整分工',reason:'两端可以分别核验'},{kind:'answer',summary:'已核对'}],
    assignments:[{owner:'接口开发',steps:[0],moduleId:'',boundary:'只改接口',needs:'状态码',handoff:'提供错误表',guidance:'查兼容分支'}],
    exchanges:[{from:{id:'write-2',owner:'页面开发'},to:{id:'write-1',owner:'接口开发'},question:'失败码？',answer:'见错误表'}]}};
  await page.list([read]);
  click(page.card(read.id));
  const [body]=details(page);
  for (const detail of ['只改接口','状态码','提供错误表','查兼容分支','能力不足','两端可以分别核验',
    '节点对话 · 1 次','页面开发 · write-2 → 接口开发 · write-1','已直接答复','失败码？','见错误表']) assert.ok(body.includes(detail),detail);
  const dialog=()=>page.get('detail-content').querySelectorAll('details').find(box=>textOf(box).includes('节点对话'));
  dialog().open=true;
  page.poll();
  await page.list([{...read,updatedAt:'2026-11-27T01:10:00Z'}]);
  assert.equal(dialog().open,true);
});

test('实施断点按实际轮次显示选择、来源和验证结果，刷新保留展开状态',async()=>{
  const page=loadPage();
  const first={id:'write-1',owner:'接口开发',attempt:2,state:'done',key:'node-a',tree:'hidden-tree'};
  const second={id:'write-2',owner:'页面开发',attempt:2,state:'draft',key:'node-b'};
  const nodes=[first,second];
  const history=[
    {kind:'quick',summary:'实施两段',recovery:{state:'failed',attempt:2,prefix:[],nodes,tests:[]}},
    {kind:'resume',summary:'重新验证',recovery:{state:'failed',attempt:4,prefix:['node-a','node-b'],acceptDraft:true,
      reason:'环境已就绪',nodes,tests:[{passed:true},{passed:true}],review:{needsLead:true,summary:'缺少空值处理'}}},
    {kind:'resume',summary:'调整页面',recovery:{state:'failed',attempt:6,prefix:['node-a'],reason:'保留接口',
      nodes:[first,{...second,attempt:6,state:'done'}],tests:[{passed:true},{passed:false}],error:'页面自测失败'}},
  ];
  const card={...task('recovery','blocked'),route:'quick',lead:{revision:5,work:[],assignments:[],history}};
  await page.list([card]);
  click(page.card(card.id));
  const log=()=>page.get('detail-content').querySelectorAll('details').find(box=>textOf(box).includes('实施断点'));
  const body=textOf(log());
  for (const text of ['第 4 次执行 · 选择复用 2 段（含草稿）','环境已就绪','只读复核　缺少空值处理',
    '第 6 次执行 · 选择复用 1 段 · 未生成候选','页面自测失败','保留接口','来自第 2 次执行 · 草稿','来自第 6 次执行 · 已完成',
    '已执行自测 2 条，通过 1 条']) assert.ok(body.includes(text),text);
  assert.ok(body.indexOf('第 6 次执行')<body.indexOf('第 4 次执行'));
  assert.doesNotMatch(body,/hidden-tree|node-a|已生成候选/);
  assert.match(details(page)[0],/重试任务.*提交补充情况会使原断点失效/);
  assert.match(details(page)[1],/重试任务/);
  log().open=true;
  history.push({kind:'resume',summary:'核对选择',recovery:{prefix:['node-a'],state:'rejected',error:'断点已失效'}});
  page.poll();
  await page.list([card]);
  assert.equal(log().open,true);
  assert.match(textOf(log()),/选择已拒绝.*断点已失效/);
  history.push({kind:'resume',summary:'重新实施',recovery:{attempt:8,prefix:[],state:'running'}});
  page.poll();
  await page.list([card]);
  assert.match(textOf(log()),/第 8 次执行 · 从基线开始 · 执行中/);
});
