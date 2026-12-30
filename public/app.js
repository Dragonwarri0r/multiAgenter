"use strict";

const byId = (id) => document.getElementById(id);
const form = byId("create-form");
const createDialog = byId("create-dialog");
const taskDialog = byId("task-dialog");
const projectFilter = byId("project-filter");
const blockedProjectsOnly = byId("blocked-projects-only");
const refreshButton = byId("refresh");
const taskHashPrefix = "#task=";
const missingLink = byId("missing-link");
const manualLink = byId("manual-link");
const taskLinkUrl = byId("task-link-url");
const copyStatus = byId("copy-link-status");
const statusNames = {
  queued: "等待规划",
  planning: "编写技术方案",
  awaiting_approval: "等待方案确认",
  implementing: "实施与自测",
  delivered: "已交付",
  pending_acceptance: "候选已生成，待验收",
  blocked: "执行受阻",
};
const laneDefinitions = [
  { id: "confirm", statuses: ["awaiting_approval","answered"], empty: "暂无待确认方案" },
  { id: "active", statuses: ["queued", "planning", "implementing"], empty: "暂无进行中的任务" },
  { id: "blocked", statuses: ["blocked","pending_acceptance"], empty: "当前没有阻塞任务" },
];
const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
let tasks = null;
let listSnapshot = null;
let detailSnapshot = null;
let selectedId = null;
let pendingTaskHash = null;
let detailTaskHash = null;
let missingTaskHash = null;
let copyRequest = 0;
let lastRequest = 0;
let actionPending = false;
let createPending = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function showMessage(node, text, kind) {
  node.textContent = text;
  node.hidden = !text;
  if (kind) node.dataset.kind = kind;
}

function describeError(error) {
  if (typeof error === "string") return error;
  return error?.message || "未收到错误详情";
}

function statusLabel(task) {
  if (task.lead?.pending && task.status !== "blocked") {
    return ({decide:"主 Agent 规划中",batch:"协作中",review:"待确认工作成果",answer:"主 Agent 已答复"})[task.lead.pending];
  }
  if (task.status === "pending_acceptance") return statusNames.pending_acceptance;
  if (task.multi) return workspaceStatus(task);
  if (task.route === "android-qa") return androidQaStatus(task);
  if (task.workflow && workflowStatus(task)) return workflowStatus(task);
  if (task.androidHandoff && task.androidHandoff.stage !== "development") return androidHandoffStatus(task);
  if (task.status === "queued" && task.approvedVersion != null) return "等待实施";
  return statusNames[task.status];
}

async function api(path, data) {
  const options = data === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
  const response = await fetch(path, { ...options, cache: "no-store" });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error ? describeError(payload.error) : (payload?.message || '请求失败（HTTP ' + response.status + '）'));
  }
  if (response.status === 204) return null;
  return response.json();
}

function timeNode(value) {
  const date = new Date(value);
  const node = element("time");
  if (value && Number.isFinite(date.getTime())) {
    node.dateTime = date.toISOString();
    node.textContent = dateFormatter.format(date);
    node.title = date.toLocaleString("zh-CN");
  }
  return node;
}

function displayTitle(task) {
  const title=task.title;
  if (task.delivery?.requestedRoute!=='auto' || !task.description?.startsWith(title) || title.length<=44) return title;
  const first=title.split(/[。！？]|[.!?]\s/u,1)[0].trim() || title;
  const chars=Array.from(first);
  return chars.length>44 ? chars.slice(0,43).join('')+'…' : first;
}

function card(task) {
  const node = element("button", "task-card");
  node.type = "button";
  node.dataset.task = task.id;
  const title=displayTitle(task);
  node.append(element("span", "task-title", title));
  if (task.delivery && task.status!=='answered' && typeof deliveryLine==='function') node.append(deliveryLine(task));
  else if (task.projectSource) node.append(element("span","source-tag",projectSummary(task.projectSource)));
  const autoTitle=task.delivery?.requestedRoute==='auto' && task.description?.startsWith(task.title);
  const summary = task.status === "blocked" ? describeError(task.error) :
    (task.lead?.history.at(-1)?.summary || task.plan?.summary || (autoTitle ? '' : task.description));
  if (summary) node.append(element("span", "card-summary", summary));
  if (task.multi && !task.lead?.pending) node.append(element("span", "ws-handoff", workspaceHandoff(task)));
  const meta = element("span", "card-meta");
  let label = statusLabel(task);
  if (!task.lead?.pending && !task.multi && task.route !== "android-qa" && task.status === "awaiting_approval" && (!task.workflow || task.workflow.phase === 'plan')) label = '审阅方案 v' + task.planVersion + ' →';
  if (task.status === "blocked" && task.route !== "android-qa" && !task.multi) label = "查看阻塞原因 →";
  meta.append(element("strong", "", label), timeNode(task.updatedAt));
  node.append(meta);
  return node;
}

