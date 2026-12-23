import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ASTRA_THRESHOLD, chooseModel, projectModelContext, readModelContext, resolveModel } from '../agents/model-policy.mjs';

const models = ['gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.1-astra', 'gpt-6.2-astra', 'gpt-6.1-terra']
  .map(id => ({ id, model: id, displayName: id.toUpperCase() }));
const meter = percentage => ({ usedPercent: 100 - percentage, windowDurationMins: 10080, resetsAt: 1_800_000_000 });
const context = remaining => projectModelContext({ models, limits: { rateLimits: { primary: meter(remaining) } } });

test('chooseModel honours pinned revisions and explicit family over lead and low quota', () => {
  assert.equal(ASTRA_THRESHOLD, 40);
  const low = context(1);
  assert.equal(resolveModel(' ASTRA ', low.models).id, 'gpt-6.2-astra');
  assert.equal(resolveModel('gpt-6.1-astra', low.models).id, 'gpt-6.1-astra');
  const select = requestedModel => chooseModel({ context: low, requestedModel, recommendedModel: 'Sol' });
  assert.equal(select('gpt-6.1-astra').model, 'gpt-6.1-astra');
  assert.equal(select('Astra').source, 'user');
  assert.equal(select('gpt-6.1-terra').model, 'gpt-6.1-terra');
  assert.throws(() => select('gpt-6.99-astra'), /找不到指定模型/);
  assert.throws(() => select('unrelated'), /找不到指定模型/);
});

test('chooseModel uses the lower window, allows an affordable lead decision and stops on exhausted quota', () => {
  const low = context(39);
  assert.equal(low.auto.model, 'gpt-6.2-sol');
  assert.equal(chooseModel({ context: low, recommendedModel: 'Astra' }).model, 'gpt-6.2-sol');
  assert.equal(chooseModel({ context: low, recommendedModel: 'Sol' }).source, 'lead');
  const high = context(40);
  assert.equal(high.auto.model, 'gpt-6.2-astra');
  assert.equal(chooseModel({ context: high }).model, 'gpt-6.2-astra');
  assert.equal(chooseModel({ context: high, recommendedModel: 'gpt-6-sol' }).model, 'gpt-6-sol');
  assert.equal(chooseModel({ context: high, recommendedModel: 'missing' }).source, 'quota');
  assert.throws(() => chooseModel({ context: context(0), requestedModel: 'Astra' }), /额度已用尽/);
});

test('quota projection isolates Codex meter and hides private usage metadata', () => {
  const limits = {
    rateLimits: { limitId: 'other', primary: meter(1) },
    rateLimitsByLimitId: { codex: { limitId: 'codex', primary: meter(84), secondary: meter(28),
      individualLimit: { remainingPercent: 14, resetsAt: 1_800_000_123, used: 'private-cost' },
      credits: { balance: 'private-balance' } }, other: { primary: meter(0) } },
    rateLimitResetCredits: { credits: [{ id: 'private-credit' }] },
  };
  const ctx = projectModelContext({ limits, models: [...models, { model: 'gpt-99-sol', hidden: true }] });
  assert.equal(ctx.quota.remainingPercent, 14);
  assert.equal(ctx.quota.windows.length, 3);
  assert.equal(ctx.quota.windows[1].resetsAt, new Date(1_800_000_000_000).toISOString());
  assert.equal(ctx.models.length, models.length);
  assert.ok(!JSON.stringify(ctx).includes('private'));
  assert.equal(projectModelContext({ limits: { rateLimits: limits.rateLimits } }).quota.status, 'unknown');
  assert.equal(projectModelContext({ limits: { rateLimits: { spendControlReached: true } } }).quota.status, 'exhausted');
  assert.equal(projectModelContext({ limits: { rateLimits: { rateLimitReachedType: 'rate_limit_reached' } } }).quota.status, 'exhausted');
  assert.equal(projectModelContext({ limits: { rateLimits: { primary: meter(20), secondary: { usedPercent: -1 } } } }).quota.status, 'unknown');
});

test('unknown quota pauses automatic turns and allows an explicitly named model', () => {
  const offline = projectModelContext();
  assert.equal(offline.catalogAvailable, false);
  assert.equal(offline.auto.model, null);
  assert.match(offline.auto.reason, /未取得 Codex 额度/);
  assert.throws(() => chooseModel({ context: offline, recommendedModel: 'sol' }), /未取得 Codex 额度/);
  assert.throws(() => chooseModel({ context: offline, requestedModel: 'Sol' }), /找不到指定模型/);
  assert.match(chooseModel({ context: offline, requestedModel: 'gpt-6.2-sol' }).reason, /未取得/);
  const noModels = projectModelContext({ models: [], limits: { rateLimits: { primary: meter(99) } } });
  assert.throws(() => chooseModel({ context: noModels }), /没有符合额度策略的模型/);
  assert.throws(() => chooseModel({ context: noModels, requestedModel: 'gpt-6.2-sol' }), /找不到指定模型/);
});

async function appServer(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-codex-metadata-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'codex');
  const code = [
    '#!/usr/bin/env node',
    "const lines = require('node:readline').createInterface({input:process.stdin});",
    'lines.on("line", source => {',
    'const {id, method, params} = JSON.parse(source);',
    'const send = result => console.log(JSON.stringify({id, result}));',
    'if (method==="initialize") return send({});',
    'if (method==="initialized") return;',
    handler,
    'throw new Error("Unexpected metadata method " + method);',
    '});',
  ].join('\n');
  await writeFile(path, code, { mode: 0o700 });
  return path;
}

test('metadata uses read-only app-server calls, handles pagination and preserves partial results', async t => {
  const cliPath = await appServer(t, `
    if (method==="account/rateLimits/read") return console.log(JSON.stringify({id,error:{message:"private"}}));
    if (method==="model/list" && !params.cursor) return send({data:[{model:"gpt-6.1-sol"}],nextCursor:"page2"});
    if (method==="model/list" && params.cursor==="page2") return send({data:[{model:"gpt-6.2-astra"}],nextCursor:null});
  `);
  const result = await readModelContext({ cliPath });
  assert.deepEqual(result.models.map(m => m.id), ['gpt-6.1-sol', 'gpt-6.2-astra']);
  assert.equal(result.quota.status, 'unknown');
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('metadata stops waiting for a stuck CLI on cancellation and timeout', async t => {
  const cliPath = await appServer(t, `
    if (method==="model/list") return send({data:[{model:"gpt-6.2-sol"}]});
    if (method==="account/rateLimits/read") return;
  `);
  const stopped = new AbortController();
  const call = readModelContext({ cliPath, signal: stopped.signal, timeoutMs: 5000 });
  stopped.abort();
  await assert.rejects(call, { name: 'AbortError' });
  const context = await readModelContext({ cliPath, timeoutMs: 3000 });
  assert.equal(context.quota.status, 'unknown');
  assert.equal(context.catalogAvailable, true);
});
