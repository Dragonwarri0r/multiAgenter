import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Codex } from '@openai/codex-sdk';
import { createController } from '../controller.mjs';
import { createExecutor, resolveWorkspace } from '../executor.mjs';
import { startServer } from '../server.mjs';

const command = promisify(execFile);
const mockRepo = workspace => ({workspace, baseline:'a'.repeat(40)});
const input = {project:'停止控制', workspace:'/repo', title:'停止规划', description:'从项目墙中断该次执行'};
const plan = {summary:'完成', steps:['编写说明'], tests:['true']};
const conflict = error => error.status === 409;

async function request(url, path, data) {
  const result = await fetch(url+path, data === undefined ? {} : {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(data),
  });
  return {status:result.status, data:await result.json()};
}

test('HTTP 停止通过真实 Codex SDK 终止子进程，持久阻止排队及新建，恢复后逐卡重试', async t => {
  const root=await mkdtemp(join(tmpdir(),'delivery-stop-sdk-'));
  // The real SDK spawns this local CLI double. It never contacts a model service.
  const child=join(root,'offline-codex'), killed=join(root,'exited');
  await writeFile(child, [
    '#!/usr/bin/env node',
    "const fs=require('node:fs');",
    "process.on('SIGTERM',()=>{fs.writeFileSync("+JSON.stringify(killed)+",JSON.stringify({pid:process.pid,signal:'SIGTERM'}));process.exit(0);});",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'offline-thread'}));",
    'setInterval(()=>{},1000);',
  ].join('\n'),{mode:0o700});
  const workspace=join(root,'source');
  await command('git',['init','--quiet',workspace]);
  await writeFile(join(workspace,'README.md'),'Synthetic project');
  await command('git',['-C',workspace,'add','README.md']);
  await command('git',['-C',workspace,'-c','user.name=Test','-c','user.email=test@local','commit','--quiet','-m','fixture']);
  const stateDir=join(root,'state'), sdk=new Codex({codexPathOverride:child});
  const executor=createExecutor({stateDir,client:sdk,selectModel:async()=>({model:'offline-test',choices:[],onThread(){}})});
  let server=await startServer({port:0,stateDir,executor,resolveWorkspace});
  t.after(async()=>{ await server?.close(); await rm(root,{recursive:true,force:true}); });
  const task={...input,workspace};
  const active=(await request(server.url,'/api/tasks',task)).data.task;
  const queued=(await request(server.url,'/api/tasks',{...task,title:'排队需求'})).data.task;
  await t.waitFor(async()=>assert.equal((await request(server.url,'/api/tasks')).data.tasks.find(row=>row.id===active.id).planThreadId,'offline-thread'));
  const stopped=(await request(server.url,'/api/execution/stop',{})).data.execution;
  assert.equal(stopped.paused,true);
  assert.equal(stopped.affected,2);
  assert.equal((await request(server.url,'/api/execution/stop',{})).data.execution.stoppedAt,stopped.stoppedAt);
  await t.waitFor(async()=>{
    const receipt=JSON.parse(await readFile(killed,'utf8'));
    assert.equal(receipt.signal,'SIGTERM');
    assert.throws(()=>process.kill(receipt.pid,0),{code:'ESRCH'});
  });
  await t.waitFor(async()=>assert.equal((await request(server.url,'/api/execution')).data.execution.stopping,false));
  const snapshot=(await request(server.url,'/api/tasks')).data;
  assert.equal(snapshot.execution.paused,true);
  assert.ok(snapshot.tasks.every(row=>row.status==='blocked'));
  assert.equal(snapshot.tasks.find(row=>row.id===queued.id).attempt,0);
  assert.equal((await request(server.url,'/api/tasks',task)).status,409);
  assert.equal((await request(server.url,'/api/tasks/'+active.id+'/retry',{})).status,409);
  await server.close(); server=null;
  const resumed=[];
  server=await startServer({port:0,stateDir,resolveWorkspace,executor:{async plan({task}){resumed.push(task.id);return plan;}}});
  assert.equal((await request(server.url,'/api/execution')).data.execution.stoppedAt,stopped.stoppedAt);
  assert.equal((await request(server.url,'/api/execution/resume',{})).data.execution.paused,false);
  assert.deepEqual(resumed,[]);
  await request(server.url,'/api/tasks/'+queued.id+'/retry',{});
  await t.waitFor(()=>assert.deepEqual(resumed,[queued.id]));
  assert.equal((await request(server.url,'/api/tasks')).data.tasks.find(row=>row.id===active.id).status,'blocked');
});

test('等待旧执行退出期间禁止恢复，忽略迟到的方案和提交',async t=>{
  const root=await mkdtemp(join(tmpdir(),'delivery-stop-late-'));
  const delayed=Promise.withResolvers(), started=Promise.withResolvers(), resolving=Promise.withResolvers();
  const createBeforeStop=Promise.withResolvers();
  const controller=createController({stateDir:root,resolveWorkspace:async path=>{
    if (path==='/slow') {resolving.resolve(); await createBeforeStop.promise;}
    return mockRepo(path);
  },executor:{async plan({signal}) {started.resolve(signal);await delayed.promise;return plan;}}});
  t.after(async()=>{delayed.resolve();createBeforeStop.resolve();await controller.close();await rm(root,{recursive:true,force:true});});
  const row=await controller.create(input), signal=await started.promise;
  const staleSubmission=controller.create({...input,workspace:'/slow'});
  await resolving.promise;
  controller.stopAll();
  assert.equal(signal.aborted,true);
  assert.throws(()=>controller.resumeExecution(),conflict);
  delayed.resolve();
  await t.waitFor(()=>assert.equal(controller.executionState().stopping,false));
  controller.resumeExecution();
  createBeforeStop.resolve();
  await assert.rejects(staleSubmission,conflict);
  assert.equal(controller.list().length,1);
  assert.equal(controller.get(row.id).plan,null);
  assert.equal(controller.get(row.id).status,'blocked');
});
