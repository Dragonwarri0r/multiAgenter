import { isDeepStrictEqual } from 'node:util';

// Pure policy shared by the host, Git index, self-build and distribution checks.
export const manifest = 'scripts/public-files.json';
export const dataMarker = '.multiagenter-data.json';
export const dataFormat = 'multiagenter.data/v1';
export const deliveryFormat = 'multiagenter.delivery/v1';
export const bootstrapVersion = 'multiagenter.bootstrap/v1';
export const privatePaths=['.multiagenter',dataMarker,'docs/evidence','artifacts','results','data','deliveries','evidence',
    'worktrees','baselines','receipts','dist','**/deliveries/**','**/evidence/**','**/receipts/**',
    '*.sqlite','*.sqlite3','*.bundle','*.apk','*.aab','*.onnx','*.gguf','*.safetensors'];

export function validateManifest(list) {
  if (!Array.isArray(list) || list.some(s=>typeof s!=='string') || !list.includes(manifest) ||
      new Set(list.map(s=>s.toLowerCase())).size!==list.length)
    throw new Error('公开清单无效或存在重名文件。');
  list.forEach(checkPath);
}

// These are commands for the isolated implementation worktree. Publication,
// data export and integration runs have their own independent host entry points.
export const bootstrapInstruction = [
  bootstrapVersion+' 框架自举。只提交通用源码、说明和合成测试。真实需求、运行记录、交付索引和制品留在宿主。',
  '新增或删除源码须同步 scripts/public-files.json。不得把任务标题、业务字段或设备日志写进候选。',
  '自测只可使用 node --check <源码文件>、node --test <test/下的测试文件...> 或 node scripts/oss.mjs check。',
  '逐条提交命令，不拼接 shell。缺少外部验证时说明缺口。禁止自行归档、发布、合并、切换版本或替验收方签字。',
].join('\n');

export function checkBootstrapTests(tests,files) {
  if (!Array.isArray(tests) || !tests.length) throw new Error('自举需要明确的自测命令。');
  for (const test of tests) {
    if (test==='node scripts/oss.mjs check') {
      if (files && !files.has('scripts/oss.mjs')) throw new Error('自举自测脚本未纳入候选。');
      continue;
    }
    const [bin,flag,...paths] = typeof test==='string' ? test.split(' ') : [];
    if (bin!=='node' || !paths.length ||
        !(flag==='--check' && paths.length===1 && /\.m?js$/.test(paths[0]) ||
          flag==='--test' && paths.every(p=>/^test\/.+\.test\.mjs$/.test(p))) ||
        paths.some(p=>p.startsWith('-') || /[^a-zA-Z0-9_./-]/.test(p)))
      throw new Error('自举自测只允许逐条执行源码语法、指定测试或公开清单检查。');
    paths.forEach(checkPath);
    if (files && paths.some(path=>!files.has(path))) throw new Error('自举自测文件未纳入候选。');
  }
}

export function checkPath(name) {
  if (name === 'docspace/blueprint/.docspace/taxonomy.yml') return;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..' ||
        (part.startsWith('.') && !['.gitignore','.github','.workbench'].includes(part))) ||
      /^(?:docs\/evidence|p3|dist|results|deliveries|data|evidence|integrations|node_modules|artifacts)(?:\/|$)/i.test(name) ||
      /(?:^|\/)(?:node_modules|build|private|deliveries|evidence|worktrees|baselines|receipts|artifacts)(?:\/|$)/i.test(name) ||
      /^(?:docs\/(?:local-workbench|.*verification|project-baseline)\.md|scripts\/[\w-]+-profile\.mjs|p4\/(?:receipt-|capabilities)|test\/(?:delivery-archive|p3-|android-handoff|inspect-run-receipt|p4-capabilities|p4-flow\.))/i.test(name) ||
      /(?:\.local\.(?:json|yml)|\.test\.private\.mjs|(?:^|\/)(?:auth|credentials|secrets)\.(?:json|yml))$/i.test(name) ||
      !(/^(LICENSE|\.gitignore)$/.test(name) || /\.(?:md|html|js|mjs|json|css|yml)$/.test(name))) {
    throw new Error('禁止导出的路径 ' + name);
  }
}

// Keep the offending text out of diagnostics and CI logs.
export function checkText(name, body) {
  // Recognize structured data even when renamed as a fixture or pasted into a source document.
  if (/["'](?:format|schemaVersion)["']\s*:\s*["'](?:multiagenter\.(?:data|delivery)|workspace\.integration\.receipt)\/v\d+["']/.test(body) ||
      /["'](?:qaTaskId|taskId|id|runId)["']\s*:\s*["'](?:qa-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}["']/i.test(body))
    throw new Error(name+' 含业务记录，请改用合成样例。');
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

export function checkDependencies(files, prefix = '') {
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

export function receipt(task) {
  // Only fixed identifiers. Never copy a DB row, command, free text, or host path.
  const route = task.route ?? 'quick';
  const candidates = route==='multi' ? task.multi?.manifest : [{baseline:task.baseline, commit:task.candidate?.commit}];
  const oid = value=>typeof value==='string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
  if (task.status!=='delivered' || typeof task.id!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(task.id) ||
      !['quick','standard','multi','android-qa'].includes(route) || !Array.isArray(candidates) || !candidates.length ||
      candidates.some(item=>!oid(item?.baseline) || !oid(item?.commit)) ||
      (route==='multi' && (candidates.length<2 || new Set(candidates.map(item=>item.moduleId)).size!==candidates.length ||
        candidates.some(item=>typeof item.moduleId!=='string' || !/^[a-z][a-z0-9-]{0,39}$/.test(item.moduleId)))))
    throw new Error('交付记录缺少有效的任务、基线或候选标识。');
  const checksum = task.candidate?.sha256;
  return {format:deliveryFormat,id:task.id,route,status:task.status,
    approvedVersion:Number.isSafeInteger(task.approvedVersion)?task.approvedVersion:null,
    candidates:candidates.map(({moduleId,baseline,commit})=>({...(route==='multi'?{moduleId}:{}),baseline,commit})),
    ...(typeof checksum==='string' && /^[a-f0-9]{64}$/.test(checksum)?{artifactSha256:checksum}:{})};
}
