import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { capabilityId, inspectBaselineGate, verifierPath, verifyIntegration, publishCapability, reuseCapability, listCapabilities, validateSavedResult } from '../p4/workspace-gate.mjs';
import { receiptSchema } from '../src/contracts/verifier.mjs';

const exec = promisify(execFile);
const gate = `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const values = manifest.modules.map(m => readFileSync(join(m.path, 'release.txt'), 'utf8'));
let readOnly = false;
try { writeFileSync(join(manifest.modules[0].path, 'canary'), 'write'); }
catch (error) { readOnly = ['EPERM','EACCES','EROFS'].includes(error.code); }
const offline = await new Promise(resolve => {
  const local = createServer();
  local.once('error', error => resolve(['EPERM','EACCES'].includes(error.code)));
  local.listen(0, '127.0.0.1', () => local.close(() => resolve(false)));
});
console.log(JSON.stringify({checks:[
  {id:'compatible',passed: manifest.schemaVersion === 'workspace.integration/v1' && values.every(value => value === 'v2'),detail:values.join('/')},
  {id:'readonly',passed:readOnly,detail:'隔离候选树写入探针'},
  {id:'offline',passed:offline,detail:'系统沙箱拒绝 TCP 监听'}
]}));`;
const override = 'console.log(JSON.stringify({checks:[{id:"override",passed:true,detail:"candidate"}]}));';

