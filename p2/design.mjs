import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sha = value => createHash('sha256').update(value).digest('hex');
const openPencilVersion = '0.17.0';
const assets = {
  source: { filename: 'design.fig', contentType: 'application/octet-stream', checksum: 'sourceDigest' },
  preview: { filename: 'preview.png', contentType: 'image/png', checksum: 'previewDigest' },
};

function directory({ stateDir, taskId, version }) {
  if (typeof taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(taskId) || !Number.isSafeInteger(version) || version < 1) {
    throw new Error('无效的设计任务标识或版本。');
  }
  return join(resolve(stateDir), 'designs', taskId, 'v' + version);
}

async function firstUsable(paths, mode, error) {
  for (const path of paths) {
    try { await access(path, mode); if ((await stat(path)).isFile()) return path; }
    catch (failure) { if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(failure.code)) throw failure; }
  }
  throw new Error(error);
}

function findCli(stateDir) {
  const paths = (process.env.PATH || '').split(delimiter).filter(isAbsolute).map(path => join(path, 'openpencil'));
  for (let here = resolve(stateDir); ; here = dirname(here)) {
    paths.push(join(here, '.multiagenter/p2-tools/node_modules/.bin/openpencil'));
    if (dirname(here) === here) break;
  }
  return firstUsable(process.env.MULTIAGENTER_OPENPENCIL ? [resolve(process.env.MULTIAGENTER_OPENPENCIL)] : paths,
    constants.X_OK, '找不到 OpenPencil CLI，请按 docs/openpencil.md 安装或设置 MULTIAGENTER_OPENPENCIL。');
}

function findFont() {
  const paths = process.env.MULTIAGENTER_DESIGN_FONT ? [process.env.MULTIAGENTER_DESIGN_FONT] : [
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf', '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  ];
  return firstUsable(paths, constants.R_OK, '需要可读的本地中文字体，请设置 MULTIAGENTER_DESIGN_FONT。');
}

export async function designAvailable(stateDir) {
  try {
    const [cli] = await Promise.all([findCli(stateDir),findFont()]);
    const {stdout} = await run(cli,['--version'],{timeout:5000,maxBuffer:32768});
    return stdout.trim() === openPencilVersion;
  }
  catch { return false; }
}

function normalize(spec) {
  if (!Array.isArray(spec?.screens) || !spec.screens.length || spec.screens.length > 12) throw new Error('设计稿需包含 1 至 12 个状态。');
  const ids = new Set();
  return { screens: spec.screens.map(screen => {
    if (typeof screen?.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(screen.id) || ids.has(screen.id)) throw new Error('设计分区标识无效或重复。');
    ids.add(screen.id);
    if (!['detail', 'modal', 'banner'].includes(screen.layout)) throw new Error('设计状态缺少支持的布局。');
    const canonical = { id: screen.id, layout: screen.layout };
    for (const [field, limit] of [['title', 80], ['heading', 120], ['body', 480], ['action', 64]]) {
      if (typeof screen[field] !== 'string' || !screen[field].trim() || screen[field].length > limit) throw new Error('设计字段无效：' + field);
      canonical[field] = screen[field].trim();
    }
    return canonical;
  }) };
}

// Build native editable frame, rectangle and text layers. All strings are document data.
function frame(id, name, x, y, width, height, fill, children = [], cornerRadius = 0) {
  return { type: 'frame', id, name, x, y, width, height, fill, layout: 'none', children, cornerRadius };
}

function text(id, content, x, y, width, size, color) {
  let units = 0;
  const lines = [''];
  for (const char of content) {
    const advance = char.charCodeAt(0) < 128 ? 0.68 : 1.04;
    if (char === '\n' || (units && (units + advance) * size > width - 4)) {
      lines.push('');
      units = 0;
    }
    if (char !== '\n') { lines[lines.length - 1] += char; units += advance; }
  }
  return { type: 'text', id, name: content.split('\n')[0], content: lines.join('\n'), fontFamily: 'Board CJK',
    fontSize: size, lineHeight: 1.35, x, y, width, height: Math.ceil(lines.length * size * 1.35 + 4),
    textGrowth: 'fixed-width-height', fill: color };
}

function screenLayers(screen) {
  const id = 'screen:' + screen.id + ':';
  const width = 400;
  const banner = screen.layout === 'banner';
  const modal = screen.layout === 'modal';
  const label = text(id + '-label', screen.title, 0, 0, width, 19, '#172F2B');
  const top = label.height + 12;
  const contentWidth = banner ? 356 : (modal ? 300 : 336);
  const heading = text(id + '-heading', screen.heading, 16, 16, contentWidth - 32, banner ? 16 : 20, '#182F2C');
  const body = text(id + '-body', screen.body, 16, heading.y + heading.height + 8, contentWidth - 32, 14, '#43534D');
  const action = text(id + '-action-label', screen.action, 12, 6, contentWidth - 56, 14, banner ? '#275A46' : '#FFFFFF');
  // Compact button for short text; long localized labels can wrap at the content boundary.
  const buttonWidth = Math.min(contentWidth - 32, Math.max(76, [...screen.action].length * 15 + 24));
  const button = frame(id + '-action', screen.action, 16, body.y + body.height + 14, buttonWidth, action.height + 10,
    banner ? '#E3ECE3' : '#225E4D', [{ ...action, width: buttonWidth - 24 }], 5);
  const panelHeight = button.y + button.height + 16;
  const panel = frame(id + '-panel', screen.heading, (width - contentWidth) / 2, modal ? 80 : 56, contentWidth,
    panelHeight, banner ? '#FFF3D8' : '#FFFFFF', [heading, body, button], 8);
  const boardHeight = Math.max(290, panel.y + panelHeight + (banner ? 78 : 24));
  const chrome = frame(id + '-chrome', '工作台导航', 0, 0, width, 36, '#1C342D',
    [text(id + '-brand', '研发工作台', 14, 7, 180, 15, '#FFFFFF')]);
  const children = [chrome];
  if (modal) {
    children.push(text(id + '-back-title', '项目分发墙', 20, 44, 200, 18, '#384C43'));
    children.push(frame(id + '-scrim', '弹窗遮罩', 0, 36, width, boardHeight - 36, '#34493D45'));
  }
  children.push(panel);
  if (banner) {
    children.push(frame(id + '-queue', '列表保持可见', 22, panel.y + panel.height + 12, 356, 48,
      '#FFFFFF', [text(id + '-queue-label', '等我确认', 14, 11, 210, 15, '#283F36')], 6));
  }
  return frame(id, screen.title, 0, 0, width, top + boardHeight, '#F6F8F5', [label,
    frame(id + '-viewport', '项目墙', 0, top, width, boardHeight, '#E8EEE9', children, 6)]);
}

