// Rendered inside a task's existing detail dialog. All role output is plain text.
const workflowLabels = { team: '组队提案', product: '产品需求', design: '交互设计', plan: '技术方案', implementation: '实施与自测', delivered: '已交付', inputs: '需求与设计' };
const nodeLabels = { pending: '待上游就绪', queued: '已排队', running: '执行中', review: '待确认', approved: '已确认', blocked: '受阻' };
let revisionDraft;

function workflowStatus(task) {
  if (!task.workflow || ['blocked', 'delivered'].includes(task.status)) return null;
  const w = task.workflow;
  if (w.phase === 'inputs') {
    const pending = ['product', 'design'].filter(k => w[k].state === 'review');
    return pending.length ? '待确认 · ' + pending.map(k => workflowLabels[k]).join('、') : '产品与设计对齐中';
  }
  if (w.phase === 'team') return w.team.state === 'review' ? '待确认 · 组队提案' : '主 Agent 正在组队';
  return null;
}

function documentLink(task, doc) {
  const wrapper = element('div');
  const link = element('a','design-source','下载 ' + (doc.tool || 'Docspace') + ' ' + (doc.kind === 'requirement' ? '需求' : '技术方案') + ' v' + doc.version);
  link.href = '/api/tasks/' + encodeURIComponent(task.id) + '/documents/' + doc.kind + '/' + doc.version;
  link.download = ''; wrapper.append(link, factList([['文档路径',doc.path]]));
  return wrapper;
}

function renderStandardWorkflow(task, content) {
  const w = task.workflow;
  const body = section('标准团队流程');
  const columns = element('div', 'review-nodes');
  body.append(columns);
  for (const key of ['team', 'product', 'design']) {
    const node = w[key];
    const panel = element('details', 'review-node');
    panel.open = node.state === 'review' || (key === 'design' && w.phase === 'plan');
    const heading = element('summary', 'review-head');
    heading.append(element('strong', '', workflowLabels[key]), element('span', 'review-state', (node.version ? 'v' + node.version + ' · ' : '') + nodeLabels[node.state]));
    panel.append(heading);
    const art = node.artifact;
    if (art) {
      if (art.summary) panel.append(element('p', '', art.summary));
      if (key === 'team') {
        for (const role of art.roles) {
          const row = element('div', 'role-row');
          row.append(element('strong', '', role.owner), element('span', '', role.deliverable + ' · ' + role.acceptance));
          panel.append(row);
        }
      } else if (key === 'product') {
        panel.append(element('pre', 'doc-body', art.body), documentLink(task, art));
      } else {
        const base = '/api/tasks/' + encodeURIComponent(task.id) + '/designs/' + node.version;
        const preview = element('a'); preview.href = base + '/preview'; preview.target = '_blank'; preview.rel = 'noopener';
        const img = element('img', 'design-preview'); img.src = preview.href; img.loading = 'lazy'; img.alt = '查看设计稿 v' + node.version + ' 的完整预览'; preview.append(img);
        const source = element('a', 'design-source', '下载可编辑源稿'); source.href = base + '/source'; source.download = '';
        panel.append(preview, source);
        for (const part of node.parts || []) {
          const screen = art.spec.screens.find(s => s.id === part.id);
          const row = element('div', 'role-row');
          row.append(element('strong', '', screen?.title || part.id), element('span', '', part.approvedAt ? '确认于 v' + part.approvedVersion : '待确认'));
          if (!part.approvedAt && node.state === 'review') row.append(workflowButton('确认此分区', task, 'confirm', { stage: key, version: node.version, parts: [part.id] }));
          panel.append(row);
        }
        if (['inputs','plan','delivered'].includes(w.phase) && ['approved','review'].includes(node.state)) {
          panel.append(revisionForm(task, node));
        }
      }
      if (node.state === 'review') panel.append(workflowButton(key === 'team' ? '确认组队并并行派工' : '确认' + workflowLabels[key] + ' v' + node.version,
        task, 'confirm', { stage: key, version: node.version }));
    }
    if (node.error) panel.append(element('p', 'error', node.error));
    columns.append(panel);
  }
  if (w.events?.length) {
    const history = element('details', 'review-node');
    history.append(element('summary', '', '版本与确认记录（' + w.events.length + '）'));
    const list = element('ul');
    const names = { started:'开始执行', ready:'待审阅', confirmed:'已确认', reopened:'重新打开', blocked:'受阻', retried:'重试', interrupted:'中断', delivered:'已交付' };
    for (const e of w.events.slice().reverse()) {
      const line = element('li', '', (workflowLabels[e.stage] || e.stage || '') + ' ' + (names[e.kind] || e.kind) + (e.version ? ' · v' + e.version : ''));
      const context = [e.parts?.join('、'),e.reason,e.actor].filter(Boolean);
      if (context.length) line.append(element('span', '', ' · ' + context.join(' · ')));
      line.append(timeNode(e.at));
      list.append(line);
    }
    history.append(list); body.append(history);
  }
  for (const old of w.history ?? []) {
    if (!old.artifact) continue;
    const archived = element('details', 'review-node');
    archived.append(element('summary', '', '历史' + workflowLabels[old.stage] + ' v' + old.version));
    archived.append(element('p', '', old.artifact.summary));
    if (old.stage === 'design') {
      const link = element('a','design-source','查看当时的设计快照');
      const base = '/api/tasks/' + encodeURIComponent(task.id) + '/designs/' + old.version;
      link.href = base + '/preview'; link.target = '_blank'; link.rel = 'noopener';
      const source = element('a', 'design-source', '下载历史源稿 v' + old.version);
      source.href = base + '/source'; source.download = '';
      archived.append(link, ' · ', source);
    } else if (old.artifact.packages) {
      renderWorkPackages(old.artifact, archived, old.version, old.inputs);
      if (old.artifact.document) archived.append(documentLink(task, old.artifact.document));
    }
    body.append(archived);
  }
  content.append(body);
}