async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@localhost', ...args], { cwd });
  return stdout.trim();
}
async function setup(t, baselineGate = gate) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'generic-workspace-gate-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, 'state');
  const task = { id: 'contract-pilot', multi: { workspaceId:'ws-generic', capabilityId, revision:1, contract:'两个工程必须同为 v2。', modules:[] } };
  const lines = [];
  for (const id of ['consumer','provider']) {
    const root = join(dir, id);
    await mkdir(root);
    await git(root, 'init', '--quiet');
    await writeFile(join(root, 'release.txt'), 'v1');
    await writeFile(join(root, 'module.txt'), id);
    if (id === 'consumer' && baselineGate) {
      await mkdir(join(root, '.workbench'));
      await writeFile(join(root, verifierPath), baselineGate);
    }
    await git(root,'add','.');
    await git(root,'commit','--quiet','-m','baseline');
    const baseline = await git(root,'rev-parse','HEAD');
    const snapshot = join(stateDir,'baselines',task.id + '-' + id,baseline);
    const worktree = join(stateDir,'worktrees',task.id + '-' + id,'1');
    await mkdir(snapshot,{recursive:true});
    await git(snapshot,'clone','--no-local','--quiet', root,'.');
    await mkdir(join(worktree,'..'),{recursive:true});
    await git(snapshot,'worktree','add','--quiet','--detach', worktree,baseline);
    if (id === 'consumer') {
      await mkdir(join(worktree, '.workbench'), {recursive:true});
      await writeFile(join(worktree, verifierPath), override);
      await writeFile(join(worktree, 'release.txt'), 'v2');
    } else {
      await writeFile(join(worktree, 'notes.txt'), 'First candidate.');
    }
    await git(worktree,'add','.');
    await git(worktree,'commit','--quiet','-m','candidate');
    const commit = await git(worktree,'rev-parse','HEAD');
    task.multi.modules.push({ id, path:root, baseline });
    lines.push({ moduleId:id, workspace:root, baseline, worktree, attempt:1, candidate:{commit} });
  }
  task.multi.lines = lines;
  return {stateDir, task, lines};
}
async function failure(options) {
  let evidence;
  await assert.rejects(verifyIntegration(options), err => {
    evidence = err.result;
    return evidence?.status === 'failed' && evidence?.checks?.some(check => !check.passed);
  });
  return evidence;
}
test('任意名称的两仓使用第一仓基线验收，拒绝候选篡改，自持固定对象供第二任务复核', async t => {
  const run = await setup(t);
  const {task, lines, stateDir} = run;
  const failed = await failure(run);
  assert.deepEqual(failed.checks.map(c => [c.id,c.passed]), [['compatible',false],['readonly',true],['offline',true]]);
  assert.equal(failed.checks[0].detail,'v2/v1');
  assert.deepEqual(await listCapabilities({stateDir}),[]);
  await assert.rejects(publishCapability({...run, result:failed}), /仅可发布/);
  const provider = lines[1];
  await writeFile(join(provider.worktree, 'release.txt'), 'v2');
  await git(provider.worktree, 'commit', '--quiet', '-am', 'repair');
  provider.candidate.commit = await git(provider.worktree,'rev-parse','HEAD');
  // The dirty worktree now contradicts the committed candidate.
  await writeFile(join(provider.worktree, 'release.txt'), 'uncommitted');
  const passed = await verifyIntegration(run);
  assert.equal(passed.status,'passed');
  assert.equal(passed.schemaVersion,receiptSchema);
  assert.deepEqual(passed.checks.map(check => check.id),['compatible','readonly','offline']);
  assert.equal(passed.checks[0].detail,'v2/v2');
  assert.equal(passed.verifier.baseline, task.multi.modules[0].baseline);
  assert.deepEqual(passed.manifest.map(m => m.commit),lines.map(l => l.candidate.commit));
  await assert.rejects(publishCapability({...run, lines:[lines[0],lines[0]],result:passed}), /仅可发布/);
  const published = await publishCapability({...run, result:passed});
  assert.deepEqual(await publishCapability({...run, result:passed}),published);
  assert.deepEqual(await listCapabilities({stateDir}),[published]);
  const followup = {id:'second',multi:{...task.multi,sourceTaskId:task.id,sourceRunId:published.runId}};
  const sourceTask = {...task,status:'delivered',multi:{...task.multi,qa:passed}};
  for (const change of [
    m=>{m.qa.digest='0'.repeat(64);},
    m=>{m.lines[0].candidate.commit='1'.repeat(40);},
    m=>{m.modules[1].baseline='2'.repeat(40);},
    m=>{m.contract='different';},
  ]) {
    const wrong = structuredClone(sourceTask);
    change(wrong.multi);
    await assert.rejects(reuseCapability({stateDir,task:followup,sourceTask:wrong}),/固定能力/);
  }
  // Source worktrees can disappear after publication: reuse reads the independent frozen objects.
  await rm(lines[1].worktree,{recursive:true,force:true});
  const repeated = await reuseCapability({stateDir,task:followup,sourceTask});
  assert.notEqual(repeated.runId,passed.runId);
  assert.equal(repeated.sourceRunId,passed.runId);
  assert.deepEqual(repeated.manifest,passed.manifest);
  assert.deepEqual(repeated.verifier,passed.verifier);
  assert.deepEqual(repeated.checks,passed.checks);
  const other = await reuseCapability({stateDir,task:{...followup,id:'third'},sourceTask});
  assert.notEqual(other.runId,repeated.runId);
  assert.deepEqual(other.manifest,passed.manifest);
  const resume = {stateDir,sourceTask,task:{...followup,multi:{...followup.multi,qa:repeated,manifest:repeated.manifest}}};
  await validateSavedResult(resume);
  for (const alter of [
    m=>{m.qa=other;},
    m=>{m.qa.checks[0].detail='altered';},
    m=>{m.manifest=[];},
    m=>{m.modules.reverse();},
  ]) {
    const changed=structuredClone(resume);
    alter(changed.task.multi);
    await assert.rejects(validateSavedResult(changed),/回执|固定能力/);
  }
  assert.equal(await readFile(join(lines[0].workspace,'release.txt'),'utf8'),'v1');
});

test('通用验收在执行前核对普通工作线和首仓登记的验收器摘要', async t=>{
  const run=await setup(t);
  const changed=structuredClone(run.lines);
  changed[0].candidate.commit='1'.repeat(40);
  assert.match((await failure({...run,lines:changed})).error,/控制器记录/);
  run.task.multi.gate=await inspectBaselineGate(run.task.multi.modules[0]);
  run.task.multi.gate.sha256='0'.repeat(64);
  assert.match((await failure(run)).error,/基线摘要/);
  assert.deepEqual(await listCapabilities(run),[]);
});

test('异常退出时即使标准输出声称通过也不登记能力',async t=>{
  const run=await setup(t,override+'process.exitCode=1;');
  const failed=await failure(run);
  assert.match(failed.error,/验收器执行失败/);
  assert.equal(failed.affectedModules,undefined);
  await assert.rejects(publishCapability({...run,result:failed}),/仅可发布/);
});
test('拒绝漏失工程、错绑基线、伪造目录、越界链接，以及仅由候选引入的验收器', async t => {
  const run = await setup(t, null);
  assert.match((await failure({...run,lines:[run.lines[0]]})).error,/每个绑定工程/);
  const [first,second] = run.lines;
  assert.match((await failure({...run,lines:[{...first,baseline:second.baseline},second]})).error,/不匹配/);
  assert.match((await failure({...run,lines:[{...first,worktree:first.workspace},second]})).error,/工作树/);
  assert.match((await failure(run)).error,/基线中缺少/);
  await symlink(first.workspace,join(second.worktree,'outside'));
  await git(second.worktree,'add','outside');
  await git(second.worktree,'commit','--quiet','-m','symlink');
  second.candidate.commit = await git(second.worktree,'rev-parse','HEAD');
  assert.match((await failure(run)).error,/越界/);
});
test('基线验收器没有正向结构化用例时，即使退出码为零也退回', async t => {
  const run = await setup(t, 'console.log(JSON.stringify({checks:[]}));');
  assert.match((await failure(run)).error,/checks/);
});

