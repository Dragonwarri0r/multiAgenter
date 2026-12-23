import { createHash } from 'node:crypto';

// Synthetic observations. Each call owns its data so negative tests can mutate it.
export function frameEvidence(showAverage) {
  const report = { status: 'PASS', frames: 3200, processing_ms: showAverage ? 6912.380376 : 6880 };
  const reportSha256 = createHash('sha256').update(JSON.stringify(report)).digest('hex');
  const files = () => ({ report: {...report}, reportSha256 });
  const timing = showAverage ? '处理耗时 6912.4 ms · 平均每帧 2.16 ms' : '处理耗时 6880.0 ms';
  function screen(label) {
    return [
      { class:'android.view.View', text:'', bounds:'[0,0][1080,1920]' },
      { class:'android.widget.TextView', bounds:'[60,1099][1020,1453]',
        text:label + ' PASS · 3200 帧&#10;' + timing },
    ];
  }
  return {processedUI:screen('本次运行'), coldUI:screen('上次结果'), processedFiles:files(), coldFiles:files()};
}
