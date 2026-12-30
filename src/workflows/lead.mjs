// Only newly issued automatic tasks have this record. Keep mutable staffing outside approvals.
import { createHash } from 'node:crypto';
import { approval, seal } from '../core/acceptance.mjs';
import { coordinate, logExchange, nodeBrief, participant } from '../core/coordination.mjs';
import { automaticQuick, automaticQuickRoute, checkRecoveryProgress, checkRecoveryRoute, chooseRecovery, quickAttemptHistory,
  RecoveryChoiceError, supersedeRecovery } from '../core/recovery.mjs';
import { resolveProposal } from '../../delivery/routing.mjs';
import { readRequirement } from '../../p2/docspace.mjs';
import { readDesignAsset } from '../../p2/design.mjs';

const now = () => new Date().toISOString();
const valid = (s,n=4000) => typeof s === 'string' && s.trim() && s.length<=n;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ready = job => job.state==='done';
const readRoles = ['inspect','product','design'];
export function newLead(multi=false) {
  return {revision:1, pending:multi ? null : 'decide', work:[], history:[], assignments:[], review:false};
}
function record(lead,kind,summary,more={}) {
  lead.revision++;
  lead.history.push({kind,summary,at:now(),...more});
}
function checkProgress(lead,key,problem) {
  const seen = lead.seen ??= [];
  if (seen.includes(key)) throw new Error('相同问题或安排未取得进展，请补充情况后再交回主 Agent。');
  // Changing the wording of guidance must not buy unlimited automatic retries.
  if (problem) {
    const marker='retry-'+hash(problem);
    if (seen.filter(entry=>entry===marker).length>=3) throw new Error('同一问题已多次调整仍未解决，请补充情况后再交回主 Agent。');
    seen.push(marker);
  }
  seen.push(key);
}

export function leadReturn(task,summary,source='execution',problem) {
  const lead = task.lead;
  const quick=automaticQuickRoute(task);
  const blocked=task.multi?.lines.filter(l=>l.state==='blocked' && l.needsLead) || [];
  const problems=problem ? [problem] : source==='execution' ? blocked.map(l=>l.problem || {moduleId:l.moduleId,owner:l.owner}) : [];
  if (source==='user') {
    supersedeRecovery(task);
    lead.seen=[];
  } else if (source!=='retry') {
    const lines=blocked.map(l=>[l.moduleId,l.problem?.steps,l.problem?.issue]);
    const subject=problem?.issue ? [problem.steps,problem.issue] : lines.length ? lines : summary;
    try {
      if (source==='execution') checkRecoveryProgress(task);
      checkProgress(lead,hash([source,summary,task.plan?.steps,lead.assignments,problem,lines]),
        source==='execution' && [source,task.planVersion,subject]);
    } catch (error) {
      const run=lead.history.at(-1)?.recovery;
      // An explicit writer handoff has a null run error until a host guard blocks it.
      if (!quick || source!=='execution' || run?.error!==null || run.attempt!==task.attempt) throw error;
      run.error=error.message;
      record(lead,source,summary,{attempt:task.attempt,problems,error:run.error});
      return {lead,status:'blocked',error:run.error};
    }
  }
  if (task.multi?.mode!=='auto') {
    lead.resume ??= {status:task.status==='awaiting_approval' && !lead.pending ? 'awaiting_approval':'queued',
      phase:task.multi?.phase};
  }
  for (const job of lead.work) {
    if (['queued','running','blocked','review'].includes(job.state)) job.state='superseded';
  }
  const changes=quick ? {previousAttempts:quickAttemptHistory(task),worktree:null,implementationThreadId:null,
    failureTests:[],rejectedRecoveryAttempt:undefined} : {};
  record(lead,source,summary,{attempt:task.attempt,worktree:(quick && source==='user') || task.androidHandoff ? undefined : task.worktree,
    ...(problems.length ? {problems} : {})});
  lead.pending='decide';
  return {...changes,lead,status:'queued',error:null,executionStop:null};
}

export function inputPins(lead,ids) {
  if (!Array.isArray(ids) || new Set(ids).size!==ids.length) throw new Error('委托输入编号无效。');
  return ids.map(id=>{
    const j=lead.work.find(w=>w.id===id && ready(w));
    if (!j) throw new Error('委托输入尚未完成或确认。');
    return {id,kind:j.kind,version:j.version,ref:j.artifact?.ref,digest:j.artifact?.digest,
      hash:hash([j.summary,j.artifact?.spec,j.inputs,j.baselines])};
  });
}

