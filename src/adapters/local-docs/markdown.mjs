import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// A small Markdown backend for the same versioned document/workset operations.
// It never calls a process or claims to have promoted a native knowledge item.
const marker = '.docspace/markdown-v1';
export function isMarkdown(directory) {
  const path = join(directory, marker);
  const file = lstatSync(path, {throwIfNoEntry:false});
  if (!file) return false;
  if (!file.isFile() || file.size !== 2 || readFileSync(path,'utf8') !== '1\n')
    throw new Error('Markdown 工作集格式标识无效。');
  return true;
}

export function workspaceBackend(directory, expected) {
  const actual = isMarkdown(directory) ? 'Markdown' : 'Docspace';
  // Older pins predate the backend field and use the original layout.
  if (expected !== undefined && expected !== actual) throw new Error('文档后端与固定版本不符，请恢复原工作集。');
  return actual;
}
const validId = /^REQ-[a-zA-Z0-9_-]{1,128}$/;
const types = new Set(['api','prd','delivery','test-plan','frontend-tech-design']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function tree(root) {
  const nodes = [];
  const base = join(root, 'requirements');
  for (const id of (await readdir(base)).sort()) {
    if (!validId.test(id)) continue;
    for (const type of types) {
      const localPath = 'requirements/' + id + '/' + type + '.md';
      if (existsSync(join(root,localPath))) nodes.push({type:'requirement-doc',id:'requirement-doc:'+id+'-'+type,localPath});
    }
  }
  return nodes;
}

export async function markdown(root, args, signal) {
  signal?.throwIfAborted();
  const [action, sub, value] = args;
  if (action === 'init') {
    await mkdir(join(root,'.docspace'), {recursive:true,mode:0o700});
    await mkdir(join(root,'requirements'), {recursive:true});
    await writeFile(join(root,marker),'1\n',{flag:'wx'});
    return;
  }
  if (!isMarkdown(root)) throw new Error('原工作集需要已配置的 Docspace CLI。');
  if (action === 'tree') return JSON.stringify({nodes:await tree(root)});
  const id = action === 'join' ? sub : value;
  if (!validId.test(id)) throw new Error('本地文档标识无效。');
  if (action === 'req' && sub === 'create') {
    const index = args.indexOf('--docs');
    const requested = index > 0 ? args[index+1].split(',') : [];
    if (!requested.length || requested.some(type=>!types.has(type))) throw new Error('无效的本地文档类型。');
    const dir = join(root,'requirements',id);
    await mkdir(dir,{recursive:true});
    for (const type of requested) {
      await writeFile(join(dir,type+'.md'),'---\nid: '+id+'-'+type+'\ntype: '+type+'\n---\n\n',{flag:'wx'});
    }
    return;
  }
  if (action !== 'join') throw new Error('本地文档不支持该操作。');
  const paths = (await tree(root)).map(row=>row.localPath).filter(path=>path.startsWith('requirements/'+id+'/'));
  if (!paths.length) throw new Error('缺少本地工作集正文。');
  const note = 'common/experience/'+id.slice(4)+'.md';
  if (existsSync(join(root,note))) paths.push(note);
  const dir = join(root,'.docspace','worksets',id);
  await mkdir(dir,{recursive:true});
  const entries = [];
  for (const path of paths) {
    const bytes = await readFile(join(root,path));
    entries.push({path,contentHash:digest(bytes)});
  }
  await writeFile(join(dir,'index.md'), paths.map(path=>'- ['+path+'](../../../'+path+')').join('\n')+'\n');
  await writeFile(join(dir,'manifest.lock.yml'),JSON.stringify({format:'markdown/v1',entries},null,2)+'\n');
}
