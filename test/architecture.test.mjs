import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { git } from '../adapters/git.mjs';
import { createController } from '../controller.mjs';
import { resolveWorkspace } from '../executor.mjs';
import { checkDataIndex, initData } from '../scripts/data.mjs';
import { installHook } from '../scripts/hooks.mjs';
import { checkIndex, exportSource } from '../scripts/oss.mjs';
import { openTasks } from '../src/adapters/sqlite/tasks.mjs';
import { assertBusinessDirectory, assertStateDirectory } from '../src/adapters/storage-boundary.mjs';
import { bootstrapVersion, checkBootstrapTests, dataMarker, deliveryFormat, manifest } from '../src/contracts/repository-policy.mjs';

const commit=dir=>git(dir,['-c','user.name=Test','-c','user.email=test@localhost','commit','-qm','fixture']);
const exec=promisify(execFile);
async function fixture(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'architecture-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo=join(root,'framework'),state=join(root,'state'),data=join(root,'archive');
  await exportSource(repo);
  await git(repo,['init','--quiet','-b','main']);
  await git(repo,['add','.']);
  await commit(repo);
  return {root,repo,state,data};
}

test('公开运行层不能反向调用归档和发布脚本，核心规则不依赖宿主适配器',async ()=>{
  const base=new URL('../',import.meta.url);
  const files=JSON.parse(await readFile(new URL(manifest,base)));
  for (const file of files.filter(p=>/\.m?js$/.test(p) && !/^(test|scripts)\//.test(p))) {
    const code=await readFile(new URL(file,base),'utf8');
    for (const [,spec] of code.matchAll(/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      if (!spec.startsWith('.')) continue;
      const path=new URL(spec,new URL(file,base)).href.slice(base.href.length);
      assert.doesNotMatch(path,/^scripts\//,file);
      if (/^src\/(?:core|contracts)\//.test(file)) assert.match(path,/^src\/(?:core|contracts)\//,file);
    }
    assert.doesNotMatch(code,/\b(?:snapshotData|initData|checkDataIndex)\s*\(/,file);
  }
});

test('状态、导入、源码导出和 Git 绑定拒绝数据仓、历史仓及其别名',async t=>{
  const {root,repo,state,data}=await fixture(t);
  await initData(data,repo);
  const alias=join(root,'other');
  await symlink(data,alias);
  assert.throws(()=>openTasks(join(alias,'missing','state')),/数据仓/);
  assert.throws(()=>assertBusinessDirectory(alias),/数据仓/);
  assert.throws(()=>assertBusinessDirectory(join(repo,'src')),/自举/);
  assert.throws(()=>openTasks(join(repo,'docs','example')),/运行状态/);
  assert.throws(()=>assertStateDirectory(join(repo,'.git','state')),/Git 元数据/);
  await assert.rejects(exportSource(join(data,'release')),/数据仓/);
  await mkdir(state);
  await symlink(join(repo,'README.md'),join(state,'tasks.sqlite'));
  assert.throws(()=>openTasks(state),/独立普通文件/);
  await assert.rejects(realpath(join(state,'instance.sqlite')),{code:'ENOENT'});
  await assert.rejects(realpath(join(data,'missing')),{code:'ENOENT'});
  await git(data,['add','.']);
  await commit(data);
  await assert.rejects(resolveWorkspace(alias),/数据仓/);
  await rm(join(data,dataMarker));
  await assert.rejects(resolveWorkspace(data),/数据仓提交/);
  await git(data,['add','-u']);
  await commit(data);
  await assert.rejects(resolveWorkspace(data),/数据仓提交/);
  await mkdir(join(data,'.multiagenter/split'),{recursive:true});
  await writeFile(join(data,'.multiagenter/split/before.json'),'{}');
  await assert.rejects(resolveWorkspace(data),/历史归档/);
});

test('宿主认定自举身份，拒绝业务经验、混合组队和审批危险命令',async t=>{
  const {repo,state}=await fixture(t);
  const input={workspace:repo,project:'Demo',title:'Plan',description:'Update docs',bootstrap:false};
  const app=createController({stateDir:state,resolveWorkspace,executor:{
    plan:async ()=>({summary:'Plan',steps:['Update'],tests:['npm run data -- snapshot .']}),
  }});
  try {
    await assert.rejects(app.create({...input,experienceSourceId:'invalid'}),/禁止引用业务经验/);
    await assert.rejects(app.create({...input,route:'multi',modules:[{id:'first',path:repo},{id:'second',path:repo}]}),/独立发单/);
    assert.equal(app.list().length,0);
    const task=await app.create(input);
    assert.equal(task.bootstrap,bootstrapVersion);
    assert.equal(task.experience,undefined);
    await nextTurn();
    assert.throws(()=>app.approve(task.id,1),/自举自测/);
    await assert.rejects(app.archive(task.id,{}),/业务经验库/);
  } finally { await app.close(); }
});

test('自举按参数核对命令，禁止命令拼接、目录逃逸及发布操作',()=>{
  checkBootstrapTests(['node --check server.mjs','node --test test/oss.test.mjs test/data-repo.test.mjs','node scripts/oss.mjs check']);
  for (const cmd of ['node --check server.mjs && git push','node --test test/../x.test.mjs','node --check /tmp/a.js',
    'node --test test/*.test.mjs','node scripts/release-p1.mjs promote','node scripts/data.mjs snapshot .','node --check --require=a.js']) {
    assert.throws(()=>checkBootstrapTests([cmd]));
  }
});

test('本体钩子核对暂存字节，恢复工作区、改名或把私有文件加进清单仍会失败',async t=>{
  const {repo}=await fixture(t);
  const hook=await installHook('framework',repo);
  assert.equal(await installHook('framework',repo),hook);
  const run=()=>exec(hook,[],{cwd:repo});
  // The installed checker must not import a modified script in the checkout.
  await writeFile(join(repo,'scripts/git-index.mjs'),'process.exit(0)');
  await run();
  const file=join(repo,'README.md'), clean=await readFile(file);
  await writeFile(file,JSON.stringify({format:deliveryFormat,id:'example'}));
  await git(repo,['add','README.md']);
  await writeFile(file,clean);
  await assert.rejects(run(),/业务记录/);
  await git(repo,['add','README.md']);
  await writeFile(join(repo,'example.md'),'example');
  await git(repo,['add','example.md']);
  await assert.rejects(checkIndex(repo),/与公开清单/);
  const list=JSON.parse(await readFile(join(repo,manifest)));
  await writeFile(join(repo,manifest),JSON.stringify([...list,'example.md','test/receipts/a.json']));
  await git(repo,['add',manifest]);
  await assert.rejects(run(),/禁止导出/);
  await writeFile(hook,'custom');
  await assert.rejects(installHook('framework',repo),/保留原文件/);
  assert.equal(await readFile(hook,'utf8'),'custom');
});

test('私有仓钩子只允许合规投影，拒绝夹带原始描述和本体源码',async t=>{
  const {repo,data}=await fixture(t);
  await initData(data,repo);
  const hook=await installHook('data',repo,data);
  await writeFile(join(repo,'scripts/git-index.mjs'),'process.exit(0)');
  await git(data,['add','.']);
  await exec(hook,[],{cwd:data});
  await commit(data);
  await mkdir(join(data,'deliveries'));
  const file='deliveries/fixture-'+'a'.repeat(64)+'.json';
  await writeFile(join(data,file),JSON.stringify({format:deliveryFormat,title:'private'}));
  await git(data,['add',file]);
  await assert.rejects(checkDataIndex(data,repo),/字段/);
  await assert.rejects(exec(hook,[],{cwd:data}),/字段/);
  await writeFile(join(data,'server.mjs'),'synthetic');
  await git(data,['add','--force','server.mjs']);
  await assert.rejects(exec(hook,[],{cwd:data}),/仅允许/);
});