function documentFor(title, frames) {
  const columns = Math.min(3, frames.length);
  const width = columns * 400 + (columns - 1) * 24 + 48;
  const heading = text('board-heading', title, 24, 20, width - 48, 24, '#172F2B');
  let y = heading.y + heading.height + 20;
  const children = [heading];
  for (let i = 0; i < frames.length; i += columns) {
    const row = frames.slice(i, i + columns);
    children.push(...row.map((item, col) => ({ ...item, x: 24 + col * 424, y })));
    y += Math.max(...row.map(item => item.height)) + 24;
  }
  return { version: '2.8', fonts: [{ name: 'Board CJK', url: 'render-font.ttf' }],
    children: [frame('design-board', title, 0, 0, width, y, '#F6F8F5', children)] };
}

function descriptor(dir, record) {
  return { ...record, ref: 'openpencil:' + record.taskId + '/v' + record.version + '#sha256=' + record.digest,
    sourcePath: join(dir, assets.source.filename), previewPath: join(dir, assets.preview.filename) };
}

export async function readDesignAsset(options) {
  const dir = directory(options);
  const file = Object.hasOwn(assets, options.kind) && assets[options.kind];
  if (!file) throw new Error('无效的设计制品类型。');
  const pin = JSON.parse(await readFile(join(dir, 'design.json'), 'utf8'));
  const bytes = await readFile(join(dir, file.filename));
  if (sha(bytes) !== pin[file.checksum]) throw new Error('设计文件与固定版本的摘要不一致。');
  return { bytes, contentType: file.contentType, filename: file.filename };
}

export async function saveDesign({ stateDir, taskId, version, title, spec, signal }) {
  const options = { stateDir, taskId, version };
  const dir = directory(options);
  if (typeof title !== 'string' || !title.trim() || title.length > 240) throw new Error('设计稿需要有效的标题。');
  const normalized = normalize(spec);
  async function existing() {
    const record = JSON.parse(await readFile(join(dir, 'design.json'), 'utf8'));
    if (record.title !== title || JSON.stringify(record.spec) !== JSON.stringify(normalized)) throw new Error('同版设计已固定为其他内容。');
    await Promise.all(Object.keys(assets).map(kind => readDesignAsset({ ...options, kind })));
    return descriptor(dir, record);
  }
  const present = await access(dir).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (present) return existing();
  await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(dirname(dir), '.design-'));
  try {
    const cli = await findCli(stateDir);
    const cliRun = args => run(cli, args, { cwd: staging, signal, timeout: 90000, maxBuffer: 2 * 1024 * 1024 });
    const toolVersion = (await cliRun(['--version'])).stdout.trim();
    if (toolVersion !== openPencilVersion) throw new Error('OpenPencil 版本应为 ' + openPencilVersion + '，实际是 ' + toolVersion);
    await copyFile(await findFont(), join(staging, 'render-font.ttf'));
    const fontDigest = sha(await readFile(join(staging, 'render-font.ttf')));
    const frames = normalized.screens.map(screenLayers);
    const doc = documentFor(title, frames);
    await writeFile(join(staging, 'layers.pen'), JSON.stringify(doc));
    await cliRun(['export', 'layers.pen', '-f', 'fig', '-o', 'design.fig']);
    await cliRun(['export', 'layers.pen', '-f', 'png', '-o', 'preview.png', '--font-policy', 'strict']);
    const info = JSON.parse((await cliRun(['info', 'design.fig', '--json'])).stdout);
    if (!(info.types?.FRAME >= frames.length && info.types?.TEXT >= frames.length * 4)) throw new Error('OpenPencil 回读缺少可编辑的画框或文字图层。');
    const sourceDigest = sha(await readFile(join(staging, 'design.fig')));
    const previewDigest = sha(await readFile(join(staging, 'preview.png')));
    const parts = frames.map((f, i) => ({ id: normalized.screens[i].id,
      digest: sha(JSON.stringify([toolVersion, fontDigest, normalized.screens[i], f])) }));
    const digest = sha(JSON.stringify([sourceDigest, previewDigest, parts]));
    const record = { tool: 'OpenPencil', toolVersion, taskId, version, title, spec: normalized,
      parts, sourceDigest, previewDigest, digest, layers: info.types };
    await rm(join(staging, 'render-font.ttf'));
    await rm(join(staging, 'layers.pen'));
    await writeFile(join(staging, 'design.json'), JSON.stringify(record, null, 2));
    try { await rename(staging, dir); }
    catch (error) { if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') return existing(); throw error; }
    return descriptor(dir, record);
  } finally { await rm(staging, { recursive: true, force: true }); }
}
