import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceRoles } from '../p4/roles.mjs';

const input = {
  task: { title: '校验测试回执', description: '根据固定提交获取设备和摘要' },
  modules: [{ id: 'consumer', baseline: '123', path: '/repo/consumer' }, { id: 'provider', baseline: '456', path: '/repo/provider' }],
  capabilities: [{ id: 'report', status: 'verified' }], contract: 'runId -> receipt',
};
const proposal = {
  summary: '服务生成回执，客户端复核', capabilityId: 'report', acceptance: ['读取同一运行的包、设备和摘要'],
  lines: input.modules.map(m => ({ moduleId: m.id, owner: m.id + '负责人', objective: '固定交付提交', dependsOnContract: true })),
};

test('主 Agent 读取所有固定工程，仅能分派清单内的模块及能力', async () => {
  const pin = (_args, module) => '/readonly/' + module.baseline;
  const turn = async (_args, prompt) => {
    for (const module of input.modules) assert.ok(prompt.includes('/readonly/' + module.baseline));
    assert.ok(prompt.includes('本次复用'));
    return proposal;
  };
  assert.deepEqual(await workspaceRoles(turn, pin).proposeWorkspace({ ...input, mode: 'reuse' }), proposal);
  for (const response of [{ ...proposal, lines: [proposal.lines[0], proposal.lines[0]] }, { ...proposal, capabilityId: 'unknown' }]) {
    const invalid = workspaceRoles(async () => response, pin);
    await assert.rejects(invalid.proposeWorkspace(input), /跨线提案/);
  }
});

test('独立复核能交回证据缺口，拒绝没有具体发现的退回', async () => {
  const result = { summary: '运行与设备记录不一致', assessment: 'needs_review', findings: ['设备序列号不一致'] };
  const args = { ...input, manifest: { commit: 'abc' }, evidence: { runId: 'run-01' }, acceptance: ['运行设备相同'] };
  const review = workspaceRoles(async (_args, prompt) => {
    for (const token of ['独立 QA', 'abc', 'run-01']) assert.ok(prompt.includes(token));
    return result;
  });
  assert.deepEqual(await review.reviewIntegration(args), result);
  await assert.rejects(workspaceRoles(async () => ({ ...result, findings: [] })).reviewIntegration(args), /复核结果不完整/);
});

test('只给工作区和需求即可选择复用，来源必须属于本工作区同一项能力', async () => {
  const args = { ...input, task: { title: '核验设备运行', description: '请核验 run-abc123abc123 的设备和原生报告。', multi: { workspaceId: 'A' } },
    capabilities: [
      { id: 'report', title: '报告复核', sourceTaskId: 'verified-1', workspaceId: 'A', outputs: ['固定报告与运行证据'] },
      { id: 'report', sourceTaskId: 'private-B', workspaceId: 'B' },
      { id: 'draft', sourceTaskId: 'unverified', workspaceId: 'A', status: 'proposed' },
      { id: 'archive', sourceTaskId: 'verified-2', workspaceId: 'A' },
    ], drivers: [{ id: 'archive', description: '开发并集成跨工程归档' }] };
  const chosen = { summary: '复用报告复核读取该设备运行', mode: 'reuse', capabilityId: 'report',
    sourceTaskId: 'verified-1', nativeRunId: 'run-abc123abc123' };
  const selected = await workspaceRoles(async (_args, prompt) => {
    for (const token of ['run-abc123abc123', '固定报告与运行证据', '开发并集成跨工程归档']) assert.ok(prompt.includes(token));
    assert.ok(!prompt.includes('private-B')); assert.ok(!prompt.includes('unverified'));
    return chosen;
  }).selectWorkspaceAction(args);
  assert.deepEqual(selected, chosen);
  for (const sourceTaskId of ['verified-2', 'private-B', 'unverified']) {
    const roles = workspaceRoles(async () => ({ ...chosen, sourceTaskId }));
    await assert.rejects(roles.selectWorkspaceAction(args), /超出本工作区/);
  }
});

