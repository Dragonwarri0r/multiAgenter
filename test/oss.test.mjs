import assert from 'node:assert/strict';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { git } from '../adapters/git.mjs';
import { auditExport, checkPath, checkText, checkTracked, inspect, exportSource } from '../scripts/oss.mjs';

async function temp(t) {
  const path = await mkdtemp(join(tmpdir(),'public-source-'));
  t.after(()=>rm(path,{recursive:true,force:true}));
  return path;
}

test('公开源码拒绝越界、状态、档案、私有实现和敏感文本，不回显内容', () => {
  for (const path of ['../a.js','/README.md','a//b.js','.git/config','.env.local','.multiagenter/task.json',
    'p3/pilot.mjs','p4/receipt-driver.mjs','docs/local-workbench.md','docs/evidence/readme.md',
    'auth.json','a/credentials.json','test/p4-flow.test.mjs','deploy.local.yml','deliveries/one.json','data/task.json',
    'integrations/android/index.mjs','a.bundle','a.local.json','build/app.js','README.md/../a.js']) {
    assert.throws(()=>checkPath(path), /禁止导出/);
  }
  for (const value of ['/'+'Users/example/work', 'serial: "'+'A'.repeat(14)+'"', 'ghp_'+'a'.repeat(32),
    '_authToken='+'npm_'+'X'.repeat(36),'Authorization: Bearer '+'x'.repeat(26),
    'https:'+'//a:example@example.org','API_KEY='+'X'.repeat(23),'client_secret='+'Y'.repeat(20),
    'password = "'+'x'.repeat(16)+'"', 'http://'+'192.168.0.2', 'a\0b']) {
    assert.throws(()=>checkText('sample.md',value), error=>error.message.startsWith('sample.md') && !error.message.includes(value));
  }
});

test('导出只写新目录，拒绝同名清单、缺项及目录或文件链接', async t => {
  const root = await temp(t);
  const manifest = 'scripts/public-files.json';
  await mkdir(join(root,'scripts'));
  const list = (...names)=>writeFile(join(root,manifest),JSON.stringify([manifest,...names]));
  await list('A.md','a.md');
  await assert.rejects(inspect(root), /重名/);
  await list('gone.md');
  await assert.rejects(inspect(root), {code:'ENOENT'});
  await symlink('scripts',join(root,'other'));
  await list('other/public-files.json');
  await assert.rejects(inspect(root), /普通文件/);
  await symlink(manifest,join(root,'alias.json'));
  await list('alias.json');
  await assert.rejects(inspect(root), /普通文件/);
  await link(join(root,manifest), join(root,'second.json'));
  await assert.rejects(inspect(root), /硬链接/);
  const dest = join(root,'out');
  const result = await exportSource(dest);
  const names = (await readdir(dest,{recursive:true,withFileTypes:true})).filter(entry=>entry.isFile())
    .map(entry=>join(entry.parentPath,entry.name).slice(dest.length+1)).sort();
  assert.deepEqual(names, result.entries.map(entry=>entry.name));
  assert.equal((await inspect(dest)).digest, result.digest);
  await assert.rejects(exportSource(dest), {code:'EEXIST'});
});

test('只看清单不足以发布，候选目录和公开仓索引必须分别精确匹配', async t => {
  const root = await temp(t), dest = join(root,'source');
  const clean = await exportSource(dest);
  assert.equal((await auditExport(dest)).digest,clean.digest);
  await symlink(dest, join(root,'alias'));
  await assert.rejects(auditExport(join(root,'alias')),/普通目录/);
  await assert.rejects(exportSource(join(root,'alias','out')),/普通目录/);
  for (const name of ['.env','docs/notes.md','package.tmp']) {
    const other = join(dest,name);
    await writeFile(other,'synthetic');
    await assert.rejects(auditExport(dest),/清单外/);
    await rm(other);
  }
  await symlink('README.md',join(dest,'linked.md'));
  await assert.rejects(auditExport(dest),/清单外/);
  await rm(join(dest,'linked.md'));
  await git(root,['init','--quiet']);
  await git(root,['add','--','source']);
  await assert.rejects(checkTracked(dest),/根目录/);
  await git(dest,['init','--quiet']);
  await git(dest,['add','--','.']);
  assert.equal((await checkTracked(dest)).digest,clean.digest);
  const readme = join(dest,'README.md');
  const original = await readFile(readme);
  await writeFile(readme,'other staged content');
  await git(dest,['add','--','README.md']);
  await writeFile(readme,original);
  await assert.rejects(checkTracked(dest),/索引/);
  await git(dest,['add','--','README.md']);
  await writeFile(join(dest,'notes.md'),'synthetic');
  await git(dest,['add','--','notes.md']);
  await assert.rejects(checkTracked(dest),/跟踪文件/);
});

