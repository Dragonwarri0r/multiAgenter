import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const sdkRequire = () => createRequire(import.meta.resolve('@openai/codex-sdk'));

// Use the same executable and account configuration as SDK turns. No thread or turn is opened.
export async function readCodexMetadata({ cliPath, signal, timeoutMs = 12_000 } = {}) {
  signal?.throwIfAborted();
  const executable = cliPath || process.env.MULTIAGENTER_CODEX_PATH || sdkRequire().resolve('@openai/codex/bin/codex.js');
  const posix = process.platform !== 'win32';
  const child = spawn(executable, ['app-server', '--stdio', '-c', 'features.apps=false',
    '-c', 'features.plugins=false', '-c', 'features.hooks=false'], {
    detached: posix, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const replies = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const unavailable = () => new Error('Codex 元数据服务未返回完整响应。');
  function close() {
    closed = true;
    for (const { reject } of pending.values()) reject(unavailable());
    pending.clear();
  }
  child.once('error', close);
  child.once('exit', close);
  child.stdin.on('error', close);
  replies.once('close', close);
  replies.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const callback = pending.get(reply?.id);
    if (!callback || reply.method) return;
    pending.delete(reply.id);
    if (reply.error || !Object.hasOwn(reply, 'result')) callback.reject(unavailable());
    else callback.resolve(reply.result);
  });
  const timer = setTimeout(close, timeoutMs);
  signal?.addEventListener('abort', close, { once: true });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  function request(method, params) {
    if (closed) return Promise.reject(unavailable());
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }
  async function listModels() {
    const rows = [];
    const cursors = new Set();
    let cursor;
    do {
      const result = await request('model/list', { cursor, limit: 100, includeHidden: false });
      if (!Array.isArray(result?.data)) throw unavailable();
      rows.push(...result.data);
      cursor = result.nextCursor;
      if (cursor && cursors.has(cursor)) throw unavailable();
      cursors.add(cursor);
    } while (cursor);
    return rows;
  }
  try {
    await request('initialize', { clientInfo: { name: 'multiagenter', version: '0.1.0' } });
    send({ method: 'initialized' });
    const [limits, models] = await Promise.allSettled([
      request('account/rateLimits/read', { excludeResetCreditDetails: true }), listModels(),
    ]);
    return { limits: limits.value, models: models.value };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    replies.close();
    child.stdin.destroy();
    // The SDK's npm entry point launches a native child. Stop the process group as a unit.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        if (posix) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    signal?.throwIfAborted();
  }
}
