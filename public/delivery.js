'use strict';

const routeNames = {auto:'主 Agent 选路',quick:'快速交付',standard:'标准团队',multi:'跨工程', 'android-qa':'独立 QA'};
const observationNames = {self:'开发自测',native:'TestManager',device:'独立真机','frame-average':'独立复算',integration:'集成验收'};
const countPassed = d=>d.items.filter(i=>i.status==='passed').length;
const needsPlan = (d,i)=>i.method==='device' || i.method==='frame-average' && d.plan?.id!=='aec-result-origin';
function deliveryInput(route) {
  if (!['auto','quick','standard'].includes(route)) return {};
  const deviceChecks=byId('device-checks').value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
  return deviceChecks.length ? {deviceChecks} : {};
}
function deliveryLine(task) {
  const d=task.delivery;
  const line=element('span','delivery-line');
  const gap=d.items.find(i=>i.status==='failed') || d.items.find(i=>i.status!=='passed' && needsPlan(d,i));
  line.append(element('code','',[task.projectSource?.version,task.baseline?.slice(0,8)].filter(Boolean).join(' · ') || (task.multi ? '接口 v'+task.multi.revision : routeNames[d.route])),
    element('strong','',countPassed(d)+'/'+d.items.length+' 项'),
    element('span',gap?'item-warn':'',gap ? (gap.status==='failed'?'修复 ':'待接计划 · ')+gap.title : routeNames[d.route]));
  return line;
}
function observationRow(i,d) {
  const row=element('div','observation');
  const status=i.status==='passed'?'已通过':i.status==='failed'?'未通过':needsPlan(d,i)?'缺计划':'待验证';
  row.append(element('span','item-verdict '+(i.status==='passed'?'item-pass':i.status==='failed'||needsPlan(d,i)?'item-warn':''),status));
  const body=element('div');
  body.append(element('strong','',i.title));
  const meta=[i.id,'v'+i.version,observationNames[i.method],i.commit?.slice(0,8),i.nativeRunId || i.runId,i.device,i.checkerDigest && '判定 '+i.checkerDigest.slice(0,8)].filter(Boolean).join(' · ');
  body.append(element('p','field-help',meta));
  if (i.detail) body.append(element('p','field-help',i.detail));
  if (i.evidence?.length) {
    const links=element('div','library-links');
    for (const file of i.evidence) {
      const a=element('a','design-source',file.name==='testmanager-report.json'?'原生报告':file.name);
      a.href='/api/tasks/'+i.taskId+'/android-runs/'+i.runId+'/evidence/'+encodeURIComponent(file.name);
      a.title=file.sha256; a.target='_blank'; a.rel='noopener'; links.append(a);
    }
    body.append(links);
  }
  row.append(body);
  return row;
}
function checkEditor(task) {
  const d=task.delivery;
  const box=element('details','delivery-edit');
  box.append(element('summary','','补充或修订独立观察'));
  const picker=element('select');
  picker.setAttribute('aria-label','选择要修订的观察');
  picker.append(new Option('新增真机观察',''));
  for(const i of d.items.filter(i=>i.method==='device')) picker.append(new Option(i.title,i.id));
  const frame=d.plan?.id==='aec-result-origin' && !d.items.some(i=>i.method==='frame-average');
  if (frame) picker.append(new Option('复核既有首跑与冷启动的每帧耗时','frame-average'));
  const title=element('textarea');
  title.rows=2; title.maxLength=240; title.placeholder='写下可核对的预期结果';
  title.setAttribute('aria-label','独立验收预期');
  const warning=element('p','field-help');
  const submit=element('button','secondary','确认变更并重验');
  submit.type='button';
  function update() {
    const extra=picker.value==='frame-average';
    title.hidden=extra;
    title.value=d.items.find(i=>i.id===picker.value)?.title || '';
    warning.textContent=extra?'按原包和原运行重算，保留原生结论。':'保留原候选和其他结论。新观察缺少独立计划时，任务将回到待验收。';
    submit.disabled=!extra;
  }
  picker.addEventListener('change',update);
  title.addEventListener('input',()=>{submit.disabled=!title.value.trim();});
  submit.addEventListener('click',()=>runAction(task,'acceptance',{version:d.version,actor:'工作台操作者',
    ...(picker.value==='frame-average'?{method:'frame-average'}:{method:'device',id:picker.value,title:title.value.trim()})}));
  update(); box.append(picker,title,warning,submit);
  return box;
}
function renderDelivery(task,container) {
  const d=task.delivery;
  const replay=task.androidHandoff?.qaPlan?.id==='aec-result-origin' && task.androidHandoff.qaTaskId && task.candidate &&
    ['defect','passed'].includes(task.androidHandoff.stage);
  if (!d && !replay) return;
  const box=element('section','delivery-panel');
  if (d) {
    const head=element('div','delivery-head');
    head.append(element('h3','',(d.requestedRoute==='auto'&&d.route!=='auto'?'主 Agent 选择 · ':'')+routeNames[d.route]),
      element('strong','',countPassed(d)+' / '+d.items.length+' 项通过'));
    box.append(head,element('p','delivery-reason',d.reason));
    const trail=[task.baseline?.slice(0,10),...d.modules].filter(Boolean);
    box.append(element('p','field-help',trail.join(' · ')));
    if (d.confirmations.length) box.append(element('p','field-help','确认顺序　'+d.confirmations.join(' → ')));
    if (task.status==='pending_acceptance') box.append(element('p','item-warn','候选已生成。请接入对应的独立计划，源码和自测已保留。'));
    const details=element('details','observation-list');
    details.open=task.status==='pending_acceptance'||task.status==='blocked'||task.status==='awaiting_approval';
    details.append(element('summary','','验收项 v'+d.version+' · '+(d.plan?.ref || '逐项依据')));
    for(const i of d.items) details.append(observationRow(i,d));
    for(const a of d.approvals) {
      const stage=({plan:'技术方案',acceptance:'验收项',team:'组队',product:'需求',design:'设计'})[a.stage] || a.stage;
      const who=element('p','field-help',stage+' v'+a.version+' · '+a.actor+' · ');
      if (a.at) who.append(timeNode(a.at)); details.append(who);
    }
    for (const h of d.history) if(h.previous) details.append(element('p','field-help','修订前 · '+h.previous.id+' · '+h.previous.title));
    box.append(details);
    if (task.status==='awaiting_approval' || task.workflow?.phase==='inputs' ||
        task.candidate && !task.multi && !task.qa && ['delivered','pending_acceptance'].includes(task.status)) {
      const actor=element('label','delivery-actor','确认人');
      const input=element('input');
      input.id='delivery-actor'; input.maxLength=120; input.placeholder='工作台操作者（可选署名）';
      actor.append(input);
      box.append(actor);
    }
    if (task.candidate && !task.multi && !task.qa && ['delivered','pending_acceptance'].includes(task.status)) box.append(checkEditor(task));
  }
  if (replay) {
    const button=element('button','ws-text-action','用原始证据复核每帧耗时');
    button.type='button';
    const result=element('div','replay-result');
    result.setAttribute('role','status');
    button.addEventListener('click',async()=>{
      button.disabled=true;
      result.textContent='正在核对固定包、设备和运行…';
      try {
        const proof=await api('/api/tasks/'+task.id+'/acceptance/frame-average');
        const extra=proof.delivery.items.find(i=>i.method==='frame-average');
        result.replaceChildren(element('p',extra.status==='passed'?'item-pass':'item-warn',
          '只读复核 · '+proof.summary.passed+'/'+proof.summary.total+' 项通过 · 历史结论保留'),observationRow(extra,proof.delivery));
      } catch(e) { result.replaceChildren(element('p','error',describeError(e))); }
      finally {button.disabled=false;}
    });
    box.append(button,result);
  }
  container.append(box);
}

