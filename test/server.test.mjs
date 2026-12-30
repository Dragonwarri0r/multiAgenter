import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.mjs';

const baseline = 'a'.repeat(40);
const plan = { summary: '给列表增加说明', steps: ['修改文案'], tests: ['node --test'] };
const passing = { command: 'node --test', passed: true, output: 'ok 1' };
const candidate = { summary: '说明已更新', tests: [passing], commit: 'b'.repeat(40) };
const resolveWorkspace = async workspace => ({ workspace, baseline });

async function request(url, path, input) {
  const response = await fetch(url + path, input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  return { status: response.status, body: await response.json() };
}

async function createTask(url, workspace) {
  const { status, body } = await request(url, '/api/tasks', {
    project: '工作台', title: '更新卡片', description: '补充自测说明', workspace,
  });
  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(body.task.baseline, baseline);
  return body.task.id;
}

async function waitForStatus(url, id, expected) {
  const until = Date.now() + 4000;
  let task;
  do {
    const { status, body } = await request(url, '/api/tasks');
    assert.equal(status, 200);
    task = body.tasks.find(item => item.id === id);
    if (task?.status === expected) return task;
    await delay(10);
  } while (Date.now() < until);
  assert.fail('未达到状态 ' + expected + '：' + JSON.stringify(task));
}

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'multiagenter-controller-'));
  let server;
  async function stop() {
    if (server) {
      await server.close();
      server = undefined;
    }
  }
  t.after(async () => {
    await stop();
    await rm(stateDir, { recursive: true, force: true });
  });
  return {
    stateDir, stop,
    async start(executor) {
      server = await startServer({ port: 0, stateDir, resolveWorkspace, executor });
      return server.url;
    },
  };
}

