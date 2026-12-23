// Only the controller records results. The planner can propose observations, never verdicts.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getHandoffPlan } from '../src/app/optional.mjs';
import { approval, seal, afterCandidate as assess } from '../src/core/acceptance.mjs';
export { approval, seal, acceptPlan } from '../src/core/acceptance.mjs';
export const afterCandidate = (task,candidate) => assess(task,candidate,Boolean(task.androidHandoff));

const labels = {prepare:'离线样本处理',restore:'冷启动恢复',playback:'两项实际播放',resultOrigin:'结果来源标记'};
const invalid = message => { throw Object.assign(new Error(message),{status:400}); };
const item = (id,title,method,extra={}) => ({id,title,method,independent:method!=='self',version:1,status:'pending',...extra});
const now = () => new Date().toISOString();
const bounded = (text,max=240) => typeof text === 'string' && text.trim() && text.trim().length<=max;
export const frameTitle = '首跑和冷启动均显示报告计算的平均每帧耗时，四舍五入到 0.01 ms';
export const frameDigest = createHash('sha256').update(readFileSync(new URL('./frame-average.mjs',import.meta.url))).digest('hex');
export const frameCheck = () => item('frame-average',frameTitle,'frame-average',{checkerDigest:frameDigest});
export function acceptancePrompt(task) {
  const {items,plan}=task.delivery;
  return '验收约束 '+JSON.stringify({plan:plan?.ref,items:items.map(({id,title,method})=>({id,title,method}))})+
    '。按已列条件安排自测。独立观察由 QA 负责，缺计划时标明待验收。';
}
export function capabilities(task) {
  const pilot = task.androidHandoff?.projectId;
  const plan = pilot ? getHandoffPlan(task.androidHandoff.qaPlan?.id) : null;
  return {
    project:pilot || task.projectSource?.id || task.project,baseline:task.baseline,
    routes:['quick','standard'],tools:['Codex','Git','Docspace','OpenPencil',...(pilot?['Android','TestManager','Pixel 5']:[])],
    plan:plan ? {id:plan.id,ref:plan.planRef,digest:plan.workbenchDigest,
      cases:['prepare','restore','playback',...(plan.id==='aec-result-origin'?['resultOrigin']:[])]} : null,
  };
}

function addFrame(items) {
  if (!items.some(i=>i.method==='frame-average')) items.push(frameCheck());
}
function addDevice(items,title) {
  if (!bounded(title)) invalid('独立验收项需说明可观察的预期，最多 240 字。');
  if (!items.some(i=>i.title===title.trim() && i.method==='device'))
    items.push(item('device-'+(items.filter(i=>i.method==='device').length+1),title.trim(),'device'));
}

export function contractFor(task,input={},tools) {
  const caps = capabilities(task);
  const request = {title:task.title,description:task.description};
  const text = request.title + '\n' + request.description;
  const items = [item('source','已确认方案的开发自测','self')];
  for (const id of caps.plan?.cases || []) items.push(item(id,labels[id],'native'));
  if (input.requireIndependentQA !== undefined && typeof input.requireIndependentQA !== 'boolean')
    invalid('独立验收要求需为布尔值。');
  if (input.deviceChecks !== undefined && (!Array.isArray(input.deviceChecks) || input.deviceChecks.length>12))
    invalid('最多可补充 12 项独立验收。');
  for (const title of input.deviceChecks || []) addDevice(items,title);
  // Known extra checks are a lower bound, including on a manually selected route.
  if ((caps.plan || /\bAEC\b/i.test(text)) && /(?:每帧.{0,12}(?:耗时|用时|ms)|(?:耗时|用时).{0,10}每帧|(?:average|mean).{0,25}(?:per.frame|frame time))/i.test(text)) addFrame(items);
  if (!caps.plan && !items.some(i=>i.independent) && (input.requireIndependentQA ||
      /(?:必须|需要|要求|需|使用|通过|在|独立)\s*(?:Android\s*)?真机|(?:^|[，。\s])真机(?:验收|复验|验证)|独立\s*QA\s*(?:验收|复验)/i.test(text)))
    addDevice(items,'按需求完成独立真机验收');
  return routeContract({version:1,request,requestedRoute:task.route,items,approvals:[],history:[],plan:caps.plan,
    tools:tools ?? caps.tools},task.route,task.route==='auto'?'等待主 Agent 核对范围和验收条件':'发布时指定流程');
}

export function routeContract(contract,route,reason) {
  const standard = route==='standard';
  const modules = ['Codex','Git',...(standard?[contract.tools.includes('Markdown')?'Markdown':'Docspace','OpenPencil']:[]),...(contract.plan?['Android','Docspace','TestManager','Pixel 5']:[])];
  const confirmations = standard ? ['组队','产品需求','设计','技术方案'] : ['技术方案与验收项'];
  return seal({...contract,route,reason,modules:[...new Set(modules)],confirmations});
}

