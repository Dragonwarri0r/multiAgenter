import { assertBusinessDirectory, assertSourceDirectory, assertStateDirectory } from '../src/adapters/storage-boundary.mjs';
import { randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { git } from '../adapters/git.mjs';
import { advance, localRepository, manageLocalGit, prepareImport } from './local-git.mjs';
import { archiveFeature, importedProjects, importedVersion, openLibraryFile } from '../docspace/library.mjs';
import { conflict, digest, differences, hash, inspect, scan, sourceVersion, stamp } from './manifest.mjs';

const base = (dir,id) => resolve(dir,'projects',id);
const vault = (dir,sha) => resolve(dir,'artifacts','sha256',sha.slice(0,2),sha);
const copy = (from,to) => copyFile(from,to,constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
const pins = dir => importedProjects(dir);

export async function readManifest(stateDir, project) {
  const {id,revision,manifestHash} = project;
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(id) || !/^[0-9a-f]{64}$/.test(revision)) throw conflict('工程引用无效。');
  const bytes = await readFile(join(base(stateDir,id),revision,'manifest.json'));
  if (hash(bytes) !== manifestHash) throw conflict('工程清单与 Docspace 的固定摘要不符。');
  return JSON.parse(bytes);
}

async function storeAsset(stateDir, source, item, staging) {
  const file = vault(stateDir,item.sha256);
  await mkdir(dirname(file),{recursive:true,mode:0o700});
  const temp = join(staging,item.sha256);
  await copy(join(source,item.path),temp);
  try {
    if (await digest(temp) !== item.sha256) throw conflict('预检后制品已变化 · ' + item.path);
    await chmod(temp,0o400);
    try { await link(temp,file); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (await digest(file) !== item.sha256) throw conflict('仓内制品摘要不符 · ' + item.path);
    }
  } finally { await rm(temp,{force:true}); }
}

async function buildSource(staging, data) {
  const root = join(staging,'source');
  await mkdir(root);
  const run = args => git(root,args);
  await run(['init','-q','-b','snapshot']);
  await run(['fetch','-q','--no-tags',data.previous,data.parent]);
  for (const {path,sha256,executable} of data.files) {
    const file = join(root,path);
    await mkdir(dirname(file),{recursive:true});
    await copy(join(data.source,path),file);
    if (hash(await readFile(file)) !== sha256) throw conflict('预检后源码已变化 · ' + path);
    await chmod(file,executable ? 0o755 : 0o644);
  }
  await run(['add','-f','--','.']);
  const tree = await run(['write-tree']);
  const commit = tree === await run(['rev-parse',data.parent + '^{tree}']) ? data.parent :
    await run(['-c','user.name=Multiagenter','-c','user.email=import@localhost','commit-tree',tree,'-p',data.parent,'-m','Import '+data.id+' '+data.revision]);
  await run(['update-ref','HEAD',commit]);
  if (await run(['status','--porcelain'])) throw conflict('新快照与清单不一致。');
  return commit;
}

function feature(data, project) {
  const {version,priorVersion,changes,guide} = data;
  return ['# ' + guide.title, '外部导入 · 未经工作台独立验收',
    '## 开发基线',data.name + ' · ' + (version || project.baseline.slice(0,10)),
    '当前提交 `' + project.baseline + '`，上次快照 ' + (priorVersion || '') + ' `' + data.parent + '`。',
    '清单 SHA-256 `' + project.manifestHash + '`。修改 ' + changes.modified.length + ' 项，新增 ' + changes.added.length + ' 项。',
    '## 模块与入口',guide.locations.map(l=>'- ' + l.module + ' · `' + l.path + '`').join('\n'),
    '## 最近验证与已知缺口',guide.practice,
    '## 原始记录和制品', '按摘要保存在本机制品仓。以下记录保留导入时的来源分类。',
    data.assets.map(a=>'- ' + a.kind + ' · `' + a.path + '` · ' + a.bytes + ' B · `' + a.sha256 + '`').join('\n'),
    '## 源码变动',[...changes.modified,...changes.added].map(path=>'- `'+path+'`').join('\n')].join('\n\n') + '\n';
}

async function withImportLock(stateDir, action) {
  // SQLite releases the lock on process exit, including interrupted imports.
  const lock = new DatabaseSync(join(stateDir,'projects','import.lock.sqlite'));
  try {
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch (e) { if (e.errcode === 5) throw conflict('有另一项工程登记尚未结束。'); throw e; }
    return await action();
  } finally { lock.close(); }
}

export async function localGit(stateDir,id,action,versions=[]) {
  return withImportLock(stateDir,async ()=>{
    const pin = (await pins(stateDir)).find(p=>p.external.id === id);
    if (!pin) throw new Error('工程未登记。');
    await importedVersion(stateDir,id,pin.generation);
    return manageLocalGit(stateDir,base(stateDir,id),pin,action,versions,readManifest);
  });
}

// APKs are rebuildable. Never remove a model, evidence or a blob used by
// another project, even if it shares the same digest with an old package.
export async function pruneApks(stateDir,id,expected) {
  return withImportLock(stateDir,async ()=>{
    const all = await pins(stateDir);
    const current = all.find(pin=>pin.external.id === id)?.external;
    if (!current) throw conflict('工程未登记。');
    if (expected !== undefined && current.revision !== expected) throw conflict('登记版本已变化，请重新预览。');
    await check(stateDir,current,true);
    const keep = new Set(), candidates = new Map();
    for (const pin of all) {
      const projectId = pin.external.id;
      for (let gen=pin.generation; gen>0; gen--) {
        let project;
        try { project = await importedVersion(stateDir,projectId,gen); }
        catch (e) { if (e.status === 404 && gen < pin.generation) continue; throw e; }
        const {assets} = await readManifest(stateDir,project);
        if (projectId === id && gen === pin.generation && !assets.some(a=>a.kind==='apk'))
          throw conflict('当前版没有登记 APK，保留历史安装包。');
        for (const {kind,path,sha256,bytes} of assets) {
          if (projectId === id && gen < pin.generation && kind === 'apk')
            candidates.set(sha256,{version:project.version,path,sha256,bytes});
          else keep.add(sha256);
        }
      }
    }
    const packages = [];
    for (const [sha,item] of candidates) {
      if (keep.has(sha)) continue;
      if (!/^[0-9a-f]{64}$/.test(sha)) throw conflict('安装包摘要无效。');
      const file = vault(stateDir,sha);
      const stat = await inspect(dirname(file),sha);
      if (!stat) continue;
      if (stat.size !== item.bytes || await digest(file) !== sha) throw conflict('仓内安装包与登记不符 · '+item.path);
      packages.push(item);
    }
    if (expected !== undefined) for (const item of packages) await rm(vault(stateDir,item.sha256));
    return {preview:expected === undefined,revision:current.revision,version:current.version,
      bytes:packages.reduce((sum,p)=>sum+p.bytes,0),packages};
  });
}

export async function publish(stateDir, data, expected) {
  if (!expected || expected !== data.revision) throw conflict('工程内容已变化，请重新预检并核对清单摘要。');
  if (data.changes.missing.length || data.changes.unknown.length) throw conflict('清单有缺失或未分类文件，请核对后再导入。');
  const {id,name,source,previous,version,revision,guide} = data;
  assertStateDirectory(stateDir);
  assertBusinessDirectory(source);
  assertBusinessDirectory(previous);
  const root = base(stateDir,id);
  await mkdir(root,{recursive:true,mode:0o700});
  return withImportLock(stateDir,async ()=>{
    const all = await pins(stateDir);
    const prior = all.find(p=>p.external.id === id);
    if (prior?.external.revision === revision) { await check(stateDir,prior.external,true); return prior; }
    const aliases = [...new Set([source,previous,...(prior?.external.aliases || [])])];
    if (all.some(p=>p.external.id !== id && [p.external.workspace,...p.external.aliases].some(path=>aliases.includes(path))))
      throw conflict('该目录已属于另一工程。');
    if (prior && (prior.external.workspace !== previous || prior.external.baseline !== data.parent))
      throw conflict('更新必须从该工程当前登记的快照开始。');
    const repo = await localRepository(root,id);
    const target = join(root,revision);
    const staging = await mkdtemp(join(root,'.staging-'));
    try {
      for (const item of data.assets) await storeAsset(stateDir,source,item,staging);
      const baseline = await buildSource(staging,data);
      const bytes = JSON.stringify({...data,baseline}) + '\n';
      // A Git-managed project keeps only the manifest per revision.
      const record = repo ? join(staging,'record') : staging;
      if (repo) {
        await mkdir(record);
        await prepareImport(repo,join(staging,'source'),data.parent,baseline);
      }
      await writeFile(join(record,'manifest.json'),bytes);
      try { await rename(record,target); }
      catch(e) {
        if (!['EEXIST','ENOTEMPTY'].includes(e.code)) throw e;
        // A previous attempt may have stopped after staging and before Docspace publication.
        const existing = JSON.parse(await readFile(join(target,'manifest.json')));
        if (JSON.stringify({...existing,baseline}) + '\n' !== bytes) throw conflict('已有快照的清单不符。');
      }
      const manifest = await readFile(join(target,'manifest.json'));
      const project = {id,name,source,aliases,workspace:repo ?? join(target,'source'),baseline:JSON.parse(manifest).baseline,
        revision,version,manifestHash:hash(manifest),priorVersion:data.priorVersion,priorBaseline:data.parent,
        models:data.assets.filter(a=>a.kind==='model').length,evidence:data.assets.filter(a=>a.kind==='evidence').length};
      if (repo && baseline !== project.baseline) {
        // On retry the commit timestamp can differ. Reuse the first verified tree.
        const candidate = join(staging,'source');
        await git(candidate,['fetch','-q','--no-tags','--',repo,project.baseline]);
        if (await git(candidate,['rev-parse',project.baseline+'^{tree}']) !== await git(candidate,['rev-parse','HEAD^{tree}']))
          throw conflict('已有快照源码与重试内容不符。');
        await git(candidate,['checkout','-q','--detach',project.baseline]);
      }
      await check(stateDir,repo ? {...project,workspace:join(staging,'source')} : project,true);
      const task = {id:prior?.sourceId || randomUUID(),project:name,workspace:project.workspace,projectSource:project,external:project,
        title:guide.title,description:'外部工程登记。' + guide.applies};
      const pin = await archiveFeature({stateDir,task,body:feature(data,project),locations:guide.locations,applies:guide.applies,
        practice:'外部导入 ' + (version || '') + ' · ' + project.baseline + '。尚无工作台独立验收。\n\n' + guide.practice,baseVersion:prior?.version || 0});
      if (repo) await advance(repo,project);
      return pin;
    } finally { await rm(staging,{recursive:true,force:true}); }
  });
}

// A stat change invalidates the cache. An explicit verify always streams every byte.
const known = new Map();
async function matches(root,path,sha,full) {
  const file = join(root,path), stat = await inspect(root,path);
  if (!stat) return false;
  const key = sha + '-' + stamp(stat);
  if (!full && known.get(file) === key) return true;
  if (await digest(file) !== sha) return false;
  known.set(file,key);
  return true;
}

export async function check(stateDir, project, full=false, report=false) {
  const data = await readManifest(stateDir,project);
  const {source,workspace,baseline} = project;
  assertBusinessDirectory(source);
  assertBusinessDirectory(workspace);
  if (data.source !== source || data.baseline !== baseline || data.revision !== project.revision ||
      await realpath(source) !== source || await realpath(workspace) !== workspace)
    throw conflict('工程目录或开发基线与固定清单不一致。');
  const current = await scan(source,data.files.map(f=>f.path),data.watch,data.assets);
  const changes = differences(data.files,current);
  const realVersion = await sourceVersion(source,data.versionFile);
  const problems = [];
  const drift = Object.values(changes).flat();
  if (drift.length) problems.push('原工程 ' + (realVersion || '') + ' 与开发基线 ' + (project.version || '') + ' 相差 ' + drift.length + ' 项 · ' + drift.slice(0,3).join('、'));
  if (await git(workspace,['rev-parse','HEAD']) !== baseline || await git(workspace,['status','--porcelain']))
    problems.push('开发快照已被更改');
  for (const a of data.assets) {
    const root = dirname(vault(stateDir,a.sha256));
    if (!await matches(root,a.sha256,a.sha256,full)) problems.push('制品仓缺失或损坏 · ' + a.path);
    if (a.kind === 'model' && !await matches(source,a.path,a.sha256,full)) problems.push('原工程模型已变化 · ' + a.path);
  }
  if (!report && problems.length) throw conflict(problems.join('。') + '。请核对后重新登记，已停止使用旧快照。');
  const evidenceFiles = data.assets.filter(a=>a.kind==='evidence').map(a=>({path:a.path,sha256:a.sha256}));
  return {realVersion,changes,problems,ready:!problems.length,evidenceFiles};
}

function history(project, tasks) {
  const related = tasks.filter(t=>t.status === 'delivered' && t.route !== 'android-qa' && t.candidate?.commit &&
    (project.aliases.includes(t.workspace) || t.projectSource?.id === project.id));
  const card = task => task ? {id:task.id,title:task.title,commit:task.candidate.commit} : null;
  const accepted = related.find(t=>t.androidHandoff?.stage === 'passed' && tasks.some(q=>q.id===t.androidHandoff.qaTaskId &&
    q.status === 'delivered' && q.qa?.phase === 'passed' && q.androidHandoff?.sourceId === t.id));
  return {lastSource:card(related[0]),lastAccepted:card(accepted)};
}

export function createProjectRegistry(stateDir,resolveGit,list) {
  async function lookup(path,all) {
    const normalized = await realpath(path).catch(()=>resolve(path));
    return all.find(({external:p})=>path==='project:'+p.id || p.workspace===normalized || p.aliases.includes(normalized));
  }
  async function bind(path) {
    const all = await pins(stateDir);
    if (!all.length) return resolveGit(path);
    let found = await lookup(path,all);
    if (!found) {
      const repo = await resolveGit(path);
      found = await lookup(repo.workspace,all);
      if (!found) return repo;
    }
    const project = found.external;
    await importedVersion(stateDir,project.id,found.generation);
    const {evidenceFiles} = await check(stateDir,project);
    const repo = await resolveGit(project.workspace);
    if (repo.baseline !== project.baseline || repo.workspace !== project.workspace) throw conflict('工程快照不再指向登记的提交。');
    return {...repo,projectSource:{...project,sourceId:found.sourceId,generation:found.generation,independentPlan:null,
      ...history(project,list()),evidenceFiles}};
  }
  async function recheck(task) {
    for (const m of task.multi?.modules || [task]) {
      if (m.path || m.workspace) assertSourceDirectory(m.path || m.workspace);
    }
    const sources = (task.multi?.modules || [task]).map(m=>m.projectSource).filter(Boolean);
    if (!sources.length && !existsSync(join(stateDir,'projects'))) return;
    const all = await pins(stateDir);
    // Also guard tasks created on an older release, before a path was bound.
    for (const m of task.multi?.modules || [task]) {
      if (!m.projectSource && all.some(p=>p.external.aliases.includes(m.path || m.workspace)))
        throw conflict('该工程已登记新基线，请在核对后重新发单。旧任务仍可查看。');
    }
    for (const source of sources) {
      const current = all.find(p=>p.external.id===source.id);
      if (current?.external.revision !== source.revision) throw conflict('工程基线已更新，请从新基线重新发单。原方案和证据仍可查看。');
      await importedVersion(stateDir,source.id,source.generation);
      await check(stateDir,source);
    }
  }
  async function directory() {
    const tasks = list();
    return (await pins(stateDir)).map(pin=>({...pin.external,sourceId:pin.sourceId,generation:pin.generation,
      independentPlan:null,...history(pin.external,tasks)}));
  }
  async function preflight(id) {
    const project = (await directory()).find(p=>p.id === id);
    if (!project) throw Object.assign(new Error('工程尚未登记。'),{status:404});
    try {
      await importedVersion(stateDir,project.id,project.generation);
      const result = await check(stateDir,project,false,true);
      return {...project,...result};
    } catch (e) {
      return {...project,ready:false,problems:[e.status ? e.message : '无法读取工程清单、真实目录或开发快照。']};
    }
  }
  async function openImport(id,generation,kind) {
    const entry = (await pins(stateDir)).find(p=>p.sourceId===id);
    if (!entry) throw Object.assign(new Error('找不到该来源。'),{status:404});
    return openLibraryFile(stateDir,entry.scope,id,generation,kind);
  }
  async function evidence(id,generation,sha) {
    const data = await readManifest(stateDir,await importedVersion(stateDir,id,generation));
    const item = data.assets.find(a=>a.kind==='evidence' && a.sha256===sha);
    if (!item || item.bytes > 8*1024*1024) throw conflict('未登记此证据或文件超过在线查看大小。');
    const bytes = await readFile(vault(stateDir,sha));
    if (hash(bytes) !== sha) throw conflict('证据摘要不一致。');
    return {bytes,type:item.path.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8'};
  }
  return {bind,recheck,directory,preflight,openImport,evidence};
}
