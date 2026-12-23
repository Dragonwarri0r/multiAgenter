import { isMarkdown, workspaceBackend } from '../src/adapters/local-docs/markdown.mjs';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { contentParts, readDocumentTree, requirementDocumentPath, runDocument, treeDocumentPath } from '../adapters/docspace-local.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const scopePattern = /^(?:ws-[a-f0-9]{24}|repo-[a-f0-9]{24}|android-[a-z0-9-]{1,64}|project-[a-z][a-z0-9-]{0,47})$/;
const generationName = value => 'g' + String(value).padStart(8, '0');
const repoScope = path => 'repo-' + sha(path).slice(0, 24);
const problem = (status, message) => Object.assign(new Error(message), {status});

export function libraryScopes(task, androidBindings = []) {
  const modules = task.multi?.modules || [{path:task.workspace,projectSource:task.projectSource}];
  const projects = modules.map(m=>m.projectSource).filter(Boolean);
  const paths = [...modules.map(m=>m.path), ...projects.flatMap(p=>p.aliases)];
  const scopes = [...projects.map(p=>'project-' + p.id), ...paths.map(repoScope)];
  if (task.multi) scopes.unshift(task.multi.workspaceId);
  else if (task.androidHandoff?.projectId) scopes.unshift('android-' + task.androidHandoff.projectId);
  for (const binding of androidBindings) {
    if (paths.includes(binding.workspace)) scopes.push('android-' + binding.projectId);
  }
  return [...new Set(scopes)];
}

function projectRoot(stateDir, scope) {
  if (!scopePattern.test(scope)) throw new Error('Docspace 项目标识无效。');
  return join(stateDir, 'docspace', 'projects', scope);
}

