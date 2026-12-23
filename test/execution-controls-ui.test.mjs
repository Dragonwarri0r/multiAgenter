import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const script = readFileSync(new URL('../public/execution-controls.js', import.meta.url), 'utf8');

class Control {
  constructor(text = '') { this.textContent = text; this.children = []; this.dataset = {}; this.value = ''; }
  append(...nodes) { this.children.push(...nodes); }
  text() { return [this.textContent,...this.children.map(node => node.text())].filter(Boolean).join(' '); }
}

function fixture(api = async () => {}) {
  const controls = new Map();
  function byId(id) {
    if (!controls.has(id)) controls.set(id,new Control());
    return controls.get(id);
  }
  const ui = runInNewContext(script + '\n;({changeExecution,receiveExecution,submittedModel,quotaSummary})',{
    document:new EventTarget(), byId, api, form:{querySelector:() => byId('submit')}, createPending:false, taskDialog:{open:false},
    refresh:async () => {}, element:(_name,_style,text) => new Control(text), timeNode:value => new Control(value),
    showMessage:(node,text) => { node.textContent = text; }, describeError:error => error.message,
  });
  return {byId,ui};
}

test('自动发布保留原任务说明，手动型号随发布提交，真机计划没有模型字段', () => {
  const {byId,ui} = fixture();
  const select = byId('model-choice');
  assert.deepEqual({...ui.submittedModel('standard')},{});
  select.value = 'gpt-6.2-astra';
  assert.equal(ui.submittedModel('multi').model,'gpt-6.2-astra');
  select.value = '__manual__';
  assert.throws(() => ui.submittedModel('quick'),/模型 ID/);
  byId('manual-model').value = '  updated-model  ';
  assert.equal(ui.submittedModel('quick').model,'updated-model');
  assert.deepEqual({...ui.submittedModel('android-qa')},{});
});

test('订阅额度按服务端实际窗口与自动建议呈现；支持仅有周窗口及未知额度', () => {
  const {ui} = fixture();
  const context = {quota:{status:'known',remainingPercent:17,windows:[{name:'primary',windowMinutes:10080,remainingPercent:17},
    {name:'individual',windowMinutes:null,remainingPercent:69}]},auto:{model:'current-sol',reason:'基于最低剩余比例'}};
  const text = ui.quotaSummary(context).text();
  assert.match(text,/7 天 剩余 17%/); assert.match(text,/个人额度 剩余 69%/);
  assert.match(text,/current-sol · 基于最低剩余比例/);
  assert.doesNotMatch(text,/5 小时/);
  assert.match(ui.quotaSummary({quota:{status:'unknown',detail:'无账号额度'}}).text(),/自动选模将暂停/);
});

test('停止点击和轮询撞车只发送一次停机，恢复是独立动作',async () => {
  const dispatch = Promise.withResolvers(); const requests = [];
  const {byId,ui} = fixture(async path => {
    requests.push(path);
    if (path.endsWith('/stop')) return dispatch.promise;
    return {execution:{paused:false,stopping:false,affected:0}};
  });
  ui.receiveExecution({paused:false});
  const stopping = ui.changeExecution('stop');
  ui.receiveExecution({paused:false});
  await ui.changeExecution('stop');
  await ui.changeExecution('resume');
  assert.equal(byId('new-task').disabled,true);
  assert.equal(byId('resume-execution').disabled,true);
  dispatch.resolve({execution:{paused:true,stopping:false,affected:3}});
  await stopping;
  assert.equal(byId('stop-execution').disabled,true);
  assert.match(byId('execution-info').textContent,/3 项任务/);
  assert.deepEqual(requests,['/api/execution/stop']);
  await ui.changeExecution('resume');
  assert.equal(byId('resume-execution').hidden,true);
  assert.equal(byId('new-task').disabled,false);
  assert.deepEqual(requests,['/api/execution/stop','/api/execution/resume']);
});
