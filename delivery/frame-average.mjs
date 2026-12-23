const processedLabel = '本次运行';
const coldLabel = '上次结果';
const xmlEntities = { amp: '&', apos: "'", gt: '>', lt: '<', quot: '"' };

function decodeText(text) {
  return text.replace(/&(?:(amp|apos|gt|lt|quot)|#(?:[xX]([0-9a-fA-F]+)|(\d+)));/g,
    (_, name, hex, decimal) => {
      if (name) return xmlEntities[name];
      const codePoint = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      if (codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return '\ufffd';
      }
      return String.fromCodePoint(codePoint);
    });
}

function parseBounds(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(value);
  const coordinates = match?.slice(1).map(Number);
  return coordinates?.every(Number.isSafeInteger) ? coordinates : undefined;
}

function visibleText(ui, sourceLabel) {
  const viewport = Array.isArray(ui) && parseBounds(ui[0]?.bounds);
  if (!viewport || viewport[0] >= viewport[2] || viewport[1] >= viewport[3]) {
    throw new Error(`${sourceLabel}的界面证据缺少有效的根窗口。`);
  }

  const texts = [];
  for (const node of ui) {
    if (typeof node?.class !== 'string' || node.class === '') {
      throw new Error(`${sourceLabel}的界面节点缺少控件类型。`);
    }
    if (node.class !== 'android.widget.TextView') continue;

    const box = parseBounds(node.bounds);
    if (!box || typeof node.text !== 'string') {
      throw new Error(`${sourceLabel}的文本节点缺少有效的坐标或文本。`);
    }
    if (Math.max(box[0], viewport[0]) < Math.min(box[2], viewport[2]) &&
        Math.max(box[1], viewport[1]) < Math.min(box[3], viewport[3])) {
      texts.push(decodeText(node.text));
    }
  }
  return texts;
}

function formatAverage(processingMs, frames) {
  const [mantissa, exponent = '0'] = processingMs.split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const scale = Number(exponent) - fraction.length + 2;
  const numerator = BigInt(whole + fraction) * 10n ** BigInt(Math.max(scale, 0));
  const denominator = BigInt(frames) * 10n ** BigInt(Math.max(-scale, 0));
  // The quotient is in hundredths of a millisecond. Round exact halves up.
  const hundredths = (2n * numerator + denominator) / (2n * denominator);
  const digits = hundredths.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

function checkState(ui, files, sourceLabel, otherSourceLabel) {
  const { report, reportSha256 } = files ?? {};
  if (report?.status !== 'PASS' || report.frames !== 3200) {
    throw new Error(`${sourceLabel}缺少有效的 3200 帧 PASS 报告。`);
  }
  if (!Number.isFinite(report.processing_ms) || report.processing_ms < 0) {
    throw new Error(`${sourceLabel}报告中的处理耗时无效。`);
  }
  if (typeof reportSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(reportSha256)) {
    throw new Error(`${sourceLabel}缺少有效的报告 SHA-256。`);
  }

  const texts = visibleText(ui, sourceLabel);
  const statuses = texts.filter(text => /(?<![\p{L}\p{N}_])PASS(?![\p{L}\p{N}_])/u.test(text) &&
    /(?<!\p{Nd})3200\s*帧/u.test(text));
  const [status] = statuses;
  if (statuses.length !== 1 || !status.includes(sourceLabel) || status.includes(otherSourceLabel)) {
    throw new Error(`${sourceLabel}缺少唯一可见且来源正确的 PASS／3200 帧状态。`);
  }

  const timingLines = status.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/).filter(line => {
    const labelStart = line.indexOf('处理耗时');
    if (labelStart === -1) return false;
    const original = line.slice(labelStart).split('平均每帧', 1)[0];
    return /\p{Nd}+(?:\.\p{Nd}+)?\s*ms(?![\p{L}\p{N}_])/u.test(original);
  });
  if (timingLines.length !== 1) {
    throw new Error(`${sourceLabel}缺少唯一的原处理耗时行。`);
  }

  const [timingLine] = timingLines;
  const markerCount = texts.reduce((count, text) => count + text.split('平均每帧').length - 1, 0);
  const observedMs = Array.from(timingLine.matchAll(/平均每帧\s+([0-9]+\.[0-9]{2})\s+ms(?![a-zA-Z0-9])/g),
    match => match[1]);
  const processingMs = String(report.processing_ms);
  const expectedMs = formatAverage(processingMs, report.frames);
  const passed = markerCount === 1 && observedMs.length === 1 && observedMs[0] === expectedMs;
  return { expectedMs, processingMs, frames: report.frames, reportSha256, observedMs, markerCount, sourceLabel, timingLine, passed };
}

export function assessFrameAverage({ processedUI, processedFiles, coldUI, coldFiles }) {
  const processed = checkState(processedUI, processedFiles, processedLabel, coldLabel);
  const cold = checkState(coldUI, coldFiles, coldLabel, processedLabel);
  if (processed.reportSha256 !== cold.reportSha256 || processed.processingMs !== cold.processingMs) {
    throw new Error('首跑与冷启动的报告摘要或处理耗时不一致。');
  }

  const failed = [processed, cold].filter(state => !state.passed).map(state => state.sourceLabel);
  const passed = failed.length === 0;
  const detail = passed
    ? `首跑与冷启动均显示平均每帧 ${processed.expectedMs} ms。`
    : `${failed.join('、')}的平均每帧耗时未通过核验。`;
  return { passed, detail, states: { processed, cold } };
}
