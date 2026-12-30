"use strict";

let executionState = null;
let executionAction = null;
let modelContext = null;
let contextRead = null;
const manualChoice = "__manual__";

function executionLocked() {
  return Boolean(executionState?.paused || executionAction === "stop");
}

function paintExecution() {
  const paused = executionLocked();
  const stopping = executionState?.stopping || executionAction === "stop";
  byId("execution-bar").dataset.state = paused ? "paused" : executionState ? "running" : "unknown";
  byId("execution-state").textContent = stopping ? "正在停止任务" : paused ? "调度已停止" : executionState ? "调度运行中" : "调度状态待核对";
  byId("execution-info").textContent = stopping ? "正在回收执行现场" : paused ?
    (executionState.affected || 0) + " 项任务受影响，恢复后可按卡重试" : "";
  const resume = byId("resume-execution");
  resume.hidden = !paused;
  resume.disabled = Boolean(stopping || executionAction);
  for (const id of ["stop-execution", "detail-stop"]) {
    const stop = byId(id);
    stop.disabled = Boolean(paused || executionAction);
    stop.textContent = stopping ? "正在停止…" : paused ? "已停止全部任务" : "停止全部任务";
  }
  byId("new-task").disabled = paused;
  form.querySelector('[type="submit"]').disabled = paused || createPending;
  const message = stopping ? "正在停止工作台的任务并回收执行现场。" :
    paused ? "全局调度已停止。可回到项目墙恢复调度，再重试需要继续的任务。" : "";
  showMessage(byId("detail-execution-message"), message);
}

function receiveExecution(state) {
  if (executionAction || typeof state?.paused !== "boolean") return;
  if (executionState && ["paused", "stopping", "stoppedAt", "affected"].every(key => state[key] === executionState[key])) return;
  executionState = state;
  paintExecution();
}

async function changeExecution(action) {
  if (executionAction || (action === "resume" && (!executionState?.paused || executionState.stopping))) return;
  executionAction = action;
  paintExecution();
  showMessage(byId("execution-error"), "");
  try {
    const response = await api("/api/execution/" + action, {});
    if (typeof response?.execution?.paused !== "boolean") throw new Error("未收到调度状态，请刷新核对。");
    executionState = response.execution;
  } catch (error) {
    const message = "调度操作失败。" + describeError(error);
    showMessage(byId("execution-error"), message);
    if (taskDialog.open) showMessage(byId("action-error"), message);
  } finally {
    executionAction = null;
    paintExecution();
    await refresh();
  }
}

function quotaWindowName(window) {
  const minutes = Number(window.windowMinutes);
  if (minutes > 0) {
    if (minutes % 1440 === 0) return minutes / 1440 + " 天";
    if (minutes % 60 === 0) return minutes / 60 + " 小时";
    return minutes + " 分钟";
  }
  if (window.name === "individual") return "个人额度";
  return window.name === "secondary" ? "第二额度窗口" : "主额度窗口";
}

function quotaSummary(context) {
  const panel = element("div");
  const quota = context?.quota;
  if (quota?.status === "known" || quota?.status === "exhausted") {
    const metrics = element("div", "quota-metrics");
    for (const window of quota.windows || []) {
      if (!Number.isFinite(window.remainingPercent)) continue;
      const metric = element("span", "quota-metric");
      metric.append(element("span", "", quotaWindowName(window)), element("strong", "", "剩余 " + window.remainingPercent + "%"));
      if (window.resetsAt) {
        const reset = timeNode(window.resetsAt);
        if (reset.textContent) {
          const when = element("small", "", "重置于 ");
          when.append(reset);
          metric.append(when);
        }
      }
      metrics.append(metric);
    }
    if (!metrics.children.length && Number.isFinite(quota.remainingPercent)) {
      metrics.append(element("strong", "quota-metric", "剩余 " + quota.remainingPercent + "%"));
    }
    panel.append(metrics);
    const automatic = context.auto;
    const policy = automatic?.model ? "自动起始模型 " + automatic.model + " · " + automatic.reason :
      automatic?.reason || quota.detail;
    if (policy) panel.append(element("p", "quota-caption", policy));
  } else {
    panel.append(element("p", "quota-caption", "额度暂不可用，自动选模将暂停。可更新额度或明确指定模型。"));
    if (quota?.detail) panel.append(element("p", "quota-caption", quota.detail));
  }
  if (context?.checkedAt) {
    const check = timeNode(context.checkedAt);
    if (check.textContent) {
      const line = element("p", "quota-caption", "最近读取 ");
      line.append(check);
      panel.append(line);
    }
  }
  return panel;
}

function updateModelInput() {
  const choice = byId("model-choice").value;
  const manual = choice === manualChoice;
  const input = byId("manual-model");
  byId("manual-model-field").hidden = !manual;
  input.required = manual && !byId("task-model-fields").hidden;
  byId("model-help").textContent = !choice ? "可在任务描述中写“本次使用 Astra”。此处手动指定的模型优先。" :
    "此选择优先于任务描述和主 Agent 的选模建议，适用于本任务的模型调用。";
}

