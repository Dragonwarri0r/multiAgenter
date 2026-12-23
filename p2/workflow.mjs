import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { acceptPlan, approval, packageChecks } from '../delivery/contract.mjs';
import { assertApproved } from '../src/core/acceptance.mjs';
import { candidateChanges } from '../delivery/qa.mjs';

const roles = ['team', 'product', 'design'];
const stamp = () => new Date().toISOString();

function node(state) {
  return { state, version: 1, artifact: null, threadId: null, runId: null, approvedAt: null, error: null };
}

export function standardWorkflow() {
  return {
    phase: 'team', team: node('queued'), product: node('pending'),
    design: { ...node('pending'), parts: [] }, planInputs: null, candidateInputs: null,
    runId: null, history: [], events: [],
  };
}

function record(task, kind, stage, details = {}) {
  task.workflow.events.push({ kind, stage, at: stamp(), ...details });
}

// Use the existing top-level statuses so release draining and old project walls still work.
function roleProgress(task) {
  const w = task.workflow;
  const active = w.team.state === 'approved' ? [w.product, w.design] : [w.team];
  w.phase = w.team.state === 'approved' ? 'inputs' : 'team';
  task.error = null;
  if (active.some(n => n.state === 'running')) task.status = 'planning';
  else if (active.some(n => n.state === 'queued')) task.status = 'queued';
  else if (active.some(n => n.state === 'blocked')) {
    task.status = 'blocked';
    task.error = active.filter(n => n.error).map(n => n.error).join('\n');
  } else if (active.every(n => n.state === 'approved')) {
    w.phase = 'plan';
    task.status = 'queued';
  } else task.status = 'awaiting_approval';
}

function confirmedInputs(task) {
  const { team, product, design } = task.workflow;
  if ([team, product, design].some(n => n.state !== 'approved') || !design.parts.length ||
      design.parts.some(p => !p.approvedAt)) throw new Error('组队、需求与全部设计分区均需确认。');
  const ref = n => ({ version: n.version, ref: n.artifact.ref, digest: n.artifact.digest });
  return { baseline: task.baseline, teamVersion: team.version, product: ref(product), design: {
    ...ref(design), parts: design.parts.map(({ id, digest, approvedVersion }) => ({ id, digest, approvedVersion })),
  } };
}

function processResult(stage, current, artifact, history) {
  if (!artifact || typeof artifact !== 'object') throw new Error('角色没有返回可审阅的产物。');
  if (stage !== 'team' && (artifact.version !== current.version || !artifact.ref || !artifact.digest)) {
    throw new Error('工具返回的产物缺少固定引用，或与请求的版本不一致。');
  }
  if (stage === 'design') {
    if (!Array.isArray(artifact.parts) || !artifact.parts.length ||
        artifact.parts.some(p => typeof p?.id !== 'string' || !p.id || typeof p.digest !== 'string' || !p.digest) ||
        new Set(artifact.parts.map(p => p.id)).size !== artifact.parts.length) {
      throw new Error('设计稿需要具有唯一标识和内容摘要的分区。');
    }
    const old = new Map(current.parts.map(p => [p.id, p]));
    if (current.previous && (old.size !== artifact.parts.length || artifact.parts.some(p =>
      !old.has(p.id) || (!current.changedParts.includes(p.id) && p.digest !== old.get(p.id).digest)))) {
      throw new Error('设计稿更改了本次改版范围以外的分区。');
    }
    if (current.previous && artifact.parts.every(p => p.digest === old.get(p.id).digest)) {
      throw new Error('本次设计稿未产生可核对的分区变更。');
    }
    const previousParts = history.findLast(entry => entry.stage === 'design')?.parts ?? [];
    current.parts = artifact.parts.map(({ id, digest }) => {
      const prior = old.get(id);
      if (prior?.digest !== digest) return { id, digest, approvedAt: null, approvedVersion: null };
      return previousParts.find(part => part.id === id && part.digest === digest && part.approvedAt) ?? prior;
    });
  }
  Object.assign(current, { artifact, state: 'review', error: null, runId: null });
}

