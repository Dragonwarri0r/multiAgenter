import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../adapters/git.mjs';
import { importedVersion } from '../docspace/library.mjs';
import { conflict } from './manifest.mjs';

const summary = 'refs/heads/milestones';
const tagPrefix = 'refs/tags/milestone/';
const identity = ['-c','user.name=Multiagenter','-c','user.email=import@localhost'];
const head = dir => git(dir,['rev-parse','HEAD']);
const ref = (dir,name) => git(dir,['for-each-ref','--format=%(objectname)',name]);

export async function localRepository(root, id) {
  const repo = join(root,'source');
  if (!existsSync(repo)) return null;
  if (await realpath(repo) !== repo || await realpath(join(repo,'.git')) !== join(repo,'.git') ||
      await git(repo,['config','--local','--get','multiagenter.project']) !== id ||
      await git(repo,['symbolic-ref','-q','HEAD']) !== 'refs/heads/snapshot' ||
      await git(repo,['status','--porcelain']))
    throw conflict('本地 Git 基线目录已变动，保留现场。请在独立工作树内开发。');
  return repo;
}

// The only persistent source checkout advances by fast-forward. A crash after
// Docspace publication can be recovered from the already fetched commit.
export async function advance(repo, project) {
  const current = await head(repo);
  if (current === project.baseline) return;
  if (current !== project.priorBaseline || await git(repo,['status','--porcelain']))
    throw conflict('本地 Git 与登记基线不连续，已停止更新。');
  await git(repo,['merge','--ff-only','--no-overwrite-ignore','--quiet',project.baseline]);
  if (await head(repo) !== project.baseline) throw conflict('本地 Git 未能切换到登记提交。');
}

export async function prepareImport(repo, staged, parent, baseline) {
  if (await head(repo) !== parent) throw conflict('本地 Git 已偏离当前登记版本。');
  // Only this unpublished scratch ref can be replaced by a sibling attempt.
  await git(repo,['fetch','-q','--no-tags','--',staged,'+'+baseline+':refs/multiagenter/incoming']);
}

async function createRepository(root, project) {
  const repo = join(root,'source');
  const staging = await mkdtemp(join(root,'.git-init-'));
  try {
    await git(staging,['init','-q','-b','snapshot']);
    await git(staging,['config','multiagenter.project',project.id]);
    await git(staging,['fetch','-q','--no-tags','--',project.workspace,project.baseline]);
    await git(staging,['checkout','-q','-b','snapshot',project.baseline]);
    await rename(staging,repo);
  } finally { await rm(staging,{recursive:true,force:true}); }
  return repo;
}

// The writable build tree is separate from the registered, clean source.
async function worktree(root, repo, baseline) {
  const run = join(root,'run'), work = join(run,'source');
  await mkdir(run,{recursive:true,mode:0o700});
  if (await realpath(run) !== run) throw conflict('工作目录不能使用符号链接。');
  if (!existsSync(work)) await git(repo,['worktree','add','-q','--detach','--',work,baseline]);
  if (await realpath(work) !== work || await git(work,['rev-parse','--show-toplevel']) !== work ||
      await git(work,['rev-parse','--path-format=absolute','--git-common-dir']) !== join(repo,'.git') ||
      await git(work,['rev-parse','--abbrev-ref','HEAD']) !== 'HEAD')
    throw conflict('已有工作目录不是该工程的独立 Git 工作树。');
  if (await head(work) !== baseline) {
    if (await git(work,['status','--porcelain'])) throw conflict('工作树有本地改动，保留现场，未切换版本。');
    await git(work,['merge-base','--is-ancestor','HEAD',baseline]);
    await git(work,['checkout','-q','--detach','--no-overwrite-ignore',baseline]);
  }
  return {run,work,baseline};
}

async function selectedVersions(stateDir, pin, versions, readManifest) {
  const wanted = new Set(versions);
  if (!wanted.size || versions.some(v=>!/^\d+(?:\.\d+){1,3}$/.test(v)))
    throw conflict('请列出要保留的里程碑版本。');
  const selected = [];
  // The project library also contains task generations, which are not imports.
  for (let gen=pin.generation; gen>=1 && wanted.size; gen--) {
    let project;
    try { project = await importedVersion(stateDir,pin.external.id,gen); }
    catch (e) { if (e.status === 404) continue; throw e; }
    if (!wanted.delete(project.version)) continue;
    const data = await readManifest(stateDir,project);
    if (data.baseline !== project.baseline || data.version !== project.version || data.revision !== project.revision)
      throw conflict('里程碑来源与登记清单不一致。');
    selected.unshift(project);
  }
  if (wanted.size) throw conflict('没有已登记的版本 · '+[...wanted].join('、'));
  return selected;
}

async function appendMilestones(repo, projects) {
  const before = await ref(repo,summary);
  let tip = before;
  const changes = [];
  for (const {version,baseline,revision,name} of projects) {
    const tag = tagPrefix+version;
    const saved = await ref(repo,tag);
    if (saved) {
      if (saved !== baseline) throw conflict('已有里程碑指向其他提交，拒绝覆盖 · '+version);
      continue;
    }
    await git(repo,['merge-base','--is-ancestor',baseline,'HEAD']);
    if (tip) {
      const previous = await git(repo,['show','-s','--format=%(trailers:key=Source,valueonly)',tip]);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previous)) throw conflict('里程碑分支缺少原始提交记录。');
      try { await git(repo,['merge-base','--is-ancestor',previous,baseline]); }
      catch (error) {
        if (error.code === 1) throw conflict('只可追加现有里程碑之后的版本，保留既有历史。');
        throw error;
      }
    }
    const tree = await git(repo,['rev-parse',baseline+'^{tree}']);
    const message = name+' '+version+'\n\nSource: '+baseline+'\nManifest: '+revision;
    tip = await git(repo,[...identity,'commit-tree',tree,...(tip ? ['-p',tip] : []),'-m',message]);
    changes.push('create '+tag+' '+baseline);
  }
  if (changes.length) {
    changes.push(before ? 'update '+summary+' '+tip+' '+before : 'create '+summary+' '+tip);
    // Tags point to immutable original commits. Only the independent summary
    // branch has squashed history, and all refs move in one Git transaction.
    await git(repo,['update-ref','--stdin'],undefined,undefined,changes.join('\n')+'\n');
  }
}

export async function manageLocalGit(stateDir, root, pin, action, versions, readManifest) {
  const project = pin.external;
  const selected = action === 'milestone' ? await selectedVersions(stateDir,pin,versions,readManifest) : [];
  const repo = await localRepository(root,project.id) ?? await createRepository(root,project);
  await advance(repo,project);
  if (action === 'work') return {snapshot:project.workspace,...await worktree(root,repo,project.baseline)};
  if (selected.length) await appendMilestones(repo,selected);
  const tags = await git(repo,['tag','--list','milestone/*','--sort=version:refname']);
  return {repo,baseline:project.baseline,milestones:tags.split('\n').filter(Boolean)};
}
