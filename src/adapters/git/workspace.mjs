import { access, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { git } from '../../../adapters/git.mjs';

export async function resolveWorkspace(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('请填写本地 Git 工程的绝对路径。');
  try {
    const workspace = await realpath(await git(await realpath(path), ['rev-parse', '--show-toplevel']));
    const baseline = await git(workspace, ['rev-parse', '--verify', 'HEAD^{commit}']);
    return { workspace, baseline };
  } catch (error) {
    throw new Error('工程需要是可访问且至少有一个提交的 Git 工作目录。', { cause: error });
  }
}

function snapshotLocation(stateDir, task, baseline) {
  if (!/^[a-zA-Z0-9-]+$/.test(task.id) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline)) {
    throw new Error('任务编号或 Git 基线无效。');
  }
  return join(stateDir, 'baselines', task.id, baseline);
}

async function fetchHistory(directory, workspace, baseline, signal) {
  const shallow = await git(directory, ['rev-parse', '--is-shallow-repository'], signal);
  // A destination ref lets Git auto-follow tags reachable from the one requested commit.
  const fetch = ['fetch', '--quiet', '--update-shallow'];
  if (shallow === 'true') fetch.push('--unshallow');
  await git(directory, [...fetch, '--', workspace, `${baseline}:refs/multiagenter/baseline`], signal);
  await git(directory, ['config', 'multiagenter.baseline-history', 'true'], signal);
}

export async function pinBaseline(stateDir, task, workspace, baseline, signal) {
  const snapshot = snapshotLocation(stateDir, task, baseline);
  try {
    await access(snapshot);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dirname(snapshot), { recursive: true });
    const staging = await mkdtemp(join(dirname(snapshot), 'preparing-'));
    try {
      const format = baseline.length === 64 ? ['--object-format=sha256'] : [];
      await git(staging, ['init', '--quiet', ...format], signal);
      await fetchHistory(staging, workspace, baseline, signal);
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
    await fetchHistory(snapshot, workspace, baseline, signal);
  }
  return snapshot;
}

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
  const identity = {
    GIT_AUTHOR_NAME: 'Multiagenter', GIT_AUTHOR_EMAIL: 'workbench@localhost',
    GIT_COMMITTER_NAME: 'Multiagenter', GIT_COMMITTER_EMAIL: 'workbench@localhost',
    GIT_AUTHOR_DATE: pin.at, GIT_COMMITTER_DATE: pin.at,
  };
  const commit = await git(directory, ['commit-tree', pin.tree, '-p', baseline, '--no-gpg-sign', '-m', task.title], signal, identity);
  const head = await git(directory, ['rev-parse', 'HEAD'], signal);
  if (head === baseline) await git(directory, ['update-ref', '--no-deref', 'HEAD', commit, baseline], signal);
  else if (head !== commit) throw mismatch();
  return { summary:pin.summary, tests:pin.tests, commit };
}
