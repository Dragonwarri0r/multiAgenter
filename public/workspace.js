'use strict';

const wsPhaseNames = {
  planning:'方案规划中', team_review:'待确认组队提案', review:'待确认各线方案', implementing:'分线实施与自测',
  integration:'集成验收', delivered:'已交付', blocked:'交付受阻'
};
const wsStateNames = {
  queued:'已排队', planning:'规划中', review:'待确认', ready:'已就绪', running:'执行中',
  implementing:'实施中', pending:'待开始', planned:'方案就绪', completed:'已完成',
  blocked:'受阻', failed:'失败', passed:'通过', delivered:'已交付', candidate:'已有候选',
  approved:'已确认', retained:'继续有效', reused:'沿用', reopened:'已重开', stale:'需更新', verified:'已验收'
};
const wsFileNames = {brief:'需求与分工', contract:'共享接口', integration:'集成交付记录'};
const wsKindNames = {port:'跨工程交接',workspace:'工作区', repository:'工程', line:'工作线', document:'文件', contract:'条款',
  manifest:'候选清单', acceptance:'验收', capability:'能力', task:'任务'};
const wsEdgeNames = {exports:'提供',consumes:'交给',contains:'包含', defines:'定义', baseline:'提供基线', requires:'依赖', produces:'产出',
  testedBy:'验收', publishes:'登记', discovers:'选择', executes:'执行', uses:'调用'};
let workspaceCatalog = {workspaces:[], capabilities:[]};
let workspaceCatalogRequest = 0;
let workspaceFormRequest = 0;
const wsGraphObservers = new Map();
const contractDrafts = new Map();
const moduleDrafts = new Map();
const receiptDriverId = 'testmanager.run-receipt';
let activeDriverId = '';

function workspaceStatus(task) {
  if (task.multi.mode === 'auto' && task.status !== 'blocked') return '主 Agent 评估工作区能力';
  return wsPhaseNames[task.multi.phase] || statusNames[task.status] || task.multi.phase;
}

function workspaceHandoff(task) {
  const m = task.multi;
  if (task.status === 'blocked') return '待处理 · ' + ((m.lines || []).filter(line => line.error).map(line => line.owner || line.moduleId).join('、') || '集成负责人');
  if (m.phase === 'team_review') return m.mode === 'reuse' ? '确认后调用已验收能力' : '确认组队后生成各线技术方案';
  if (m.phase === 'review') return m.mode === 'reuse' ? '确认后调用已验收能力' : '确认后按绑定工程并行实施';
  if (m.phase === 'implementing') {
    const owners = [...new Set((m.lines || []).filter(line => !line.candidate).map(line => line.owner || line.moduleId))];
    return (owners.join('、') || '各线开发') + ' → 集成验收';
  }
  if (m.phase === 'planning') return m.proposal ? '各线开发 → 方案确认人' : '主 Agent → 组队确认人';
  if (m.phase === 'integration') return '独立 QA → 集成负责人';
  return m.workspaceName || '跨工程交付';
}

function wsButton(title, callback, className = 'secondary') {
  const button = element('button', className, title);
  button.type = 'button';
  button.addEventListener('click', callback);
  return button;
}

function wsPanel(key, title) {
  const panel = element('details', 'ws-panel');
  panel.dataset.wsPanel = key;
  panel.append(element('summary', '', title));
  return panel;
}

async function fetchWorkspaces() {
  const sequence = ++workspaceCatalogRequest;
  const result = await api('/api/workspaces');
  if (!Array.isArray(result?.workspaces) || !Array.isArray(result?.capabilities)) throw new Error('工作区列表格式有误。');
  if (sequence === workspaceCatalogRequest) workspaceCatalog = result;
  return result;
}

function wsModuleRow(id = '', path = '') {
  const row = element('div', 'ws-module-row');
  const field = (title, key, value, placeholder) => {
    const label = element('label', '', title);
    const input = element('input', 'mono');
    input.type = 'text';
    input.dataset.moduleField = key;
    if (key === 'path') input.setAttribute('list','registered-paths');
    input.placeholder = placeholder;
    input.value = value;
    label.append(input);
    return label;
  };
  row.append(field('模块标识', 'id', id, 'module-id'), field('Git 工程绝对路径', 'path', path, '/path/to/repository'));
  const remove = wsButton('移除', () => {
    const list = byId('multi-modules');
    const next = row.previousElementSibling || row.nextElementSibling;
    row.remove();
    (next?.querySelector('input') || byId('add-module')).focus();
    syncModuleButtons(list);
  }, 'ws-text-action');
  remove.setAttribute('aria-label', '移除该工程');
  row.append(remove);
  return row;
}