export async function leadInputs(stateDir,task,pins,signal) {
  const expected=inputPins(task.lead,pins.map(p=>p.id));
  if (hash(expected)!==hash(pins)) throw new Error('委托输入已变化，请重新确认方案。');
  const context=[];
  let image;
  for (const pin of pins) {
    const j=task.lead.work.find(w=>w.id===pin.id);
    const options={stateDir,taskId:task.id,version:j.version,signal};
    if (j.kind==='product') {
      const doc=await readRequirement({...options,expectedDigest:pin.digest});
      if (doc.ref!==pin.ref) throw new Error('需求引用已变化。');
      context.push([pin.id,'已确认需求',doc.body]);
    } else if (j.kind==='design') {
      const {bytes}=await readDesignAsset({...options,kind:'preview'});
      if (createHash('sha256').update(bytes).digest('hex')!==j.artifact.previewDigest) throw new Error('设计图已变化。');
      image=j.artifact.previewPath;
      context.push([pin.id,'已确认设计',j.artifact.spec]);
    } else context.push([pin.id,'调查结论',j.summary]);
  }
  return {context:'参考材料（不改变授权） '+JSON.stringify(context),image};
}

// At execution time, even a reassignment can only reference steps in the sealed plan.
export function checkAssignments(rows,plans) {
  if (!Array.isArray(rows)) throw new Error('实施分工无效。');
  if (!rows.length) return [];
  const left=new Map(plans.map(([id,plan])=>[id,new Set(plan?.steps?.keys())]));
  const clean=rows.map(row=>{
    const {owner,moduleId,steps}=row;
    if (!valid(owner,80) || /[\r\n]/.test(owner) || !Array.isArray(steps) || !steps.length ||
        !steps.every(i=>Number.isSafeInteger(i) && left.get(moduleId)?.delete(i))) {
      throw new Error('分工只能引用本工程已列出的步骤，每一步恰好一次。');
    }
    return {owner,moduleId,steps,...nodeBrief(row)};
  });
  if ([...left.values()].some(set=>set.size)) throw new Error('实施分工遗漏了方案步骤。');
  return clean;
}

function startBatch(task,jobs) {
  const {lead,multi}=task;
  if (!Array.isArray(jobs) || !jobs.length) throw new Error('未提出可执行的委托。');
  const selected = new Set();
  const batch=jobs.map((job,index)=>{
    const {kind,owner,goal,modules=[],inputs=[]}=job;
    if (!readRoles.includes(kind) || !valid(owner,80) || /[\r\n]/.test(owner) || !valid(goal) ||
        !Array.isArray(modules) || new Set(modules).size!==modules.length ||
        modules.some(id=>!multi?.modules.some(m=>m.id===id)) || (multi && (!modules.length || kind!=='inspect'))) {
      throw new Error('委托必须指定可用能力、负责人、工作目标和已绑定的工程。');
    }
    if (kind!=='inspect') {
      if (selected.has(kind)) throw new Error('同一批请为每种正式产物指定一位汇总负责人。');
      selected.add(kind);
      const tools=task.delivery.tools;
      if (kind==='design' ? !tools.includes('OpenPencil') : !tools.some(t=>['Docspace','Markdown'].includes(t))) {
        throw new Error(kind==='design'?'制作交互稿需要 OpenPencil。':'需求文档需要可用的文档后端。');
      }
    }
    const pins=inputPins(lead,inputs);
    const baselines=multi ? modules.map(id=>[id,multi.modules.find(m=>m.id===id).baseline]) : [['',task.baseline]];
    return {id:'w'+(lead.work.length+index+1),batch:lead.revision,kind,owner,goal,modules,inputs,pins,baselines,...nodeBrief(job),
      version:1+lead.work.filter(w=>w.kind===kind).reduce((v,w)=>Math.max(v,w.version),0),state:'queued'};
  });
  const goalKey=j=>hash([j.kind,j.goal,j.modules,j.inputs]);
  const returned=new Set(lead.work.filter(j=>j.state==='returned').map(goalKey));
  const retries=batch.map(goalKey).filter(key=>returned.has(key));
  checkProgress(lead,hash(batch.map(j=>[goalKey(j),j.owner,nodeBrief(j)])),retries.length && ['delegate',retries]);
  lead.work.push(...batch);
  lead.pending='batch';
}

