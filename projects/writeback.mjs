// Local operator only. No endpoint accepts a path or byte stream for writing to an original project.
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertBusinessDirectory, assertStateDirectory } from '../src/adapters/storage-boundary.mjs';
import { changedCandidateFiles, git } from '../adapters/git.mjs';
import { conflict, executable, hash, inspect, safePath } from './manifest.mjs';
import { readManifest } from './registry.mjs';

async function fingerprint(root,path) {
  const stat = await inspect(root,path);
  if (!stat) return null;
  if (stat.size > 16*1024*1024) throw conflict('大文件请单独处理。');
  return {sha256:hash(await readFile(join(root,path))),executable:executable(stat)};
}
const same = (a,b) => a?.sha256 === b?.sha256 && a?.executable === b?.executable;

async function replace(root,path,old,bytes,mode) {
  const target = safePath(root,path);
  if (await realpath(dirname(target)) !== dirname(target)) throw conflict('目标目录不可用。');
  const temp = join(dirname(target),'.incoming-' + randomUUID());
  await writeFile(temp,bytes,{flag:'wx',mode:0o600});
  try {
    const stat = await inspect(root,path);
    await chmod(temp,((stat?.mode ?? 0o644) & 0o666) | (mode ? 0o111 : 0));
    if (!same(old,await fingerprint(root,path))) throw conflict('回写时原文已变化。');
    if (old) await rename(temp,target);
    else await link(temp,target); // Exclusive creation, including if a new file appeared during review.
  } finally { await rm(temp,{force:true}); }
}

export async function writeback(stateDir,project,taskId,expectedCommit) {
  assertStateDirectory(stateDir);
  assertBusinessDirectory(project.source);
  const db = new DatabaseSync(join(stateDir,'tasks.sqlite'),{readOnly:true});
  let task;
  try { task = JSON.parse(db.prepare('SELECT data FROM tasks WHERE id=?').get(taskId)?.data || 'null'); }
  finally { db.close(); }
  const line = task?.multi?.lines.find(l=>task.multi.modules.some(m=>m.id===l.moduleId && m.projectSource?.id===project.id));
  const source = line ? task.multi.modules.find(m=>m.id===line.moduleId).projectSource : task?.projectSource;
  const {candidate,worktree} = line || task || {};
  if (task?.status !== 'delivered' || source?.revision !== project.revision || source.id !== project.id ||
      !candidate?.commit || !worktree || !candidate.tests?.length || !candidate.tests.every(t=>t.passed))
    throw conflict('需要本工程当前基线已交付且自测通过的源码候选。');
  if (expectedCommit && expectedCommit !== candidate.commit) throw conflict('候选已变化，请重新预览。');
  const {files,watch,assets} = await readManifest(stateDir,project);
  const oldFiles = new Map(files.map(f=>[f.path,f]));
  await git(worktree,['merge-base','--is-ancestor',project.baseline,candidate.commit]);
  const changes = await changedCandidateFiles([worktree],project.baseline,candidate.commit);
  const results = [];
  for (const {path,change} of changes) {
    try {
      const old = oldFiles.get(path);
      if ((!old && (change !== 'A' || !watch.some(w=>path.startsWith(w+'/')))) ||
          (old && change !== 'M') || assets.some(a=>a.path===path) || /\.(apk|onnx|aab|keystore|jks)$/.test(path))
        throw conflict('删除、类型变更或清单外文件需要单独核对。');
      const file = safePath(worktree,path);
      const stat = await inspect(worktree,path);
      if (!stat || stat.size > 16*1024*1024) throw conflict('候选文件缺失或超限。');
      const bytes = await readFile(file);
      const tree = await git(worktree,['--literal-pathspecs','ls-tree',candidate.commit,'--',path]);
      const object = createHash(candidate.commit.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
      const mode = executable(stat);
      if (!tree.startsWith((mode?'100755':'100644') + ' blob ' + object + '\t'))
        throw conflict('工作树与固定的候选提交不同。');
      const current = await fingerprint(project.source,path);
      if (same(current,{sha256:hash(bytes),executable:mode})) { results.push({path,status:'unchanged'}); continue; }
      if (!same(current,old)) throw conflict('原工程文件已被修改。');
      if (expectedCommit) await replace(project.source,path,old,bytes,mode);
      results.push({path,status:expectedCommit ? 'applied' : 'ready'});
    } catch (e) { results.push({path,status:'conflict',reason:e.message}); }
  }
  return {taskId,commit:candidate.commit,preview:!expectedCommit,results};
}
