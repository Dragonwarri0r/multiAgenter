import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile } from '../p4/documents.mjs';


test('多工程文件并发加入同一原生工作集，原版本和整组摘要可回读', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'workspace-docspace-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const options = { stateDir, taskId: 'cross-repo', version: 1 };
  const brief = { ...options, kind: 'brief', title: '用户需求', body: '从工作台查看跨端结果。' };
  const contract = { ...options, kind: 'contract', title: '共享接口', body: '# 证据读取\n\n返回提交与设备标识。' };
  const [first, agreement] = await Promise.all([writeWorkspaceFile(brief), writeWorkspaceFile(contract)]);
  assert.deepEqual(await writeWorkspaceFile(brief), first);
  await assert.rejects(writeWorkspaceFile({ ...contract, body: '改写同一版' }), { code: 'DOCSPACE_VERSION_CONFLICT' });
  const revised = await writeWorkspaceFile({ ...contract, version: 2, body: contract.body + '同时返回观测摘要。' });
  const integration = await writeWorkspaceFile({ ...options, kind: 'integration', title: '交付回执', body: '两个工程的固定提交已核对。' });
  assert.deepEqual(integration.files.map(f => [f.kind, f.version]), [['brief', 1], ['contract', 2], ['integration', 1]]);
  const nativeLock = await readFile(integration.worksetPath, 'utf8');
  if (integration.tool === 'Markdown') assert.deepEqual(JSON.parse(nativeLock).entries.map(f=>f.contentHash).sort(),
    integration.files.map(f=>f.documentDigest).sort());
  else for (const type of ['api', 'prd', 'test-plan']) assert.ok(nativeLock.includes('type: ' + type));
  const log = await listWorkspaceFiles(options);
  assert.deepEqual(log.map(f => f.generation), [4, 3, 2, 1]);
  assert.equal(log[1].ref, revised.ref);
  assert.deepEqual(await readWorkspaceFile({ ...contract, expectedDigest: agreement.digest }), agreement);
  await assert.rejects(readWorkspaceFile({ ...contract, expectedDigest: revised.digest }), /摘要不符/);
  await appendFile(integration.path, '未经记录的编辑');
  await assert.rejects(readWorkspaceFile({ ...options, kind: 'integration' }), /摘要已变化/);
  assert.deepEqual(await readWorkspaceFile(brief), first);
});
