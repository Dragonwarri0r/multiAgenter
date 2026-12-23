import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createController } from '../controller.mjs';

const base = 'a'.repeat(40);
const input = { route: 'standard', project: '工作台', title: '任务定位链接', description: '从链接打开任务', workspace: '/repo' };
const team = { summary: '产品与设计并行，开发根据确认版实施', roles: ['product', 'design', 'engineering'] };
function product(version) {
  return { version, ref: 'docspace/document/' + version, digest: 'p-' + version, body: '支持任务定位与回到列表' };
}
function design(version, changed = version !== 1) {
  const parts = [{ id: 'valid-link', digest: 'detail-content' },
    { id: 'missing-link', digest: changed ? 'list-notice' : 'modal-notice' }];
  return { version, ref: 'design/file/' + version, digest: 'd-' + version, spec: { screens: parts }, parts };
}
function makeExecutor(overrides = {}) {
  return {
    proposeTeam: async () => team,
    product: async ({ version }) => product(version),
    design: async ({ version }) => design(version),
    plan: async ({ version, inputs }) => ({ summary: '计划 v' + version, steps: ['修改入口'], tests: ['node --test'],
      document: { ref: 'docspace/plan/' + version }, packages: inputs.design.parts.map(p => p.id + ':' + p.digest) }),
    implement: async () => ({ summary: '可访问任务定位链接', commit: 'b'.repeat(40), tests: [{ command:'node --test', passed: true }] }),
    ...overrides,
  };
}

async function fixture(t, executor) {
  const stateDir = await mkdtemp(join(tmpdir(), 'multiagenter-p2-flow-'));
  let controller;
  const open = () => {
    controller = createController({ stateDir, executor, resolveWorkspace: workspace => ({ workspace, baseline: base }) });
    return controller;
  };
  const close = async () => {
    if (controller) { await controller.close(); controller = undefined; }
  };
  t.after(async () => { await close(); await rm(stateDir, { recursive: true, force: true }); });
  const first = open();
  const { id } = await first.create(input);
  const latest = () => controller.get(id);
  async function until(check) {
    await t.waitFor(() => assert.ok(check(latest()), '阶段未就绪'), { interval: 3, timeout: 2500 });
    return latest();
  }
  const confirm = (stage, version = 1, parts) => controller.confirm(id, { stage, version, parts, actor: '验收操作者' });
  const revise = (version, parts = ['missing-link']) => controller.reviseDesign(id, { version, parts, note: '缺失任务改为列表提示' });
  return { id, first, latest, until, confirm, revise, close, open };
}

async function approveInputs(f) {
  await f.until(task => task.workflow.team.state === 'review');
  f.confirm('team');
  await f.until(task => task.workflow.product.state === 'review' && task.workflow.design.state === 'review');
  f.confirm('product');
  f.confirm('design');
}

test('停止同时取消产品和设计会话，已确认组队保留，恢复调度后只在单卡重试时重新派工', async t => {
  const signals = [];
  const work = method => async ({version, signal}) => {
    signals.push(signal);
    if (version === 1) await delay(60_000,undefined,{signal});
    return method(version);
  };
  const f = await fixture(t,makeExecutor({product:work(product), design:work(design)}));
  await f.until(task=>task.workflow.team.state==='review');
  f.confirm('team');
  await t.waitFor(()=>assert.equal(signals.length,2));
  const before = f.latest().workflow.team;
  f.first.stopAll();
  assert.ok(signals.every(signal=>signal.aborted));
  await t.waitFor(()=>assert.equal(f.first.executionState().stopping,false));
  f.first.resumeExecution();
  const stopped=f.latest();
  assert.equal(stopped.workflow.product.state,'blocked');
  assert.equal(stopped.workflow.design.state,'blocked');
  assert.deepEqual(stopped.workflow.team,before);
  assert.equal(signals.length,2);
  f.first.retry(f.id);
  await f.until(task=>task.workflow.design.state==='review' && task.workflow.product.state==='review');
  assert.equal(signals.length,4);
});

