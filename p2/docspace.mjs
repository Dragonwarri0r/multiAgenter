import { workspaceBackend } from '../src/adapters/local-docs/markdown.mjs';
// Docspace's local workspace uses Markdown as its source of truth and "join" to lock a workset.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { runDocument as cli, readDocumentTree, treeDocumentPath, contentParts, worksetPath as workset } from '../adapters/docspace-local.mjs';

const digest = content => createHash('sha256').update(content).digest('hex');
const kinds = new Map([['requirement', 'prd'], ['technical-plan', 'frontend-tech-design']]);

function locator({ stateDir, taskId, version, kind = 'requirement' }) {
  if (typeof stateDir !== 'string' || !stateDir || typeof taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(taskId)
    || !Number.isSafeInteger(version) || version < 1 || !kinds.has(kind)) {
    throw new Error('Docspace 需要有效的任务编号、文档类型、状态目录和正整数版本。');
  }
  const workspace = resolve(stateDir, 'docspace', taskId, kind, 'v' + version);
  const requirementId = 'REQ-' + taskId + '-V' + version;
  const type = kinds.get(kind);
  return { workspace, requirementId, type, kind, taskId, version, nodeId: 'requirement-doc:' + requirementId + '-' + type };
}

const documentPath = async (workspace, key, signal) =>
  treeDocumentPath(workspace, await readDocumentTree(workspace, signal), key);

// Re-resolve the native tree and verify both files against their immutable receipt on every read.
export async function readRequirement(options) {
  const key = locator(options);
  const { workspace } = key;
  const pin = JSON.parse(await readFile(join(workspace, 'pin.json'), 'utf8'));
  const tool = workspaceBackend(workspace,pin.backend);
  const path = await documentPath(workspace, key, options.signal);
  const text = await readFile(path, 'utf8');
  const { body } = contentParts(text);
  const worksetPath = workset(workspace, key);
  if (pin.nodeId !== key.nodeId || pin.digest !== digest(body) || pin.documentDigest !== digest(text)
    || pin.worksetDigest !== digest(await readFile(worksetPath)) || (options.expectedDigest && pin.digest !== options.expectedDigest)) {
    throw new Error('Docspace 固定版本的内容或工作集摘要已变化。');
  }
  return { tool, kind: key.kind, taskId: key.taskId, version: key.version,
    ref: 'docspace:' + key.taskId + '/' + key.kind + '/v' + key.version + '#sha256=' + pin.digest,
    title: pin.title, body, digest: pin.digest, workspace, path, worksetPath, nodeId: key.nodeId,
    worksetDigest: pin.worksetDigest, documentDigest: pin.documentDigest };
}

export async function saveRequirement(options) {
  const key = locator(options);
  const { title, body, signal } = options;
  if (typeof title !== 'string' || !title.trim() || typeof body !== 'string' || !body.trim()) {
    throw new Error('Docspace 文档需要标题和正文。');
  }
  const check = doc => {
    if (doc.title !== title || doc.body !== body) {
      throw Object.assign(new Error('Docspace 同一文档版本已固定为其他内容。'), { code: 'DOCSPACE_VERSION_CONFLICT' });
    }
    return doc;
  };
  if (existsSync(key.workspace)) return check(await readRequirement(options));
  const parent = dirname(key.workspace);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const preparing = await mkdtemp(join(parent, '.preparing-'));
  try {
    await cli(preparing, ['init', '--id', 'multiagenter-' + key.taskId, '--title', '本地研发工作台'], signal);
    await cli(preparing, ['req', 'create', key.requirementId, '--title=' + title, '--owner', key.kind === 'requirement' ? 'product' : 'engineering',
      '--project', 'multiagenter', '--docs', key.type], signal);
    const path = await documentPath(preparing, key, signal);
    const { header } = contentParts(await readFile(path, 'utf8'));
    const text = header + body;
    await writeFile(path, text, 'utf8');
    await cli(preparing, ['join', key.requirementId], signal);
    const pin = { backend: workspaceBackend(preparing), nodeId: key.nodeId, title, digest: digest(body), documentDigest: digest(text),
      worksetDigest: digest(await readFile(workset(preparing, key))) };
    await writeFile(join(preparing, 'pin.json'), JSON.stringify(pin) + '\n', { mode: 0o600 });
    signal?.throwIfAborted();
    try { await rename(preparing, key.workspace); }
    catch (error) { if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error; }
  } finally { await rm(preparing, { recursive: true, force: true }); }
  return check(await readRequirement(options));
}