// Every completion re-reads SQLite. A sibling approval or design revision may already have been saved.
export function createStandardFlow({ get, save, schedule, stateDir, executor, stopSignal, runTimeoutMs, RequestError, requirePilot }) {
  const activeTechnical = new Map();
  const conflict = message => { throw new RequestError(409, message); };
  const invalid = message => { throw new RequestError(400, message); };
  function requireStandard(id) {
    const task = get(id);
    if (task.route !== 'standard') conflict('此任务使用快速流程。');
    if (task.androidHandoff) requirePilot(task);
    return task;
  }
  function actorName(actor) {
    if (actor === undefined) return '工作台操作者';
    if (typeof actor !== 'string' || !actor.trim() || actor.trim().length > 120) invalid('确认人不能为空，且最多允许 120 个字符。');
    return actor.trim();
  }
  function partIds(ids, current) {
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
        ids.some(id => !current.parts.some(p => p.id === id))) invalid('请选择当前设计稿中的有效分区。');
    return ids;
  }
  function signals(extra) {
    const deadline = AbortSignal.timeout(runTimeoutMs);
    const stop = stopSignal();
    const signal = AbortSignal.any([stop, deadline, ...(extra ? [extra] : [])]);
    return { signal, failure: error => stop.aborted ? '控制进程已经停止，可重试本次执行。' :
      deadline.aborted ? '角色执行超过时限，可重试本次执行。' : String(error?.message || error) };
  }
  async function runRole(id, stage) {
    let task = get(id);
    const current = task.workflow[stage];
    if (current.state !== 'queued') return;
    const runId = randomUUID();
    Object.assign(current, { state: 'running', runId, threadId: null, error: null });
    record(task, 'started', stage, { version: current.version, runId });
    roleProgress(task);
    task = save(task, {});
    const mutate = change => {
      const latest = get(id);
      if (latest.workflow[stage].runId !== runId) return;
      change(latest, latest.workflow[stage]);
      roleProgress(latest);
      save(latest, {});
    };
    const { signal, failure } = signals();
    try {
      const method = stage === 'team' ? 'proposeTeam' : stage;
      const artifact = await executor[method]({ task, workspace: task.workspace, baseline: task.baseline,
        version: current.version, signal, onThread: threadId => mutate((_, n) => { n.threadId = threadId; }),
        previous: current.previous ?? null, revisionNote: current.revisionNote ?? '', changedParts: current.changedParts ?? [] });
      signal.throwIfAborted();
      mutate((latest, n) => {
        processResult(stage, n, artifact, latest.workflow.history);
        record(latest, 'ready', stage, { version: n.version, threadId: n.threadId, ref: artifact.ref ?? null });
      });
    } catch (error) {
      mutate((latest, n) => {
        Object.assign(n, { state: 'blocked', runId: null, error: failure(error) });
        record(latest, 'blocked', stage, { version: n.version, error: n.error, threadId: n.threadId });
      });
    }
  }
  async function technical(task) {
    const w = task.workflow;
    const implement = w.phase === 'implementation';
    const stage = implement ? 'implementation' : 'plan';
    const attempt = task.attempt + 1;
    const worktree = implement ? join(stateDir, 'worktrees', task.id, String(attempt)) : null;
    const runId = randomUUID();
    const cancel = new AbortController();
    const { signal, failure } = signals(cancel.signal);
    const version = implement ? task.planVersion : task.planVersion + 1;
    activeTechnical.set(task.id, cancel);
    w.runId = runId;
    record(task, 'started', stage, { version, attempt, runId });
    task = save(task, { attempt, worktree, planVersion: version, status: implement ? 'implementing' : 'planning' });
    const mutate = change => {
      const latest = get(task.id);
      if (latest.workflow.runId !== runId) return;
      change(latest);
      save(latest, {});
    };
    try {
      const inputs = confirmedInputs(task);
      if (!implement) {
        w.planInputs = inputs;
        task = save(task, {});
      }
      const args = { task, inputs, version, workspace: task.workspace, baseline: task.baseline, signal,
        onThread: id => mutate(latest => { latest[implement ? 'implementationThreadId' : 'planThreadId'] = id; }) };
      if (implement) {
        if (!task.plan || !task.approvedAt || task.approvedVersion !== version ||
            JSON.stringify(inputs) !== JSON.stringify(w.planInputs)) throw new Error('方案版本或输入引用已变化。');
        assertApproved(task);
        if (task.androidHandoff) requirePilot(task);
        const onCandidateCheckpoint = task.androidHandoff ? pin=>{
          signal.throwIfAborted();
          mutate(latest=>{ latest.candidateCheckpoint=pin; });
        } : undefined;
        const candidate = await executor.implement({ ...args, plan: task.plan, worktree, onCandidateCheckpoint });
        signal.throwIfAborted();
        mutate(latest => {
          Object.assign(latest,candidateChanges(latest,candidate));
          const delivered=latest.status==='delivered';
          Object.assign(latest.workflow, { runId: null, phase: delivered?'delivered':'acceptance', candidateInputs: { ...inputs, planVersion: version } });
          record(latest, delivered?'delivered':'candidate', stage, { version, commit: candidate.commit, attempt });
        });
      } else {
        const plan = await executor.plan(args);
        signal.throwIfAborted();
        mutate(latest => {
          Object.assign(latest, { status: 'awaiting_approval', planVersion: version, plan,delivery:packageChecks(latest.delivery,plan) });
          Object.assign(latest.workflow, { runId: null, planInputs: inputs });
          record(latest, 'ready', 'plan', { version, inputs, threadId: latest.planThreadId });
        });
      }
    } catch (error) {
      mutate(latest => {
        latest.workflow.runId = null;
        Object.assign(latest, { status: 'blocked', error: failure(error), failureTests: error?.tests ?? [] });
        record(latest, 'blocked', stage, { version, error: latest.error, attempt });
      });
    } finally {
      if (activeTechnical.get(task.id) === cancel) activeTechnical.delete(task.id);
    }
  }
  function archiveTechnical(task, affected) {
    const w = task.workflow;
    if (task.plan || ['plan', 'implementation', 'delivered'].includes(w.phase)) {
      w.history.push({ stage: 'plan', version: task.planVersion, artifact: task.plan, inputs: w.planInputs,
        approvedVersion: task.approvedVersion, approvedAt: task.approvedAt, threadId: task.planThreadId });
      record(task, 'reopened', 'plan', { version: task.planVersion, parts: affected });
    }
    if (task.candidate || w.phase === 'implementation') {
      w.history.push({ stage: 'implementation', candidate: task.candidate, worktree: task.worktree,
        inputs: w.candidateInputs ?? w.planInputs, attempt: task.attempt, threadId: task.implementationThreadId,
        error: task.error, tests: task.failureTests });
      record(task, 'reopened', 'implementation', { version: task.planVersion, parts: affected });
    }
    Object.assign(w, { runId: null, planInputs: null, candidateInputs: null });
    Object.assign(task, { plan: null, approvedVersion: null, approvedAt: null, candidate: null,
      error: null, worktree: null, failureTests: [], planThreadId: null, implementationThreadId: null });
  }
  function interrupt(task, error) {
    const w = task.workflow;
    let changed = false;
    for (const stage of roles) {
      const n = w[stage];
      if (n.state !== 'running') continue;
      Object.assign(n, { state:'blocked', error, runId:null });
      record(task, 'interrupted', stage, {version:n.version, threadId:n.threadId});
      changed = true;
    }
    if (changed) roleProgress(task);
    else if (w.runId) {
      w.runId = null;
      Object.assign(task, {status:'blocked', error});
      record(task, 'interrupted', w.phase, {attempt:task.attempt});
      changed = true;
    }
    return changed;
  }
  return {
    interrupt,
    async execute(task) {
      const ready = roles.filter(stage => task.workflow[stage].state === 'queued');
      if (ready.length) await Promise.all(ready.map(stage => runRole(task.id, stage)));
      else await technical(task);
    },
    confirm(id, { stage, version, parts, actor }) {
      const task = requireStandard(id);
      if (!roles.includes(stage)) invalid('确认阶段无效。');
      const n = task.workflow[stage];
      if (n.version !== version || n.state !== 'review') conflict('该版本尚不可确认，或已经更新。');
      const approvedBy = actorName(actor);
      const at = stamp();
      let selected;
      if (stage === 'design') {
        selected = partIds(parts ?? n.parts.filter(p => !p.approvedAt).map(p => p.id), n);
        if (selected.some(id => n.parts.find(p => p.id === id).approvedAt)) conflict('所选设计分区已有确认记录。');
        for (const part of n.parts.filter(p => selected.includes(p.id))) {
          Object.assign(part, { approvedAt: at, approvedVersion: version, approvedBy });
        }
      }
      if (stage !== 'design' || n.parts.every(p => p.approvedAt)) Object.assign(n, { state: 'approved', approvedAt: at, approvedBy });
      record(task, 'confirmed', stage, { version, actor: approvedBy, ref: n.artifact.ref ?? null, parts: selected });
      if (task.delivery) task.delivery.approvals.push({...approval(approvedBy,stage,version,at),parts:selected});
      if (stage === 'team') {
        task.workflow.product.state = 'queued';
        task.workflow.design.state = 'queued';
      }
      roleProgress(task);
      const saved = save(task, {});
      schedule();
      return saved;
    },
    reviseDesign(id, { version, parts, note, actor }) {
      const task = requireStandard(id);
      const w = task.workflow;
      const n = w.design;
      if (task.androidHandoff && (task.candidate || task.candidateCheckpoint)) conflict('已固定候选的真机交接保留在原卡，请从基线新建改版任务。');
      if (version !== n.version || !['review', 'approved'].includes(n.state)) conflict('当前设计版本不可改版。');
      if (typeof note !== 'string' || !note.trim() || note.length > 4000) invalid('请填写最多 4000 字的设计变更说明。');
      const affected = partIds(parts, n);
      const by = actorName(actor);
      w.history.push({ stage: 'design', version, artifact: n.artifact, parts: structuredClone(n.parts),
        approvedAt: n.approvedAt, approvedBy: n.approvedBy, threadId: n.threadId });
      archiveTechnical(task, affected);
      if (task.delivery) {
        task.delivery.history.push({at:stamp(),stage:'design',items:task.delivery.items});
        task.delivery.items=task.delivery.items.map(({commit,tests,attempt,...item})=>({...item,status:'pending'}));
      }
      n.parts = n.parts.map(p => affected.includes(p.id) ? { ...p, approvedAt: null, approvedBy: null, approvedVersion: null } : p);
      Object.assign(n, { state: 'queued', previous: n.artifact, artifact: null, version: version + 1,
        runId: null, threadId: null, revisionNote: note.trim(), changedParts: [...affected], approvedAt: null, approvedBy: null, error: null });
      record(task, 'reopened', 'design', { version: n.version, fromVersion: version, actor: by, parts: affected, reason: n.revisionNote });
      roleProgress(task);
      const saved = save(task, {});
      activeTechnical.get(id)?.abort();
      schedule();
      return saved;
    },
    approve(id, version, actor) {
      const task = requireStandard(id);
      const w = task.workflow;
      if (task.status !== 'awaiting_approval' || w.phase !== 'plan' || !task.plan || task.planVersion !== version ||
          JSON.stringify(w.planInputs) !== JSON.stringify(confirmedInputs(task))) conflict('该技术方案版本尚不可确认，或已失效。');
      const approvedBy = actorName(actor);
      w.phase = 'implementation';
      record(task, 'confirmed', 'plan', { version, actor: approvedBy, inputs: w.planInputs });
      const approvedAt=stamp();
      const saved = save(task, { status: 'queued', approvedAt, approvedVersion: version,delivery:acceptPlan(task,approvedBy,approvedAt) });
      schedule();
      return saved;
    },
    retry(id) {
      const task = requireStandard(id);
      if (task.status !== 'blocked') conflict('只有阻塞的任务可以重试。');
      const w = task.workflow;
      const failedRoles = roles.filter(stage => w[stage].state === 'blocked');
      for (const stage of failedRoles) {
        const n = w[stage];
        record(task, 'retried', stage, { version: n.version, threadId: n.threadId, error: n.error });
        Object.assign(n, { state: 'queued', version: n.version + 1, threadId: null, runId: null, error: null });
      }
      if (failedRoles.length) roleProgress(task);
      else {
        const threadId = w.phase === 'implementation' ? task.implementationThreadId : task.planThreadId;
        task.previousAttempts.push({ attempt: task.attempt, error: task.error, worktree: task.worktree,
          threadId, tests: task.failureTests, endedAt: task.updatedAt });
        task[w.phase === 'implementation' ? 'implementationThreadId' : 'planThreadId'] = null;
        Object.assign(task, { status: 'queued', worktree: null, error: null, failureTests: [] });
      }
      const saved = save(task, {});
      schedule();
      return saved;
    },
    recover(task) {
      if (interrupt(task, '上次控制进程在执行中中断，现场已保留，可重试。')) save(task, {});
    },
  };
}
