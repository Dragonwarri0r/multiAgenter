import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { createController } from '../controller.mjs';
import { acceptPlan, afterCandidate, contractFor, summary } from '../delivery/contract.mjs';
import { openTasks } from '../src/adapters/sqlite/tasks.mjs';

const input={route:'auto',workspace:'/repo',project:'助手',description:'修改文案并复用自测'};
const plan={summary:'修改入口',steps:['只改首页'],tests:['node --test']};
const quick={...plan,route:'quick',reason:'小改动，直接复用本机测试',modules:['Codex','Git'],roles:[],
  observations:[{title:'首页文案一致',method:'self',testIndex:0}]};
const standard={summary:'先核对流程',route:'standard',reason:'需要交互设计',modules:['Docspace','OpenPencil'],
  roles:['product','design','development','verification'].map(id=>({id,owner:id,deliverable:'输出',acceptance:'标准'})),
  observations:[],tests:[],steps:[]};
const candidate={commit:'b'.repeat(40),summary:'已修正',tests:[{command:plan.tests[0],passed:true}]};
async function setup(t,decision=quick) {
  const dir=await mkdtemp(join(tmpdir(),'delivery-auto-'));
  const calls=[];
  const executor={
    async plan({task,onThread}) {
      calls.push(task.route);onThread('thread-'+calls.length);
      return task.route==='auto'?decision:plan;
    },
    async product(){calls.push('product');return {version:1,ref:'prd',digest:'p'};},
    async design(){calls.push('design');return {version:1,ref:'design',digest:'d',parts:[{id:'screen',digest:'s'}]};},
    async implement(){calls.push('develop');return candidate;}
  };
  const c=createController({stateDir:dir,resolveWorkspace:async workspace=>({workspace,baseline:'a'.repeat(40)}),executor});
  t.after(async()=>{await c.close();await rm(dir,{force:true,recursive:true});});
  const wait=async(id,status)=>{
    await t.waitFor(()=>assert.equal(c.get(id).status,status),{timeout:2000,interval:5});
    return c.get(id);
  };
  return {c,wait,calls};
}

test('自动小单只用一轮规划，确认锁定条件，自测通过只交付源码',async t=>{
  const {c,wait,calls}=await setup(t);
  const {id}=await c.create({...input,model:'gpt-6.2-sol'});
  const task=await wait(id,'awaiting_approval');
  assert.equal(task.route,'quick');assert.equal(task.planThreadId,'thread-1');
  assert.equal(task.modelPolicy.requestedModel,'gpt-6.2-sol');
  assert.deepEqual(calls,['auto']);
  assert.equal(task.delivery.items[0].testIndex,0);
  assert.equal(task.delivery.request.description,input.description);
  assert.throws(()=>c.approve(id,1,'  '),/确认人/);
  c.approve(id,1,'自动化验收操作者');
  const done=await wait(id,'delivered');
  assert.equal(done.delivery.approvals[0].actor,'自动化验收操作者');
  assert.equal(done.delivery.approvals[0].digest,task.delivery.digest);
  assert.equal(done.delivery.items[0].commit,candidate.commit);
  assert.deepEqual(calls,['auto','develop']);
  assert.throws(()=>afterCandidate(done,{...candidate,tests:[]}),/完整自测/);
  assert.throws(()=>afterCandidate(done,{...candidate,tests:[{passed:true}]}),/完整自测/);
  assert.throws(()=>afterCandidate(done,{...candidate,commit:done.baseline}),/Git 提交/);
  assert.throws(()=>afterCandidate({...done,workspace:'/different'},candidate),/确认时/);
  assert.throws(()=>afterCandidate({...done,delivery:{...done.delivery,items:[]}},candidate),/验收项/);
});

