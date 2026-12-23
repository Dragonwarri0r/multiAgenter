import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function git(directory, args, signal, identity, input) {
  return (await gitBytes(directory,args,{signal,identity,input})).toString('utf8').trim();
}

export async function gitBytes(directory, args, {signal,identity,input,maxBuffer=1024*1024}={}) {
  // Keep controller-side Git independent of the source repository's hooks and the caller's index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0' }, identity);
  const command = run('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd: directory, env, signal, maxBuffer, encoding:'buffer',
  });
  if (input !== undefined) command.child.stdin.end(input);
  const { stdout } = await command;
  return stdout;
}

// Compare recorded trees, including deletions, independently of the checkout's current HEAD.
export async function changedCandidateFiles(directories, baseline, commit, signal) {
  const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!objectId.test(baseline) || !objectId.test(commit)) throw Object.assign(new Error('缺少固定的 Git 基线或候选提交。'),{status:409});
  for (const directory of new Set(directories.filter(Boolean))) {
    let raw;
    try {
      raw = await git(directory,['diff','--name-status','-z','--no-ext-diff','--no-textconv','--no-renames',baseline,commit,'--'],signal);
    } catch (e) {
      signal?.throwIfAborted();
      if (e.code === 'ENOENT' || e.code === 128) continue;
      throw e;
    }
    const fields = raw.split('\0');
    const files = [];
    for (let i = 0; i + 1 < fields.length; i += 2) files.push({change:fields[i], path:fields[i+1]});
    return files;
  }
  throw Object.assign(new Error('首次归档需能读取基线 ' + baseline + ' 和候选 ' + commit + '，请恢复此任务的 Git 对象或工作树。'),{status:409});
}
