import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assertStateTarget } from './src/adapters/storage-boundary.mjs';
import { bootstrapInstruction, checkBootstrapTests } from './src/contracts/repository-policy.mjs';
import { verifyFrameworkTree } from './src/adapters/git/framework.mjs';
import { candidateMessage, pinBaseline, stagedTree, resumeCandidate } from './src/adapters/git/workspace.mjs';
import { localClient, objectSchema, sdkTurn } from './src/adapters/codex/client.mjs';
import { runTest } from './src/adapters/sandbox/command.mjs';
export { codexCli } from './src/adapters/codex/client.mjs';
export { codexSandboxArgs } from './src/adapters/sandbox/command.mjs';
export { resolveWorkspace, resumeCandidate } from './src/adapters/git/workspace.mjs';
import { standardRoles, approvedInputs, standardPlan } from './p2/roles.mjs';
import { workspaceRoles } from './p4/roles.mjs';
import { rolePrompt } from './agents/prompts.mjs';
import { createTurnSelector } from './agents/task-models.mjs';
import { experienceContext } from './docspace/library.mjs';
import { git } from './adapters/git.mjs';
import { routingPrompt, routingSchema } from './delivery/routing.mjs';
import { acceptancePrompt } from './delivery/contract.mjs';

const textField = { type: 'string' };
const textList = { type: 'array', items: textField };
const planSchema = objectSchema({ summary: textField, steps: textList, tests: textList });
const changeSchema = objectSchema({ summary: textField });

function validatePlan(plan) {
  for (const key of ['steps', 'tests']) {
    if (!Array.isArray(plan[key]) || !plan[key].length || plan[key].some(item => typeof item !== 'string' || !item.trim())) {
      throw new Error('方案必须包含实施步骤和可运行的自测命令。');
    }
  }
  return { summary: plan.summary, steps: plan.steps, tests: plan.tests };
}

function isQuickTask(task) {
  // Older quick cards and cross-repo work lines both omit route.
  return !task.workflow && !task.parentTaskId && (task.route === 'quick' || task.route === undefined);
}