function renderWorkPackages(plan, sectionNode, version, inputs) {
  if (inputs?.product && inputs?.design) {
    const pins = element('details', 'review-node');
    pins.append(element('summary', '', '方案输入 · 需求 v' + inputs.product.version + ' · 设计 v' + inputs.design.version));
    pins.append(factList([['基线提交', inputs.baseline], ['需求引用', inputs.product.ref], ['设计引用', inputs.design.ref]]));
    sectionNode.append(pins);
  }
  for (const p of plan.packages) {
    const row = element('details', 'review-node');
    row.append(element('summary', '', p.id + (p.preparedVersion === version ? ' · 本版编写' : ' · 沿用 v' + p.preparedVersion)));
    row.append(element('p', 'ref', '设计依赖 · ' + p.dependsOn.join('、')));
    addList(row, '开发步骤', p.steps, true);
    addList(row, '验收条目', p.acceptance, false);
    sectionNode.append(row);
  }
}

function workflowButton(label, task, action, data) {
  const button = element('button', 'secondary', label);
  button.type = 'button'; button.disabled = actionPending;
  button.addEventListener('click', () => runAction(task, action, { ...data, actor: '工作台用户' }));
  return button;
}
function revisionForm(task, node) {
  const key = task.id + ':' + node.version;
  const draft = revisionDraft?.key === key ? revisionDraft : { key, note:'', part:node.parts[0]?.id };
  const box = element('details', 'revision-form'); box.dataset.revision = key;
  box.open = draft.open ?? Boolean(draft.note);
  box.addEventListener('toggle', () => {
    if (box.isConnected && revisionDraft?.key === key) revisionDraft.open = box.open;
  });
  box.append(element('summary', '', '修改一个设计分区'));
  const selectLabel = element('label', '', '影响范围');
  const select = element('select'); select.dataset.reviewField = 'part';
  for (const p of node.parts) select.add(new Option(node.artifact.spec.screens.find(s => s.id === p.id)?.title || p.id, p.id));
  select.value = draft.part; selectLabel.append(select);
  const noteLabel = element('label', '', '改版意见');
  const input = element('textarea'); input.dataset.reviewField = 'note'; input.rows = 2; input.maxLength = 2000; input.value = draft.note; noteLabel.append(input);
  const submit = element('button', 'secondary', '提交改版'); submit.type = 'button';
  const update = () => { revisionDraft = { key, note:input.value, part:select.value, open:box.open }; submit.disabled = !input.value.trim() || actionPending; };
  select.addEventListener('change', update); input.addEventListener('input', update); update();
  submit.addEventListener('click', () => runAction(task, 'revise-design', { version:node.version, parts:[select.value], note:input.value.trim(), actor:'工作台用户' }));
  box.append(selectLabel, noteLabel, submit);
  return box;
}
