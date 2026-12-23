import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { git } from '../adapters/git.mjs';
import { createController } from '../controller.mjs';
import { experienceContext, libraryScopes, selectExperience } from '../docspace/library.mjs';
import { resolveWorkspace } from '../executor.mjs';
import { createWorkspaces } from '../p4/workspaces.mjs';
import { preview } from '../projects/manifest.mjs';
import { check, createProjectRegistry, localGit, pruneApks, publish } from '../projects/registry.mjs';
import { writeback } from '../projects/writeback.mjs';

async function commit(root) {
  await git(root,['add','-A']);
  await git(root,['-c','user.name=test','-c','user.email=test@localhost','commit','-qm','fixture']);
  return git(root,['rev-parse','HEAD']);
}
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'ma-baseline-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const state = join(root,'state'), source = join(root,'original'), snapshot = join(root,'old');
  await mkdir(join(snapshot,'src'),{recursive:true});
  await writeFile(join(snapshot,'build.gradle'),"versionName '0.11'");
  for (const name of ['a','b']) await writeFile(join(snapshot,'src',name),'old');
  await cp(snapshot,source,{recursive:true});
  await git(snapshot,['init','-q']);
  const parent = await commit(snapshot);
  const write = (path,bytes)=>writeFile(join(source,path),bytes);
  await write('build.gradle',"versionName '0.12'");
  await write('src/new','new'); await write('src/model.onnx','data'); await write('receipt.json','{}');
  const profile = {id:'voice',name:'语音',source,snapshot,parent,versionFile:'build.gradle',watch:['src'],include:['src/new'],
    assets:[{path:'src/model.onnx',kind:'model'},{path:'receipt.json',kind:'evidence'}],
    guide:{title:'X-ASR 冷启动',locations:[{module:'启动',path:'src/new'}],applies:'X-ASR 冷启动',practice:'固定运行 q01 q02'}};
  return {root,state,source,snapshot,write,profile};
}

test('目录预检不写原工程，识别版本、未分类、漏件、越界、制品冲突和过期摘要',async t=>{
  const {profile,source,snapshot,write,state} = await fixture(t);
  const scan = await preview(profile);
  assert.deepEqual([scan.priorVersion,scan.version],['0.11','0.12']);
  assert.deepEqual(scan.changes,{added:['src/new'],modified:['build.gradle'],missing:[],unknown:[]});
  assert.ok(!existsSync(join(source,'.git')) && !existsSync(state));
  await assert.rejects(publish(state,scan,'old'),{status:409});
  await assert.rejects(preview({...profile,include:['../old/src/a']}),/无效相对路径/);
  await assert.rejects(preview({...profile,assets:[{...profile.assets[0],sha256:'wrong'}]}),/摘要不符/);
  await write('src/local','unclassified');
  await rm(join(source,'src/a'));
  const drift = await preview(profile);
  assert.deepEqual(drift.changes.missing,['src/a']);
  assert.deepEqual(drift.changes.unknown,['src/local']);
  await assert.rejects(publish(state,drift,drift.revision),/未分类/);
  await symlink(join(snapshot,'src/a'),join(source,'src/a'));
  await assert.rejects(preview(profile),/普通文件/);
});

async function waitFor(c,id,status) {
  for(let i=0;i<200;i++) {
    const task = c.get(id);
    if (task.status === status) return task;
    await pause(25);
  }
  assert.fail(JSON.stringify(c.get(id)));
}

