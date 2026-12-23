import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { publicationPolicy, modelJournal, createTurnSelector } from '../agents/task-models.mjs';
import { startServer } from '../server.mjs';

const sol = 'gpt-6.2-sol', astra = 'gpt-6.2-astra';
const context = percent => ({checkedAt:new Date().toISOString(),catalogAvailable:true,
  models:[{id:astra,family:'astra'},{id:sol,family:'sol'}],quota:{
    status:percent === null ? 'unknown' : percent === 0 ? 'exhausted' : 'known',remainingPercent:percent,windows:[],
  }});

test('发布表单优先于直接指令；比较、条件与否定不会固定模型', () => {
  for (const instruction of ['本次使用 Astra', '修复筛选。请用 Astra 编写。', '模型指定为 Astra', '这次主模型用 Astra']) {
    assert.equal(publicationPolicy(null,'修复问题',instruction).requestedModel,'astra');
  }
  assert.deepEqual(publicationPolicy(sol,'本次使用 Astra',''),{requestedModel:sol,source:'field'});
  assert.equal(publicationPolicy('', '', '模型: gpt-6.2-sol.').requestedModel,sol);
  assert.equal(publicationPolicy(null, '', '不用 Astra，请用 Sol').requestedModel,'sol');
  for (const brief of ['实现 Astra/Sol 的选择框','请不要使用 Astra','如果额度充足，用 Astra。','用 Sol 或 Astra','示例：用 Astra']) {
    assert.equal(publicationPolicy(null, '任务', brief).requestedModel,null,brief);
  }
  assert.throws(()=>publicationPolicy(null,'用Sol','请用 Astra'),/多个模型/);
  assert.throws(()=>publicationPolicy({},'', ''),/标识无效/);
});

test('跨仓两线共享主任务选模记录，每个 SDK 调用分别核验额度',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const journal=modelJournal(db);
  let percent=88,reads=0;
  const select=createTurnSelector({journal,readContext:async()=>{reads++;return context(percent);}});
  const task={id:'p4',modelPolicy:publicationPolicy('','','')};
  const lead=await select({task,role:'proposeWorkspace'});
  assert.equal(lead.model,astra);
  lead.onThread('team-thread');
  lead.recommend({model:astra,reason:'两仓接口设计涉及并行兼容判断'});
  const [a,b]=await Promise.all(['workbench','testmanager'].map(async (moduleId,index)=>{
    const turn=await select({task:{...task,id:'p4-'+moduleId,parentTaskId:'p4',moduleId},role:'plan'});
    turn.onThread('repo-'+index);
    return turn;
  }));
  assert.equal(a.model,astra);assert.equal(b.model,astra);
  percent=15;
  const qa=await select({task,role:'reviewIntegration'});
  assert.equal(qa.model,sol);
  qa.onThread('qa-thread');
  assert.deepEqual(journal.project(task).modelRuns.map(r=>r.source),['quota','lead','lead','quota']);
  assert.equal(journal.project(task).modelRuns[1].moduleId,'workbench');
  assert.equal(reads,4);
  percent=0;
  await assert.rejects(select({task:{...task,modelPolicy:{requestedModel:astra}},role:'plan'}),/额度.*用尽/);
  assert.equal(journal.project(task).modelRuns.length,4);
});

test('SDK 首轮选路和选模，重启后额度用尽不启动实施，恢复时沿用审批，手选型号优先',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'multiagenter-model-e2e-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const git=promisify(execFile);
  const workspace=join(dir,'source');
  await git('git',['init','--quiet',workspace]);
  await git('git',['-C',workspace,'-c','user.name=Test','-c','user.email=local@example.org','commit','--allow-empty','-qm','base']);
  const stateDir=join(dir,'state');
  const calls=[];
  let remaining=70;
  const sdkClient={startThread(options) {
    calls.push(options.model);
    return {async runStreamed(prompt,{outputSchema}) {
      const proposed={summary:'准备修改',steps:['更新一个文件'],tests:['true']};
      if (outputSchema.properties.route) {
        assert.match(prompt,/已固定条目/);
        Object.assign(proposed,{route:'quick',reason:'只更新文件',modules:['Codex','Git'],roles:[],
          observations:[{method:'self',title:'检查文件',testIndex:0}]});
      }
      const number=calls.length;
      if (outputSchema.properties.modelRecommendation) {
        assert.match(prompt,/后续阶段选模/);
        proposed.modelRecommendation={model:sol,reason:'局部编辑使用 Sol'};
      }
      if(options.sandboxMode==='workspace-write') await writeFile(join(options.workingDirectory,'delivered.txt'),'done\n');
      async function* events() {
        yield {type:'thread.started',thread_id:'sdk-'+number};
        yield {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(proposed)}};
        yield {type:'turn.completed',usage:{input_tokens:300,cached_input_tokens:200,output_tokens:20}};
      }
      return {events:events()};
    }};
  }};
  let server;
  async function boot(){
    server=await startServer({stateDir,port:0,sdkClient,readModelContext:async()=>context(remaining)});
  }
  async function send(path,data) {
    const res=await fetch(server.url+path,data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:{});
    const result=await res.json();assert.ok(res.ok,JSON.stringify(result));return result;
  }
  async function waitTask(id,state) {
    for(let n=0;n<200;n++){
      const task=(await send('/api/tasks')).tasks.find(x=>x.id===id);
      if(task?.status===state)return task;
      if(task?.status==='blocked') assert.fail(task.error);
      await delay(20);
    }
    assert.fail(state);
  }
  const publish=async(description,model)=>(await send('/api/tasks',{project:'Test',title:'更新文件',description,workspace,model})).task;
  await boot();
  t.after(async()=>{await server.close();});
  const first=(await send('/api/tasks',{route:'auto',description:'普通需求',workspace})).task;
  const plan=await waitTask(first.id,'awaiting_approval');
  assert.equal(plan.delivery.requestedRoute,'auto');
  assert.equal(plan.route,'quick');
  assert.equal(plan.modelRecommendation.model,sol);
  assert.deepEqual(plan.modelRuns.map(({model,threadId})=>[model,threadId]),[[astra,'sdk-1']]);
  assert.deepEqual(plan.modelRuns[0].usage,{input_tokens:300,cached_input_tokens:200,output_tokens:20});
  await server.close();await boot();
  remaining=0;
  await send('/api/tasks/'+first.id+'/approve',{planVersion:plan.planVersion});
  const blocked=await waitTask(first.id,'blocked');
  assert.match(blocked.error,/额度.*用尽/);
  assert.equal(blocked.delivery.approvals[0].digest,plan.delivery.digest);
  assert.deepEqual(calls,[astra]);
  remaining=70;
  await send('/api/tasks/'+first.id+'/retry',{});
  const delivered=await waitTask(first.id,'delivered');
  assert.equal(delivered.delivery.items[0].status,'passed');
  assert.deepEqual(delivered.modelRuns.map(({model,source})=>[model,source]),[[astra,'quota'],[sol,'lead']]);
  remaining=12;
  const second=await publish('本次使用 Astra 做规划');
  const pinned=await waitTask(second.id,'awaiting_approval');
  assert.equal(pinned.modelRuns[0].source,'user');
  assert.equal(pinned.modelRecommendation,undefined);
  assert.deepEqual(calls,[astra,sol,astra]);
});
