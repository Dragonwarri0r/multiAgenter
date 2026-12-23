import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataMarker, manifest } from '../contracts/repository-policy.mjs';

export const frameworkRoot = realpathSync(fileURLToPath(new URL('../../',import.meta.url)));
const stat = path => lstatSync(path,{throwIfNoEntry:false});
export function within(base,path) {
  const rel = relative(base,path);
  return rel !== '..' && !rel.startsWith('..'+sep) && !isAbsolute(rel);
}

// Resolve the existing prefix even before the first mkdir. A dangling link is an error.
export function canonical(path) {
  let parent=resolve(path);
  while (!stat(parent)) parent=dirname(parent);
  return join(realpathSync(parent),relative(parent,resolve(path)));
}

export function dataLocation() {
  const configured=process.env.MULTIAGENTER_DATA_REPO;
  if (configured && !isAbsolute(configured)) throw new Error('MULTIAGENTER_DATA_REPO 必须为绝对路径。');
  return configured || frameworkRoot+'-data';
}

function* ancestors(path) {
  for (let p=path; ; p=dirname(p)) {
    yield p;
    if (p===dirname(p)) return;
  }
}

export function assertSourceDirectory(path) {
  const actual=canonical(path);
  if (process.env.MULTIAGENTER_LEGACY_REPO && !isAbsolute(process.env.MULTIAGENTER_LEGACY_REPO))
    throw new Error('MULTIAGENTER_LEGACY_REPO 必须为绝对路径。');
  const reserved=[frameworkRoot+'-data',frameworkRoot+'-legacy',dataLocation(),process.env.MULTIAGENTER_LEGACY_REPO];
  if (reserved.some(p=>p && (within(resolve(p),resolve(path)) || within(resolve(p),actual))))
    throw new Error('数据仓和历史归档禁止用作工程、状态或源码输出目录。');
  for (const p of ancestors(actual)) {
    if (basename(p).toLowerCase()==='.git' || stat(join(p,dataMarker)) || stat(join(p,'.multiagenter/split/before.json')))
      throw new Error('数据仓、历史归档或 Git 元数据目录不能用作工程或运行目录。');
  }
  return actual;
}

export function assertBusinessDirectory(path) {
  for (const p of ancestors(assertSourceDirectory(path))) {
    if (p===frameworkRoot || stat(join(p,manifest)))
      throw new Error('框架本体只能通过独立的自举任务修改，禁止作为业务工程导入或回写。');
    if (stat(join(p,'.git'))) break; // An independent project snapshot may live under local state.
  }
}

export function assertStateDirectory(path) {
  const actual=assertSourceDirectory(path);
  for (const p of ancestors(actual)) {
    if (p===frameworkRoot || stat(join(p,'.git')) || stat(join(p,manifest))) {
      if (!within(join(p,'.multiagenter'),actual)) throw new Error('Git 工程内的运行状态只能放在 .multiagenter 下。');
      break;
    }
  }
  // SQLite also writes sidecars. Reject redirection before opening even the instance lock.
  for (const name of ['instance','tasks','owner']) {
    for (const suffix of ['','-wal','-shm','-journal']) {
      const file=stat(join(actual,name+'.sqlite'+suffix));
      if (file && (!file.isFile() || file.nlink!==1)) throw new Error('状态库必须是独立普通文件。');
    }
  }
  for (const name of ['projects','baselines','worktrees','artifacts','versions','receipts','gate','backups','state',
    'docspace','designs','devices','p3','p4']) {
    if (stat(join(actual,name))?.isSymbolicLink()) throw new Error('运行目录不能通过链接重定向。');
  }
  return actual;
}

export function assertStateTarget(stateDir,path) {
  const root=assertStateDirectory(stateDir);
  const actual=assertSourceDirectory(path);
  if (!within(root,actual) || actual!==resolve(root,relative(resolve(stateDir),resolve(path))))
    throw new Error('运行文件不能通过链接或越界路径重定向。');
}