test('外部快照独立于旧工程，单仓与多仓共用来源，实施前重查漂移，换版保留旧经验',async t=>{
  const {profile,source,snapshot,state,write} = await fixture(t);
  const scan = await preview(profile);
  const pin = await publish(state,scan,scan.revision);
  const p = pin.external;
  assert.equal((await publish(state,scan,scan.revision)).ref,pin.ref);
  assert.equal(await git(snapshot,['rev-parse','HEAD']),profile.parent);
  assert.equal(await git(p.workspace,['rev-parse','HEAD^']),profile.parent);
  assert.ok(!existsSync(join(p.workspace,'src/model.onnx')));
  const registry = createProjectRegistry(state,resolveWorkspace,()=>[]);
  const repo = await registry.bind(snapshot);
  assert.equal(repo.baseline,p.baseline);
  assert.equal((await registry.bind(source)).workspace,p.workspace);
  assert.ok(libraryScopes(repo).includes(libraryScopes({workspace:snapshot})[0]));
  const status = await registry.preflight(p.id);
  assert.ok(status.ready); assert.equal(status.lastAccepted,null);
  const receipt = status.evidenceFiles[0];
  assert.equal((await registry.evidence(p.id,pin.generation,receipt.sha256)).bytes.toString(),'{}');
  await assert.rejects(registry.evidence(p.id,pin.generation,scan.assets[0].sha256),/未登记/);
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const spaces = createWorkspaces(db,registry.bind,Error);
  const another = join(state,'other');
  await cp(snapshot,another,{recursive:true});
  const space = await spaces.bind({modules:[{id:'a',path:source},{id:'b',path:another}]},'团队');
  space.register();
  assert.equal(spaces.list()[0].modules[0].path,'project:voice');
  const query = {project:'变更展示名',workspace:source,title:'X-ASR 冷启动',description:'定位首句'};
  assert.deepEqual((await selectExperience(state,{...query,multi:{modules:space.modules,workspaceId:space.id}})).map(x=>x.ref),[pin.ref]);
  let executed = 0;
  const c = createController({stateDir:state,resolveWorkspace,executor:{
    async plan() {return {summary:'只读',steps:['核对'],tests:['node --test']};},
    async implement() {executed++;throw new Error('不应实施');}
  }});
  t.after(()=>c.close());
  await assert.rejects(c.create({...query,route:'android-qa'}),/独立验收/);
  await assert.rejects(c.create({...query,projectRevision:'expired'}),/预检已过期/);
  const t1 = await c.create(query);
  const task = await waitFor(c,t1.id,'awaiting_approval');
  assert.equal(task.experience[0].ref,pin.ref);
  assert.match((await c.openArchive(pin.sourceId,1,'feature')).bytes.toString(),/外部导入/);
  await write('src/model.onnx','else');
  await assert.rejects(c.create(query),/模型已变化/);
  await write('src/model.onnx','data');
  await write('src/a','local');
  assert.deepEqual((await registry.preflight(p.id)).changes.modified,['src/a']);
  await assert.rejects(c.create({...query,workspace:snapshot}),/相差 1 项/);
  c.approve(task.id,1);
  assert.match((await waitFor(c,t1.id,'blocked')).error,/相差 1 项/);
  assert.equal(executed,0);
  const next = await preview({...profile,parent:p.baseline,snapshot:p.workspace,guide:{...profile.guide,practice:'另一运行 q03'}});
  const p2 = await publish(state,next,next.revision);
  assert.equal(p2.sourceId,pin.sourceId); assert.equal(p2.version,2);
  assert.equal((await registry.evidence(p.id,pin.generation,receipt.sha256)).bytes.toString(),'{}');
  assert.equal((await spaces.bind({workspaceId:space.id},'团队')).modules[0].baseline,p2.external.baseline);
  await assert.rejects(registry.recheck(task),/已更新/);
  assert.match(await experienceContext(state,c.get(t1.id).experience),/固定运行 q01 q02/);
  assert.match(await experienceContext(state,[p2]),/另一运行 q03/);
  assert.equal((await check(state,p2.external,true)).ready,true);
});

test('回写限定已交付候选，预览不写，原文件冲突不影响其余文件，重复操作不覆盖',async t=>{
  const {profile,state,root,source,write} = await fixture(t);
  const scan = await preview(profile);
  const p = (await publish(state,scan,scan.revision)).external;
  const worktree = join(root,'candidate');
  await cp(p.workspace,worktree,{recursive:true});
  for (const name of ['a','b','c']) await writeFile(join(worktree,'src',name),'candidate');
  const sha = await commit(worktree);
  const task = {status:'delivered',worktree,projectSource:p,candidate:{commit:sha,tests:[{passed:true}]}};
  const db = new DatabaseSync(join(state,'tasks.sqlite'));
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  db.prepare('INSERT INTO tasks VALUES(?,?)').run('one',JSON.stringify(task));
  db.close();
  const read = path=>readFile(join(source,path),'utf8');
  assert.deepEqual((await writeback(state,p,'one')).results.map(r=>r.status),['ready','ready','ready']);
  assert.equal(await read('src/b'),'old');
  await write('src/a','mine');
  await assert.rejects(writeback(state,p,'one','different'),/候选已变化/);
  assert.deepEqual((await writeback(state,p,'one',sha)).results.map(r=>r.status),['conflict','applied','applied']);
  assert.equal(await read('src/a'),'mine'); assert.equal(await read('src/b'),'candidate');
  assert.deepEqual((await writeback(state,p,'one',sha)).results.map(r=>r.status),['conflict','unchanged','unchanged']);
});

