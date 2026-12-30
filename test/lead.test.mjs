import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../controller.mjs';
import { createExecutor, resolveWorkspace } from '../executor.mjs';
import { git } from '../adapters/git.mjs';
import { createTurnSelector } from '../agents/task-models.mjs';
import { checkAssignments } from '../src/workflows/lead.mjs';
import { leadContext } from '../src/roles/lead.mjs';
import { standardRoles } from '../p2/roles.mjs';
import { groupWorkspaceWork } from '../p4/roles.mjs';
import { openTasks } from '../src/adapters/sqlite/tasks.mjs';
import { contractFor } from '../delivery/contract.mjs';

const input={route:'auto',workspace:'/repo',description:'先查导出影响'};
const quick={route:'quick',summary:'只改导出',reason:'复用已有方案',steps:['改入口','接入接口'],tests:['check'],
  modules:['Codex','Git'],observations:[{title:'检查导出',method:'self',testIndex:0}]};
const candidate={summary:'实现',commit:'b'.repeat(40),tests:[{command:'check',passed:true}]};
const answer=summary=>({route:'answer',summary});
const job=(goal,kind='inspect',inputs=[])=>({kind,goal,owner:goal+'负责人',modules:[],inputs});
const dispatch=(...jobs)=>({route:'delegate',summary:'先查证',jobs});
const staffing=[{owner:'业务开发',moduleId:'',steps:[0]},{owner:'接口开发',moduleId:'',steps:[1]}];

test('没有新标记的历史自动卡在重启后仍按原流程选路、确认、实施',async t=>{
  const stateDir=await mkdtemp(join(tmpdir(),'legacy-auto-'));
  const legacy={...input,id:'legacy-auto',title:'存量任务',project:'测试',baseline:'a'.repeat(40),
    status:'queued',planVersion:0,attempt:0,approvedVersion:null,previousAttempts:[]};
  const db=openTasks(stateDir);
  db.upsert.run(legacy.id,JSON.stringify({...legacy,delivery:contractFor(legacy)}));
  db.close();
  const calls=[];
  const c=createController({stateDir,executor:{
    plan({task,leadTurn}){calls.push([task.route,leadTurn]);return quick;},
    implement({task}){calls.push([task.route,task.lead]);return candidate;},
  }});
  t.after(async()=>{await c.close();await rm(stateDir,{recursive:true,force:true});});
  await t.waitFor(()=>assert.equal(c.get(legacy.id).status,'awaiting_approval'));
  assert.equal(c.get(legacy.id).lead,undefined);
  assert.throws(()=>c.replan(legacy.id,{revision:1,note:'不要迁移'}),{status:409});
  c.approve(legacy.id,1);
  await t.waitFor(()=>assert.equal(c.get(legacy.id).status,'delivered'));
  assert.deepEqual(calls,[['auto',undefined],['quick',undefined]]);
});

async function fixture(t,executor,options={}) {
  const stateDir=await mkdtemp(join(tmpdir(),'lead-work-'));
  if (typeof executor==='function') executor=executor(stateDir);
  let c;
  const boot=()=>c=createController({stateDir,executor,resolveWorkspace:async workspace=>({workspace,baseline:'a'.repeat(40)}),...options});
  boot();
  t.after(async()=>{await c.close();await rm(stateDir,{recursive:true,force:true});});
  async function wait(id,status) {
    await t.waitFor(()=>{const task=c.get(id);assert.equal(task.status,status,task.error || undefined);},{timeout:4000,interval:5});
    return c.get(id);
  }
  return {get c(){return c;},wait,async reboot(){await c.close();boot();}};
}

test('自主委托分别运行，汇总后只读答复，可在原卡补充要求，旧版本无效', async t=>{
  let calls=0;
  const started=Promise.withResolvers();
  const names=[];
  const f=await fixture(t,{
    plan({task}) {
      if (!calls++) return dispatch(job('接口'),job('页面'));
      if (calls===2) {
        assert.deepEqual(task.lead.work.map(j=>j.threadId),['read-接口','read-页面']);
        return answer('无需修改');
      }
      assert.equal(task.lead.history.at(-1).summary,'继续出方案');
      return {...quick,inputs:['w1','w2']};
    },
    async inspect({job,onThread}) {
      names.push(job.goal);
      onThread('read-'+job.goal);
      if (names.length===2) started.resolve();
      await started.promise;
      return {summary:'已确认'+job.goal};
    },
  });
  const {id}=await f.c.create(input);
  const read=await f.wait(id,'answered');
  assert.equal(read.plan,null);
  assert.equal(read.candidate,null);
  assert.equal(read.lead.work.length,2);
  assert.throws(()=>f.c.approve(id,0),{status:409});
  await f.reboot();
  const note={revision:read.lead.revision,note:'继续出方案'};
  f.c.replan(id,note);
  assert.throws(()=>f.c.replan(id,note),{status:409});
  const next=await f.wait(id,'awaiting_approval');
  assert.deepEqual(next.plan.inputs.map(p=>p.id),['w1','w2']);
  assert.equal(calls,3);
});

