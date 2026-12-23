// P3 and P4 already own the checks and their lifecycle. Project their current
// records without copying a second writable state into the task journal.
function verdict(check) {
  return check?.passed===true ? 'passed' : check?.passed===false ? 'failed' : 'pending';
}

export function deliveryRecord(task) {
  if (task.delivery) return task.delivery;
  const {qa,multi:m,route,title,description}=task;
  const base={request:{title,description},route,requestedRoute:route,history:[],approvals:[],confirmations:[]};
  if (route==='android-qa' && qa?.plan?.cases?.length) {
    const run=qa.runs.at(-1);
    const version=qa.plan.version;
    const terminal=run && ['passed','failed'].includes(run.status);
    const report=run?.evidence?.find(e=>e.name==='testmanager-report.json');
    const items=qa.plan.cases.map(c=>{
      const check=terminal && run.checks.find(row=>row.caseId===c.id);
      return {id:c.id,title:c.title,version,independent:true,method:'native',status:verdict(check),
        taskId:task.id,runId:run?.id,nativeRunId:run?.native?.runId,commit:run?.candidate.commit,
        apk:run?.candidate.sha256,device:run?.device.serial,detail:check?.detail || c.expected,
        evidence:report ? [{name:report.name,sha256:report.sha256}] : []};
    });
    return {...base,version,items,plan:{ref:qa.plan.native?.planRef || qa.plan.id,digest:qa.plan.digest},
      modules:['Android','TestManager'],reason:'按固定候选和计划列出最近一次运行，历次证据保留在下方。'};
  }
  if (route==='multi' && m) {
    const qa=m.qa;
    const version=m.revision;
    const candidates=(qa?.manifest || m.manifest || []).map(({moduleId,commit})=>({moduleId,commit}));
    const checks=qa?.checks?.length ? qa.checks : [{id:'integration',detail:'等待独立集成回执'}];
    const items=checks.map((check,index)=>({id:check.id || 'integration-'+index,title:check.title || check.id || '集成检查',detail:check.detail,version,
      independent:true,method:'integration',status:verdict(check),runId:qa?.runId,candidates}));
    const approvals=m.history.filter(h=>h.kind==='approved').map(h=>({
      at:h.at,version:h.version,actor:h.actor,stage:h.phase==='team_review'?'team':'plan'}));
    return {...base,items,approvals,version,modules:m.modules.map(mod=>mod.id),plan:{ref:m.capabilityId},
      confirmations:m.mode==='reuse'?['复用提案']:['组队','各工程方案与验收条件'],
      reason:m.mode==='reuse'?'复用固定候选，对本次输入独立验收。':'依照共享接口核对各工程候选和独立集成回执。'};
  }
}
