import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../public/workspace.js', import.meta.url), 'utf8');

function viewModel() {
  return runInNewContext(script + '\n;({ wsLayers, wsOverview, workspaceHandoff, wsAllowedDrivers, wsAcceptance, wsCanRetest })', {
    document: new EventTarget()
  });
}

test('工作区总图将复用任务接到已验收的具体来源，不将复用画成重新修改两个仓库', () => {
  const { wsOverview, wsLayers } = viewModel();
  const space = { id:'ws', name:'验收工作区', modules:[{id:'workbench'}, {id:'testmanager'}] };
  const build = {id:'first', title:'首次构建', status:'delivered', multi:{mode:'build', modules:space.modules}};
  const reuse = {id:'next', title:'复验第二份运行', status:'delivered', multi:{
    mode:'reuse', sourceTaskId:'first', sourceRunId:'integration-1', capabilityId:'receipt'
  }};
  const cap = {sourceTaskId:'first', runId:'integration-1', id:'receipt', title:'核验回执'};
  const graph = wsOverview(space,[reuse,build],[cap]);
  const links = new Set(graph.edges.map(edge => edge.from + '→' + edge.to));
  assert.ok(links.has('repo:testmanager→task:first'));
  assert.ok(links.has('task:first→ability:first:integration-1'));
  assert.ok(links.has('ability:first:integration-1→task:next'));
  assert.ok(!links.has('repo:testmanager→task:next'));
  assert.equal(graph.edges.length, links.size);
  const rank = new Map();
  wsLayers(graph.nodes,graph.edges).forEach((nodes,i) => nodes.forEach(node => rank.set(node.id,i)));
  for (const edge of graph.edges) assert.ok(rank.get(edge.from) < rank.get(edge.to));
});

test('仅在已有回执且集成步骤阻塞的原卡上提供用原候选复验', () => {
  const {wsCanRetest} = viewModel();
  const task = {status:'blocked',multi:{next:'integrate',qa:{runId:'qa-1'}}};
  assert.ok(wsCanRetest(task));
  assert.equal(wsCanRetest({...task,status:'delivered'}),false);
  assert.equal(wsCanRetest({...task,multi:{...task.multi,next:'build'}}),false);
  assert.equal(wsCanRetest({...task,multi:{next:'integrate'}}),false);
});

test('目录汇总真实交接，将消费工作线映射为工程，并保留多个消费方及不同提供方', () => {
  const {wsOverview} = viewModel();
  const modules = ['android','testmanager','workbench'].map(id => ({id}));
  function build(id,provider,consumers) {
    const graph = {
      nodes:[{id:'port:0',label:'验收回执',kind:'port'}],
      edges:[{from:'repo:'+provider,to:'port:0',kind:'exports'},
        ...consumers.map(to => ({from:'port:0',to:'line:'+to,kind:'consumes'}))]
    };
    return {id,title:id,multi:{mode:'build',modules,graph}};
  }
  const tasks = [build('a','testmanager',['workbench','android']),build('b','testmanager',['android']),build('c','android',['workbench'])];
  const {nodes,edges} = wsOverview({name:'跨工程',modules},tasks,[]);
  assert.equal(nodes.filter(node => node.kind === 'port').length,2);
  const primary = edges.find(edge => edge.from === 'repo:testmanager' && edge.kind === 'exports').to;
  assert.deepEqual(Array.from(edges.filter(edge => edge.from === primary),edge=>edge.to).sort(),['repo:android','repo:workbench']);
  assert.equal(edges.filter(edge => edge.kind === 'exports').length,2);
  assert.equal(edges.filter(edge => edge.kind === 'consumes').length,3);
});

test('接口修订后的验收项目优先展示，同时保留初始验收项和变更位置', () => {
  const {wsAcceptance} = viewModel();
  const proposal = {acceptance:['稳定结果','初始报告字段']};
  assert.deepEqual(wsAcceptance({proposal}).items,proposal.acceptance);
  const actual = wsAcceptance({proposal, acceptanceRevision:{revision:2,summary:'补原始观测摘要',changed:[1],acceptance:['稳定结果','观测摘要吻合']}});
  assert.equal(actual.revision,2);
  assert.equal(actual.summary,'补原始观测摘要');
  assert.equal(actual.items[actual.changed[0]],'观测摘要吻合');
  assert.deepEqual(actual.initial,proposal.acceptance);
});

test('由主 Agent 判断的请求只引用工作区与选填运行编号', () => {
  const inputs = {'multi-workspace':'saved','multi-mode':'auto','multi-native-run':' run-18148af377aa '};
  const submission = runInNewContext(script + "\nworkspaceCatalog.workspaces = [{id:'saved'}]; workspaceSubmission();", {
    document:new EventTarget(), byId:id => {
      assert.ok(id in inputs, '自动判断不读取人工指定的契约或来源');
      return {value:inputs[id]};
    }
  });
  assert.deepEqual({...submission},{mode:'auto',workspaceId:'saved',nativeRunId:'run-18148af377aa'});
});

test('自定义工作区工程别名可使用通用集成；专用回执方式要求两端的工程标识匹配', () => {
  const { wsAllowedDrivers } = viewModel();
  const drivers = [{id:'native', modules:['workbench','testmanager']}, {id:'generic',modules:null}];
  const space = (...ids) => ({modules:ids.map(id=>({id}))});
  assert.deepEqual(Array.from(wsAllowedDrivers(drivers,space('testmanager','workbench')),d=>d.id),['native','generic']);
  assert.deepEqual(Array.from(wsAllowedDrivers(drivers,space('android','schema','service')),d=>d.id),['generic']);
});

test('确认组队的下一步与批准实施清楚区分，复用任务指向已经验收的能力', () => {
  const { workspaceHandoff } = viewModel();
  assert.match(workspaceHandoff({multi:{phase:'team_review', mode:'build'}}), /生成各线技术方案/);
  assert.match(workspaceHandoff({multi:{phase:'review', mode:'build'}}), /并行实施/);
  assert.match(workspaceHandoff({multi:{phase:'team_review', mode:'reuse'}}), /已验收能力/);
});
