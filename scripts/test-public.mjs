import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPath, publicEnv } from './oss.mjs';

const root = new URL('../', import.meta.url);
const files = JSON.parse(await readFile(new URL('scripts/public-files.json',root),'utf8'));
const tests = files.filter(name=>/^test\/.+\.test\.mjs$/.test(name));
if (!tests.length) throw new Error('公开清单中没有测试。');
tests.forEach(checkPath);

const home = await mkdtemp(join(tmpdir(),'public-tests-'));
try {
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=3', ...tests], {
    cwd:fileURLToPath(root), env:publicEnv(home), stdio:'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(home,{recursive:true,force:true});
}
