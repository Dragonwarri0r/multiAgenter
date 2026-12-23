// Stable-side release supervisor. Candidate code only runs in separate controller processes.
import { execFile, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { git as gitCommand } from '../adapters/git.mjs';
import { frameworkBaseline } from '../src/adapters/git/framework.mjs';
import { bootstrapVersion } from '../src/contracts/repository-policy.mjs';
import { assertSourceDirectory, assertStateDirectory } from '../src/adapters/storage-boundary.mjs';
import { publicEnv } from '../src/adapters/isolated-env.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const [action, location, ...args] = process.argv.slice(2);
const home = resolve(location || (action === 'start' ? '.multiagenter/p1-release' : '.'));
const state = join(home, 'state');
const manifest = join(home, 'release.json');
const gate = join(home, 'gate', 'accept-p1.mjs');
const sha256 = data => createHash('sha256').update(data).digest('hex');
const version = sha => join(home, 'versions', sha);
const dbFile = directory => join(directory, 'tasks.sqlite');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const usage = 'start | init HOME REPO BASE_SHA [SOURCE_STATE] | serve HOME PORT | promote HOME REPO CANDIDATE_SHA | rollback HOME | restart HOME | status HOME';
const json = value => JSON.stringify(value) + '\n';
const exists = async path => stat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; });

async function writeJson(file, data) {
  const temp = file + '.' + randomUUID();
  await writeFile(temp, json(data), { mode: 0o600 });
  await rename(temp, file);
}

function lockRelease() {
  const db = new DatabaseSync(join(home, 'owner.sqlite'));
  try { db.exec('BEGIN EXCLUSIVE'); } catch { db.close(); throw new Error('此发布目录已有发布控制器'); }
  return db;
}