let deliverySelection=0;
function updateDeliveryForm() {
  const route=byId('delivery-route').value;
  form.elements.title.required=route!=='auto';
  form.elements.title.placeholder=route==='auto'?'选填，默认取需求首行':'这次要交付什么？';
  const help=byId('route-help');
  help.dataset.autoHint ??= help.textContent;
  help.hidden=route!=='auto';
  byId('delivery-checks').hidden=!['quick','standard','auto'].includes(route);
  const auto=route==='auto' && !androidHandoffSelected();
  const holder=byId('auto-bindings');
  holder.hidden=!auto;
  const ticket=++deliverySelection;
  holder.replaceChildren();
  api('/api/delivery/options').then(async available=>{
    if (ticket!==deliverySelection) return;
    const routes=byId('delivery-route');
    const device=routes.querySelector?.('option[value="android-qa"]');
    const states=available.routes || {};
    for (const [id,state] of Object.entries(states)) {
      const option=routes.querySelector?.('option[value="'+id+'"]');
      if (option) { option.disabled=!state.available; option.title=state.reason || ''; }
    }
    if (device) device.disabled=device.hidden=!available.deviceInstalled;
    const toggle=byId('android-handoff');
    // A disappearing preset must not turn an explicit handoff into an ordinary task.
    toggle.disabled=!available.android && !toggle.checked;
    toggle.dataset.unavailable=available.android?'':'true';
    updateProjectCheck();
    const reason=androidHandoffSelected() && !available.android ? '真机登记已失效，请恢复登记或取消真机交接。' : states[route]?.reason;
    help.hidden=route!=='auto' && !reason;
    const unavailable=[...new Set(Object.values(states).map(s=>s.reason).filter(Boolean))];
    help.textContent=reason || [auto && help.dataset.autoHint,'已检测到 '+available.tools.join(' / '),...unavailable].filter(Boolean).join(' · ');
    if (!auto) return;
    const preset=available.android;
    if (preset) holder.append(wsButton(preset.name+' · 真机计划',async()=>{
      const toggle=byId('android-handoff');
      toggle.checked=true;
      toggle.dispatchEvent(new Event('change'));
      await readAndroidHandoffOptions();
      if (androidHandoffSelected()) byId('android-handoff-project').value=preset.id;
      updateLibraryChoices();
    },'ws-text-action'));
    if (states.multi?.available===false) return;
    let catalog;
    try { catalog=await fetchWorkspaces(); }
    catch { if (ticket===deliverySelection) help.textContent+=' · 工作区目录暂不可用'; return; }
    if (ticket!==deliverySelection) return;
    for(const ws of catalog.workspaces) holder.append(wsButton(ws.name+' · 多仓',()=>{
      form.elements.project.value=ws.name;
      byId('delivery-route').value='multi';
      updateAndroidHandoffForm(); updateProjectCheck(); updateDeliveryForm();
      prepareWorkspaceForm(ws.id,undefined,'auto');
    },'ws-text-action'));
  }).catch(()=>{ if (ticket===deliverySelection) byId('route-help').textContent='未能读取工具登记。提交时会重新核对。'; });
}
document.addEventListener('DOMContentLoaded',()=>{
  byId('delivery-route').addEventListener('change',updateDeliveryForm);
  byId('android-handoff').addEventListener('change',updateDeliveryForm);
  form.addEventListener('reset',()=>queueMicrotask(updateDeliveryForm));
});

