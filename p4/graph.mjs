// Project durable task facts. Artifact transfers describe data flow independently
// of the contract dependencies that the controller uses to schedule work.
import { createHash } from 'node:crypto';

export const digest = content => createHash('sha256').update(content).digest('hex');

export function contractParts(text, modules) {
  const ids = new Set(modules.map(module => module.id));
  let scope = ['*'];
  let buffer = [];
  const parts = [];
  const flush = () => {
    const body = buffer.join('\n').trim();
    if (body) parts.push({ scope, body });
    buffer = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const marker = line.trim().match(/^\[\[modules:([^\]]+)\]\]$/);
    if (!marker) {
      if (line.trim().startsWith('[[modules:')) throw new Error('接口作用域标记不完整。');
      buffer.push(line);
      continue;
    }
    flush();
    scope = [...new Set(marker[1].split(',').map(id => id.trim()))].sort();
    if (!scope.every(id => ids.has(id) || id === '*') || (scope.includes('*') && scope.length !== 1)) {
      throw new Error('接口条款引用了未绑定的工程。');
    }
  }
  flush();
  if (!parts.length) throw new Error('接口至少需要一条有效条款。');
  return parts;
}

export function lineContract(parts, moduleId) {
  return parts.filter(part => part.scope.includes('*') || part.scope.includes(moduleId)).map(part => part.body).join('\n\n');
}

export function moduleExchanges(modules, exchanges) {
  if (!Array.isArray(exchanges)) throw new Error('工程间交接必须是产物清单。');
  const members = new Set(modules.map(module => module.id));
  const unique = new Map();
  for (const item of exchanges) {
    if (!item || !members.has(item.provider) || !members.has(item.consumer) || item.provider === item.consumer ||
        typeof item.artifact !== 'string' || !item.artifact.trim()) throw new Error('工程间交接需要两个不同的已绑定工程和具体产物。');
    const exchange = { provider: item.provider, consumer: item.consumer, artifact: item.artifact.trim() };
    unique.set(JSON.stringify([exchange.provider, exchange.consumer, exchange.artifact]), exchange);
  }
  return [...unique.values()];
}

export function workspaceGraph(m, exchanges = []) {
  const nodes = [], edges = [];
  const node = (id, label, kind, state = 'ready') => nodes.push({ id, label, kind, state });
  const edge = (from, to, kind) => edges.push({ from, to, kind });
  node('space', m.workspaceName, 'workspace');
  node('brief', '需求简报', 'document');
  edge('space', 'brief', 'contains');
  if (m.mode === 'auto') {
    node('intake','主 Agent 选择工作区能力','line','planning');
    edge('brief','intake','requires');
    return {nodes,edges};
  }
  if (m.mode === 'reuse') {
    node('capability', m.capabilityId, 'capability');
    node('receipt', '本次调用回执', 'acceptance', m.qa?.status || 'pending');
    edge('brief', 'capability', 'discovers');
    edge('capability', 'receipt', 'executes');
    if (m.sourceTaskId) {
      const source = 'source:' + m.sourceTaskId;
      node(source, '来源任务 ' + m.sourceTaskId, 'task');
      if (m.sourceRunId) {
        const run = 'source-run:' + m.sourceRunId;
        node(run, '发布验收 ' + m.sourceRunId, 'acceptance', 'verified');
        edge(source, run, 'testedBy');
        edge(run, 'capability', 'publishes');
      } else edge(source, 'capability', 'publishes');
    }
    return { nodes, edges };
  }
  node('contract', '共享接口 v' + m.revision, 'document');
  edge('brief', 'contract', 'defines');
  node('manifest', '集成候选', 'manifest', m.manifest ? 'ready' : 'pending');
  node('qa', '独立集成验收', 'acceptance', m.qa?.status || 'pending');
  node('ability', m.capabilityId, 'capability', m.phase === 'delivered' ? 'verified' : 'pending');
  edge('manifest', 'qa', 'testedBy');
  edge('qa', 'ability', 'publishes');
  const parts = contractParts(m.contract, m.modules);
  const scopes = new Map(parts.map(part => [part.scope.join(','), part.scope]));
  for (const [id, members] of scopes) {
    node('scope:' + id, id === '*' ? '各工程共享条款' : members.join('、') + ' 条款', 'contract');
    edge('contract', 'scope:' + id, 'contains');
  }
  for (const module of m.modules) {
    const line = m.lines.find(item => item.moduleId === module.id);
    const repoId = 'repo:' + module.id, lineId = 'line:' + module.id;
    node(repoId, module.id, 'repository');
    node(lineId, line?.owner || module.id + ' 工作线', 'line', line?.state || 'pending');
    edge('space', repoId, 'contains');
    edge(repoId, lineId, 'baseline');
    edge('brief', lineId, 'requires');
    for (const [id, members] of scopes) {
      if (id === '*' || members.includes(module.id)) edge('scope:' + id, lineId, 'requires');
    }
    edge(lineId, 'manifest', 'produces');
  }
  const ports = new Map();
  const transfers = moduleExchanges(m.modules, [...exchanges, ...(m.proposal?.exchanges ?? [])]);
  for (const { provider, consumer, artifact } of transfers) {
    const key = JSON.stringify([provider, artifact]);
    if (!ports.has(key)) {
      const port = 'port:' + ports.size;
      ports.set(key, port);
      node(port, artifact, 'port');
      edge('repo:' + provider, port, 'exports');
    }
    edge(ports.get(key), 'line:' + consumer, 'consumes');
  }
  return { nodes, edges };
}