export function withProposal(task,decision) {
  if (!['quick','standard'].includes(decision?.route) || !bounded(decision.reason,500) ||
      !Array.isArray(decision.observations) || decision.observations.length>12)
    invalid('主 Agent 返回的路线或验收项无效。');
  const contract = structuredClone(task.delivery);
  if (decision.modules && (!Array.isArray(decision.modules) || decision.modules.some(m=>!contract.tools.includes(m))))
    invalid('主 Agent 选择了工作台未提供的工具。');
  if (decision.route==='standard' && (!contract.tools.includes('OpenPencil') || !['Docspace','Markdown'].some(m=>contract.tools.includes(m))))
    invalid('标准功能需要文档后端和 OpenPencil，请恢复缺失工具后重试。');
  for (const obs of decision.observations) {
    if (!bounded(obs?.title) || !['self','device','frame-average'].includes(obs.method)) invalid('主 Agent 的观察方式无效。');
    if (obs.method==='device') addDevice(contract.items,obs.title);
    if (obs.method==='frame-average') addFrame(contract.items);
    if (obs.method==='self') {
      if (decision.route!=='quick' || !Number.isInteger(obs.testIndex) || obs.testIndex<0 || !decision.tests?.[obs.testIndex])
        invalid('验收项没有对应的自测命令。');
      contract.items.push(item('check-'+contract.items.length,obs.title.trim(),'self',{testIndex:obs.testIndex}));
    }
  }
  if (contract.items.some(i=>i.testIndex!==undefined)) contract.items=contract.items.filter(i=>i.id!=='source');
  const selected=routeContract(contract,decision.route,decision.reason.trim());
  if (decision.modules?.some(m=>!selected.modules.includes(m))) invalid('提议的工具不属于所选执行流程。');
  return selected;
}

export function packageChecks(delivery,plan) {
  if (!delivery || !plan.packages?.length || !plan.packages.every(p=>p.id && p.tests?.length && p.acceptance?.length)) return delivery;
  const checks=plan.packages.flatMap(p=>p.acceptance.map((title,index)=>{
    const testIndexes=p.tests.map(cmd=>plan.tests.indexOf(cmd));
    if (testIndexes.includes(-1)) invalid('标准工作包没有对应的自测。');
    return item('part-'+p.id+'-'+(index+1),title,'self',{testIndexes});
  }));
  return seal({...delivery,items:[...checks,...delivery.items.filter(i=>i.independent)]});
}

export function reviseObservation(task,{version,id,title,method,actor}) {
  const d=task.delivery;
  if (!d || d.version!==version || !task.candidate || !['delivered','pending_acceptance','blocked'].includes(task.status) ||
      task.androidHandoff && !['passed','defect'].includes(task.androidHandoff.stage))
    throw Object.assign(new Error('请在当前候选完成运行后核对最新验收版本。'),{status:409});
  const old=d.items.find(i=>i.id===id);
  if (id && (!old || old.method!=='device')) invalid('已固定的计划和自测不能降级，只能补充独立观察。');
  const items=structuredClone(d.items);
  if (old) {
    if (method!=='device' || !bounded(title) || old.title===title.trim()) invalid('请修改需要重验的独立观察。');
    items[items.findIndex(i=>i.id===id)]={...item(id,title.trim(),'device'),version:old.version+1};
  } else if (method==='frame-average' && d.plan?.id==='aec-result-origin') addFrame(items);
  else if (method==='device') addDevice(items,title);
  else invalid('请选择可用的独立观察。');
  if (!old && items.length===d.items.length) invalid('此验收项已经存在。');
  if (items.length>32) invalid('单项任务最多 32 个验收项。');
  const changed=old ? items.find(i=>i.id===id) : items.at(-1);
  changed.commit=task.candidate.commit;
  const event={...approval(actor,'acceptance',version+1),itemId:changed.id,priorDigest:d.digest,previous:old || null};
  const next=seal({...d,version:version+1,items,history:[...d.history,event]});
  next.approvals=[...d.approvals,{...approval(actor,'acceptance',next.version,event.at),digest:next.digest}];
  return next;
}

export function summary(d) {
  const passed = d.items.filter(i=>i.status==='passed').length;
  const failed = d.items.filter(i=>i.status==='failed');
  const gaps = d.items.filter(i=>i.status!=='passed' && (i.method==='device' || i.method==='frame-average' && d.plan?.id!=='aec-result-origin'));
  return {passed,total:d.items.length,failed:failed.length,gaps:gaps.map(i=>i.title)};
}