function renderModelContext() {
  const select = byId("model-choice");
  const selected = select.value;
  const models = modelContext?.models || [];
  const options = [new Option("由主 Agent 选择", "")];
  for (const model of models) {
    const title = model.label && model.label !== model.id ? model.label + " · " + model.id : model.id;
    options.push(new Option(title, model.id));
  }
  if (selected && selected !== manualChoice && !models.some(m => m.id === selected)) options.push(new Option(selected + " · 当前选择", selected));
  options.push(new Option("手动输入模型 ID", manualChoice));
  select.replaceChildren(...options);
  select.value = selected;
  updateModelInput();
  for (const id of ["board-quota-status", "form-quota-status"]) {
    byId(id).replaceChildren(quotaSummary(modelContext));
  }
}

function readModelContext() {
  if (contextRead) return contextRead;
  const controls = [byId("refresh-form-quota"), byId("refresh-board-quota")];
  for (const control of controls) control.disabled = true;
  for (const id of ["board-quota-status", "form-quota-status"]) byId(id).textContent = "正在读取订阅额度…";
  contextRead = (async () => {
    try {
      modelContext = await api("/api/model-context");
    } catch (error) {
      modelContext = {quota:{status:"unknown", detail:describeError(error)}, models:[]};
    } finally {
      renderModelContext();
      for (const control of controls) control.disabled = false;
      contextRead = null;
    }
  })();
  return contextRead;
}

function updateModelForm() {
  const android = byId("delivery-route").value === "android-qa";
  byId("task-model-fields").hidden = android;
  byId("android-model-note").hidden = !android;
  updateModelInput();
  return !android;
}

function openModelForm() {
  if (updateModelForm()) readModelContext();
}

function submittedModel(route) {
  if (route === "android-qa") return {};
  const selected = byId("model-choice").value;
  if (!selected) return {};
  const model = selected === manualChoice ? byId("manual-model").value.trim() : selected;
  if (!model) throw new Error("请填写要使用的模型 ID。");
  return {model};
}

const modelRoles = {
  lead:"主 Agent", routing:"路由", plan:"技术方案", implement:"实施", product:"产品", design:"设计", integration:"集成",
  verification:"独立验收", selfTest:"自测", reviseWorkspaceAcceptance:"验收项修订", reviewIntegration:"集成审阅",
  proposeWorkspace:"工作区组队", selectWorkspaceAction:"工作区路由",
  proposeTeam:"组队提案", inspect:"只读查证", clarify:"同伴答疑", review:"提交前复核",
};
const modelSources = {user:"用户指定", lead:"主 Agent 决定", quota:"按额度选择"};

function taskModelAudit(task, expanded) {
  const policy = task.modelPolicy;
  const runs = task.modelRuns || [];
  const latest = runs.at(-1);
  const box = element("details", "model-audit");
  box.open = expanded;
  box.append(element("summary", "", "执行模型 · " + (latest?.model || policy?.requestedModel || "自动选择")));
  const origin = policy?.source === "field" ? "发布时指定" : policy?.source === "description" ? "任务描述指定" : "交给主 Agent 按额度选择";
  box.append(element("p", "", origin + (policy?.requestedModel ? " · " + policy.requestedModel : "")));
  if (task.modelRecommendation?.model) box.append(element("p", "", "主 Agent 建议 " + task.modelRecommendation.model +
    (task.modelRecommendation.reason ? " · " + task.modelRecommendation.reason : "")));
  if (!runs.length) box.append(element("p", "quota-caption", "尚无模型调用记录。"));
  for (const run of [...runs].reverse()) {
    const row = element("div", "model-run");
    const role = [modelRoles[run.role] || run.role || "Codex",run.moduleId,run.workId,run.owner].filter(Boolean).join(" / ");
    row.append(element("strong", "", role + " · " + run.model));
    const info = [modelSources[run.source] || run.source, Number.isFinite(run.remainingPercent) ? "调用前剩余 " + run.remainingPercent + "%" : null];
    if (run.at) info.push(timeNode(run.at).textContent);
    row.append(element("small", "", info.filter(Boolean).join(" · ")));
    if (run.reason) row.append(element("span", "", run.reason));
    if (run.threadId) row.append(element("code", "", run.threadId));
    box.append(row);
  }
  return box;
}

document.addEventListener("DOMContentLoaded", () => {
  byId("stop-execution").addEventListener("click", () => changeExecution("stop"));
  byId("detail-stop").addEventListener("click", () => changeExecution("stop"));
  byId("resume-execution").addEventListener("click", () => changeExecution("resume"));
  byId("quota-toggle").addEventListener("click", () => {
    const panel = byId("board-quota");
    panel.hidden = !panel.hidden;
    byId("quota-toggle").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) readModelContext();
  });
  for (const id of ["refresh-form-quota", "refresh-board-quota"]) byId(id).addEventListener("click", readModelContext);
  byId("model-choice").addEventListener("change", updateModelInput);
  byId("delivery-route").addEventListener("change", openModelForm);
  form.addEventListener("reset", () => queueMicrotask(updateModelForm));
});
