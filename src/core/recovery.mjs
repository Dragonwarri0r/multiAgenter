import { createHash } from 'node:crypto';
import { assertApproved } from './acceptance.mjs';
import { implementationNodes } from './coordination.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const limit=3;
export class RecoveryChoiceError extends Error {}
const invalid=()=>new RecoveryChoiceError('复用选择与可用断点、连续分工或已确认输入不符。');

export function checkRecoveryRoute({route,reuse}) {
  if (reuse!=null && route!=='resume') throw new RecoveryChoiceError('只有恢复原方案时可以选择断点。');
}

export function automaticSingleRepo(task) {
  return Boolean(task.lead && task.delivery?.requestedRoute==='auto' &&
    !task.workflow && !task.multi && !task.parentTaskId && !task.androidHandoff &&
    !task.candidate && !task.candidateCheckpoint);
}

export function automaticQuickRoute(task) {
  return task.route==='quick' && automaticSingleRepo(task);
}

export function automaticQuick(task) {
  return automaticQuickRoute(task) && task.approvedVersion!=null;
}

// A stop may persist the task before the failure callback copies the completed
// checks. Merge only evidence from the same attempt, before clearing its fields.
export function quickAttemptHistory(task) {
  const {attempt,worktree,implementationThreadId,planThreadId,failureTests,updatedAt}=task;
  const previous=task.previousAttempts ?? [];
  if (task.executionStop?.previousStatus==='queued') return previous;
  const index=previous.findIndex(item=>item.attempt===attempt);
  const saved=previous[index];
  const run=task.lead.history.findLast(item=>item.recovery?.attempt===attempt)?.recovery;
  const tests=[saved?.tests,failureTests,run?.tests].reduce((best,list)=>list?.length>best.length ? list : best,[]);
  // The handoff has no error unless a host guard blocks the attempt.
  const failed=tests.some((test,i)=>test.passed!==true || test.command!==task.plan.tests[i]);
  const error=run?.error===null ? null : task.error ?? (failed ? run?.error : null);
  // A fully reused implementation can have no writer session. A finished
  // planning turn already has its session in the lead history.
  let threadId=null;
  if (run || worktree || saved?.worktree) threadId=implementationThreadId;
  else if (task.status==='planning' || task.status==='blocked') threadId=planThreadId;
  if (!saved && !(worktree || threadId || tests.length || error)) return previous;
  const entry={...saved,attempt,worktree:saved?.worktree ?? worktree,threadId:saved?.threadId ?? threadId ?? null,
    tests,error:saved?.error ?? error ?? null,endedAt:saved?.endedAt ?? updatedAt,
    ...(task.rejectedRecoveryAttempt===attempt ? {recoveryRejected:true} : {})};
  return saved ? previous.with(index,entry) : [...previous,entry];
}

export function previousRecoveryRejection(task) {
  if (!automaticQuick(task) || !task.lead.resume) return;
  const previous=task.previousAttempts?.at(-1);
  if (previous?.attempt===task.attempt-1 && previous.recoveryRejected===true)
    return {attempt:previous.attempt,reason:previous.error};
}

// Staffing can change between decisions. Only the selected prefix must keep its
// original ownership. User updates invalidate even a subsequent identical plan.
function scopeOf(task) {
  const {id,workspace,baseline,bootstrap,title,description,planVersion,plan,approvedVersion,
    approvedAt,delivery,lead,projectSource,experience}=task;
  const inputs=plan.inputs?.map(pin=>lead.work.find(job=>job.id===pin.id));
  return digest([id,workspace,baseline,bootstrap,title,description,projectSource,experience,
    lead.history.filter(h=>h.kind==='user'),planVersion,plan,approvedVersion,approvedAt,
    delivery.digest,delivery.approvals,inputs]);
}

const ownership=({id,owner,moduleId,steps})=>({id,owner,moduleId,steps});
export function checkpoint(scope,attempt,row,previous,tree,change,result) {
  const data={scope,attempt,previous,tree,change,...ownership(row),summary:result.summary,
    state:result.needsLead?'draft':'done',issue:result.issue || 'none'};
  return {key:'node-'+digest(data),...data};
}

function latest(task) {
  return task.lead.history.findLast(h=>h.recovery?.attempt || h.kind==='user' || h.kind==='quick')?.recovery;
}

function runs(task) {
  return task.lead.history.map(h=>h.recovery).filter(r=>r?.attempt);
}

// A user update invalidates the trees, but does not approve a new plan version.
function remaining(task) {
  return limit-runs(task).filter(r=>r.approvedVersion===task.approvedVersion && r.prefix.length).length;
}