function syncModuleButtons(list) {
  const driver = wsDrivers().find(item => item.id === activeDriverId);
  const fixed = Array.isArray(driver?.modules);
  for (const button of list.querySelectorAll('button')) button.disabled = fixed || list.children.length <= 2;
  for (const id of list.querySelectorAll('[data-module-field="id"]')) id.readOnly = fixed;
  byId('add-module').hidden = fixed;
  byId('add-module').disabled = fixed || list.children.length >= 12;
}

function wsDrivers() {
  return workspaceCatalog.drivers ?? [{id:receiptDriverId,title:'核验 TestManager 真机回执',modules:['workbench','testmanager'],defaultContract:workspaceCatalog.defaultContract}];
}

function wsAllowedDrivers(drivers, workspace) {
  const modules = workspace && new Set(workspace.modules.map(module => module.id));
  return drivers.filter(driver => !modules || !driver.modules ||
    (driver.modules.length === modules.size && driver.modules.every(id => modules.has(id))));
}

function wsDriverChoice(workspace) {
  const allowed = wsAllowedDrivers(wsDrivers(),workspace);
  const picker = byId('multi-driver');
  const previous = picker.value || activeDriverId;
  picker.replaceChildren(...allowed.map(driver => new Option(driver.title || driver.id, driver.id)));
  if (allowed.some(driver => driver.id === previous)) picker.value = previous;
  const driver = allowed.find(driver => driver.id === picker.value);
  if (!driver) return;
  const contract = byId('multi-contract');
  if (activeDriverId !== driver.id) {
    if (activeDriverId && contract.value.trim()) contractDrafts.set(activeDriverId,contract.value);
    const list = byId('multi-modules');
    const rows = [...list.children].map(row => ({
      id:row.querySelector('[data-module-field="id"]').value.trim(), path:row.querySelector('[data-module-field="path"]').value.trim()
    }));
    if (activeDriverId) moduleDrafts.set(activeDriverId,rows);
    const savedRows = moduleDrafts.get(driver.id);
    const defaults = driver.modules || ['client','service'];
    const nextRows = savedRows || (!driver.modules && rows.some(row => row.path) ? rows :
      defaults.map(id => ({id,path:rows.find(row => row.id === id)?.path || ''})));
    list.replaceChildren(...nextRows.map(row => wsModuleRow(row.id,row.path)));
    activeDriverId = driver.id;
    contract.value = contractDrafts.get(driver.id) || driver.defaultContract || '';
    syncModuleButtons(list);
  } else if (!contract.value.trim() && driver.defaultContract) contract.value = driver.defaultContract;
}

function wsFormRevision() {
  const multi = byId('delivery-route').value === 'multi';
  byId('multi-fields').hidden = !multi;
  byId('multi-fields').disabled = !multi;
  syncSingleWorkspaceFields();
  if (!multi) return;

  const workspaceId = byId('multi-workspace').value;
  const saved = workspaceCatalog.workspaces.find(item => item.id === workspaceId);
  const mode = byId('multi-mode');
  for (const option of mode.options) if (option.value !== 'build') option.disabled = !saved;
  if (!saved && mode.value !== 'build') mode.value = 'build';
  const reuse = mode.value === 'reuse', build = mode.value === 'build';
  byId('multi-bindings').hidden = !!saved || !build;
  const selected = byId('multi-selected-modules');
  selected.replaceChildren();
  if (saved) {
    for (const module of saved.modules) {
      const item = element('p','ws-binding');
      item.append(element('strong','',module.id), element('code','',module.path));
      selected.append(item);
    }
  }
  byId('multi-contract-label').hidden = !build;
  byId('multi-driver-label').hidden = !build;
  if (build) wsDriverChoice(saved);
  byId('multi-capability-label').hidden = !reuse;
  const available = workspaceCatalog.capabilities.filter(capability => capability.workspaceId === workspaceId);
  const picker = byId('multi-capability');
  const previous = picker.value;
  picker.replaceChildren(...available.map(capability =>
    new Option((capability.title || capability.id) + (available.length > 1 ? ' · ' + capability.runId : ''), capability.sourceTaskId)));
  if (!available.length) picker.append(new Option('此工作区尚无已验收能力', ''));
  else if (available.some(capability => capability.sourceTaskId === previous)) picker.value = previous;
  byId('multi-native-label').hidden = !wsDrivers().some(driver=>driver.id === receiptDriverId) || build || (reuse && !available.some(item => item.sourceTaskId === picker.value && item.id === receiptDriverId));
}