test('本地 Git 复用一个基线和一个工作树，按指定版本合并展示，保留原提交和证据',async t=>{
  const {state,profile,write} = await fixture(t);
  const {id} = profile;
  const root = join(state,'projects',id);
  let prior;
  async function register(version) {
    await write('build.gradle',"versionName '"+version+"'");
    const scan = await preview(prior ? {...profile,snapshot:prior.workspace,parent:prior.baseline} : profile);
    const result = await publish(state,scan,scan.revision);
    prior = result.external;
    return prior;
  }
  const a = await register('0.12');
  const b = await register('0.13');
  const c = await register('0.17');
  const mark = (...versions)=>localGit(state,id,'milestone',versions);
  await assert.rejects(mark('0.12','0.99'),/没有已登记/);
  assert.ok(!existsSync(join(root,'source')));
  const {repo,milestones} = await mark('0.12','0.17');
  assert.deepEqual(milestones,['milestone/0.12','milestone/0.17']);
  const run = (...args)=>git(repo,args);
  const timeline = await run('rev-parse','milestones');
  assert.equal(await run('rev-list','--count','milestones'),'2');
  for (const [pin,ref] of [[a,'milestones^'],[c,'milestones']]) {
    assert.equal(await run('rev-parse','milestone/'+pin.version),pin.baseline);
    assert.equal(await run('rev-parse',ref+'^{tree}'),await run('rev-parse',pin.baseline+'^{tree}'));
  }
  assert.equal(await run('rev-parse','HEAD^'),b.baseline);
  await mark('0.17');
  await assert.rejects(mark('0.13'),/只可追加/);
  assert.equal(await run('tag','--list','milestone/0.13'),'');
  assert.equal(await run('rev-parse','milestones'),timeline);
  const {work,snapshot} = await localGit(state,id,'work');
  assert.equal(snapshot,c.workspace);
  await writeFile(join(work,'src/a'),'unsaved');
  const d = await register('0.18');
  const e = await register('0.19');
  assert.equal(d.workspace,repo);
  assert.equal(e.workspace,repo);
  assert.equal(await run('rev-parse','HEAD^'),d.baseline);
  assert.equal(await run('rev-parse','HEAD'),e.baseline);
  assert.equal(await run('rev-parse','milestones'),timeline);
  for (const pin of [d,e]) {
    assert.ok(!existsSync(join(root,pin.revision,'source')));
    assert.ok(existsSync(join(root,pin.revision,'manifest.json')));
  }
  assert.equal((await check(state,e,true)).ready,true);
  const registry = createProjectRegistry(state,resolveWorkspace,()=>[]);
  assert.equal((await registry.bind(a.workspace)).baseline,e.baseline);
  assert.equal((await registry.bind('project:'+id)).workspace,repo);
  assert.equal((await registry.evidence(id,1,(await check(state,e)).evidenceFiles[0].sha256)).bytes.toString(),'{}');
  await assert.rejects(localGit(state,id,'work'),/本地改动/);
  assert.equal(await readFile(join(work,'src/a'),'utf8'),'unsaved');
  await writeFile(join(work,'src/a'),'old');
  assert.equal((await localGit(state,id,'work')).work,work);
  assert.equal(await git(work,['rev-parse','HEAD']),e.baseline);
  await mark('0.19');
  assert.equal(await run('rev-parse','milestones^'),timeline);
  assert.equal(await run('rev-parse','milestone/0.19'),e.baseline);
  assert.equal(await run('rev-parse','milestone/0.12'),a.baseline);
  assert.equal(await run('ls-files','src/model.onnx'),'');
  assert.equal(await run('remote'),'');

  // A failed final preflight must not change the published checkout or tags.
  await write('build.gradle',"versionName '0.20'");
  const next = await preview({...profile,snapshot:repo,parent:e.baseline});
  await write('src/late','found after preview');
  await assert.rejects(publish(state,next,next.revision),/相差/);
  assert.equal(await run('rev-parse','HEAD'),e.baseline);
  assert.equal((await registry.directory())[0].revision,e.revision);
  await rm(join(profile.source,'src/late'));
  await pause(1010); // Retry after Git's one-second commit timestamp changes.
  const retry = await publish(state,next,next.revision);
  assert.equal(await run('rev-parse','HEAD'),retry.external.baseline);
  assert.equal(await run('rev-list','--count','milestones'),'3');
  assert.equal((await check(state,retry.external,true)).ready,true);
});

test('清理 APK 只移除旧版独占的制品，保留当前包、共用摘要、外部原件和旧证据',async t=>{
  const {state,profile,write} = await fixture(t);
  await write('old.apk','first package');
  await write('shared.apk','{}'); // Same bytes as receipt.json.
  await write('current.apk','current package');
  const apk = path=>({kind:'apk',path});
  const first = await preview({...profile,assets:[...profile.assets,apk('old.apk'),apk('shared.apk'),apk('current.apk')]});
  const pin = await publish(state,first,first.revision);
  await write('build.gradle',"versionName '0.13'");
  const next = await preview({...profile,snapshot:pin.external.workspace,parent:pin.external.baseline,
    assets:[...profile.assets,apk('current.apk')]});
  const current = await publish(state,next,next.revision);
  const previewResult = await pruneApks(state,profile.id);
  assert.deepEqual(previewResult.packages.map(p=>p.path),['old.apk']);
  await assert.rejects(pruneApks(state,profile.id,first.revision),/登记版本已变化/);
  const result = await pruneApks(state,profile.id,next.revision);
  assert.deepEqual(result.packages,previewResult.packages);
  assert.equal((await pruneApks(state,profile.id)).bytes,0);
  assert.equal((await check(state,current.external,true)).ready,true);
  assert.equal(await readFile(join(profile.source,'old.apk'),'utf8'),'first package');
  const evidence = first.assets.find(a=>a.kind==='evidence');
  const registry = createProjectRegistry(state,resolveWorkspace,()=>[]);
  assert.equal((await registry.evidence(profile.id,pin.generation,evidence.sha256)).bytes.toString(),'{}');
});