function groupByProject(items) {
  const groups = new Map();
  for (const task of items) {
    if (!groups.has(task.project)) groups.set(task.project, []);
    groups.get(task.project).push(task);
  }
  return groups;
}

function renderBoard() {
  if (tasks === null) return;
  const focusId = document.activeElement?.dataset.task;
  const sources = tasks.filter((task) => !task.androidHandoff?.sourceId);
  const blockedProjects = blockedProjectsOnly.checked
    ? new Set(sources.filter((task) => ["blocked","pending_acceptance"].includes(task.status)).map((task) => task.project))
    : null;
  const items = sources.filter((task) =>
    (!projectFilter.value || task.project === projectFilter.value) &&
    (!blockedProjects || blockedProjects.has(task.project))
  );
  byId("blocked-projects-empty").hidden = !blockedProjectsOnly.checked || items.length > 0;
  for (const lane of laneDefinitions) {
    const matching = items.filter(task => {
      const pendingInput = task.workflow?.phase === 'inputs' && ['product', 'design'].some(k => task.workflow[k].state === 'review');
      return lane.statuses.includes(pendingInput && task.status !== 'blocked' ? 'awaiting_approval' : task.status);
    });
    byId(lane.id + "-count").textContent = matching.length;
    const children = [];
    for (const [project, projectTasks] of groupByProject(matching)) {
      const group = element("div", "group");
      group.append(element("h4", "", project), ...projectTasks.map(card));
      children.push(group);
    }
    byId(lane.id + "-items").replaceChildren(...(children.length ? children : [element("p", "empty", lane.empty)]));
  }
  const deliveries = items.filter((task) => task.status === "delivered");
  byId("delivered-count").textContent = deliveries.length;
  const rows = deliveries.map((task) => {
    const row = element("button", "delivery-row");
    row.type = "button";
    row.dataset.task = task.id;
    const ref=task.multi ? task.multi.workspaceName : (task.candidate?.commit ?? task.qa?.runs?.at(-1)?.candidate?.commit)?.slice(0, 10);
    const ratio=task.delivery && typeof countPassed==='function' ? countPassed(task.delivery)+'/'+task.delivery.items.length : '';
    row.append(element("span", "delivery-project", task.project), element("span", "task-title", displayTitle(task)),
      element("code", "", [ratio,ref].filter(Boolean).join(' · ')), timeNode(task.updatedAt));
    return row;
  });
  byId("delivered-items").replaceChildren(...(rows.length ? rows : [element("p", "empty", "尚无候选版本交付")]));
  if (focusId && !taskDialog.open) focusTask(focusId, { preventScroll: true });
}

function focusTask(id, options) {
  const button = Array.from(document.querySelectorAll("button[data-task]")).find((node) => node.dataset.task === id);
  (button || projectFilter).focus(options);
}

function renderProjects() {
  const selectedProject = projectFilter.value;
  const sources = tasks.filter((task) => !task.androidHandoff?.sourceId);
  const projects = [...new Set(sources.map((task) => task.project))].sort((a, b) => a.localeCompare(b, "zh-CN"));
  projectFilter.replaceChildren(new Option("全部项目", ""), ...projects.map((name) => new Option(name, name)));
  if (projects.includes(selectedProject)) projectFilter.value = selectedProject;
  byId("project-names").replaceChildren(...projects.map((name) => new Option(name, name)));
  byId("totals").textContent = projects.length + " 个项目 · " + sources.length + " 项任务";
}

