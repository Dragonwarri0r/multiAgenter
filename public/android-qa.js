"use strict";

const qaOutcomes = { running: "验收中", passed: "通过", failed: "发现缺陷", blocked: "环境受阻" };

function androidHandoffSelected() {
  return ["auto","quick","standard"].includes(byId("delivery-route").value) && !byId("android-handoff").disabled && byId("android-handoff").checked;
}

function syncSingleWorkspaceFields() {
  const hidden = byId("delivery-route").value === "multi" || androidHandoffSelected();
  const workspace = byId("single-workspace");
  workspace.hidden = hidden;
  workspace.querySelector("input").disabled = hidden;
  byId("workspace-help").hidden = hidden;
}

let handoffOptionsRead;
let registeredHandoffSerials = new Set();

function readAndroidHandoffOptions() {
  if (handoffOptionsRead) return handoffOptionsRead;
  const project = byId("android-handoff-project");
  const serial = byId("android-handoff-serial");
  const status = byId("android-handoff-options-status");
  const retry = byId("android-handoff-options-retry");
  const selectedProject = project.value;
  const selectedSerial = serial.value;
  project.disabled = serial.disabled = true;
  retry.hidden = true;
  status.textContent = "正在读取试点登记…";
  handoffOptionsRead = (async () => {
    try {
      const { projects, devices } = await api("/api/android-handoff/options");
      project.replaceChildren(new Option("选择已登记的工程", ""), ...projects.map(item => new Option(item.name, item.id)));
      if (projects.some(item => item.id === selectedProject)) project.value = selectedProject;
      registeredHandoffSerials = new Set(devices.map(item => item.serial));
      serial.replaceChildren(new Option("自动选择就绪的 Pixel 5", ""), ...devices.map(item => {
        const state = item.lease ? "使用中" : item.ready ? "已就绪" : "等待就绪";
        return new Option([item.model, item.serial, state].filter(Boolean).join(" · "), item.serial);
      }));
      status.textContent = projects.length ? "" : "当前没有可选的试点工程。";
      if (selectedSerial) {
        if (!registeredHandoffSerials.has(selectedSerial)) {
          serial.append(new Option(selectedSerial + " · 已退出登记", selectedSerial));
        }
        serial.value = selectedSerial;
      }
      project.disabled = !projects.length;
      serial.disabled = !devices.length && !selectedSerial;
      retry.hidden = Boolean(projects.length);
    } catch (error) {
      status.textContent = "试点登记读取失败。" + describeError(error);
      retry.hidden = false;
    } finally {
      handoffOptionsRead = null;
    }
  })();
  return handoffOptionsRead;
}

function updateAndroidHandoffForm() {
  const enabled = androidHandoffSelected();
  byId("android-handoff-toggle").hidden = byId("android-handoff").disabled || !["auto","quick","standard"].includes(byId("delivery-route").value);
  byId("android-handoff-options").hidden = !enabled;
  for (const id of ["task-project-field", "task-title-field"]) {
    const label = byId(id);
    label.hidden = enabled;
    label.querySelector("input").disabled = enabled;
  }
  const project = byId("android-handoff-project");
  project.required = enabled;
  syncSingleWorkspaceFields();
  if (enabled) readAndroidHandoffOptions();
}

function androidHandoffSubmission() {
  if (byId("android-handoff").dataset.unavailable) throw new Error("真机登记已失效，请恢复登记或取消真机交接。");
  const project = byId("android-handoff-project");
  const serial = byId("android-handoff-serial");
  if (project.disabled || !project.value) throw new Error("请先选择已登记的试点工程。");
  if (serial.value && !registeredHandoffSerials.has(serial.value)) throw new Error("所选设备已退出登记，请重新选择。");
  return { androidHandoff: true, workspace: project.value, ...(!serial.disabled && serial.value ? { serial: serial.value } : {}) };
}

document.addEventListener("DOMContentLoaded", () => {
  byId("delivery-route").addEventListener("change", updateAndroidHandoffForm);
  byId("android-handoff").addEventListener("change", () => {
    updateAndroidHandoffForm();
    openModelForm();
  });
  byId("android-handoff-options-retry").addEventListener("click", readAndroidHandoffOptions);
  form.addEventListener("reset", () => queueMicrotask(updateAndroidHandoffForm));
});

