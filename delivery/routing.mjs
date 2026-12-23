import { capabilities, withProposal } from './contract.mjs';
import { standardWorkflow } from '../p2/workflow.mjs';
import { rolePrompt } from '../agents/prompts.mjs';
import { installedTools, supportedTools } from '../src/app/capabilities.mjs';

export async function availableTools(stateDir,task) {
  return supportedTools(await installedTools(stateDir), Boolean(task.androidHandoff));
}

const text={type:'string'};
const array=items=>({type:'array',items});
const object=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});

// The same first SDK turn either supplies a complete quick plan or the standard team's proposal.
export const routingSchema=object({
  route:{type:'string',enum:['quick','standard']},reason:text,summary:text,steps:array(text),tests:array(text),
  modules:array({type:'string',enum:['Codex','Git','Docspace','Markdown','OpenPencil','Android','TestManager','Pixel 5']}),
  roles:array(object({id:text,owner:text,deliverable:text,acceptance:text})),
  observations:array(object({title:text,method:{type:'string',enum:['self','device','frame-average']},testIndex:{type:'integer'}})),
});
export function routingPrompt(task) {
  const tools=task.delivery.tools;
  const documents=tools.find(tool=>['Markdown','Docspace'].includes(tool));
  const standard=documents && tools.includes('OpenPencil');
  return [rolePrompt.lead,
    '这是唯一的首轮。只能选择给定工程和已有能力。快速任务一次确认方案与验收项，不另起选路会话。用中文，reason 简述范围、成本与独立验收缺口。',
    '小而明确、复用现有实现时选 quick。只查必要文件，直接返回简短 summary、实施 steps、非空 tests 和按条目列出的 observations，roles 为空。每个 self 条目用 testIndex 指向 tests 从 0 开始的下标。',
    '仅选择 quick 时适用以下要求。'+rolePrompt.quickPlan+rolePrompt.selfTest,
    '标准功能、需求有分歧或交互设计需确认时选 standard。只提组队，roles 为 product、design、development、verification，逐一给出 owner、deliverable 和 acceptance。此时 steps、tests 留空，observations 仅补独立验收。产品、设计确认后才出技术方案。',
    '需要独立真机且既有计划未覆盖的每一项都列为 device，testIndex 为 -1。AEC 每帧平均处理耗时使用 frame-average。已列入的验收条目由内核保留，无需重复。绝不以源码自测替代真机。不得声称已获得观察结果。',
    '界面保持审美、高信息密度和高易用性。跨多个仓库时指出需绑定的工程，不假定有跨目录写入权限。',
    'modules 只能列出可用工具。快速使用 Codex 和 Git。缺失独立验收能力时说明缺口，不得降低要求。',
    standard ? '标准另含 '+documents+' 和 OpenPencil。' : '标准流程缺少工具。若需求必须经过设计确认，仍应提议 standard 以阻止降级。',
    ...(task.androidHandoff?['已有独立计划时可加 Android、Docspace、TestManager 和 Pixel 5。工具登记不保证设备已在线。']:[]),
    '可用能力 '+JSON.stringify({...capabilities(task),tools:task.delivery.tools}),
    '已固定条目 '+JSON.stringify(task.delivery.items.map(i=>[i.id,i.title])),
    '需求 '+JSON.stringify(task.delivery.request),
    ...(task.androidHandoff?[rolePrompt.androidHandoff]:[])
  ].join('\n');
}
export function resolveProposal(task,decision) {
  const delivery=withProposal(task,decision);
  if (typeof decision.summary!=='string' || !decision.summary.trim()) throw new Error('主 Agent 需要说明交付范围。');
  if (decision.route==='quick') {
    if (['steps','tests'].some(k=>!Array.isArray(decision[k]) || !decision[k].length ||
          decision[k].some(v=>typeof v!=='string' || !v.trim()))) throw new Error('快速方案必须包含实施步骤和可执行自测。');
    return {route:'quick',delivery,status:'awaiting_approval',planVersion:task.planVersion+1,
      plan:{summary:decision.summary,steps:decision.steps,tests:decision.tests}};
  }
  const {roles,summary}=decision;
  if (!Array.isArray(roles) || roles.length!==4 ||
      !['product','design','development','verification'].every(id=>roles.some(r=>r?.id===id)) ||
      roles.some(r=>['owner','deliverable','acceptance'].some(k=>typeof r[k]!=='string' || !r[k].trim())) ||
      decision.steps?.length || decision.tests?.length) throw new Error('标准流程需要完整的四项组队职责，确认需求和设计后才能提出技术方案。');
  const workflow=standardWorkflow();
  Object.assign(workflow.team,{state:'review',threadId:task.planThreadId,artifact:{roles,summary,route:'standard',workspace:task.workspace}});
  workflow.events.push({kind:'ready',stage:'team',version:1,threadId:task.planThreadId,at:new Date().toISOString()});
  return {status:'awaiting_approval',route:'standard',delivery,workflow,planThreadId:null};
}
