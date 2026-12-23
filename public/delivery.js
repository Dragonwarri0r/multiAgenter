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
  byId('route-help').hidden=route!=='auto';
  byId('delivery-checks').hidden=!['quick','standard','auto'].includes(route);
  const auto=route==='auto' && !androidHandoffSelected();
  const holder=byId('auto-bindings');
  holder.hidden=!auto;
  const ticket=++deliverySelection;
  holder.replaceChildren();
  api('/api/delivery/options').then(async available=>{
    if (ticket!==deliverySelection) return;
    const help=byId('route-help');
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
    help.textContent=reason || ['已检测到 '+available.tools.join(' / '),...unavailable].join(' · ');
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
