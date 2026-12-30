// Only the controller chooses the participants and the read-only responder.
// The model can name a peer, never a workspace, a tool or a new assignment.
export const briefKeys = ['boundary','needs','handoff','guidance'];
export const issues = ['none','input','boundary','capability','scope'];

export function nodeBrief(node) {
  const brief={};
  for (const key of briefKeys) {
    const value=node[key];
    if (value===undefined) continue;
    if (typeof value!=='string' || value.length>1000) throw new Error('节点的职责、输入、交接和指导各限 1000 字。');
    if (value.trim()) brief[key]=value.trim();
  }
  return brief;
}

// Project only the assignment. Drafts, thread contents and other nodes' role
// instructions stay out of the directory shown to the requester.
export function participant(node) {
  const {id,owner,kind,goal,steps,moduleId,modules}=node;
  return {id,owner,kind,goal,steps,moduleId,modules,...nodeBrief(node)};
}

export function pendingQuestion(result) {
  return Boolean(result.needsLead || result.ask || (result.issue && result.issue!=='none'));
}

// An input question addressed to a peer is still part of the writer's turn.
export function explicitReturn(result) {
  return Boolean(result.needsLead || (result.issue && result.issue!=='none' &&
    (result.issue!=='input' || !result.ask)));
}

export function implementationNodes(rows,plan,moduleId='',owner='实施负责人') {
  if (!rows.length) rows=[{owner,moduleId,steps:[...plan.steps.keys()]}];
  return rows.map((row,index)=>participant({...row,id:'write-'+(index+1)}));
}

export function requireResolution(result, node, writerReturned=false) {
  if (!result.needsLead) return;
  const {id,owner,moduleId,steps}=node;
  throw Object.assign(new Error(result.summary),{needsLead:true,problem:{id,owner,moduleId,steps,issue:result.issue},
    ...(writerReturned ? {writerReturned:true} : {})});
}

export function logExchange(task, exchange) {
  // Each requester has one question per attempt. An escalation after rereading
  // the response updates that same entry, including for parallel module writers.
  const log=task.lead.exchanges ??= [];
  const prior=log.findLast(e=>e.attempt===task.attempt && e.from.id===exchange.from.id &&
    e.from.moduleId===exchange.from.moduleId);
  if (prior) Object.assign(prior,exchange);
  else log.push({...exchange,attempt:task.attempt,at:new Date().toISOString()});
}

const identity = ({id,owner,moduleId})=>({id,owner,moduleId});
function escalate(result, prefix='') {
  const issue=issues.includes(result.issue) && result.issue!=='none' ? result.issue : result.ask ? 'input' : undefined;
  return {needsLead:true,issue,summary:(prefix+result.summary).slice(0,4000)};
}

// Each node may make one targeted inquiry. A responder never waits for the
// other worker or recurses. The original node decides whether the answer helps.
export async function coordinate({self,peers,reply,onExchange,signal}, perform) {
  const directory=peers.map(({guidance,...visible})=>visible);
  async function run(exchange) {
    signal?.throwIfAborted();
    const result=await perform({self,peers:directory,exchange});
    signal?.throwIfAborted();
    if (typeof result?.summary!=='string' || !result.summary.trim()) throw new Error('缺少工作结论。');
    return result;
  }
  const first=await run();
  if (!pendingQuestion(first)) return first;
  if (explicitReturn(first)) return escalate(first);
  const peer=peers.find(p=>p.id===first.ask && p.id!==self.id);
  if (!peer || !reply || first.summary.length>2000) return escalate(first,'无法在本轮直接核实，请主 Agent 协调。');
  const question=first.summary;
  const answer=await reply(peer,question,identity(self));
  signal?.throwIfAborted();
  if (typeof answer?.summary!=='string' || !answer.summary.trim()) throw new Error('协作者未提供答复。');
  const exchange={from:identity(self),to:identity(peer),question,answer:answer.summary.slice(0,4000)};
  const unresolved=pendingQuestion(answer) || answer.summary.length>4000;
  onExchange?.({...exchange,escalated:unresolved});
  if (unresolved) return escalate(answer,question+'\n'+peer.owner+' 未能确认，');
  const last=await run(exchange);
  if (!pendingQuestion(last)) return last;
  onExchange?.({...exchange,escalated:true});
  return escalate(last,first.summary+'\n已请 '+peer.owner+' 核对，仍待解决。');
}