async function prepareWorkspaceForm(workspaceId, sourceTaskId, preferredMode) {
  const sequence = ++workspaceFormRequest;
  wsFormRevision();
  if (byId('delivery-route').value !== 'multi') return;
  const message = byId('multi-catalog-status');
  message.replaceChildren(element('span','','正在读取工作区…'));
  const oldWorkspaceId = workspaceId ?? byId('multi-workspace').value;
  try {
    const catalog = await fetchWorkspaces();
    if (sequence !== workspaceFormRequest) return;
    const select = byId('multi-workspace');
    select.replaceChildren(new Option('新建工作区', ''), ...catalog.workspaces.map(item => new Option(item.name, item.id)));
    if (catalog.workspaces.some(item => item.id === oldWorkspaceId)) select.value = oldWorkspaceId;
    if (select.value && preferredMode) byId('multi-mode').value = preferredMode;
    message.replaceChildren();
    wsFormRevision();
    if (sourceTaskId) {
      byId('multi-capability').value = sourceTaskId;
      wsFormRevision();
    }
  } catch (error) {
    if (sequence !== workspaceFormRequest) return;
    message.replaceChildren(element('span','','工作区读取失败。' + describeError(error)), wsButton('重试',() => prepareWorkspaceForm(workspaceId,sourceTaskId,preferredMode),'ws-text-action'));
  }
}

function workspaceSubmission() {
  const mode = byId('multi-mode').value;
  const saved = workspaceCatalog.workspaces.find(item => item.id === byId('multi-workspace').value);
  if (mode === 'auto') {
    if (!saved) throw new Error('请先选择已注册的工作区。');
    const values = {mode,workspaceId:saved.id};
    const nativeRunId = byId('multi-native-run').value.trim();
    if (nativeRunId) values.nativeRunId = nativeRunId;
    return values;
  }
  const modules = saved ? saved.modules.map(({id,path}) => ({id,path})) : Array.from(byId('multi-modules').children, row => ({
    id:row.querySelector('[data-module-field="id"]').value.trim(),
    path:row.querySelector('[data-module-field="path"]').value.trim()
  }));
  if (mode === 'reuse' && !saved) throw new Error('请选择已有工作区，再选择其中已验收的能力。');
  if (modules.length < 2 || modules.some(module => !module.id || !(module.path.startsWith('/') || /^project:[a-z][a-z0-9-]{0,47}$/.test(module.path)))) throw new Error('请为至少两个模块填写标识和工程目录。');
  if (new Set(modules.map(module => module.id)).size !== modules.length) throw new Error('同一工作区中的模块标识必须唯一。');
  const contract = byId('multi-contract').value.trim();
  if (mode === 'build' && !contract) throw new Error('请填写各线共同遵守的接口和约束。');
  const values = {mode, modules, workspace:modules[0].path, contract};
  if (mode === 'build') {
    values.capabilityId = byId('multi-driver').value;
    if (!values.capabilityId) throw new Error('所选工程没有可用的集成验收方式。');
  }
  if (saved) values.workspaceId = saved.id;
  else if (byId('multi-name').value.trim()) values.workspaceName = byId('multi-name').value.trim();
  if (mode === 'reuse') {
    const capability = workspaceCatalog.capabilities.find(cap => cap.workspaceId === saved.id && cap.sourceTaskId === byId('multi-capability').value);
    if (!capability) throw new Error('所选工作区还没有通过集成验收的能力。');
    values.capabilityId = capability.id;
    values.sourceTaskId = capability.sourceTaskId;
    const nativeRunId = byId('multi-native-run').value.trim();
    if (nativeRunId && capability.id === receiptDriverId) values.nativeRunId = nativeRunId;
  }
  return values;
}

function startWorkspaceTask(workspace, capability) {
  if (executionLocked()) {
    byId('workspace-dialog').close();
    showMessage(byId('notice'),'全局调度已停止，请先恢复调度再创建任务。','error');
    byId('resume-execution').focus();
    return;
  }
  byId('workspace-dialog').close();
  byId('delivery-route').value = 'multi';
  if (workspace) form.elements.project.value = workspace.name;
  openTaskCreation();
  prepareWorkspaceForm(workspace?.id, capability?.sourceTaskId, capability ? 'reuse' : 'auto');
}