test('通用门禁保留失败归责，只接受同任务已归档失败候选派生的修复工作树', async t => {
  const versionGate = `import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const m = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const source = m.modules.find(module => module.moduleId === 'provider');
    const value = readFileSync(join(source.path, 'release.txt'), 'utf8');
    const check = {id:'protocol',passed:value==='v2',detail:value};
    if (!check.passed) { check.affectedModules = ['provider']; process.exitCode=1; }
    console.log(JSON.stringify({checks:[check]}));`;
  const run = await setup(t, versionGate);
  const failed = await failure(run);
  assert.deepEqual(failed.affectedModules, ['provider']);
  assert.deepEqual(failed.checks[0].affectedModules, ['provider']);
  const line = run.lines.find(line => line.moduleId === 'provider');
  const { task, stateDir } = run;
  const incident = {kind: 'defect_returned', runId: failed.runId, affected: failed.affectedModules,
    lines: structuredClone(run.lines), evidence: failed};
  task.multi.history = [incident];
  const base = { workspace: line.worktree, commit: line.candidate.commit };
  const snapshot = join(stateDir, 'baselines', task.id + '-provider', base.commit);
  const worktree = join(stateDir, 'worktrees', task.id + '-provider', '2');
  await mkdir(snapshot, { recursive: true });
  await git(snapshot, 'clone', '--no-local', '--quiet', base.workspace, '.');
  await git(snapshot, 'worktree', 'add', '--quiet', '--detach', worktree, base.commit);
  await writeFile(join(worktree, 'release.txt'), 'v2');
  await git(worktree, 'commit', '--quiet', '-am', 'repair on the recorded candidate');
  Object.assign(line, { repairBase: base, worktree, attempt: 2, candidate: { commit: await git(worktree, 'rev-parse', 'HEAD') } });
  const accepted = await verifyIntegration(run);
  assert.equal(accepted.status, 'passed');
  assert.deepEqual(accepted.verifier, failed.verifier);
  assert.equal(accepted.manifest.find(pin => pin.moduleId === 'provider').baseline, line.baseline);
  assert.equal(accepted.manifest.find(pin => pin.moduleId === 'provider').commit, line.candidate.commit);
  task.multi.history = [];
  const unrecorded = await failure(run);
  assert.match(unrecorded.error, /上一次已归责/);
  assert.equal(unrecorded.affectedModules, undefined);
  task.multi.history = [{ ...incident, runId: accepted.runId, evidence: accepted }];
  assert.match((await failure(run)).error, /归档的失败/);
});

test('缺少归责、混合环境失败或未知工程均不会触发自动返工', async t => {
  const result = await setup(t, `import {readFileSync} from 'node:fs';
    import {join} from 'node:path';
    const m=JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const input=readFileSync(join(m.modules[1].path,'release.txt'),'utf8');
    const checks=input==='bad-id' ? [{id:'format',passed:false,detail:'invalid',affectedModules:['other']}] :
      [{id:'format',passed:false,detail:'v2 required',affectedModules:['provider']},
       {id:'infra',passed:false,detail:'backend unavailable'}];
    console.log(JSON.stringify({checks}));`);
  const mixed = await failure(result);
  assert.equal(mixed.checks.length, 2);
  assert.equal(mixed.affectedModules, undefined);
  const provider = result.lines[1];
  await writeFile(join(provider.worktree, 'release.txt'), 'bad-id');
  await git(provider.worktree, 'commit', '--quiet', '-am', 'unknown attribution');
  provider.candidate.commit = await git(provider.worktree, 'rev-parse', 'HEAD');
  const invalid = await failure(result);
  assert.match(invalid.error, /有效且唯一的受影响工程/);
  assert.equal(invalid.affectedModules, undefined);
});