async function refresh() {
  const request = ++lastRequest;
  refreshButton.disabled = true;
  try {
    const result = await api("/api/tasks");
    if (request !== lastRequest) return;
    if (!Array.isArray(result?.tasks)) throw new Error("任务列表格式有误");
    if (result.execution) receiveExecution(result.execution);
    const snapshot = JSON.stringify(result.tasks);
    if (listSnapshot !== snapshot) {
      tasks = [...result.tasks].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
      renderProjects();
      renderBoard();
      if (selectedId && taskDialog.open) {
        const task = tasks.find((item) => item.id === selectedId);
        if (task) renderDetail(task);
        else taskDialog.close();
      }
      listSnapshot = snapshot;
    }
    resolveTaskLink();
    byId("connection").textContent = "已连接";
    byId("connection").dataset.state = "ok";
    if (byId("notice").dataset.kind === "connection") showMessage(byId("notice"), "");
  } catch (error) {
    if (request !== lastRequest) return;
    byId("connection").textContent = "连接异常";
    byId("connection").dataset.state = "error";
    showMessage(byId("notice"), "任务列表刷新失败。" + describeError(error), "connection");
    if (listSnapshot === null) byId("totals").textContent = "等待读取任务列表";
  } finally {
    if (request === lastRequest) refreshButton.disabled = false;
  }
}

function section(title) {
  const node = element("section", "detail-section");
  node.append(element("h3", "", title));
  return node;
}

function factList(entries) {
  const list = element("dl", "facts");
  for (const [name, value] of entries) {
    if (value) list.append(element("dt", "", name), element("dd", "mono", value));
  }
  return list;
}

function addList(parent, title, items, ordered) {
  if (!items?.length) return;
  const list = element(ordered ? "ol" : "ul");
  list.append(...items.map((item) => element("li", "", item)));
  parent.append(element("h4", "", title), list);
}

function appendEvidence(parent, tests, viewKey) {
  for (const [index, test] of (tests || []).entries()) {
    const details = element("details", "test-result" + (test.passed ? "" : " failed"));
    const summary = element("summary");
    if (viewKey) {
      qaView(details, viewKey + "/" + index);
      qaView(summary, viewKey + "/" + index + "/summary");
    }
    summary.append(element("strong", "", test.passed ? "通过" : "失败"), element("code", "", test.command));
    details.append(summary, element("pre", "", test.output || "无输出"));
    parent.append(details);
  }
}