async function showWorkspaceDirectory() {
  const modal = byId('workspace-dialog');
  const container = byId('workspace-directory');
  const body = element('div');
  container.replaceChildren(body);
  showLibraryDirectory(container);
  if (typeof showProjectDirectory === 'function') showProjectDirectory(container);
  body.replaceChildren(element('p','field-help','正在读取工作区…'));
  if (!modal.open) modal.showModal();
  try {
    const catalog = await fetchWorkspaces();
    body.replaceChildren();
    if (!catalog.workspaces.length) body.append(element('p','empty','还没有绑定多个 Git 工程的工作区。'), wsButton('新建工作区任务',() => startWorkspaceTask(null,null)));
    for (const ws of catalog.workspaces) {
      const entry = element('section','ws-directory-entry');
      const header = element('div','ws-directory-header');
      header.append(element('h3','',ws.name), wsButton('新建任务',() => startWorkspaceTask(ws,null),'ws-text-action'));
      entry.append(header);
      for (const module of ws.modules) {
        const row = element('div','ws-binding');
        row.append(element('strong','',module.id),element('code','',module.path));
        entry.append(row);
      }
      const available = catalog.capabilities.filter(c => c.workspaceId === ws.id);
      if (available.length) entry.append(element('h4','','可复用能力'));
      for (const cap of available) entry.append(wsButton(cap.title || cap.id,() => startWorkspaceTask(ws,cap),'ws-item-action'));
      const related = (tasks || []).filter(t => t.multi?.workspaceId === ws.id);
      const overview = wsPanel('overview-'+ws.id,'查看工作区依赖总图');
      overview.addEventListener('toggle',() => {
        if (overview.open && !overview.querySelector('.ws-graph')) {
          overview.append(wsGraph(wsOverview(ws,related,available), 'space', '工程与能力'));
        }
      });
      entry.append(overview);
      if (related.length) entry.append(element('h4','','需求与依赖图'));
      for (const task of related) {
        const button = wsButton(task.title,() => {modal.close(); openTask(task);},'ws-item-action');
        button.append(element('span','',workspaceStatus(task)));
        entry.append(button);
      }
      body.append(entry);
    }
  } catch (error) {
    body.replaceChildren(element('p','error','工作区读取失败。' + describeError(error)),wsButton('重试',showWorkspaceDirectory));
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const list = byId('multi-modules');
  for (const dialog of [taskDialog, byId('workspace-dialog')]) dialog.addEventListener('close',cleanupWorkspaceGraphs);
  list.append(wsModuleRow('client'), wsModuleRow('service'));
  syncModuleButtons(list);
  byId('open-workspaces').addEventListener('click',showWorkspaceDirectory);
  byId('delivery-route').addEventListener('change',() => prepareWorkspaceForm());
  byId('multi-mode').addEventListener('change',wsFormRevision);
  byId('multi-driver').addEventListener('change',wsFormRevision);
  byId('multi-capability').addEventListener('change',wsFormRevision);
  byId('multi-workspace').addEventListener('change',() => {
    const saved = workspaceCatalog.workspaces.find(item => item.id === byId('multi-workspace').value);
    byId('multi-mode').value = saved ? 'auto' : 'build';
    if (saved && !form.elements.project.value.trim()) form.elements.project.value = saved.name;
    wsFormRevision();
  });
  byId('add-module').addEventListener('click',() => {
    const row = wsModuleRow();
    list.append(row);
    syncModuleButtons(list);
    row.querySelector('input').focus();
  });
  form.addEventListener('reset',() => queueMicrotask(() => {
    activeDriverId = '';
    contractDrafts.clear();
    moduleDrafts.clear();
    list.replaceChildren(wsModuleRow('client'),wsModuleRow('service'));
    syncModuleButtons(list);
    wsFormRevision();
  }));
});

function wsOverview(ws, tasks, capabilities) {
  const nodes = [{id:'space', label:ws.name, kind:'workspace'}];
  const edges = [];
  for (const module of ws.modules) {
    nodes.push({id:'repo:'+module.id, label:module.id, kind:'repository'});
    edges.push({from:'space', to:'repo:'+module.id, kind:'contains'});
  }
  const repositories = new Set(nodes.filter(node => node.kind === 'repository').map(node => node.id));
  const portConsumers = new Map();
  for (const task of tasks) {
    const key = 'task:'+task.id;
    nodes.push({id:key, label:task.title, kind:'task',state:task.status});
    if (task.multi.mode === 'build') {
      for (const module of task.multi.modules) edges.push({from:'repo:'+module.id, to:key, kind:'baseline'});
      const graph = task.multi.graph;
      for (const port of graph?.nodes.filter(node => node.kind === 'port') || []) {
        const provider = graph.edges.find(edge => edge.kind === 'exports' && edge.to === port.id)?.from;
        if (!repositories.has(provider)) continue;
        const portId = 'port:' + JSON.stringify([provider,port.label]);
        for (const edge of graph.edges.filter(edge => edge.kind === 'consumes' && edge.from === port.id)) {
          const consumer = edge.to.replace(/^line:/,'repo:');
          if (!repositories.has(consumer)) continue;
          if (!portConsumers.has(portId)) {
            portConsumers.set(portId,new Set());
            nodes.push({id:portId,label:port.label,kind:'port'});
            edges.push({from:provider,to:portId,kind:'exports'});
          }
          if (!portConsumers.get(portId).has(consumer)) {
            portConsumers.get(portId).add(consumer);
            edges.push({from:portId,to:consumer,kind:'consumes'});
          }
        }
      }
    } else if (task.multi.sourceTaskId) {
      const pin = 'ability:'+task.multi.sourceTaskId+':'+task.multi.sourceRunId;
      if (!nodes.some(node => node.id === pin)) nodes.push({id:pin,label:task.multi.capabilityId,kind:'capability'});
      edges.push({from:pin,to:key,kind:'uses'});
      const source = 'task:'+task.multi.sourceTaskId;
      if (tasks.some(item => item.id === task.multi.sourceTaskId) && !edges.some(edge => edge.from === source && edge.to === pin)) {
        edges.push({from:source,to:pin,kind:'publishes'});
      }
    } else {
      edges.push({from:'space',to:key,kind:'contains'});
    }
  }
  for (const cap of capabilities) {
    const key = 'ability:'+cap.sourceTaskId+':'+cap.runId;
    if (!nodes.some(node => node.id === key)) nodes.push({id:key,label:cap.title || cap.id,kind:'capability',state:'verified'});
    const from = 'task:'+cap.sourceTaskId;
    if (!edges.some(edge => edge.from === from && edge.to === key)) edges.push({from,to:key,kind:'publishes'});
  }
  return {nodes,edges};
}

