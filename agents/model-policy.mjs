import { readCodexMetadata } from './codex-metadata.mjs';

export const ASTRA_THRESHOLD = 40;
const families = ['astra', 'sol'];
const validId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(value);
const familyOf = id => families.find(family => id.toLowerCase().endsWith('-' + family)) || 'other';
const validPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;
const resetTime = seconds => {
  const epoch = seconds * 1000;
  return Number.isSafeInteger(seconds) && epoch > 0 && epoch <= 8.64e15 ? new Date(epoch).toISOString() : null;
};

function projectQuota(limits) {
  const meters = limits?.rateLimitsByLimitId;
  const legacy = limits?.rateLimits;
  const defaultCodex = legacy && (legacy.limitId === 'codex' || (!legacy.limitId && !Object.keys(meters ?? {}).length));
  const bucket = meters?.codex ?? (defaultCodex ? legacy : null);
  const windows = [];
  let malformed = false;
  for (const name of ['primary', 'secondary']) {
    const window = bucket?.[name];
    if (!window) continue;
    if (!validPercent(window.usedPercent)) { malformed = true; continue; }
    windows.push({ name, remainingPercent: 100 - window.usedPercent,
      windowMinutes: Number.isSafeInteger(window.windowDurationMins) && window.windowDurationMins > 0 ? window.windowDurationMins : null,
      resetsAt: resetTime(window.resetsAt) });
  }
  const individual = bucket?.individualLimit;
  if (individual && !validPercent(individual.remainingPercent)) malformed = true;
  if (individual && validPercent(individual.remainingPercent)) windows.push({
    name: 'individual', remainingPercent: individual.remainingPercent, windowMinutes: null, resetsAt: resetTime(individual.resetsAt),
  });
  const minimum = windows.length ? Math.min(...windows.map(window => window.remainingPercent)) : null;
  if (minimum === 0 || bucket?.spendControlReached === true || bucket?.rateLimitReachedType) {
    return { status: 'exhausted', remainingPercent: 0, windows, detail: 'Codex 已报告额度或消费限额用尽。' };
  }
  if (minimum === null || malformed) {
    return { status: 'unknown', remainingPercent: null, windows, detail: '未取得可判断的 Codex 订阅额度。' };
  }
  return { status: 'known', remainingPercent: minimum, windows, detail: '按 Codex 当前适用窗口的最低剩余比例判断。' };
}

export function projectModelContext({ limits, models } = {}) {
  const catalog = new Map();
  for (const entry of models ?? []) {
    const id = entry?.model ?? entry?.id;
    if (entry?.hidden || !validId(id)) continue;
    catalog.set(id, { id, label: entry.displayName || id, family: familyOf(id) });
  }
  const context = { checkedAt: new Date().toISOString(), quota: projectQuota(limits),
    models: [...catalog.values()], catalogAvailable: Array.isArray(models) };
  try {
    const { model, reason } = chooseModel({ context });
    context.auto = { model, reason };
  } catch (error) {
    context.auto = { model: null, reason: error.message };
  }
  return context;
}

export async function readModelContext(options) {
  return projectModelContext(await readCodexMetadata(options));
}

// An explicit revision must match exactly. Only family names expand to the newest available revision.
export function resolveModel(input, models) {
  if (typeof input !== 'string') return null;
  const name = input.trim();
  const exact = models.find(model => model.id === name);
  if (exact) return exact;
  const family = name.toLowerCase();
  if (!families.includes(family)) return null;
  return models.filter(model => model.family === family)
    .sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))[0] ?? null;
}

export function chooseModel({ context, requestedModel, recommendedModel }) {
  const { quota, models } = context;
  if (quota.status === 'exhausted') throw new Error('Codex 额度已用尽，恢复额度后可重试。');
  if (requestedModel != null && requestedModel !== '') {
    const name = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    const explicit = resolveModel(name, models);
    const manual = !context.catalogAvailable && validId(name) && !families.includes(name.toLowerCase());
    if (!explicit && !manual) throw new Error('Codex 当前模型目录中找不到指定模型，请核对名称后重试。');
    return { model: explicit?.id ?? name, source: 'user',
      reason: quota.status === 'unknown' ? '采用发布时指定的模型，本次未取得可判断的额度。' : '采用发布时指定的模型。' };
  }
  if (quota.status !== 'known') throw new Error('未取得 Codex 额度，自动选模已暂停。可刷新额度或明确指定模型。');
  const ample = quota.remainingPercent >= ASTRA_THRESHOLD;
  const recommended = resolveModel(recommendedModel, models);
  if (recommended && (recommended.family === 'sol' || (ample && recommended.family === 'astra'))) {
    return { model: recommended.id, source: 'lead', reason: '采用主 Agent 在当前额度范围内选择的模型。' };
  }
  const selected = (ample && resolveModel('astra', models)) || resolveModel('sol', models);
  if (!selected) throw new Error('当前目录中没有符合额度策略的模型，请刷新或明确指定。');
  return { model: selected.id, source: 'quota', reason: ample ? '按当前额度与可用目录选择模型。' : '剩余额度低于 40%，采用 Sol。' };
}
