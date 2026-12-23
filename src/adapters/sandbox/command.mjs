import { checkBootstrapTests } from '../../contracts/repository-policy.mjs';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { codexCli } from '../codex/client.mjs';

const run = promisify(execFile);
export function codexSandboxArgs(scratch, commandArgs) {
  return ['sandbox',
    '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=false',
    '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([scratch])}`,
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '--', ...commandArgs];
}

// Execute the approved commands verbatim inside the CLI's OS sandbox and keep their actual output.
export async function runTest(command, cwd, signal, {bootstrap}={}) {
  if (bootstrap) checkBootstrapTests([command]);
  const cli = codexCli();
  const scratch = await mkdtemp(join(dirname(cwd), 'selftest-tmp-'));
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'JAVA_HOME']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]));
  Object.assign(env, { TMPDIR: scratch, TMP: scratch, TEMP: scratch });
  if (bootstrap) {
    for (const key of ['ANDROID_HOME','ANDROID_SDK_ROOT','JAVA_HOME']) delete env[key];
    Object.assign(env,{HOME:scratch,CODEX_HOME:join(scratch,'.codex'),MULTIAGENTER_DOCUMENTS:'markdown',
      MULTIAGENTER_INTEGRATIONS:'off',npm_config_offline:'true'});
  }
  const args = codexSandboxArgs(scratch, bootstrap
    ? [process.execPath,...command.split(' ').slice(1)] : ['/bin/sh', '-c', command]);
  try {
    if (bootstrap) await mkdir(env.CODEX_HOME,{mode:0o700});
    const { stdout, stderr } = await run(cli, args, { cwd, env, signal, timeout: 300_000, maxBuffer: 4 * 1024 * 1024 });
    return { command, passed: true, output: (stdout + stderr).slice(-12_000) };
  } catch (error) {
    signal?.throwIfAborted();
    return { command, passed: false, output: `${error.stdout || ''}${error.stderr || ''}\n${error.killed ? '执行超时或被终止' : `退出状态 ${error.code}`}`.trim().slice(-12_000) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