test('只委托产品，按实际输入确认，不需要设计或固定四项职责',async t=>{
  let turns=0;
  const f=await fixture(t,{
    plan:()=>turns++ ? quick : dispatch(job('产品','product')),
    product:({version})=>({summary:'需求摘要',ref:'doc',digest:'prd',tool:'Markdown',body:'需求',version}),
  });
  const {id}=await f.c.create(input);
  const pending=await f.wait(id,'awaiting_approval');
  assert.equal(pending.lead.pending,'review');
  assert.throws(()=>f.c.approve(id,0),{status:409});
  f.c.confirmWork(id,{revision:pending.lead.revision,jobId:'w1'});
  assert.throws(()=>f.c.confirmWork(id,{revision:pending.lead.revision,jobId:'w1'}),{status:409});
  const plan=await f.wait(id,'awaiting_approval');
  assert.equal(plan.plan.inputs[0].digest,'prd');
  assert.deepEqual(plan.delivery.confirmations,['产品需求','技术方案与验收项']);
  assert.ok(!plan.delivery.modules.includes('OpenPencil'));
});

test('并行节点直接核实事实，先答疑再交付，主 Agent 只派工和收结论',async t=>{
  let decisions=0,answers=0;
  const release=Promise.withResolvers();
  const api={...job('接口'),guidance:'按接口测试核实',handoff:'交给页面负责人核对空值'};
  const view={...job('页面'),needs:'接口空值约定',boundary:'只看显示，不定义接口'};
  const f=await fixture(t,{
    plan({task}) {
      if (!decisions++) return dispatch(api,view);
      const facts=JSON.parse(leadContext(task));
      assert.equal(facts.work[1].summary,'空值显示占位符');
      assert.equal(facts.work[1].boundary,view.boundary);
      assert.doesNotMatch(JSON.stringify(facts),/哪一行定义空值/);
      return answer('两端一致');
    },
    async inspect({job,discussion}) {
      if (job.id==='w1') {
        assert.equal(discussion.peers[0].needs,view.needs);
        await release.promise;
        return {summary:'接口已核实'};
      }
      assert.deepEqual(discussion.peers.map(p=>p.id),['w1']);
      assert.equal(discussion.peers[0].guidance,undefined);
      if (!discussion.exchange) return {ask:'w1',issue:'input',summary:'哪一行定义空值？'};
      assert.equal(discussion.exchange.answer,'接口第 8 行允许 null');
      return {summary:'空值显示占位符'};
    },
    clarify({peer,question,job,from}) {
      answers++;
      assert.equal(peer.id,'w1');
      assert.equal(job.guidance,api.guidance);
      assert.equal(from.id,'w2');
      assert.equal(question,'哪一行定义空值？');
      release.resolve();
      return {summary:'接口第 8 行允许 null',issue:'none',needsLead:false};
    },
  });
  const {id}=await f.c.create(input);
  const done=await f.wait(id,'answered');
  assert.equal(decisions,2);
  assert.equal(answers,1);
  assert.deepEqual(done.lead.work.map(j=>j.state),['done','done']);
  assert.equal(done.lead.exchanges[0].escalated,false);
  await f.reboot();
  assert.deepEqual(f.c.get(id).lead.exchanges,done.lead.exchanges);
});

test('边界与能力问题由主 Agent 决定，保留目标并调整角色指导，不允许重复追问或越界寻址',async t=>{
  const original=job('查证入口');
  const guidance='先比对两个调用方，再查兼容分支';
  let answers=0;
  const f=await fixture(t,{
    plan({task:{lead}}) {
      if (!lead.work.length) return dispatch(original,job('页面'),job('接口'),job('其他'));
      if (lead.work.length===4) {
        assert.deepEqual(lead.work.map(w=>w.issue),['capability','boundary','input','input']);
        assert.ok(lead.work.every(w=>w.state==='returned'));
        return dispatch({...original,guidance});
      }
      return answer('已补证据');
    },
    inspect({job,discussion}) {
      if (job.id==='w1') return {summary:'调用链过长，需调整方法',issue:'capability',needsLead:true};
      if (job.id==='w2') return {summary:'谁维护兼容逻辑？',issue:'boundary',ask:'w1'};
      if (job.id==='w3') return {summary:'请查证字段',issue:'input',ask:'w2'};
      if (job.id==='w4') return {summary:'找其他任务',issue:'input',ask:'w900'};
      assert.deepEqual(discussion.peers,[]);
      assert.equal(discussion.self.guidance,guidance);
      return {summary:'已查证两个调用方'};
    },
    clarify(){answers++;return {summary:'确认一个字段'};},
  });
  const {id}=await f.c.create(input);
  const done=await f.wait(id,'answered');
  assert.equal(answers,1);
  assert.equal(done.lead.exchanges.length,1);
  assert.equal(done.lead.exchanges[0].escalated,true);
  assert.equal(done.lead.work.at(-1).state,'done');
  assert.throws(()=>checkAssignments([{...staffing[0],guidance:'x'.repeat(1001)},staffing[1]],[['',quick]]),/限 1000/);
});

