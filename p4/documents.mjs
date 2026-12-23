import { workspaceBackend, markdown } from '../src/adapters/local-docs/markdown.mjs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { contentParts, readDocumentTree, runDocument, runDocspace, treeDocumentPath, worksetPath } from '../adapters/docspace-local.mjs';

const types = new Map([['brief', 'prd'], ['contract', 'api'], ['integration', 'test-plan']]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const generationName = n => 'g' + String(n).padStart(8, '0');
const reference = (taskId, file) => 'docspace:' + taskId + '/' + file.kind + '/v' + file.version + '#sha256=' + file.digest;

function location({ stateDir, taskId }) {
  if (typeof stateDir !== 'string' || !stateDir || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(taskId ?? '')) {
    throw new Error('Docspace 工作区或任务标识无效。');
  }
  return resolve(stateDir, 'docspace', taskId, 'worksets');
}

function documentKey(taskId, kind) {
  const type = types.get(kind);
  if (!type) throw new Error('Docspace 文件类型无效。');
  const requirementId = 'REQ-' + taskId;
  return { requirementId, type, nodeId: 'requirement-doc:' + requirementId + '-' + type };
}

function validateFile(options) {
  if (!Number.isSafeInteger(options.version) || options.version < 1) throw new Error('Docspace 文件版本无效。');
  documentKey(options.taskId, options.kind);
  return location(options);
}

// Each published directory is an immutable native workspace and a complete
// manifest. Abandoned staging directories are never visible to readers.
async function history(root) {
  const names = await readdir(root).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const generations = names.filter(name => /^g\d{8}$/.test(name)).sort().reverse();
  return Promise.all(generations.map(async name => {
    const workspace = join(root, name);
    const manifest = JSON.parse(await readFile(join(workspace, 'pin.json'), 'utf8'));
    return { ...manifest, workspace, generation: Number(name.slice(1)) };
  }));
}

export async function listWorkspaceFiles(options) {
  const generations = await history(location(options));
  return generations.map(({ changed, files, generation, worksetDigest }) => {
    const file = files.find(file => file.kind === changed);
    return { ...file, generation, worksetDigest, ref: reference(options.taskId, file) };
  });
}

async function openFiles(snapshot, taskId, signal, run) {
  const tool = workspaceBackend(snapshot.workspace,snapshot.backend);
  const tree = await readDocumentTree(snapshot.workspace, signal, run);
  const lockPath = worksetPath(snapshot.workspace, { requirementId: 'REQ-' + taskId });
  if (digest(await readFile(lockPath)) !== snapshot.worksetDigest) throw new Error('Docspace 工作集摘要已变化。');
  return Promise.all(snapshot.files.map(async file => {
    const key = documentKey(taskId, file.kind);
    const path = treeDocumentPath(snapshot.workspace, tree, key);
    const text = await readFile(path, 'utf8');
    const { body } = contentParts(text);
    if (digest(text) !== file.documentDigest || digest(body) !== file.digest) throw new Error('Docspace 工作集文件摘要已变化。');
    return { ...file, tool, taskId, body, ref: reference(taskId, file), nodeId: key.nodeId,
      workspace: snapshot.workspace, path, generation: snapshot.generation, files: snapshot.files,
      worksetPath: lockPath, worksetDigest: snapshot.worksetDigest };
  }));
}

function findGeneration(generations, { kind, version }) {
  return generations.find(snapshot => snapshot.changed === kind && snapshot.version === version);
}

export async function readWorkspaceFile(options) {
  const generations = await history(validateFile(options));
  const snapshot = findGeneration(generations, options);
  if (!snapshot) throw Object.assign(new Error('找不到指定版本的工作区文件。'), { code: 'ENOENT' });
  const files = await openFiles(snapshot, options.taskId, options.signal, options.run);
  const file = files.find(file => file.kind === options.kind && file.version === options.version);
  if (!file || (options.expectedDigest && options.expectedDigest !== file.digest)) throw new Error('Docspace 文件与固定摘要不符。');
  return file;
}

async function stage(snapshot, inputs, options, preparing) {
  const { kind, version, taskId, signal } = options;
  const backend = snapshot && workspaceBackend(snapshot.workspace,snapshot.backend);
  const run = options.run ?? (snapshot ? (backend === 'Markdown' ? markdown : runDocspace) : runDocument);
  const { requirementId } = documentKey(taskId, kind);
  await run(preparing, ['init', '--id', 'multiagenter-' + taskId, '--title', '跨工程交付工作区'], signal);
  await run(preparing, ['req', 'create', requirementId, '--title=' + taskId, '--project', 'multiagenter',
    '--owner', 'integration', '--docs', inputs.map(file => types.get(file.kind)).join(',')], signal);
  const tree = await readDocumentTree(preparing, signal, run);
  const files = await Promise.all(inputs.map(async input => {
    const path = treeDocumentPath(preparing, tree, documentKey(taskId, input.kind));
    const { header } = contentParts(await readFile(path, 'utf8'));
    const text = header + input.body;
    await writeFile(path, text, 'utf8');
    return { kind: input.kind, version: input.version, title: input.title, digest: digest(input.body), documentDigest: digest(text) };
  }));
  await run(preparing, ['join', requirementId], signal);
  const lock = await readFile(worksetPath(preparing, { requirementId }));
  const manifest = { backend: workspaceBackend(preparing,backend), taskId, changed: kind, version, files, worksetDigest: digest(lock) };
  await writeFile(join(preparing, 'pin.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  signal?.throwIfAborted();
  return (snapshot?.generation ?? 0) + 1;
}

export async function writeWorkspaceFile(options) {
  const { kind, title, body, version, taskId, signal } = options;
  const root = validateFile(options);
  if (typeof title !== 'string' || !title.trim() || typeof body !== 'string' || !body.trim()) {
    throw new Error('Docspace 工作区文件需要标题和正文。');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (;;) {
    signal?.throwIfAborted();
    const generations = await history(root);
    const existing = findGeneration(generations, options);
    if (existing) {
      const pinned = await readWorkspaceFile(options);
      if (pinned.title === title && pinned.body === body) return pinned;
      throw Object.assign(new Error('同一工作区文件版本已固定为其他内容。'), { code: 'DOCSPACE_VERSION_CONFLICT' });
    }
    const latest = generations[0];
    const current = latest ? await openFiles(latest, taskId, signal, options.run) : [];
    if (current.some(file => file.kind === kind && file.version > version)) throw new Error('Docspace 文件已有更新版本。');
    const inputs = [...current.filter(file => file.kind !== kind), { kind, title, body, version }];
    inputs.sort((a, b) => a.kind.localeCompare(b.kind));
    const preparing = await mkdtemp(join(root, '.preparing-'));
    try {
      const next = await stage(latest, inputs, options, preparing);
      // A racing writer can publish this generation first. Rebase on the
      // winner's file list, preserving changes made to other documents.
      try { await rename(preparing, join(root, generationName(next))); }
      catch (error) {
        if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') continue;
        throw error;
      }
    } finally {
      await rm(preparing, { recursive: true, force: true });
    }
    return readWorkspaceFile(options);
  }
}
