import { readFile } from 'node:fs/promises';
import { assertStateDirectory } from '../src/adapters/storage-boundary.mjs';
import { importedProjects } from '../docspace/library.mjs';
import { preview } from '../projects/manifest.mjs';
import { check, localGit, pruneApks, publish, readManifest } from '../projects/registry.mjs';

const [action,dir,arg,expected,key] = process.argv.slice(2);
if (!dir || !arg) throw new Error('用法 node scripts/project.mjs 操作 状态目录 工程标识或配置文件 [版本] [确认值]');
const stateDir = assertStateDirectory(dir);
const print = data => console.log(JSON.stringify(data,null,2));
if (action === 'preview' || action === 'import') {
  const data = await preview(JSON.parse(await readFile(arg)));
  const {files,guide,...summary} = data;
  if (action === 'preview') print({...summary,sourceFiles:files.length,guide,independentPlan:null});
  else {
    const pin = await publish(stateDir,data,expected);
    print({ref:pin.ref,generation:pin.generation,project:pin.external});
  }
} else if (['milestone','work','sync'].includes(action)) {
  print(await localGit(stateDir,arg,action,process.argv.slice(5)));
} else if (action === 'prune-apks') {
  print(await pruneApks(stateDir,arg,expected));
} else {
  const project = (await importedProjects(stateDir)).find(p=>p.external.id === arg)?.external;
  if (!project) throw new Error('工程未登记。');
  if (action === 'verify') print(await check(stateDir,project,true));
  else if (action === 'manifest') print(await readManifest(stateDir,project));
  else if (action === 'writeback') {
    const {writeback} = await import('../projects/writeback.mjs');
    print(await writeback(stateDir,project,expected,key));
  } else throw new Error('不支持该操作。');
}