function renderDetail(task) {
  const qaTask = task.androidHandoff?.qaTaskId && tasks?.find(item => item.id === task.androidHandoff.qaTaskId);
  const snapshot = JSON.stringify([task, qaTask]);
  if (snapshot === detailSnapshot) return;
  detailSnapshot = snapshot;
  byId("detail-project").textContent = task.project;
  const title = element("h2", "", displayTitle(task));
  title.id = "detail-title";
  const content = byId("detail-content");
  const openCoordination=task.lead && new Set([...content.querySelectorAll('details')]
    .filter(box=>box.open && box.dataset.leadKey).map(box=>box.dataset.leadKey));
  const field = document.activeElement;
  const modelDetails = task.modelPolicy || task.modelRuns?.length ? content.querySelector(".model-audit") : null;
  const workspaceView = task.multi && rememberWorkspaceView(content);
  const oldQa = task.qa && content.querySelector(".qa-panel");
  const oldHandoff = task.androidHandoff && content.querySelector(".handoff-panel");
  const editing = field?.dataset.reviewField ? { name:field.dataset.reviewField, key:field.closest('.revision-form')?.dataset.revision,
    start:field.selectionStart, end:field.selectionEnd } : null;
  const description = section("任务描述");
  description.append(element("p", "", task.description));
  content.replaceChildren(title, element("p", "detail-status", statusLabel(task)), description);
  if (task.lead) renderLead(task,content,openCoordination);
  if (field?.id==='lead-note' && byId('lead-note')) {
    const next=byId('lead-note');
    next.focus({preventScroll:true});
    next.setSelectionRange(field.selectionStart,field.selectionEnd);
  }
  if (task.status!=='answered' && typeof renderDelivery === "function") renderDelivery(task,content);
  for (const source of (task.multi?.modules || [task]).map(m=>m.projectSource).filter(Boolean))
    content.append(projectPanel(source));
  if (!task.bootstrap && (task.experience?.length || (task.status === "delivered" && !task.androidHandoff?.sourceId))) {
    content.append(taskLibraryPanel(task));
  }
  if (task.androidHandoff && task.route !== "android-qa") renderAndroidHandoff(task, qaTask, content, oldHandoff, field);
  if (task.route !== "android-qa" && (task.modelPolicy || task.modelRuns?.length)) {
    content.append(taskModelAudit(task, Boolean(modelDetails?.open)));
  }
  if (task.multi) {
    renderWorkspaceTask(task, content, workspaceView);
    return;
  }
  if (task.route === "android-qa") {
    const actions = byId("detail-actions");
    actions.replaceChildren();
    actions.hidden = true;
    renderAndroidQa(task, content, oldQa, field);
    return;
  }
  if (task.workflow) renderStandardWorkflow(task, content);
  if (editing) {
    const next = content.querySelector('[data-review-field="' + editing.name + '"]');
    if (next && next.closest('.revision-form').dataset.revision === editing.key) {
      for (let box = next.closest('details'); box; box = box.parentElement?.closest('details')) box.open = true;
      next.focus({preventScroll:true});
      if (typeof editing.start === 'number') next.setSelectionRange(editing.start, editing.end);
    }
  }
  if (task.error && !task.androidHandoff) {
    const error = section("阻塞原因");
    error.append(element("p", "error", describeError(task.error)));
    if (task.failureTests?.length) {
      error.append(element("h4", "", "本次自测结果"));
      appendEvidence(error, task.failureTests);
    }
    content.append(error);
  }
  if (task.plan) {
    const plan = section("技术方案 v" + task.planVersion);
    if (task.approvedVersion === task.planVersion && task.approvedAt) {
      const approved = element("p", "detail-status", "已确认 · ");
      approved.append(timeNode(task.approvedAt));
      plan.append(approved);
    }
    if (task.bootstrap) plan.append(element("p", "muted", "框架自举 · 只允许通用源码与合成样例。确认方案只授权生成候选和执行列出的自测。合并、归档和版本切换需另行操作。"));
    plan.append(element("p", "", task.plan.summary));
    if (task.lead && task.plan.updates?.length) addList(plan,"本版纳入的补充要求",task.plan.updates,false);
    const prior=task.lead && task.delivery?.history.findLast(item=>item.stage==='plan' && item.plan);
    if (prior && task.status==='awaiting_approval') {
      const diff=element('details','review-node');
      diff.append(element('summary','','与上一版对照 · v'+prior.version+' → v'+task.planVersion));
      for (const [key,title] of [['steps','步骤'],['tests','自测命令']]) {
        const before=prior.plan[key], after=task.plan[key];
        const removed=before.filter(item=>!after.includes(item));
        const added=after.filter(item=>!before.includes(item));
        if (removed.length) addList(diff,'移除的'+title,removed,false);
        if (added.length) addList(diff,'新增的'+title,added,false);
      }
      diff.append(element('p','field-help','原方案 · '+prior.plan.summary));
      plan.append(diff);
    }
    if (task.plan.packages) renderWorkPackages(task.plan, plan, task.planVersion, task.workflow?.planInputs);
    else addList(plan, "实施步骤", task.plan.steps, true);
    addList(plan, "自测计划", task.plan.tests, false);
    if (task.plan.document) plan.append(documentLink(task, task.plan.document));
    content.append(plan);
  }
  if (task.candidate && !task.androidHandoff) {
    const candidate = section("候选版本与自测");
    candidate.append(element("p", "", task.candidate.summary), factList([["候选提交", task.candidate.commit]]));
    appendEvidence(candidate, task.candidate.tests);
    content.append(candidate);
  }
  if (!task.androidHandoff) {
    const location = section("执行现场");
    location.append(factList([["工程目录", task.workspace], ["基线提交", task.baseline], ["工作树", task.worktree],
      ["方案会话", task.planThreadId], ["实施会话", task.implementationThreadId]]));
    content.append(location);
  }
  if (task.previousAttempts?.length) {
    const history = section("重试记录");
    for (const attempt of task.previousAttempts) {
      const details = element("details", "test-result");
      const summary = element("summary", "", "第 " + attempt.attempt + " 次执行 · ");
      summary.append(timeNode(attempt.endedAt));
      details.append(summary, element("p", "", attempt.error), factList([["工作树", attempt.worktree], ["会话", attempt.threadId]]));
      appendEvidence(details, attempt.tests);
      history.append(details);
    }
    content.append(history);
  }
  const actions = byId("detail-actions");
  const action = task.status === "awaiting_approval" && !task.lead?.pending && (!task.workflow || task.workflow.phase === 'plan') ? "approve" :
    task.status === "blocked" && !task.androidHandoff && !task.candidate ? "retry" : null;
  actions.replaceChildren();
  actions.hidden = !action;
  if (action) {
    const button = element("button", "primary", action === "approve" ? "确认 v" + task.planVersion + " 并开始实施" : "重试任务");
    button.type = "button";
    button.disabled = actionPending;
    button.addEventListener("click", () => runAction(task, action));
    actions.append(button);
  }
}

