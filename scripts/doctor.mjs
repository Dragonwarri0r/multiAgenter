import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { assertStateDirectory } from '../src/adapters/storage-boundary.mjs';
import { installedTools } from '../src/app/capabilities.mjs';
import { codexCli } from '../src/adapters/codex/client.mjs';
import { runTest } from '../src/adapters/sandbox/command.mjs';
import { readModelContext } from '../agents/model-policy.mjs';

const command = promisify(execFile);
const flags = new Set(process.argv.slice(2));
for (const flag of flags) if (!['--live','--json','--strict'].includes(flag)) throw new Error('用法 npm run doctor -- [--live] [--strict] [--json]');
const checks = [];
function record(name, ok, detail, required = true) {
  checks.push({name,ok,required,detail});
}
async function succeeds(bin,args) {
  try {
    await command(bin,args,{timeout:10000,maxBuffer:128*1024});
    return true;
  } catch { return false; } // Never emit auth or CLI output.
}
const state = resolve(process.env.MULTIAGENTER_STATE_DIR || '.multiagenter');
let found;
record('Node.js',Number(process.versions.node.split('.')[0]) >= 24,process.version);
let parent = state;
try {
  assertStateDirectory(state);
  found=await installedTools(state);
  for (;;) {
    try {
      if (!(await stat(parent)).isDirectory()) throw new Error();
      await access(parent,constants.R_OK | constants.W_OK | constants.X_OK);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(parent) === parent) throw error;
      parent = dirname(parent);
    }
  }
  record('状态目录',true,parent === state ? '可读写' : '上级目录允许创建状态目录');
} catch (error) { record('状态目录',false,error.code ? '请检查 MULTIAGENTER_STATE_DIR 及上级目录权限' : error.message); }
if (!found) {
  if (flags.has('--json')) console.log(JSON.stringify({ok:false,checks},null,2));
  else console.error(checks.at(-1).detail);
  process.exit(1);
}
const git = found.git;
record('Git',git,git ? '可运行' : '需要 PATH 中可运行的 Git');
const work = await mkdtemp(join(tmpdir(),'workbench-doctor-'));
try {
  let db;
  try {
    db = new DatabaseSync(join(work,'probe.sqlite'));
    db.exec('CREATE TABLE probe (id INTEGER)');
    record('SQLite',true,'临时数据库可写');
  } catch { record('SQLite',false,'检查 Node.js 和临时目录权限'); }
  finally { db?.close(); }
  const cli = found.codex;
  record('Codex CLI',cli,cli ? '可运行' : '运行 npm ci 或检查 MULTIAGENTER_CODEX_PATH');
  const auth = cli && await succeeds(codexCli(),['login','status']);
  record('Codex 登录',auth,auth ? '已登录，未调用模型' : '真实任务需先运行 npx --no-install codex login',flags.has('--strict'));
  const sandbox = cli && await runTest('node --version',work);
  record('系统沙箱',Boolean(sandbox?.passed),sandbox?.passed ? '隔离命令执行成功' : '请在允许启动系统沙箱的本机终端运行');
  if (flags.has('--live') && auth) {
    const data = await readModelContext({timeoutMs:10000});
    record('自动选模',Boolean(data.auto.model),data.auto.reason);
  } else if (flags.has('--live')) record('自动选模',false,'未登录，未读取额度或模型目录');
} finally { await rm(work,{recursive:true,force:true}); }
record('文档',Boolean(found.documents),found.documents || found.documentError || '检查文档后端配置和 Docspace CLI 绝对路径');
record('OpenPencil',found.design,found.design ? '版本正确，字体文件可读' : '标准流程需 OpenPencil 0.17.0 和可读的字体文件',false);
record('Android',found.deviceInstalled,found.deviceInstalled ? '已安装，未检查设备' : '未安装可选接入',false);
const ok = checks.every(c=>!c.required || c.ok);
if (flags.has('--json')) console.log(JSON.stringify({ok,checks},null,2));
else for (const c of checks) console.log(c.ok ? '✓' : c.required ? '✗' : '○',c.name,'·',c.detail);
if (!ok) process.exitCode = 1;