test('业务文件从当前索引移除后，本体仓仍拒绝带数据的历史引用',async t=>{
  const dest=join(await temp(t),'source');
  await exportSource(dest);
  await git(dest,['init','--quiet','-b','main']);
  const commit=message=>git(dest,['-c','user.name=Test','-c','user.email=test@localhost','commit','--quiet','-m',message]);
  await git(dest,['add','--','.']);
  await commit('framework');
  await checkTracked(dest);
  await mkdir(join(dest,'deliveries'));
  await writeFile(join(dest,'deliveries/test.json'),'{}');
  await git(dest,['add','--force','--','deliveries/test.json']);
  await commit('accidental data');
  await rm(join(dest,'deliveries/test.json'));
  await git(dest,['add','-u']);
  await commit('remove data');
  await assert.rejects(checkTracked(dest),/本体仓历史/);
});

test('拒绝被截短的许可文本和来源漂移的依赖锁文件', async t => {
  const dest = join(await temp(t),'source');
  await exportSource(dest);
  const ci = join(dest,'.github/workflows/ci.yml');
  const workflow = await readFile(ci,'utf8');
  await writeFile(ci,workflow.replace(/@[0-9a-f]{40}/,'@main'));
  await assert.rejects(inspect(dest),/CI 依赖/);
  await writeFile(ci,workflow);
  for (const file of ['package-lock.json','tools/openpencil/package-lock.json']) {
    const path = join(dest,file), original = await readFile(path,'utf8');
    await writeFile(path,original.replace('registry.npmjs.org','example.org'));
    await assert.rejects(inspect(dest),/依赖来源/);
    await writeFile(path,original);
  }
  await writeFile(join(dest,'LICENSE'),'END OF TERMS AND CONDITIONS');
  await assert.rejects(inspect(dest),/Apache-2.0/);
});

test('Git 忽略私有数据和制品，所有公开文件及配置示例均可跟踪', async t => {
  const root = await temp(t);
  await git(root,['init','--quiet']);
  await copyFile(new URL('../.gitignore',import.meta.url),join(root,'.gitignore'));
  const hidden = ['.env','.env.local','.npmrc','keys/signing.key','.multiagenter/state/task.json','work.db-wal',
    'tasks.sqlite-shm','model.bin','app.apk','debug.jks','test.wav','samples/voice.onnx','docs/evidence/task.md',
    'docs/local-workbench.md','p3/testhub.json','p3/android-handoff.json','device.local.yaml',
    'AGENTS.md','.agents/local.md','docs/project-baseline.md','docs/trial-verification.md','integrations/local/index.mjs',
    'test/private/notes.md','test/.private/raw.json','archive.sqlite3-journal',
    'p3/example.mjs','p4/receipt-driver.mjs','p4/capabilities.mjs','scripts/demo-profile.mjs','scripts/verify-p3.mjs',
    'test/android-handoff.test.mjs','test/support/android-handoff-docspace.mjs','test/p3-demo.test.mjs',
    'test/p4-flow.test.mjs','test/project.test.private.mjs','test/artifacts/result.json','.netrc','.git-credentials',
    'test/evidence/log.json','receipts/result.json','test/deliveries/id.json','worktrees/project/a.js','baselines/one/a.js',
    'baselines/task/base/.git/refs/multiagenter/recovery/node','.multiagenter/state/worktrees/task/2/source.js',
    'deliveries/one.json','data/task.json','evidence/result.json','.multiagenter-data.json',
    '.codex/config.toml','.docspace-config/settings.ini','.docspace/worksets/task/index.md','docspace/blueprint/.docspace/draft.md',
    'settings/credentials.json','cloud.env','video.mov','auth.json','secrets.yml','sample.opus',
    'dist/multiagenter/package.json','results/archive.txt','backup.bundle','build/out.js','node_modules/a/index.js'];
  const names = JSON.parse(await readFile(new URL('../scripts/public-files.json',import.meta.url)));
  const result = await git(root,['check-ignore','--no-index','--',...hidden,'.env.example',...names]);
  assert.deepEqual(result.split('\n'),hidden);
});
