import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assertStateTarget } from './src/adapters/storage-boundary.mjs';
import { bootstrapInstruction, checkBootstrapTests } from './src/contracts/repository-policy.mjs';
import { verifyFrameworkTree } from './src/adapters/git/framework.mjs';
import { openCheckpoints } from './src/adapters/git/recovery.mjs';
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
import { assignments, feedbackSchema, leadPrompt, decisionSchema, assignmentGuide, discussionPrompt,
  replyPrompt, replySchema } from './src/roles/lead.mjs';
import { coordinate, explicitReturn, implementationNodes, nodeBrief, pendingQuestion, requireResolution } from './src/core/coordination.mjs';
import { checkRecoveryRoute } from './src/core/recovery.mjs';
import { checkAssignments, inputPins, leadInputs, workPeers, workQuestion } from './src/workflows/lead.mjs';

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
    let snapshot;
    if (args.job?.modules.length) {
      const paths=[];
      for (const id of args.job.modules) {
        const mod=task.multi.modules.find(m=>m.id===id);
        const path=await pinBaseline(stateDir,{id:task.id+'-'+id},mod.path,mod.baseline,signal);
        paths.push({id,path,baseline:mod.baseline});
      }
      snapshot=paths[0].path;
      prompt+='\n只读工程 '+JSON.stringify(paths);
    } else snapshot = await pinBaseline(stateDir, task, workspace, baseline, signal);
    if (args.job) {
      const {owner,goal,pins}=args.job;
      const inputs=await leadInputs(stateDir,task,pins,signal);
      const updates=task.lead.history.filter(h=>h.kind==='user').map(h=>h.summary);
      prompt+='\n用户补充 '+JSON.stringify(updates)+'\n本次委托 '+JSON.stringify({owner,goal})+'\n'+inputs.context;
      image=inputs.image;
    } else if (args.leadTurn && !task.multi) {
      const ids=task.lead.work.filter(j=>j.state==='done' && j.kind!=='inspect').map(j=>j.id);
      if (ids.length) {
        const inputs=await leadInputs(stateDir,task,inputPins(task.lead,ids),signal);
        prompt+='\n'+inputs.context;
        image=inputs.image;
      }
    }
    if (args.discussion) prompt+='\n'+discussionPrompt(args.discussion);
    if (task.bootstrap) prompt = bootstrapInstruction+'\n'+prompt;
    if (['plan', 'proposeTeam', 'proposeWorkspace', 'selectWorkspaceAction'].includes(args.role)) {
      for (const {projectSource:source} of task.multi?.modules || [task]) {
        if (source) prompt += '\n工程 ' + source.id + ' 使用外部导入的开发快照 ' + (source.version || '') + ' ' + source.baseline +
          '。独立验收计划尚缺。模型和安装包单独归档，干净的源码树不含这些制品。请区分本次可运行的自测、历史观察和仍待完成的独立验收。';
      }
      if (!task.bootstrap) prompt += await experienceContext(stateDir,task.experience);
    }
    const input = image ? [{ type: 'text', text: prompt }, { type: 'local_image', path: image }] : prompt;
    const selection = await selectModel(args.peer ? {...args,job:args.peer} : args);
    return sdkTurn(client ?? await localClient(snapshot, signal), snapshot, 'read-only', input, schema, onThread, signal, selection);
  }
  const clarify=args=>readOnlyTurn({...args,role:'clarify'},
    replyPrompt(args)+'\n任务说明 '+args.task.description,replySchema);
  const roles = {
    clarify,
    async inspect(args) {
      return readOnlyTurn(args,'你是受委托的只读协作者。核对实际输入，在 summary 返回结论、依据、未决问题和对后续安排的影响。发现前提不成立时可提前交回。不要实施或签署验收。\n用户目标 '+args.task.description,
        feedbackSchema);
    },
    ...standardRoles(stateDir, readOnlyTurn),
    ...workspaceRoles(readOnlyTurn, ({ task, signal }, module) =>
      pinBaseline(stateDir, task, module.path, module.baseline, signal)),
    async plan(args) {
      const { task, baseline, signal } = args;
      if (args.leadTurn) {
        const decision=await readOnlyTurn(args,leadPrompt(task),decisionSchema(task));
        checkRecoveryRoute(decision);
        return decision;
      }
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
      if (args.contributors?.length || args.discussion) {
        const result=await readOnlyTurn(args,prompt+'\n主 Agent 指定的职责 '+JSON.stringify(args.contributors)+
          '\n'+assignmentGuide+' 当前工程标识 '+task.moduleId+'。结合原职责给各段写明 boundary、needs、handoff、guidance，各限 1000 字。',
          objectSchema({...planSchema.properties,assignments,...(args.discussion ? feedbackSchema.properties : {})}));
        if (args.discussion && pendingQuestion(result)) return result;
        const plan=validatePlan(result);
        const owners=new Set(args.contributors.map(c=>c.owner));
        const rows=checkAssignments(result.assignments,[[task.moduleId,plan]]);
        if (!rows.length && owners.size===1) rows.push({owner:args.contributors[0].owner,moduleId:task.moduleId,steps:[...plan.steps.keys()]});
        if (rows.some(row=>!owners.has(row.owner)) || new Set(rows.map(row=>row.owner)).size!==owners.size)
          throw new Error('实施分工与主 Agent 指定的负责人不一致。');
        return {...plan,assignments:rows.map(row=>{
          const matches=args.contributors.filter(c=>c.owner===row.owner);
          return matches.length===1 ? {...nodeBrief(matches[0]),...row} : row;
        })};
      }
      return validatePlan(await readOnlyTurn(args, prompt, planSchema));
    },
    async implement(args) {
      const { task, workspace, baseline, plan, worktree, onThread, signal, onCandidateCheckpoint } = args;
      validatePlan(plan);
      if (task.bootstrap) checkBootstrapTests(plan.tests);
      const staffing=task.lead || args.staffing;
      const rows=staffing ? checkAssignments(staffing.assignments,[[task.moduleId || '',plan]]) : [];
      const segments=staffing ? implementationNodes(rows,plan,task.moduleId || '',args.team?.self.owner) : [null];
      const turnArgs=row=>row ? {...args,job:row} : args;
      const selection = args.recovery?.reused ? null : await selectModel(turnArgs(segments[0]));
      const inputs = task.workflow ? await approvedInputs(stateDir, task, signal, plan) :
        task.lead && plan.inputs?.length ? await leadInputs(stateDir,task,plan.inputs,signal) : null;
      const snapshot = await pinBaseline(stateDir, task, workspace, baseline, signal);
      if (dirname(resolve(worktree)) !== join(stateDir, 'worktrees', task.id)) throw new Error('工作树必须位于本任务的尝试目录。');
      assertStateTarget(stateDir,worktree);
      await mkdir(dirname(worktree), { recursive: true });
      await git(snapshot, ['worktree', 'add', '--detach', '--', worktree, baseline], signal);
      const reports=[];
      const saveSegment=args.recovery && await openCheckpoints(stateDir,snapshot,args,reports);
      const prompt = [...(task.bootstrap ? [bootstrapInstruction] : []),rolePrompt.implementation, rolePrompt.selfTest,
        ...(isQuickTask(task) ? [rolePrompt.quickImplementation] : []),
        ...(task.androidHandoff ? [rolePrompt.androidHandoff] : []),
        '控制器会运行确认的自测命令并创建候选提交，请保留改动供它暂存，返回中文改动摘要。',
        '任务标题：' + task.title, '任务说明：' + task.description, '基线：' + baseline,
        ...(task.delivery ? [acceptancePrompt(task)] : []),
        '确认方案：' + JSON.stringify(plan)].join('\n');
      const sdk=client ?? (reports.length<segments.length ? await localClient(worktree,signal) : null);
      const contacts=task.lead ? workPeers(task,plan.inputs || []) : args.team?.peers || [];
      const withInputs=text=>{
        if (inputs) text+='\n'+inputs.context;
        return inputs?.image ? [{type:'text',text},{type:'local_image',path:inputs.image}] : text;
      };
      async function reply(peer,question,from) {
        if (!segments.includes(peer)) {
          if (task.lead) return clarify(workQuestion(task,plan.inputs,peer,question,from,signal));
          return args.team.reply(peer,question,from);
        }
        const selected=await selectModel({...args,role:'clarify',job:peer});
        const text=[...(task.bootstrap ? [bootstrapInstruction] : []),replyPrompt({peer,question,from}),
          '在当前工作树只读核对。'+JSON.stringify({plan,reports})].join('\n');
        return sdkTurn(sdk,worktree,'read-only',withInputs(text),replySchema,undefined,signal,selected);
      }
      for (let index=reports.length;index<segments.length;index++) {
        const row=segments[index];
        let returned=false;
        signal?.throwIfAborted();
        const perform=async discussion=>{
          let text=prompt;
          if (row) text+='\n本轮只实施已确认方案的以下步骤，保留其他段改动，不提交。'+
            JSON.stringify(row.steps.map(i=>[i,plan.steps[i]]))+'\n已完成段 '+JSON.stringify(reports)+'\n'+discussionPrompt(discussion);
          const selected=index===0 && !discussion?.exchange ? selection : await selectModel(turnArgs(row));
          const result=await sdkTurn(sdk,worktree,'workspace-write',withInputs(text),row ? feedbackSchema : changeSchema,onThread,signal,selected);
          returned=explicitReturn(result);
          return result;
        };
        const result=row ? await coordinate({self:row,peers:[...segments.filter(s=>s!==row),...contacts],
          signal,reply,onExchange:args.onExchange || args.team?.onExchange},perform) : await perform();
        if (saveSegment && (!result.needsLead || returned)) await saveSegment(row,result);
        if (row) requireResolution(result,row,returned);
        reports.push({id:row?.id,owner:row?.owner,summary:result.summary});
      }
      let summary=reports.map(r=>r.summary).join('\n');
      const tree = await stagedTree(worktree, baseline, signal);
      if (tree === await git(snapshot, ['rev-parse', `${baseline}^{tree}`], signal)) throw new Error('执行结束后没有产生候选改动。');
      if (task.bootstrap) await verifyFrameworkTree(worktree,tree,signal,plan.tests);
      const tests = [];
      for (const command of plan.tests) {
        const result = await testCommand(command, worktree, signal, {bootstrap:task.bootstrap});
        tests.push(result);
        args.recovery?.record({test:result});
        if (result.passed !== true || result.command !== command) {
          const error = new Error(`候选自测失败：${command}\n${result.output}`);
          error.tests = tests;
          throw error;
        }
      }
      if (staffing?.review) {
        const selected=await selectModel({...args,role:'review'});
        const review=await sdkTurn(sdk ?? await localClient(worktree,signal),worktree,'read-only',
          '只读复核 git diff --cached 与已确认方案及自测。发现问题时 needsLead 填 true，issue 选 input、boundary、capability 或 scope，列出对应节点、证据和建议。通过填 false 和 none。不得代替独立验收。\n'+
          JSON.stringify({plan,segments,reports,tests:tests.map(t=>[t.command,t.passed])}),
          replySchema,undefined,signal,selected);
        args.recovery?.record({review});
        if (pendingQuestion(review)) throw Object.assign(new Error(review.summary),{needsLead:true,tests,
          problem:{id:'review',owner:'只读复核',moduleId:task.moduleId,issue:review.issue}});
        summary+='\n只读复核：'+review.summary;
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
    if (args.task.bootstrap && role==='plan' && (!args.leadTurn || result.route==='quick') && !(args.task.route==='auto' && result.route==='standard'))
      checkBootstrapTests(result.tests);
    return result;
  }]));
}
