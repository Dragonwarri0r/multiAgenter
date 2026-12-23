import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { codexCli } from '../adapters/codex/client.mjs';
import { documentBackend } from '../../adapters/docspace-local.mjs';
import { designAvailable } from '../../p2/design.mjs';
import { deviceInstalled } from './optional.mjs';

const run = promisify(execFile);
async function executable(path, expected) {
  if (!path || !isAbsolute(path)) return false;
  try {
    await access(path, constants.X_OK);
    if (!(await stat(path)).isFile()) return false;
    const {stdout} = await run(path,['--version'],{timeout:5000,maxBuffer:32768});
    return expected.test(stdout.trim());
  } catch { return false; }
}

export async function installedTools(stateDir) {
  let cli;
  try { cli = codexCli(); } catch { /* npm ci may not have run yet */ }
  const [codex, git, design] = await Promise.all([
    executable(cli,/^codex(?:-cli)?\s+\d+\./i),
    gitAvailable(),
    designAvailable(stateDir),
  ]);
  let documents = null, documentError;
  try { documents = documentBackend(); }
  catch (error) { documentError = error.message; }
  return {codex,git,documents,documentError,design,deviceInstalled};
}

async function gitAvailable() {
  for (const dir of (process.env.PATH || '').split(delimiter).filter(isAbsolute)) {
    const file = join(dir,'git');
    try { await access(file,constants.X_OK); } catch { continue; }
    return executable(file,/^git version \d+\./);
  }
  return false;
}

export function routeAvailability(installed) {
  return Object.fromEntries(['quick','standard','multi'].map(route => {
    try { checkRoute(installed,route); return [route,{available:true}]; }
    catch (error) { return [route,{available:false,reason:error.message}]; }
  }));
}

export function supportedTools(installed, pilot = false) {
  const {codex,git,documents,design} = installed;
  return [...(codex?['Codex']:[]), ...(git?['Git']:[]), ...(documents?[documents]:[]),
    ...(design?['OpenPencil']:[]), ...(pilot && installed.deviceInstalled ? ['Android','TestManager','Pixel 5']:[])];
}

export function checkRoute(installed, route, pilot = false) {
  if (!installed.git) throw new Error('找不到 Git，请运行 npm run doctor。');
  if (!installed.codex) throw new Error('找不到可执行的 Codex，请运行 npm run doctor。');
  if (['standard','multi'].includes(route) && !installed.documents) throw new Error(installed.documentError || '文档后端不可用，请检查 MULTIAGENTER_DOCUMENTS 和 MULTIAGENTER_DOCSPACE_BIN。');
  if (route === 'standard' && !installed.design) throw new Error('标准流程需要 OpenPencil 0.17.0 和可读的中文字体。');
  if (pilot && (!installed.deviceInstalled || installed.documents !== 'Docspace'))
    throw new Error('自动真机交接需要原生 Docspace 和已配置的 Android 接入。');
}
