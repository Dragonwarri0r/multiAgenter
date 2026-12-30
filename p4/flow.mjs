import { randomUUID } from 'node:crypto';
import { assertCandidate } from '../src/core/acceptance.mjs';
import { coordinate, logExchange, participant, requireResolution } from '../src/core/coordination.mjs';
import { join } from 'node:path';
import { contractParts, digest, lineContract, workspaceGraph } from './graph.mjs';
import { defaultDriver, driverById, driverChoices, matchesModules, publishedCapabilities } from './registry.mjs';
import { createWorkspaces } from './workspaces.mjs';
import { applyLeadDecision, leadReturn, newLead } from '../src/workflows/lead.mjs';
import { groupWorkspaceWork } from './roles.mjs';

const stamp = () => new Date().toISOString();
const documentApi = () => import('./documents.mjs');
const history = (m, kind, fields = {}) => m.history.push({ at: stamp(), kind, ...fields });

function executionDigest(task) {
  const {workspaceId,modules,gate,mode,revision,contract,capabilityId,sourceTaskId,sourceRunId,
    nativeRunId,proposal,acceptanceRevision,lines} = task.multi;
  return digest(JSON.stringify({id:task.id,version:task.planVersion,workspaceId,modules,gate,mode,revision,contract,
    capabilityId,sourceTaskId,sourceRunId,nativeRunId,proposal,acceptanceRevision,
    lines:lines.map(({moduleId,workspace,baseline,repairBase,plan})=>({moduleId,workspace,baseline,repairBase,plan}))}));
}

