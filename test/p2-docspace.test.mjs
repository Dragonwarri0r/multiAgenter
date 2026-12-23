import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readRequirement, saveRequirement } from '../p2/docspace.mjs';


test('Docspace 本地需求、技术方案和不同版本独立回读，竞争写入不覆盖已固定正文', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workbench-docspace-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const key = { stateDir, taskId: 'standard-team', version: 1 };
  const input = { ...key, title: '审批记录', body: '# 审批记录\n\n显示需求和设计确认版本。\n' };
  const [first, duplicate, plan] = await Promise.all([
    saveRequirement(input), saveRequirement(input),
    saveRequirement({ ...input, kind: 'technical-plan', title: '工程实施', body: '复用已有任务详情。' }),
  ]);
  assert.deepEqual(first, duplicate);
  assert.equal(first.digest, createHash('sha256').update(input.body).digest('hex'));
  assert.equal(first.nodeId, 'requirement-doc:REQ-standard-team-V1-prd');
  assert.match(await readFile(first.path, 'utf8'), /^---\nid: REQ-standard-team-V1-prd/);
  const lock = await readFile(first.worksetPath, 'utf8');
  if (first.tool === 'Markdown') assert.equal(JSON.parse(lock).entries[0].contentHash,first.documentDigest);
  else assert.match(lock, /contentHash: [a-f0-9]{64}/);
  assert.equal(plan.nodeId, 'requirement-doc:REQ-standard-team-V1-frontend-tech-design');
  assert.equal((await readRequirement({ ...key, kind: 'technical-plan', expectedDigest: plan.digest })).body, plan.body);
  await assert.rejects(saveRequirement({ ...input, body: '变更需求' }), { code: 'DOCSPACE_VERSION_CONFLICT' });
  const next = await saveRequirement({ ...input, version: 2, body: '# 审批记录\n\n同时显示确认者。\n' });
  assert.notEqual(next.ref, first.ref);
  assert.deepEqual(await readRequirement(key), first);
  await assert.rejects(readRequirement({ ...key, expectedDigest: next.digest }), /摘要已变化/);
  await appendFile(first.path, '本地编辑');
  await assert.rejects(readRequirement(key), /摘要已变化/);
  assert.deepEqual(await readRequirement({ ...key, version: 2 }), next);
  await appendFile(next.worksetPath, '\n# 工作集被更改\n');
  await assert.rejects(readRequirement({ ...key, version: 2 }), /摘要已变化/);
});

test('Docspace 版本和标识在调用外部 CLI 前得到校验', async () => {
  const base = { stateDir: tmpdir(), taskId: 'P2', version: 1, title: '本地文档', body: '正文' };
  for (const change of [{ version: 0 }, { taskId: '../unexpected' }, { kind: 'unknown' }]) {
    await assert.rejects(saveRequirement({ ...base, ...change }), /Docspace 需要有效的/);
  }
});
