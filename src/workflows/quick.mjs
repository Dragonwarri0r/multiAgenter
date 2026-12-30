import { join } from 'node:path';
import { assertApproved } from '../core/acceptance.mjs';
import { resolveProposal } from '../../delivery/routing.mjs';
import { leadReturn } from './lead.mjs';
import { logExchange } from '../core/coordination.mjs';
import { beginRecovery, retryDecision } from '../core/recovery.mjs';

// Quick delivery and the first (read-only) decision of the automatic route.
export function createQuickFlow({ stateDir, executor, save, stopSignal, runTimeoutMs,
  shutdown, discoverTools, requirePilot, persistCandidate }) {
  return async function execute(queued) {
    const implementing = queued.approvedVersion !== null;
    const attempt = queued.attempt + 1;
    const worktree = implementing ? join(stateDir, 'worktrees', queued.id, String(attempt)) : null;
    let run,returnToLead;
    try {
      returnToLead=implementing && retryDecision(queued);
      if (implementing && !returnToLead) run=beginRecovery(queued,attempt);
    } catch (error) {
      const pending=queued.lead?.history.at(-1)?.recovery;
      if (pending?.state==='pending') {
        Object.assign(pending,{state:'rejected',error:error.message});
        Object.assign(queued.lead,{pending:'decide',resume:{status:'queued'}});
      }
      save(queued,{status:'blocked',error:error.message});
      return;
    }
    if (returnToLead) {
      save(queued,leadReturn(queued,'手动重试，请核对上轮结果并重新选择实施范围。','retry'));
      return;
    }
    let task=queued;
    const persist=changes=>{
      task=save(task,changes);
      if (run) run=task.lead.history.at(-1).recovery;
    };
    persist({status:implementing ? 'implementing' : 'planning',attempt,worktree,
      ...(run ? {implementationThreadId:null} : {})});
    const onThread=threadId=>persist(implementing ? {implementationThreadId:threadId} : {planThreadId:threadId});
    const deadline = AbortSignal.timeout(runTimeoutMs);
    const signal = AbortSignal.any([stopSignal(), deadline]);
    const args = { task, workspace: task.workspace, baseline: task.baseline, onThread, signal };
    try {
      if (implementing) {
        if (task.androidHandoff) requirePilot(task);
        assertApproved(task);
        const onCandidateCheckpoint = task.androidHandoff ? candidateCheckpoint => {
          signal.throwIfAborted();
          task = save(task, {candidateCheckpoint});
        } : undefined;
        const onExchange=task.lead && (exchange=>{
          logExchange(task,exchange);
          persist({});
        });
        const recovery=run && {
          reused:run.prefix.length,
          record(update) {
            signal.throwIfAborted();
            if (update.node) run.nodes.push(update.node);
            if (update.test) run.tests.push(update.test);
            if (update.review) run.review=update.review;
            persist({});
          },
        };
        const candidate = await executor.implement({ ...args, plan: task.plan, worktree, onCandidateCheckpoint, onExchange, recovery });
        signal.throwIfAborted();
        if (run) run.state='succeeded';
        persistCandidate(task, candidate);
      } else {
        if (task.route==='auto' && discoverTools) {
          const tools=await discoverTools(task);
          signal.throwIfAborted();
          task=save(task,{delivery:{...task.delivery,tools}});
          args.task=task;
        }
        const plan = await executor.plan(args);
        signal.throwIfAborted();
        save(task, task.route==='auto' ? resolveProposal(task,plan) :
          { status: 'awaiting_approval', planVersion: task.planVersion + 1, plan });
      }
    } catch (error) {
      let message = String(error?.message || error);
      if (run) {
        run.state='failed';
        run.error=error?.writerReturned===true ? null : message.slice(0,4000);
      }
      if (task.lead && !signal.aborted && !task.candidateCheckpoint && (error.needsLead || error.tests?.length)) {
        try {
          const failed={...task,failureTests:error.tests || run?.tests || []};
          save(failed,leadReturn(failed,message.slice(0,4000),'execution',error.problem));
          return;
        } catch (repeated) { message=repeated.message+'\n'+message; }
      }
      if (deadline.aborted) message = '本次执行超过 ' + runTimeoutMs / 1000 + ' 秒时限，可检查现场后重试。';
      if (shutdown.aborted) message = '控制进程已经停止，可重试本次执行。';
      save(task, { status: 'blocked', error: message, failureTests: error?.tests || run?.tests || [] });
    }
  };
}