function androidQaStatus(task) {
  if (task.status === "delivered") return "真机验收通过";
  if (task.status === "implementing" || task.qa?.activeRunId) return "独立 QA 验收中";
  if (task.status === "blocked") {
    const last = task.qa?.runs?.at(-1);
    if ((last?.outcome || last?.status) === "failed") {
      return task.androidHandoff?.sourceId ? "缺陷待修复 · 需批准新候选" : "缺陷待修复 · 提交新包复验";
    }
    return "环境受阻 · 待复验";
  }
  return task.androidHandoff?.sourceId ? "等待独立 QA" : "待提交候选包";
}

function taskReference(label, id) {
  const link = element("a", "qa-link", label);
  link.href = "#task=" + encodeURIComponent(id);
  return link;
}

function qaView(node, key) {
  node.dataset.qaView = key;
  return node;
}

function qaDisclosure(className, key, text) {
  const box = qaView(element("details", className), key);
  box.append(qaView(element("summary", "", text), key + "/summary"));
  return box;
}

function restoreQaView(previous, panel, focused) {
  if (previous?.dataset.taskId !== panel.dataset.taskId) return;
  const current = new Map(Array.from(panel.querySelectorAll("[data-qa-view]"), node => [node.dataset.qaView, node]));
  for (const node of previous.querySelectorAll("details[data-qa-view]")) {
    const replacement = current.get(node.dataset.qaView);
    if (replacement) replacement.open = node.open;
  }
  if (focused?.dataset.qaView && previous.contains(focused)) {
    const replacement = current.get(focused.dataset.qaView);
    const next = replacement && !replacement.disabled ? replacement : panel.querySelector("h3");
    next.focus({preventScroll:true});
  }
}

const handoffStages = {
  build: "构建固定候选 APK",
  manifest: "固定 Docspace 清单",
  qa: "独立真机 QA",
  passed: "独立真机 QA 通过",
  defect: "真机 QA 发现缺陷",
};

function androidHandoffStatus(task) {
  if (task.status === "blocked" && task.androidHandoff.stage !== "defect") return "Android 交接受阻";
  return handoffStages[task.androidHandoff.stage] || "Android 真机交接";
}

function handoffNext(task) {
  const { stage, retryable } = task.androidHandoff;
  if (task.status === "pending_acceptance") return "原生计划已完成，仍有独立观察缺少结果。";
  if (stage === "passed") return "交付结论来自 TestManager 真机验收报告。";
  if (stage === "defect") return "查看验收报告，修复后需批准新的候选。";
  if (task.status === "blocked") {
    if (retryable === false) return "核对阻塞原因与本次执行记录。";
    return stage === "development" ? "解决阻塞后继续开发任务。" : "恢复执行环境后继续本次交接。";
  }
  if (stage === "qa") return "TestManager 在登记设备上独占验收，结论将回到本卡。";
  if (stage === "manifest") return "清单固定后自动创建独立 QA。";
  if (stage === "build") return "从候选提交构建并校验试点 APK。";
  if (task.status === "awaiting_approval") return "确认技术方案后开始实施，自测通过后自动交接。";
  return "开发自测通过并生成候选后开始交接。";
}

