import { isMarkdown, markdown } from '../src/adapters/local-docs/markdown.mjs';
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function docspaceBinary() {
  if (process.env.MULTIAGENTER_DOCSPACE_BIN) return process.env.MULTIAGENTER_DOCSPACE_BIN;
  const local = '../integrations/local-tools.mjs';
  if (process.env.MULTIAGENTER_INTEGRATIONS !== 'off' && existsSync(new URL(local,import.meta.url))) {
    return createRequire(import.meta.url)(local).localDocspace() || 'docspace';
  }
  return 'docspace';
}
function resolveDocspace() {
  const name=docspaceBinary();
  if (process.env.MULTIAGENTER_DOCSPACE_BIN && !isAbsolute(name)) return;
  const paths=isAbsolute(name)?[name]:(process.env.PATH || '').split(delimiter).filter(isAbsolute).map(dir=>join(dir,name));
  return paths.find(path=>{try {accessSync(path,constants.X_OK);return statSync(path).isFile();} catch {return false;}});
}
export const docspaceAvailable = () => Boolean(resolveDocspace());

export function documentBackend() {
  const choice = process.env.MULTIAGENTER_DOCUMENTS || 'auto';
  if (!['auto','markdown','docspace'].includes(choice)) throw new Error('MULTIAGENTER_DOCUMENTS 需为 auto、markdown 或 docspace。');
  if (choice === 'markdown') return 'Markdown';
  if (docspaceAvailable()) return 'Docspace';
  return choice === 'docspace' || process.env.MULTIAGENTER_DOCSPACE_BIN ? null : 'Markdown';
}

// Each published workspace retains its format even when a CLI is installed later.
export function runDocument(workspace, args, signal) {
  const local = args[0] === 'init' ? documentBackend() === 'Markdown' : isMarkdown(workspace);
  return (local ? markdown : runDocspace)(workspace,args,signal);
}

export async function runDocspace(workspace, args, signal) {
  const binary = resolveDocspace();
  if (!binary) throw new Error('找不到 Docspace CLI，请设置 MULTIAGENTER_DOCSPACE_BIN 为可执行文件的绝对路径。');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DOCSPACE_')));
  Object.assign(env, { PYTHONDONTWRITEBYTECODE: '1', DOCSPACE_MODE: 'local', DOCSPACE_CONFIG_HOME: join(workspace, '.docspace-config') });
  try {
    const { stdout } = await exec(binary, ['--local', ...args], { cwd: workspace, env, signal, timeout: 30000, maxBuffer: 1024 * 1024 });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ENOENT') throw new Error('找不到 Docspace CLI，请设置 MULTIAGENTER_DOCSPACE_BIN 为可执行文件的绝对路径。');
    throw new Error('Docspace ' + args[0] + ' 失败。' + String(error.stderr || error.stdout || error.message).trim().slice(-1000));
  }
}

export async function readDocumentTree(workspace, signal, run = runDocument, filter) {
  // The local CLI prints a mode banner on stdout before the JSON.
  const output = await run(workspace, ['tree', '--json', ...(filter ? ['--filter',filter] : [])], signal);
  return JSON.parse(output.replace(/^DocSpace mode: local\r?\n/, ''));
}

export function treeDocumentPath(workspace, tree, key) {
  const node = tree.nodes.find(n => n.type === 'requirement-doc' && n.id === key.nodeId);
  return requirementDocumentPath(workspace, node?.localPath, key);
}

export function requirementDocumentPath(workspace, localPath, key) {
  // Docspace appends a slug when the requirement title contains ASCII.
  const [parent, directory = '', filename, ...extra] = (localPath ?? '').split('/');
  if (parent !== 'requirements' || filename !== key.type + '.md' || extra.length ||
      directory !== key.requirementId && !directory.startsWith(key.requirementId + '-')) {
    throw new Error('Docspace 文档树中找不到对应的固定文档。');
  }
  return join(workspace, localPath);
}

export function contentParts(text) {
  const end = text.indexOf('\n---\n\n', 4);
  if (!text.startsWith('---\n') || end < 0) throw new Error('Docspace Markdown 缺少文档元数据。');
  return { header: text.slice(0, end + 6), body: text.slice(end + 6) };
}

export function worksetPath(workspace, key) {
  return join(workspace, '.docspace', 'worksets', key.requirementId, 'manifest.lock.yml');
}
