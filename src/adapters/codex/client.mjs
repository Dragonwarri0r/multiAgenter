import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

const run = promisify(execFile);
const textField = { type: 'string' };
export function objectSchema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

export async function sdkTurn(client, cwd, sandboxMode, prompt, schema, onThread, signal, selection) {
  signal?.throwIfAborted();
  if (selection.choices.length) {
    const instruction = '\n本次同时负责给后续阶段选模。当前 Codex 可用额度的最小剩余窗口为 ' +
      selection.remainingPercent + '%。在 ' + selection.choices.join('、') +
      ' 中选择。跨域判断、复杂推理可选 Astra，简单或可复用的工作优先 Sol。modelRecommendation 给出型号与简短理由，后续每次调用前还会复查额度。';
    prompt = typeof prompt === 'string' ? prompt + instruction : [...prompt,{type:'text',text:instruction}];
    schema = objectSchema({...schema.properties, modelRecommendation:objectSchema({
      model:{type:'string',enum:selection.choices}, reason:textField,
    })});
  }
  const thread = client.startThread({ model:selection.model, workingDirectory: cwd, sandboxMode, approvalPolicy: 'never', networkAccessEnabled: false, webSearchMode: 'disabled' });
  const { events } = await thread.runStreamed(prompt, { outputSchema: schema, signal });
  let finalText;
  let completed = false;
  let lastError;
  for await (const event of events) {
    if (event.type === 'thread.started') {
      selection.onThread(event.thread_id);
      await onThread?.(event.thread_id);
    }
    if (event.type === 'item.completed' && event.item.type === 'agent_message') finalText = event.item.text;
    if (event.type === 'error') lastError = event.message;
    if (event.type === 'turn.failed') throw new Error(`Codex 执行失败：${event.error.message}`);
    if (event.type === 'turn.completed') {
      completed = true;
      selection.onUsage?.(event.usage);
    }
  }
  if (!completed || !finalText) throw new Error(`Codex 未返回完整结果。${lastError || ''}`);
  let result;
  try { result = JSON.parse(finalText); } catch { throw new Error('Codex 输出无法解析为方案或实施摘要。'); }
  if (typeof result?.summary !== 'string' || !result.summary.trim()) throw new Error('Codex 返回的摘要为空。');
  if (selection.choices.length) {
    selection.recommend(result.modelRecommendation);
    delete result.modelRecommendation;
  }
  return result;
}

export function codexCli() {
  return process.env.MULTIAGENTER_CODEX_PATH || createRequire(import.meta.resolve('@openai/codex-sdk')).resolve('@openai/codex/bin/codex.js');
}

export async function localClient(cwd, signal) {
  // CLI config is merged, so mcp_servers={} alone leaves user-defined servers enabled.
  // The workbench schedules each role itself so every model turn observes its budget and stop signal.
  const features = ['features.apps=false', 'features.plugins=false', 'features.hooks=false',
    'features.multi_agent=false', 'features.multi_agent_v2=false'];
  const listEnabled = async overrides => {
    try {
      const args = ['mcp', 'list', '--json', ...overrides.flatMap(value => ['-c', value])];
      const { stdout } = await run(codexCli(), args, { cwd, signal, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
      const services = JSON.parse(stdout);
      if (!Array.isArray(services) || !services.every(item => typeof item.name === 'string' && typeof item.enabled === 'boolean')) {
        throw new Error();
      }
      return services.filter(item => item.enabled).map(item => item.name);
    } catch (error) {
      signal?.throwIfAborted();
      // mcp list can include transport credentials. Never put its output in an error or record.
      throw new Error(`无法校验 Codex 外部工具配置，请核对 CLI 版本与本地配置（${error.killed ? '查询超时' : error.code ?? '无效响应'}）。`);
    }
  };
  const names = await listEnabled(features);
  const overrides = [...features];
  if (names.length) {
    const entries = names.map(name => `${JSON.stringify(name)}={enabled=false}`);
    overrides.push(`mcp_servers={${entries.join(',')}}`);
    if ((await listEnabled(overrides)).length) throw new Error('当前 Codex 配置仍启用外部工具，本次本地执行已停止。');
  }
  const { Codex } = await import('@openai/codex-sdk');
  return new Codex({ codexPathOverride: process.env.MULTIAGENTER_CODEX_PATH,
    config: { sandbox_workspace_write: { writable_roots: [], exclude_slash_tmp: true, exclude_tmpdir_env_var: true } },
    configOverrides: overrides,
  });
}
