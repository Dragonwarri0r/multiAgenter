import assert from 'node:assert/strict';
import { frameEvidence } from './fixtures/frame-evidence.mjs';
import test from 'node:test';
import { assessFrameAverage } from '../delivery/frame-average.mjs';

const oldEvidence = frameEvidence(false);
const newEvidence = frameEvidence(true);
const marker = '平均每帧 2.16 ms';
const status = ui => ui.find(node => node.text.includes('PASS'));

test('旧版样例的两阶段均缺少平均耗时文案', () => {
  const { passed, states } = assessFrameAverage(oldEvidence);
  assert.equal(passed, false);
  for (const state of Object.values(states)) {
    assert.equal(state.passed, false);
    assert.equal(state.expectedMs, '2.15');
    assert.equal(state.markerCount, 0);
    assert.deepEqual(state.observedMs, []);
  }
});

test('新版样例的两阶段均通过，输入保持原值', () => {
  const evidence = structuredClone(newEvidence);
  const { passed, detail, states } = assessFrameAverage(evidence);
  assert.equal(passed, true);
  assert.match(detail, /平均每帧 2\.16 ms/);
  for (const [phase, sourceLabel] of [['processed', '本次运行'], ['cold', '上次结果']]) {
    assert.deepEqual(states[phase], {
      expectedMs: '2.16',
      processingMs: '6912.380376',
      frames: 3200,
      reportSha256: newEvidence[`${phase}Files`].reportSha256,
      observedMs: ['2.16'],
      markerCount: 1,
      sourceLabel,
      timingLine: `处理耗时 6912.4 ms · ${marker}`,
      passed: true,
    });
  }
  assert.deepEqual(evidence, newEvidence);
});

test('解码文本实体并按根窗口内的实际交集计数', () => {
  const evidence = structuredClone(newEvidence);
  const ui = evidence.processedUI;
  const node = status(ui);
  node.bounds = '[-10,1099][1,1453]';
  node.text = node.text.replaceAll('&#10;', '&#xA;')
    .replace(marker, '&#24179;均每帧&#160;2.16 ms &amp; &lt;');
  ui.push({ ...node, bounds: '[1080,1099][1150,1453]' },
    { ...node, class: 'android.widget.Button' });

  const { passed, states } = assessFrameAverage(evidence);
  assert.equal(passed, true);
  assert.equal(states.processed.markerCount, 1);
  assert.equal(states.processed.timingLine, '处理耗时 6912.4 ms · 平均每帧\u00a02.16 ms & <');
});

test('冷启动平均耗时的反例各自阻止两阶段通过', () => {
  for (const [name, replacement, extraBounds, markerCount, observedMs] of [
    ['缺失', '', null, 0, []],
    ['不可见', '', '[1080,1099][1150,1453]', 0, []],
    ['重复', ` · ${marker}`, '[60,1099][1020,1453]', 2, ['2.16']],
    ['错行', `&#10;${marker}`, null, 1, []],
    ['数值错误', ' · 平均每帧 2.15 ms', null, 1, ['2.15']],
    ['格式错误', ' · 平均每帧 2.160 ms', null, 1, []],
  ]) {
    const evidence = structuredClone(newEvidence);
    const node = status(evidence.coldUI);
    node.text = node.text.replace(` · ${marker}`, replacement);
    if (extraBounds) evidence.coldUI.push({ ...node, text: marker, bounds: extraBounds });

    const { passed, states } = assessFrameAverage(evidence);
    assert.equal(passed, false, name);
    assert.equal(states.processed.passed, true, name);
    assert.equal(states.cold.passed, false, name);
    assert.equal(states.cold.markerCount, markerCount, name);
    assert.deepEqual(states.cold.observedMs, observedMs, name);
  }
});

test('从报告耗时以十进制四舍五入到百分之一毫秒', () => {
  for (const [elapsed, displayed, expected] of [
    [6864, '6864.0', '2.15'],
    [6863.99, '6864.0', '2.14'],
    [48, '48.0', '0.02'],
    [0, '0.0', '0.00'],
    [1e-7, '0.0', '0.00'],
  ]) {
    const evidence = structuredClone(newEvidence);
    for (const phase of ['processed', 'cold']) {
      evidence[`${phase}Files`].report.processing_ms = elapsed;
      const node = status(evidence[`${phase}UI`]);
      node.text = node.text.replace('6912.4', displayed).replace(marker, `平均每帧 ${expected} ms`);
    }

    const { passed, states } = assessFrameAverage(evidence);
    assert.equal(passed, true, String(elapsed));
    assert.equal(states.processed.expectedMs, expected);
    assert.equal(states.cold.expectedMs, expected);
  }
});

test('证据残缺、原状态异常或报告不一致时抛错', () => {
  for (const [mutate, error] of [
    [evidence => { delete evidence.coldUI; }, /根窗口/],
    [evidence => { delete evidence.coldFiles; }, /PASS 报告/],
    [evidence => { status(evidence.coldUI).bounds = 'invalid'; }, /坐标/],
    [evidence => { status(evidence.coldUI).bounds = '[1080,1099][1150,1453]'; }, /唯一可见/],
    [evidence => { evidence.coldUI.push(status(evidence.coldUI)); }, /唯一可见/],
    [evidence => { status(evidence.coldUI).text = status(evidence.processedUI).text; }, /来源正确/],
    [evidence => { status(evidence.coldUI).text += ' 本次运行'; }, /来源正确/],
    [evidence => { status(evidence.coldUI).text = status(evidence.coldUI).text.replace('6912.4 ms', ''); }, /原处理耗时行/],
    [evidence => { status(evidence.coldUI).text += '&#10;处理耗时 6912.4 ms'; }, /原处理耗时行/],
    [evidence => { evidence.coldFiles.report.status = 'FAIL'; }, /PASS 报告/],
    [evidence => { evidence.coldFiles.report.frames = '3200'; }, /PASS 报告/],
    [evidence => { delete evidence.coldFiles.reportSha256; }, /SHA-256/],
    [evidence => { evidence.coldFiles.reportSha256 = '0'.repeat(64); }, /不一致/],
    [evidence => { evidence.coldFiles.report.processing_ms = 6912.39; }, /不一致/],
  ]) {
    const evidence = structuredClone(newEvidence);
    mutate(evidence);
    assert.throws(() => assessFrameAverage(evidence), error);
  }
});

test('报告处理耗时必须是有限的非负数', () => {
  for (const elapsed of [undefined, null, '', '6912.380376', -1, Infinity, NaN]) {
    const evidence = structuredClone(newEvidence);
    evidence.coldFiles.report.processing_ms = elapsed;
    assert.throws(() => assessFrameAverage(evidence), /处理耗时无效/, String(elapsed));
  }
});