test('重启时先核验审批绑定，命令变动不得启动实施或自测', async t=>{
  const stateDir=await mkdtemp(join(tmpdir(),'approval-bind-'));
  const task={...input,id:'approval',route:'quick',status:'queued',baseline:'a'.repeat(40),attempt:1,
    plan:structuredClone(plan),planVersion:1,approvedVersion:1,approvedAt:new Date().toISOString()};
  task.delivery=contractFor(task);
  task.delivery=acceptPlan(task,'示例');
  task.plan.tests[0]='node other-check.mjs';
  const store=openTasks(stateDir);
  store.upsert.run(task.id,JSON.stringify(task));
  store.close();
  let called=false;
  const controller=createController({stateDir,executor:{implement(){called=true;return candidate;}}});
  t.after(async()=>{await controller.close();await rm(stateDir,{recursive:true,force:true});});
  await t.waitFor(()=>assert.equal(controller.get(task.id).status,'blocked'));
  assert.match(controller.get(task.id).error,/自测命令与确认时不一致/);
  assert.equal(called,false);
});

test('自动标准任务的第一轮只提组队，三次输入确认之后才能出方案，缺真机计划时保留候选',async t=>{
  const {c,wait,calls}=await setup(t,standard);
  const {id}=await c.create({...input,requireIndependentQA:true});
  let task=await wait(id,'awaiting_approval');
  assert.equal(task.route,'standard');assert.equal(task.plan,null);
  assert.equal(task.workflow.team.threadId,'thread-1');
  assert.throws(()=>c.approve(id,0),/尚不可确认/);
  const confirm=(stage,actor)=>c.confirm(id,{stage,version:1,actor});
  confirm('team','负责人');
  await t.waitFor(()=>assert.equal(c.get(id).workflow.design.state,'review'));
  confirm('product','产品');assert.equal(c.get(id).plan,null);
  confirm('design','设计');
  await t.waitFor(()=>assert.ok(c.get(id).plan));
  c.approve(id,1,'发布人');
  task=await wait(id,'pending_acceptance');
  assert.equal(task.workflow.phase,'acceptance');
  assert.deepEqual(task.delivery.approvals.map(a=>a.actor),['负责人','产品','设计','发布人']);
  assert.equal(summary(task.delivery).passed,1);
  assert.equal(task.delivery.items[1].status,'pending');
  assert.throws(()=>c.retry(id),/阻塞/);
  assert.deepEqual(calls,['auto','product','design','standard','develop']);
});

test('修订一条独立预期只重开对应观察，保留原自测、其他条件及候选并拒绝过期修订',async t=>{
  const {c,wait,calls}=await setup(t);
  const {id}=await c.create({...input,deviceChecks:['首句延迟小于 2 秒','连续听写无重复']});
  await wait(id,'awaiting_approval'); c.approve(id,1);
  const before=await wait(id,'pending_acceptance');
  const change={id:'device-1',version:1,title:'首句延迟小于 1 秒',method:'device',actor:'测试负责人'};
  const revised=await c.reviseAcceptance(id,change);
  assert.equal(revised.delivery.version,2);
  assert.deepEqual(revised.delivery.history[0].previous,before.delivery.items[0]);
  assert.deepEqual(revised.delivery.items.slice(1),before.delivery.items.slice(1));
  assert.deepEqual(revised.candidate,before.candidate);
  assert.deepEqual(calls,['auto','develop']);
  await assert.rejects(c.reviseAcceptance(id,change),{status:409});
  await assert.rejects(c.reviseAcceptance(id,{...change,version:2,method:'self'}),{status:400});
  await assert.rejects(c.archive(id,{}),{status:409});
});

test('主 Agent 无权选择未登记的能力或编造成功的测试引用',async t=>{
  for(const proposal of [{...quick,modules:['TestManager']},{...quick,modules:['OpenPencil']},{...quick,observations:[{title:'伪造',testIndex:2,method:'self'}]},
    {...standard,steps:['提前实施']},{...quick,route:'external'}]) {
    const {c,wait,calls}=await setup(t,proposal);
    const task=await c.create(input);
    await wait(task.id,'blocked');
    assert.deepEqual(calls,['auto']);assert.equal(c.get(task.id).candidate,null);
  }
});
