import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { createController } from '../controller.mjs';

const plan = { summary: '更新说明', steps: ['更新文案'], tests: ['node --test'] };
const input = { project: '工作台', title: '更新说明', description: '补充界面说明', workspace: '/repo' };

function openController(t, executor, runTimeoutMs) {
  const stateDir = mkdtempSync(join(tmpdir(), 'multiagenter-queue-'));
  const controller = createController({
    stateDir, executor, runTimeoutMs,
    resolveWorkspace: workspace => ({ workspace, baseline: 'a'.repeat(40) }),
  });
  t.after(async () => {
    try { await controller.close(); } finally { rmSync(stateDir, { recursive: true, force: true }); }
  });
  return controller;
}

test('启动后立即提交且工程同步解析时，首个任务无需第二次提交即可开始规划', async t => {
  const controller = openController(t, { plan: async () => plan });
  // Keep submission in the same turn as construction to exercise the initial empty drain.
  const first = await controller.create(input);
  await nextTurn();
  const task = controller.get(first.id);
  assert.equal(task.status, 'awaiting_approval');
  assert.equal(task.attempt, 1);
  assert.deepEqual(task.plan, plan);
});

test('挂起的规划到期收到中止信号，任务阻塞，后续任务继续推进', async t => {
  let stalledSignal;
  const controller = openController(t, {
    async plan({ task, signal }) {
      if (task.title === '挂起的规划') {
        stalledSignal = signal;
        await delay(60_000, undefined, { signal });
      }
      return plan;
    },
  }, 50);
  const first = await controller.create({ ...input, title: '挂起的规划' });
  const second = await controller.create(input);

  await t.waitFor(() => assert.equal(controller.get(second.id).status, 'awaiting_approval'), { interval: 10, timeout: 2000 });
  const stopped = controller.get(first.id);
  assert.equal(stalledSignal.aborted, true);
  assert.equal(stopped.status, 'blocked');
  assert.match(stopped.error, /时限.*重试/);
  assert.equal(stopped.plan, null);
  assert.deepEqual(controller.get(second.id).plan, plan);
});
