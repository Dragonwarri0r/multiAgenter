import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceGraph } from '../p4/graph.mjs';
import { defaultDriver, driverChoices } from '../p4/registry.mjs';

function build(modules) {
  return { workspaceName: '多工程验收', mode: 'build', revision: 1, modules: modules.map(id => ({ id })), lines: [],
    contract: '[[modules:*]]\n使用版本化的输出。', capabilityId: 'workspace.integration' };
}

test('共享接口没有隐含产物流向；旧提案通过驱动声明展示实际交付方向', () => {
  const task = build(['workbench', 'testmanager']);
  const contract = workspaceGraph(task);
  assert.ok(!contract.nodes.some(node => node.kind === 'port'));
  assert.deepEqual(contract.edges.filter(edge => edge.from === 'scope:*').map(edge => edge.to), ['line:workbench', 'line:testmanager']);
  assert.equal(defaultDriver.id,'workspace.integration');
  const native = driverChoices().find(driver => driver.id === 'testmanager.run-receipt');
  const declared = native ? native.exchanges[0] : {provider:'testmanager',consumer:'workbench',artifact:'真机运行回执'};
  assert.deepEqual(declared, { provider: 'testmanager', consumer: 'workbench', artifact: '真机运行回执' });
  assert.deepEqual(driverChoices().find(driver => driver.id === defaultDriver.id).exchanges, []);
  const graph = workspaceGraph(task, [declared]);
  assert.deepEqual(graph.nodes.filter(node => node.kind === 'port').map(node => node.label), ['真机运行回执']);
  assert.deepEqual(graph.edges.filter(edge => ['exports','consumes'].includes(edge.kind)), [
    { from: 'repo:testmanager', to: 'port:0', kind: 'exports' },
    { from: 'port:0', to: 'line:workbench', kind: 'consumes' },
  ]);
  assert.ok(!graph.edges.some(edge => edge.from === 'line:testmanager' && edge.to === 'line:workbench'));
});

test('同一工程产物可被多个工程读取，提案与驱动重复声明不生成重复边', () => {
  const task = build(['ledger','console','exporter']);
  const receipt = { provider: 'ledger', consumer: 'console', artifact: '运行快照' };
  task.proposal = { exchanges: [receipt, {...receipt, artifact: ' 运行快照 ', consumer: 'exporter'}] };
  const graph = workspaceGraph(task, [receipt]);
  assert.equal(graph.nodes.filter(node => node.kind === 'port').length, 1);
  assert.equal(graph.edges.filter(edge => edge.kind === 'exports').length, 1);
  assert.deepEqual(graph.edges.filter(edge => edge.kind === 'consumes').map(edge => edge.to), ['line:console','line:exporter']);
});

test('复用时链接实际发布任务和验收运行，保留发现和直接执行，不生成新工作线', () => {
  const model = { mode: 'reuse', workspaceName: '团队工作区', capabilityId: 'workspace.integration' };
  const old = workspaceGraph(model);
  const graph = workspaceGraph({ ...model, sourceTaskId: 'original', sourceRunId: 'qa-verified' });
  assert.ok(old.edges.every(previous => graph.edges.some(edge => edge.from === previous.from && edge.to === previous.to && edge.kind === previous.kind)));
  assert.ok(graph.edges.some(edge => edge.from === 'source:original' && edge.to === 'source-run:qa-verified'));
  assert.ok(graph.edges.some(edge => edge.from === 'source-run:qa-verified' && edge.to === 'capability'));
  assert.ok(!graph.nodes.some(node => node.kind === 'line' || node.kind === 'repository'));
});