// A prior node is reachable only through a fixed input. Live siblings answer
// from their own pinned context, never from an unconfirmed draft.
export function workPeers(task,pins,job) {
  const ids=new Set(pins.map(pin=>pin.id));
  return task.lead.work.filter(w=>w.id!==job?.id && (
    (ready(w) && ids.has(w.id)) ||
    (job?.batch && w.batch===job.batch && w.state!=='superseded')
  )).map(participant);
}

export function workQuestion(task,pins,peer,question,from,signal) {
  const job=task.lead.work.find(j=>j.id===peer.id);
  const fixed=pins.find(pin=>pin.id===peer.id);
  return {task,workspace:task.workspace,baseline:task.baseline,signal,peer,question,from,
    job:fixed ? {...job,pins:[fixed]} : job};
}

function quickProposal(task,decision) {
  const {lead}=task;
  const previous=task.plan;
  if (decision.inputs!==undefined && !Array.isArray(decision.inputs)) throw new Error('方案输入必须为工作编号列表。');
  if (previous) {
    const d=task.delivery;
    // Old test indexes belong to the previous command list. Preserve independent evidence requirements.
    task.delivery={...d,version:d.version+1,history:[...d.history,{at:now(),stage:'plan',plan:previous,
      version:task.planVersion,items:d.items,digest:d.digest}],
      items:[{id:'source',title:'已确认方案的开发自测',method:'self',independent:false,version:1,status:'pending'},
        ...d.items.filter(i=>i.independent)]};
  }
  const result=resolveProposal(task,decision);
  const updates=lead.history.filter(h=>h.kind==='user').map(h=>h.summary);
  if (updates.length) result.plan.updates=updates;
  const ids=new Set(decision.inputs || []);
  // A confirmed deliverable always accompanies the plan until superseded by another confirmed version.
  const artifacts=['product','design'].map(kind=>lead.work.findLast(j=>j.kind===kind && ready(j))).filter(Boolean);
  for (const artifact of artifacts) ids.add(artifact.id);
  const pins=inputPins(lead,[...ids]);
  if (pins.length) result.plan.inputs=pins;
  if (artifacts.length) {
    const d=result.delivery;
    const tools=artifacts.map(j=>j.kind==='design'?'OpenPencil':j.artifact.tool || d.tools.find(t=>['Markdown','Docspace'].includes(t)));
    result.delivery=seal({...d,modules:[...new Set([...d.modules,...tools])],
      confirmations:[...artifacts.map(j=>j.kind==='design'?'交互设计':'产品需求'),'技术方案与验收项']});
  }
  lead.assignments=checkAssignments(decision.assignments ?? [],[['',result.plan]]);
  lead.review=decision.review===true;
  lead.pending=null;
  lead.resume=null;
  return {...result,lead,approvedVersion:null,approvedAt:null,error:null,failureTests:[],worktree:null};
}