test('需求或设计提出问题时不会持久化空稿，也不产生审批',async()=>{
  for (const kind of ['product','design']) {
    const question={summary:'沿用哪一版状态？',issue:'input',ask:'w2',needsLead:false};
    const roles=standardRoles(undefined,async(args,prompt,schema)=>{
      assert.ok(schema.required.includes('ask'));
      return {...question,body:'',screens:[]};
    });
    const result=await roles[kind]({task:{},job:job(kind,kind)});
    assert.equal(result.ask,'w2');
    assert.equal(result.ref,undefined);
  }
});

test('协作者答疑时交回，迟到的答复不能唤醒原节点或覆盖新决定',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let requests=0;
  const f=await fixture(t,{
    plan:({task})=>task.lead.work.length ? answer('等待新输入') : dispatch(job('a'),job('b')),
    inspect({job}) {
      if (job.id==='w2') return {summary:'完成'};
      requests++;
      return {ask:'w2',summary:'查字段'};
    },
    async clarify({signal}) {
      started.resolve();
      await release.promise;
      assert.ok(signal.aborted);
      return {summary:'迟到的答案'};
    },
  });
  const {id}=await f.c.create(input);
  await started.promise;
  f.c.replan(id,{revision:f.c.get(id).lead.revision,note:'先停下'});
  release.resolve();
  const done=await f.wait(id,'answered');
  assert.equal(requests,1);
  assert.equal(done.lead.work[0].state,'superseded');
  assert.equal(done.lead.exchanges?.length || 0,0);
});

test('执行交回后换人仍只跑原步骤，保留签署，独立观察不可由自测覆盖',async t=>{
  let n=0;
  const f=await fixture(t,{
    plan:({task})=>task.plan ? {route:'resume',summary:'调整分工',assignments:staffing} : quick,
    implement({task,plan}) {
      if (!n++) throw Object.assign(new Error('需要接口专家'),{needsLead:true});
      assert.deepEqual(task.lead.assignments,staffing);
      assert.deepEqual(plan.steps,quick.steps);
      return candidate;
    },
  });
  const {id}=await f.c.create({...input,requireIndependentQA:true});
  const first=await f.wait(id,'awaiting_approval');
  f.c.approve(id,1);
  const done=await f.wait(id,'pending_acceptance');
  assert.equal(done.delivery.digest,first.delivery.digest);
  assert.equal(done.delivery.approvals.length,1);
  assert.equal(done.delivery.items.find(i=>i.independent).status,'pending');
  assert.equal(n,2);
});

test('自测退回后变更方案必须重新审批，旧命令和索引不能沿用',async t=>{
  let writes=0;
  const f=await fixture(t,{
    plan:({task})=>task.plan ? {...quick,tests:['new-command'],summary:'改为新方案'} : quick,
    implement(){writes++;throw Object.assign(new Error('测试不适用'),{tests:[{command:'check',passed:false}]});},
  });
  const {id}=await f.c.create(input);
  await f.wait(id,'awaiting_approval');
  f.c.approve(id,1);
  const second=await f.wait(id,'awaiting_approval');
  assert.equal(second.planVersion,2);
  assert.equal(second.approvedVersion,null);
  assert.deepEqual(second.plan.tests,['new-command']);
  assert.equal(second.delivery.items.length,1);
  assert.equal(second.delivery.history[0].plan.tests[0],'check');
  assert.throws(()=>f.c.approve(id,1),{status:409});
  assert.equal(writes,1);
});