const leadDrafts = new Map();
const leadIssueNames={boundary:'职责不清',input:'缺少输入',capability:'能力不足',scope:'范围或约定有变'};
const leadBriefNames={boundary:'职责边界',needs:'需要上游提供',handoff:'交给下游',guidance:'本轮指导'};
const leadMemberName=node=>[node.moduleId,node.owner,node.id].filter(Boolean).join(' · ');
function appendLeadBrief(box,node) {
  for (const [key,label] of Object.entries(leadBriefNames)) {
    if (node[key]) box.append(element('p','doc-body',label+'　'+node[key]));
  }
}
function appendLeadDecision(panel,item) {
  for (const problem of item.problems || []) {
    panel.append(element('p','item-warn',leadMemberName(problem)+' · '+(leadIssueNames[problem.issue] || '需要协调')));
  }
  panel.append(element('p','doc-body',item.summary));
  if (item.reason) panel.append(element('p','field-help',item.reason));
}
// Show recorded evidence, even when the latest proposal has changed the staffing.
// A selected prefix alone does not prove that restoration or verification succeeded.
function appendRecoveryLog(box,runs) {
  box.append(element('summary','','实施断点 · '+runs.length+' 条记录'));
  for (const run of runs.slice().reverse()) {
    const title=run.attempt ? '第 '+run.attempt+' 次执行' : '恢复决定';
    const selected=run.prefix.length ? '选择复用 '+run.prefix.length+' 段'+(run.acceptDraft?'（含草稿）':'') : '从基线开始';
    const state={pending:'待执行',running:'执行中',rejected:'选择已拒绝',superseded:'已被替换',
      interrupted:'执行中断',failed:'未生成候选',succeeded:'已生成候选'}[run.state];
    box.append(element('p','',[title,selected,state].filter(Boolean).join(' · ')));
    if (run.reason) box.append(element('p','field-help',run.reason));
    for (const node of run.nodes || []) {
      const origin='来自第 '+node.attempt+' 次执行';
      const status=node.state==='draft'?'草稿':'已完成';
      box.append(element('p','field-help',[leadMemberName(node),origin,status].join(' · ')));
    }
    if (run.tests?.length) {
      const passed=run.tests.filter(t=>t.passed===true).length;
      box.append(element('p',passed===run.tests.length?'field-help':'item-warn',
        '已执行自测 '+run.tests.length+' 条，通过 '+passed+' 条'));
    }
    if (run.review) box.append(element('p','doc-body','只读复核　'+run.review.summary));
    if (['failed','rejected'].includes(run.state) && run.error) box.append(element('p','error',run.error));
  }
}
function renderLead(task,content,expanded) {
  const {lead,id}=task;
  const panel=section('主 Agent · 本次安排');
  function disclosure(key) {
    const box=element('details','review-node');
    box.dataset.leadKey=id+'/'+key;
    box.open=expanded?.has(box.dataset.leadKey) || false;
    return box;
  }
  const latest=lead.history.at(-1);
  if (latest) appendLeadDecision(panel,latest);
  const states={queued:'待派工',running:'执行中',done:'已完成',review:'待确认',blocked:'受阻',superseded:'已被替换',returned:'交回主 Agent'};
  for (const job of lead.work) {
    const row=disclosure(job.id);
    row.open ||= ['review','blocked'].includes(job.state);
    row.append(element('summary','',[job.id,job.owner,states[job.state],leadIssueNames[job.issue]].filter(Boolean).join(' · ')),
      element('p','',job.goal));
    if (job.modules.length) row.append(element('p','field-help',job.modules.join(' · ')));
    if (job.inputs?.length) row.append(element('p','field-help','固定输入　'+job.inputs.join('、')));
    appendLeadBrief(row,job);
    if (job.summary) row.append(element('p','doc-body',job.summary));
    if (job.error) row.append(element('p','error',job.error));
    if (job.threadId) row.append(element('p','field-help','会话 '+job.threadId));
    if (job.kind==='product' && job.artifact) {
      row.append(element('pre','doc-body',job.artifact.body),documentLink(task,job.artifact));
    } else if (job.kind==='design' && job.artifact) {
      const base='/api/tasks/'+encodeURIComponent(id)+'/designs/'+job.version;
      const link=element('a','design-source','下载设计源稿 v'+job.version);
      link.href=base+'/source';
      const image=element('img','design-preview');
      image.src=base+'/preview'; image.alt='设计预览 v'+job.version;
      row.append(link,image);
    }
    if (job.state==='review' && lead.pending==='review') {
      const accept=element('button','secondary','确认此产物 v'+job.version);
      accept.type='button';
      accept.addEventListener('click',()=>runAction(task,'confirm-work',{revision:lead.revision,jobId:job.id}));
      row.append(accept);
    }
    panel.append(row);
  }
  const rows=task.multi ? task.multi.lines.flatMap(line=>{
    const override=lead.assignments.filter(r=>r.moduleId===line.moduleId);
    if (override.length) return override;
    if (line.assignments?.length && line.plan) return line.assignments;
    return (line.contributors || []).map(c=>({...c,moduleId:line.moduleId}));
  }) : lead.assignments;
  for (const row of rows) {
    const title=[row.moduleId,row.owner,row.steps ? '步骤 '+row.steps.map(n=>n+1).join('、') : row.objective].filter(Boolean).join(' · ');
    if (!Object.keys(leadBriefNames).some(key=>row[key])) {
      panel.append(element('p','field-help',title));
      continue;
    }
    const detail=disclosure('assignment/'+title);
    detail.append(element('summary','',title));
    appendLeadBrief(detail,row);
    panel.append(detail);
  }
  if (lead.review || task.multi?.proposal?.review) panel.append(element('p','field-help','提交前另开只读会话复核。'));
  const runs=lead.history.map(item=>item.recovery).filter(Boolean);
  const hasCheckpoints=runs.some(run=>run.nodes?.length);
  if (hasCheckpoints) {
    const log=disclosure('recovery');
    appendRecoveryLog(log,runs);
    panel.append(log);
  }
  if (lead.exchanges?.length) {
    const log=disclosure('exchanges');
    log.append(element('summary','','节点对话 · '+lead.exchanges.length+' 次'));
    for (const event of [...lead.exchanges].reverse()) {
      const entry=element('p','field-help',leadMemberName(event.from)+' → '+leadMemberName(event.to)+' · '+
        (event.escalated ? '交回主 Agent' : '已直接答复'));
      entry.append(timeNode(event.at));
      log.append(entry,element('p','doc-body','问　'+event.question),element('p','doc-body','答　'+event.answer));
    }
    panel.append(log);
  }
  if (lead.history.length>1) {
    const log=disclosure('history');
    log.append(element('summary','','安排变化与补充情况'));
    for (const item of lead.history.slice(0,-1).reverse()) {
      const entry=element('div');
      entry.append(timeNode(item.at),element('span','field-help',item.kind==='user'?' · 用户补充':''));
      appendLeadDecision(entry,item);
      for (const row of item.assignments || []) {
        if (row.guidance) entry.append(element('p','field-help',row.owner+' · 本轮指导　'+row.guidance));
      }
      log.append(entry);
    }
    panel.append(log);
  }
  if (!task.candidate && !task.candidateCheckpoint && task.status!=='delivered' && (task.multi?.phase!=='integration' || lead.pending)) {
    const label=element('label','','补充情况');
    const input=element('textarea');
    input.id='lead-note';
    input.rows=2; input.maxLength=4000;
    input.placeholder='补充新发现、调整要求，或让主 Agent 继续';
    input.value=leadDrafts.get(id) || '';
    const send=element('button','secondary','交回主 Agent');
    send.type='button'; send.disabled=!input.value.trim();
    input.addEventListener('input',()=>{leadDrafts.set(id,input.value);send.disabled=!input.value.trim();});
    send.addEventListener('click',()=>runAction(task,'replan',{revision:lead.revision,note:input.value.trim()}));
    label.append(input);
    if (hasCheckpoints) label.append(element('span','field-help',
      (task.status==='blocked'?'按原要求继续请使用「重试任务」。':'')+'提交补充情况会使原断点失效。'));
    panel.append(label,send);
  }
  content.append(panel);
}
