import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (manifest.schemaVersion !== 'workspace.integration/v1') throw new Error('不支持的输入版本');
function version(id) {
  const module = manifest.modules.find(item => item.moduleId === id);
  if (!module) throw new Error('缺失工程 ' + id);
  return readFileSync(join(module.path, 'api.txt'), 'utf8').trim();
}
const client = version('client');
const service = version('service');
const checks = [{id:'api-v2', passed:client === 'v2' && service === 'v2',
  detail:'client=' + client + ', service=' + service,
  affectedModules:['client','service'].filter(id => version(id) !== 'v2')}];
console.log(JSON.stringify({schemaVersion:manifest.schemaVersion,checks}));
