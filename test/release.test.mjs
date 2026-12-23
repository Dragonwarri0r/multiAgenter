import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// A tiny executable Git project makes crashes and changed on-disk task data reproducible.
const serverSource = `
import {createServer} from 'node:http';
import {mkdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
export async function startServer({port,stateDir}){
  if(stateDir.endsWith('/state') && stateDir.includes('/receipts/')) {
    if(process.env.TEST_LIVE_STATE || process.env.MULTIAGENTER_STATE_DIR || process.env.MULTIAGENTER_INTEGRATIONS!=='off'
        || !process.env.HOME.endsWith('/home')) throw new Error('unexpected host environment');
  }
  mkdirSync(stateDir,{recursive:true});
  const db=new DatabaseSync(join(stateDir,'tasks.sqlite'));
  db.exec('CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
  const http=createServer((req,res)=>{
    if(req.url==='/api/seed') {
      const task=JSON.stringify({id:'preserved',status:'delivered'});
      db.prepare('INSERT OR REPLACE INTO tasks VALUES(?,?)').run('preserved',task);
      res.end(task);
    } else if(req.url==='/api/tasks') res.end(JSON.stringify({tasks:db.prepare('SELECT data FROM tasks ORDER BY id').all().map(r=>JSON.parse(r.data))}));
    else res.end(readFileSync(new URL('./public/'+({'/':'index.html','/app.js':'app.js','/styles.css':'styles.css'}[req.url]),import.meta.url)));
  });
  await new Promise(ok=>http.listen(port,'127.0.0.1',ok));
  return {url:'http://127.0.0.1:'+http.address().port,close:async()=>{await new Promise(ok=>http.close(ok));db.close();}};
}
`;
const gateSource = `
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
const [url,out]=process.argv.slice(2);
const hash=b=>createHash('sha256').update(b).digest('hex');
const {tasks}=await (await fetch(url+'/api/tasks')).json();
if(tasks.length!==1 || tasks[0].id!=='synthetic') throw new Error('preview leaked live records');
const assets={}; let passed=false;
for (const name of ['/','/app.js','/styles.css']){
  const bytes=await (await fetch(url+name)).text();assets[name]=hash(bytes);
  if(name==='/')passed=bytes==='v2';
}
await writeFile(join(out,'acceptance.json'),JSON.stringify({passed,url:new URL(url).href,acceptorSha256:hash(await readFile(new URL(import.meta.url))),assets}));
if(!passed)process.exitCode=1;
`;

