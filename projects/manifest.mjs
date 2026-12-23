import { assertBusinessDirectory } from '../src/adapters/storage-boundary.mjs';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { git } from '../adapters/git.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const conflict = message => Object.assign(new Error(message), {status:409});
export async function digest(file) {
  const h = createHash('sha256');
  for await (const bytes of createReadStream(file)) h.update(bytes);
  return h.digest('hex');
}

export function safePath(root, path) {
  if (!path || isAbsolute(path) || /[\\\x00-\x1f]/.test(path) ||
      path.split('/').some(part => !part || ['.','..','.git'].includes(part.toLowerCase()))) {
    throw conflict('工程清单包含无效相对路径。');
  }
  return join(root,path);
}

export async function inspect(root, path) {
  const file = safePath(root,path);
  const stat = await lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (!stat) return null;
  if (!stat.isFile() || await realpath(file) !== file) throw conflict('清单只允许工程内的普通文件 · ' + path);
  return stat;
}
export const executable = stat => Boolean(stat.mode & 0o111);
export const stamp = s => [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join('-');

async function entries(root, watch) {
  const names = [];
  async function walk(path) {
    const dir = safePath(root,path);
    if (await realpath(dir) !== dir) throw conflict('扫描目录包含符号链接 · ' + path);
    for (const ent of await readdir(dir,{withFileTypes:true})) {
      if (['.git','.gradle','build','node_modules','__pycache__','.DS_Store'].includes(ent.name)) continue;
      const name = path + '/' + ent.name;
      if (ent.isDirectory()) await walk(name);
      else names.push(name);
    }
  }
  for (const path of watch) await walk(path);
  return names;
}

// Only the reviewed source set enters Git. New paths under watched roots require explicit classification.
export async function scan(root, paths, watch, assets) {
  const resources = new Set(assets.map(a=>a.path));
  const files = [], missing = [], unknown = [];
  const sourceSet = new Set(paths);
  for (const path of await entries(root,watch)) if (!resources.has(path) && !sourceSet.has(path)) unknown.push(path);
  for (const path of [...sourceSet].sort()) {
    if (resources.has(path)) throw conflict('制品不能同时进入源码快照 · ' + path);
    const stat = await inspect(root,path);
    if (!stat) { missing.push(path); continue; }
    if (stat.size > 16*1024*1024 || /\.(apk|onnx|aab|keystore|jks)$/i.test(path)) throw conflict('请将大文件或制品移出源码清单 · ' + path);
    files.push({path, sha256:hash(await readFile(join(root,path))), executable:executable(stat)});
  }
  return {files,missing,unknown:unknown.sort()};
}

export function differences(before, after) {
  const original = new Map(before.map(f=>[f.path,f]));
  const result = {added:[],modified:[],missing:after.missing,unknown:after.unknown};
  for (const f of after.files) {
    const old = original.get(f.path);
    if (!old) result.added.push(f.path);
    else if (old.sha256 !== f.sha256 || old.executable !== f.executable) result.modified.push(f.path);
  }
  return result;
}

export async function sourceVersion(root, path) {
  if (!path || !await inspect(root,path)) return null;
  const text = await readFile(join(root,path),'utf8');
  if (/\.gradle(\.kts)?$/.test(path)) return text.match(/\bversionName\s*=?\s*['"]([^'"\n]+)['"]/)?.[1] || null;
  if (/package\.json$/.test(path)) return JSON.parse(text).version || null;
  return text.trim().slice(0,80);
}

export async function preview(input) {
  const {id,name,versionFile,watch = [],include = [],assets = [],guide} = input;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || !name || !guide?.title ||
      !guide?.practice || !guide?.applies || !Array.isArray(guide.locations) || !guide.locations.length)
    throw conflict('请提供稳定工程 ID、名称和有适用条件的工程入口。');
  const source = await realpath(input.source), previous = await realpath(input.snapshot);
  assertBusinessDirectory(source);
  assertBusinessDirectory(previous);
  if ([relative(source,previous),relative(previous,source)].some(r=>r.split(sep)[0] !== '..')) throw conflict('原工程与快照必须分开。');
  if (await git(previous,['rev-parse','--show-toplevel']) !== previous || await git(previous,['status','--porcelain']))
    throw conflict('请指定干净的 Git 快照根目录。');
  const parent = await git(previous,['rev-parse','HEAD']);
  if (input.parent && input.parent !== parent) throw conflict('快照基线已改变，请重新预检。');
  const paths = (await git(previous,['ls-files','-z'])).split('\0').filter(Boolean);
  const before = await scan(previous,paths,[],[]);
  const after = await scan(source,[...paths,...include],watch,assets);
  const changes = differences(before.files,after);
  const version = await sourceVersion(source,versionFile), priorVersion = await sourceVersion(previous,versionFile);
  if (versionFile && (!version || !after.files.some(f=>f.path===versionFile))) throw conflict('清单需要包含可读取版本的文件。');
  if (guide.locations?.some(l=>!after.files.some(f=>f.path===l.path))) throw conflict('工程入口引用了不在快照中的文件。');
  const attachments = [];
  for (const {path,kind,sha256} of assets) {
    const stat = await inspect(source,path);
    if (!stat || !['model','apk','evidence'].includes(kind) || attachments.some(a=>a.path===path)) throw conflict('制品缺失、重复或分类无效 · ' + path);
    const actual = await digest(join(source,path));
    if (sha256 && sha256 !== actual) throw conflict('制品与回执中的摘要不符 · ' + path);
    attachments.push({path,kind,bytes:stat.size,sha256:actual});
  }
  const manifest = {id,name,source,previous,parent,priorVersion,version,versionFile,watch,changes,files:after.files,assets:attachments,guide};
  return {...manifest,revision:hash(JSON.stringify(manifest))};
}