function cleanupWorkspaceGraphs() {
  for (const [graph, observer] of wsGraphObservers) {
    if (!graph.isConnected || !graph.closest('dialog')?.open) {
      observer.disconnect();
      wsGraphObservers.delete(graph);
    }
  }
}

function wsLayers(nodes, edges) {
  const remaining = new Set(nodes.map(node => node.id));
  const layers = [];
  while (remaining.size) {
    const next = nodes.filter(node => remaining.has(node.id) && !edges.some(edge => edge.to === node.id && remaining.has(edge.from)));
    if (!next.length) {
      layers.push(nodes.filter(node => remaining.has(node.id)));
      break;
    }
    layers.push(next);
    for (const node of next) remaining.delete(node.id);
  }
  return layers;
}

function wsGraph(graph, previousSelection, title = '依赖图') {
  const {nodes, edges} = graph;
  const panel = section(title);
  const map = element('div','ws-graph');
  const svgNS = 'http://www.w3.org/2000/svg';
  const paths = document.createElementNS(svgNS,'svg');
  paths.setAttribute('class','ws-edges');
  paths.setAttribute('aria-hidden','true');
  map.append(paths);
  const buttons = new Map();
  const details = element('div','ws-relations');
  details.setAttribute('aria-live','polite');
  const indexed = new Map(nodes.map(node => [node.id,node]));
  let selection = indexed.has(previousSelection) ? previousSelection : (nodes.find(n => n.kind === 'contract') || nodes[0])?.id;

  function draw() {
    if (!map.isConnected) return;
    const area = map.getBoundingClientRect();
    if (!area.width || !area.height) return;
    paths.setAttribute('viewBox', '0 0 ' + area.width + ' ' + area.height);
    paths.replaceChildren();
    for (const edge of edges) {
      const source = buttons.get(edge.from);
      const target = buttons.get(edge.to);
      if (!source || !target) continue;
      const a = source.getBoundingClientRect();
      const b = target.getBoundingClientRect();
      const x1 = a.left + a.width/2 - area.left, y1 = a.bottom - area.top;
      const x2 = b.left + b.width/2 - area.left, y2 = b.top - area.top;
      const mid = (y1+y2)/2;
      const path = document.createElementNS(svgNS, 'path');
      path.setAttribute('d','M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + mid + ', ' + x2 + ' ' + mid + ', ' + x2 + ' ' + y2);
      if (edge.from === selection || edge.to === selection) path.setAttribute('class','selected');
      paths.append(path);
    }
  }

  function select(id) {
    selection = id;
    const current = indexed.get(id);
    details.replaceChildren(element('strong','',current.label));
    for (const [from,to,title] of [['to','from','上游'],['from','to','下游']]) {
      const list = edges.filter(edge => edge[from] === id && indexed.has(edge[to]));
      const line = element('div','ws-relation-row');
      line.append(element('span','',title));
      if (!list.length) line.append(element('span','ws-muted','无'));
      for (const edge of list) {
        const target = indexed.get(edge[to]);
        const link = wsButton(target.label,() => {
          select(target.id);
          buttons.get(target.id).focus({preventScroll:true});
        },'ws-relation-link');
        link.title = (wsEdgeNames[edge.kind] || edge.kind) + ' · ' + target.label;
        line.append(link);
      }
      details.append(line);
    }
    for (const [nodeId,button] of buttons) button.setAttribute('aria-pressed',String(nodeId === selection));
    draw();
  }

  for (const layer of wsLayers(nodes,edges)) {
    const row = element('div','ws-graph-layer');
    for (const node of layer) {
      const button = wsButton(node.label,() => select(node.id),'ws-vertex');
      button.dataset.wsNode = node.id;
      button.dataset.kind = node.kind || '';
      button.append(element('small','',[wsKindNames[node.kind] || node.kind,
        wsStateNames[node.state] || wsPhaseNames[node.state] || statusNames[node.state] || node.state].filter(Boolean).join(' · ')));
      row.append(button);
      buttons.set(node.id,button);
    }
    map.append(row);
  }
  if (selection) select(selection);
  panel.append(map,details);
  cleanupWorkspaceGraphs();
  const observer = new ResizeObserver(draw);
  observer.observe(map);
  wsGraphObservers.set(map,observer);
  requestAnimationFrame(draw);
  return panel;
}

function rememberWorkspaceView(content) {
  const revision = content.querySelector('[data-ws-contract]');
  const focused = document.activeElement;
  return {
    panels:new Set([...content.querySelectorAll('details[data-ws-panel][open]')].map(node => node.dataset.wsPanel)),
    selection:content.querySelector('.ws-vertex[aria-pressed="true"]')?.dataset.wsNode,
    text:revision?.value, version:revision?.dataset.wsContract, taskId:content.dataset.wsTask,
    focusedNode:focused?.dataset.wsNode, editing:focused === revision,
    selectionStart:revision?.selectionStart, selectionEnd:revision?.selectionEnd
  };
}

function wsArtifactDetails(key, title, value) {
  const box = wsPanel(key,title);
  box.append(element('pre','doc-body',typeof value === 'string' ? value : JSON.stringify(value,null,2)));
  return box;
}

function wsLine(line, module) {
  const box = wsPanel('line-'+line.moduleId,line.moduleId);
  const heading = box.querySelector('summary');
  heading.append(element('span','ws-line-owner',line.owner || ''),element('span','ws-state',wsStateNames[line.state] || line.state));
  if (line.objective) box.append(element('p','',line.objective));
  if (line.error) box.append(element('p','error',line.error));
  box.append(factList([['工程目录',module?.path || line.workspace],['基线',line.baseline || module?.baseline],
    ['候选提交',line.candidate?.commit],['实施工作树',line.worktree],['规划会话',line.planThreadId],['实施会话',line.implementationThreadId]]));
  if (line.plan) {
    box.append(element('p','',line.plan.summary));
    addList(box,'实施步骤',line.plan.steps,true);
    addList(box,'自测命令',line.plan.tests,false);
  }
  appendEvidence(box,line.candidate?.tests);
  return box;
}

function wsAcceptance(m) {
  const initial = m.proposal?.acceptance || [];
  const revision = m.acceptanceRevision;
  if (!Array.isArray(revision?.acceptance) || !revision.acceptance.length) return {initial,items:initial,changed:[]};
  return {initial,items:revision.acceptance,changed:revision.changed || [],revision:revision.revision,summary:revision.summary};
}

function wsCanRetest(task) {
  return task.status === 'blocked' && task.multi.next === 'integrate' && Boolean(task.multi.qa?.runId);
}

function wsPriorIntegration(task, entry) {
  const runId = entry.qa.runId;
  const label = entry.review?.assessment === 'needs_review' ? '独立审阅退回' : '已重开验收';
  const panel = wsPanel('prior-'+runId,label + ' · ' + runId);
  if (entry.review?.summary) panel.append(element('p','',entry.review.summary));
  panel.append(factList([['接口版本','v'+entry.revision],['独立审阅会话',entry.reviewThreadId]]));
  const links = element('div','qa-report-links');
  const history = '/api/tasks/' + encodeURIComponent(task.id) + '/integration-history/' + encodeURIComponent(runId) + '/';
  const files = [['receipt','下载当时的验收回执']];
  if (entry.qa.trace) files.push(['trace','下载当时的执行记录']);
  for (const [kind,title] of files) {
    const link = element('a','qa-link',title);
    link.href = history + kind;
    link.download = '';
    links.append(link);
  }
  panel.append(links);
  if (entry.reason || entry.review?.findings?.length) {
    const notes = wsPanel('prior-opinion-'+runId,'原审阅意见与退回记录');
    addList(notes,'原审阅意见',entry.review?.findings,false);
    if (entry.reason) notes.append(element('p','doc-body',entry.reason));
    panel.append(notes);
  }
  return panel;
}

function renderWorkspaceTask(task, content, view) {
  const m = task.multi;
  if (view?.taskId !== task.id) view = {};
  content.dataset.wsTask = task.id;
  const actions = byId('detail-actions');
  actions.replaceChildren();
  actions.hidden = true;
  const head = element('div','ws-context');
  const modeName = {auto:'由主 Agent 判断',reuse:'能力复用',build:'跨工程交付'};
  head.append(element('strong','',m.workspaceName || task.project), element('span','',(m.modules || []).length + ' 个工程 · ' + modeName[m.mode]));
  byId('detail-title').after(head);
  const nav = element('nav','ws-nav');
  nav.setAttribute('aria-label','工作区任务内导航');
  head.after(nav);
  if (task.error) content.append(element('p','error',task.error));

  if (m.requestedMode === 'auto' && m.decision) {
    const selection = section('主 Agent 的路线选择');
    selection.append(element('p','',m.decision.summary),
      factList([['执行方式',modeName[m.decision.mode]],['选用能力',m.capabilityId],['原生运行',m.nativeRunId],['判断会话',m.routingThreadId]]));
    content.append(selection);
  }
  if (m.proposal) {
    const plan = section('主 Agent 提案');
    plan.append(element('p','',m.proposal.summary));
    if (m.leadThreadId) plan.append(wsArtifactDetails('lead','主 Agent 会话',m.leadThreadId));
    const acceptance = wsAcceptance(m);
    if (acceptance.revision) {
      plan.append(element('h4','','当前集成验收条件 · 接口 v' + acceptance.revision));
      if (acceptance.summary) plan.append(element('p','',acceptance.summary));
      const list = element('ol','ws-acceptance');
      acceptance.items.forEach((text,index) => {
        const item = element('li');
        if (acceptance.changed.includes(index)) item.append(element('strong','ws-state','本版修改 · '));
        item.append(document.createTextNode(text));
        list.append(item);
      });
      const initial = wsPanel('initial-acceptance','查看初始提案验收条件');
      addList(initial,'初始条件',acceptance.initial,true);
      plan.append(list,initial);
    } else addList(plan,'集成验收条件',acceptance.items,false);
    content.append(plan);
  }
  if (m.graph?.nodes?.length) content.append(wsGraph(m.graph,view.selection));
  if (m.lines?.length) {
    const lines = section('工作线');
    for (const line of m.lines) lines.append(wsLine(line,(m.modules || []).find(module => module.id === line.moduleId)));
    content.append(lines);
  }
  if (m.contract) {
    const contract = section('共享接口');
    contract.append(wsArtifactDetails('contract','查看 v' + m.revision + ' 接口全文',m.contract));
    const teamApproved = m.history?.some(event => event.kind === 'approved' && event.phase === 'team_review');
    if (m.mode === 'build' && teamApproved && ['review','blocked'].includes(m.phase)) {
      const edit = wsPanel('edit-contract','修订共享接口');
      const label = element('label','ws-edit-label','新版本接口');
      const input = element('textarea','mono');
      input.rows = 6;
      input.dataset.wsContract = String(m.revision);
      input.value = view.version === String(m.revision) ? view.text : m.contract;
      const submit = wsButton('提交接口变更',() => runAction(task,'revise-contract',{version:m.revision,contract:input.value.trim()}));
      const update = () => {submit.disabled = actionPending || !input.value.trim() || input.value.trim() === m.contract.trim();};
      input.addEventListener('input',update);
      update();
      label.append(input);
      edit.append(label,submit);
      contract.append(edit);
    }
    content.append(contract);
  }
  if (m.documents?.length) {
    const files = section('工作区文档');
    for (const doc of m.documents) {
      const label = wsFileNames[doc.kind] || doc.title || doc.kind;
      const row = wsPanel('file-'+doc.kind+'-'+doc.version,label + ' · v' + doc.version);
      const link = element('a','qa-link','打开固定文档');
      link.href = '/api/tasks/' + encodeURIComponent(task.id) + '/workspace-documents/' + encodeURIComponent(doc.kind) + '/' + doc.version;
      link.target = '_blank';
      link.rel = 'noopener';
      row.append(link, factList([['文档引用',doc.ref],['内容摘要',doc.digest],['工作集摘要',doc.worksetDigest]]));
      files.append(row);
    }
    content.append(files);
  }
  if (m.manifest || m.qa) {
    const delivery = section('集成验收');
    if (m.qa) {
      delivery.append(element('strong','ws-state','执行检查 · ' + (wsStateNames[m.qa.status] || m.qa.status)));
      if (m.review?.assessment === 'needs_review') delivery.append(element('strong','ws-review-returned','独立审阅退回'));
      if (m.review?.assessment === 'consistent') delivery.append(element('strong','ws-state',' · 独立审阅通过'));
      delivery.append(element('p','',m.review?.summary || m.qa.summary || ''),
        factList([['集成运行',m.qa.runId],['验收能力',m.capabilityId || m.proposal?.capabilityId],['独立审阅会话',m.reviewThreadId]]));
      for (const receipt of m.qa.receipts || []) {
        const row = wsPanel('native-'+receipt.runId,'真机运行 · ' + receipt.runId);
        row.dataset.receipt = receipt.runId;
        row.querySelector('summary').append(element('span','ws-state',receipt.status === 'pass' ? '原报告通过' : '原报告失败'));
        const names = {schemaVersion:'协议',runId:'原生运行',status:'原始结论',deviceSerial:'设备',candidateSha256:'APK 摘要',planRef:'稳定计划',observationSha256:'观测摘要'};
        const facts = element('dl','facts');
        for (const [key,value] of Object.entries(receipt)) {
          const entry = element('dd','mono',typeof value === 'string' ? value : JSON.stringify(value));
          entry.dataset.receiptField = key;
          facts.append(element('dt','',names[key] || key),entry);
        }
        row.append(facts);
        delivery.append(row);
      }
      if (m.qa.checks?.length) {
        const checks = wsPanel('checks','独立契约检查 · ' + m.qa.checks.filter(c => c.passed).length + '/' + m.qa.checks.length + ' 通过');
        for (const check of m.qa.checks) checks.append(element('p',check.passed ? '' : 'error',(check.passed ? '通过 · ' : '失败 · ') + check.detail));
        delivery.append(checks);
      }
      delivery.append(wsArtifactDetails('qa','查看验收证据',m.qa));
      const links = element('div','qa-report-links');
      const files = [['integration-receipt','下载集成回执']];
      if (m.qa.trace) files.push(['integration-trace','下载执行记录']);
      for (const [route,title] of files) {
        const link = element('a','qa-link',title);
        link.href = '/api/tasks/' + encodeURIComponent(task.id) + '/' + route;
        link.download = '';
        links.append(link);
      }
      delivery.append(links);
    }
    if (m.sourceTaskId) {
      const source = element('a','qa-link','打开能力首次交付任务');
      source.href = '#task=' + encodeURIComponent(m.sourceTaskId);
      delivery.append(source);
    }
    if (m.manifest) delivery.append(wsArtifactDetails('manifest','查看集成候选清单',m.manifest));
    content.append(delivery);
  }
  if (m.history?.length) {
    const sectionHistory = section('变更与交接');
    for (const entry of m.history.filter(event => event.kind === 'integration_reopened' && event.qa?.runId).reverse()) {
      sectionHistory.append(wsPriorIntegration(task,entry));
    }
    const recentChange = m.history.findLast(item => item.kind === 'interface_changed');
    if (recentChange) {
      sectionHistory.append(element('p','','接口 v' + recentChange.from + ' → v' + recentChange.to),
        factList([['重新规划',recentChange.affected?.join('、') || '无'],['继续有效',recentChange.retained?.join('、') || '无']]));
    }
    sectionHistory.append(wsArtifactDetails('history','查看 ' + m.history.length + ' 条记录',m.history));
    content.append(sectionHistory);
  }
  for (const target of content.querySelectorAll('section.detail-section')) {
    const heading = target.querySelector('h3');
    if (!heading || !['依赖图','工作线','共享接口','工作区文档','集成验收','变更与交接'].includes(heading.textContent)) continue;
    heading.tabIndex = -1;
    nav.append(wsButton(heading.textContent,() => {
      heading.focus({preventScroll:true});
      heading.scrollIntoView({block:'start'});
    },'ws-section-link'));
  }
  if (task.status === 'awaiting_approval' || task.status === 'blocked') {
    const review = task.status === 'awaiting_approval';
    const next = m.mode === 'reuse' ? ' 并调用能力' : m.phase === 'team_review' ? ' 组队并编写各线方案' : ' 并开始分线实施';
    const retest = wsCanRetest(task);
    const label = review ? '确认 v' + task.planVersion + next : retest ? '重试当前步骤' : '重试任务';
    const button = wsButton(label,()=>runAction(task,review?'approve':'retry'),'primary');
    button.disabled = actionPending;
    if (retest) {
      const rerun = wsButton('用原候选重新验收',() => runAction(task,'retest-integration',{runId:m.qa.runId}));
      rerun.disabled = actionPending;
      actions.append(rerun);
    }
    actions.append(button);
    actions.hidden = false;
  }
  for (const panel of content.querySelectorAll('[data-ws-panel]')) panel.open = view.panels?.has(panel.dataset.wsPanel) || false;
  if (view.editing) {
    const input = content.querySelector('[data-ws-contract]');
    if (input && input.dataset.wsContract === view.version) {
      input.focus({preventScroll:true});
      input.setSelectionRange(view.selectionStart,view.selectionEnd);
    }
  } else if (view.focusedNode) {
    [...content.querySelectorAll('.ws-vertex')].find(btn => btn.dataset.wsNode === view.focusedNode)?.focus({preventScroll:true});
  }
}