test('发布拒绝失败的门禁，在稳定地址切换、回滚并保留切换后新增的任务', {timeout: 60000}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'p1-release-')));
  const tool = join(root, 'host/scripts/release-p1.mjs'), repo = join(root, 'source'), home = join(root, 'release');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(repo, 'public'), { recursive: true });
  for (const file of ['scripts/release-p1.mjs','adapters/git.mjs','src/contracts/repository-policy.mjs',
    'src/adapters/isolated-env.mjs','src/adapters/git/framework.mjs','src/adapters/storage-boundary.mjs']) {
    const out=join(root,'host',file);
    await mkdir(dirname(out),{recursive:true});
    await copyFile(new URL('../'+file,import.meta.url),out);
  }
  await writeFile(join(dirname(tool), 'accept-p1.mjs'), gateSource);
  await mkdir(join(repo,'scripts'));
  await writeFile(join(repo,'scripts/public-files.json'), JSON.stringify(['scripts/public-files.json','.gitignore',
    'server.mjs','public/app.js','public/index.html','public/styles.css','package.json','package-lock.json']));
  await writeFile(join(repo, 'server.mjs'), serverSource);
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
  const pkg = { name: 'multiagenter', version: '1.0.0', private: true };
  await writeFile(join(repo, 'package.json'), JSON.stringify(pkg));
  await writeFile(join(repo, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, requires: true, packages: { '': pkg } }));
  await writeFile(join(repo, 'public/index.html'), 'v1');
  await writeFile(join(repo, 'public/app.js'), '/* test */');
  await writeFile(join(repo, 'public/styles.css'), '/* test */');
  const git = async (...args) => (await exec('git', ['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false','-c','user.name=Test','-c','user.email=test@localhost', ...args], { cwd: repo })).stdout.trim();
  await git('init','--quiet'); await git('add','.'); await git('commit','-qm','v1');
  const v1 = await git('rev-parse','HEAD');
  await writeFile(join(repo, 'public/index.html'), 'v2');
  await git('commit','-qam','v2');
  const v2 = await git('rev-parse','HEAD');
  const marker = join(root, 'failed-start-writes.json');
  const env = { ...process.env, npm_config_cache: join(root, 'cache'),
    TEST_LIVE_STATE:join(home,'state'), TEST_MARKER:marker };
  const cli = async (action,...args) => JSON.parse((await exec(process.execPath, [tool, action, home, ...args], {env, timeout:20000})).stdout);
  const originalState = join(root, 'source-state');
  await mkdir(originalState);
  const original = new DatabaseSync(join(originalState, 'tasks.sqlite'));
  original.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const imported = { id: 'imported', status: 'awaiting_approval' };
  original.prepare('INSERT INTO tasks VALUES(?, ?)').run(imported.id, JSON.stringify(imported));
  const stable = await cli('init',repo,v1,originalState);
  original.exec('DELETE FROM tasks');
  original.close();
  assert.equal(stable.active,v1);
  const supervisor = spawn(process.execPath, [tool,'serve',home,'0'], {env,stdio:['ignore','pipe','pipe']});
  const exited = once(supervisor,'exit');
  let stderr = '';
  supervisor.stderr.on('data',chunk=>{stderr+=chunk;});
  t.after(async () => { supervisor.kill('SIGTERM'); await exited; });
  const started = await Promise.race([
    once(supervisor.stdout,'data').then(([chunk])=>JSON.parse(chunk)),
    exited.then(()=>{throw new Error('启动失败 '+stderr);}),
  ]);
  const url = started.url;
  assert.deepEqual((await (await fetch(url+'/api/tasks')).json()).tasks, [imported]);
  assert.equal(await (await fetch(url)).text(), 'v1');
  await assert.rejects(cli('promote',repo,v1), /验收未通过/);
  assert.equal((await cli('status')).active,v1);
  await writeFile(join(dirname(tool),'accept-p1.mjs'),'throw new Error("mutated after init");');
  const upgraded = await cli('promote',repo,v2);
  assert.equal(upgraded.url,url);
  assert.notEqual(upgraded.controllerPid,started.controllerPid);
  assert.equal(await (await fetch(url)).text(), 'v2');
  assert.equal(upgraded.history.at(-1).before.digest, upgraded.history.at(-1).after.digest);
  await fetch(url+'/api/seed',{method:'POST'});
  const rollback = await cli('rollback');
  assert.equal(rollback.active,v1);
  assert.equal(await (await fetch(url)).text(),'v1');
  assert.deepEqual((await (await fetch(url+'/api/tasks')).json()).tasks,[imported, {id:'preserved',status:'delivered'}]);
  const db = new DatabaseSync(rollback.history.at(-1).backup,{readOnly:true});
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,2); } finally { db.close(); }
  const restarted = await cli('restart');
  assert.notEqual(restarted.controllerPid,rollback.controllerPid);
  assert.equal(restarted.url,url);
  assert.equal(restarted.history.length,2);

  await t.test('外部验收通过后正式启动失败，自动恢复原版和切换前的 SQLite 记录', async () => {
    // Only the managed state triggers the startup fault. The gate exercises the same commit with a synthetic database.
    const failingStartup = `
      if (stateDir === process.env.TEST_LIVE_STATE) {
        const save = db.prepare('INSERT OR REPLACE INTO tasks(id,data) VALUES(?,?)');
        save.run('imported', JSON.stringify({id:'imported',status:'blocked'}));
        save.run('startup-marker', JSON.stringify({id:'startup-marker',status:'delivered'}));
        const written = db.prepare('SELECT data FROM tasks ORDER BY id').all().map(row => JSON.parse(row.data));
        db.close();
        writeFileSync(process.env.TEST_MARKER, JSON.stringify(written));
        throw new Error('simulated live controller startup failure');
      }
    `;
    const brokenServer = serverSource
      .replace('mkdirSync,readFileSync', 'mkdirSync,readFileSync,writeFileSync')
      .replace('  const http=createServer', failingStartup + '\n  const http=createServer');
    await writeFile(join(repo, 'server.mjs'), brokenServer);
    await git('commit', '-qam', 'exercise live startup failure');
    const broken = await git('rev-parse', 'HEAD');
    const receiptDir = join(home, 'receipts');
    const priorReceipts = new Set(await readdir(receiptDir));
    const tasks = async () => (await (await fetch(url + '/api/tasks')).json()).tasks;
    const originalTasks = await tasks();
    await assert.rejects(cli('promote', repo, broken), /版本启动失败/);

    const [run] = (await readdir(receiptDir)).filter(name => !priorReceipts.has(name));
    const gate = JSON.parse(await readFile(join(receiptDir, run, 'gate.json')));
    assert.equal(gate.sha, broken);
    assert.equal(gate.passed, true);
    assert.equal(gate.mode,'synthetic');
    assert.equal(gate.tree,await git('rev-parse',broken+'^{tree}'));
    assert.equal(gate.snapshot.count,1);
    const writes = JSON.parse(await readFile(marker));
    assert.deepEqual(writes, [
      {id:'imported', status:'blocked'},
      {id:'preserved', status:'delivered'},
      {id:'startup-marker', status:'delivered'},
    ]);
    const restored = await cli('status');
    assert.equal(restored.active, restarted.active);
    assert.equal(restored.previous, restarted.previous);
    assert.equal(restored.url, url);
    assert.notEqual(restored.controllerPid, restarted.controllerPid);
    assert.equal(restored.pending, null);
    assert.deepEqual(restored.history, restarted.history);
    assert.equal(await (await fetch(url)).text(), 'v1');
    assert.deepEqual(await tasks(), originalTasks);
  });

  await t.test('混入交付数据的提交在安装和启动前被拒绝',async ()=>{
    await mkdir(join(repo,'deliveries'));
    await writeFile(join(repo,'deliveries','fixture.json'),'{}');
    await git('add','--force','deliveries');
    await git('commit','-qm','synthetic invalid candidate');
    const invalid=await git('rev-parse','HEAD');
    await assert.rejects(cli('promote',repo,invalid),/历史存在业务数据/);
    assert.ok(!(await readdir(join(home,'versions'))).includes(invalid));
    assert.equal((await cli('status')).active,v1);
  });
});
