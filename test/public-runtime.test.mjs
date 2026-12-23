import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { openTasks } from '../src/adapters/sqlite/tasks.mjs';
import { createController } from '../controller.mjs';
import { startServer } from '../server.mjs';
import { checkRoute, supportedTools } from '../src/app/capabilities.mjs';
import { contractFor, withProposal } from '../delivery/contract.mjs';
import { validateChecks } from '../src/contracts/verifier.mjs';
import { deviceInstalled } from '../src/app/optional.mjs';
import { publicEnv } from '../scripts/oss.mjs';
import { readRequirement, saveRequirement } from '../p2/docspace.mjs';
import { readWorkspaceFile, writeWorkspaceFile } from '../p4/documents.mjs';

test('本地 Markdown 支持标准团队，独立真机交接仍需原生文档和设备接入', () => {
  const ready = {codex:true,git:true,documents:'Markdown',design:true,deviceInstalled:false};
  const tools = supportedTools(ready,true);
  assert.deepEqual(tools,['Codex','Git','Markdown','OpenPencil']);
  checkRoute(ready,'standard');
  assert.throws(()=>checkRoute(ready,'auto',true),/真机交接/);
  assert.throws(()=>checkRoute({...ready,documents:null},'multi'),/文档/);
  assert.throws(()=>checkRoute({...ready,git:false},'quick'),/Git/);
  assert.throws(()=>checkRoute({...ready,codex:false},'quick'),/Codex/);
  const delivery = contractFor({route:'auto',title:'变更',description:'变更'}, {}, tools);
  const decision = {route:'standard',reason:'需要设计',modules:tools,observations:[]};
  assert.deepEqual(withProposal({delivery}, decision).modules,tools);
  assert.throws(()=>withProposal({delivery}, {...decision,modules:['Docspace']}),/工具/);
});

test('无设计或设备接入时仍可启动空项目墙，缺少必需工具时拒绝建单', async t => {
  const stateDir = await mkdtemp(join(tmpdir(),'workbench-public-'));
  const previous = {...process.env};
  let server;
  t.after(async () => {
    await server?.close();
    for (const name of ['MULTIAGENTER_DOCUMENTS','MULTIAGENTER_OPENPENCIL','MULTIAGENTER_CODEX_PATH']) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await rm(stateDir,{recursive:true,force:true});
  });
  process.env.MULTIAGENTER_DOCUMENTS = 'markdown';
  process.env.MULTIAGENTER_OPENPENCIL = join(stateDir,'missing');
  server = await startServer({port:0,stateDir});
  const get = async path => (await fetch(server.url + path)).json();
  const post = (route) => fetch(server.url+'/api/tasks',{method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({route,workspace:stateDir,project:'demo',title:'demo',description:'demo'})});
  assert.match(await (await fetch(server.url)).text(),/delivery-route/);
  const options = await get('/api/delivery/options');
  assert.equal(options.android,null);
  assert.deepEqual(options.tools,['Codex','Git','Markdown']);
  assert.equal(options.routes.quick.available,true);
  assert.equal(options.routes.multi.available,true);
  assert.equal(options.routes.standard.available,false);
  assert.match(options.routes.standard.reason,/OpenPencil/);
  assert.equal((await get('/api/workspaces')).drivers[0].id,'workspace.integration');
  if (!deviceInstalled) {
    assert.equal(options.deviceInstalled,false);
    assert.equal((await post('android-qa')).status,503);
  }
  const standard = await post('standard');
  assert.equal(standard.status,503);
  assert.match((await standard.json()).error,/OpenPencil/);
  process.env.MULTIAGENTER_CODEX_PATH = join(stateDir,'missing');
  assert.equal((await post('quick')).status,503);
  assert.equal((await get('/api/delivery/options')).routes.quick.available,false);
  assert.deepEqual((await get('/api/tasks')).tasks,[]);
});

