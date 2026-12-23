// Run a first-repository baseline verifier against clean trees from every pinned line.
import { receiptSchema, validateChecks, verifierSchema } from '../src/contracts/verifier.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';

export const capabilityId = 'workspace.integration';
export const verifierPath = '.workbench/verify-integration.mjs';
const requireSdk = () => createRequire(import.meta.resolve('@openai/codex-sdk'));
const exec = promisify(execFile);
const gitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const runIdPattern = /^qa-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const moduleId = /^[a-z][a-z0-9-]{0,39}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const hash = value => sha(encode(value));
const storage = stateDir => resolve(stateDir, 'p4', 'workspace-gate');
function runDirectory(stateDir, runId) {
  if (!runIdPattern.test(runId)) throw new Error('集成验收运行编号无效。');
  return join(storage(stateDir), 'runs', runId);
}
async function git(cwd, args, signal) {
  const { stdout } = await exec('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, signal, encoding: 'buffer', timeout: 120000, maxBuffer: 32 * 1024 * 1024,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}
const gitText = async (cwd, args, signal) => (await git(cwd, args, signal)).toString().trim();

async function baselineSource(repository, baseline, signal) {
  const item = await gitText(repository, ['ls-tree', baseline, '--', verifierPath], signal);
  if (!/^100(?:644|755) blob /.test(item)) throw new Error('第一工程固定基线中缺少独立集成验收器 ' + verifierPath);
  return git(repository, ['cat-file', 'blob', baseline + ':' + verifierPath], signal);
}

// Also usable while proposing the run, before any implementation work.
export async function inspectBaselineGate(module, signal) {
  if (!moduleId.test(module?.id) || !gitId.test(module?.baseline) || !isAbsolute(module.path)) throw new Error('首工程基线无效。');
  const bytes = await baselineSource(module.path, module.baseline, signal);
  return { moduleId: module.id, baseline: module.baseline, path: verifierPath, sha256: sha(bytes) };
}

function validateModules(task) {
  const modules = task.multi.modules;
  if (!Array.isArray(modules) || modules.length < 2 || modules.length > 12 ||
      !modules.every(m => moduleId.test(m.id) && isAbsolute(m.path) && gitId.test(m.baseline)) ||
      new Set(modules.map(m => m.id)).size !== modules.length || new Set(modules.map(m => m.path)).size !== modules.length) {
    throw new Error('通用验收需要 2 至 12 个独立固定的工程。');
  }
  return modules;
}

async function repairSnapshot(stateDir, task, module, line) {
  const base = line.repairBase;
  const bound = task.multi.lines?.find(entry => entry.moduleId === module.id);
  const incident = task.multi.history?.findLast(event =>
    event.kind === 'defect_returned' && event.affected?.includes(module.id));
  const previous = incident?.lines?.find(entry => entry.moduleId === module.id);
  if (!gitId.test(base.commit) || typeof base.workspace !== 'string' || !isAbsolute(base.workspace) ||
      bound?.repairBase?.commit !== base.commit || bound.repairBase.workspace !== base.workspace ||
      previous?.candidate?.commit !== base.commit || previous.worktree !== base.workspace ||
      previous.workspace !== module.path || previous.baseline !== module.baseline ||
      !Number.isSafeInteger(previous.attempt) || previous.attempt < 1 || previous.attempt >= line.attempt ||
      line.candidate.commit === base.commit || !runIdPattern.test(incident?.runId)) {
    throw new Error('修复基线必须对应本任务本工程上一次已归责的失败候选。');
  }
  // The previous checkout can be gone. Its task-owned parent still hosts the
  // new attempt, and its exact candidate is preserved in the failed QA receipt.
  const oldPath = join(await realpath(dirname(base.workspace)), basename(base.workspace));
  const expected = join(await realpath(stateDir), 'worktrees', task.id + '-' + module.id, String(previous.attempt));
  const failed = await receipt(stateDir, incident.runId);
  const pin = failed.manifest.find(item => item.moduleId === module.id);
  if (oldPath !== expected || failed.digest !== incident.evidence?.digest || failed.status !== 'failed' ||
      failed.mode !== 'integration' || failed.capabilityId !== capabilityId || failed.taskId !== task.id ||
      failed.workspaceId !== task.multi.workspaceId || !failed.affectedModules?.includes(module.id) ||
      pin?.commit !== base.commit || pin.baseline !== module.baseline || pin.workspace !== module.path) {
    throw new Error('修复来源与归档的失败验收回执或工程绑定不符。');
  }
  return base.commit;
}

async function candidateSource(stateDir, task, module, line, signal) {
  if (!line || line.moduleId !== module.id || line.baseline !== module.baseline || line.workspace !== module.path ||
      !gitId.test(line.candidate?.commit) || !/^[a-zA-Z0-9-]+$/.test(task.id) ||
      !Number.isSafeInteger(line.attempt) || line.attempt < 1) throw new Error('工作线与任务固定的工程或候选不匹配。');
  const bound = task.multi.lines?.find(entry => entry.moduleId === module.id);
  if (task.multi.lines && (!bound || bound.candidate?.commit !== line.candidate.commit ||
      bound.worktree !== line.worktree || bound.attempt !== line.attempt ||
      !isDeepStrictEqual(bound.repairBase,line.repairBase))) {
    throw new Error('候选与控制器记录的任务工作树不匹配。');
  }
  if (line.candidate.commit === (line.repairBase?.commit || module.baseline))
    throw new Error('候选提交不能与工作线基线相同。');
  const expected = join(await realpath(stateDir), 'worktrees', task.id + '-' + module.id, String(line.attempt));
  if (await realpath(line.worktree) !== expected || await gitText(expected, ['rev-parse', '--show-toplevel'], signal) !== expected) {
    throw new Error('候选路径必须为本次任务的独立工程工作树。');
  }
  const common = await gitText(expected, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal);
  const snapshot = line.repairBase ? await repairSnapshot(stateDir, task, module, line) : module.baseline;
  const expectedCommon = join(await realpath(stateDir), 'baselines', task.id + '-' + module.id, snapshot, '.git');
  if (await realpath(common) !== expectedCommon) throw new Error('候选 Git 对象库与任务的工程快照不符。');
  await git(module.path, ['cat-file', '-e', module.baseline + '^{commit}'], signal);
  await git(expected, ['merge-base', '--is-ancestor', module.baseline, line.candidate.commit], signal);
  if (line.repairBase) {
    await git(expected, ['merge-base', '--is-ancestor', module.baseline, snapshot], signal);
    await git(expected, ['merge-base', '--is-ancestor', snapshot, line.candidate.commit], signal);
  }
  await git(expected, ['merge-base', '--is-ancestor', line.candidate.commit, 'HEAD'], signal);
  return { commit: line.candidate.commit, path: expected };
}

// Fetch into a fresh bare repository. Its hooks/config and checkout index never
// come from a candidate. Reuse rebuilds the clean trees from these frozen objects.
async function materialize({ run, scratch, module, source, signal }) {
  const store = join(run, 'objects', module.id + '.git');
  const path = join(scratch, 'modules', module.id);
  await mkdir(store, { recursive: true });
  await mkdir(path, { recursive: true });
  await git(store, ['init', '--bare', '--quiet', ...(source.commit.length === 64 ? ['--object-format=sha256'] : [])], signal);
  await git(store, ['fetch', '--quiet', '--no-tags', '--', source.path, source.commit + ':refs/heads/frozen'], signal);
  await git(store, ['fsck', '--full', '--no-dangling'], signal);
  const tree = await gitText(store, ['rev-parse', source.commit + '^{tree}'], signal);
  const listing = await git(store, ['ls-tree', '--full-tree', '-rz', tree], signal);
  const names = new TextDecoder('utf-8', { fatal: true }).decode(listing).split('\0').filter(Boolean);
  const links = [];
  for (const entry of names) {
    const tab = entry.indexOf('\t');
    const [mode, type] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (type !== 'blob' || isAbsolute(name) || name.split('/').some(part => ['', '.', '..', '.git'].includes(part.toLowerCase()))) {
      throw new Error('候选包含未固定的子模块或无效路径。');
    }
    if (mode === '120000') links.push(name);
  }
  const args = ['--git-dir=' + store, '--work-tree=' + path];
  await git(store, [...args, 'read-tree', tree], signal);
  await git(store, [...args, 'checkout-index', '--all', '--prefix=' + path + sep], signal);
  for (const name of links) {
    const target = await realpath(join(path, name)).catch(() => '');
    if (!target.startsWith(path + sep) && target !== path) throw new Error('候选工程含越界或悬空的符号链接。');
  }
  return { moduleId: module.id, workspace: module.path, baseline: module.baseline, commit: source.commit,
    tree, sha256: sha(listing), path };
}

async function runGate(directory, program, manifest, modules, signal) {
  const sdkCli = process.env.MULTIAGENTER_CODEX_PATH || requireSdk().resolve('@openai/codex/bin/codex.js');
  const env = Object.fromEntries(['PATH', 'HOME', 'LANG', 'TMPDIR'].filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const args = ['sandbox', '-c', 'sandbox_mode="read-only"', '-c', 'sandbox_workspace_write.network_access=false',
    '--', process.execPath, program, manifest];
  let stdout;
  try {
    ({ stdout } = await exec(sdkCli, args, { cwd: directory, signal, env, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 }));
  } catch (error) {
    signal?.throwIfAborted();
    // A verifier may return its structured failures and set process.exitCode.
    // Interrupted or incomplete processes cannot attribute a product defect.
    if (Number.isInteger(error.code) && error.code > 0 && error.code < 126 && !error.killed && !error.signal && error.stdout?.trim()) {
      let reported;
      try { reported = JSON.parse(error.stdout); } catch { /* Non-JSON tool output is an execution failure. */ }
      if (reported) {
        const checks = validateChecks(reported, modules);
        if (checks.some(check => !check.passed)) return checks;
      }
    }
    throw new Error('基线集成验收器执行失败，退出 ' + (error.code ?? error.signal) + '。' + String(error.stderr || '').slice(-1000));
  }
  let payload;
  try { payload = JSON.parse(stdout); } catch { throw new Error('基线集成验收器的标准输出需要是单个 JSON 对象。'); }
  return validateChecks(payload, modules);
}

async function runWorkspace({ stateDir, task, lines, frozen, signal }) {
  const runId = 'qa-' + randomUUID();
  const run = runDirectory(stateDir, runId);
  await mkdir(run, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(run, 'checkout-'));
  const result = { schemaVersion:receiptSchema, id: runId, runId, workspaceId: task.multi.workspaceId, taskId: task.id, capabilityId,
    sourceRunId: frozen?.runId ?? null, mode: frozen ? 'reuse' : 'integration', createdAt: new Date().toISOString(),
    revision: frozen?.revision ?? task.multi.revision, contractSha256: frozen?.contractSha256 ?? sha(task.multi.contract),
    manifest: [], checks: [], receipts: [], facts: [] };
  try {
    const modules = validateModules(task);
    if (frozen) {
      if (frozen.manifest.length !== modules.length || frozen.verifier.moduleId !== modules[0].id ||
          modules.some((m,i)=>m.id!==frozen.manifest[i].moduleId)) throw new Error('已发布能力与工作区绑定不一致。');
    } else if (lines?.length !== modules.length || new Set(lines.map(l => l.moduleId)).size !== modules.length) {
      throw new Error('每个绑定工程都必须有且只有一个候选。');
    }
    const cleanModules = [];
    for (const current of modules) {
      const saved = frozen?.manifest.find(pin => pin.moduleId === current.id);
      if (frozen && (!saved || saved.workspace !== current.path)) throw new Error('已验收候选与复用工作区不符。');
      const module = saved ? { ...current, baseline: saved.baseline } : current;
      const source = saved ? { commit: saved.commit, path: join(runDirectory(stateDir, frozen.runId), 'objects', module.id + '.git') } :
        await candidateSource(stateDir, task, module, lines.find(line => line.moduleId === module.id), signal);
      const prepared = await materialize({ run, scratch, module, source, signal });
      const { path: _local, ...pin } = prepared;
      if (saved && hash(pin) !== hash(saved)) throw new Error('复用候选与原集成清单不符。');
      cleanModules.push(prepared); result.manifest.push(pin);
    }
    const first = result.manifest[0], baselineStore = join(run, 'objects', first.moduleId + '.git');
    const verifier = await baselineSource(baselineStore, first.baseline, signal);
    result.verifier = { moduleId: first.moduleId, baseline: first.baseline, path: verifierPath, sha256: sha(verifier) };
    if (!frozen && task.multi.gate && !isDeepStrictEqual(result.verifier,task.multi.gate))
      throw new Error('执行的验收器与任务登记的基线摘要不一致。');
    if (frozen && hash(result.verifier) !== hash(frozen.verifier)) throw new Error('复用验收器与已确认基线不符。');
    const program = join(scratch, 'verify-integration.mjs'), manifest = join(scratch, 'manifest.json');
    await writeFile(program, verifier, { flag: 'wx', mode: 0o400 });
    await writeFile(manifest, encode({schemaVersion: verifierSchema, modules: cleanModules}), { flag: 'wx', mode: 0o400 });
    result.checks = await runGate(scratch, program, manifest, modules, signal);
    const failures = result.checks.filter(check => !check.passed);
    if (failures.length) {
      if (failures.every(check => check.affectedModules?.length)) {
        result.affectedModules = [...new Set(failures.flatMap(check => check.affectedModules))];
      }
      throw new Error('独立集成验收未通过。');
    }
    result.status = 'passed';
  } catch (error) {
    result.status = 'failed';
    result.error = error.message;
    if (!result.checks.some(c => !c.passed)) result.checks.push({ id: 'gate', passed: false, detail: error.message });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  result.finishedAt = new Date().toISOString();
  result.digest = hash(result);
  await writeFile(join(run, 'result.json'), encode(result), { flag: 'wx', mode: 0o600 });
  if (result.status === 'failed') throw Object.assign(new Error(result.error), { result });
  return result;
}
export function verifyIntegration(options) { return runWorkspace(options); }

async function receipt(stateDir, id) {
  const saved = JSON.parse(await readFile(join(runDirectory(stateDir, id), 'result.json'), 'utf8'));
  const { digest, ...rest } = saved;
  if (saved.runId !== id || hash(rest) !== digest) throw new Error('通用集成回执的摘要不匹配。');
  if (saved.schemaVersion !== undefined && saved.schemaVersion !== receiptSchema)
    throw new Error('不支持的集成回执版本。');
  if (saved.capabilityId!==capabilityId || saved.id!==id) throw new Error('集成回执标识无效。');
  if (saved.status==='passed') {
    const checks = validateChecks({checks:saved.checks}, saved.manifest.map(m=>({id:m.moduleId})));
    if (checks.some(c=>!c.passed)) throw new Error('通过回执中含有失败的检查。');
  }
  return saved;
}

function matchesSource(task, saved, lines) {
  const m = task.multi;
  return m?.capabilityId===capabilityId && saved.mode==='integration' && saved.status==='passed' &&
    saved.taskId===task.id && saved.workspaceId===m.workspaceId && saved.revision===m.revision &&
    saved.contractSha256===sha(m.contract) && (!m.gate || isDeepStrictEqual(m.gate,saved.verifier)) &&
    (!m.qa || isDeepStrictEqual(m.qa,saved)) &&
    m.modules?.length===saved.manifest.length && lines?.length===saved.manifest.length &&
    saved.manifest.every((pin,i)=>{
      const module=m.modules[i];
      return module.id===pin.moduleId && module.path===pin.workspace && module.baseline===pin.baseline &&
        lines.some(line=>line.moduleId===pin.moduleId && line.baseline===pin.baseline &&
          line.workspace===pin.workspace && line.candidate?.commit===pin.commit);
    });
}
function entry(result) {
  return { id: capabilityId, title: '运行工作区基线集成验收器', workspaceId: result.workspaceId,
    sourceTaskId: result.taskId, runId: result.runId, revision: result.revision, digest: result.digest,
    verifiedAt: result.finishedAt, inputs: ['工程基线', '各线固定候选'], outputs: ['集成清单', '独立断言回执'],
    resources: ['固定 Git 对象'], permissions: ['本地只读', '网络禁用'], retry: '使用原集成清单重新运行基线验收器' };
}
export async function publishCapability({ stateDir, task, lines, result }) {
  const saved = await receipt(stateDir, result.runId);
  if (!isDeepStrictEqual(saved,result) || !matchesSource(task,saved,lines) ||
      (task.multi.lines && !matchesSource(task,saved,task.multi.lines))) {
    throw new Error('仅可发布本次固定候选通过的独立集成验收。');
  }
  const record = entry(saved), catalog = join(storage(stateDir), 'catalog');
  await mkdir(catalog, { recursive: true, mode: 0o700 });
  const target = join(catalog, saved.runId + '.json'), staged = join(catalog, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(staged, encode(record), { flag: 'wx', mode: 0o600 });
    try { await link(staged, target); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if ((await readFile(target, 'utf8')) !== encode(record)) throw new Error('能力登记内容与验收回执不一致。');
    }
  } finally {
    await rm(staged, { force: true });
  }
  return record;
}
export async function listCapabilities({ stateDir }) {
  const root = join(storage(stateDir), 'catalog');
  const files = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const records = await Promise.all(files.filter(file => runIdPattern.test(file.replace(/\.json$/, '')) && file.endsWith('.json')).map(async file => {
    const saved = await receipt(stateDir, file.slice(0, -5));
    const record = JSON.parse(await readFile(join(root, file), 'utf8'));
    if (saved.mode !== 'integration' || saved.status !== 'passed' || hash(record) !== hash(entry(saved))) throw new Error('能力目录与集成运行不符。');
    return record;
  }));
  return records.sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt));
}
async function reuseSource({stateDir,task,sourceTask}) {
  const record = (await listCapabilities({ stateDir })).find(e => e.workspaceId === task.multi.workspaceId &&
    e.sourceTaskId === sourceTask?.id && e.runId === task.multi.sourceRunId);
  if (!record || sourceTask?.status !== 'delivered' || sourceTask.multi?.qa?.runId !== record.runId ||
      task.multi.sourceTaskId !== record.sourceTaskId || task.multi.capabilityId !== capabilityId) throw new Error('工作区中没有这份已验收的固定能力。');
  const frozen = await receipt(stateDir,record.runId);
  if (!matchesSource(sourceTask,frozen,sourceTask.multi.lines))
    throw new Error('来源任务的候选、合同或回执与固定能力不再一致。');
  return frozen;
}

// On a retry the review may resume from SQLite without running the verifier again.
export async function validateSavedResult({stateDir,task,sourceTask}) {
  const m = task.multi;
  const saved = await receipt(stateDir,m.qa.runId);
  if (saved.status!=='passed' || saved.taskId!==task.id || saved.workspaceId!==m.workspaceId ||
      !isDeepStrictEqual(saved,m.qa) || !isDeepStrictEqual(saved.manifest,m.manifest))
    throw new Error('恢复的验收结论与固定回执不符。');
  if (!sourceTask) {
    if (!matchesSource(task,saved,m.lines)) throw new Error('恢复的候选与固定回执不符。');
    return;
  }
  const frozen = await reuseSource({stateDir,task,sourceTask});
  const modules = validateModules(task);
  if (saved.mode!=='reuse' || saved.sourceRunId!==frozen.runId || saved.revision!==frozen.revision ||
      saved.contractSha256!==frozen.contractSha256 || !isDeepStrictEqual(saved.verifier,frozen.verifier) ||
      !isDeepStrictEqual(saved.manifest,frozen.manifest) || modules.length!==saved.manifest.length ||
      modules.some((mod,i)=>mod.id!==saved.manifest[i].moduleId || mod.path!==saved.manifest[i].workspace))
    throw new Error('恢复的复验回执与来源版本不符。');
}

export async function reuseCapability({ stateDir, task, sourceTask, signal }) {
  const frozen = await reuseSource({stateDir,task,sourceTask});
  return runWorkspace({stateDir,task,frozen,signal});
}