export function createMultiFlow({ db, get, list, save, schedule, executor, resolveWorkspace, stateDir,
  RequestError, stopSignal, runTimeoutMs, origin, services = {}, bindExperience }) {
  const spaces = createWorkspaces(db, resolveWorkspace, RequestError);
  const invalid = (code, message) => { throw new RequestError(code, message); };
  const docs = async () => services.documents || await documentApi();
  const adapters = async id => services.capabilities || await driverById(id).load();
  const getMulti = id => {
    const task = get(id);
    if (task.route !== 'multi') invalid(409, '这项操作需要跨工程工作区任务。');
    return task;
  };
  function forAction(id) {
    const task = getMulti(id);
    if (task.multi.capabilityId && !driverById(task.multi.capabilityId))
      invalid(503, '缺少任务固定的验收驱动，请恢复原工作台接入后重试。');
    return task;
  }
  function project(task) {
    if (task.route !== 'multi') return task;
    const exchanges = driverById(task.multi.capabilityId)?.exchanges || [];
    return {...task,multi:{...task.multi,graph:workspaceGraph(task.multi,exchanges)}};
  }
  function persist(task, fields = {}) {
    task.multi.graph = project(task).multi.graph;
    return save(task, fields);
  }
  function update(id, edit, fields) {
    const task = getMulti(id);
    edit(task.multi);
    return persist(task, fields);
  }
  function updateLine(id, moduleId, edit) {
    return update(id, m => edit(m.lines.find(line => line.moduleId === moduleId), m));
  }
  async function catalog() {
    const tasks = new Map(list().map(t => [t.id, t]));
    const caps = services.capabilities ? await services.capabilities.listCapabilities({stateDir}) : await publishedCapabilities(stateDir);
    return caps.filter(cap => {
      const source = tasks.get(cap.sourceTaskId);
      return source?.status === 'delivered' && source.multi?.qa?.runId === cap.runId &&
        (cap.id !== defaultDriver.id || source.multi.qa.digest === cap.digest);
    });
  }
  async function pinDocument(taskId, kind, version, title, body, signal) {
    const result = await (await docs()).writeWorkspaceFile({ stateDir, taskId, kind, version, title, body, signal });
    const { body: _body, ...ref } = result;
    update(taskId, m => {
      const prior = m.documents.find(doc => doc.kind === kind && doc.version === version);
      if (prior && prior.digest !== ref.digest) throw new Error('文档版本与现存引用不一致。');
      if (!prior) m.documents.push(ref);
    });
    return ref;
  }
  async function readPinned(taskId, kind, version, signal) {
    const ref = getMulti(taskId).multi.documents.find(doc => doc.kind === kind && doc.version === version);
    if (!ref) invalid(404, '找不到指定版本的工作区文件。');
    return (await docs()).readWorkspaceFile({ stateDir, taskId, kind, version, expectedDigest: ref.digest, signal });
  }
  function argsFor(task, module, signal, onThread, description) {
    const moduleTask = { id:task.id + '-' + module.id, parentTaskId:task.id, moduleId:module.id, modelPolicy:task.modelPolicy,
      projectSource:module.projectSource,
      experience:task.experience?.filter(p => p.modules.includes(module.id)),
      project:task.project, title:task.title + ' · ' + module.id, description };
    const line = task.multi.lines.find(item => item.moduleId === module.id);
    return { task:moduleTask, workspace:line?.repairBase?.workspace || module.path,
      baseline:line?.repairBase?.commit || module.baseline, signal, onThread };
  }
  function context(task, line, parts,planning=false) {
    const transfers=task.lead && task.multi.proposal?.exchanges?.filter(e=>[e.provider,e.consumer].includes(line.moduleId));
    return [task.description, '工作线：' + line.moduleId + '；负责人：' + line.owner, line.objective,
      '只对本工程实施。共享接口以本轮以下固定条款为准。', lineContract(parts, line.moduleId),
      ...(transfers?.length ? ['本工程交接 '+JSON.stringify(transfers)] : []),
      ...(planning && line.revisionNote ? ['主 Agent 提出的修订：'+line.revisionNote] : []),
      ...(line.feedback ? ['独立验收退回：' + line.feedback] : [])].join('\n\n');
  }
  function teamFor(task,line,parts,signal) {
    if (!task.lead) return;
    const member=l=>{
      const describe=key=>l.contributors?.map(c=>c[key]).filter(Boolean).join('、').slice(0,1000);
      return participant({id:'line-'+l.moduleId,owner:l.owner,moduleId:l.moduleId,goal:l.objective,
        boundary:describe('boundary'),needs:describe('needs'),handoff:describe('handoff'),guidance:describe('guidance')});
    };
    return {
      self:member(line),peers:task.multi.lines.filter(l=>l.moduleId!==line.moduleId).map(member),signal,
      reply:executor.clarify && ((peer,question,from)=>{
        const target=task.multi.lines.find(l=>l.moduleId===peer.moduleId);
        const module=task.multi.modules.find(m=>m.id===target.moduleId);
        // Never read the parallel writer's mutable worktree or another line's private clauses.
        const args=argsFor(task,module,signal,undefined,context(task,target,parts));
        return executor.clarify({...args,peer,question,from});
      }),
      onExchange:exchange=>{
        const latest=getMulti(task.id);
        logExchange(latest,exchange);
        persist(latest);
      },
    };
  }
  function waitForReview(id, phase, summary) {
    const task = getMulti(id);
    task.multi.phase = phase;
    if (task.lead) {
      // A previous intake question must not be able to resume past this new approval.
      task.lead.resume=null;
      task.lead.revision++;
      task.lead.history.push({kind:phase,summary,at:stamp()});
    }
    history(task.multi, 'review_requested', { phase, revision:task.multi.revision });
    return persist(task, { status:'awaiting_approval', planVersion:task.planVersion + 1, approvedVersion:null,
      plan:{ summary, steps:task.multi.lines.map(l => l.owner + ' · ' + l.objective), tests:task.multi.acceptanceRevision?.acceptance || task.multi.proposal.acceptance } });
  }
  async function prepare(task, signal) {
    let m = task.multi;
    if (!m.documents.some(d => d.kind === 'brief')) {
      await pinDocument(task.id, 'brief', 1, task.title, task.description, signal);
    }
    if (m.mode === 'auto') {
      const capabilities = (await catalog()).filter(c => c.workspaceId === m.workspaceId);
      const drivers = [];
      for (const choice of driverChoices()) {
        const driver = driverById(choice.id);
        if (!matchesModules(driver,m.modules)) continue;
        let gate;
        if (driver.checkBaseline) {
          try { gate = await driver.checkBaseline(m.modules); } catch { continue; }
        }
        drivers.push({id:choice.id,title:choice.title,gate});
      }
      if (!task.lead && !drivers.length && !capabilities.length) throw new Error('工作区没有可用的独立验收入口或已发布能力。');
      const decision = await executor.selectWorkspaceAction({task,modules:m.modules,capabilities,drivers,
        workspace:task.workspace,baseline:task.baseline,signal,nativeRunId:m.nativeRunId,
        onThread:threadId => update(task.id,current => { current.routingThreadId=threadId; })});
      if (task.lead && ['delegate','answer'].includes(decision.mode)) {
        const latest=getMulti(task.id);
        latest.planThreadId=latest.multi.routingThreadId;
        return persist(latest,applyLeadDecision(latest,{...decision,route:decision.mode}));
      }
      const reuse = decision.mode === 'reuse';
      const source = reuse && capabilities.find(c => c.id === decision.capabilityId && c.sourceTaskId === decision.sourceTaskId);
      const choice = drivers.find(d => d.id === decision.capabilityId);
      const driver = driverById(decision.capabilityId);
      if ((reuse && !source) || (!reuse && (!choice || decision.mode !== 'build'))) throw new Error('主 Agent 的选择超出了本工作区的能力范围。');
      const runId = m.nativeRunId || decision.nativeRunId || null;
      if (!driver.validateRunId(runId)) throw new Error('所选能力不接受该原生运行编号。');
      task = update(task.id,current => {
        Object.assign(current,{mode:decision.mode,decision,capabilityId:driver.id,gate:choice?.gate,
          sourceTaskId:source?.sourceTaskId,sourceRunId:source?.runId,nativeRunId:runId,
          contract:reuse ? '' : driver.defaultContract()});
        history(current,'routed',{mode:decision.mode,capabilityId:driver.id,sourceTaskId:source?.sourceTaskId});
      });
      m=task.multi;
    }
    if (m.mode === 'build' && !m.documents.some(d => d.kind === 'contract' && d.version === m.revision)) {
      await pinDocument(task.id, 'contract', m.revision, task.title + ' · 共享接口', m.contract, signal);
    }
    const brief = await readPinned(task.id, 'brief', 1, signal);
    const contract = m.mode === 'build' ? (await readPinned(task.id, 'contract', m.revision, signal)).body : '';
    if (!m.proposal) {
      const definition = driverById(m.capabilityId);
      const capabilities = m.mode === 'build' ? [{ id:definition.id, title:definition.title, status:'proposed' }] : (await catalog()).filter(c =>
        c.workspaceId === m.workspaceId && (!m.capabilityId || c.id === m.capabilityId) && (!m.sourceTaskId || c.sourceTaskId === m.sourceTaskId));
      if (!capabilities.length) throw new Error('该工作区没有可复用的已验收能力。');
      const proposal = await executor.proposeWorkspace({ task:{...task,description:brief.body}, workspace:task.workspace,
        baseline:task.baseline, modules:m.modules, mode:m.mode, contract, capabilities, exchanges:definition?.exchanges || [], signal,
        onThread:threadId => update(task.id, data => { data.leadThreadId = threadId; }) });
      const selected = capabilities.find(c => c.id === proposal.capabilityId);
      if (task.lead && m.mode==='build' && proposal.work) proposal.lines=groupWorkspaceWork(proposal.work,m.modules);
      if (!selected) throw new Error('主 Agent 选用的能力与工作区目录不符。');
      if (!driverById(selected.id).validateRunId(m.nativeRunId)) throw new Error('能力输入不匹配原生运行编号。');
      if (m.mode === 'build' && (new Set(proposal.lines.map(l => l.moduleId)).size !== m.modules.length ||
        m.modules.some(module => !proposal.lines.some(line => line.moduleId === module.id)))) throw new Error('提案没有为每个工程分配工作线。');
      update(task.id, current => {
        current.proposal = proposal;
        current.capabilityId = selected.id;
        if (m.mode === 'reuse') {
          current.sourceTaskId = selected.sourceTaskId;
          current.sourceRunId = selected.runId;
        }
        current.lines = m.mode === 'reuse' ? [] : proposal.lines.map(item => {
          const mod = m.modules.find(entry => entry.id === item.moduleId);
          return { ...item, workspace:mod.path, baseline:mod.baseline, state:'pending', attempt:0 };
        });
      });
      return waitForReview(task.id, 'team_review', proposal.summary);
    }
    if (m.mode === 'reuse') throw new Error('复用任务缺少已确认的执行动作。');
    if (task.lead && !m.history.some(h=>h.kind==='approved' && h.phase==='team_review'))
      throw new Error('工作区提案尚未确认，不能生成分线实施方案。');
    const parts = contractParts(contract, m.modules);
    await parallelLines(task, m.lines.filter(line => !line.plan), async (line, module) => {
      updateLine(task.id, line.moduleId, target => { target.state = 'planning'; target.error = null; delete target.problem; });
      const lineTask = {...task,description:brief.body};
      const args = argsFor(task, module, signal, id => updateLine(task.id, module.id, target => {target.planThreadId = id;}),
        context(lineTask, line, parts,true));
      const team=teamFor(lineTask,line,parts,signal);
      const perform=discussion=>executor.plan({...args,contributors:line.contributors || (team && [team.self]),discussion});
      const result=team ? await coordinate(team,perform) : await perform();
      if (team) requireResolution(result,team.self);
      const {assignments,ask,issue,needsLead,...plan} = result;
      updateLine(task.id, module.id, target => Object.assign(target, {plan, ...(task.lead ? {assignments:assignments || []}:{}), state:'planned',
        plannedRevision:m.revision, inputDigest:digest(lineContract(parts,module.id))}));
    });
    const current = getMulti(task.id);
    if (m.revision > 1 && current.multi.acceptanceRevision?.revision !== m.revision && executor.reviseWorkspaceAcceptance) {
      const previous = await readPinned(task.id,'contract',m.revision-1,signal);
      const changed = current.multi.history.findLast(event => event.kind === 'interface_changed');
      const revised = await executor.reviseWorkspaceAcceptance({task:current,workspace:task.workspace,baseline:task.baseline,signal,
        previous:m.acceptanceRevision?.acceptance || m.proposal.acceptance,previousContract:previous.body,
        contract,revision:m.revision,previousContractDigest:previous.digest,contractDigest:digest(contract),
        affected:changed.affected,linePlans:current.multi.lines.map(l=>({moduleId:l.moduleId,plan:l.plan})),
        onThread:threadId=>update(task.id,data=>{data.acceptanceThreadId=threadId;})});
      update(task.id,data=>{
        history(data,'acceptance_revised',{from:data.acceptanceRevision?.revision || 1,to:data.revision,changed:revised.changed,
          previous:data.acceptanceRevision || {revision:1,acceptance:data.proposal.acceptance}});
        data.acceptanceRevision = {...revised,revision:data.revision,contractDigest:digest(contract),threadId:data.acceptanceThreadId};
      });
    }
    return waitForReview(task.id, 'review', '核对各工程的实施计划、自测和独立集成验收条件。');
  }
  async function parallelLines(task, lines, work) {
    const results = await Promise.allSettled(lines.map(async line => {
      try {
        await work(line, task.multi.modules.find(module => module.id === line.moduleId));
      } catch (error) {
        updateLine(task.id, line.moduleId, target => Object.assign(target,
          {state:'blocked', error:error.message, failureTests:error.tests || [],
            ...(task.lead ? {needsLead:Boolean(error.needsLead || error.tests?.length),problem:error.problem} : {})}));
        throw error;
      }
    }));
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason.message);
    if (errors.length) throw new Error(errors.join('\n'));
  }
  async function build(task, signal) {
    const { multi:m } = task;
    const contract = await readPinned(task.id, 'contract', m.revision, signal);
    const brief = await readPinned(task.id, 'brief', 1, signal);
    const parts = contractParts(contract.body, m.modules);
    await parallelLines(task, m.lines.filter(line => !line.candidate), async (line, module) => {
      if (!line.plan || line.inputDigest !== digest(lineContract(parts,module.id))) throw new Error('工程方案与接口输入不匹配。');
      const attempt = line.attempt + 1;
      const args = argsFor(task, module, signal, id => updateLine(task.id, module.id, t => {t.implementationThreadId = id;}),
        context({...task,description:brief.body},line,parts));
      const worktree = join(stateDir, 'worktrees', args.task.id, String(attempt));
      updateLine(task.id, module.id, target => Object.assign(target, {attempt, worktree, state:'implementing', error:null, problem:undefined, startedAt:stamp()}));
      const override=task.lead?.assignments.filter(a=>a.moduleId===module.id);
      const staffing=task.lead && {assignments:override.length ? override : line.assignments || [],
        review:task.lead.review || m.proposal.review};
      const team=teamFor({...task,description:brief.body},line,parts,signal);
      const candidate = await executor.implement({ ...args, worktree, plan:line.plan,staffing,team });
      assertCandidate(line.plan,args.baseline,candidate);
      updateLine(task.id, module.id, target => Object.assign(target, {candidate, state:'candidate', finishedAt:stamp()}));
    });
    const updated = update(task.id, data => { data.phase = 'integration'; data.next = 'integrate'; });
    return integrate(updated, signal);
  }
  async function integrate(task, signal) {
    const m = task.multi;
    const adapter = await adapters(m.capabilityId);
    const sourceTask = m.mode === 'reuse' ? getMulti(m.sourceTaskId) : null;
    const available = !sourceTask || (await catalog()).some(c => c.workspaceId === m.workspaceId &&
      c.sourceTaskId === sourceTask.id && c.runId === m.sourceRunId);
    if (!available) throw new Error('已选择的能力版本不再可用。请核对原交付任务。');
    let result = m.qa;
    if (result?.status !== 'passed') {
      try {
        result = sourceTask ? await adapter.reuseCapability({stateDir,task,sourceTask,signal}) :
          await adapter.verifyIntegration({stateDir,task,lines:m.lines,signal});
        if (result?.status !== 'passed') throw new Error('独立集成验收未通过。');
      } catch (error) {
        if (error.result) {
          const affected = m.mode === 'build' && error.result.affectedModules;
          update(task.id, data => {
            data.qa = error.result;
            history(data,'qa_failed',{runId:error.result.runId,affected:affected || []});
          });
          if (Array.isArray(affected) && affected.length && affected.every(id => m.lines.some(line => line.moduleId === id))) {
            update(task.id, data => {
              history(data,'defect_returned',{runId:error.result.runId,affected,
                lines:structuredClone(data.lines),evidence:error.result});
              for (const line of data.lines.filter(line => affected.includes(line.moduleId))) {
                line.repairBase = {workspace:line.worktree,commit:line.candidate.commit};
                line.feedback = JSON.stringify({runId:error.result.runId, error:error.result.error,
                  failed:error.result.checks?.filter(check => !check.passed)});
                Object.assign(line,{state:'pending',candidate:null,plan:null,planThreadId:null,implementationThreadId:null});
              }
              Object.assign(data,{next:'plan',phase:'planning',qa:null,review:null,presentation:null,compatibility:null,manifest:null});
            },{status:'queued',approvedVersion:null,approvedAt:null,error:null});
            if (task.lead) {
              const returned=getMulti(task.id);
              returned.lead.assignments=[];
              persist(returned,leadReturn(returned,'独立验收退回 '+affected.join('、')+'，请核对待修订的工程。','qa'));
            }
            return;
          }
        }
        throw error;
      }
      update(task.id, data => {data.qa = result; data.manifest = result.manifest; history(data,'qa_passed',{ runId:result.runId });});
    } else {
      await adapter.validateSavedResult?.({stateDir,task,sourceTask});
    }
    const driver = driverById(m.capabilityId);
    let presentation = m.presentation;
    if (!services.capabilities && driver.verifyPresentation && !presentation) {
      presentation = await driver.verifyPresentation({origin,stateDir,task:getMulti(task.id),result,signal});
      update(task.id, data => {data.presentation=presentation;});
    }
    let compatibility = m.compatibility;
    if (!services.capabilities && driver.verifyCompatibility && !compatibility) {
      compatibility = sourceTask?.multi.compatibility || await driver.verifyCompatibility({stateDir,task:getMulti(task.id),result,signal});
      update(task.id,data=>{data.compatibility=compatibility;});
    }
    let review = m.review;
    if (review?.assessment !== 'consistent') {
      const args = {task:getMulti(task.id),workspace:task.workspace,baseline:task.baseline,signal,
        manifest:result.manifest, evidence:presentation || compatibility ? {...result,presentation,compatibility} : result, acceptance:m.acceptanceRevision?.acceptance || m.proposal.acceptance, mode:m.mode,
        onThread:id => update(task.id, data => {data.reviewThreadId=id;})};
      review = await executor.reviewIntegration(args);
      update(task.id, data => {data.review=review;});
      if (review.assessment !== 'consistent') throw new Error('独立审阅要求复核：' + (review.findings || []).join('；'));
    }
    const priorFiles = m.documents.filter(doc => doc.kind === 'integration');
    const fileVersion = m.integrationFiles?.[result.runId] ??
      Math.max(m.revision, ...priorFiles.map(doc => doc.version + 1));
    update(task.id,data=>{data.integrationFiles = {...data.integrationFiles,[result.runId]:fileVersion};});
    await pinDocument(task.id,'integration',fileVersion,task.title + ' · 集成交付',
      [task.title, review.summary, '## 集成候选与独立验收', JSON.stringify(result,null,2), ...(presentation ? ['## 界面验收',JSON.stringify(presentation,null,2)] : []),
        ...(compatibility ? ['## 既有入口兼容性',JSON.stringify(compatibility,null,2)] : [])].join('\n\n'),signal);
    if (!sourceTask) await adapter.publishCapability({stateDir,task:getMulti(task.id),lines:m.lines,result,signal});
    update(task.id, data => {
      data.phase='delivered';
      history(data, 'delivered', {revision:m.revision, documentVersion:fileVersion, runId:result.runId, sourceTaskId:sourceTask?.id});
    }, {status:'delivered', error:null, candidate:{summary:review.summary,commit:null,tests:result.checks}});
  }
  function refreshAcceptance(id) {
    const task=forAction(id), m=task.multi;
    if (task.status!=='awaiting_approval' || m.phase!=='review' || m.revision<2 || m.acceptanceRevision?.revision===m.revision) {
      invalid(409,'当前工作区验收草案已就绪或不在待审阶段。');
    }
    m.next='plan'; m.phase='planning';
    const updated=persist(task,{status:'queued',approvedVersion:null,approvedAt:null,plan:null});
    schedule(); return updated;
  }
  function approve(id, version, actor) {
    const task = forAction(id), m = task.multi;
    if (task.status !== 'awaiting_approval' || version !== task.planVersion) invalid(409,'方案已变化，请核对当前版本。');
    if (m.phase==='review' && m.revision>1 && executor.reviseWorkspaceAcceptance && m.acceptanceRevision?.revision!==m.revision) {
      return refreshAcceptance(id);
    }
    if (!['team_review','review'].includes(m.phase)) invalid(409,'当前阶段不可确认。');
    history(m,'approved',{phase:m.phase,version,revision:m.revision,executionDigest:executionDigest(task),
      actor:typeof actor === 'string' && actor.trim() ? actor.trim().slice(0,120) : '工作台用户'});
    m.next = m.mode === 'reuse' ? 'integrate' : m.phase === 'team_review' ? 'plan' : 'build';
    m.phase = m.next === 'plan' ? 'planning' : m.next === 'build' ? 'implementing' : 'integration';
    const updated = persist(task,{status:'queued',approvedVersion:version,approvedAt:stamp(),error:null});
    schedule();
    return updated;
  }
  return {
    async trace(id) {
      const m = getMulti(id).multi;
      const driver = driverById(m.capabilityId);
      if (!driver?.readTrace || !m.qa?.trace) invalid(404,'本次验收没有执行记录。');
      return {bytes:await driver.readTrace({stateDir,runId:m.qa.runId,expectedDigest:m.qa.trace.sha256}),sha256:m.qa.trace.sha256};
    },
    async directory() { return {workspaces:spaces.list(),capabilities:await catalog(),defaultContract:defaultDriver.defaultContract(),drivers:driverChoices()}; },
    async create(input, project, title, description, modelPolicy, automatic=false) {
      if (!['build','reuse','auto'].includes(input.mode ?? 'build')) invalid(400,'工作区执行模式无效。');
      const space = await spaces.bind(input,project);
      const mode = input.mode ?? 'build';
      if (mode === 'auto' && (!input.workspaceId || input.sourceTaskId || input.capabilityId || input.contract)) {
        invalid(400,'自动模式需要已登记的工作区，能力及来源由主 Agent 判断。');
      }
      if (input.nativeRunId && (typeof input.nativeRunId !== 'string' || input.nativeRunId.length > 128)) invalid(400,'原生运行编号无效。');
      const id = input.capabilityId || (mode === 'build' ? defaultDriver.id : null);
      const available = mode === 'reuse' ? (await catalog()).filter(c => c.workspaceId === space.id &&
        (!id || c.id === id) && (!input.sourceTaskId || input.sourceTaskId === c.sourceTaskId)) : [];
      if (mode === 'reuse' && !available.length) invalid(409,'此工作区还没有已交付的相应能力。');
      const driver = driverById(id || available[0]?.id);
      if (mode !== 'auto' && !driver) invalid(400,'此工作区未登记此类验收器。');
      if (mode !== 'auto' && !matchesModules(driver,space.modules)) invalid(400,'该能力需要绑定以下工程标识：' + driver.modules.join('、'));
      let gate;
      if (mode === 'build' && driver.checkBaseline) {
        try { gate = await driver.checkBaseline(space.modules); } catch (e) {invalid(400,e.message);}
      }
      if (id && !driver.validateRunId(input.nativeRunId)) invalid(400,'原生运行编号格式无效。');
      const source = available.find(c => c.sourceTaskId === input.sourceTaskId);
      const contract = mode !== 'build' ? '' : input.contract ?? driver.defaultContract();
      if (mode === 'build') {
        if (typeof contract !== 'string' || contract.length > 32_000) invalid(400,'共享接口文本无效。');
        try {contractParts(contract,space.modules);} catch (e) {invalid(400,e.message);}
      }
      stopSignal().throwIfAborted();
      const multi = {workspaceId:space.id, workspaceName:space.name, gate, modules:space.modules, mode, requestedMode:mode, contract, revision:1,
        phase:'planning', next:'plan', capabilityId:id, sourceTaskId:source?.sourceTaskId,sourceRunId:source?.runId,
        nativeRunId:input.nativeRunId || null, proposal:null, lines:[], documents:[], history:[]};
      const seed = await bindExperience({id:randomUUID(),route:'multi', project,title,description,multi,modelPolicy,
        ...(automatic ? {lead:newLead(true)} : {}),
        status:'queued',createdAt:stamp(),plan:null,planVersion:0,approvedVersion:null,attempt:0},input);
      stopSignal().throwIfAborted();
      space.register();
      const {path:workspace,baseline} = space.modules[0];
      const task = persist({...seed,workspace,baseline});
      schedule(); return task;
    },
    async execute(queued) {
      const {next} = queued.multi;
      const task = update(queued.id, m => { m.phase = next === 'plan' ? 'planning' : next === 'build' ? 'implementing' : 'integration'; },
        {status:next === 'plan' ? 'planning' : 'implementing', attempt:queued.attempt+1});
      const signal = AbortSignal.any([stopSignal(),AbortSignal.timeout(runTimeoutMs)]);
      try {
        if (task.multi.capabilityId && !driverById(task.multi.capabilityId)) {
          throw new Error('缺少任务固定的验收驱动，请恢复原工作台接入后重试。');
        }
        if (next !== 'plan' && (task.approvedVersion !== task.planVersion || !task.approvedAt)) {
          throw new Error('当前方案尚未确认，无法执行。');
        }
        const approved = task.multi.history.findLast(entry=>entry.kind==='approved');
        if (next !== 'plan' && approved && Object.hasOwn(approved,'executionDigest') &&
            approved.executionDigest!==executionDigest(task)) {
          throw new Error('工作区、候选来源、验收器或各线方案与确认时不一致。');
        }
        if (next === 'plan') await prepare(task,signal);
        else if (next === 'build') await build(task,signal);
        else await integrate(task,signal);
      } catch (e) {
        if (task.lead && !signal.aborted) {
          const latest=getMulti(task.id);
          if (latest.multi.lines.some(l=>l.state==='blocked' && l.needsLead) ||
              (latest.multi.next==='integrate' && (latest.multi.review?.assessment==='needs_review' || latest.multi.qa?.status==='failed'))) {
            try {
              persist(latest,leadReturn(latest,e.message.slice(0,4000)));
              return;
            } catch (repeat) { e=repeat; }
          }
        }
        update(task.id, m => {m.phase='blocked';history(m,'blocked',{reason:e.message,next:m.next});}, {status:'blocked',error:e.message});
      }
    },
    approve, readPinned, refreshAcceptance, project,
    async historical(id,runId,kind) {
      const m=getMulti(id).multi;
      const entry=m.history.find(event=>event.kind==='integration_reopened' && event.qa?.runId===runId);
      if (!entry) invalid(404,'该验收记录不属于当前任务。');
      if (kind==='receipt') return {bytes:Buffer.from(JSON.stringify(entry.qa,null,2)+'\n')};
      const driver=driverById(m.capabilityId);
      if (!driver?.readTrace || !entry.qa.trace) invalid(404,'这轮验收没有执行轨迹。');
      const sha256=entry.qa.trace.sha256;
      return {bytes:await driver.readTrace({stateDir,runId,expectedDigest:sha256}),sha256};
    },
    retest(id,runId) {
      const task=forAction(id), m=task.multi;
      if (task.status!=='blocked' || m.next!=='integrate' || !m.qa || m.qa.runId!==runId) {
        invalid(409,'请在被退回的当前集成轮次上发起重验。');
      }
      history(m,'integration_reopened',{qa:m.qa,review:m.review,reviewThreadId:m.reviewThreadId,
        presentation:m.presentation,compatibility:m.compatibility,reason:task.error,revision:m.revision});
      Object.assign(m,{qa:null,review:null,reviewThreadId:null,presentation:null,compatibility:null,phase:'integration'});
      const updated=persist(task,{status:'queued',error:null});
      schedule(); return updated;
    },
    revise(id, {version,contract}) {
      const task = forAction(id), m = task.multi;
      const teamApproved = m.history.some(event => event.kind === 'approved' && event.phase === 'team_review');
      if (m.mode !== 'build' || !teamApproved || !['awaiting_approval','blocked'].includes(task.status) || version !== m.revision) {
        invalid(409,'仅可在组队已确认且尚未交付的任务上修订当前接口。');
      }
      if (typeof contract !== 'string' || !contract.trim() || contract.length>32_000 || m.contract === contract) invalid(400,'请填写有实质变化的共享接口。');
      let parts;
      try {parts = contractParts(contract,m.modules);} catch(e) {invalid(400,e.message);}
      const previous = contractParts(m.contract,m.modules);
      const affected = m.lines.filter(l => lineContract(parts,l.moduleId) !== lineContract(previous,l.moduleId)).map(l => l.moduleId);
      if (!affected.length) invalid(400,'各工程实际使用的接口条款均未变化。');
      history(m,'interface_changed',{from:m.revision,to:m.revision+1,affected,
        retained:m.lines.filter(l => !affected.includes(l.moduleId)).map(l=>l.moduleId),
        lines:structuredClone(m.lines), previousQa:m.qa, previousManifest:m.manifest, previousReview:m.review});
      for (const line of m.lines.filter(l => affected.includes(l.moduleId))) {
        Object.assign(line,{state:'pending',plan:null,candidate:null,worktree:null,planThreadId:null,implementationThreadId:null,error:null});
      }
      Object.assign(m,{revision:version+1, contract, qa:null,review:null,presentation:null,compatibility:null,manifest:null,phase:'planning',next:'plan'});
      if (task.lead) {
        task.lead.assignments=task.lead.assignments.filter(a=>!affected.includes(a.moduleId));
        task.lead.revision++;
      }
      const updated=persist(task,{status:'queued',approvedVersion:null,approvedAt:null,candidate:null,error:null,plan:null});
      schedule(); return updated;
    },
    retry(id) {
      const task=forAction(id);
      if (task.status!=='blocked') invalid(409,'只有阻塞的任务可重试。');
      const updated=persist(task,{status:'queued',error:null,executionStop:null});
      schedule(); return updated;
    },
    interrupt(task, reason) {
      task.multi.phase = 'blocked';
      for (const line of task.multi.lines) {
        if (['planning','implementing'].includes(line.state)) Object.assign(line, {state:'blocked', error:reason});
      }
      history(task.multi,'blocked',{reason, next:task.multi.next});
    },
    recover(task) {
      if (['planning','implementing'].includes(task.status)) {
        task.multi.phase='blocked';
        persist(task,{status:'blocked',error:'工作区执行中断，已保存完成的工作线，可从原任务重试。'});
      }
    }
  };
}