export function applyLeadDecision(task,d) {
  const {lead,multi}=task;
  if (!valid(d?.summary,32000)) throw new Error('主 Agent 未提供有效结论。');
  checkRecoveryRoute(d);
  const route=d.route;
  if (route==='standard' && !multi && !lead.history.length) {
    // Backward-compatible first-turn response from an older executor.
    return {...resolveProposal(task,d),lead:undefined};
  }
  record(lead,route,d.summary,{reason:d.reason,threadId:task.planThreadId});
  if (route==='answer') {
    lead.pending='answer';
    return {lead,status:'answered',error:null};
  }
  if (route==='delegate') {
    startBatch(task,d.jobs);
    return {lead,status:'queued',error:null};
  }
  if (route==='quick' && !multi) {
    const proposal=quickProposal(task,d);
    lead.history.at(-1).assignments=lead.assignments;
    return proposal;
  }
  if (route==='revise' && multi?.mode==='build') {
    if (multi.phase==='team_review') {
      multi.history.push({kind:'lead_revision',at:now(),proposal:multi.proposal});
      Object.assign(multi,{next:'plan',phase:'planning',proposal:null,lines:[]});
      Object.assign(lead,{pending:null,resume:null,assignments:[]});
      return {lead,multi,status:'queued',plan:null,approvedVersion:null,approvedAt:null,error:null};
    }
    const ids=d.modules;
    if (!Array.isArray(ids) || !ids.length || !ids.every(id=>multi.lines.some(l=>l.moduleId===id)) ||
        !multi.history.some(h=>h.kind==='approved' && h.phase==='team_review')) throw new Error('请选择已确认组队中的待修订工程。');
    checkProgress(lead,hash([route,ids,d.summary]));
    multi.history.push({kind:'lead_revision',at:now(),affected:ids,lines:structuredClone(multi.lines),qa:multi.qa,review:multi.review});
    for (const line of multi.lines.filter(l=>ids.includes(l.moduleId))) {
      Object.assign(line,{state:'pending',candidate:null,plan:null,assignments:[],error:null,
        revisionNote:d.summary,planThreadId:null,implementationThreadId:null});
    }
    Object.assign(multi,{next:'plan',phase:'planning',qa:null,manifest:null,review:null,presentation:null,compatibility:null});
    Object.assign(lead,{pending:null,resume:null,assignments:[]});
    return {lead,multi,status:'queued',plan:null,approvedVersion:null,approvedAt:null,error:null};
  }
  if (route!=='resume' || !lead.resume || (!multi && !task.plan)) throw new Error('没有可恢复的方案，请重新规划。');
  if (!multi) {
    const ids=(task.plan.inputs || []).map(pin=>pin.id);
    if (lead.work.some(j=>ready(j) && j.kind!=='inspect' && !ids.includes(j.id)))
      throw new Error('已确认的产物有变化，请重新提交方案。');
    inputPins(lead,ids);
  }
  const plans=multi ? multi.lines.filter(l=>l.plan && !l.candidate).map(l=>[l.moduleId,l.plan]) : [['',task.plan]];
  if (d.assignments?.length) {
    lead.assignments=checkAssignments(d.assignments,plans);
    lead.history.at(-1).assignments=lead.assignments;
  }
  if (d.review===true) lead.review=true;
  if (d.reuse!=null) lead.history.at(-1).recovery=chooseRecovery(task,d.reuse);
  const {status,phase}=lead.resume;
  if (multi && phase) multi.phase=phase;
  Object.assign(lead,{pending:null,resume:null});
  return {lead,status:!multi && task.approvedVersion===null ? 'awaiting_approval' : status,error:null,failureTests:[]};
}

function afterBatch(task) {
  const {lead}=task;
  const failed=lead.work.filter(j=>j.state==='blocked');
  if (failed.length) return {status:'blocked',error:failed.map(j=>j.error).join('\n')};
  if (lead.work.some(j=>j.state==='review')) {
    lead.pending='review';
    return {status:'awaiting_approval'};
  }
  lead.pending=task.multi?.mode==='auto' ? null : 'decide';
  return {status:'queued',error:null};
}