test('公开环境隔离用户配置，诊断拒绝错误的工具版本和缺失的显式文档后端',async t=>{
  const home = await mkdtemp(join(tmpdir(),'doctor-test-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const fake = join(home,'cli');
  await writeFile(fake,'#!/bin/sh\necho incompatible-example\n',{mode:0o700});
  const env = publicEnv(home);
  assert.equal(env.HOME,home);
  assert.equal(env.CODEX_HOME,join(home,'.codex'));
  assert.equal(env.OPENAI_API_KEY,undefined);
  const result = spawnSync(process.execPath,['scripts/doctor.mjs','--json'],{encoding:'utf8',env:{
    ...env,MULTIAGENTER_DOCUMENTS:'docspace',MULTIAGENTER_CODEX_PATH:fake,
    MULTIAGENTER_OPENPENCIL:fake,MULTIAGENTER_DESIGN_FONT:fake,
  }});
  assert.equal(result.status,1);
  assert.doesNotMatch(result.stdout,/incompatible-example/);
  const {checks} = JSON.parse(result.stdout);
  for (const name of ['Codex CLI','文档','OpenPencil']) assert.equal(checks.find(c=>c.name===name).ok,false);
  assert.equal(checks.find(c=>c.name==='文档').required,true);
});

test('标准和多仓文档固定后端，格式标识丢失时禁止改用另一套工具',async t=>{
  const stateDir = await mkdtemp(join(tmpdir(),'backend-test-'));
  const original = process.env.MULTIAGENTER_DOCUMENTS;
  t.after(async()=>{
    if (original===undefined) delete process.env.MULTIAGENTER_DOCUMENTS;
    else process.env.MULTIAGENTER_DOCUMENTS=original;
    await rm(stateDir,{recursive:true,force:true});
  });
  process.env.MULTIAGENTER_DOCUMENTS='markdown';
  const input = {stateDir,taskId:'project',title:'内容',body:'正文',version:1};
  const brief = {...input,kind:'brief'};
  const docs = [await saveRequirement(input),await writeWorkspaceFile(brief)];
  process.env.MULTIAGENTER_DOCUMENTS='docspace';
  assert.equal((await readWorkspaceFile(brief)).tool,'Markdown');
  assert.equal((await readRequirement(input)).tool,'Markdown');
  for (const doc of docs) await rm(join(doc.workspace,'.docspace','markdown-v1'));
  await assert.rejects(readRequirement(input),/文档后端/);
  await assert.rejects(readWorkspaceFile({...brief,run:()=>assert.fail()}),/文档后端/);
  await assert.rejects(writeWorkspaceFile({...brief,version:2}),/文档后端/);
});

test('版本化验收检查不接受空结果、重复标识、非布尔、错误归责和外部结论', () => {
  const modules = [{id:'client'},{id:'service'}];
  const check = {id:'api',passed:false,detail:'版本不一致',affectedModules:['service']};
  assert.throws(()=>validateChecks({schemaVersion:'workspace.integration/v2',checks:[check]},modules),/输出版本/);
  assert.deepEqual(validateChecks({schemaVersion:'workspace.integration/v1',checks:[check]},modules),[check]);
  assert.throws(()=>validateChecks({checks:[check,{...check,id:' api '}]},modules),/唯一/);
  for (const checks of [[], [check,check], [{...check,passed:'true'}],[{...check,detail:' '}],
    [{...check,passed:true}], [{...check,affectedModules:['outside']}], [{...check,affectedModules:['client','client']}]]) {
    assert.throws(()=>validateChecks({checks},modules));
  }
  assert.deepEqual(validateChecks({status:'passed',checks:[{...check,extra:'ignored'}]},modules),[check]);
});

test('移除旧驱动后仍可查看历史回执，禁止审批、复验或重试改变原记录', async t => {
  const stateDir = await mkdtemp(join(tmpdir(),'workbench-history-'));
  const store = openTasks(stateDir);
  const multi = {mode:'reuse',capabilityId:'legacy.check',revision:1,phase:'team_review',
    workspaceName:'旧工作区',modules:[{id:'client'},{id:'service'}],history:[],lines:[],next:'integrate',
    qa:{runId:'original',status:'failed',checks:[{id:'compatibility',passed:false,detail:'不兼容'}]}};
  for (const status of ['awaiting_approval','blocked','queued','implementing']) {
    store.upsert.run(status,JSON.stringify({id:status,route:'multi',status,multi,planVersion:1,
      ...(status==='blocked'?{executionStop:{previousStatus:'queued'}}:{})}));
  }
  store.upsert.run('old-device',JSON.stringify({id:'old-device',route:'quick',status:'queued',
    androidHandoff:{projectId:'demo'},approvedVersion:null}));
  store.close();
  const controller = createController({stateDir,executor:{}});
  t.after(async () => { await controller.close(); await rm(stateDir,{recursive:true,force:true}); });
  const before = controller.list();
  assert.equal(before.length,5);
  assert.equal(controller.get('implementing').status,'implementing');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(controller.get('blocked').delivery.items[0].status,'failed');
  assert.throws(()=>controller.approve('awaiting_approval',1),{status:503});
  assert.throws(()=>controller.retestIntegration('blocked','original'),{status:503});
  assert.throws(()=>controller.retry('blocked'),{status:503});
  assert.equal(controller.stopAll().affected,0);
  assert.deepEqual(controller.list(),before);
});

test('与 npm start 相同的入口在独立状态目录启动、提供项目墙并正常停止', {timeout:15000}, async t => {
  const stateDir = await mkdtemp(join(tmpdir(),'workbench-start-'));
  const child = spawn(process.execPath,['scripts/release-p1.mjs','start'],{
    cwd:new URL('../',import.meta.url), stdio:['ignore','pipe','inherit'],
    env:{...process.env,PORT:'0',MULTIAGENTER_STATE_DIR:stateDir,MULTIAGENTER_INTEGRATIONS:'off'},
  });
  const exited = once(child,'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(stateDir,{recursive:true,force:true});
  });
  const output = createInterface({input:child.stdout});
  const [line] = await Promise.race([once(output,'line',{signal:t.signal}),exited]);
  const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url,line);
  assert.match(await (await fetch(url)).text(),/delivery-route/);
  assert.deepEqual((await (await fetch(url+'/api/tasks')).json()).tasks,[]);
  child.kill('SIGTERM');
  assert.deepEqual(await exited,[0,null]);
});