async function runAction(task, action, input) {
  if (actionPending) return;
  actionPending = true;
  const actionButton = () => byId("detail-actions").querySelector("button") ||
    (task.androidHandoff && selectedId === task.id && byId("detail-content").querySelector(".handoff-retry"));
  const pendingButton = actionButton();
  if (pendingButton) pendingButton.disabled = true;
  showMessage(byId("action-error"), "");
  try {
    const body=input ?? (action === "approve" ? { planVersion: task.planVersion } : {});
    const actor=task.delivery && byId("delivery-actor")?.value?.trim();
    if (actor && ['approve','confirm','confirm-work','revise-design','acceptance'].includes(action)) body.actor=actor;
    await api("/api/tasks/" + encodeURIComponent(task.id) + "/" + action, body);
    const messages = {acceptance:"已更新验收项，保留原候选和未受影响的结论。",approve:task.multi ? "已确认工作区方案 v" + task.planVersion + "。" : "已确认方案 v" + task.planVersion + "，任务已交给开发 Agent。", retry:"已提交重试。", confirm:"已记录本版确认。", 'revise-design':"已提交设计改版。", 'revise-contract':"已提交接口变更，工作台将重新核对受影响的工作线。", 'retest-integration':"已保存上轮审阅记录，正在以同一批候选重新验收。"};
    if (action==='replan') leadDrafts.delete(task.id);
    showMessage(byId("notice"), messages[action] || (action==='replan'?'已交回主 Agent。':'已确认本次工作成果。'), "success");
    if (["approve", "retry"].includes(action) && taskDialog.open && selectedId === task.id &&
        !(action === "retry" && task.androidHandoff)) taskDialog.close();
  } catch (error) {
    if (taskDialog.open && selectedId === task.id) showMessage(byId("action-error"), describeError(error));
    else showMessage(byId("notice"), describeError(error), "error");
  } finally {
    actionPending = false;
    const button = actionButton();
    if (button) button.disabled = false;
    await refresh();
  }
}

function resetCopyLink() {
  copyRequest++;
  manualLink.hidden = true;
  taskLinkUrl.value = "";
  copyStatus.textContent = "";
}

byId("copy-task-link").addEventListener("click", async () => {
  const request = ++copyRequest;
  const url = location.origin + "/" + taskHashPrefix + encodeURIComponent(selectedId);
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    if (!taskDialog.open || request !== copyRequest) return;
    copyStatus.textContent = "无法自动复制，请手动复制下方链接。";
    manualLink.hidden = false;
    taskLinkUrl.value = url;
    taskLinkUrl.focus();
    taskLinkUrl.select();
    return;
  }
  if (!taskDialog.open || request !== copyRequest) return;
  manualLink.hidden = true;
  copyStatus.textContent = "已复制";
});

function openTask(task, hash = null) {
  selectedId = task.id;
  detailTaskHash = hash;
  detailSnapshot = null;
  resetCopyLink();
  showMessage(byId("action-error"), "");
  renderDetail(task);
  if (taskDialog.open) taskDialog.querySelector("[autofocus]").focus();
  else taskDialog.showModal();
}

function registerTaskLink() {
  const hash = location.hash;
  pendingTaskHash = hash.startsWith(taskHashPrefix) ? hash : null;
  missingLink.hidden = true;
  missingTaskHash = null;
  if (detailTaskHash || pendingTaskHash) {
    detailTaskHash = null;
    if (taskDialog.open) taskDialog.close();
  }
}

function resolveTaskLink() {
  const hash = pendingTaskHash;
  if (!hash || hash !== location.hash) return;
  pendingTaskHash = null;
  let id;
  try {
    id = decodeURIComponent(hash.slice(taskHashPrefix.length));
  } catch {
    // A malformed escape is a missing link after a successful list read.
    id = null;
  }
  const task = id && tasks.find((item) => item.id === id);
  if (task) openTask(task, hash);
  else {
    missingTaskHash = hash;
    missingLink.hidden = false;
  }
}

