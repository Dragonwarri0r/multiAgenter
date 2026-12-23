import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { readDesignAsset, saveDesign } from '../p2/design.mjs';

const title = '任务定位链接';
const copy = { id: 'copy-link', title: '复制任务链接', layout: 'detail', heading: '本任务的定位链接', body: '协作者可从链接查看当前任务。', action: '复制链接' };
const missing = { id: 'missing-link', title: '定位失败', layout: 'modal', heading: '任务不存在', body: '你可以回到项目墙继续查看任务。', action: '回到项目墙' };
const cli = process.env.MULTIAGENTER_OPENPENCIL || resolve('.multiagenter/p2-tools/node_modules/.bin/openpencil');
const optional = existsSync(cli) ? false : '真实 OpenPencil CLI 未安装。按 docs/openpencil.md 安装后可运行。';

test('设计定位只接受受管目录下的正式版本和资源类型', async () => {
  const base = { stateDir: tmpdir(), taskId: 'test', version: 1, title };
  for (const options of [{ taskId: '../x' }, { taskId: undefined }, { version: 0 }, { version: 1.1 }]) {
    await assert.rejects(readDesignAsset({ ...base, ...options, kind: 'preview' }), /无效/);
  }
  await assert.rejects(readDesignAsset({ ...base, kind: '../design.json' }), /类型/);
  for (const screens of [[], [copy, copy], [{ ...copy, id: undefined }], [{ ...copy, layout: 'code' }]]) {
    await assert.rejects(saveDesign({ ...base, spec: { screens } }), /设计/);
  }
});

test('OpenPencil 真实回读 .fig 图层，设计改版仅改变指定分区，旧版固定并校验原始字节', { skip: optional }, async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'multiagenter-openpencil-'));
  const oldCli = process.env.MULTIAGENTER_OPENPENCIL;
  process.env.MULTIAGENTER_OPENPENCIL = cli;
  t.after(async () => {
    if (oldCli === undefined) delete process.env.MULTIAGENTER_OPENPENCIL;
    else process.env.MULTIAGENTER_OPENPENCIL = oldCli;
    await rm(stateDir, { recursive: true, force: true });
  });
  const base = { stateDir, title, taskId: 'pilot', version: 1, spec: { screens: [copy, missing] } };
  const first = await saveDesign(base);
  const again = await saveDesign(base);
  assert.equal(again.digest, first.digest);
  assert.ok(first.layers.TEXT >= 8);
  assert.ok(first.layers.FRAME >= 2);
  const { stdout } = await promisify(execFile)(cli, ['info', first.sourcePath, '--json']);
  assert.deepEqual(JSON.parse(stdout).types, first.layers);
  const oldPreview = await readDesignAsset({ ...base, kind: 'preview' });
  assert.equal(oldPreview.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const revised = { screens: [copy, { ...missing, layout: 'banner', action: '关闭提示' }] };
  await assert.rejects(saveDesign({ ...base, spec: revised }), /已固定/);
  const second = await saveDesign({ ...base, spec: revised, version: 2 });
  assert.equal(second.parts[0].digest, first.parts[0].digest);
  assert.notEqual(second.parts[1].digest, first.parts[1].digest);
  assert.notEqual(second.previewDigest, first.previewDigest);
  assert.deepEqual(oldPreview.bytes, (await readDesignAsset({ ...base, kind: 'preview' })).bytes);
  await writeFile(second.sourcePath, 'corrupt');
  await assert.rejects(readDesignAsset({ ...base, version: 2, kind: 'source' }), /摘要不一致/);
});
