// Only Node and these local modules are used by the pinned pre-commit hooks.
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, gitBytes } from '../adapters/git.mjs';
import { dataMarker as marker, dataFormat as format, receipt } from '../src/contracts/repository-policy.mjs';
import { verifyFrameworkTree } from '../src/adapters/git/framework.mjs';

const sha = bytes=>createHash('sha256').update(bytes).digest('hex');
async function indexEnv(target) {
  return process.env.GIT_INDEX_FILE && await realpath(process.cwd())===await realpath(target)
    ? {GIT_INDEX_FILE:resolve(process.env.GIT_INDEX_FILE)} : {};
}

export async function checkFrameworkIndex(target) {
  const tree=await git(target,['write-tree'],undefined,await indexEnv(target));
  const count=await verifyFrameworkTree(target,tree);
  return {tree,count};
}

// Old reports are retained in place. New automatic archives have exactly the
// projection below, even when a file was force-added or edited after staging.
export async function checkDeliveryIndex(target) {
  const identity=await indexEnv(target);
  const staged=async args=>(await gitBytes(target,args,{identity})).toString('utf8').split('\0').filter(Boolean);
  const changed=await staged(['diff','--cached','--no-renames','--name-status','-z','--']);
  const metadata=new Set(['.gitignore','README.md',marker]);
  for (let i=0;i<changed.length;i+=2) {
    const name=changed[i+1];
    if (!metadata.has(name) && !(changed[i]==='A' && name.startsWith('deliveries/')))
      throw new Error('数据仓日常提交仅允许维护仓库说明、标识和追加交付索引。历史资料需单独审核。');
  }
  let deliveries=0;
  for (const entry of await staged(['ls-files','--stage','-z'])) {
    const match=/^100644 ([0-9a-f]+) 0\t(.+)$/.exec(entry);
    if (!match) throw new Error('数据仓索引只能包含普通文件。');
    const [,oid,name]=match;
    if (metadata.delete(name)) {
      if (name===marker && await git(target,['cat-file','blob',oid])!==JSON.stringify({format}))
        throw new Error('数据仓格式标识无效。');
      continue;
    }
    if (name.startsWith('docs/')) continue;
    if (!name.startsWith('deliveries/')) throw new Error('数据仓索引含未授权的文件。');
    const bytes=await gitBytes(target,['cat-file','blob',oid]);
    try {
      const row=JSON.parse(bytes);
      const projected=receipt({...row,baseline:row.candidates[0].baseline,
        candidate:{commit:row.candidates[0].commit,sha256:row.artifactSha256},multi:{manifest:row.candidates}});
      if (name!=='deliveries/'+row.id+'-'+sha(bytes)+'.json' || !bytes.equals(Buffer.from(JSON.stringify(projected,null,2)+'\n')))
        throw new Error();
    } catch { throw new Error('交付索引字段、格式或文件摘要不匹配。'); }
    deliveries++;
  }
  if (metadata.size) throw new Error('缺少数据仓必需的元文件。');
  return {deliveries};
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const check=process.argv[2]==='framework' ? checkFrameworkIndex : checkDeliveryIndex;
  check(process.cwd()).catch(error=>{console.error(error.message);process.exitCode=1;});
}
