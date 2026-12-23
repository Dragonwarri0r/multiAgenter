import { join } from 'node:path';
import { assertApproved } from '../core/acceptance.mjs';
import { resolveProposal } from '../../delivery/routing.mjs';

// Quick delivery and the first (read-only) decision of the automatic route.
export function createQuickFlow({ stateDir, executor, save, stopSignal, runTimeoutMs,
  shutdown, discoverTools, requirePilot, persistCandidate }) {
  return async function execute(queued) {
    const implementing = queued.approvedVersion !== null;
    const attempt = queued.attempt + 1;
    const worktree = implementing ? join(stateDir, 'worktrees', queued.id, String(attempt)) : null;
    let task = save(queued, { status: implementing ? 'implementing' : 'planning', attempt, worktree });
    const onThread = threadId => {
      task = save(task, implementing ? { implementationThreadId: threadId } : { planThreadId: threadId });
    };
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
        const candidate = await executor.implement({ ...args, plan: task.plan, worktree, onCandidateCheckpoint });
        signal.throwIfAborted();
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
      if (deadline.aborted) message = '本次执行超过 ' + runTimeoutMs / 1000 + ' 秒时限，可检查现场后重试。';
      if (shutdown.aborted) message = '控制进程已经停止，可重试本次执行。';
      save(task, { status: 'blocked', error: message, failureTests: error?.tests || [] });
    }
  };
}
