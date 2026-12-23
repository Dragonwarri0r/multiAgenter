import { checkBootstrapTests } from '../contracts/repository-policy.mjs';
import { createHash } from 'node:crypto';

const invalid = message => { throw Object.assign(new Error(message),{status:400}); };
const now = () => new Date().toISOString();
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bounded = (text,max=240) => typeof text === 'string' && text.trim() && text.trim().length<=max;

export function approval(actor,stage,version,at=now()) {
  if (actor !== undefined && !bounded(actor,120)) invalid('确认人不能为空且最多 120 字。');
  return {actor:actor?.trim() || '工作台操作者',stage,version,at};
}
export function seal(contract) {
  const {version,request,route,modules,plan,items} = contract;
  const definitions = items.map(({id,title,method,independent,version,testIndex,testIndexes,checkerDigest})=>
    ({id,title,method,independent,version,testIndex,testIndexes,checkerDigest}));
  return {...contract,digest:sha({version,request,route,modules,plan,definitions})};
}
function planDigest({id,workspace,baseline,planVersion,plan,route,bootstrap}) {
  return sha({id,workspace,baseline,planVersion,route,plan,bootstrap});
}

export function acceptPlan(task,actor,at) {
  if (task.bootstrap) {
    try { checkBootstrapTests(task.plan?.tests); } catch (error) { invalid(error.message); }
  }
  if (!task.delivery) return undefined;
  const d = task.delivery;
  if (d.digest!==seal(d).digest) invalid('验收项与当前提案不一致。');
  const decision = {...approval(actor,'plan',task.planVersion,at),digest:d.digest,planDigest:planDigest(task)};
  return {...d,approvals:[...d.approvals,decision]};
}

export function assertApproved(task) {
  if (task.bootstrap) checkBootstrapTests(task.plan?.tests);
  if (!task.plan || !Number.isSafeInteger(task.approvedVersion) || task.approvedVersion!==task.planVersion)
    throw new Error('已确认版本与当前方案不一致。');
  const d = task.delivery;
  if (!d) return; // Pre-contract records retain their original version check.
  const approved = d.approvals.at(-1);
  if (d.digest!==seal(d).digest || approved?.stage!=='plan' || approved.digest!==d.digest ||
      approved.version!==task.approvedVersion) throw new Error('本轮验收项尚未确认或已更新。');
  // Records created before this field existed must not acquire a synthetic approval.
  if (Object.hasOwn(approved,'planDigest') && approved.planDigest!==planDigest(task))
    throw new Error('工程基线、方案或自测命令与确认时不一致。');
}

export function assertCandidate(plan,baseline,candidate) {
  const results = candidate?.tests;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate?.commit) || candidate.commit===baseline)
    throw new Error('候选必须是与基线不同的 Git 提交。');
  if (!Array.isArray(results) || !Array.isArray(plan?.tests) || !results.length || results.length!==plan.tests.length ||
      plan.tests.some((command,i)=>typeof command!=='string' || !command.trim() ||
        results[i]?.passed!==true || results[i].command!==command))
    throw new Error('候选缺少已确认方案的完整自测结果。');
}

export function afterCandidate(task,candidate,requiresHandoff=false) {
  assertApproved(task);
  assertCandidate(task.plan,task.baseline,candidate);
  const d = task.delivery;
  if (!d) return {candidate,status:requiresHandoff?'queued':'delivered'};
  const results = candidate.tests;
  const items = d.items.map(i=>{
    if (i.independent) return {...i,status:'pending',commit:candidate.commit};
    const indexes = i.testIndexes || (i.testIndex===undefined ? results.map((_,n)=>n) : [i.testIndex]);
    if (!Array.isArray(indexes) || !indexes.length || indexes.some(n=>!Number.isSafeInteger(n) || !results[n]))
      throw new Error('验收项没有对应的自测命令。');
    return {...i,status:'passed',commit:candidate.commit,tests:indexes,attempt:task.attempt};
  });
  const status = requiresHandoff ? 'queued' : items.every(i=>i.status==='passed') ? 'delivered' : 'pending_acceptance';
  return {candidate,status,delivery:{...d,items}};
}