function renderAndroidHandoff(task, qaTask, content, previousPanel, focused) {
  const handoff = task.androidHandoff;
  const panel = section("Android 真机交接");
  panel.classList.add("handoff-panel");
  panel.dataset.taskId = task.id;
  panel.querySelector("h3").tabIndex = -1;

  const manifest = handoff.manifest;
  const qa = handoff.qaTaskId && qaView(taskReference("查看独立 QA", handoff.qaTaskId), "child");
  const manifestLink = manifest && qaView(qaRunLink("读取固定清单 v" + manifest.version,
    "/api/tasks/" + encodeURIComponent(task.id) + "/android-handoff/manifests/" + encodeURIComponent(manifest.version), false), "manifest");
  const chain = element("ol", "handoff-chain");
  for (const [title, state, link] of [
    ["来源", task.approvedVersion ? "方案 v" + task.approvedVersion : "等待方案确认"],
    ["候选", task.candidate?.commit?.slice(0, 10) || "待固定"],
    ["Docspace", manifest?.digest?.slice(0, 10) || "待发布", manifestLink],
    ["独立 QA", qaTask ? androidQaStatus(qaTask) : "待派发", qa],
  ]) {
    const step = element("li");
    step.append(element("strong", "", title), element("span", "", state));
    if (link) step.append(link);
    chain.append(step);
  }
  panel.append(chain, element("p", "handoff-next", handoffNext(task)));
  if (task.error) panel.append(element("p", "error", describeError(task.error)));

  const pins = qaDisclosure("handoff-details", "pins", "完整标识与开发自测");
  pins.append(factList([["来源任务", task.id], ["工程标识", handoff.projectId], ["基线", task.baseline],
    ["候选提交", task.candidate?.commit], ["APK SHA-256", handoff.apk?.sha256],
    ["安装包名", handoff.apk?.packageName], ["清单引用", manifest?.ref], ["清单 SHA-256", manifest?.digest],
    ["工作集摘要", manifest?.worksetDigest], ["QA 任务", handoff.qaTaskId]]));
  if (task.candidate?.summary) pins.append(element("p", "", task.candidate.summary));
  appendEvidence(pins, task.candidate?.tests || task.failureTests, "handoff-tests");
  panel.append(pins);

  const runs = qaTask?.qa?.runs || [];
  const withApk = runs.findLast(run => run.candidate?.sha256);
  const withEvidence = runs.findLast(run => run.evidence?.length);
  if (withApk || withEvidence) {
    const evidence = qaDisclosure("handoff-details", "evidence", "真机验收证据");
    if (withApk) evidence.append(qaView(qaRunLink("下载固定 APK", qaRunPath(qaTask, withApk) + "/apk", true), "evidence/apk"));
    if (withEvidence) {
      const base = qaRunPath(qaTask, withEvidence);
      evidence.append(element("p", "qa-meta", "第 " + (runs.indexOf(withEvidence) + 1) + " 轮"));
      for (const file of withEvidence.evidence) {
        const name = qaNativeEvidence[file.name] || file.name;
        const link = qaRunLink(name, base + "/evidence/" + encodeURIComponent(file.name), false);
        evidence.append(qaView(link, "evidence/" + file.name));
      }
    }
    panel.append(evidence);
  }
  if (task.status === "blocked" && handoff.retryable !== false && handoff.stage !== "defect") {
    const retry = qaView(element("button", "primary handoff-retry", task.candidate?.commit ? "继续本次交接" : "重试任务"), "retry");
    retry.type = "button";
    retry.disabled = actionPending;
    retry.addEventListener("click", () => {
      if (executionLocked()) showMessage(byId("action-error"), "请先在项目墙恢复全局调度。");
      else runAction(task, "retry");
    });
    panel.append(retry);
  }
  content.append(panel);
  restoreQaView(previousPanel, panel, focused);
}

function qaRunLink(label, path, download) {
  const a = element("a", "qa-link", label);
  a.href = path;
  if (download) a.download = "";
  else { a.target = "_blank"; a.rel = "noopener"; }
  return a;
}

function qaRunPath(task, run) {
  return "/api/tasks/" + encodeURIComponent(task.id) + "/android-runs/" + encodeURIComponent(run.id);
}

const qaNativeEvidence = {
  "testmanager-plan.json": "原生计划",
  "testmanager-report.json": "原生报告",
  "testmanager-events.json": "运行事件",
  "testmanager-observations.json": "原生观测记录",
};

function nativeRunView(run, base) {
  const native = run.native;
  const box = element("div", "qa-native");
  box.append(element("h4", "", "TestManager"));
  box.append(factList([["原生运行编号", native.runId], ["报告状态", native.reportStatus],
    ["原生计划引用", native.planRef], ["用例版本", native.caseId + " · " + native.caseRevision]]));
  const links = element("div", "qa-report-links");
  for (const file of run.evidence || []) {
    const name = qaNativeEvidence[file.name];
    if (name) links.append(qaView(qaRunLink(name, base + "/evidence/" + encodeURIComponent(file.name), false),
      run.id + "/native/" + file.name));
  }
  box.append(links);
  return box;
}

