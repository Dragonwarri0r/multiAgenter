import { randomUUID } from 'node:crypto';
import { createTaskQueue } from './src/core/queue.mjs';
import { automaticQuickRoute, automaticSingleRepo, quickAttemptHistory } from './src/core/recovery.mjs';
import { openTasks } from './src/adapters/sqlite/tasks.mjs';
import { basename, resolve } from 'node:path';
import { createStandardFlow, standardWorkflow } from './p2/workflow.mjs';
import { createMultiFlow } from './p4/flow.mjs';
import { driverById, driverChoices } from './p4/registry.mjs';
import { createDeviceServices, deviceInstalled } from './src/app/optional.mjs';
import { projectHandoff } from './src/app/handoff-view.mjs';
import { createTurnSelector, modelJournal, publicationPolicy } from './agents/task-models.mjs';
import { createExecutor, resumeCandidate } from './executor.mjs';
import { createExecutionControl } from './agents/execution-control.mjs';
import { archiveFeature, libraryRecords, libraryScopes, loadArchive, openLibraryFile, selectExperience } from './docspace/library.mjs';
import { describeFeature } from './docspace/feature.mjs';
import { createProjectRegistry } from './projects/registry.mjs';
import { acceptPlan, contractFor, reviseObservation, summary } from './delivery/contract.mjs';
import { candidateChanges, replayFrameAverage, verifyRun } from './delivery/qa.mjs';
import { createQuickFlow } from './src/workflows/quick.mjs';
import { createLeadFlow, newLead } from './src/workflows/lead.mjs';
import { installedTools, supportedTools, checkRoute, routeAvailability } from './src/app/capabilities.mjs';
import { availableTools } from './delivery/routing.mjs';
import { deliveryRecord } from './delivery/receipts.mjs';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function field(value, name, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new RequestError(400, name + '不能为空，且最多允许 ' + maxLength + ' 个字符。');
  }
  return value.trim();
}

const now = () => new Date().toISOString();

