import { git, gitBytes } from '../../../adapters/git.mjs';
import { assertSourceDirectory } from '../storage-boundary.mjs';
import { checkBootstrapTests, checkDependencies, checkPath, checkText, dataMarker, manifest, privatePaths, validateManifest } from '../../contracts/repository-policy.mjs';

const utf8 = new TextDecoder('utf-8',{fatal:true});
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const limit = 16*1024*1024;

export function verifyFrameworkTree(directory, tree, signal, tests) {
  return checkTree(directory,tree,signal,{tests});
}

// A later writer may update the manifest. Only checkpoints defer set equality.
export function verifyFrameworkCheckpoint(directory, tree, signal) {
  return checkTree(directory,tree,signal,{checkpoint:true});
}

// Read the actual index tree or commit using the host's policy. Never load modules from the candidate.
async function checkTree(directory, tree, signal, {tests,checkpoint}) {
  if (!oid.test(tree)) throw new Error('本体检查需要固定的 Git 对象。');
  const listing=await gitBytes(directory,['ls-tree','--full-tree','-rlz',tree],{signal});
  let total=0;
  const files=utf8.decode(listing).split('\0').filter(Boolean).map(row=>{
    const match=/^100644 blob ([0-9a-f]+) +(\d+)\t(.+)$/.exec(row);
    if (!match || !oid.test(match[1])) throw new Error('本体只接受普通源码文件，禁止链接、可执行文件和子模块。');
    const [,id,size,name]=match;
    checkPath(name);
    total+=Number(size);
    if (+size>1024*1024 || total>limit) throw new Error('本体 Git 树文件大小超限。');
    return {id,name,size:+size};
  });
  if (!files.length) throw new Error('本体 Git 树为空。');
  const batch=await gitBytes(directory,['cat-file','--batch'],{
    signal,input:files.map(f=>f.id+'\n').join(''),maxBuffer:limit+1024*1024,
  });
  const contents=new Map();
  let offset=0;
  for (const {id,name,size} of files) {
    const end=batch.indexOf(10,offset);
    if (end<0 || batch.toString('ascii',offset,end)!==id+' blob '+size || batch[end+1+size]!==10)
      throw new Error('本体 Git 对象读取不完整。');
    const body=utf8.decode(batch.subarray(end+1,end+1+size));
    checkText(name,body);
    contents.set(name,body);
    offset=end+size+2;
  }
  const list=JSON.parse(contents.get(manifest) || 'null');
  validateManifest(list);
  if (!checkpoint && (files.length!==list.length || list.some(name=>!contents.has(name))))
    throw new Error('本体 Git 树必须与公开清单逐项相符。');
  if (tests) checkBootstrapTests(tests,contents);
  const pkg=checkDependencies(contents);
  if (pkg?.name!=='multiagenter' || pkg.private!==true || !contents.has('server.mjs') || !contents.has('package-lock.json'))
    throw new Error('不是有效的框架本体版本。');
  return files.length;
}

export async function checkHistory(directory,revision,signal) {
  if (await git(directory,['rev-parse','--is-shallow-repository'],signal)!=='false')
    throw new Error('请使用完整的本体仓历史进行发布检查。');
  const history=await git(directory,['rev-list',revision,'--full-history','--max-count=1','--',
    ...privatePaths.map(path=>':(top,icase)'+path)],signal);
  if (history) throw new Error('本体仓历史存在业务数据或制品路径，请隔离原仓并复核全部引用。');
}

export async function frameworkBaseline(directory,revision,signal) {
  assertSourceDirectory(directory);
  if (!oid.test(revision)) throw new Error('需要固定的 Git 基线。');
  const entries=(await git(directory,['ls-tree','--full-tree','--name-only',revision,'--',dataMarker,manifest,'package.json'],signal)).split('\n');
  if (entries.includes(dataMarker) || await git(directory,['rev-list','-1',revision,'--',dataMarker],signal))
    throw new Error('数据仓提交禁止作为开发或自举基线。');
  if (!entries.includes(manifest)) {
    if (await git(directory,['rev-list','-1',revision,'--',manifest],signal))
      throw new Error('本体历史存在公开清单，当前版本缺少该清单。');
    if (!entries.includes('package.json')) return false;
    const text=await git(directory,['show',revision+':package.json'],signal);
    let pkg;
    try { pkg=JSON.parse(text); } catch { return false; }
    if (pkg?.name!=='multiagenter') return false;
    throw new Error('本体缺少公开清单，禁止将旧版本作为普通业务工程。');
  }
  await checkHistory(directory,revision,signal);
  await verifyFrameworkTree(directory,revision,signal);
  return true;
}
