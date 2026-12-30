// Each role gets a fresh read-only SDK thread on the task's pinned Git baseline.
import { readRequirement, saveRequirement } from './docspace.mjs';
import { saveDesign, readDesignAsset } from './design.mjs';
import { createHash } from 'node:crypto';
import { rolePrompt } from '../agents/prompts.mjs';
import { feedbackSchema } from '../src/roles/lead.mjs';
import { pendingQuestion } from '../src/core/coordination.mjs';

const string = { type: 'string' };
const array = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const teamSchema = object({
  summary: string, roles: array(object({ id: string, owner: string, deliverable: string, acceptance: string })),
});
const productSchema = object({ summary: string, body: string });
const designSchema = object({ summary: string, screens: array(object({
  id: string, title: string, layout: { type: 'string', enum: ['detail', 'modal', 'banner'] },
  heading: string, body: string, action: string,
})) });
const delegated = (args,schema)=>args.job ? object({...schema.properties,...feedbackSchema.properties}) : schema;
const brief = task => '项目：' + task.project + '\n需求：' + task.title + '\n' + task.description + '\n已绑定 Git 基线：' + task.baseline;

export function standardRoles(stateDir, turn) {
  return {
    async proposeTeam(args) {
      const team = await turn(args, [
        rolePrompt.lead,
        '针对这项需要交互设计的标准功能提案，说明影响范围和职责分工依据。',
        '用 product / design / development / verification 标识必需的职责，按本需求提议负责人，适合兼任的职责可指定同一负责人。确有额外工作时可添加具有唯一 id 的角色。每个工作包写出实际产物和交接条件。工程已绑定，需求和设计确认后才能出技术方案。',
        brief(args.task),
      ].join('\n'), teamSchema);
      const ids = team.roles.map(role => role.id);
      if (new Set(ids).size !== ids.length || !['product', 'design', 'development', 'verification'].every(id => ids.includes(id))) {
        throw new Error('主 Agent 的提案缺少标准流程的角色或存在重复角色。');
      }
      return { ...team, route: 'standard', workspace: args.workspace };
    },
    async product(args) {
      const { task, version, signal } = args;
      const result = await turn(args, [
        rolePrompt.product,
        (args.job ? '依据本次委托' : '依据已确认的组队提案')+'，在绑定工程上编写可确认的中文需求。body 使用紧凑 Markdown。',
        brief(task), ...(args.job ? [] : ['已批准的组队：' + JSON.stringify(task.workflow.team.artifact)]),
      ].join('\n'), delegated(args,productSchema));
      if (args.job && pendingQuestion(result)) return result;
      const doc = await saveRequirement({ stateDir, taskId: task.id, version, title: task.title, body: result.body, signal });
      return { ...doc, summary: result.summary };
    },
    async design(args) {
      const { task, version, signal, previous, changedParts, revisionNote } = args;
      const instructions = previous
        ? ['仅提交这些分区的完整替换稿（id 不变）：' + JSON.stringify(changedParts),
          '改版意见：' + revisionNote, '上版：' + JSON.stringify(previous.spec)]
        : ['给每个可单独验收的交互状态创建一个 screen，id 是稳定的小写英文标识。遵守需求指定的分区名及初稿呈现方式。'];
      const result = await turn(args, [
        rolePrompt.design,
        (args.job ? '按委托' : '与产品并行')+'输出可编辑稿规格。每个 screen 都有简短的中文状态名 title、界面标题 heading、正文 body、按钮 action，以及布局 detail/modal/banner。采用实际界面文案。summary 说明本次交付或修订的差异。',
        brief(task), ...(args.job ? [] : ['已批准的组队：' + JSON.stringify(task.workflow.team.artifact)]), ...instructions,
      ].join('\n'), delegated(args,designSchema));
      if (args.job && pendingQuestion(result)) return result;
      if (!result.screens.length || new Set(result.screens.map(s => s.id)).size !== result.screens.length) {
        throw new Error('设计屏幕为空或标识重复。');
      }
      let screens = result.screens;
      if (previous) {
        const replacements = new Map(screens.map(screen => [screen.id, screen]));
        if (replacements.size !== changedParts.length || !changedParts.every(id => replacements.has(id))) {
          throw new Error('设计返回的分区与改版范围不符。');
        }
        screens = previous.spec.screens.map(screen => replacements.get(screen.id) ?? screen);
      }
      const design = await saveDesign({ stateDir, taskId: task.id, version, title: task.title, spec: { screens }, signal });
      return { ...design, summary: result.summary };
    },
  };
}

