import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = 'scripts/public-files.json';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export function checkPath(name) {
  if (name === 'docspace/blueprint/.docspace/taxonomy.yml') return;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..' ||
        (part.startsWith('.') && !['.gitignore','.github','.workbench'].includes(part))) ||
      /^(?:docs\/evidence|p3|dist|results|deliveries|data|evidence|integrations|node_modules|artifacts)(?:\/|$)/i.test(name) ||
      /(?:^|\/)(?:node_modules|build|private)(?:\/|$)/i.test(name) ||
      /^(?:docs\/(?:local-workbench|.*verification|project-baseline)\.md|scripts\/[\w-]+-profile\.mjs|p4\/(?:receipt-|capabilities)|test\/(?:delivery-archive|p3-|android-handoff|inspect-run-receipt|p4-capabilities|p4-flow\.))/i.test(name) ||
      /(?:\.local\.(?:json|yml)|\.test\.private\.mjs|(?:^|\/)(?:auth|credentials|secrets)\.(?:json|yml))$/i.test(name) ||
      !(/^(LICENSE|\.gitignore)$/.test(name) || /\.(?:md|html|js|mjs|json|css|yml)$/.test(name))) {
    throw new Error('禁止导出的路径 ' + name);
  }
}

// Keep the offending text out of diagnostics and CI logs.
export function checkText(name, body) {
  const checks = [
    ['二进制', /\0/],
    ['本机路径', /\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:\\+Users\\+|\/private\/var\/folders\//i],
    ['内网地址', /(?:\.corp\.|\.intern[a]l\b|https?:\/\/(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.))/i],
    ['私有工程或主机', /[a-z]+-claw-perception|[a-z]+demoandroid|\/vsproj\/|(?:[a-z0-9-]+\.)+(?:intranet|lan|localdomain)\b/i],
    ['真实任务链接', /(?:localhost|127\.0\.0\.1):\d+\/(?:#task=|api\/tasks\/)[\da-f-]{32,}/i],
    ['设备标识', /(?:serial|hardwareId|deviceSerial)['"]?\s*:\s*['"][A-Z0-9]{12,}['"]|\b[A-F0-9]{14,18}\b/],
    ['凭据', /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{20,}|(?:token|password|api[_-]?key)['"]?\s*[:=]\s*['"][^'"\s]{12,}['"]/i],
    ['凭据', /(?:https?|ssh|git\+https):\/\/[^/\s@]+:[^/\s@]+@|\b(?:npm_[a-z0-9]{30,}|xox[baprs]-[\w-]{15,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b|\bBearer\s+[\w./+=-]{12,}/i],
    ['凭据', /(?:_authToken|(?:^|[^\w])(?:[\w]+_)?(?:token|secret|password|api[_-]?key|access_key_id))['"]?\s*[:=]\s*['"]?[\w+./=-]{12,}(?=$|['",\s])/im],
  ];
  for (const [label, pattern] of checks) {
    if (pattern.test(body)) throw new Error(name + ' 含' + label + '，请人工复查。');
  }
}

async function sourceFile(base, name) {
  checkPath(name);
  let path = base;
  for (const part of name.split('/')) {
    path = join(path, part);
    const file = await lstat(path);
    if (file.isSymbolicLink() || (path === join(base, name) ? !file.isFile() : !file.isDirectory())) {
      throw new Error('只允许普通文件和目录 ' + name);
    }
    if (file.isFile() && file.nlink !== 1) throw new Error('禁止导出硬链接 ' + name);
    if (file.isFile() && file.size > 1024 * 1024) throw new Error('文件超限 ' + name);
  }
  const bytes = await readFile(path);
  const text = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  checkText(name, text);
  return {name, bytes, text, sha256:hash(bytes)};
}

function checkDependencies(files, prefix = '') {
  const pkg = JSON.parse(files.get(prefix + 'package.json'));
  const lock = JSON.parse(files.get(prefix + 'package-lock.json'));
  const metadata = lock.packages?.[''];
  if (lock.lockfileVersion !== 3 || !metadata ||
      !['name','version','license','dependencies','optionalDependencies','devDependencies','engines']
        .every(key => isDeepStrictEqual(pkg[key],metadata[key]))) throw new Error('包元数据和锁文件不一致。');
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!/^https:\/\/registry\.npmjs\.org\/[^?#\s]+\.tgz$/.test(entry.resolved) ||
        !/^sha512-[a-zA-Z0-9+/]{86}==$/.test(entry.integrity) || !entry.license) {
      throw new Error('依赖来源、完整性或许可字段需复核。');
    }
  }
  return pkg;
}

export async function inspect(base = root) {
  if (!(await lstat(resolve(base))).isDirectory()) throw new Error('源码根必须为普通目录。');
  const list = JSON.parse((await sourceFile(base, manifest)).text);
  if (!Array.isArray(list) || list.some(s=>typeof s !== 'string') || !list.includes(manifest) ||
      new Set(list.map(s => s.toLowerCase())).size !== list.length)
    throw new Error('公开清单无效或存在重名文件。');
  const entries = await Promise.all(list.sort().map(name => sourceFile(base, name)));
  const files = new Map(entries.map(entry => [entry.name, entry.text]));
  for (const name of ['README.md','LICENSE','SECURITY.md','CONTRIBUTING.md','THIRD_PARTY_NOTICES.md',
    'CHANGELOG.md','docs/oss-plan.md','docs/repositories.md','scripts/data.mjs','test/data-repo.test.mjs',
    'examples/quick/demo.mjs','examples/multi/demo.mjs',
    'tools/openpencil/package.json','tools/openpencil/package-lock.json','scripts/oss.mjs','scripts/doctor.mjs',
    'scripts/release-p1.mjs','scripts/accept-p1.mjs','examples/multi/.workbench/verify-integration.mjs',
    'test/oss.test.mjs','test/public-runtime.test.mjs','test/p4-generic-gate.test.mjs',
    'server.mjs','package.json','package-lock.json','scripts/test-public.mjs','.gitignore','.github/workflows/ci.yml']) {
    if (!files.has(name)) throw new Error('公开清单缺少 ' + name);
  }
  const pkg = checkDependencies(files);
  checkDependencies(files,'tools/openpencil/');
  const workflow = files.get('.github/workflows/ci.yml');
  const actions = [...workflow.matchAll(/^\s*-\s+uses:\s+(\S+)/gm)].map(match=>match[1]);
  if (!actions.length || actions.some(action=>!/^actions\/(?:checkout|setup-node)@[0-9a-f]{40}$/.test(action)) ||
      !workflow.includes('node scripts/oss.mjs check --tracked') || !workflow.includes('npm run oss:verify'))
    throw new Error('请固定 CI 依赖的提交并保留公开仓和独立安装检查。');
  if (!pkg.private || pkg.license !== 'Apache-2.0' ||
      hash(files.get('LICENSE').replace(/\r\n/g,'\n')) !== 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30')
    throw new Error('请核对源码包发布设置和 Apache-2.0 正文。');
  for (const [name, text] of files) {
    if (!name.endsWith('.md')) continue;
    for (const [, link] of text.matchAll(/\]\(([^ )#]+)(?:#[^ )]*)?\)/g)) {
      if (/^https?:\/\//.test(link)) continue;
      if (!files.has(posix.join(posix.dirname(name), link))) throw new Error(name + ' 的链接未导出 ' + link);
    }
  }
  const digest = hash(JSON.stringify(entries.map(({name,sha256}) => [name,sha256])));
  return {entries,digest};
}

// The private development tree intentionally has extra files. The release tree cannot.
export async function auditExport(base, {installed = false} = {}) {
  const snapshot = await inspect(base);
  const expected = new Set(snapshot.entries.map(file=>file.name));
  const folders = new Set();
  for (const name of expected) {
    for (let dir = posix.dirname(name); dir !== '.'; dir = posix.dirname(dir)) folders.add(dir);
  }
  async function visit(dir) {
    for (const item of await readdir(join(base,dir),{withFileTypes:true})) {
      const name = posix.join(dir,item.name);
      if (item.isDirectory()) {
        if (installed && name === 'node_modules') continue;
        if (folders.has(name)) { await visit(name); continue; }
      } else if (item.isFile() && expected.delete(name)) continue;
      throw new Error('导出目录混入清单外文件、目录或链接。请从新目录重新导出。');
    }
  }
  await visit('');
  if (expected.size) throw new Error('导出目录缺少清单文件。');
  return snapshot;
}

export async function checkTracked(base = root) {
  const snapshot = await inspect(base);
  const git = args=>promisify(execFile)('git',args,{cwd:base,
    env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')))});
  if ((await git(['rev-parse','--show-prefix'])).stdout !== '\n')
    throw new Error('必须在独立公开仓库根目录核对跟踪文件。');
  if ((await git(['rev-parse','--is-shallow-repository'])).stdout.trim()!=='false')
    throw new Error('请使用完整的本体仓历史进行发布检查。');
  const {stdout} = await git(['ls-files','--stage','-z']);
  const index = stdout.split('\0').filter(Boolean);
  const files = new Map(snapshot.entries.map(file=>[file.name,file.bytes]));
  if (index.length !== files.size) {
    throw new Error('Git 跟踪文件与公开清单不同。请只在独立公开仓库核对此项。');
  }
  for (const entry of index) {
    const match = /^100644 ([0-9a-f]{40}|[0-9a-f]{64}) 0\t(.+)$/.exec(entry);
    const bytes = match && files.get(match[2]);
    if (!bytes) throw new Error('Git 跟踪文件或模式与公开清单不同。');
    const objectId = createHash(match[1].length===40?'sha1':'sha256')
      .update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    if (match[1]!==objectId) throw new Error('Git 索引与已检查的源码字节不同。');
    files.delete(match[2]);
  }
  // A later deletion cannot make an earlier data commit safe to distribute.
  const privatePaths=['.multiagenter','.multiagenter-data.json','docs/evidence','artifacts','results','data','deliveries','evidence',
    'dist','*.sqlite','*.sqlite3','*.bundle','*.apk','*.aab','*.onnx','*.gguf','*.safetensors'];
  const history = await git(['rev-list','--all','--full-history','--max-count=1','--',
    ...privatePaths.map(path=>':(top,icase)'+path)]);
  if (history.stdout.trim()) throw new Error('本体仓历史存在业务数据或制品路径，请隔离原仓并复核全部引用。');
  return snapshot;
}

export async function exportSource(target, base = root) {
  // Validate all input before creating anything. Never merge with an older export.
  const snapshot = await inspect(base);
  const parent = dirname(resolve(target));
  if (!(await lstat(parent)).isDirectory()) throw new Error('导出目标的上级必须为普通目录。');
  await mkdir(target,{mode:0o700});
  for (const {name,bytes} of snapshot.entries) {
    const path = join(target,name);
    await mkdir(dirname(path),{recursive:true});
    await writeFile(path,bytes,{flag:'wx'});
  }
  if ((await auditExport(target)).digest !== snapshot.digest) throw new Error('导出后内容不一致。');
  return snapshot;
}

export function publicEnv(home, scratch = home) {
  const bins = (process.env.PATH || '').split(delimiter).filter(dir =>
    isAbsolute(dir) && !dir.split('/').includes('node_modules'));
  return {HOME:home,CODEX_HOME:join(home,'.codex'),PATH:[dirname(process.execPath),...bins].join(delimiter),
    TMPDIR:scratch,LANG:process.env.LANG || 'en_US.UTF-8',npm_config_offline:'true',
    MULTIAGENTER_DOCUMENTS:'markdown',MULTIAGENTER_INTEGRATIONS:'off',
    MULTIAGENTER_OPENPENCIL:join(home,'unconfigured'),MULTIAGENTER_DOCSPACE_BIN:join(home,'unconfigured')};
}

function run(cwd, args, env = process.env) {
  return new Promise((ok, fail) => {
    const child = spawn('npm', args, { cwd, env, stdio:'inherit' });
    child.once('error', fail);
    child.once('exit', code => code === 0 ? ok() : fail(new Error('npm ' + args[0] + ' 未通过')));
  });
}

async function main([action, path, ...rest]) {
  let result;
  if (rest.length || (action === 'check' && path && path !== '--tracked') || (action === 'verify' && path))
    throw new Error('多余或不支持的参数。');
  if (action === 'check') result = path ? await checkTracked() : await inspect();
  else if (action === 'audit') {
    result = await auditExport(resolve(path || 'dist/multiagenter'));
    if (result.digest !== (await inspect()).digest) throw new Error('候选与当前源码摘要不同，请重新导出。');
  }
  else if (action === 'export') {
    const target = resolve(path || 'dist/multiagenter');
    if (!path) await mkdir(dirname(target), {recursive:true});
    result = await exportSource(target);
    console.log('源码目录',target);
  } else if (action === 'verify') {
    const scratch = await mkdtemp(join(tmpdir(), 'multiagenter-public-'));
    const target = join(scratch, 'source');
    try {
      result = await exportSource(target);
      await run(target,['ci','--prefer-offline','--ignore-scripts','--no-audit','--no-fund']);
      // Only installation may use the caller's npm cache and registry configuration.
      const home = join(scratch,'home');
      await mkdir(home,{mode:0o700});
      const env = publicEnv(home,scratch);
      await run(target,['run','doctor'],env);
      await run(target,['test'],env);
      await run(target,['run','demo'],env);
      await run(target,['run','demo:multi'],env);
      if ((await auditExport(target,{installed:true})).digest !== result.digest ||
          (await inspect()).digest !== result.digest) throw new Error('验证期间源码发生变化。');
    } finally {
      await rm(scratch, {recursive:true,force:true});
    }
  } else throw new Error('用法 node scripts/oss.mjs check [--tracked] | audit [候选目录] | export [新目录] | verify');
  console.log('已核对',result.entries.length,'个文件，清单 SHA-256',result.digest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {console.error(error.message); process.exitCode=1;});
}
