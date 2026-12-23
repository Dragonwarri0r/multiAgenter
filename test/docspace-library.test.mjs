import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createController } from '../controller.mjs';
import { resolveWorkspace } from '../executor.mjs';
import { experienceContext, libraryScopes, selectExperience } from '../docspace/library.mjs';
import { isMarkdown } from '../src/adapters/local-docs/markdown.mjs';
import { readDocumentTree } from '../adapters/docspace-local.mjs';

const exec = promisify(execFile);
const id1 = 'ff003333-1111-4444-8888-aaaaaaaaaa01', id2 = 'ff003333-1111-4444-8888-aaaaaaaaaa02';

test('项目资料库按工程归档两个交付，锁定已采用的经验，后续 Codex 规划读取原版', async t => {
  const root = await mkdtemp(join(tmpdir(),'ma-project-library-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const workspace = join(root,'app'), stateDir = join(root,'state');
  await mkdir(workspace); await mkdir(stateDir);
  const git = async (...args) => (await exec('git',['-c','core.hooksPath=/dev/null','-c','user.name=Test',
    '-c','user.email=test@localhost','-c','commit.gpgSign=false',...args],{cwd:workspace})).stdout.trim();
  await git('init','-q'); await writeFile(join(workspace,'view.js'),'0\n');
  await git('add','view.js'); await git('commit','-qm','baseline');
  const baseline = await git('rev-parse','HEAD');
  await writeFile(join(workspace,'view.js'),'1\n'); await git('commit','-qam','candidate');
  const commit = await git('rev-parse','HEAD');
  // Previous releases already have delivered cards, but never wrote library metadata.
  const db = new DatabaseSync(join(stateDir,'tasks.sqlite'));
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const row = {project:'演示',title:'录音面板冷启动恢复',description:'重启后显示上次采样率',status:'delivered',
    ...(await resolveWorkspace(workspace)),baseline,worktree:workspace,approvedVersion:1,candidate:{commit,tests:[{command:'node --check view.js',passed:true}]}};
  const second = {...row,title:'播放按钮',delivery:{version:1,digest:'a'.repeat(64),
    items:[{id:'check-1',title:'播放按钮显示正确',independent:false,method:'self',status:'passed',commit}],
    approvals:[{stage:'plan',version:1,actor:'方案负责人',at:'2026-12-15T01:00:00Z'}]}};
  for (const [id,input] of [[id1,row],[id2,second]]) db.prepare('INSERT INTO tasks VALUES(?,?)').run(id,JSON.stringify({...input,id}));
  db.close();
  let prompt = '';
  const sdkClient = {startThread() {return {async runStreamed(input) {
    prompt = input;
    async function* events() {
      yield {type:'item.completed',item:{type:'agent_message',text:JSON.stringify({summary:'复用自测',steps:['修改入口'],tests:['node --check view.js']})}};
      yield {type:'turn.completed'};
    }
    return {events:events()};
  }}}};
  const c = createController({stateDir,resolveWorkspace,sdkClient,readModelContext:async () => ({
    checkedAt:new Date().toISOString(), catalogAvailable:true,quota:{status:'known',remainingPercent:70},models:[{id:'gpt-6.2-sol',family:'sol'}]})});
  t.after(() => c.close());
  assert.match((await c.featureArchive(id1)).draft.practice,/view\.js/);
  const firstNote = {applies:'冷启动录音的采样率展示', practice:'先用历史采样率检查恢复结果。'};
  const [v1,other] = await Promise.all([c.archive(id1,firstNote), c.archive(id2,{})]);
  assert.equal(v1.scope,other.scope); assert.notEqual(v1.generation,other.generation);
  assert.equal((await c.archive(id1,firstNote)).ref,v1.ref);
  const scopeRoot = join(stateDir,'docspace','projects',v1.scope);
  const location = pin => join(scopeRoot,'g'+String(pin.generation).padStart(8,'0'));
  const latest = location(v1.generation > other.generation ? v1 : other);
  const tree = await readDocumentTree(latest);
  if (isMarkdown(latest)) {
    assert.equal(tree.nodes.filter(n=>n.type === 'requirement-doc').length,4);
    assert.equal((await readdir(join(latest,'common/experience'))).length,2);
  } else {
    assert.equal(tree.nodes.filter(n => n.type === 'common-doc').length,2);
    assert.equal(tree.nodes.filter(n => n.type === 'knowledge-item' && n.status === 'resolved').length,2);
  }
  const feature = await c.openArchive(id1,v1.generation,'feature');
  const record=(await c.openArchive(id2,other.generation,'feature')).bytes.toString();
  assert.match(record,/check-1.*播放按钮显示正确.*开发自测.*passed/);
  assert.match(record,/方案负责人/);
  assert.match(feature.bytes.toString(),/M `view.js`/); assert.match(feature.bytes.toString(),new RegExp(commit));
  assert.match(feature.bytes.toString(),/node --check view.js/);
  assert.ok(!feature.bytes.includes(Buffer.from(workspace)));
  assert.equal(v1.files.feature.path.split('/').at(-1),'delivery.md');
  assert.match((await c.openArchive(id1,v1.generation,'brief')).bytes.toString(),/重启后显示上次采样率/);
  assert.match((await c.openArchive(id1,v1.generation,'index')).bytes.toString(),/common\/experience/);
  assert.equal((await c.featureArchive(id1)).archive.practice,firstNote.practice);
  const next = await c.create({project:'改过的显示名',workspace,title:'冷启动录音的采样率展示',description:'沿用恢复入口',model:'gpt-6.2-sol'});
  for (let i=0; i<200 && c.get(next.id).status !== 'awaiting_approval'; i++) await wait(15);
  assert.equal(c.get(next.id).status,'awaiting_approval',c.get(next.id).error);
  assert.deepEqual(c.get(next.id).experience.map(p=>p.ref),[v1.ref]);
  assert.ok(prompt.includes(firstNote.practice) && prompt.includes(v1.ref) && !prompt.includes(other.ref));
  await assert.rejects(c.archive(next.id,{}),{status:409});
  const paths = [row.workspace,join(root,'service')];
  const multi = {multi:{workspaceId:'ws-'+'a'.repeat(24),modules:paths.map(path=>({path}))},title:'',description:''};
  assert.equal((await selectExperience(stateDir,multi,id1))[0].ref,v1.ref);
  await assert.rejects(selectExperience(stateDir,{...row,workspace:paths[1]},id1),{status:400});
  // A previously archived delivery can be revised even after its checkout is retired.
  await rename(workspace,join(root,'retired'));
  const v2 = await c.archive(id1,{...firstNote,practice:'同时核对持久化采样率。',baseVersion:1});
  assert.notEqual(v2.ref,v1.ref);
  await assert.rejects(c.archive(id1,{...firstNote,practice:'过期编辑',baseVersion:1}),{status:409});
  assert.ok((await experienceContext(stateDir,c.get(next.id).experience)).includes(firstNote.practice));
  assert.equal((await selectExperience(stateDir,row,id1))[0].ref,v2.ref);
  await assert.rejects(selectExperience(stateDir,row,id1,v1.ref),{status:409});
  assert.equal((await c.projectLibrary()).length,2);
  await appendFile(join(location(v1),v1.files.workset.path),'# changed');
  await assert.rejects(experienceContext(stateDir,[v1]),/摘要/);
  assert.ok((await experienceContext(stateDir,[v2])).includes('持久化采样率'));
  assert.ok(!(await readdir(scopeRoot)).some(n=>n.startsWith('.preparing-')));
  assert.equal(await readFile(join(root,'retired','view.js'),'utf8'),'1\n');
});

test('Android 已登记工程切换基线副本后仍能定位同一资料库', () => {
  const sample = {workspace:'/first',androidHandoff:{projectId:'sample-android'}};
  assert.equal(libraryScopes(sample)[0],libraryScopes({...sample,workspace:'/second'})[0]);
  assert.notEqual(libraryScopes(sample)[1],libraryScopes({...sample,workspace:'/second'})[1]);
});