async function directories(root) {
  try { return (await readdir(root, {withFileTypes:true})).filter(d => d.isDirectory()).map(d => d.name); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

const catalogFile = '.docspace/delivery-catalog.json';
async function catalogAt(root, gen) {
  return JSON.parse(await readFile(join(root, generationName(gen), catalogFile), 'utf8'));
}
async function latest(root) {
  const name = (await directories(root)).filter(s => /^g\d{8}$/.test(s)).sort().at(-1);
  return name ? {gen:Number(name.slice(1)), records:await catalogAt(root, Number(name.slice(1)))} : {gen:0, records:{}};
}

export async function libraryRecords(stateDir, scopes) {
  scopes ??= (await directories(join(stateDir, 'docspace', 'projects'))).filter(s => scopePattern.test(s));
  const catalogs = await Promise.all([...new Set(scopes)].map(scope => latest(projectRoot(stateDir, scope))));
  return catalogs.flatMap(c => Object.values(c.records)).sort((a,b) => b.savedAt.localeCompare(a.savedAt));
}

function reqKey(id,type = 'delivery') {
  if (typeof id !== 'string' || !safeId.test(id)) throw new Error('Docspace 来源任务标识无效。');
  const requirementId = 'REQ-' + id;
  return {requirementId, type, nodeId:'requirement-doc:' + requirementId + '-' + type};
}

const docRef = pin => 'docspace:' + pin.scope + '/' + pin.sourceId + '/experience/v' + pin.version + '#sha256=' + pin.files.experience.digest;

async function verifiedFiles(stateDir, pin, copiedWorkspace) {
  const key = reqKey(pin.sourceId);
  if (!Number.isSafeInteger(pin.generation) || pin.generation < 1 || pin.ref !== docRef(pin)) throw problem(409, '项目经验引用无效。');
  const workspace = copiedWorkspace || join(projectRoot(stateDir,pin.scope), generationName(pin.generation));
  workspaceBackend(workspace,pin.backend);
  const {feature, brief, experience, workset, index} = pin.files;
  const path = requirementDocumentPath(workspace,feature.path,key);
  const paths = {feature:path, brief:join(dirname(path),'prd.md'), experience:join(workspace,'common','experience',pin.sourceId + '.md'),
    workset:join(workspace,'.docspace','worksets',key.requirementId,'manifest.lock.yml'),
    index:join(workspace,'.docspace','worksets',key.requirementId,'index.md')};
  const entries = await Promise.all(Object.entries({feature,brief,experience,workset,index}).map(async ([kind, file]) => {
    if (file.path !== relative(workspace, paths[kind])) throw problem(409, 'Docspace 归档位置与固定引用不符。');
    const bytes = await readFile(paths[kind]).catch(e => {if (e.code === 'ENOENT') throw problem(409, '找不到已固定的项目归档文件。'); throw e;});
    if (sha(bytes) !== file.digest) throw problem(409, 'Docspace 归档文件与固定摘要不符。');
    return [kind,bytes];
  }));
  return Object.fromEntries(entries);
}

export async function openLibraryFile(stateDir, scope, sourceId, generation, kind) {
  if (!Number.isSafeInteger(generation) || generation < 1 || generation > 99999999) throw problem(404,'找不到该归档版本。');
  let catalog;
  try { catalog = await catalogAt(projectRoot(stateDir,scope), generation); }
  catch (e) { if (e.code === 'ENOENT') throw problem(404,'找不到该归档版本。'); throw e; }
  const pin = catalog[sourceId];
  if (pin?.generation !== generation || !Object.hasOwn(pin.files,kind)) throw problem(404,'这版文档不属于该来源任务。');
  return {bytes:(await verifiedFiles(stateDir,pin))[kind], digest:pin.files[kind].digest};
}

function lessonBody(task, applies, practice, featurePath, locations) {
  const lines = locations.slice(0,8).map(item => '- ' + item.module + ' · ' + item.path);
  return ['# ' + task.title, '[功能文件与验证依据](../../' + featurePath + ') · ' + (task.external ? '外部导入 ' : '来源任务 ') + task.id,
    ...(lines.length ? ['## 代码入口',lines.join('\n')] : []),'## 适用条件',applies,'## 可复用做法',practice].join('\n\n') + '\n';
}

export async function loadArchive(stateDir, task, includeBody = false) {
  const {records} = await latest(projectRoot(stateDir,libraryScopes(task)[0]));
  const pin = records[task.id];
  if (!pin) return null;
  const {experience,feature} = await verifiedFiles(stateDir,pin);
  const prefix = lessonBody(task,pin.applies,'',pin.files.feature.path,pin.locations).slice(0,-1);
  const {body} = contentParts(experience.toString('utf8'));
  if (!body.startsWith(prefix)) throw problem(409,'项目经验与来源记录不一致。');
  return {...pin,practice:body.slice(prefix.length).trimEnd(),...(includeBody ? {body:contentParts(feature.toString('utf8')).body} : {})};
}

// Publish only complete native Markdown workspaces. The previous generation also
// remains readable by tasks which already pinned a lesson before a revision.
export async function archiveFeature({stateDir, task, body, locations, applies, practice, baseVersion, signal}) {
  const scope = libraryScopes(task)[0], root = projectRoot(stateDir,scope);
  const key = reqKey(task.id), group = 'feature-' + task.id;
  const experiencePath = 'common/experience/' + task.id + '.md';
  const inputHash = sha(JSON.stringify([body, applies, practice]));
  await mkdir(root, {recursive:true, mode:0o700});
  for (;;) {
    signal?.throwIfAborted();
    const {gen,records} = await latest(root);
    const previous = records[task.id];
    if (previous) {
      await verifiedFiles(stateDir,previous);
      if (previous.inputHash === inputHash) return previous;
    }
    if ((previous?.version || 0) !== baseVersion) throw problem(409,'项目经验已有新版，请重新打开后修改。');
    const staging = await mkdtemp(join(root,'.preparing-'));
    const run = args => runDocument(staging,args,signal);
    try {
      if (gen) {
        await cp(join(root,generationName(gen)),staging,{recursive:true, mode:constants.COPYFILE_FICLONE});
        // A native editor may have changed a published file on disk. Never carry it into a new workset as verified.
        for (const existing of Object.values(records)) await verifiedFiles(stateDir,existing,staging);
      } else {
        await cp(new URL('./blueprint/',import.meta.url),staging,{recursive:true});
        await run(['init','--id',scope,'--title=' + (task.multi?.workspaceName || task.project)]);
      }
      if (!previous) {
        await run(['req','create',key.requirementId,'--title=' + task.title.slice(0,120),'--project',scope,'--status',task.external ? 'draft' : 'delivered','--owner','delivery','--docs','prd,delivery']);
        if (!isMarkdown(staging)) {
          await run(['group','create',group,'--title=' + task.title,'--default-doc',experiencePath]);
          await run(['req','link-group',key.requirementId,group,'--relation','promotes-to','--owner','delivery','--reason','交付经验与来源']);
        }
      }
      const tree = await readDocumentTree(staging,signal,runDocument,key.requirementId);
      const feature = treeDocumentPath(staging,tree,key);
      const featurePath = relative(staging,feature);
      const header = contentParts(await readFile(feature,'utf8')).header;
      await writeFile(feature,header + body);
      const brief = treeDocumentPath(staging,tree,reqKey(task.id,'prd'));
      const briefHeader = contentParts(await readFile(brief,'utf8')).header;
      const approved = task.workflow?.product?.artifact || task.multi?.documents.find(d => d.kind === 'brief');
      await writeFile(brief,briefHeader + '# ' + task.title + '\n\n' + task.description +
        (approved ? '\n\n需求正文固定引用 ' + approved.ref : '') + '\n\n[功能文件与交付依据](delivery.md)\n');
      const note = ['---','id: ' + group,'title: ' + JSON.stringify(task.title),'scope: common','groups: [' + group + ']',
        'status: active','---','',lessonBody(task,applies,practice,featurePath,locations)].join('\n');
      await mkdir(dirname(join(staging,experiencePath)),{recursive:true});
      await writeFile(join(staging,experiencePath),note);
      if (!previous && !isMarkdown(staging)) {
        const output = await run(['promote','--from',featurePath,'--to',experiencePath,'--group',group,
          '--requirement',key.requirementId,'--owner','delivery','--reason=' + applies]);
        const kb = output.match(/Created knowledge backlog item (KB-\d+):/);
        if (!kb) throw new Error('Docspace 没有返回知识条目编号。');
        await run(['knowledge','resolve',kb[1],'--status','resolved','--resolution','经验正文与来源已归档']);
      }
      await run(['join',key.requirementId]);
      const worksetDir = '.docspace/worksets/' + key.requirementId;
      const paths = {feature:featurePath, brief:relative(staging,brief), experience:experiencePath, index:worksetDir + '/index.md', workset:worksetDir + '/manifest.lock.yml'};
      const files = {};
      for (const [kind,path] of Object.entries(paths)) files[kind] = {path,digest:sha(await readFile(join(staging,path)))};
      const pin = {backend:workspaceBackend(staging),scope,repository:task.multi ? null : repoScope(task.workspace),sourceId:task.id,project:task.multi?.workspaceName || task.project,title:task.title,applies,locations,
        generation:gen+1,version:baseVersion+1,savedAt:new Date().toISOString(),inputHash,files};
      if (task.external) pin.external = task.external;
      pin.ref = docRef(pin);
      await writeFile(join(staging,catalogFile), JSON.stringify({...records,[task.id]:pin}) + '\n');
      signal?.throwIfAborted();
      try { await rename(staging,join(root,generationName(gen+1))); }
      catch (e) { if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY') continue; throw e; }
      return pin;
    } finally { await rm(staging,{recursive:true,force:true}); }
  }
}

const segmenter = new Intl.Segmenter('zh-CN',{granularity:'word'});
const stopWords = new Set(['任务','项目','工作','需要','功能','实现','增加','使用','一个','显示','需求','验证','修改','src','main','js','md']);
const terms = text => new Set(Array.from(segmenter.segment(text.toLowerCase()), s => s.isWordLike && s.segment)
  .filter(s => s && s.length > 1 && !stopWords.has(s)));

export async function selectExperience(stateDir, task, sourceId, expectedRef, bindings) {
  if (task.route === 'android-qa') return [];
  const records = await libraryRecords(stateDir,libraryScopes(task,bindings));
  if (sourceId) {
    const found = records.find(r => r.sourceId === sourceId);
    if (!found) throw problem(400,'所选经验不属于本任务绑定的工程或工作区。');
    if (expectedRef && expectedRef !== found.ref) throw problem(409,'所选经验已修订，请重新打开发单表单核对版本。');
    return [found];
  }
  const words = terms(task.title + ' ' + task.description);
  return records.map(pin => ({pin, score:[...terms([pin.title,pin.applies,...pin.locations.map(l=>l.path)].join(' '))].filter(w => words.has(w)).length}))
    .filter(r => r.score >= 2).sort((a,b) => b.score-a.score).slice(0,2).map(r => r.pin);
}

export async function experienceContext(stateDir, pins) {
  if (!pins?.length) return '';
  const notes = await Promise.all(pins.map(async pin => {
    const files = await verifiedFiles(stateDir,pin);
    return pin.ref + '\n' + contentParts(files.experience.toString('utf8')).body;
  }));
  return '\n项目经验供查证。核对本次基线、适用条件与批准范围后引用相关做法，独立验收沿用本任务的固定标准。\n' + notes.join('\n');
}

// One stable source per registered project. A new native generation publishes the
// project pointer and the matching lesson together, including on re-import.
export async function importedProjects(stateDir) {
  const names = await directories(join(stateDir,'docspace','projects'));
  return (await libraryRecords(stateDir,names.filter(s=>s.startsWith('project-') && scopePattern.test(s))))
    .filter(pin=>pin.external && pin.scope === 'project-' + pin.external.id);
}

export async function importedVersion(stateDir,id,generation) {
  if (!Number.isSafeInteger(generation) || generation < 1 || generation > 99999999) throw problem(404,'工程版本无效。');
  const scope = 'project-' + id;
  let catalog;
  try { catalog = await catalogAt(projectRoot(stateDir,scope),generation); }
  catch (e) { if (e.code === 'ENOENT') throw problem(404,'没有这版工程档案。'); throw e; }
  const pin = Object.values(catalog).find(p=>p.generation===generation && p.scope===scope && p.external?.id===id);
  if (!pin) throw problem(404,'找不到该工程的导入版本。');
  await verifiedFiles(stateDir,pin);
  return pin.external;
}