export function createExecutor({ stateDir, client, testCommand = runTest, selectModel = createTurnSelector() }) {
  stateDir = resolve(stateDir);
  async function readOnlyTurn(args, prompt, schema, image) {
    const { task, workspace, baseline, onThread, signal } = args;
    if (task.delivery && task.route!=='auto') prompt+='\n'+acceptancePrompt(task);
    const snapshot = await pinBaseline(stateDir, task, workspace, baseline, signal);
    if (task.bootstrap) prompt = bootstrapInstruction+'\n'+prompt;
    if (['plan', 'proposeTeam', 'proposeWorkspace', 'selectWorkspaceAction'].includes(args.role)) {
      for (const {projectSource:source} of task.multi?.modules || [task]) {
        if (source) prompt += '\n工程 ' + source.id + ' 使用外部导入的开发快照 ' + (source.version || '') + ' ' + source.baseline +
          '。独立验收计划尚缺。模型和安装包单独归档，干净的源码树不含这些制品。请区分本次可运行的自测、历史观察和仍待完成的独立验收。';
      }
      if (!task.bootstrap) prompt += await experienceContext(stateDir,task.experience);
    }
    const input = image ? [{ type: 'text', text: prompt }, { type: 'local_image', path: image }] : prompt;
    const selection = await selectModel(args);
    return sdkTurn(client ?? await localClient(snapshot, signal), snapshot, 'read-only', input, schema, onThread, signal, selection);
  }
  const roles = {
    ...standardRoles(stateDir, readOnlyTurn),
    ...workspaceRoles(readOnlyTurn, ({ task, signal }, module) =>
      pinBaseline(stateDir, task, module.path, module.baseline, signal)),
    async plan(args) {
      const { task, baseline, signal } = args;
      if (task.workflow) return standardPlan(stateDir, args, readOnlyTurn);
      if (task.route==='auto') return readOnlyTurn(args,routingPrompt(task),routingSchema);
      const prompt = [
        rolePrompt.engineer, rolePrompt.selfTest,
        ...(isQuickTask(task) ? [rolePrompt.quickPlan] : []),
        ...(task.androidHandoff ? [rolePrompt.androidHandoff] : []),
        '阅读当前 Git 基线快照并用中文写可确认的技术方案。只使用本地只读工程信息。',
        '说明涉及文件、复用点、行为变化与验收。steps 是实施步骤，tests 是能从工程根目录用 /bin/sh 原样独立执行的自测命令。',
        '自测运行于无网络的干净 Git 工作树，每条命令必须能通过退出码验证具体成果。涉及界面时落实审美、高信息密度与高易用性。',
        `任务标题：${task.title}`, `任务说明：${task.description}`, `基线：${baseline}`,
      ].join('\n');
      return validatePlan(await readOnlyTurn(args, prompt, planSchema));
    },
    async implement(args) {
      const { task, workspace, baseline, plan, worktree, onThread, signal, onCandidateCheckpoint } = args;
      validatePlan(plan);
      if (task.bootstrap) checkBootstrapTests(plan.tests);
      const selection = await selectModel(args);
      const inputs = task.workflow ? await approvedInputs(stateDir, task, signal, plan) : null;
      const snapshot = await pinBaseline(stateDir, task, workspace, baseline, signal);
      if (dirname(resolve(worktree)) !== join(stateDir, 'worktrees', task.id)) throw new Error('工作树必须位于本任务的尝试目录。');
      assertStateTarget(stateDir,worktree);
      await mkdir(dirname(worktree), { recursive: true });
      await git(snapshot, ['worktree', 'add', '--detach', '--', worktree, baseline], signal);
      const prompt = [...(task.bootstrap ? [bootstrapInstruction] : []),rolePrompt.implementation, rolePrompt.selfTest,
        ...(isQuickTask(task) ? [rolePrompt.quickImplementation] : []),
        ...(task.androidHandoff ? [rolePrompt.androidHandoff] : []),
        '控制器会运行确认的自测命令并创建候选提交，请保留改动供它暂存，返回中文改动摘要。',
        '任务标题：' + task.title, '任务说明：' + task.description, '基线：' + baseline,
        ...(task.delivery ? [acceptancePrompt(task)] : []),
        '确认方案：' + JSON.stringify(plan)].join('\n');
      const input = inputs ? [{ type: 'text', text: prompt + '\n' + inputs.context }, { type: 'local_image', path: inputs.image }] : prompt;
      const { summary } = await sdkTurn(client ?? await localClient(worktree, signal), worktree, 'workspace-write', input, changeSchema, onThread, signal, selection);
      const tree = await stagedTree(worktree, baseline, signal);
      if (tree === await git(snapshot, ['rev-parse', `${baseline}^{tree}`], signal)) throw new Error('执行结束后没有产生候选改动。');
      if (task.bootstrap) await verifyFrameworkTree(worktree,tree,signal,plan.tests);
      const tests = [];
      for (const command of plan.tests) {
        const result = await testCommand(command, worktree, signal, {bootstrap:task.bootstrap});
        tests.push(result);
        if (result.passed !== true || result.command !== command) {
          const error = new Error(`候选自测失败：${command}\n${result.output}`);
          error.tests = tests;
          throw error;
        }
      }
      if (tree !== await stagedTree(worktree, baseline, signal)) throw new Error('自测改变了候选文件，请调整自测或忽略生成的产物后重试。');
      if (onCandidateCheckpoint) {
        const pin = { worktree, baseline, tree, summary, tests, attempt:task.attempt, approvedVersion:task.approvedVersion,
          at:new Date().toISOString() };
        await onCandidateCheckpoint(pin);
        return resumeCandidate({ stateDir, task:{...task, candidateCheckpoint:pin}, signal });
      }
      await git(worktree, ['-c', 'user.name=Multiagenter', '-c', 'user.email=workbench@localhost', 'commit', '--no-gpg-sign', '-m', candidateMessage(task)], signal);
      const commit = await git(worktree, ['rev-parse', 'HEAD'], signal);
      if (await git(worktree,['rev-parse',commit+'^{tree}'],signal) !== tree ||
          await git(worktree,['rev-parse',commit+'^'],signal) !== baseline)
        throw new Error('候选提交与自测时的 Git 树或基线不一致。');
      return { summary, tests, commit };
    },
  };
  return Object.fromEntries(Object.entries(roles).map(([role, perform]) => [role, async args => {
    const result=await perform({...args,role});
    if (args.task.bootstrap && role==='plan' && !(args.task.route==='auto' && result.route==='standard'))
      checkBootstrapTests(result.tests);
    return result;
  }]));
}
