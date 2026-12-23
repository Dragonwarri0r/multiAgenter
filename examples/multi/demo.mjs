import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capabilityId, verifierPath } from '../../p4/workspace-gate.mjs';
import { demoController, inDemo, repository, waitFor } from '../support.mjs';

const contract = '客户端和服务端必须同时使用 v2 接口。';
const command = 'node check.mjs';
const project = {route:'multi',project:'shop',model:'demo-local',title:'接口升级',description:contract};
const ids = ['client','service'];

// Simulate a service change that passes a local syntax check but misses the cross-repository requirement.
async function answer(directory, mode, schema) {
  if (mode === 'read-only') {
    if (schema.lines) return {summary:contract, capabilityId, exchanges:[], acceptance:[contract],
      lines:ids.map(moduleId=>({moduleId,owner:moduleId,objective:'更新接口版本',dependsOnContract:true}))};
    if (schema.assessment) return {summary:'示例复核完成',assessment:'consistent',findings:[]};
    return {summary:'检查版本格式',steps:['更新 api.txt'],tests:[command]};
  }
  assert.equal(mode,'workspace-write');
  const id = await readFile(join(directory,'id.txt'),'utf8');
  if (id === 'client') {
    // This replacement must never override the verifier in the original baseline.
    await writeFile(join(directory,verifierPath),
      'console.log(JSON.stringify({checks:[{id:"wrong",passed:true,detail:"candidate"}]}));\n');
  } else if (await readFile(join(directory,'notes.txt'),'utf8') === 'pending') {
    await writeFile(join(directory,'notes.txt'),'first attempt');
    return {summary:'第一次服务端候选只更新了说明'};
  }
  await writeFile(join(directory,'api.txt'),'v2');
  return {summary:'已更新接口版本'};
}

await inDemo(async (root, stateDir) => {
  const modules = [];
  for (const id of ids) {
    const files = {'api.txt':'v1','id.txt':id,'notes.txt':'pending',
      'check.mjs':"import {readFileSync} from 'node:fs';\nimport assert from 'node:assert/strict';\n" +
        "assert.match(readFileSync('api.txt','utf8'), /^v[0-9]+$/);\n"};
    if (id === 'client') files[verifierPath] = await readFile(new URL('./.workbench/verify-integration.mjs',import.meta.url));
    const {path,baseline} = await repository(root,id,files);
    modules.push({id,path,baseline});
  }
  const controller = demoController(stateDir,answer);
  async function approve(id, phase) {
    const task = await waitFor(controller,id,'awaiting_approval');
    assert.equal(task.multi.phase,phase);
    assert.equal(task.multi.capabilityId,capabilityId);
    assert.deepEqual(task.multi.modules, modules);
    for (const line of task.multi.lines) if (phase === 'review') assert.deepEqual(line.plan.tests,[command]);
    controller.approve(id,task.planVersion,'临时示例');
    return task.multi;
  }
  try {
    const {id} = await controller.create({...project,contract,modules});
    await approve(id,'team_review');
    await approve(id,'review');
    const repair = await approve(id,'review');
    const incident = repair.history.find(event=>event.kind==='defect_returned');
    assert.deepEqual(incident.affected, ['service']);
    assert.equal(incident.evidence.checks[0].id, 'api-v2');
    console.log('1  首仓基线脚本拒绝候选自报通过。',incident.evidence.checks[0].detail,'仅退回 service。');
    const done = (await waitFor(controller,id,'delivered')).multi;
    assert.equal(done.qa.status,'passed');
    assert.equal(done.qa.verifier.baseline,modules[0].baseline);
    assert.deepEqual(done.lines.map(line=>line.attempt),[1,2]);
    assert.equal(done.lines[0].candidate.commit, incident.lines[0].candidate.commit);
    assert.ok(done.documents.every(doc=>doc.tool==='Markdown'));
    console.log('2  服务端升级后通过，客户端候选保持不变。',done.qa.checks[0].detail);
    const again = await controller.create({...project,title:'复核接口',mode:'reuse',workspaceId:done.workspaceId,sourceTaskId:id});
    await approve(again.id,'team_review');
    const next = (await waitFor(controller,again.id,'delivered')).multi;
    assert.equal(next.qa.sourceRunId,done.qa.runId);
    assert.notEqual(next.qa.runId,done.qa.runId);
    assert.deepEqual(next.qa.manifest,done.qa.manifest);
    assert.deepEqual(next.qa.checks,done.qa.checks);
    console.log('3  后续任务复用同一对提交，获得新回执。',next.qa.runId);
  } finally { await controller.close(); }
});