function qaRunCard(task, run, index, runs, open) {
  const card = element("details", "qa-run");
  card.dataset.run = run.id;
  const outcome = run.outcome || run.status;
  card.dataset.outcome = outcome;
  card.open = open;
  const summary = element("summary");
  qaView(summary, run.id + "/summary");
  const label = element("span", "qa-run-heading");
  const state = element("strong", "qa-verdict", qaOutcomes[outcome] || outcome);
  label.append(state, element("span", "", "第 " + (index + 1) + " 轮" + (run.previousRunId ? " · 复验" : "")));
  const candidate = run.candidate || {};
  const device = run.device || {};
  const meta = [candidate.versionName, device.model || device.serial].filter(Boolean);
  summary.append(label, element("span", "qa-meta", meta.join(" · ")));
  card.append(summary);
  const body = element("div", "qa-run-body");
  const time = element("p", "qa-meta");
  time.append(timeNode(run.startedAt));
  const finished = run.finishedAt || run.completedAt;
  if (finished) time.append(" — ", timeNode(finished));
  body.append(time);
  if (run.reason) body.append(element("p", "qa-reason", run.reason));
  for (const check of run.checks || []) {
    const title = task.qa.plan.cases?.find(item => item.id === check.caseId)?.title;
    const verdict = check.passed === true ? "通过" : check.passed === false ? "失败" : "未执行";
    const row = element("div", "qa-check");
    row.dataset.verdict = verdict;
    row.append(element("strong", "", verdict), element(title ? "span" : "code", "", title || check.caseId), element("span", "", check.detail));
    body.append(row);
  }
  const previous = runs.findIndex(item => item.id === run.previousRunId);
  const ids = qaDisclosure("qa-ids", run.id + "/ids", "包、设备与运行编号");
  ids.append(factList([
    ["工作台运行编号", run.id], ["接入方式", run.provider === "local-qa" ? "本机独立 QA" : run.provider], ["安装包名", candidate.packageName],
    ["版本", [candidate.versionName, candidate.versionCode != null && "(" + candidate.versionCode + ")"].filter(Boolean).join(" ")],
    ["APK SHA-256", candidate.sha256], ["源码提交", candidate.commit],
    ["设备", device.model], ["设备序列号", device.serial], ["系统", (device.android || device.androidVersion) && "Android " + (device.android || device.androidVersion)],
    ["关联上轮", previous >= 0 && "第 " + (previous + 1) + " 轮 · " + run.previousRunId],
  ]));
  body.append(ids);
  const base = qaRunPath(task, run);
  if (run.native) body.append(nativeRunView(run, base));
  if (candidate.sha256) body.append(qaView(qaRunLink("下载固定 APK", base + "/apk", true), run.id + "/apk"));
  if (run.evidence?.length) {
    const evidence = qaDisclosure("qa-evidence", run.id + "/evidence", "验收证据（" + run.evidence.length + "）");
    for (const file of run.evidence) {
      const row = element("div", "qa-file");
      const link = qaView(qaRunLink(file.name, base + "/evidence/" + encodeURIComponent(file.name), false),
        run.id + "/evidence/" + file.name);
      row.append(link, element("span", "qa-meta", Math.ceil(file.bytes / 1024) + " KB"));
      if (file.sha256) {
        const pin = element("code", "qa-pin", file.sha256);
        pin.setAttribute("aria-label", "证据 SHA-256");
        row.append(pin);
      }
      evidence.append(row);
    }
    body.append(evidence);
  }
  card.append(body);
  return card;
}

function qaDeviceChooser(input, taskId) {
  const box = element("div", "qa-device-chooser");
  const show = element("button", "qa-device-toggle", "查看可用真机");
  show.type = "button";
  const list = element("div", "qa-devices");
  list.id = "qa-devices-" + taskId;
  list.hidden = true;
  show.setAttribute("aria-controls", list.id);
  show.setAttribute("aria-expanded", "false");
  const status = element("p", "qa-meta"); status.setAttribute("role", "status");
  const choices = element("div");
  list.append(status, choices);
  box.append(show, list);
  const toggle = open => {
    list.hidden = !open;
    show.setAttribute("aria-expanded", String(open));
    show.textContent = open ? "收起设备列表" : "查看可用真机";
  };
  show.addEventListener("click", async () => {
    if (!list.hidden) { toggle(false); return; }
    toggle(true); show.disabled = true;
    choices.replaceChildren(); status.textContent = "正在读取设备…";
    try {
      const { devices } = await api("/api/android-devices");
      status.textContent = devices.length ? "" : "当前未发现设备。";
      for (const dev of devices) {
        const available = dev.ready && !dev.lease;
        const item = element("button", "qa-device");
        item.type = "button"; item.disabled = !available;
        item.append(element("strong", "", dev.model || dev.serial),
          element("span", "qa-meta", [dev.androidVersion && "Android " + dev.androidVersion,
            dev.lease ? "使用中" : available ? "空闲" : "未就绪"].filter(Boolean).join(" · ")),
          element("code", "", dev.serial));
        item.addEventListener("click", () => { input.value = dev.serial; toggle(false); input.focus(); });
        choices.append(item);
      }
    } catch (error) {
      status.textContent = "设备读取失败。" + describeError(error);
    } finally { show.disabled = false; }
  });
  return box;
}

