// Run explicitly with `node scripts/verify-p0.mjs`. Uses the authenticated Codex SDK twice.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const appRoot = fileURLToPath(new URL('../', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'multiagenter-p0-')));
const state = join(root, 'state');
const source = join(root, 'source');
const evidencePath = join(root, 'evidence.json');
const evidence = { startedAt: new Date().toISOString(), state, source, checkpoints: [] };
const testCommand = 'node --test clamp.test.mjs';
const requireSdk = createRequire(import.meta.resolve('@openai/codex-sdk'));
const cli = process.env.MULTIAGENTER_CODEX_PATH || requireSdk.resolve('@openai/codex/bin/codex.js');
const abort = new AbortController();
let server;
let base;

function checkpoint(label, details = {}) {
  evidence.checkpoints.push({ label, at: new Date().toISOString(), ...details });
  console.log(label);
}
async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=P0 Verification',
    '-c', 'user.email=p0@localhost', '-c', 'commit.gpgSign=false', ...args], { cwd });
  return stdout.trim();
}
async function createFixture() {
  await mkdir(source);
  await git(source, 'init', '--quiet');
  await writeFile(join(source, 'clamp.mjs'), 'export function clamp(value, min, max) {\n  return Math.max(min, value);\n}\n');
  await writeFile(join(source, 'clamp.test.mjs'), [
    "import test from 'node:test';", "import assert from 'node:assert/strict';", "import { clamp } from './clamp.mjs';",
    "test('clamp respects both inclusive bounds', () => {", '  assert.equal(clamp(-1, 0, 10), 0);',
    '  assert.equal(clamp(5, 0, 10), 5);', '  assert.equal(clamp(12, 0, 10), 10);', '});', '',
  ].join('\n'));
  await git(source, 'add', '.');
  await git(source, 'commit', '--quiet', '-m', 'Fixture with an upper-bound defect');
  return git(source, 'rev-parse', 'HEAD');
}
async function startServer() {
  server = spawn(process.execPath, ['server.mjs'], { cwd: appRoot, env: { ...process.env, PORT: '0', MULTIAGENTER_STATE_DIR: state }, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  let output = '';
  server.stdout.on('data', chunk => {
    appendFileSync(join(root, 'server.log'), chunk);
    output += chunk.toString();
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (url) ready.resolve(url[0]);
  });
  server.stderr.on('data', chunk => appendFileSync(join(root, 'server.log'), chunk));
  server.on('error', ready.reject);
  server.once('exit', (code, signal) => ready.reject(new Error(`本地服务退出 (${code ?? signal})，见 server.log。`)));
  const timer = setTimeout(() => ready.reject(new Error('本地服务启动超时，见 server.log。')), 15_000);
  try { base = await ready.promise; } finally { clearTimeout(timer); }
}
async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill('SIGTERM');
  const force = setTimeout(() => server.kill('SIGKILL'), 5000);
  try { await exited; } finally { clearTimeout(force); }
}
async function api(path, body) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', Origin: base },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(`接口 ${path} 返回 ${response.status}：${JSON.stringify(payload)}`);
  return payload;
}
async function waitForState(id, expected) {
  const deadline = Date.now() + 10 * 60_000;
  let previous;
  while (Date.now() < deadline) {
    const { tasks } = await api('/api/tasks');
    const task = tasks.find(item => item.id === id);
    assert.ok(task, '提交的任务应可查询');
    evidence.lastTask = task;
    if (task.status !== previous) {
      checkpoint(`任务状态 ${task.status}`);
      previous = task.status;
    }
    if (task.status === 'blocked') throw new Error(`SDK 任务受阻：${JSON.stringify(task.error)}`);
    if (task.status === expected) return task;
    await delay(750, undefined, { signal: abort.signal });
  }
  throw new Error(`等待 ${expected} 超过 10 分钟。`);
}
async function assertApprovalGate(task) {
  assert.equal(task.status, 'awaiting_approval');
  assert.equal(task.approvedVersion, null);
  assert.equal(task.worktree, null);
  assert.equal(task.candidate, null);
  await assert.rejects(access(join(state, 'worktrees', task.id)), { code: 'ENOENT' });
}
async function measure(cwd) {
  // Separate cases, outside the model's self-test. Run candidate code in a read-only OS sandbox.
  const probe = "import { clamp } from './clamp.mjs'; console.log(JSON.stringify([clamp(-11,-5,6),clamp(3,-5,6),clamp(19,-5,6)]));";
  const args = ['sandbox', '-c', 'sandbox_mode="read-only"', '--', process.execPath, '--input-type=module', '-e', probe];
  const { stdout } = await exec(cli, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME }, timeout: 15_000 });
  return JSON.parse(stdout);
}

process.once('SIGINT', () => abort.abort());
process.once('SIGTERM', () => abort.abort());
console.log(`验收证据目录 ${root}`);
try {
  const baseline = await createFixture();
  evidence.baseline = baseline;
  const original = await measure(source);
  assert.deepEqual(original, [-5, 3, 19]);
  checkpoint('原始工程重现上限缺陷', { original });
  await startServer();
  const { task } = await api('/api/tasks', {
    project: 'P0 验收样例', title: '修复 clamp 的上限约束', workspace: source,
    description: `请仅修改 clamp.mjs 内的 clamp 函数，让超过 max 的输入返回 max，保留下界及区间内行为。使用仓库自带测试；方案 tests 字段只列一条原样命令 ${testCommand}，无需安装依赖。`,
  });
  const waiting = await waitForState(task.id, 'awaiting_approval');
  await assertApprovalGate(waiting);
  assert.equal(waiting.baseline, baseline);
  assert.deepEqual(waiting.plan.tests, [testCommand]);
  evidence.plan = waiting.plan;
  await stopServer();
  await startServer();
  const resumed = (await api('/api/tasks')).tasks.find(item => item.id === task.id);
  await assertApprovalGate(resumed);
  assert.equal(resumed.planVersion, waiting.planVersion);
  assert.deepEqual(resumed.plan, waiting.plan);
  checkpoint('重启后方案版本相同，仍待确认，尚无实施工作树', { taskId: task.id, planVersion: resumed.planVersion });
  await api(`/api/tasks/${task.id}/approve`, { planVersion: resumed.planVersion });
  const delivered = await waitForState(task.id, 'delivered');
  assert.equal(delivered.approvedVersion, resumed.planVersion);
  assert.deepEqual(delivered.candidate.tests.map(({ command, passed }) => ({ command, passed })), [{ command: testCommand, passed: true }]);
  const { worktree, candidate } = delivered;
  assert.equal(await git(worktree, 'rev-parse', 'HEAD'), candidate.commit);
  assert.equal(await git(worktree, 'rev-parse', 'HEAD^'), baseline);
  assert.equal(await git(worktree, 'status', '--porcelain'), '');
  assert.equal(await git(worktree, 'diff', '--name-only', baseline, candidate.commit), 'clamp.mjs');
  assert.equal(await git(source, 'rev-parse', 'HEAD'), baseline);
  assert.equal(await git(source, 'status', '--porcelain'), '');
  const originalAfter = await measure(source);
  const candidateAfter = await measure(worktree);
  assert.deepEqual(originalAfter, original);
  assert.deepEqual(candidateAfter, [-5, 3, 6]);
  checkpoint('独立只读验证通过，候选修复上限，原工程仍在原基线', { originalAfter, candidateAfter, commit: candidate.commit, worktree });
  evidence.result = 'passed';
} catch (error) {
  evidence.result = 'failed';
  evidence.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await stopServer();
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`验收结果 ${evidence.result} · ${evidencePath}`);
}
