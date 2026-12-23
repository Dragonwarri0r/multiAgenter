// Local, opt-in, and never installed by npm ci. Respect existing hooks and custom hooksPath.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { git } from '../adapters/git.mjs';
import { assertSourceDirectory, dataLocation, frameworkRoot } from '../src/adapters/storage-boundary.mjs';
import { checkData } from './data.mjs';

export async function installHook(role,base=frameworkRoot,target=dataLocation()) {
  if (!['framework','data'].includes(role)) throw new Error('用法 npm run hooks -- framework | data');
  const repo=role==='framework' ? assertSourceDirectory(base) : await checkData(target,base);
  const meta=join(repo,'.git'), directory=join(meta,'hooks');
  if (!(await lstat(meta)).isDirectory() || await git(repo,['rev-parse','--show-toplevel'])!==repo ||
      await git(repo,['rev-parse','--path-format=absolute','--git-common-dir'])!==meta)
    throw new Error('只允许在独立仓的根目录配置钩子。');
  const actual=await promisify(execFile)('git',['rev-parse','--path-format=absolute','--git-path','hooks'],{cwd:repo});
  if (actual.stdout.trim()!==directory) throw new Error('已设置其他钩子目录，请在现有钩子中手动调用检查命令。');
  await mkdir(directory,{recursive:true});
  if (!(await lstat(directory)).isDirectory()) throw new Error('钩子目录不能是链接。');
  const file=join(directory,'pre-commit');
  // Keep a local, fixed checker in each Git directory. The private repository
  // must not execute code from a mutable public checkout at commit time.
  const files=['scripts/git-index.mjs','adapters/git.mjs','src/adapters/git/framework.mjs',
    'src/adapters/storage-boundary.mjs','src/contracts/repository-policy.mjs'];
  const bundle=await Promise.all(files.map(async path=>[path,await readFile(join(base,path),'utf8')]));
  const id='multiagenter-'+createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
  const content='#!/bin/sh\nset -eu\nexec node "$(dirname "$0")/'+id+'/scripts/git-index.mjs" '+role+'\n';
  const previous=await lstat(file).catch(error=>{ if (error.code!=='ENOENT') throw error; });
  if (previous && (!previous.isFile() || !(previous.mode & 0o100) || await readFile(file,'utf8')!==content))
    throw new Error('已存在其他 pre-commit，保留原文件。请在其成功退出前加入对应的索引检查。');
  const targetDir=join(directory,id);
  const stage=await mkdtemp(join(directory,'.install-'));
  try {
    for (const [path,text] of bundle) {
      await mkdir(dirname(join(stage,path)),{recursive:true});
      await writeFile(join(stage,path),text,{flag:'wx',mode:0o600});
    }
    try { await rename(stage,targetDir); }
    catch (error) {
      if (!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error;
      for (const [path,text] of bundle) {
        if (await readFile(join(targetDir,path),'utf8')!==text) throw new Error('已安装的检查器内容不一致。');
      }
    }
  } finally { await rm(stage,{recursive:true,force:true}); }
  if (!previous) await writeFile(file,content,{flag:'wx',mode:0o700});
  return file;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  installHook(process.argv.length===3 ? process.argv[2] : undefined).then(console.log).catch(error=>{
    console.error(error.message);
    process.exitCode=1;
  });