test('正在执行时补充要求，迟到的结果不能复活旧方案',async t=>{
  const running=Promise.withResolvers(),release=Promise.withResolvers();
  const f=await fixture(t,{
    plan:({task})=>task.plan ? answer('等待新范围') : quick,
    async implement({signal}) {
      running.resolve();
      await release.promise;
      assert.ok(signal.aborted);
      return candidate;
    },
  });
  const {id}=await f.c.create(input);
  const plan=await f.wait(id,'awaiting_approval');
  f.c.approve(id,1);
  await running.promise;
  f.c.replan(id,{revision:plan.lead.revision,note:'暂停实施'});
  release.resolve();
  const current=await f.wait(id,'answered');
  assert.equal(current.candidate,null);
  assert.equal(current.lead.history.at(-1).summary,'等待新范围');
});

test('阻止原地重复派单、未知能力、越权引用和不完整分工，手动流程无改派入口',async t=>{
  const f=await fixture(t,{
    plan:({task})=>task.route==='quick' ? quick : dispatch(job('查询')),
    inspect:()=>({summary:'查证'}),
  });
  const {id}=await f.c.create(input);
  assert.match((await f.wait(id,'blocked')).error,/未取得进展/);
  const old=await f.c.create({...input,title:'手动快速',project:'旧项目',route:'quick'});
  assert.equal((await f.wait(old.id,'awaiting_approval')).lead,undefined);
  assert.throws(()=>f.c.replan(old.id,{revision:1,note:'修改'}),{status:409});
  for (const bad of [job('任意','shell'),job('未知','inspect',['w88']),{...job('工程'),modules:['missing']}]) {
    const broken=await fixture(t,{plan:()=>dispatch(bad)});
    const task=await broken.c.create(input);
    assert.match((await broken.wait(task.id,'blocked')).error,/委托/);
  }
  for (const rows of [[staffing[0]],[...staffing,staffing[0]],[{...staffing[0],moduleId:'outside'}]]) {
    assert.throws(()=>checkAssignments(rows,[['',quick]]),/分工/);
  }
});


