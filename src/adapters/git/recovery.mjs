import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../../../adapters/git.mjs';
import { automaticQuick, checkpoint } from '../../core/recovery.mjs';
import { verifyFrameworkCheckpoint } from './framework.mjs';
import { stagedTree } from './workspace.mjs';

const ref=node=>'refs/multiagenter/recovery/'+node.key;

// These refs belong to the task snapshot, never to the source repository.
// A detached worktree index alone is not a durable root for previous trees.
export async function openCheckpoints(stateDir,snapshot,{task,worktree,baseline,signal,recovery},reports) {
  const run=task.lead?.history.at(-1)?.recovery;
  if (!automaticQuick(task) || run?.state!=='running' || run.attempt!==task.attempt ||
      recovery.reused!==run.nodes.length || baseline!==task.baseline || worktree!==task.worktree ||
      worktree!==join(stateDir,'worktrees',task.id,String(task.attempt)))
    throw new Error('断点不属于本次隔离执行。');
  const {scope,nodes}=run;
  async function checkDirectory() {
    const common=await git(worktree,['rev-parse','--path-format=absolute','--git-common-dir'],signal);
    if (await realpath(common)!==join(await realpath(snapshot),'.git') ||
        await git(worktree,['rev-parse','--show-toplevel'],signal)!==await realpath(worktree) ||
        await git(worktree,['rev-parse','--abbrev-ref','HEAD'],signal)!=='HEAD')
      throw new Error('断点工作树与本任务快照不符。');
  }
  await checkDirectory();
  let previous=null;
  let before=await git(snapshot,['rev-parse',baseline+'^{tree}'],signal);
  for (const node of nodes) {
    const {id,owner,summary,tree,state,issue}=node;
    if (await git(snapshot,['rev-parse','--verify',ref(node)],signal)!==tree ||
        await git(snapshot,['cat-file','-t',tree],signal)!=='tree')
      throw new Error('断点 Git 树已失效。');
    if (task.bootstrap) await verifyFrameworkCheckpoint(snapshot,tree,signal);
    else await git(snapshot,['rev-list','--objects','--quiet','--missing=error',tree],signal);
    reports.push({id,owner,summary,state,issue});
    previous=node.key;
    before=tree;
  }
  if (nodes.length) {
    await git(worktree,['read-tree','--reset','-u',before],signal);
    if (await stagedTree(worktree,baseline,signal)!==before) throw new Error('恢复后的暂存树与断点不符。');
  }
  return async function saveSegment(row,result) {
    await checkDirectory();
    const tree=await stagedTree(worktree,baseline,signal);
    if (result.needsLead && tree===before) return;
    if (task.bootstrap) await verifyFrameworkCheckpoint(snapshot,tree,signal);
    const change=await git(snapshot,['diff','--shortstat','--no-ext-diff','--no-textconv',before,tree,'--'],signal);
    const node=checkpoint(scope,task.attempt,row,previous,tree,change,result);
    await git(snapshot,['update-ref','--no-deref',ref(node),tree,''],signal);
    recovery.record({node});
    previous=node.key;
    before=tree;
  };
}
