// Private delivery receipts have their own working tree, index, refs and objects.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git } from '../adapters/git.mjs';

const framework = fileURLToPath(new URL('../',import.meta.url));
const marker = '.multiagenter-data.json';
const format = 'multiagenter.data/v1';
const sha = value => createHash('sha256').update(value).digest('hex');
const within = (base,path) => {
  const rel = relative(base,path);
  return rel !== '..' && !rel.startsWith('..'+sep) && !isAbsolute(rel);
};
const info = path => lstat(path).catch(error=>{
  if (error.code!=='ENOENT') throw error;
});

export function dataLocation() {
  const configured = process.env.MULTIAGENTER_DATA_REPO;
  if (configured && !isAbsolute(configured)) throw new Error('MULTIAGENTER_DATA_REPO 必须为绝对路径。');
  return configured || resolve(framework,'..',basename(framework)+'-data');
}

async function separate(path,source) {
  const root = await realpath(source);
  const destination = resolve(path);
  const parent = await realpath(dirname(destination));
  const actual = join(parent,basename(destination));
  if (within(root,actual) || within(actual,root)) throw new Error('数据仓和本体仓必须位于独立目录，不能相互嵌套。');
  // Refuse to put a standalone repo under a different checkout.
  for (let p=parent; ; p=dirname(p)) {
    if (await info(join(p,'.git'))) throw new Error('数据仓不能嵌入已有 Git 工作树。');
    if (p===dirname(p)) break;
  }
  return actual;
}

export async function initData(path,source=framework) {
  const target = await separate(path,source);
  await mkdir(target,{mode:0o700});
  await git(target,['init','--quiet','--initial-branch=main']);
  const files = {
    [marker]:JSON.stringify({format})+'\n',
    '.gitignore':'/*\n!/.gitignore\n!/.multiagenter-data.json\n!/README.md\n!/deliveries/\n/deliveries/*\n!/deliveries/*-'+'?'.repeat(64)+'.json\n',
    'README.md':'# 私有交付数据\n\n此仓库仅用于私有交付记录。请独立审核访问权限和提交内容。禁止公开或连接框架远端。\n\n' +
      'deliveries/ 存放按任务编号和内容摘要命名的交付索引。原工程、凭据、运行库、日志、模型、音频和安装包保留在各自的存储中。\n',
  };
  for (const [name,content] of Object.entries(files))
    await writeFile(join(target,name),content,{flag:'wx',mode:0o600});
  return checkData(target,source);
}

export async function checkData(path,source=framework) {
  const target = await separate(path,source);
  const meta = join(target,'.git');
  const file = join(target,marker);
  if (!(await info(target))?.isDirectory() || !(await info(meta))?.isDirectory() ||
      await info(join(meta,'commondir')) || await info(join(meta,'objects','info','alternates')) ||
      !(await info(join(meta,'objects')))?.isDirectory() ||
      !(await info(file))?.isFile() || JSON.parse(await readFile(file,'utf8')).format!==format ||
      await git(target,['rev-parse','--show-toplevel'])!==target ||
      await git(target,['rev-parse','--path-format=absolute','--git-common-dir'])!==meta)
    throw new Error('需要独立的私有数据 Git 仓。请检查路径、仓库标识与对象库。');
  return target;
}

function receipt(task) {
  // Only fixed identifiers. Never copy a DB row, command, free text, or host path.
  const route = task.route ?? 'quick';
  const candidates = route==='multi' ? task.multi?.manifest : [{baseline:task.baseline, commit:task.candidate?.commit}];
  const oid = value=>typeof value==='string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
  if (task.status!=='delivered' || typeof task.id!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(task.id) ||
      !['quick','standard','multi','android-qa'].includes(route) || !Array.isArray(candidates) || !candidates.length ||
      candidates.some(item=>!oid(item?.baseline) || !oid(item?.commit)) ||
      (route==='multi' && (candidates.length<2 || new Set(candidates.map(item=>item.moduleId)).size!==candidates.length ||
        candidates.some(item=>typeof item.moduleId!=='string' || !/^[a-z][a-z0-9-]{0,39}$/.test(item.moduleId)))))
    throw new Error('交付记录缺少有效的任务、基线或候选标识。');
  const checksum = task.candidate?.sha256;
  return {format:'multiagenter.delivery/v1',id:task.id,route,status:task.status,
    approvedVersion:Number.isSafeInteger(task.approvedVersion)?task.approvedVersion:null,
    candidates:candidates.map(({moduleId,baseline,commit})=>({...(route==='multi'?{moduleId}:{}),baseline,commit})),
    ...(typeof checksum==='string' && /^[a-f0-9]{64}$/.test(checksum)?{artifactSha256:checksum}:{})};
}

export async function snapshotData(path,stateDir,source=framework) {
  const target = await checkData(path,source);
  const db = new DatabaseSync(join(stateDir,'tasks.sqlite'),{readOnly:true});
  let rows;
  try {
    rows = db.prepare("SELECT id,data FROM tasks WHERE json_extract(data,'$.status')='delivered' ORDER BY id").all()
      .map(row=>{
        const task=JSON.parse(row.data);
        if (task.id!==row.id) throw new Error('任务编号与原记录不符。');
        const content=JSON.stringify(receipt(task),null,2)+'\n';
        return {file:task.id+'-'+sha(content)+'.json',content};
      });
  } finally { db.close(); }
  const dir = join(target,'deliveries');
  if (!await info(dir)) await mkdir(dir,{mode:0o700});
  if (!(await lstat(dir)).isDirectory()) throw new Error('交付索引目录不能是链接。');
  let added=0;
  for (const {file,content} of rows) {
    const out=join(dir,file);
    try { await writeFile(out,content,{flag:'wx',mode:0o600}); added++; }
    catch (error) {
      if (error.code!=='EEXIST') throw error;
      const existing = await lstat(out);
      if (!existing.isFile() || existing.nlink!==1 || await readFile(out,'utf8')!==content)
        throw new Error('已归档的文件发生变化，请复核数据仓。');
    }
  }
  return {repository:target,delivered:rows.length,added};
}

async function main([action,dir,...extra]) {
  const target=dataLocation();
  if (!extra.length && action==='init' && !dir) return initData(target);
  if (!extra.length && action==='check' && !dir) return checkData(target);
  if (!extra.length && action==='snapshot' && dir) return snapshotData(target,resolve(dir));
  throw new Error('用法 npm run data -- init | check | snapshot <状态目录>');
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv.slice(2)).then(value=>console.log(JSON.stringify(value,null,2))).catch(error=>{
    console.error(error.message);
    process.exitCode=1;
  });