// Only a valid leading sequence is selectable. A broken suffix does not
// invalidate an earlier, independently pinned tree.
function available(task) {
  const source=latest(task);
  if (!source || !['failed','interrupted'].includes(source.state) || source.scope!==scopeOf(task) ||
      source.attempt>task.attempt || !Array.isArray(source.nodes) || !Array.isArray(source.prefix)) return [];
  const rows=implementationNodes(task.lead.assignments,task.plan);
  const nodes=[];
  for (const node of source.nodes) {
    const row=rows[nodes.length];
    if (!node || !row) break;
    const {key,...data}=node;
    const inherited=nodes.length<source.prefix.length;
    if (key!=='node-'+digest(data) || node.scope!==source.scope ||
        (inherited ? key!==source.prefix[nodes.length] : node.attempt!==source.attempt) ||
        node.previous!==(nodes.at(-1)?.key ?? null) || !Number.isSafeInteger(node.attempt) ||
        node.attempt<(nodes.at(-1)?.attempt ?? 1) || node.attempt>source.attempt ||
        digest(ownership(row))!==digest(ownership(node)) || !['done','draft'].includes(node.state) ||
        typeof node.summary!=='string' || !node.summary.trim() || typeof node.tree!=='string' ||
        node.tree.length!==task.baseline.length || !/^[a-f0-9]+$/.test(node.tree)) break;
    nodes.push(node);
  }
  return nodes;
}

export function recoveryOptions(task) {
  if (!automaticQuick(task) || !task.lead.resume) return;
  const nodes=available(task);
  if (!nodes.length) return;
  const source=latest(task);
  return {attempt:source.attempt,remaining:remaining(task),review:task.lead.review,
    nodes:nodes.map(({key,id,owner,steps,state,summary,issue,change})=>({key,id,owner,steps,state,summary,issue,change})),
    tests:source.tests?.map(({command,passed,output})=>({command,passed,output:output?.slice(-2000)})),
    reviewResult:source.review,error:source.error};
}

function selectedNodes(task,selection) {
  const {prefix,acceptDraft}=selection;
  if (!Array.isArray(prefix)) throw invalid();
  const source=latest(task);
  const nodes=available(task).slice(0,prefix.length);
  if (!source || source.attempt!==selection.source || selection.scope!==scopeOf(task) ||
      source.requiresReview && !task.lead.review) throw invalid();
  if (prefix.length!==nodes.length || nodes.some((node,i)=>node.key!==prefix[i]))
    throw new RecoveryChoiceError('断点复用必须按顺序选择从首段开始的可用节点。');
  if (nodes.some(node=>node.state==='draft')!==acceptDraft) throw invalid();
  if (prefix.length && remaining(task)<=0)
    throw new RecoveryChoiceError('已达到本轮方案的断点复用上限。');
  return nodes;
}

// An absent field is the original resume contract: start from the baseline.
export function chooseRecovery(task,choice) {
  if (!automaticQuick(task) || !task.lead.resume || !choice || typeof choice!=='object' ||
      Object.keys(choice).some(k=>!['prefix','reason','acceptDraft'].includes(k)) ||
      !Array.isArray(choice.prefix) || typeof choice.reason!=='string' || !choice.reason.trim() ||
      choice.reason.length>1000 || typeof choice.acceptDraft!=='boolean') throw invalid();
  assertApproved(task);
  const selection={state:'pending',scope:scopeOf(task),source:latest(task)?.attempt,
    prefix:[...choice.prefix],reason:choice.reason.trim(),acceptDraft:choice.acceptDraft};
  selectedNodes(task,selection);
  return selection;
}

export function supersedeRecovery(task) {
  const run=task.lead.history.at(-1)?.recovery;
  if (['pending','running'].includes(run?.state)) run.state='superseded';
}

// Controller retry preserves the previous attempt number. It is a request for
// a new decision, never permission to replay a consumed selection.
export function retryDecision(task) {
  if (!automaticQuick(task) || task.previousAttempts?.at(-1)?.attempt!==task.attempt) return false;
  const run=latest(task);
  if (run?.attempt!==task.attempt) return false;
  if (run.state==='running') run.state='interrupted';
  return available(task).length>0;
}

export function beginRecovery(task,attempt) {
  if (!automaticQuick(task)) {
    if (task.lead?.history?.at(-1)?.recovery?.state==='pending') throw invalid();
    return;
  }
  const {history,review}=task.lead;
  let entry=history.at(-1);
  const pending=entry?.recovery;
  let nodes=[];
  if (pending?.state==='pending') {
    if (entry.kind!=='resume') throw invalid();
    nodes=selectedNodes(task,pending);
  } else if (!entry || pending) {
    entry={kind:'retry',summary:'从基线重新实施',at:new Date().toISOString()};
    history.push(entry);
  }
  const selection=pending?.state==='pending' ? pending : {prefix:[],scope:scopeOf(task)};
  // Publish the attempt and its running decision in the same task save.
  return entry.recovery={...selection,attempt,approvedVersion:task.approvedVersion,state:'running',requiresReview:review,nodes,tests:[]};
}

export function checkRecoveryProgress(task) {
  if (!automaticQuick(task)) return;
  const run=latest(task);
  if (run?.prefix.length && remaining(task)<0)
    throw new Error('本轮方案已多次交回，请核对现场后手动重试或补充情况。');
}