export function createController({ stateDir, executor: suppliedExecutor, sdkClient, readModelContext, resolveWorkspace, androidServices, handoffServices, multiServices, origin, runTimeoutMs = 30 * 60_000 }) {
  if (!Number.isInteger(runTimeoutMs) || runTimeoutMs < 1 || runTimeoutMs > 2_147_483_647) {
    throw new Error('单次执行时限需要是正整数毫秒，且不超过 2147483647。');
  }
  stateDir = resolve(stateDir);
  const store = openTasks(stateDir);
  const {db, upsert, byId, androidBindings, listRows, nextRow} = store;
  const journal = modelJournal(db);
  const executor = suppliedExecutor ?? createExecutor({stateDir, client:sdkClient,
    selectModel:createTurnSelector({readContext:readModelContext,journal})});
  const abort = new AbortController();
  const control = createExecutionControl(db, RequestError);
  const stopSignal = () => AbortSignal.any([abort.signal, control.signal()]);
  let closed = false;
  const deviceWaits = new Map();
  const standard = createStandardFlow({ get, save, schedule, stateDir, executor, stopSignal, runTimeoutMs, RequestError,
    requirePilot:task=>handoff.requirePilot(task) });

  const { android, handoff } = createDeviceServices({
    get, save, stateDir, stopSignal, runTimeoutMs, RequestError, androidServices, handoffServices, bind:bindQa,
  });

  const projects = createProjectRegistry(stateDir,resolveWorkspace,list);
  const multi = createMultiFlow({ db, get, list, save, schedule, executor, resolveWorkspace:projects.bind, stateDir,
    RequestError, stopSignal, runTimeoutMs, origin, services:multiServices, bindExperience });

  async function bindExperience(task, input) {
    if (task.bootstrap) {
      if (input.experienceSourceId !== undefined || input.experienceRef !== undefined)
        throw new RequestError(409,'框架自举禁止引用业务经验。');
      return task;
    }
    if (input.experienceSourceId !== undefined && (typeof input.experienceSourceId !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(input.experienceSourceId) || task.route === 'android-qa')) {
      throw new RequestError(400, '项目经验需要有效的来源开发任务。');
    }
    if (input.experienceRef !== undefined && (!input.experienceSourceId || typeof input.experienceRef !== 'string' || !input.experienceRef)) {
      throw new RequestError(400, '经验版本需要对应的来源任务。');
    }
    const bindings = androidBindings.all();
    const experience = await selectExperience(stateDir, task, input.experienceSourceId, input.experienceRef, bindings);
    if (task.multi) {
      for (const pin of experience) pin.modules = task.multi.modules.filter(m => pin.scope === task.multi.workspaceId ||
        libraryScopes({workspace:m.path,projectSource:m.projectSource},bindings).includes(pin.scope)).map(m=>m.id);
    }
    return experience.length ? {...task, experience} : task;
  }

  function save(task, changes) {
    control.checkWrite();
    const updated = { ...task, ...changes, updatedAt: now() };
    upsert.run(updated.id, JSON.stringify(updated));
    return updated;
  }

  function get(id) {
    const row = byId.get(id);
    if (!row) throw new RequestError(404, '找不到这项任务。');
    return JSON.parse(row.data);
  }

  function list() {
    return listRows.all().map(row => JSON.parse(row.data));
  }

  function bindQa(source, qa) {
    const data = source.androidHandoff;
    db.exec('BEGIN IMMEDIATE');
    try {
      const id = randomUUID();
      save({id, project:source.project, title:'独立 QA · ' + source.title, description:source.description,
        route:'android-qa', workspace:source.workspace, baseline:source.baseline, createdAt:now(),
        androidHandoff:{sourceId:source.id, manifestDigest:data.manifest.digest, commit:source.candidate.commit}}, {
        status:'implementing', attempt:0, error:null, candidate:null, qa,
      });
      const bound = save(source, {androidHandoff:{...data, qaTaskId:id}});
      db.exec('COMMIT');
      return bound;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function persistCandidate(task, candidate) {
    const changes=candidateChanges(task,candidate);
    if (task.workflow) changes.workflow={...task.workflow,runId:null,phase:'acceptance',
      candidateInputs:{...task.workflow.planInputs,planVersion:task.planVersion}};
    return save(task,changes);
  }

  const executeQuick = createQuickFlow({
    stateDir, executor, save, stopSignal, runTimeoutMs, shutdown:abort.signal, persistCandidate,
    requirePilot:task => handoff.requirePilot(task),
    discoverTools:suppliedExecutor ? null : task => availableTools(stateDir,task),
  });
  const lead = createLeadFlow({get,save,schedule,executor,control,stopSignal,runTimeoutMs,RequestError,
    discoverTools:suppliedExecutor ? null : task=>availableTools(stateDir,task)});

  function waitForDevice(task) {
    const timer = setTimeout(() => {
      deviceWaits.delete(task.id);
      if (closed || control.paused) return;
      const current = get(task.id);
      if (current.status === 'implementing' && current.androidHandoff.stage === 'qa') {
        save(current, {status:'queued'});
        schedule();
      }
    }, handoffServices?.devicePollMs ?? 5000).unref();
    deviceWaits.set(task.id, timer);
  }

  async function continueHandoff(queued) {
    let task = save(queued, {status:'implementing', error:null});
    const signal = AbortSignal.any([stopSignal(), AbortSignal.timeout(runTimeoutMs)]);
    try {
      if (!task.candidate) {
        handoff.requirePilot(task);
        const recover = handoffServices?.resumeCandidate ?? resumeCandidate;
        const candidate = await recover({stateDir, task, signal});
        signal.throwIfAborted();
        persistCandidate(task, candidate);
        return;
      }
      const child = await handoff.execute(task, android, signal);
      // The Android flow has a separate run deadline. Its verified result is durable.
      stopSignal().throwIfAborted();
      task = get(task.id);
      if (task.delivery && ['passed','defect'].includes(child.qa.phase)) {
        const changes=await verifyRun(task,child,android.artifact);
        signal.throwIfAborted();
        if (task.workflow) changes.workflow={...task.workflow,phase:changes.status==='delivered'?'delivered':'acceptance'};
        save(task,changes);
      } else if (child.status === 'delivered' && child.qa.phase === 'passed') {
        save(task, {status:'delivered', error:null, androidHandoff:{...task.androidHandoff, stage:'passed', retryable:false}});
      } else if (child.qa.phase === 'defect') {
        save(task, {status:'blocked', error:child.error, androidHandoff:{...task.androidHandoff, stage:'defect', retryable:false}});
      } else if (child.qa.waitingForDevice) {
        save(task, {error:child.error || '等待已登记 Pixel 5 就绪并释放租约。'});
        waitForDevice(task);
      } else {
        save(task, {status:'blocked', error:child.error || '独立 QA 环境需恢复后重试。'});
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        task = get(task.id);
        save(task, {status:'blocked', error:String(error.message || error)});
      }
    }
  }

  const driverIds = JSON.stringify(driverChoices().map(driver=>driver.id));
  const missingDriver = task => task.multi?.capabilityId && !driverById(task.multi.capabilityId);
  const queue = createTaskQueue({
    control, shutdown:abort.signal,
    peek() {
      const row = nextRow.get(handoff.owner(),driverIds);
      return row && JSON.parse(row.data);
    },
    async execute(task, signal) {
      try { await projects.recheck(task); }
      catch (e) {
        if (!signal.aborted && (!task.lead || get(task.id).lead.revision===task.lead.revision)) {
          // Preflight can fail before the first routing decision or a later quick attempt.
          const unstarted=['auto','quick'].includes(task.route) && automaticSingleRepo(task);
          const stopped=unstarted ? {executionStop:{at:now(),previousStatus:'queued',stage:'preflight'}} : {};
          save(task,{...stopped,status:'blocked',error:e.message});
        }
        return;
      }
      signal.throwIfAborted();
      if (task.androidHandoff && (task.candidate || task.candidateCheckpoint)) return continueHandoff(task);
      const dispatch = () => {
        if (task.lead?.pending) return lead.execute(task);
        if (task.route === 'multi') return multi.execute(task);
        if (task.route === 'standard') return standard.execute(task);
        return executeQuick(task);
      };
      if (!task.lead) return dispatch();
      if (get(task.id).lead.revision!==task.lead.revision) return;
      return lead.run(task,dispatch);
    },
  });
  function schedule() { queue.schedule(); }

  // A killed executor may have left a partial tree. Preserve it and require an explicit retry.
  for (const task of list()) {
    if (missingDriver(task)) continue;
    if (task.route === 'multi') multi.recover(task);
    else if (task.route === 'android-qa') android.recover(task);
    else if (task.androidHandoff && !handoff.owns(task)) continue;
    else if (task.status === 'implementing' && task.androidHandoff && (task.candidate || task.candidateCheckpoint)) {
      save(task, {status:'queued'});
    } else if (task.route === 'standard') standard.recover(task);
    else if (task.status === 'planning' || task.status === 'implementing') {
      save(task, { status: 'blocked', error: '上次控制进程在执行中中断。现场已保留，可重试本次执行。' });
    }
  }
  function markStopped(at, reason) {
    const tasks = list();
    const owned = new Set(tasks.filter(handoff.owns).map(task => task.id));
    const active = ['queued','planning','implementing'];
    const affectedSources = new Set(tasks.filter(task => owned.has(task.id) && active.includes(task.status)).map(task => task.id));
    const affected = tasks.filter(task => {
      if (missingDriver(task) || (task.route==='android-qa' && !deviceInstalled)) return false;
      if (task.androidHandoff?.sourceId) {
        return owned.has(task.androidHandoff.sourceId) && (active.includes(task.status) ||
          affectedSources.has(task.androidHandoff.sourceId) && task.qa.phase === 'waiting_device');
      }
      return active.includes(task.status) && (!task.androidHandoff || owned.has(task.id));
    });
    for (const task of affected) {
      const previousStatus = task.status;
      if (task.route === 'standard') standard.interrupt(task, reason);
      if (task.route === 'multi') multi.interrupt(task, reason);
      if (task.route === 'android-qa') task.qa.phase = 'waiting_device';
      save(task, {status:'blocked', error:reason, executionStop:{at, previousStatus}});
    }
    return affected.length;
  }
  function cancelDeviceWaits() {
    for (const timer of deviceWaits.values()) clearTimeout(timer);
    deviceWaits.clear();
  }
  const isBusy = () => Boolean(queue.busy() || android.busy() || deviceWaits.size);
  const executionState = () => control.snapshot(isBusy());
  function project(task) {
    const view=projectHandoff(journal.project(task));
    const delivery=deliveryRecord(view);
    return delivery ? {...view,delivery} : view;
  }
  async function checkedChild(task) {
    if (!task.androidHandoff?.qaTaskId || !handoff.owns(task)) throw new RequestError(409,'需要原工作台保存的 Android 来源卡。');
    const child=get(task.androidHandoff.qaTaskId);
    await handoff.readPinned(task.id,task.androidHandoff.manifest.version,stopSignal());
    const run=child.qa?.runs?.at(-1);
    if (!run || (await android.artifact(child.id,run.id,'apk')).sha256!==task.androidHandoff.apk.sha256)
      throw new RequestError(409,'无法核对本次真机运行的安装包。');
    return child;
  }
  schedule();
  const api = {
    executionState,
    stopAll() { control.stop(markStopped); cancelDeviceWaits(); return executionState(); },
    resumeExecution() { control.resume(isBusy()); schedule(); return executionState(); },
    list:() => list().map(task => project(multi.project(task))), get:id => project(get(id)), workspaceHistory:multi.historical,retestIntegration:multi.retest,refreshWorkspaceAcceptance:multi.refreshAcceptance, workspaceTrace:multi.trace, workspaceDirectory:multi.directory, reviseContract:multi.revise, readWorkspaceDocument:multi.readPinned,
    confirm:(...args)=>projectHandoff(standard.confirm(...args)), reviseDesign:(...args)=>projectHandoff(standard.reviseDesign(...args)),
    replan:(...args)=>projectHandoff(lead.replan(...args)), confirmWork:(...args)=>projectHandoff(lead.confirm(...args)),
    startAndroidRun:android.start, readAndroidArtifact:android.artifact, discoverAndroidDevices:android.discoverDevices,
    androidHandoffOptions:handoff.options, readAndroidHandoffManifest:handoff.readPinned,
    projectLibrary:() => libraryRecords(stateDir),
    registeredProjects:projects.directory, projectPreflight:projects.preflight, readProjectEvidence:projects.evidence,
    async deliveryOptions() {
      const installed = await installedTools(stateDir);
      const android = installed.documents === 'Docspace' ? handoff.preset() : null;
      return {tools:supportedTools(installed),routes:routeAvailability(installed),android,deviceInstalled};
    },
    async replayAcceptance(id) {
      const task=get(id);
      return replayFrameAverage(task,await checkedChild(task),android.artifact);
    },
    async reviseAcceptance(id,input) {
      const task=get(id);
      if (task.androidHandoff) handoff.requirePilot(task);
      const delivery=reviseObservation(task,input);
      let changes={delivery,status:summary(delivery).failed?'blocked':'pending_acceptance'};
      if (input.method==='frame-average') {
        const child=await checkedChild(task);
        changes=await verifyRun(task,child,android.artifact,delivery);
      }
      const current=get(id);
      if (current.updatedAt!==task.updatedAt || current.delivery?.digest!==task.delivery.digest)
        throw new RequestError(409,'候选或验收项已经变化，请刷新。');
      if (task.workflow) changes.workflow={...task.workflow,phase:changes.status==='delivered'?'delivered':'acceptance'};
      return project(save(task,changes));
    },
    async featureArchive(id) {
      const task = get(id);
      if (task.bootstrap) return {archive:null};
      const archive = await loadArchive(stateDir,task);
      if (archive || task.status !== 'delivered' || task.androidHandoff?.sourceId) return {archive};
      const {applies,practice} = await describeFeature(task,get,abort.signal,stateDir);
      return {archive:null,draft:{applies,practice}};
    },
    openArchive:(id,generation,kind) => byId.get(id)
      ? openLibraryFile(stateDir,libraryScopes(get(id))[0],id,generation,kind) : projects.openImport(id,generation,kind),
    async archive(id,input) {
      const task = get(id);
      if (task.bootstrap) throw new RequestError(409,'框架自举不进入业务经验库。');
      if (task.status !== 'delivered' || task.androidHandoff?.sourceId) throw new RequestError(409,'请从已交付的来源任务归档。');
      const baseVersion = input.baseVersion ?? 0;
      if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) throw new RequestError(400,'经验版本无效。');
      const signal = stopSignal();
      const draft = await loadArchive(stateDir,task,true) || await describeFeature(task,get,signal,stateDir);
      const applies = field(input.applies ?? draft.applies,'适用条件',240);
      const practice = field(input.practice ?? draft.practice,'可复用做法',1600);
      return archiveFeature({stateDir,task,body:draft.body,locations:draft.locations,applies,practice,baseVersion,signal});
    },
    async create(input) {
      const pilot = handoff.configure(input);
      const description = field(input.description, '任务描述', 16000);
      const autoSpace=input.route==='auto' && input.workspaceId && !input.project ?
        (await multi.directory()).workspaces.find(ws=>ws.id===input.workspaceId) : null;
      const autoProject=input.route==='auto' && typeof input.workspace==='string' ? basename(input.workspace) : undefined;
      const projectName = field(input.project ?? pilot?.projectName ?? autoSpace?.name ?? autoProject, '项目名称', 120);
      const title = field(input.title ?? (pilot || input.route==='auto' ? description.split(/\r?\n/, 1)[0].slice(0, 240) : undefined), '任务标题', 240);
      let modelPolicy;
      if (input.route !== 'android-qa') {
        try { modelPolicy = publicationPolicy(input.model, title, description); }
        catch (error) { throw new RequestError(400, error.message); }
      }
      const multiRoute = input.route === 'multi' || (input.route==='auto' && input.workspaceId);
      let tools;
      if (!suppliedExecutor && !sdkClient && input.route !== 'android-qa') {
        try {
          const installed = await installedTools(stateDir);
          checkRoute(installed, multiRoute ? 'multi' : input.route ?? 'quick', Boolean(pilot));
          tools = supportedTools(installed, Boolean(pilot));
        } catch (error) { throw new RequestError(503, error.message); }
      }
      if (multiRoute) {
        if (pilot || input.requireIndependentQA || input.deviceChecks) throw new RequestError(409,'多工程真机要求请绑定对应的独立集成计划。');
        return multi.create(input.route==='auto'?{...input,route:'multi',mode:'auto'}:input, projectName, title, description, modelPolicy, input.route==='auto' || input.mode==='auto');
      }
      const directory = field(pilot?.workspace ?? input.workspace, '工程目录', 4096);
      const route = input.route ?? 'quick';
      if (!['auto','quick', 'standard', 'android-qa'].includes(route)) throw new RequestError(400, '请选择自动、快速、标准或 Android 独立验收流程。');
      let repo;
      try { repo = await projects.bind(directory); }
      catch (error) { throw new RequestError(error.status || 400, error.message); }
      if (repo.bootstrap && (route==='android-qa' || pilot || input.requireIndependentQA || input.deviceChecks))
        throw new RequestError(409,'框架自举不能绑定业务设备或业务验收计划。');
      if (input.projectRevision && repo.projectSource?.revision !== input.projectRevision)
        throw new RequestError(409,'工程预检已过期，请重新核对基线。');
      if (repo.projectSource && (route === 'android-qa' || pilot))
        throw new RequestError(409,'该工程尚未登记独立验收计划，不能复用其他工程的 Android 验收。');
      if (pilot && (repo.workspace !== pilot.workspace || repo.baseline !== pilot.baseline))
        throw new RequestError(409, '登记工程当前 Git 根或提交与已确认的 Android 隔离基线不符。');
      const baselineSource = pilot?.baselineSourceTaskId
        ? await handoff.inheritBaseline(pilot, android.artifact, stopSignal()) : undefined;
      if (closed) throw new RequestError(503, '控制进程正在关闭。');
      control.checkWrite();
      const seed = await bindExperience({id:randomUUID(), project:projectName, title, description, route, modelPolicy, ...repo,
        ...(pilot ? {androidHandoff:handoff.initial(pilot,input,baselineSource)} : {}), createdAt:now()}, input);
      if (closed) throw new RequestError(503, '控制进程正在关闭。');
      const task = save(seed, {
        ...(route==='auto'?{lead:newLead()}:{}),
        ...(route!=='android-qa'?{delivery:contractFor(seed,input,tools)}:{}),
        ...(route === 'standard' ? { workflow: standardWorkflow() } : {}),
        ...(route === 'android-qa' ? { qa:await android.baseState(input.qaProfile) } : {}),
        status: route === 'android-qa' ? 'awaiting_approval' : 'queued', plan: null, planVersion: 0, approvedVersion: null, approvedAt: null,
        candidate: null, worktree: null, error: null, failureTests: [], previousAttempts: [],
        attempt: 0, planThreadId: null, implementationThreadId: null,
      });
      schedule();
      return projectHandoff(task);
    },
    approve(id, planVersion, actor) {
      const task = get(id);
      if (task.lead?.pending) throw new RequestError(409,'主 Agent 正在处理或等待补充信息，请先核对当前工作。');
      if (task.androidHandoff && task.route !== 'android-qa') handoff.requirePilot(task);
      if (task.route === 'android-qa') throw new RequestError(409, 'Android 任务需提交固定候选 APK 进行独立验收。');
      if (task.route === 'multi') return multi.approve(id, planVersion, actor);
      if (task.route === 'standard') return projectHandoff(standard.approve(id, planVersion, actor));
      if (task.status !== 'awaiting_approval' || task.planVersion !== planVersion) {
        throw new RequestError(409, '任务状态或方案版本已更新，请刷新后查看。');
      }
      const approvedAt=now();
      const approved = save(task, { approvedVersion: planVersion, approvedAt, status: 'queued',
        delivery:acceptPlan(task,actor,approvedAt) });
      schedule();
      return projectHandoff(approved);
    },
    retry(id) {
      const task = get(id);
      if (task.route === 'android-qa') throw new RequestError(409, '请在原 Android 任务中提交候选并复验。');
      if (task.androidHandoff) {
        handoff.requirePilot(task);
        if (task.status !== 'blocked' || task.androidHandoff.retryable === false)
          throw new RequestError(409, '当前交接不能复用该候选重试。');
        if (task.candidate || task.candidateCheckpoint) {
          const queued = save(task, {status:'queued', error:null, executionStop:null});
          schedule();
          return projectHandoff(queued);
        }
      }
      if (task.route === 'multi') return multi.retry(id);
      if (task.status === 'blocked' && task.executionStop?.previousStatus === 'queued') {
        // Queued work never consumed an attempt or a role/document revision.
        const queued = save(task, {status:'queued', error:null, executionStop:null});
        schedule();
        return projectHandoff(queued);
      }
      if (task.route === 'standard') return projectHandoff(standard.retry(id));
      if (task.status !== 'blocked') throw new RequestError(409, '只有阻塞的任务可以重试。');
      const previous = { attempt: task.attempt, error: task.error, worktree: task.worktree,
        threadId: task.approvedVersion === null ? task.planThreadId : task.implementationThreadId,
        tests: task.failureTests, endedAt: task.updatedAt };
      const changes = task.approvedVersion === null ? { planThreadId: null } : { implementationThreadId: null };
      const queued = save(task, { ...changes, status: 'queued', error: null, worktree: null, failureTests: [],
        ...(automaticQuickRoute(task) ? {previousAttempts:quickAttemptHistory(task),executionStop:null,rejectedRecoveryAttempt:undefined}
          : {previousAttempts:[...task.previousAttempts, previous]}) });
      schedule();
      return projectHandoff(queued);
    },
    async close() {
      closed = true;
      cancelDeviceWaits();
      abort.abort();
      try { await Promise.all([queue.idle(), android.close()]); } finally { store.close(); }
    },
  };
  const create = api.create;
  api.create = async (...args) => control.run(() => create(...args));
  for (const key of ['approve','retry','confirm','confirmWork','replan','reviseDesign','reviseContract','reviseAcceptance','refreshWorkspaceAcceptance','retestIntegration','archive']) {
    const action = api[key];
    api[key] = (...args) => control.run(() => action(...args));
  }
  return api;
}
