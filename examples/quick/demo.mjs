import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git } from '../../adapters/git.mjs';
import { demoController, inDemo, repository, waitFor } from '../support.mjs';

const plan = {
  route:'quick', reason:'单个函数，已有回归检查', summary:'将可选数量限制在 0 到 10 之间',
  steps:['保留下限，增加上限'], tests:['node check.mjs'], modules:['Codex','Git'], roles:[],
  observations:[{ title:'数量不能超过 10', method:'self', testIndex:0 }],
};

const sample = async dir => (await import(pathToFileURL(join(dir, 'limit.mjs')))).limit(12);

await inDemo(async (root, stateDir) => {
  const {path, baseline} = await repository(root, 'shop', {
    'limit.mjs':'export const limit = n => Math.max(0, n);\n',
    'check.mjs':"import assert from 'node:assert/strict';\nimport {limit} from './limit.mjs';\n" +
      'assert.deepEqual([-1, 5, 10, 12].map(limit), [0, 5, 10, 10]);\n',
  });
  const open = () => demoController(stateDir, async (directory, mode) => {
    if (mode === 'read-only') return plan;
    assert.equal(mode, 'workspace-write');
    await writeFile(join(directory, 'limit.mjs'), 'export const limit = n => Math.min(10, Math.max(0, n));\n');
    return {summary:'补齐数量上限'};
  });
  let controller = open();
  try {
    const {id} = await controller.create({route:'auto', workspace:path, description:plan.summary, model:'demo-local'});
    const before = await waitFor(controller, id, 'awaiting_approval');
    assert.equal(before.worktree, null);
    assert.equal(before.route, 'quick');
    console.log('1  生成方案，等待确认。此时还没有实施工作树。');
    await controller.close();
    controller = open();
    const restored = controller.get(id);
    assert.equal(restored.status, 'awaiting_approval');
    assert.equal(restored.workspace, path);
    assert.equal(restored.baseline, baseline);
    assert.equal(restored.planVersion, before.planVersion);
    assert.deepEqual(restored.plan, {summary:plan.summary,steps:plan.steps,tests:plan.tests});
    controller.approve(id, restored.planVersion, '临时示例');
    console.log('2  重启后核对临时仓、基线和方案，批准运行 node check.mjs。');
    const task = await waitFor(controller, id, 'delivered');
    assert.equal(task.candidate.tests[0].passed, true);
    assert.equal(await git(task.worktree, ['rev-parse','HEAD']), task.candidate.commit);
    assert.equal(await git(path, ['rev-parse','HEAD']), baseline);
    assert.equal(await git(path, ['status','--porcelain']), '');
    assert.equal(await sample(path), 12);
    assert.equal(await sample(task.worktree), 10);
    console.log('3  自测通过。输入 12，原仓返回 12，候选返回 10。候选提交', task.candidate.commit);
  } finally { await controller.close(); }
});