async function socketPath() {
  // A private short path also works when HOME exceeds the macOS Unix socket path limit.
  const directory = join('/tmp', 'multiagenter-p1-' + process.getuid());
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await stat(directory);
  if (info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('发布控制目录权限不正确');
  return join(directory, sha256(await realpath(home)).slice(0, 32) + '.sock');
}

const git = (cwd,...args) => gitCommand(cwd,args);

async function stage(repo, sha, active) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha || '')) throw new Error('需提供完整的 Git 提交 SHA');
  const source = assertSourceDirectory(repo);
  if (await git(source, 'rev-parse', '--verify', sha + '^{commit}') !== sha) throw new Error('指定版本不是提交');
  if (await git(source,'rev-parse','--show-toplevel')!==source || !await frameworkBaseline(source,sha))
    throw new Error('只允许从经过检查的本体 Git 根发布。');
  if (active) await git(source,'merge-base','--is-ancestor',active,sha);
  const finalDir = version(sha);
  assertSourceDirectory(finalDir);
  if (!(await exists(finalDir))) {
    const directory = await mkdtemp(join(home, 'versions', '.staging-'));
    try {
      await git(directory, 'init', '--quiet', ...(sha.length === 64 ? ['--object-format=sha256'] : []));
      await git(directory, 'fetch', '--quiet', '--no-tags', '--', source, sha);
      await git(directory, 'checkout', '--quiet', '--detach', sha);
      // Install this exact release's lockfile with a prewarmed cache.
      await exec('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: directory, timeout: 120000 });
      await rename(directory, finalDir);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  await verifyVersion(sha);
  return finalDir;
}
async function verifyVersion(sha) {
  if (await git(version(sha), 'rev-parse', 'HEAD') !== sha || await git(version(sha), 'status', '--porcelain')) {
    throw new Error('发布目录与固定提交不符 ' + sha);
  }
}

function inspectState(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, data FROM tasks ORDER BY id').all();
    const tasks = rows.map(row => JSON.parse(row.data));
    return { count: rows.length, digest: sha256(JSON.stringify(rows)), busy: tasks.filter(task => ['queued', 'planning', 'implementing'].includes(task.status)).map(task => task.id) };
  } finally { db.close(); }
}
async function copyDb(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try { await backup(db, destination); } finally { db.close(); }
  return inspectState(destination);
}
function idle(snapshot) {
  if (snapshot.busy.length) throw new Error('有任务正在排队或执行，请稍后切换：' + snapshot.busy.join(', '));
}
async function restore(file) {
  // Both controllers are stopped. A completed SQLite backup contains all committed WAL pages.
  const replacement = dbFile(state) + '.restore-' + randomUUID();
  await copyFile(file, replacement);
  for (const suffix of ['-shm', '-wal']) await rm(dbFile(state) + suffix, { force: true });
  await rename(replacement, dbFile(state));
}
async function initialize(repo, sha, existingState) {
  assertStateDirectory(home);
  assertStateDirectory(state);
  if (existingState) assertStateDirectory(existingState);
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lock = lockRelease();
  try {
    if (await exists(manifest)) throw new Error('发布目录已初始化');
    await mkdir(join(home, 'versions'), { recursive: true });
    await mkdir(dirname(gate), { recursive: true });
    await copyFile(new URL('./accept-p1.mjs', import.meta.url), gate);
    await stage(repo, sha);
    if (existingState) {
      if (await exists(dbFile(state))) throw new Error('目标状态库已存在，不能覆盖已有任务');
      const transfer = await mkdtemp(join(home, '.import-'));
      try {
        idle(await copyDb(dbFile(resolve(existingState)), dbFile(transfer)));
        await mkdir(state, { recursive: true });
        await rename(dbFile(transfer), dbFile(state));
      } finally { await rm(transfer, { recursive: true, force: true }); }
    }
    const meta = { active: sha, previous: null, gateSha256: sha256(await readFile(gate)), history: [], pending: null };
    await writeJson(manifest, meta);
    return meta;
  } finally { lock.close(); }
}

async function childMain(directory, stateDir) {
  const { startServer } = await import(pathToFileURL(join(directory, 'server.mjs')));
  const server = await startServer({ port: 0, stateDir });
  let stopping;
  const stop = () => { stopping ??= server.close().finally(() => { if (process.connected) process.disconnect(); }); };
  process.once('SIGTERM', stop);
  process.once('disconnect', stop);
  if (process.connected) process.send({ url: server.url });
  else stop();
}

async function startController(sha, directory, previewHome) {
  assertStateDirectory(directory);
  await verifyVersion(sha);
  // Advanced releases may change server.mjs. Keep the publisher's runtime outside their module graph.
  const child = fork(script, ['_controller', version(sha), directory], {
    cwd: version(sha), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [],
    ...(previewHome ? {env:publicEnv(previewHome)} : {}),
  });
  const exited = once(child, 'exit');
  const timer = AbortSignal.timeout(20_000);
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try { await exited; } finally { clearTimeout(force); }
  }
  try {
    const ready = await Promise.race([once(child, 'message', { signal: timer }).then(([ready]) => ready),
      exited.then(([code, signal]) => { throw new Error('版本启动失败 ' + (signal || code)); })]);
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(ready.url)) throw new Error('控制器只能使用本机回环地址');
    const response = await fetch(ready.url + '/api/tasks', { signal: AbortSignal.timeout(5000), redirect:'error' });
    if (!response.ok || !Array.isArray((await response.json()).tasks)) throw new Error('任务 API 未就绪');
    return { child, stop, url: ready.url };
  } catch (error) { await stop(); throw error; }
}