function clearTaskHash(hash) {
  if (hash && hash === location.hash) {
    history.replaceState(history.state, "", location.pathname + location.search);
  }
}

byId("dismiss-missing-link").addEventListener("click", () => {
  missingLink.hidden = true;
  clearTaskHash(missingTaskHash);
  missingTaskHash = null;
  projectFilter.focus();
});
document.querySelector("main").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-task]");
  if (!button) return;
  const task = tasks.find((item) => item.id === button.dataset.task);
  if (task) openTask(task);
});
taskDialog.addEventListener("close", () => {
  // A previous close event can arrive after navigation reopened the dialog.
  if (taskDialog.open) return;
  const previous = selectedId;
  selectedId = null;
  resetCopyLink();
  clearTaskHash(detailTaskHash);
  detailTaskHash = null;
  if (previous) focusTask(previous);
});
for (const button of document.querySelectorAll("[data-close]")) {
  button.addEventListener("click", () => button.closest("dialog").close());
}
function openTaskCreation() {
  if (executionLocked()) return;
  if (projectFilter.value && !form.elements.project.value) form.elements.project.value = projectFilter.value;
  createDialog.showModal();
  updateAndroidHandoffForm();
  openModelForm();
  loadLibraryChoices();
  if (typeof loadProjectPresets === 'function') loadProjectPresets();
  if (typeof updateDeliveryForm === 'function') updateDeliveryForm();
}
byId("new-task").addEventListener("click", openTaskCreation);
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (createPending) return;
  const handoff = androidHandoffSelected();
  const values = new FormData(form);
  const data = handoff ? { route: byId("delivery-route").value, description: (values.get("description") || "").trim() } :
    Object.fromEntries(Array.from(values, ([name, value]) => [name, value.trim()]));
  if (data.route==='auto' && !data.title) delete data.title;
  for (const [name, value] of Object.entries(data)) {
    if (!value) {
      showMessage(byId("create-error"), "请填写完整的任务信息。");
      form.elements[name].focus();
      return;
    }
  }
  createPending = true;
  form.querySelector('[type="submit"]').disabled = true;
  showMessage(byId("create-error"), "");
  try {
    if (executionLocked()) throw new Error("全局调度已停止，请先在项目墙恢复调度。");
    Object.assign(data, submittedModel(data.route));
    if (handoff) Object.assign(data, androidHandoffSubmission());
    if (data.route === 'multi') Object.assign(data, workspaceSubmission());
    if (!handoff && data.route !== 'multi' && typeof projectSubmission === 'function') Object.assign(data, projectSubmission());
    if (typeof deliveryInput === "function") Object.assign(data,deliveryInput(data.route));
    const experience = byId("library-source");
    if (!experience.disabled && experience.value) {
      data.experienceSourceId = experience.value;
      data.experienceRef = experience.selectedOptions[0].dataset.ref;
    }
    const result = await api("/api/tasks", data);
    const task = result?.task;
    form.reset();
    if (createDialog.open) createDialog.close();
    if (projectFilter.value !== (task?.project || data.project)) projectFilter.value = "";
    const nextStep = {auto:"主 Agent 正在核对路线和验收项。", standard: "主 Agent 正在准备组队提案。", "android-qa": "打开任务即可提交候选 APK。", multi:"主 Agent 正在核对工作区和执行计划。"};
    showMessage(byId("notice"), "已创建「" + (task?.title ? displayTitle(task) : data.title) + "」，" + (nextStep[data.route] || "等待生成技术方案。"), "success");
    await refresh();
  } catch (error) {
    if (createDialog.open) showMessage(byId("create-error"), describeError(error));
    else showMessage(byId("notice"), describeError(error), "error");
  } finally {
    createPending = false;
    form.querySelector('[type="submit"]').disabled = executionLocked();
  }
});
refreshButton.addEventListener("click", refresh);
projectFilter.addEventListener("change", renderBoard);
blockedProjectsOnly.addEventListener("change", renderBoard);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
window.addEventListener("hashchange", () => {
  registerTaskLink();
  if (pendingTaskHash) refresh();
});
registerTaskLink();
refresh();
setInterval(() => { if (!document.hidden && !refreshButton.disabled) refresh(); }, 3500);