test('真实 HTTP 提交、等待确认重启、并发确认只实施一次且持久保留候选证据', async t => {
  const environment = await fixture(t);
  const workspace = join(environment.stateDir, 'repo');
  let plans = 0;
  const implementations = [];
  const executor = {
    async plan(args) {
      plans++;
      assert.equal(args.baseline, baseline);
      args.onThread('planning-thread');
      return plan;
    },
    async implement(args) {
      implementations.push(args);
      args.onThread('implementation-thread');
      return candidate;
    },
  };
  let url = await environment.start(executor);
  for (const [asset, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/styles.css', 'text/css']]) {
    const assetResponse = await fetch(url + asset);
    assert.equal(assetResponse.status, 200);
    assert.ok(assetResponse.headers.get('content-type').includes(type));
    assert.ok((await assetResponse.text()).length > 0);
  }
  const id = await createTask(url, workspace);
  const waiting = await waitForStatus(url, id, 'awaiting_approval');
  assert.deepEqual(waiting.plan, plan);
  assert.equal(waiting.planThreadId, 'planning-thread');
  assert.equal(waiting.worktree, null);
  assert.equal(waiting.approvedVersion, null);
  assert.equal(implementations.length, 0);
  await assert.rejects(startServer({ port: 0, stateDir: environment.stateDir, executor, resolveWorkspace }), /控制进程/);

  await environment.stop();
  url = await environment.start(executor);
  assert.deepEqual(await waitForStatus(url, id, 'awaiting_approval'), waiting);
  const approvePath = '/api/tasks/' + id + '/approve';
  assert.equal((await request(url, approvePath, { planVersion: 0 })).status, 409);
  assert.equal(implementations.length, 0);
  const approvals = await Promise.all([1, 2].map(() => request(url, approvePath, { planVersion: waiting.planVersion })));
  assert.deepEqual(approvals.map(item => item.status).sort(), [200, 409]);
  const delivered = await waitForStatus(url, id, 'delivered');
  assert.equal(delivered.approvedVersion, waiting.planVersion);
  assert.ok(Date.parse(delivered.approvedAt));
  assert.deepEqual(delivered.candidate, candidate);
  assert.equal(delivered.implementationThreadId, 'implementation-thread');
  assert.equal(plans, 1);
  assert.equal(implementations.length, 1);
  const [run] = implementations;
  assert.equal(run.baseline, baseline);
  assert.equal(run.workspace, workspace);
  assert.equal(run.worktree, delivered.worktree);
  assert.notEqual(run.worktree, workspace);
  assert.deepEqual(run.plan, waiting.plan);

  await environment.stop();
  url = await environment.start(executor);
  assert.deepEqual(await waitForStatus(url, id, 'delivered'), delivered);
  assert.equal((await request(url, approvePath, { planVersion: 1 })).status, 409);
});

test('规划阻塞重新生成方案，实施自测失败保留证据，重试使用新工作树', async t => {
  const environment = await fixture(t);
  let planRuns = 0;
  const worktrees = [];
  const failureTests = [{ command: 'node --test', passed: false, output: 'expected 1, received 0' }];
  const executor = {
    async plan({ onThread }) {
      onThread('plan-' + ++planRuns);
      if (planRuns === 1) throw new Error('执行服务暂时不可用');
      return plan;
    },
    async implement({ worktree, onThread }) {
      worktrees.push(worktree);
      onThread('impl-' + worktrees.length);
      if (worktrees.length === 1) throw Object.assign(new Error('自测失败'), { tests: failureTests });
      return candidate;
    },
  };
  const url = await environment.start(executor);
  const id = await createTask(url, join(environment.stateDir, 'repo'));
  const path = '/api/tasks/' + id;
  const failedPlan = await waitForStatus(url, id, 'blocked');
  assert.equal(failedPlan.error, '执行服务暂时不可用');
  assert.equal(failedPlan.approvedAt, null);
  assert.equal(failedPlan.plan, null);
  assert.equal((await request(url, path + '/retry', {})).status, 200);
  const waiting = await waitForStatus(url, id, 'awaiting_approval');
  assert.equal(waiting.previousAttempts[0].threadId, 'plan-1');
  assert.equal(waiting.planThreadId, 'plan-2');
  assert.equal((await request(url, path + '/approve', { planVersion: waiting.planVersion })).status, 200);
  const failedRun = await waitForStatus(url, id, 'blocked');
  assert.equal(failedRun.approvedVersion, waiting.planVersion);
  assert.deepEqual(failedRun.failureTests, failureTests);
  assert.equal(failedRun.candidate, null);
  assert.equal((await request(url, path + '/retry', {})).status, 200);
  const delivered = await waitForStatus(url, id, 'delivered');
  assert.equal(delivered.previousAttempts[1].threadId, 'impl-1');
  assert.equal(delivered.previousAttempts[1].worktree, failedRun.worktree);
  assert.deepEqual(delivered.previousAttempts[1].tests, failureTests);
  assert.equal(delivered.approvedAt, failedRun.approvedAt);
  assert.deepEqual(delivered.candidate, candidate);
  assert.equal(planRuns, 2);
  assert.equal(worktrees.length, 2);
  assert.notEqual(worktrees[0], worktrees[1]);
  assert.equal((await request(url, path + '/retry', {})).status, 409);
});

test('实施中控制进程退出，重启后保留现场并等待手动重试', async t => {
  const environment = await fixture(t);
  // Drive a separate controller process so the recovery path sees an actual unclean exit.
  const serverModule = new URL('../server.mjs', import.meta.url).href;
  const program = `
    import { startServer } from ${JSON.stringify(serverModule)};
    const server = await startServer({
      port: 0, stateDir: process.argv[1],
      resolveWorkspace: async workspace => ({ workspace, baseline: ${JSON.stringify(baseline)} }),
      executor: {
        plan: async () => (${JSON.stringify(plan)}),
        implement: async ({ onThread }) => { onThread('interrupted-thread'); await new Promise(() => {}); },
      },
    });
    process.stdout.write(server.url + '\\n');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, environment.stateDir], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'exit');
  const exitChild = () => { child.kill('SIGKILL'); return closed; };
  t.after(exitChild);
  const url = await Promise.race([
    once(child.stdout, 'data').then(([chunk]) => chunk.toString().trim()),
    closed.then(([code]) => { throw new Error('控制子进程在启动阶段退出 ' + code); }),
  ]);
  const id = await createTask(url, join(environment.stateDir, 'repo'));
  const path = '/api/tasks/' + id;
  const waiting = await waitForStatus(url, id, 'awaiting_approval');
  assert.equal((await request(url, path + '/approve', { planVersion: waiting.planVersion })).status, 200);
  const interrupted = await waitForStatus(url, id, 'implementing');
  await exitChild();

  let restarts = 0;
  const restoredUrl = await environment.start({
    plan: async () => { throw new Error('方案已经确认'); },
    implement: async () => { restarts++; return candidate; },
  });
  const recovered = await waitForStatus(restoredUrl, id, 'blocked');
  assert.match(recovered.error, /中断/);
  assert.equal(recovered.worktree, interrupted.worktree);
  assert.equal(recovered.approvedAt, interrupted.approvedAt);
  assert.equal(recovered.implementationThreadId, 'interrupted-thread');
  assert.equal(restarts, 0);
  assert.equal((await request(restoredUrl, path + '/retry', {})).status, 200);
  const delivered = await waitForStatus(restoredUrl, id, 'delivered');
  assert.equal(restarts, 1);
  assert.notEqual(delivered.worktree, recovered.worktree);
  assert.deepEqual(delivered.candidate, candidate);
});

test('自动卡 HTTP 补充情况、产物确认与重复请求保护',async t=>{
  const environment=await fixture(t);
  let turns=0;
  const url=await environment.start({
    plan() {
      if (!turns++) return {route:'answer',summary:'已核对影响'};
      if (turns===2) return {route:'delegate',summary:'补需求',jobs:[{kind:'product',owner:'需求',goal:'明确范围'}]};
      return {route:'quick',reason:'已有需求',...plan,observations:[]};
    },
    product:({version})=>({ref:'test',version,summary:'需求已整理',digest:'digest',body:'范围'}),
  });
  const {body:{task}}=await request(url,'/api/tasks',{route:'auto',workspace:'/repo',description:'先看影响'});
  const path='/api/tasks/'+task.id;
  const reply=await waitForStatus(url,task.id,'answered');
  const note={revision:reply.lead.revision,note:'补需求'};
  assert.equal((await request(url,path+'/replan',note)).status,200);
  assert.equal((await request(url,path+'/replan',note)).status,409);
  const review=await waitForStatus(url,task.id,'awaiting_approval');
  assert.equal((await request(url,path+'/approve',{planVersion:0})).status,409);
  const accept={revision:review.lead.revision,jobId:'w1',actor:'审阅人'};
  assert.equal((await request(url,path+'/confirm-work',accept)).status,200);
  assert.equal((await request(url,path+'/confirm-work',accept)).status,409);
  const proposal=await waitForStatus(url,task.id,'awaiting_approval');
  assert.equal(proposal.delivery.approvals[0].actor,'审阅人');
  assert.deepEqual(proposal.plan.updates,['补需求']);
  assert.equal(proposal.plan.inputs[0].id,'w1');
});