test('组队、并行制品和技术方案逐版确认；设计改版只重开有变化的分区与引用项', async t => {
  const designGate = Promise.withResolvers();
  const productGate = Promise.withResolvers();
  const calls = { product: 0, design: 0, implement: 0 };
  const executor = makeExecutor({
    product: async ({ version, onThread }) => { calls.product++; onThread('product-1'); await productGate.promise; return product(version); },
    design: async ({ version, onThread, previous, changedParts }) => {
      calls.design++; onThread('design-' + version);
      if (version === 1) await designGate.promise;
      else { assert.equal(previous.version, version - 1); assert.deepEqual(changedParts, ['missing-link']); }
      return design(version);
    },
    implement: async args => {
      calls.implement++;
      assert.equal(args.task.approvedVersion, 2);
      assert.deepEqual(args.inputs, args.task.workflow.planInputs);
      return { summary: '完成', commit: 'c'.repeat(40), tests: [{ command:'node --test', passed: true }] };
    },
  });
  const f = await fixture(t, executor);
  await f.until(task => task.workflow.team.state === 'review');
  assert.deepEqual(calls, { product: 0, design: 0, implement: 0 });
  assert.throws(() => f.confirm('product'), { status: 409 });
  assert.throws(() => f.first.approve(f.id, 0), { status: 409 });
  f.confirm('team');
  await f.until(task => task.workflow.product.state === 'running' && task.workflow.design.state === 'running');
  assert.equal(f.latest().worktree, null);
  productGate.resolve();
  await f.until(task => task.workflow.product.state === 'review');
  f.confirm('product');
  assert.equal(f.latest().workflow.design.state, 'running');
  assert.equal(f.latest().planVersion, 0);
  designGate.resolve();
  await f.until(task => task.workflow.design.state === 'review');
  const originalProduct = f.latest().workflow.product;
  f.confirm('design', 1, ['valid-link']);
  assert.equal(f.latest().plan, null);
  assert.equal(f.latest().workflow.design.state, 'review');
  f.confirm('design', 1, ['missing-link']);
  const v1 = await f.until(task => task.plan?.document.ref === 'docspace/plan/1');
  const retained = v1.workflow.design.parts[0];
  assert.equal(v1.workflow.planInputs.baseline, base);
  assert.equal(v1.worktree, null);
  f.revise(1);
  assert.throws(() => f.first.approve(f.id, 1), { status: 409 });
  const newDraft = await f.until(task => task.workflow.design.version === 2 && task.workflow.design.state === 'review');
  assert.deepEqual(newDraft.workflow.design.parts[0], retained);
  assert.equal(newDraft.workflow.design.parts[1].approvedAt, null);
  assert.equal(newDraft.workflow.product.threadId, 'product-1');
  assert.deepEqual(newDraft.workflow.product, originalProduct);
  assert.deepEqual(newDraft.workflow.team, v1.workflow.team);
  assert.deepEqual(newDraft.workflow.history.find(entry => entry.stage === 'plan').artifact, v1.plan);
  assert.equal(newDraft.plan, null);
  assert.equal(newDraft.candidate, null);
  assert.throws(() => f.confirm('design', 1), { status: 409 });
  assert.throws(() => f.confirm('design', 2, ['valid-link']), { status: 409 });
  f.confirm('design', 2, ['missing-link']);
  const v2 = await f.until(task => task.planVersion === 2 && task.status === 'awaiting_approval');
  assert.equal(v2.workflow.planInputs.product.ref, v1.workflow.planInputs.product.ref);
  assert.equal(v2.workflow.planInputs.design.version, 2);
  assert.deepEqual(v2.workflow.planInputs.design.parts.map(p => p.approvedVersion), [1, 2]);
  assert.throws(() => f.first.approve(f.id, 1), { status: 409 });
  assert.equal(calls.implement, 0);
  f.first.approve(f.id, 2, '验收操作者');
  const delivered = await f.until(task => task.status === 'delivered');
  assert.deepEqual(calls, { product: 1, design: 2, implement: 1 });
  assert.equal(delivered.candidate.commit, 'c'.repeat(40));
  assert.equal(delivered.workflow.candidateInputs.planVersion, 2);
  assert.equal(delivered.workflow.candidateInputs.design.parts[0].approvedVersion, 1);
  // A post-delivery revision must remove the old candidate from current results but preserve its evidence.
  f.revise(2);
  const reopened = f.latest();
  assert.equal(reopened.candidate, null);
  assert.equal(reopened.approvedVersion, null);
  assert.deepEqual(reopened.workflow.history.find(e => e.stage === 'implementation').candidate, delivered.candidate);
});