async function testCandidate(meta, sha) {
  idle(inspectState(dbFile(state)));
  if (sha256(await readFile(gate)) !== meta.gateSha256) throw new Error('稳定端验收器已变动');
  const run = join(home, 'receipts', randomUUID());
  const preview = join(run, 'state');
  const previewHome = join(run,'home');
  await mkdir(preview,{recursive:true,mode:0o700});
  await mkdir(previewHome,{mode:0o700});
  const db = new DatabaseSync(dbFile(preview));
  try {
    const stamp='2026-01-01T00:00:00.000Z';
    const fixture={id:'synthetic',project:'Example',title:'Synthetic task',description:'Preview only',
      status:'delivered',route:'quick',createdAt:stamp,updatedAt:stamp};
    db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
    db.prepare('INSERT INTO tasks VALUES(?,?)').run(fixture.id,JSON.stringify(fixture));
  } finally { db.close(); }
  const snapshot = inspectState(dbFile(preview));
  const receipt = { protocol:bootstrapVersion, mode:'synthetic', sha, stable: meta.active,
    tree:await git(version(sha),'rev-parse','HEAD^{tree}'), gateSha256: meta.gateSha256, snapshot, passed: false };
  let service;
  try {
    service = await startController(sha, preview, previewHome);
    await exec(process.execPath, [gate, service.url, run], { cwd: dirname(gate), timeout: 120_000 });
    const checked = await readJson(join(run, 'acceptance.json'));
    if (checked.passed !== true || checked.url !== new URL(service.url).href || checked.acceptorSha256 !== meta.gateSha256) {
      throw new Error('外部验收回执不匹配');
    }
    for (const [route, name] of [['/', 'index.html'], ['/app.js', 'app.js'], ['/styles.css', 'styles.css']]) {
      if (checked.assets[route] !== sha256(await readFile(join(version(sha), 'public', name)))) throw new Error('浏览器所见资产与候选版本不一致 ' + route);
    }
    await service.stop();
    if (inspectState(dbFile(preview)).digest !== snapshot.digest) throw new Error('受验候选改变了合成任务数据');
    if (sha256(await readFile(gate)) !== meta.gateSha256) throw new Error('稳定端验收器已变动');
    await verifyVersion(sha);
    receipt.passed = true;
  } catch (error) {
    receipt.error = String(error.stderr || error.message).slice(-1800);
    throw new Error('候选验收未通过，记录见 ' + run + '。' + receipt.error);
  } finally {
    await service?.stop();
    await writeJson(join(run, 'gate.json'), receipt);
  }
  return run;
}

function proxy(req, res, upstream, publicPort) {
  const host = req.headers.host;
  const expected = ['localhost', '127.0.0.1'].some(name => host === name + ':' + publicPort || (publicPort === 80 && host === name));
  if (!expected || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
    res.writeHead(403); return res.end();
  }
  const target = new URL(upstream);
  const headers = { ...req.headers, host: target.host };
  if (headers.origin) headers.origin = target.origin;
  const forward = request({ hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers }, reply => {
    res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
  });
  forward.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
  res.on('close', () => forward.destroy());
  req.pipe(forward);
}
const listen = (server, ...args) => new Promise((ok, fail) => { server.once('error', fail); server.listen(...args, ok); });
const close = server => new Promise(ok => server.close(ok));