test('建设只选择已声明的驱动，模型推测、截断或从能力目录借来的运行号均归空', async () => {
  const args = { ...input, task: { title: '新增归档能力', description: '示例运行 run-abc123abc123xyz' },
    drivers: [{ id: 'archive', title: '归档' }], capabilities: [{ id: 'report', sourceTaskId: 'run-fff123fff123' }] };
  const build = { summary: '建设归档能力', mode: 'build', capabilityId: 'archive', sourceTaskId: '', nativeRunId: '' };
  for (const nativeRunId of ['', 'run-abc123abc123', 'run-fff123fff123', 'run-000000000000']) {
    const roles = workspaceRoles(async () => ({ ...build, nativeRunId }));
    assert.deepEqual(await roles.selectWorkspaceAction(args), build);
  }
  for (const bad of [{ capabilityId: 'report' }, { sourceTaskId: 'run-fff123fff123' }, { mode: 'mock' }]) {
    await assert.rejects(workspaceRoles(async () => ({ ...build, ...bad })).selectWorkspaceAction(args), /超出本工作区/);
  }
});

test('新版验收逐项保留无关文本，固定本版摘要并追加新增字段的证据断言', async () => {
  const before = 'a'.repeat(64), after = 'b'.repeat(64);
  const previous = Object.freeze(['接口修订 1，核对原合同 ' + before,
    '旧协议版本保持 v1，空文件与解析错误均拒绝。', '发布后，第二条任务负责发现并复用真实能力。']);
  const current = '接口修订 2，核对原合同 ' + after;
  const assertion = '将原始观测文件的字节按 SHA-256 计算，并与回执的 observationSha256 完整小写值比对。';
  const args = { ...input, previous, revision: 2, affected: ['provider'],
    contractDigest: after, previousContractDigest: before, previousContract: '客户端透传扩展字段。',
    contract: '服务端新增 observationSha256，对原始观测文件字节计算 SHA-256。客户端沿用原协议。',
    linePlans: [{ id: 'provider', steps: ['保存原始观测'] }] };
  const revised = await workspaceRoles(async (_args, prompt) => {
    for (const value of [before, after, 'observationSha256', '原始观测', '发布后', '作用域', 'provider']) assert.ok(prompt.includes(value));
    return { summary: '升版固定合同并核验新增字段', edits: [{ index: 3, text: assertion }, { index: 0, text: current }] };
  }).reviseWorkspaceAcceptance(args);
  assert.deepEqual(revised.changed, [0, 3]);
  assert.deepEqual(revised.acceptance, [current, previous[1], previous[2], assertion]);
  assert.equal(previous[0], '接口修订 1，核对原合同 ' + before);
});

test('验收修订拒绝删除、重复编号、越界追加和失去原合同摘要覆盖', async () => {
  const args = { ...input, previous: ['确认 sha-old'], previousContractDigest: 'sha-old', contractDigest: 'sha-new',
    revision: 2, affected: ['provider'], linePlans: [] };
  for (const edits of [[{ index: 0, text: '' }], [{ index: 2, text: '增加条目' }],
    [{ index: 1, text: '新增' }, { index: 1, text: '重复新增' }], [{ index: 0, text: '摘要核对已删除' }], []]) {
    await assert.rejects(workspaceRoles(async () => ({ summary: '调整标准', edits })).reviseWorkspaceAcceptance(args), /编号|摘要/);
  }
});

test('跨工程交接只允许清单内不同工程及具体产物，已声明的名称可直接复用', async () => {
  const receipt = { provider: 'provider', consumer: 'consumer', artifact: '原生运行证据' };
  const args = { ...input, exchanges: [receipt] };
  const pin = (_args, module) => module.path;
  const accepted = await workspaceRoles(async (_args, prompt, schema) => {
    assert.ok(prompt.includes(receipt.artifact));
    assert.ok(schema.required.includes('exchanges'));
    return { ...proposal, exchanges: [receipt, { ...receipt, artifact: ' 原生运行证据 ' }] };
  }, pin).proposeWorkspace(args);
  assert.deepEqual(accepted.exchanges, [receipt]);
  for (const exchanges of [[{ ...receipt, consumer: 'provider' }], [{ ...receipt, provider: 'outside' }],
    [{ ...receipt, artifact: ' ' }], { ...receipt }]) {
    const roles = workspaceRoles(async () => ({ ...proposal, exchanges }), pin);
    await assert.rejects(roles.proposeWorkspace(args), /工程间交接/);
  }
});
