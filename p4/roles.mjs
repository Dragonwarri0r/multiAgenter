import { rolePrompt } from '../agents/prompts.mjs';
import { moduleExchanges } from './graph.mjs';
import { briefFields, jobs, leadAdvice, leadContext, jobGuide } from '../src/roles/lead.mjs';
import { nodeBrief } from '../src/core/coordination.mjs';

const string = { type: 'string' };
const array = items => ({ type: 'array', items });
const object = properties => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const lineSchema = object({ moduleId: string, owner: string, objective: string, dependsOnContract: { type: 'boolean' } });
const exchangeSchema = object({ provider: string, consumer: string, artifact: string });
const teamSchema = object({ summary: string, lines: array(lineSchema), capabilityId: string, acceptance: array(string), exchanges: array(exchangeSchema) });
const businessSchema = object({summary:string,work:array(object({owner:string,objective:string,
  moduleIds:array(string),dependsOnContract:{type:'boolean'},...briefFields})),capabilityId:string,acceptance:array(string),
  exchanges:array(exchangeSchema),review:{type:'boolean'}});
const reviewSchema = object({
  summary: string, assessment: { type: 'string', enum: ['consistent', 'needs_review'] }, findings: array(string),
});
const meaningful = value => typeof value === 'string' && value.trim().length > 0;
const listOfText = values => Array.isArray(values) && values.every(meaningful);

// Business ownership is many-to-many. Existing verifiers still consume one candidate per module.
export function groupWorkspaceWork(work, modules) {
  const byModule=new Map(modules.map(m=>[m.id,[]]));
  if (!Array.isArray(work)) throw new Error('缺少跨工程工作安排。');
  for (const item of work) {
    const {owner,objective,moduleIds,dependsOnContract}=item;
    if (!meaningful(owner) || owner.length>80 || !meaningful(objective) || typeof dependsOnContract!=='boolean' ||
        !Array.isArray(moduleIds) || !moduleIds.length || new Set(moduleIds).size!==moduleIds.length ||
        moduleIds.some(id=>!byModule.has(id))) throw new Error('业务分工只能引用已绑定工程并提供负责人和目标。');
    for (const id of moduleIds) byModule.get(id).push({owner,objective,dependsOnContract,...nodeBrief(item)});
  }
  return [...byModule].map(([moduleId,contributors])=>{
    if (!contributors.length) throw new Error('验收器需要 '+moduleId+' 的候选，但没有对应实施工作。请核对工程范围。');
    return {moduleId,contributors,owner:[...new Set(contributors.map(c=>c.owner))].join('、'),
      objective:contributors.map(c=>c.owner+' · '+c.objective).join('\n'),
      dependsOnContract:contributors.some(c=>c.dependsOnContract)};
  });
}

