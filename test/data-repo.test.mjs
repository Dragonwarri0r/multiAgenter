import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../adapters/git.mjs';
import { openTasks } from '../src/adapters/sqlite/tasks.mjs';
import { checkData, checkDataIndex, initData, snapshotData } from '../scripts/data.mjs';

async function setup(t) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'data-repository-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'framework'), data=join(root,'business'), state=join(source,'.multiagenter');
  await mkdir(source);
  await git(source,['init','--quiet','-b','main']);
  await writeFile(join(source,'.gitignore'),'.multiagenter/\n');
  await git(source,['add','--','.gitignore']);
  return {root,source,data,state};
}

test('本体和数据使用两个独立 Git 根，拒绝套娃、普通仓、链接和共享对象库',async t=>{
  const {root,source,data}=await setup(t);
  await assert.rejects(initData(join(source,'data'),source),/嵌套/);
  await assert.rejects(initData(root,source),/嵌套/);
  const plain=join(root,'plain');
  await mkdir(plain);
  await git(plain,['init','--quiet']);
  await assert.rejects(initData(join(plain,'data'),source),/嵌入/);
  await assert.rejects(checkData(plain,source),/独立/);
  assert.equal(await initData(data,source),data);
  await assert.rejects(initData(data,source),{code:'EEXIST'});
  const alias=join(root,'alias');
  await symlink(data,alias);
  await assert.rejects(checkData(alias,source),/独立/);
  await writeFile(join(data,'.git','objects','info','alternates'),join(source,'.git','objects')+'\n');
  await assert.rejects(checkData(data,source),/独立/);
});

test('业务索引仅投影已交付候选，重复归档无变化，不改本体索引或提交运行状态',async t=>{
  const {source,data,state}=await setup(t);
  await initData(data,source);
  const before=await git(source,['write-tree']);
  const store=openTasks(state);
  const baseline='a'.repeat(40),commit='b'.repeat(40);
  const task={id:'first',route:'quick',status:'delivered',approvedVersion:1,baseline,
    title:'private-text',workspace:'private-directory',candidate:{commit,tests:[{output:'raw-log'}]}};
  const multi={...task,id:'second',route:'multi',multi:{manifest:[
    {moduleId:'ui',baseline,commit,path:'/private/path'},{moduleId:'api',baseline,commit},
  ]}};
  for (const item of [task,multi,{...task,id:'blocked',status:'blocked'}]) store.upsert.run(item.id,JSON.stringify(item));
  store.close();
  assert.equal((await snapshotData(data,state,source)).added,2);
  assert.equal((await snapshotData(data,state,source)).added,0);
  const dir=join(data,'deliveries');
  const names=(await readdir(dir)).sort();
  assert.equal(names.length,2);
  for (const name of names) {
    const bytes=await readFile(join(dir,name),'utf8');
    assert.doesNotMatch(bytes,/private|raw-log/);
    assert.equal(JSON.parse(bytes).candidates[0].commit,commit);
  }
  assert.equal((await git(data,['ls-files'])), '');
  await writeFile(join(data,'tasks.sqlite'),'ignore');
  await writeFile(join(dir,'debug.apk'),'ignore');
  await writeFile(join(dir,'credentials.json'),'ignore');
  await git(data,['add','--','.']);
  assert.deepEqual(await checkDataIndex(data,source),{deliveries:2});
  const index=(await git(data,['ls-files'])).split('\n');
  assert.deepEqual(index,['.gitignore','.multiagenter-data.json','README.md',...names.map(n=>'deliveries/'+n)]);
  assert.equal(await git(source,['write-tree']),before);
  assert.equal(await git(source,['ls-files','--others','--exclude-standard']),'');
  await writeFile(join(dir,names[0]),'changed');
  await assert.rejects(snapshotData(data,state,source),/发生变化/);
  assert.equal(await readFile(join(dir,names[0]),'utf8'),'changed');
});

test('数据仓不能通过交付目录链接写回框架',async t=>{
  const {source,data,state}=await setup(t);
  await initData(data,source);
  openTasks(state).close();
  await symlink(source,join(data,'deliveries'));
  await assert.rejects(snapshotData(data,state,source),/目录不能是链接/);
});
