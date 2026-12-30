import { basename, join } from 'node:path';
import { changedCandidateFiles } from '../adapters/git.mjs';
import { deliveryRecord } from '../delivery/receipts.mjs';

const taskLink = id => '[任务 ' + id + '](/#task=' + id + ')';
function code(value) {
  const text = String(value);
  const fence = '`'.repeat(1 + Math.max(0,...(text.match(/`+/g) || []).map(s => s.length)));
  return fence + (fence.length > 1 ? ' ' + text + ' ' : text) + fence;
}

function documents(task) {
  const w = task.workflow;
  const h = task.androidHandoff;
  const entries = [];
  function add(label, doc, url) {
    if (doc) entries.push('- [' + label + ' v' + doc.version + '](' + url + ') · ' + code(doc.ref));
  }
  const api = '/api/tasks/' + task.id;
  if (w) {
    const product = w.product.artifact, design = w.design.artifact, plan = task.plan?.document;
    if (product) add('需求', product, api + '/documents/requirement/' + product.version);
    if (design) add('设计源稿', design, api + '/designs/' + design.version + '/source');
    if (plan) add('技术方案', plan, api + '/documents/technical-plan/' + plan.version);
  }
  if (task.lead) for (const pin of task.plan?.inputs || []) {
    if (pin.kind==='product') add('需求',pin,api+'/documents/requirement/'+pin.version);
    if (pin.kind==='design') add('设计源稿',pin,api+'/designs/'+pin.version+'/source');
  }
  for (const doc of task.multi?.documents || []) {
    add(({brief:'需求简报', contract:'共享接口', integration:'集成清单'})[doc.kind] || doc.kind,
      doc, api + '/workspace-documents/' + doc.kind + '/' + doc.version);
  }
  if (h?.manifest) add('Android 候选清单', h.manifest, api + '/android-handoff/manifests/' + h.manifest.version);
  if (h?.apk) entries.push('- 已归档 APK · ' + code(h.apk.ref));
  return entries;
}

function qaEvidence(task) {
  if (!task?.qa) return [];
  return task.qa.runs.flatMap(run => {
    const url = '/api/tasks/' + task.id + '/android-runs/' + run.id + '/';
    const evidence = (run.evidence || []).find(e => e.name === 'testmanager-report.json');
    return ['- ' + [run.status, run.device?.model, run.device?.hardwareId, run.native?.planRef,
      run.native?.runId || run.id].filter(Boolean).join(' · '),
    ...(evidence ? ['  - [原生报告](' + url + 'evidence/testmanager-report.json) · ' + code(evidence.sha256)] : []),
    ...(run.candidate?.sha256 ? ['  - [本轮 APK](' + url + 'apk) · ' + code(run.candidate.sha256)] : [])];
  });
}

const buildFileNames = new Set([
  '.gitignore', '.gitattributes', '.editorconfig', 'license', 'license.txt',
  'gradlew', 'gradlew.bat', 'gradle.properties', 'local.properties', 'gradle-wrapper.jar', 'gradle-wrapper.properties',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'makefile', 'cmakelists.txt',
]);
const buildFileSuffix = /\.(?:gradle(?:\.kts)?|versions\.toml|config\.[^.]+)$/i;
const projectTestPath = /(?:^|\/)(?:src\/(?:test|androidTest)|desktop\/test|tools\/riftwalker-accuracy)\//;
const testDirectory = /(?:^|\/)(?:tests?|__tests__)\//;
const jsTestFile = /(?:^|[._-])(?:test|spec)\.[cm]?[jt]sx?$/i;

function recommendedPaths(files) {
  const source = [];
  const tests = [];
  const docs = [];
  const build = [];
  for (const {change, path} of files) {
    if (change === 'D') continue;
    const name = basename(path);
    if (/\.(?:md|mdx|markdown)$/i.test(name)) {
      docs.push(path);
    } else if (buildFileNames.has(name.toLowerCase()) || buildFileSuffix.test(name) ||
      /^[jt]sconfig(?:\.[^.]+)*\.json$/i.test(name)) {
      build.push(path);
    } else if (projectTestPath.test(path) || jsTestFile.test(name) ||
      (testDirectory.test(path) && !/(?:^|\/)src\/main\//.test(path))) {
      tests.push(path);
    } else {
      source.push(path);
    }
  }
  const preferred = [source, tests, docs];
  const firstOfEach = preferred.flatMap(paths => paths.slice(0, 1));
  return [...new Set([...firstOfEach, ...preferred.flat(), ...build])].slice(0, 3);
}

// Only committed paths and links to the owning systems belong in the feature record.
export async function describeFeature(task, get, signal, stateDir) {
  const sections = ['# ' + task.title, '[需求入口](prd.md) · ' + taskLink(task.id)];
  const guidance = [];
  const locations = [];
  const m = task.multi;
  const lines = m ? m.lines.map(line => ({name:line.moduleId, id:task.id + '-' + line.moduleId, baseline:line.baseline,
    directories:[line.worktree,line.workspace], candidate:line.candidate}))
    : task.route === 'android-qa' ? [] : [{name:task.androidHandoff?.projectId || task.projectSource?.id || basename(task.workspace),
      id:task.id, baseline:task.baseline, directories:[task.worktree,task.workspace], candidate:task.candidate}];
  for (const line of lines) {
    const commit = line.candidate?.commit;
    const files = await changedCandidateFiles([...line.directories,join(stateDir,'baselines',line.id,line.baseline)],line.baseline,commit,signal);
    const entries = recommendedPaths(files);
    for (const path of entries) locations.push({module:line.name,path});
    if (entries.length) guidance.push(line.name + ' 上次变更涉及 ' + entries.join('、') + '。');
    sections.push('## ' + line.name + ' · 代码与自测',
      '基线 ' + code(line.baseline) + ' → 候选 ' + code(commit),
      files.map(f => '- ' + f.change + ' ' + code(f.path)).join('\n'));
    const tests = (line.candidate.tests || []).map(t => '- ' + (t.passed ? '通过' : '未通过') + ' · ' + code(t.command));
    if (tests.length) sections.push(tests.join('\n'));
    const first = line.candidate.tests?.find(t => t.passed && t.command);
    if (first) guidance.push('该候选通过的自测入口为 ' + first.command + '。');
  }
  if (task.approvedVersion) sections.push('技术方案 v' + task.approvedVersion + ' · ' + taskLink(task.id));
  const record=deliveryRecord(task);
  if (record) {
    sections.push('## 验收项 v' + record.version,
      [record.plan?.ref,record.digest || record.plan?.digest].filter(Boolean).map(code).join(' · '),
      record.items.map(i=>'- ' + [i.id,i.title,i.independent?'独立验收':'开发自测',i.method,i.status,
        i.commit,i.nativeRunId || i.runId,i.device,i.checkerDigest].filter(Boolean).map(code).join(' · ')).join('\n'),
      record.approvals.map(a=>'- ' + code(a.stage) + ' v' + a.version + ' · ' + code(a.actor) + ' · ' + a.at).join('\n'));
  }
  if (m?.sourceTaskId) sections.push('复用已有工程候选 ' + taskLink(m.sourceTaskId));
  const docs = documents(task);
  if (docs.length) sections.push('## 文档与制品', docs.join('\n'));
  const qa = task.androidHandoff?.qaTaskId ? get(task.androidHandoff.qaTaskId) : task;
  const evidence = qaEvidence(qa);
  const run = qa.qa?.runs.findLast(r => r.status === 'passed');
  if (run?.native) guidance.push('真机验收可核对计划 ' + run.native.planRef + ' 和原生报告 ' + run.native.runId + ' 的覆盖范围。');
  if (m?.qa) guidance.push('跨工程验收可从 ' + m.qa.runId + ' 对照接口版本与各工程候选。');
  if (m?.qa) evidence.push('- [集成验收回执](/api/tasks/' + task.id + '/integration-receipt) · ' + code(m.qa.runId));
  if (evidence.length) sections.push('## 独立验收', ...(qa.id !== task.id ? [taskLink(qa.id)] : []), evidence.join('\n'));
  if (task.experience?.length) sections.push('## 本次规划引用的经验', task.experience.map(p => '- ' + p.ref).join('\n'));
  return {body:sections.filter(Boolean).join('\n\n') + '\n', locations, applies:task.title,
    practice:guidance.join('\n').slice(0,1600)};
}