export function workspaceRoles(turn, pinModule) {
  return {
    async selectWorkspaceAction(args) {
      const { task, capabilities, drivers } = args;
      const space = task.multi?.workspaceId ?? args.workspaceId;
      const published = capabilities.filter(item => meaningful(item.sourceTaskId) &&
        (!space || !item.workspaceId || item.workspaceId === space) &&
        (!item.status || ['verified', 'passed', 'delivered'].includes(item.status)));
      if (!task.lead && !published.length && !drivers.length) throw new Error('此工作区当前没有可复用或可建设的能力。');
      const brief = ({ id, title, description, summary, sourceTaskId, inputs, outputs }) =>
        ({ id, title, description: description ?? summary, sourceTaskId, inputs, outputs });
      const schema = object({
        summary: string, mode: { type: 'string', enum: task.lead ? ['build','reuse','delegate','answer'] : ['build','reuse'] },
        ...(task.lead ? {jobs} : {}),
        capabilityId: string, sourceTaskId: string, nativeRunId: string,
      });
      const result = await turn(args, [
        ...(task.lead ? [leadAdvice,jobGuide,'工作区委托仅用 inspect，列出相关 modules。选 answer 或 delegate 时其余标识留空。工程标识 '+JSON.stringify(args.modules.map(m=>m.id)),leadContext(task)] : [rolePrompt.lead]),
        '本次只选择工作区的下一项交付动作。根据用户要得到的结果，检查现有能力的输入和产物。已有合适能力时选择 reuse，返回该记录的 capabilityId（清单中的 id）及同一记录的 sourceTaskId。需要开发或修改能力时选择 build，从可建设清单取 capabilityId，sourceTaskId 填空字符串。',
        'summary 用一句话说明所选能力怎样满足这次需求。nativeRunId 只复制用户在标题或说明中明确给出的完整原生运行编号；未指定时填空字符串。工作台任务 ID、来源任务 ID 和集成 QA 编号均不代替原生运行编号。',
        '任务标题：' + task.title, '用户说明：' + task.description,
        '工作区内已通过验收的能力：' + JSON.stringify(published.map(brief)),
        '该工作区可建设的能力：' + JSON.stringify(drivers.map(brief)),
      ].join('\n'), schema);
      if (task.lead && ['delegate','answer'].includes(result.mode)) return result;
      if (!meaningful(result.summary) || !meaningful(result.capabilityId) ||
          typeof result.sourceTaskId !== 'string' || typeof result.nativeRunId !== 'string') {
        throw new Error('主 Agent 返回的工作区动作不完整。');
      }
      const canReuse = result.mode === 'reuse' && published.some(item =>
        item.id === result.capabilityId && item.sourceTaskId === result.sourceTaskId);
      const canBuild = result.mode === 'build' && !result.sourceTaskId && drivers.some(item => item.id === result.capabilityId);
      if (!canReuse && !canBuild) throw new Error('主 Agent 的动作或来源超出本工作区可选能力。');
      const identifiers = [task.title, task.description].flatMap(text => text?.match(/[a-zA-Z0-9_-]+/g) ?? []);
      const nativeRunId = identifiers.includes(result.nativeRunId) ? result.nativeRunId : '';
      return { summary: result.summary, mode: result.mode, capabilityId: result.capabilityId,
        sourceTaskId: result.sourceTaskId, nativeRunId };
    },
    async proposeWorkspace(args) {
      const { task, modules, capabilities, contract } = args;
      const moduleIds = new Set(modules.map(module => module.id));
      const capabilityIds = new Set(capabilities.map(capability => capability.id));
      if (!modules.length || moduleIds.size !== modules.length || !capabilityIds.size) {
        throw new Error('工作区提案需要唯一的工程标识和可选择的能力。');
      }
      const inputs = await Promise.all(modules.map(async module => ({
        id: module.id, baseline: module.baseline, snapshot: await pinModule(args, module),
      })));
      const result = await turn(args, [
        task.lead ? leadAdvice : rolePrompt.lead, rolePrompt.integration, rolePrompt.verification,
        ...(task.lead ? [leadContext(task),'按业务目标自定 work。每项写 owner、objective 和相关工程 moduleIds。同一工程可有多项工作，一项工作可涉及多个工程。建设时验收器要求每个工程有真实候选，不能为凑数制造改动。复用时 work 留空。review 表示是否在提交前独立复核改动。'] :
          ['当前阶段只读提案。在下列每个固定快照中查看与本需求直接相关的入口。每个工程恰好分配一条工作线，moduleId 使用给定标识。owner 写负责人职责，objective 写明本工程负责的产物或核验与交接。dependsOnContract 表示该线依赖此版共享接口，能独立完成的工作线填 false。']),
        args.mode === 'reuse' ? '本次复用已经验收的能力。各线说明如何消费已有产物，合并已有回执；只安排此次核验需要的操作。' : '本次需要交付新的跨工程能力。各线说明各自的实现边界与独立自测方式。',
        '从能力清单选择与任务匹配的一个 capabilityId，区分已有能力与待开发能力。acceptance 给出可由独立执行器复核的跨工程验收项，写清预期结果以及证据来源。',
        'exchanges 只写实际跨工程流转的数据或产物。provider 给来源工程标识，consumer 给读取或接收它的另一工程标识，artifact 给交接对象的准确名称。已有明确约定时沿用原名。共同遵守一份接口与运行时传递产物分别表达；开发可以按照固定接口并行。未发现实际传递则填空数组。',
        ...(args.exchanges?.length ? ['已有产物交接声明：' + JSON.stringify(args.exchanges)] : []),
        '任务：' + task.title + '\n' + task.description,
        '工程与只读快照：' + JSON.stringify(inputs),
        '共享接口：' + contract,
        '能力清单：' + JSON.stringify(capabilities),
      ].join('\n'), task.lead ? businessSchema : teamSchema);
      if (task.lead) result.lines=args.mode==='reuse' ? [] : groupWorkspaceWork(result.work,modules);
      const ids = new Set(result.lines?.map(line => line.moduleId));
      const count = task.lead && args.mode==='reuse' ? 0 : modules.length;
      if (!Array.isArray(result.lines) || ids.size !== count || result.lines.length !== count ||
          !result.lines.every(line => moduleIds.has(line.moduleId) && meaningful(line.owner) &&
            meaningful(line.objective) && typeof line.dependsOnContract === 'boolean') ||
          !capabilityIds.has(result.capabilityId) || !listOfText(result.acceptance) || !result.acceptance.length) {
        throw new Error('主 Agent 的跨线提案缺少工程负责人、依赖、可用能力或跨线验收项。');
      }
      // Stored proposals predating exchanges can still be reviewed and resumed.
      if (result.exchanges === undefined) return result;
      return { ...result, exchanges: moduleExchanges(modules, result.exchanges) };
    },
    async reviseWorkspaceAcceptance(args) {
      const { previous, contract, previousContractDigest, contractDigest, revision, affected, linePlans } = args;
      if (!listOfText(previous) || !previous.length || !meaningful(contract) || !Number.isSafeInteger(revision) || revision < 2) {
        throw new Error('修订验收项需要原版完整条目和新版共享接口。');
      }
      const schema = object({ summary: string, edits: array(object({ index: { type: 'integer' }, text: string })) });
      const result = await turn(args, [
        rolePrompt.verification,
        '当前只读校准新版接口的验收标准，尚不签发运行结论。逐项对照上一版验收、变更作用域、当前合同与各线方案；保留原有行为、反例、证据和后续交接义务。已有验收项若固定了旧工作区修订号或合同摘要，应在相同编号更新为当前确认值。区分工作区接口修订与协议自身的版本常量，以本版合同为准。',
        '对新增的可观察承诺写出明确可执行的断言，逐字引用接口字段或动作名，说明其输入来源、规定的转换或比对方法以及接受条件。纯兼容性扩展同样应由生产方验证新产物，消费方已有的兼容承诺继续有效。交付后由另一条任务发现和复用能力属于后续验收，保留到发布后核对。',
        '仅提交需要变化的条目。index 是下方从 0 开始的原编号，text 为完整替换文本，修改一条中的局部陈述时保留其余覆盖。若新增语义需独立验收，可用 index=' + previous.length + ' 追加一项。未受影响的原项由内核原文保留。summary 概述改动理由。',
        '用户需求：' + args.task.title + '\n' + args.task.description,
        '原验收条目：' + JSON.stringify(previous.map((text, index) => ({ index, text }))),
        '此前合同摘要：' + previousContractDigest, '当前工作区修订：' + revision, '当前合同摘要：' + contractDigest,
        ...(args.previousContract ? ['上一版共享接口：' + args.previousContract] : []),
        '完整的当前共享接口：' + contract, '受影响工程：' + JSON.stringify(affected),
        '各工程当前技术方案：' + JSON.stringify(linePlans),
      ].join('\n'), schema);
      if (!meaningful(result.summary) || !Array.isArray(result.edits)) throw new Error('验收修订缺少摘要或修改清单。');
      const acceptance = [...previous];
      const seen = new Set(), changed = [];
      for (const edit of result.edits) {
        if (!Number.isInteger(edit?.index) || edit.index < 0 || edit.index > previous.length ||
            seen.has(edit.index) || !meaningful(edit.text)) throw new Error('验收修订须使用唯一原编号，最多可追加一项，不可删除原项。');
        seen.add(edit.index);
        if (acceptance[edit.index] !== edit.text) {
          acceptance[edit.index] = edit.text;
          changed.push(edit.index);
        }
      }
      if (meaningful(previousContractDigest) && meaningful(contractDigest) && previousContractDigest !== contractDigest &&
          previous.some((text, index) => text.includes(previousContractDigest) && !acceptance[index].includes(contractDigest))) {
        throw new Error('原验收项引用了旧合同摘要，须在原编号固定本版合同摘要。');
      }
      return { summary: result.summary, acceptance, changed: changed.sort((a, b) => a - b) };
    },
    async reviewIntegration(args) {
      const result = await turn(args, [
        rolePrompt.verification,
        '本次只读复核集成回执。逐项对照固定清单、验收项与运行证据，summary 概括实际观察。assessment 为 consistent 表示回执自洽且覆盖本次验收项；仍需处理时为 needs_review，并在 findings 逐项说明。',
        args.mode === 'reuse' ? '本次签发的是后继任务的复用结论，核对本轮选用的来源候选、原生输入及实际输出。' :
          '本次签发的是候选发布前结论。当前交付的验收项需要实际证据。提案中“发布后由另一条任务发现与复用”依赖本轮成功发布，是后续任务承担的验收项，请在 findings 明确留下交接并在后继任务核实，不提前给该项下结论。',
        '任务：' + args.task.title, '集成候选清单：' + JSON.stringify(args.manifest),
        '冻结的验收项：' + JSON.stringify(args.acceptance), '独立执行回执：' + JSON.stringify(args.evidence),
      ].join('\n'), reviewSchema);
      if (!['consistent', 'needs_review'].includes(result.assessment) || !listOfText(result.findings) ||
          (result.assessment === 'needs_review' && !result.findings.length)) throw new Error('集成 QA 的复核结果不完整。');
      return result;
    },
  };
}