function candidateForm(task) {
  const f = element("form", "qa-form");
  f.dataset.taskId = task.id;
  for (const [name, label, placeholder, pattern] of [
    ["apkPath", "本机 APK 路径", "/path/to/candidate.apk"],
    ["sha256", "APK SHA-256", "64 位十六进制摘要", "[0-9A-Fa-f]{64}"],
    ["commit", "源码提交", "完整 Git 提交 SHA", "[0-9a-fA-F]{40}|[0-9a-fA-F]{64}"],
    ["serial", "真机序列号", "adb devices 中的序列号"],
  ]) {
    const control = element("label", "", label);
    const input = element("input", "mono");
    Object.assign(input, { name, type: "text", required: true, placeholder, autocomplete: "off", spellcheck: false });
    if (pattern) input.pattern = pattern;
    control.append(input); f.append(control);
    if (name === "serial") f.append(qaDeviceChooser(input, task.id));
  }
  const err = element("p", "error");
  err.setAttribute("role","alert"); err.hidden = true;
  const submit = element("button", "primary"); submit.type = "submit";
  f.append(err, submit);
  f.addEventListener("submit", async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    showMessage(err, "");
    try {
      const body = Object.fromEntries([...new FormData(f)].map(([key,value]) => [key,value.trim()]));
      body.sha256 = body.sha256.toLowerCase();
      body.commit = body.commit.toLowerCase();
      await api("/api/tasks/" + encodeURIComponent(task.id) + "/android-run", body);
      f.reset();
      await refresh();
    } catch (error) {
      showMessage(err, describeError(error));
    } finally {
      submit.disabled = false;
    }
  });
  return f;
}

function renderAndroidQa(task, content, previousPanel, focused) {
  const qa = task.qa;
  const panel = section("Android 真机验收");
  panel.classList.add("qa-panel");
  panel.dataset.taskId = task.id;
  panel.querySelector("h3").tabIndex = -1;
  if (previousPanel?.dataset.taskId !== task.id) previousPanel = null;
  if (task.androidHandoff?.sourceId) {
    panel.append(qaView(taskReference("返回开发来源任务", task.androidHandoff.sourceId), "source"));
  }
  const plan = qa.plan;
  const planBox = qaDisclosure("qa-plan", "plan", plan.title + " · v" + plan.version);
  planBox.append(factList([["计划编号", plan.id], ["固定摘要", plan.digest]]));
  if (plan.native) {
    planBox.append(factList([["TestManager 计划", plan.native.planRef], ["原生用例", plan.native.caseId],
      ["用例修订", String(plan.native.caseRevision)]]));
  }
  for (const item of plan.cases || []) {
    const line = element("p", "qa-plan-case");
    line.append(element("strong", "", item.title + "　"), item.expected);
    planBox.append(line);
  }
  panel.append(planBox);
  const runs = qa.runs || [];
  if (runs.length) {
    const history = element("div", "qa-history");
    history.append(element("h4", "", "验收记录（" + runs.length + "）"));
    for (let index = runs.length - 1; index >= 0; index--) {
      const run = runs[index];
      history.append(qaView(qaRunCard(task, run, index, runs, index === runs.length - 1), run.id));
    }
    panel.append(history);
  }
  if (task.error) panel.append(element("p", "error", describeError(task.error)));
  if (!task.androidHandoff?.sourceId && ["awaiting_approval", "blocked"].includes(task.status) && !qa.activeRunId) {
    const f = previousPanel?.querySelector(".qa-form") || candidateForm(task);
    const again = runs.length > 0;
    f.querySelector('button[type="submit"]').textContent = again ? "提交候选并复验" : "提交候选并验收";
    panel.append(element("h4", "", again ? "提交复验" : "提交候选包"), f);
  }
  content.append(panel);
  restoreQaView(previousPanel, panel, focused);
  if (focused && panel.contains(focused)) focused.focus({preventScroll:true});
}