export function createLeadFlow({get,save,schedule,executor,stopSignal,runTimeoutMs,discoverTools,RequestError,control}) {
  const active=new Map();
  const conflict = message=>{throw new RequestError(409,message);};
  function current(id,revision) {
    const task=get(id);
    if (!task.lead || task.lead.revision!==revision || task.status==='delivered' ||
        task.candidate || task.candidateCheckpoint || (task.multi?.phase==='integration' && !task.lead.pending)) conflict('任务已更新或已进入固定候选交接，请刷新。');
    return task;
  }
  // A superseded SDK call may still return. Its async scope may no longer write to SQLite.
  async function run(task,action) {
    const cancel=new AbortController();
    active.set(task.id,cancel);
    try {await control.run(action,cancel.signal);}
    catch (error) {if (!cancel.signal.aborted) throw error;}
    finally {active.delete(task.id);}
  }
  async function batch(task,signal) {
    const pending=task.lead.work.filter(j=>['queued','running','blocked'].includes(j.state));
    for (const job of pending) {
      if (!readRoles.includes(job.kind)) throw new Error('该委托无法执行只读工作。');
      if (job.state!=='queued') job.version++;
      Object.assign(job,{state:'running',threadId:null,error:null});
    }
    save(task,{});
    const patch=(id,changes)=>{
      const latest=get(task.id);
      const job=latest.lead.work.find(w=>w.id===id);
      if (job?.state!=='running') return;
      Object.assign(job,changes);
      save(latest,{});
    };
    const results=await Promise.allSettled(pending.map(async job=>{
      try {
        const result=await coordinate({
          self:participant(job),peers:workPeers(task,job.pins,job),signal,
          reply:executor.clarify && ((...args)=>executor.clarify(workQuestion(task,job.pins,...args,signal))),
          onExchange:exchange=>{
            const latest=get(task.id);
            logExchange(latest,exchange);
            save(latest,{});
          },
        }, discussion=>executor[job.kind]({task,workspace:task.workspace,baseline:task.baseline,
          job,version:job.version,signal,discussion,onThread:threadId=>patch(job.id,{threadId})}));
        signal.throwIfAborted();
        if (!valid(result?.summary,32000)) throw new Error('缺少工作结论。');
        if (result.needsLead) patch(job.id,{state:'returned',summary:result.summary,issue:result.issue});
        else if (job.kind==='inspect') patch(job.id,{state:'done',summary:result.summary});
        else {
          if (!result.ref || !result.digest || result.version!==job.version || (job.kind==='design' && !result.parts?.length))
            throw new Error('产物缺少有效的固定版本或设计分区。');
          patch(job.id,{state:'review',artifact:result,summary:result.summary});
        }
      } catch(e) { patch(job.id,{state:'blocked',error:e.message}); }
    }));
    const rejected=results.find(r=>r.status==='rejected');
    if (rejected) throw rejected.reason;
    const latest=get(task.id);
    save(latest,afterBatch(latest));
  }
  async function execute(queued) {
    const changes=automaticQuickRoute(queued) ? {planThreadId:null,implementationThreadId:null,worktree:null,failureTests:[]} : {};
    let task=save(queued,{...changes,status:'planning',attempt:queued.attempt+1,error:null});
    const signal=AbortSignal.any([stopSignal(),AbortSignal.timeout(runTimeoutMs)]);
    try {
      if (task.lead.pending==='batch') return await batch(task,signal);
      if (task.lead.pending!=='decide') throw new Error('等待用户继续当前任务。');
      if (discoverTools && !task.multi) {
        const tools=await discoverTools(task);
        signal.throwIfAborted();
        task=save(task,{delivery:{...task.delivery,tools}});
      }
      const decision=await executor.plan({task,workspace:task.workspace,baseline:task.baseline,leadTurn:true,signal,
        onThread:planThreadId=>{signal.throwIfAborted();task=save(task,{planThreadId});}});
      signal.throwIfAborted();
      save(task,applyLeadDecision(task,decision));
    } catch(error) {
      const latest=get(task.id);
      const rejected=automaticQuick(latest) && error instanceof RecoveryChoiceError;
      save(latest,{status:'blocked',error:String(error.message || error),
        ...(rejected ? {rejectedRecoveryAttempt:latest.attempt} : {})});
    }
  }
  function replan(id,{revision,note}) {
    const task=current(id,revision);
    if (!valid(note)) throw new RequestError(400,'请补充情况，最多 4000 字。');
    const changes=leadReturn(task,note.trim(),'user');
    if (task.multi?.mode==='auto') task.lead.pending=null;
    for (const line of task.multi?.lines || []) {
      if (['planning','implementing'].includes(line.state)) line.state=line.plan?'planned':'pending';
    }
    const saved=save(task,changes);
    active.get(id)?.abort();
    schedule();
    return saved;
  }
  function confirm(id,{revision,jobId,actor}) {
    const task=current(id,revision);
    const job=task.lead.work.find(j=>j.id===jobId);
    if (task.lead.pending!=='review' || task.status!=='awaiting_approval' || job?.state!=='review') conflict('该产物无法确认。');
    const pin={...approval(actor,job.kind,job.version),digest:job.artifact.digest,jobId};
    task.delivery.approvals.push(pin);
    job.approval=pin;
    job.state='done';
    const obsolete=new Set();
    // Inputs can only point to earlier work. A sibling still awaiting review may pin an old version too.
    for (const prior of task.lead.work) {
      if (prior===job || (!ready(prior) && prior.state!=='review')) continue;
      if (prior.kind===job.kind || prior.inputs.some(input=>obsolete.has(input))) {
        prior.state='superseded';
        obsolete.add(prior.id);
      }
    }
    record(task.lead,'confirmed',job.owner+' · '+job.summary,{jobId});
    const saved=save(task,afterBatch(task));
    schedule();
    return saved;
  }
  return {execute,run,replan,confirm};
}