export async function approvedInputs(stateDir, task, signal, plan) {
  const { product, design, team } = task.workflow;
  const doc = await readRequirement({ stateDir, taskId: task.id, version: product.version, expectedDigest:product.artifact.digest, signal });
  if (doc.digest !== product.artifact.digest || doc.ref !== product.artifact.ref) throw new Error('需求正文与确认记录不一致。');
  const art = design.artifact;
  const preview = await readDesignAsset({ stateDir, taskId: task.id, version: design.version, kind: 'preview' });
  const bytes = preview.bytes ?? preview;
  if (art.previewDigest && createHash('sha256').update(bytes).digest('hex') !== art.previewDigest) throw new Error('设计预览与确认版不一致。');
  if (plan) {
    const tech = await readRequirement({stateDir,taskId:task.id,kind:'technical-plan',version:task.approvedVersion,
      expectedDigest:plan.document.digest,signal});
    if (tech.ref !== plan.document.ref) throw new Error('技术方案与确认的文档引用不一致。');
  }
  return {
    context: [
      '已确认组队：' + JSON.stringify(team.artifact),
      '已确认需求 v' + product.version + ' (' + doc.ref + ')\n' + doc.body,
      '已确认设计 v' + design.version + ' (' + art.ref + ')，当前生效的设计优先于原始描述中的初稿。\n' + JSON.stringify(art.spec),
      '分区签署：' + JSON.stringify(design.parts),
    ].join('\n'), image: art.previewPath,
  };
}

export async function storePlan(stateDir, task, plan, signal, version, inputs) {
  const body = [plan.summary, '## 已确认的方案输入', '基线提交 `' + inputs.baseline + '`',
    '产品需求 v' + inputs.product.version + ' · `' + inputs.product.ref + '`',
    '交互设计 v' + inputs.design.version + ' · `' + inputs.design.ref + '`',
    ...plan.packages.flatMap(p => ['## ' + p.id + ' · v' + p.preparedVersion, '设计依赖 ' + p.dependsOn.join('、'), ...p.steps.map(s => '- ' + s), '验收条目', ...p.acceptance.map(s => '- ' + s)]),
    '## 自测命令', ...plan.tests.map(s => '`' + s + '`')].join('\n\n');
  return saveRequirement({ stateDir, taskId: task.id, kind: 'technical-plan', version,
    title: task.title + ' · 技术方案', body, signal });
}

const workSchema = object({ summary: string, packages: array(object({
  id: string, dependsOn: array(string), steps: array(string), tests: array(string), acceptance: array(string),
})) });

export function retainedPackages(prior, inputs) {
  const parts = new Map(inputs.design.parts.map(p => [p.id, p.digest]));
  const priorParts = new Map((prior?.inputs?.design.parts ?? []).map(p => [p.id, p.digest]));
  const sameCommon = prior?.inputs?.product?.digest === inputs.product.digest &&
    prior.inputs.product.ref === inputs.product.ref && prior.inputs.baseline === inputs.baseline && prior.inputs.teamVersion === inputs.teamVersion;
  const kept = new Map();
  if (sameCommon) {
    for (const p of prior.artifact.packages) {
      if (parts.has(p.id) && p.dependsOn.every(id => parts.has(id) && parts.get(id) === priorParts.get(id))) kept.set(p.id, p);
    }
  }
  return kept;
}

// A package consumes the shared requirement and its declared design regions. Changes in
// another region need not rewrite either its development steps or its acceptance criteria.
export async function standardPlan(stateDir, args, turn) {
  const { task, inputs, version, signal } = args;
  const confirmed = await approvedInputs(stateDir, task, signal);
  const prior = task.workflow.history.findLast(h => h.stage === 'plan' && h.artifact?.packages);
  const parts = new Map(inputs.design.parts.map(p => [p.id, p.digest]));
  const kept = retainedPackages(prior, inputs);
  const fresh = [...parts.keys()].filter(id => !kept.has(id));
  const byId = new Map(kept);
  let summary = prior?.artifact.summary ?? '';
  if (fresh.length) {
    const result = await turn(args, [
      rolePrompt.engineer, rolePrompt.selfTest,
      ...(task.androidHandoff?[rolePrompt.androidHandoff]:[]),
      '基于已确认需求与所附最新设计快照写中文技术方案。对每个待规划分区给一个工作包。steps 明确文件、复用入口与改法，acceptance 写可验证的用户行为，tests 给可执行命令。共同实现可以共用同一条测试命令。',
      '每个包 id 必须对应一个待规划分区。dependsOn 仅填本包真正依赖的设计分区（至少包含本分区）。共享的业务规则由所有包的文档输入绑定。',
      '本轮要规划的分区：' + JSON.stringify(fresh), '仍可使用的已规划工作包：' + JSON.stringify([...kept.values()]),
      brief(task), confirmed.context,
    ].join('\n'), workSchema, confirmed.image);
    if (!Array.isArray(result.packages) || result.packages.length !== fresh.length) throw new Error('技术方案缺少对应设计分区的工作包。');
    for (const p of result.packages) {
      if (!fresh.includes(p.id) || byId.has(p.id) || !p.dependsOn.includes(p.id) ||
          !p.dependsOn.every(id => parts.has(id)) ||
          ![p.steps,p.tests,p.acceptance].every(list => list.length && list.every(s => typeof s === 'string' && s.trim()))) {
        throw new Error('工作包的依赖、开发步骤或验收条目不完整。');
      }
      byId.set(p.id, { ...p, preparedVersion:version });
    }
    summary = result.summary;
  }
  const packages = [...parts.keys()].map(id => byId.get(id));
  const plan = { summary, steps: packages.flatMap(p => p.steps), tests: [...new Set(packages.flatMap(p => p.tests))], packages,
    retained: [...kept.keys()], regenerated: fresh };
  plan.document = await storePlan(stateDir, task, plan, signal, version, inputs);
  return plan;
}