async function serve(port) {
  assertStateDirectory(home);
  assertStateDirectory(state);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效端口');
  const lock = lockRelease();
  const socket = await socketPath();
  let meta = await readJson(manifest);
  if (meta.pending) {
    await restore(meta.pending.backup);
    meta.pending = null;
    await writeJson(manifest, meta);
  }
  let current;
  let paused = false;
  let activeRequests = 0;
  let operation;
  const wall = createServer((req, res) => {
    if (paused || !current || current.child.exitCode !== null || current.child.signalCode) {
      res.writeHead(503, { 'Retry-After': '1' }); return res.end();
    }
    activeRequests++;
    res.once('close', () => { activeRequests--; });
    proxy(req, res, current.url, wall.address().port);
  });
  const status = () => ({ ...meta, url: 'http://127.0.0.1:' + wall.address().port, releasePath: version(meta.active), stateDir: state,
    controllerPid: current?.child.exitCode === null && !current.child.signalCode ? current.child.pid : null });
  async function transition(kind, parameters) {
    let target = meta.active;
    let receipt;
    if (kind === 'promote') {
      const [repo, sha] = parameters;
      await stage(repo, sha, meta.active);
      receipt = await testCandidate(meta, sha);
      target = sha;
      if (target === meta.active) throw new Error('此版本已经激活');
    } else if (kind === 'rollback') {
      target = meta.previous;
      if (!target) throw new Error('没有可回滚的稳定版本');
      await verifyVersion(target);
    } else if (kind !== 'restart') throw new Error('未知操作');
    paused = true;
    let recovery;
    try {
      const end = Date.now() + 10000;
      while (activeRequests && Date.now() < end) await delay(20);
      if (activeRequests) throw new Error('HTTP 请求尚未完成，请重试');
      if (kind !== 'restart') idle(inspectState(dbFile(state)));
      await current?.stop();
      current = null;
      if (kind === 'restart') {
        current = await startController(target, state);
        return status();
      }
      const recoveryFile = join(home, 'backups', randomUUID() + '.sqlite');
      const before = await copyDb(dbFile(state), recoveryFile);
      recovery = recoveryFile;
      meta.pending = { from: meta.active, to: target, backup: recoveryFile };
      await writeJson(manifest, meta);
      current = await startController(target, state);
      const after = inspectState(dbFile(state));
      if (before.digest !== after.digest) throw new Error('切换前后任务数据不一致');
      const event = { kind, at: new Date().toISOString(), from: meta.active, to: target, before, after, backup: recoveryFile, receipt };
      const next = { ...meta, active: target, previous: meta.active, history: [...meta.history, event], pending: null };
      await writeJson(manifest, next);
      meta = next;
      return status();
    } catch (error) {
      if (recovery) { await current?.stop(); current = null; await restore(recovery); }
      if (!current) current = await startController(meta.active, state);
      if (meta.pending) { meta.pending = null; await writeJson(manifest, meta); }
      throw error;
    } finally { paused = false; }
  }
  const control = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') throw new Error('需要 POST');
      let payload = '';
      for await (const chunk of req) { payload += chunk; if (payload.length > 32768) throw new Error('命令过长'); }
      const { command, parameters } = JSON.parse(payload);
      if (command === 'status') return res.end(json(status()));
      if (operation) throw new Error('另一项发布操作正在执行');
      operation = transition(command, parameters).finally(() => { operation = null; });
      res.end(json(await operation));
    } catch (error) { res.writeHead(409); res.end(json({ error: error.message })); }
  });
  try {
    await listen(wall, port, '127.0.0.1');
    current = await startController(meta.active, state);
    await rm(socket, { force: true });
    await listen(control, socket);
    console.log(json(status()).trimEnd());
    await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
  } finally {
    await close(control);
    try { await operation; } catch { /* The requester receives the failure. */ }
    paused = true;
    await close(wall);
    await current?.stop();
    await rm(socket, { force: true });
    lock.close();
  }
}

async function command(command, parameters) {
  const socket = await socketPath();
  return new Promise((ok, fail) => {
    const req = request({ socketPath: socket, path: '/', method: 'POST' }, async res => {
      try {
        let body = '';
        for await (const chunk of res) body += chunk;
        const data = JSON.parse(body);
        if (res.statusCode !== 200) throw new Error(data.error);
        ok(data);
      } catch (error) { fail(error); }
    });
    req.on('error', fail);
    req.end(json({ command, parameters }));
  });
}

try {
  if (action === 'start' && !location) {
    if (!process.env.MULTIAGENTER_STATE_DIR && await exists(manifest)) {
      await serve(Number(process.env.PORT ?? 4317));
    } else {
      const { startServer } = await import('../server.mjs');
      const single = await startServer();
      console.log('项目分发墙 ' + single.url);
      await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
      await single.close();
    }
  } else if (action === '_controller') await childMain(location, args[0]);
  else if (action === 'init' && location && [2, 3].includes(args.length)) console.log(json(await initialize(...args)).trimEnd());
  else if (action === 'serve' && location && args.length === 1) await serve(Number(args[0]));
  else if (action === 'promote' && location && args.length === 2) console.log(json(await command(action, [resolve(args[0]), args[1]])).trimEnd());
  else if (['rollback', 'restart', 'status'].includes(action) && location && args.length === 0) console.log(json(await command(action, [])).trimEnd());
  else throw new Error(usage);
} catch (error) { console.error(error.message); process.exitCode = 1; }