async function repo(t) {
  const dir=await realpath(await mkdtemp(join(tmpdir(),'lead-repo-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await git(dir,['init','--quiet']);
  await mkdir(join(dir,'.workbench'));
  await writeFile(join(dir,'.workbench','verify-integration.mjs'),'// synthetic verifier');
  await writeFile(join(dir,'start.txt'),'baseline');
  await git(dir,['add','.']);
  await git(dir,['-c','user.name=Test','-c','user.email=test@example.org','commit','-qm','base']);
  return dir;
}

test('实际 Git 工作树上分段写入，只读复核后统一自测和提交一次，保留原仓',async t=>{
  const workspace=await repo(t);
  const stateDir=await realpath(await mkdtemp(join(tmpdir(),'lead-sdk-')));
  t.after(()=>rm(stateDir,{recursive:true,force:true}));
  const calls=[];
  let tests=0;
  const client={startThread({workingDirectory:dir,sandboxMode}) {
    const number=calls.length;
    calls.push({dir,sandboxMode});
    return {async runStreamed(prompt,{outputSchema}) {
      async function* events() {
        yield {type:'thread.started',thread_id:'turn-'+number};
        let result;
        if (number===0) {
          assert.ok(outputSchema.properties.route.enum.includes('delegate'));
          result=dispatch(job('调查'));
        } else if (number===1) {
          assert.match(prompt,/调查负责人/);
          result={summary:'入口已有假数据'};
        } else if (number===2) {
          assert.match(prompt,/入口已有假数据/);
          result={...quick,assignments:staffing,inputs:['w1'],review:true};
        } else {
          assert.ok(outputSchema.properties.needsLead);
          if (number===3) await writeFile(join(dir,'one.txt'),'first');
          if (number===4) {
            assert.match(prompt,/接口/);
            assert.equal(await readFile(join(dir,'one.txt'),'utf8'),'first');
            await writeFile(join(dir,'two.txt'),'second');
          }
          if (number===5) {
            assert.match(prompt,/只读复核/);
            assert.equal(await git(dir,['diff','--cached','--name-only']),'one.txt\ntwo.txt');
          }
          result={summary:'完成 '+number,needsLead:false};
        }
        yield {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(result)}};
        yield {type:'turn.completed'};
      }
      return {events:events()};
    }};
  }};
  const executor=createExecutor({client,stateDir,selectModel:createTurnSelector({readContext:async()=>({
    models:[{id:'sol-test',family:'sol'}],catalogAvailable:true,quota:{status:'known',remainingPercent:80}})}),
    testCommand:async command=>{tests++;return {command,passed:true};}});
  const c=createController({stateDir,executor,resolveWorkspace});
  t.after(()=>c.close());
  const {id}=await c.create({...input,workspace,model:'sol-test'});
  const wait=async status=>t.waitFor(()=>assert.equal(c.get(id).status,status,c.get(id).error || undefined),{timeout:15000});
  await wait('awaiting_approval');
  c.approve(id,1);
  await wait('delivered');
  const done=c.get(id);
  assert.equal(tests,1);
  assert.deepEqual(calls.map(v=>v.sandboxMode),['read-only','read-only','read-only','workspace-write','workspace-write','read-only']);
  assert.equal(calls[3].dir,calls[4].dir);
  assert.equal(await git(done.worktree,['rev-parse','HEAD^']),done.baseline);
  assert.equal(await git(workspace,['status','--porcelain']),'');
});

function scriptedClient(turns,respond) {
  return {startThread({workingDirectory:dir,sandboxMode}) {
    const n=turns.length;
    turns.push({dir,sandboxMode});
    return {async runStreamed(prompt,{outputSchema}) {
      async function* events() {
        yield {type:'thread.started',thread_id:'coord-'+n};
        const result=await respond(n,dir,prompt,outputSchema);
        yield {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(result)}};
        yield {type:'turn.completed'};
      }
      return {events:events()};
    }};
  }};
}
const select=createTurnSelector({readContext:async()=>({models:[{id:'sol-test',family:'sol'}],
  catalogAvailable:true,quota:{status:'known',remainingPercent:80}})});

test('跨批只向显式输入的负责人提问，答复指出冲突则交回主 Agent，问题不作正式输入',async t=>{
  const workspace=await repo(t),turns=[];
  const client=scriptedClient(turns,(n,dir,prompt,schema)=>{
    if (n===0) return dispatch(job('接口'),job('无关工作'));
    if (n<3) return {summary:/本节点 .*"goal":"接口"/.test(prompt) ? '核过旧接口' : '其他结论'};
    if (n===3) return dispatch(job('消费方','inspect',['w1']));
    if (n===4) {
      assert.ok(schema.required.includes('ask'));
      assert.match(prompt,/w1/);
      assert.doesNotMatch(prompt,/w2|无关工作/);
      return {summary:'新接口是否也允许空值？',issue:'input',ask:'w1'};
    }
    if (n===5) {
      assert.ok(!schema.required.includes('ask'));
      assert.match(prompt,/核过旧接口/);
      assert.doesNotMatch(prompt,/其他结论/);
      assert.match(prompt,/新接口是否也允许空值/);
      return {summary:'新接口未确认',issue:'scope',needsLead:true};
    }
    assert.equal(n,6);
    assert.match(prompt,/新接口未确认/);
    return answer('请先确认接口');
  });
  const f=await fixture(t,stateDir=>createExecutor({client,stateDir,selectModel:select}),{resolveWorkspace});
  const {id}=await f.c.create({...input,workspace,model:'sol-test'});
  const {lead}=await f.wait(id,'answered');
  assert.equal(lead.work[2].state,'returned');
  assert.equal(lead.work[2].issue,'scope');
  assert.equal(lead.exchanges[0].escalated,true);
  assert.equal(lead.work[2].pins.length,1);
  assert.ok(turns.every(turn=>turn.sandboxMode==='read-only'));
});

test('角色能力不足后主 Agent 拆段补指导，后段直询前段只读答疑，仍按原审批统一提交',async t=>{
  const workspace=await repo(t);
  const turns=[],roles=[];
  const rows=[
    {...staffing[0],boundary:'只改入口',handoff:'提供默认值定义',guidance:'先核对入口的空值分支'},
    {...staffing[1],needs:'入口默认值',boundary:'只改接口'},
  ];
  let checked=0;
  async function respond(n,dir,prompt,schema) {
    if (n===0) {
      assert.ok(schema.properties.assignments.items.required.includes('guidance'));
      return {...quick,assignments:[{owner:'端到端开发',moduleId:'',steps:[0,1]}]};
    }
    if (n===1) return {needsLead:true,issue:'capability',summary:'无法同时核对两段的兼容行为，请拆分'};
    if (n===2) {
      assert.match(prompt,/端到端开发/);
      assert.match(prompt,/"issue":"capability"/);
      return {route:'resume',summary:'拆分原步骤',reason:'两段可分别验证',assignments:rows};
    }
    if (n===3) {
      assert.match(prompt,/先核对入口的空值分支/);
      assert.match(prompt,/入口默认值/);
      await writeFile(join(dir,'one.txt'),'first');
      return {summary:'已接入入口'};
    }
    if (n===4) {
      assert.ok(schema.required.includes('ask'));
      assert.match(prompt,/已接入入口/);
      assert.match(prompt,/提供默认值定义/);
      assert.doesNotMatch(prompt,/先核对入口的空值分支/);
      return {summary:'默认值在哪里？',issue:'input',ask:'write-1',needsLead:false};
    }
    if (n===5) {
      assert.ok(!schema.required.includes('ask'));
      assert.match(prompt,/默认值在哪里/);
      assert.equal(await readFile(join(dir,'one.txt'),'utf8'),'first');
      return {summary:'默认值见 one.txt',needsLead:false,issue:'none'};
    }
    assert.equal(n,6);
    assert.match(prompt,/默认值见 one.txt/);
    await writeFile(join(dir,'two.txt'),'second');
    return {summary:'接口使用相同默认值',needsLead:false,issue:'none'};
  }
  const client=scriptedClient(turns,respond);
  const f=await fixture(t,stateDir=>createExecutor({client,stateDir,selectModel(args) {
    roles.push(args.role);return select(args);
  },async testCommand(command,dir) {
    checked++;
    assert.equal(await git(dir,['diff','--cached','--name-only']),'one.txt\ntwo.txt');
    return {command,passed:true};
  }}),{resolveWorkspace});
  const {id}=await f.c.create({...input,workspace,model:'sol-test'});
  const pending=await f.wait(id,'awaiting_approval');
  f.c.approve(id,1);
  await t.waitFor(()=>assert.equal(f.c.get(id).status,'delivered',f.c.get(id).error || undefined),{timeout:15000});
  const task=f.c.get(id);
  assert.deepEqual(roles,['plan','implement','plan','implement','implement','clarify','implement']);
  assert.deepEqual(turns.map(turn=>turn.sandboxMode),['read-only','workspace-write','read-only',
    'workspace-write','workspace-write','read-only','workspace-write']);
  assert.notEqual(turns[1].dir,turns[3].dir);
  assert.ok(turns.slice(3).every(turn=>turn.dir===task.worktree));
  assert.deepEqual(task.plan,pending.plan);
  assert.equal(task.delivery.approvals.length,1);
  assert.equal(task.lead.exchanges[0].from.owner,staffing[1].owner);
  assert.equal(task.lead.exchanges[0].answer,'默认值见 one.txt');
  assert.equal(checked,1);
  assert.equal(await git(task.worktree,['rev-parse','HEAD^']),task.baseline);
});

test('业务分工汇总到工程，拒绝虚构工程或缺失必要候选',()=>{
  const modules=[{id:'app'},{id:'api'}];
  const cross={owner:'业务',objective:'新接口',moduleIds:['app','api'],dependsOnContract:true};
  const local={owner:'交互',objective:'提示',moduleIds:['app'],dependsOnContract:false};
  const lines=groupWorkspaceWork([cross,local],modules);
  assert.deepEqual(lines.map(l=>l.contributors.length),[2,1]);
  assert.throws(()=>groupWorkspaceWork([local],modules),/候选/);
  assert.throws(()=>groupWorkspaceWork([{...cross,moduleIds:['other']}],modules),/绑定/);
});

test('多工程自动任务先查证再按业务拆分，局部退回保留成功候选及独立验收',async t=>{
  const modules=[{id:'app',path:await repo(t)},{id:'api',path:await repo(t)}];
  const files=new Map(),built=[];
  let checked=0,asked=false;
  const capabilityId='workspace.integration';
  const executor={
    selectWorkspaceAction({task}) {
      return !task.lead.work.length ? {mode:'delegate',summary:'先查调用链',jobs:[{...job('调用链'),modules:['app','api']}]} :
        {mode:'build',summary:'开发新能力',capabilityId};
    },
    inspect:()=>({summary:'需调整两个工程'}),
    proposeWorkspace:({task})=>({summary:'按业务划分',capabilityId,acceptance:['交接可验证'],
      work:[{owner:'导出',objective:'打通接口',moduleIds:['app','api'],dependsOnContract:true,handoff:'提供导出状态'},
        {owner:'交互',objective:'增加提示',moduleIds:['app'],dependsOnContract:false,needs:'导出状态码'}],
      lines:task.multi.modules.map(m=>({moduleId:m.id,owner:m.id,objective:'旧流程',dependsOnContract:true}))}),
    clarify({task,peer,question,from}) {
      assert.equal(task.moduleId,'api');
      assert.equal(peer.id,'line-api');
      assert.equal(from.moduleId,'app');
      assert.equal(question,'失败码在哪里定义？');
      return {summary:'见服务端错误表'};
    },
    plan({task,leadTurn,contributors,discussion}) {
      if (leadTurn && task.multi.phase==='team_review') return {route:'resume',summary:'保留原组队提案'};
      if (leadTurn && task.multi.lines.some(l=>l.repairBase)) return {route:'resume',summary:'按验收退回范围补方案'};
      if (leadTurn) return {route:'revise',summary:'只修订客户端方案',modules:['app']};
      if (contributors && task.moduleId==='app') {
        assert.equal(contributors.length,2);
        if (!asked) {
          assert.equal(discussion.peers[0].handoff,'提供导出状态');
          if (!discussion.exchange) return {ask:'line-api',issue:'input',summary:'失败码在哪里定义？'};
          assert.equal(discussion.exchange.answer,'见服务端错误表');
          asked=true;
        }
      }
      return {summary:'实施',steps:['接入'],tests:['check']};
    },
    implement({task}) {
      built.push(task.moduleId);
      if (task.moduleId==='app' && built.filter(x=>x==='app').length===1) throw Object.assign(new Error('客户端需要调整'),{needsLead:true});
      return task.moduleId==='api' && checked ? {...candidate,commit:'c'.repeat(40)} : candidate;
    },
    reviewIntegration:()=>({summary:'一致',assessment:'consistent',findings:[]}),
  };
  const documents={
    writeWorkspaceFile:async ({taskId,kind,version,body})=>{
      const doc={kind,version,body,ref:kind,digest:'fixed'};
      files.set([taskId,kind,version].join('/'),doc);
      return doc;
    },
    readWorkspaceFile:async ({taskId,kind,version})=>files.get([taskId,kind,version].join('/')),
  };
  const capabilities={listCapabilities:async()=>[],publishCapability:async()=>{},
    verifyIntegration:async({lines})=>{
      checked++;
      assert.ok(lines.every(l=>l.candidate));
      if (checked===1) throw Object.assign(new Error('接口验收退回'),{result:{status:'failed',runId:'first-run',
        affectedModules:['api'],checks:[{passed:false,detail:'缺少字段'}]}});
      return {status:'passed',runId:'synthetic',manifest:[],checks:[{passed:true}]};
    }};
  const f=await fixture(t,executor,{multiServices:{documents,capabilities},resolveWorkspace});
  const base=await f.c.create({route:'multi',project:'服务',title:'登记',modules,description:'测试',capabilityId});
  assert.equal((await f.wait(base.id,'awaiting_approval')).lead,undefined);
  const {id}=await f.c.create({route:'auto',workspaceId:base.multi.workspaceId,description:'导出'});
  const team=await f.wait(id,'awaiting_approval');
  assert.equal(team.lead.work[0].summary,'需调整两个工程');
  assert.equal(team.multi.lines.length,2);
  f.c.replan(id,{revision:team.lead.revision,note:'确认两边都要改吗'});
  const stillWaiting=await f.wait(id,'awaiting_approval');
  assert.equal(stillWaiting.multi.phase,'team_review');
  assert.equal(stillWaiting.planVersion,team.planVersion);
  assert.ok(stillWaiting.multi.lines.every(l=>!l.plan));
  f.c.approve(id,team.planVersion);
  const plan=await f.wait(id,'awaiting_approval');
  assert.equal(asked,true);
  assert.equal(plan.lead.exchanges[0].from.moduleId,'app');
  assert.ok(plan.multi.lines.every(l=>l.plan && !Object.hasOwn(l.plan,'ask')));
  f.c.approve(id,plan.planVersion);
  const updated=await f.wait(id,'awaiting_approval');
  assert.equal(updated.planVersion,plan.planVersion+1);
  assert.equal(updated.multi.lines.find(l=>l.moduleId==='api').candidate.commit,candidate.commit);
  assert.equal(checked,0);
  f.c.approve(id,updated.planVersion);
  const repair=await f.wait(id,'awaiting_approval');
  assert.equal(repair.multi.lines.find(l=>l.moduleId==='api').repairBase.commit,candidate.commit);
  assert.equal(repair.multi.lines.find(l=>l.moduleId==='app').candidate.commit,candidate.commit);
  assert.ok(repair.lead.history.some(h=>h.kind==='qa'));
  assert.equal(checked,1);
  f.c.approve(id,repair.planVersion);
  await f.wait(id,'delivered');
  assert.deepEqual(built.sort(),['api','api','app','app']);
  assert.equal(checked,2);
});


test('需求先于设计，换版只淘汰显式依赖的结论，旧审批不得继续实施',async t=>{
  const decisions=[
    dispatch(job('需求','product'),job('无关调查')),
    dispatch(job('交互','design',['w1'])), quick,
    dispatch(job('新版需求','product',['w1'])),{route:'resume',summary:'尝试沿用旧方案'},
  ];
  const artifact=({version})=>({summary:'产物',ref:'输入'+version,digest:'d'+version,version});
  const f=await fixture(t,{
    plan:()=>decisions.shift(),product:artifact,inspect:()=>({summary:'仍有效'}),
    design:args=>({...artifact(args),parts:[{id:'empty',digest:'e'},{id:'busy',digest:'b'}]}),
  });
  const {id}=await f.c.create(input);
  const approveWork=async jobId=>{
    const r=await f.wait(id,'awaiting_approval');
    f.c.confirmWork(id,{revision:r.lead.revision,jobId});
  };
  await approveWork('w1');
  await approveWork('w3');
  const first=await f.wait(id,'awaiting_approval');
  assert.deepEqual(first.plan.inputs.map(i=>i.id),['w1','w3']);
  f.c.replan(id,{revision:first.lead.revision,note:'调整已确认的需求'});
  await approveWork('w4');
  const task=await f.wait(id,'blocked');
  assert.match(task.error,/产物有变化|尚未完成/);
  assert.deepEqual(task.lead.work.map(j=>j.state),['superseded','done','superseded','done']);
  assert.throws(()=>f.c.approve(id,first.planVersion),{status:409});
});

test('先确认新版需求时，同批引用旧版的待审设计失效，不能进入实施方案',async t=>{
  const decisions=[
    dispatch(job('需求','product')),
    dispatch(job('调整需求','product',['w1']),job('交互','design',['w1'])), quick,
  ];
  const product=({version})=>({summary:'需求',ref:'需求'+version,digest:'p'+version,version});
  const f=await fixture(t,{
    plan:()=>decisions.shift(),product,
    design:({version})=>({summary:'交互',ref:'交互稿',digest:'d1',version,parts:[{id:'form',digest:'f'}]}),
  });
  const {id}=await f.c.create(input);
  const confirm=jobId=>f.c.confirmWork(id,{revision:f.c.get(id).lead.revision,jobId});
  await f.wait(id,'awaiting_approval');
  confirm('w1');
  const batch=await f.wait(id,'awaiting_approval');
  assert.deepEqual(batch.lead.work.map(j=>j.state),['done','review','review']);
  confirm('w2');
  assert.deepEqual(f.c.get(id).lead.work.map(j=>j.state),['superseded','done','superseded']);
  assert.throws(()=>confirm('w3'),{status:409});
  const next=await f.wait(id,'awaiting_approval');
  assert.deepEqual(next.plan.inputs.map(i=>i.id),['w2']);
});

test('某个协作者中断，重启和重试仅运行失败的委托',async t=>{
  const seen=[];
  const f=await fixture(t,{
    plan:({task})=>task.lead.work.length ? answer('完成') : dispatch(job('a'),job('b')),
    inspect({job}){
      seen.push(job.goal);
      if (job.goal==='b' && job.version===1) throw new Error('临时阻塞');
      return {summary:'通过'};
    },
  });
  const {id}=await f.c.create(input);
  await f.wait(id,'blocked');
  await f.reboot();
  f.c.retry(id);
  const task=await f.wait(id,'answered');
  assert.deepEqual(seen.sort(),['a','b','b']);
  assert.equal(task.lead.work[0].version,1);
});

test('执行者多次交回同一问题时只保留阻塞，不无限重做',async t=>{
  let runs=0;
  const f=await fixture(t,{
    plan:({task})=>task.plan ? {route:'resume',summary:'继续原步骤'} : quick,
    implement(){runs++;throw Object.assign(new Error('缺少前置条件'),{needsLead:true});},
  });
  const {id}=await f.c.create(input);
  await f.wait(id,'awaiting_approval');
  f.c.approve(id,1);
  const blocked=await f.wait(id,'blocked');
  assert.match(blocked.error,/未取得进展/);
  assert.equal(runs,2);
});

test('对同一能力问题反复改写指导有上限，用户给新线索后可继续',async t=>{
  let turns=0;
  const f=await fixture(t,{
    plan({task:{lead}}) {
      if (lead.work.at(-1)?.state==='done') return answer('已解决');
      return dispatch({...job('入口'),guidance:'方法 '+(++turns)});
    },
    inspect({task:{lead}}) {
      return lead.history.some(h=>h.kind==='user') ? {summary:'已找到'} :
        {summary:'尚不能识别入口 '+turns,issue:'capability',needsLead:true};
    },
  });
  const {id}=await f.c.create(input);
  const stalled=await f.wait(id,'blocked');
  assert.match(stalled.error,/多次调整/);
  assert.equal(stalled.lead.work.length,4);
  f.c.replan(id,{revision:stalled.lead.revision,note:'从导出菜单查入口'});
  const done=await f.wait(id,'answered');
  assert.equal(done.lead.work.at(-1).summary,'已找到');
});
