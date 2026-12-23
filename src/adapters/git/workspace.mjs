import { access, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { git } from '../../../adapters/git.mjs';
import { assertSourceDirectory, assertStateTarget, within } from '../storage-boundary.mjs';
import { bootstrapVersion, checkBootstrapTests } from '../../contracts/repository-policy.mjs';
import { frameworkBaseline, verifyFrameworkTree } from './framework.mjs';

export async function resolveWorkspace(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('请填写本地 Git 工程的绝对路径。');
  const actual=assertSourceDirectory(path);
  let workspace, baseline;
  try {
    workspace = await realpath(await git(await realpath(path), ['rev-parse', '--show-toplevel']));
    baseline = await git(workspace, ['rev-parse', '--verify', 'HEAD^{commit}']);
  } catch (error) {
    throw new Error('工程需要是可访问且至少有一个提交的 Git 工作目录。', { cause: error });
  }
  if (within(join(workspace,'.multiagenter'),actual)) throw new Error('运行目录不能作为开发工程。');
  const self = await frameworkBaseline(workspace,baseline);
  return { workspace, baseline, ...(self ? {bootstrap:bootstrapVersion} : {}) };
}

async function assertBinding(task, directory, baseline, signal) {
  const self = await frameworkBaseline(directory,baseline,signal);
  if ((self ? bootstrapVersion : undefined)!==task.bootstrap ||
      (self && (task.parentTaskId || task.multi || task.experience?.length || task.projectSource || task.androidHandoff)))
    throw new Error('仓库角色与自举协议不符，请用当前基线单独发起框架任务。');
}

function snapshotLocation(stateDir, task, baseline) {
  if (!/^[a-zA-Z0-9-]+$/.test(task.id) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline)) {
    throw new Error('任务编号或 Git 基线无效。');
  }
  return join(stateDir, 'baselines', task.id, baseline);
}

async function fetchHistory(directory, workspace, baseline, signal, task) {
  await assertBinding(task,workspace,baseline,signal);
  const shallow = await git(directory, ['rev-parse', '--is-shallow-repository'], signal);
  // A destination ref lets Git auto-follow tags reachable from the one requested commit.
  const fetch = ['fetch', '--quiet', '--update-shallow'];
  if (task.bootstrap) fetch.push('--no-tags');
  if (shallow === 'true') fetch.push('--unshallow');
  await git(directory, [...fetch, '--', workspace, `${baseline}:refs/multiagenter/baseline`], signal);
  await git(directory, ['config', 'multiagenter.baseline-history', 'true'], signal);
}

export async function pinBaseline(stateDir, task, workspace, baseline, signal) {
  assertSourceDirectory(workspace);
  const snapshot = snapshotLocation(stateDir, task, baseline);
  assertStateTarget(stateDir,snapshot);
  try {
    await access(snapshot);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dirname(snapshot), { recursive: true });
    const staging = await mkdtemp(join(dirname(snapshot), 'preparing-'));
    try {
      const format = baseline.length === 64 ? ['--object-format=sha256'] : [];
      await git(staging, ['init', '--quiet', ...format], signal);
      await fetchHistory(staging, workspace, baseline, signal, task);
      await git(staging, ['checkout', '--quiet', '--detach', baseline], signal);
      try {
        await rename(staging, snapshot);
      } catch (error) {
        // A concurrent retry may already have installed this exact baseline.
        if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  if (await git(snapshot, ['rev-parse', 'HEAD'], signal) !== baseline) throw new Error('方案快照与记录的 Git 基线不一致。');
  if (await git(snapshot, ['status','--porcelain','--untracked-files=normal','--ignored'],signal))
    throw new Error('方案快照包含未记录的改动，请核对快照后重试。');
  // Upgrade snapshots produced by the original depth-one fetch before reusing them.
  if (await git(snapshot, ['config', '--bool', '--get', '--default', 'false', 'multiagenter.baseline-history'], signal) === 'false') {
    await fetchHistory(snapshot, workspace, baseline, signal, task);
  }
  await assertBinding(task,snapshot,baseline,signal);
  return snapshot;
}

export const candidateMessage = task => task.bootstrap ? 'Update Multiagenter framework' : task.title;

export async function stagedTree(worktree, baseline, signal) {
  if (await git(worktree, ['rev-parse', 'HEAD'], signal) !== baseline) throw new Error('执行期间 Git HEAD 偏离确认基线。');
  await git(worktree, ['add', '-A', '--', '.'], signal);
  return git(worktree, ['write-tree'], signal);
}

// The journal precedes the ref update. A fixed identity and date allow recovery
// to identify the same commit even if the process died between object and ref writes.
export async function resumeCandidate({ stateDir, task, signal }) {
  const pin = task.candidateCheckpoint;
  const { worktree, baseline } = task;
  const gitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
  const mismatch = () => new Error('候选提交断点与已批准方案或本次开发工作树不符。');
  if (!pin || !/^[a-zA-Z0-9-]+$/.test(task.id) || !Number.isSafeInteger(task.attempt) || task.attempt < 1 ||
      !gitId.test(baseline) || !gitId.test(pin.tree) || pin.baseline !== baseline ||
      pin.attempt !== task.attempt || pin.worktree !== worktree || pin.approvedVersion !== task.approvedVersion ||
      pin.approvedVersion !== task.planVersion || !Number.isFinite(Date.parse(pin.at)) || typeof pin.summary !== 'string' ||
      !Array.isArray(pin.tests) || pin.tests.length !== task.plan?.tests.length ||
      !pin.tests.every((result, index) => result.passed === true && result.command === task.plan.tests[index])) throw mismatch();
  const root = await realpath(stateDir);
  const directory = await realpath(worktree);
  const common = await git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal);
  if (directory !== join(root, 'worktrees', task.id, String(task.attempt)) ||
      await git(directory, ['rev-parse', '--show-toplevel'], signal) !== directory ||
      await realpath(common) !== join(root, 'baselines', task.id, baseline, '.git') ||
      await git(directory, ['rev-parse', '--abbrev-ref', 'HEAD'], signal) !== 'HEAD' ||
      await git(directory, ['write-tree'], signal) !== pin.tree ||
      await git(directory, ['ls-files', '--others', '--exclude-standard'], signal)) throw mismatch();
  await git(directory, ['diff', '--quiet', '--'], signal).catch(error => {
    signal?.throwIfAborted();
    throw mismatch();
  });
  await assertBinding(task,directory,baseline,signal);
  if (task.bootstrap) {
    checkBootstrapTests(task.plan.tests);
    await verifyFrameworkTree(directory,pin.tree,signal,task.plan.tests);
  }
  const identity = {
    GIT_AUTHOR_NAME: 'Multiagenter', GIT_AUTHOR_EMAIL: 'workbench@localhost',
    GIT_COMMITTER_NAME: 'Multiagenter', GIT_COMMITTER_EMAIL: 'workbench@localhost',
    GIT_AUTHOR_DATE: pin.at, GIT_COMMITTER_DATE: pin.at,
  };
  const commit = await git(directory, ['commit-tree', pin.tree, '-p', baseline, '--no-gpg-sign', '-m', candidateMessage(task)], signal, identity);
  const head = await git(directory, ['rev-parse', 'HEAD'], signal);
  if (head === baseline) await git(directory, ['update-ref', '--no-deref', 'HEAD', commit, baseline], signal);
  else if (head !== commit) throw mismatch();
  return { summary:pin.summary, tests:pin.tests, commit };
}
