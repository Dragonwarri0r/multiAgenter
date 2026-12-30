// The publisher's choice is an immutable task input. SDK executions live in their
// own journal so concurrent work lines cannot overwrite each other's decisions.
import { randomUUID } from 'node:crypto';
import { chooseModel, readModelContext, resolveModel } from './model-policy.mjs';

// Match instructions at a clause boundary. Mentioning a model in a feature description
// or in a conditional example should leave automatic routing enabled.
const directivePrefix = /^(?:(?:本任务|(?:这[次个条项]|本次|整个)(?:任务)?|全程)的?\s*)?(?:请|我想|麻烦)?(?:帮我)?\s*/i;
const setting = /^(?:(?:(?:把|将|指定|选择)\s*)?(?:主模型|模型|model)\s*(?:指定为|设置为|设为|选用|使用|采用|指定|选|用|为)?\s*[:：=]?|(?:统一|固定|直接)?(?:使用|采用|选用|指定|用)(?:模型)?|use\s+(?:model\s+)?)[\s：:=]*/i;
const modelName = /^[`“"‘]?(astra|sol|gpt-[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)(?![a-z0-9_-])/i;

export function publicationPolicy(field, title, description) {
  if (field != null && field !== '' && field !== 'auto') {
    if (typeof field !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,119}$/i.test(field.trim())) {
      throw new Error('模型标识无效，请从发布表单选择或填写完整型号。');
    }
    return { requestedModel: field.trim(), source: 'field' };
  }
  const requested = new Set();
  for (const sentence of [title, description].join('\n').split(/[。；;\n！？!?]/)) {
    // Comparisons and conditional policies are part of the brief, not an explicit pin.
    if (/(如果|若|否则|二选一|或者|还是|(?:astra|sol)\s*(?:或|\/|和)\s*(?:astra|sol))/i.test(sentence)) continue;
    for (const clause of sentence.split(/[，,]/)) {
      const instruction = clause.trim().replace(directivePrefix, '');
      const prefix = instruction.match(setting);
      if (!prefix) continue;
      const match = instruction.slice(prefix[0].length).match(modelName);
      if (match) requested.add(match[1].toLowerCase());
    }
  }
  if (requested.size > 1) throw new Error('任务说明指定了多个模型，请在发布表单选定本任务的模型。');
  const [requestedModel] = requested;
  return { requestedModel: requestedModel || null, source: requestedModel ? 'description' : 'auto' };
}

export function modelJournal(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS model_turns (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS model_turns_by_task ON model_turns(task_id);`);
  const add = db.prepare('INSERT INTO model_turns(id,task_id,data) VALUES(?,?,?)');
  const update = db.prepare('UPDATE model_turns SET data=? WHERE id=?');
  const list = db.prepare('SELECT data FROM model_turns WHERE task_id=? ORDER BY rowid');
  function records(taskId) { return list.all(taskId).map(row => JSON.parse(row.data)); }
  function recommendation(taskId) {
    return records(taskId).findLast(row => row.recommendation)?.recommendation;
  }
  return {
    recommendation,
    project(task) {
      const modelRuns = records(task.id);
      return modelRuns.length ? { ...task, modelRuns, modelRecommendation: modelRuns.findLast(row => row.recommendation)?.recommendation } : task;
    },
    start(taskId, entry) { add.run(entry.id, taskId, JSON.stringify(entry)); },
    change(entry) { update.run(JSON.stringify(entry), entry.id); },
  };
}

export function createTurnSelector({ readContext = readModelContext, journal } = {}) {
  return async function select({task, role, signal, job, leadTurn}) {
    signal?.throwIfAborted();
    const context = await readContext({signal});
    signal?.throwIfAborted();
    const id = task.parentTaskId || task.id;
    const requested = task.modelPolicy?.requestedModel;
    const lead = journal?.recommendation(id);
    const deciding = leadTurn || (task.lead && ['selectWorkspaceAction','proposeWorkspace'].includes(role));
    const choice = chooseModel({context, requestedModel:requested, recommendedModel:deciding ? undefined : lead?.model});
    const entry = {id:randomUUID(), role:leadTurn ? 'lead' : role, moduleId:task.moduleId, workId:job?.id, owner:job?.owner, ...choice, at:new Date().toISOString(),
      checkedAt:context.checkedAt, remainingPercent:context.quota.remainingPercent, quotaStatus:context.quota.status,
      ...(choice.source === 'lead' && lead ? {reason:lead.reason} : {})};
    const leader = ['selectWorkspaceAction','proposeWorkspace','proposeTeam'].includes(role) ||
      (role === 'plan' && !task.workflow && !task.parentTaskId);
    const choices = [];
    if (leader && !requested) {
      for (const family of ['Astra','Sol']) {
        const model = resolveModel(family,context.models);
        if (model && chooseModel({context,recommendedModel:model.id}).model === model.id) choices.push(model.id);
      }
    }
    return {
      model:choice.model, choices, remainingPercent:context.quota.remainingPercent,
      onThread(threadId) {
        signal?.throwIfAborted();
        if (entry.threadId === threadId) return;
        entry.threadId = threadId;
        journal?.start(id,entry);
      },
      onUsage(usage) {
        if (!entry.threadId || !usage) return;
        const fields = ['input_tokens','cached_input_tokens','cache_write_input_tokens','output_tokens','reasoning_output_tokens'];
        entry.usage = Object.fromEntries(fields.filter(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
          .map(key => [key,usage[key]]));
        entry.completedAt = new Date().toISOString();
        journal?.change(entry);
      },
      recommend(recommendation) {
        signal?.throwIfAborted();
        if (!choices.includes(recommendation?.model) || typeof recommendation.reason !== 'string' || !recommendation.reason.trim()) {
          throw new Error('主 Agent 没有给出符合当前额度的后续选模决定。');
        }
        entry.recommendation = {model:recommendation.model, reason:recommendation.reason.trim().slice(0,500)};
        journal?.change(entry);
      },
    };
  };
}
