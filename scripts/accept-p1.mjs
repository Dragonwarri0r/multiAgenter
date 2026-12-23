// Run from the stable release, outside the candidate. Only GET /api/tasks receives fixture data.
// node scripts/accept-p1.mjs http://127.0.0.1:PORT OUTPUT_DIR
// Optional: MULTIAGENTER_PLAYWRIGHT (module/path), MULTIAGENTER_CHROME (executable).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [target, output] = process.argv.slice(2);
if (!target || !output) throw new Error('用法：node scripts/accept-p1.mjs URL OUTPUT_DIR');
const url = new URL(target);
assert.ok(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '请使用本机候选服务地址。');
const out = resolve(output);
await mkdir(out, { recursive: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = '2026-11-27T04:00:00.000Z';
const mixed = '设备服务';
const active = '移动客户端';
const finished = '报告中心';
function task(id, project, status, title, description) {
  return {
    id, project, status, title, description, createdAt: stamp, updatedAt: stamp,
    error: status === 'blocked' ? description : null, planVersion: 1,
    plan: status === 'awaiting_approval' ? { summary: description, steps: ['校对状态变更'], tests: ['node --test'] } : null,
    candidate: status === 'delivered' ? { commit: 'a'.repeat(40), summary: description, tests: [] } : null,
  };
}
const fixture = [
  task('lease', mixed, 'blocked', '修复设备续租失败', '设备掉线后，续租测试未通过。'),
  task('status', mixed, 'implementing', '更新设备就绪状态', '接入设备状态变化，并刷新当前项目。'),
  task('plan', mixed, 'awaiting_approval', '确认租约回收时机', '超时后清理执行现场，再释放设备。'),
  task('device-done', mixed, 'delivered', '显示设备所在项目', '在设备列表补充项目名称。'),
  task('mobile', active, 'implementing', '调整手机端任务卡片', '小屏保留任务标题和执行状态。'),
  task('report', finished, 'delivered', '导出验收报告', '报告附上候选提交和测试结论。'),
];
const changed = fixture.map(row => {
  if (row.id === 'lease') return { ...row, status: 'planning', error: null };
  if (row.id === 'mobile') return { ...row, status: 'blocked', error: '等待恢复测试连接。' };
  return row;
});
const report = {
  url: url.href, startedAt: new Date().toISOString(), passed: false,
  acceptorSha256: sha256(await readFile(new URL(import.meta.url))),
  fixtureSha256: sha256(JSON.stringify([fixture, changed])), assets: {}, checks: [], screenshots: [],
};
const require = createRequire(import.meta.url);
function playwright() {
  if (process.env.MULTIAGENTER_PLAYWRIGHT) return require(process.env.MULTIAGENTER_PLAYWRIGHT);
  try { return require('playwright-core'); }
  catch (error) {
    throw new Error('请通过 MULTIAGENTER_PLAYWRIGHT 指定宿主的 playwright-core。', { cause: error });
  }
}

const lane = {
  confirm: ['awaiting_approval'], active: ['queued', 'planning', 'implementing'],
  blocked: ['blocked'], delivered: ['delivered'],
};
async function board(page, rows, label) {
  const expected = Object.fromEntries(Object.entries(lane).map(([name, statuses]) => {
    const titles = rows.filter(row => statuses.includes(row.status)).map(row => row.title).sort();
    return [name, { titles, count: titles.length }];
  }));
  let actual;
  const deadline = Date.now() + 8000;
  do {
    actual = await page.evaluate(names => Object.fromEntries(names.map(name => {
      const items = document.getElementById(name + '-items');
      const titles = [...items.querySelectorAll('button .task-title')].filter(el => el.checkVisibility()).map(el => el.textContent).sort();
      return [name, { titles, count: Number(document.getElementById(name + '-count').textContent) }];
    })), Object.keys(lane));
    if (JSON.stringify(actual) === JSON.stringify(expected)) break;
    await delay(80);
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected, label);
  report.checks.push({ label, visibleTasks: rows.map(row => row.id) });
}

let browser, page;
const faults = [];
const hashes = [];
let rows = fixture;
async function control(page) {
  const filter = page.getByRole('checkbox', { name: '只看阻塞项目', exact: true })
    .or(page.getByRole('switch', { name: '只看阻塞项目', exact: true }))
    .or(page.getByRole('button', { name: '只看阻塞项目', exact: true }));
  assert.equal(await filter.count(), 1, '缺少可由键盘和辅助技术识别的“只看阻塞项目”控件。');
  return filter;
}
async function isOn(filter) {
  if (await filter.evaluate(el => el.matches('input[type=checkbox]'))) return filter.isChecked();
  const state = (await filter.getAttribute('aria-checked')) ?? await filter.getAttribute('aria-pressed');
  assert.ok(state === 'true' || state === 'false', '控件应提供可读取的开关状态。');
  return state === 'true';
}
async function screenshot(name) {
  await page.screenshot({ path: join(out, name), fullPage: true });
  report.screenshots.push(name);
}

try {
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const executablePath = process.env.MULTIAGENTER_CHROME || (existsSync(macChrome) ? macChrome : undefined);
  browser = await playwright().chromium.launch({ executablePath, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1336, height: 860 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
  await ctx.route('**/*', route => {
    const request = route.request();
    const address = new URL(request.url());
    if (address.origin !== url.origin || request.method() !== 'GET') {
      faults.push('意外的网络请求 ' + request.method() + ' ' + address.pathname);
      return route.abort();
    }
    if (address.pathname === '/api/tasks') return route.fulfill({ json: { tasks: rows } });
    return route.continue();
  });
  page = await ctx.newPage();
  page.setDefaultTimeout(4000);
  page.on('pageerror', error => faults.push(error.message));
  page.on('response', response => {
    const pathname = new URL(response.url()).pathname;
    if (['/', '/app.js', '/styles.css'].includes(pathname)) {
      hashes.push(response.body().then(bytes => { report.assets[pathname] = sha256(bytes); }).catch(error => faults.push(error.message)));
    }
  });
  assert.equal((await page.goto(url.href)).status(), 200);
  await board(page, fixture, '默认显示三个项目及全部分栏');
  const filter = await control(page);
  assert.equal(await isOn(filter), false);
  await filter.click();
  assert.equal(await isOn(filter), true);
  await board(page, fixture.filter(row => row.project === mixed), '开启筛选，仅保留阻塞项目并显示其全部任务');
  await screenshot('desktop.png');
  await filter.click();
  await board(page, fixture, '关闭筛选，恢复全部项目');
  const projectSelect = page.getByRole('combobox', { name: '项目', exact: true });
  await projectSelect.selectOption({ label: active });
  await board(page, fixture.filter(row => row.project === active), '选择仅在推进的项目');
  await filter.click();
  await board(page, [], '项目选择和阻塞条件取交集，当前无匹配');
  assert.ok((await page.locator('main').innerText()).match(/没有|暂无|无符合|无匹配|未找到|空/), '空结果需要可见反馈。');
  await filter.click();
  await board(page, fixture.filter(row => row.project === active), '取消阻塞条件，恢复原项目选择');
  await projectSelect.selectOption({ label: '全部项目' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '刷新', exact: true }).focus();
  let reached = false;
  for (let index = 0; index < 25; index++) {
    await page.keyboard.press('Tab');
    if (await filter.evaluate(el => el === document.activeElement)) { reached = true; break; }
  }
  assert.ok(reached, '小屏的 Tab 键应能到达阻塞项目筛选。');
  await page.keyboard.press('Space');
  assert.equal(await isOn(filter), true);
  await board(page, fixture.filter(row => row.project === mixed), '小屏用键盘启用筛选');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '小屏出现横向溢出。');
  await screenshot('mobile.png');
  rows = changed;
  await board(page, changed.filter(row => row.project === active), '自动刷新后移除已解除阻塞的项目，并纳入新受阻项目');
  assert.equal(await isOn(filter), true);
  await Promise.all(hashes);
  assert.deepEqual(Object.keys(report.assets).sort(), ['/', '/app.js', '/styles.css'].sort());
  assert.deepEqual(faults, [], '浏览器运行错误');
  report.passed = true;
} catch (error) {
  report.error = error.message;
  if (page) await screenshot('failure.png').catch(() => {});
  process.exitCode = 1;
} finally {
  await Promise.all(hashes);
  await browser?.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(out, 'acceptance.json'), JSON.stringify(report, null, 2) + '\n');
  console.log((report.passed ? '通过' : '未通过') + ' · ' + join(out, 'acceptance.json'));
  if (report.error) console.error(report.error);
}