test('正在规划时改版会拒绝迟到的线程和结果，并为重做的文档使用新版本', async t => {
  const late = Promise.withResolvers();
  const plan = makeExecutor().plan;
  const f = await fixture(t, makeExecutor({
    plan: async args => {
      if (args.version === 1) {
        await late.promise;
        args.onThread('obsolete-thread');
        return { summary: '旧方案' };
      }
      args.onThread('new-thread');
      return plan(args);
    },
  }));
  await approveInputs(f);
  await f.until(task => task.status === 'planning' && task.planVersion === 1);
  f.revise(1);
  late.resolve();
  const current = await f.until(task => task.workflow.design.state === 'review');
  assert.equal(current.plan, null);
  assert.equal(current.planThreadId, null);
  assert.equal(current.workflow.history.find(e => e.stage === 'plan').inputs.design.version, 1);
  f.confirm('design', 2);
  const newPlan = await f.until(task => task.plan?.summary === '计划 v2');
  assert.equal(newPlan.planThreadId, 'new-thread');
  assert.equal(newPlan.workflow.planInputs.design.version, 2);
});

test('独立角色中断后可重试；重启保留另一个角色的制品与签署', async t => {
  let designs = 0;
  const f = await fixture(t, makeExecutor({
    design: async ({ signal, version }) => {
      designs++;
      if (designs === 1) await delay(60_000, undefined, { signal });
      return design(version, false);
    },
  }));
  await f.until(task => task.workflow.team.state === 'review');
  f.confirm('team');
  await f.until(task => task.workflow.design.state === 'running' && task.workflow.product.state === 'review');
  f.confirm('product');
  const original = f.latest().workflow.product;
  await f.close();
  const resumed = f.open();
  assert.equal(f.latest().status, 'blocked');
  assert.deepEqual(f.latest().workflow.product, original);
  resumed.retry(f.id);
  const latest = await f.until(task => task.workflow.design.state === 'review');
  assert.equal(designs, 2);
  assert.equal(latest.workflow.design.version, 2);
  assert.deepEqual(latest.workflow.product, original);
  assert.equal(latest.planVersion, 0);
});

test('超出指定设计分区的改动不能被确认；重试只运行受阻分支', async t => {
  const f = await fixture(t, makeExecutor({
    design: async ({ version }) => {
      const draft = design(version);
      if (version === 2) draft.parts[0].digest = 'unexpected-change';
      return draft;
    },
  }));
  await approveInputs(f);
  await f.until(task => task.plan !== null);
  f.revise(1);
  const blocked = await f.until(task => task.workflow.design.state === 'blocked');
  assert.match(blocked.error, /范围以外/);
  assert.throws(() => f.confirm('design', 2), { status: 409 });
  f.first.retry(f.id);
  const repaired = await f.until(task => task.workflow.design.state === 'review');
  assert.equal(repaired.workflow.design.version, 3);
  assert.equal(repaired.workflow.design.parts[0].approvedVersion, 1);
  assert.equal(repaired.workflow.product.approvedAt, blocked.workflow.product.approvedAt);
});
