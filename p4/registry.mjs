import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

// The generic baseline verifier is always available. Native drivers are host extensions.
const require = createRequire(import.meta.url);
const generic = {
  id:'workspace.integration', title:'工作区基线集成验收', modules:null,
  defaultContract:() => '[[modules:*]]\n第一工程基线的 .workbench/verify-integration.mjs 是独立验收入口。工作线分别提供固定 Git 候选，系统以只读、无网络的方式向验收器传入干净候选树的 manifest.json。验收器从 modules 数组按 moduleId 读取 path、baseline、commit、tree，输出含唯一 id、passed 和 detail 的非空 checks。请在本接口补充业务输入、共享语义、每线责任与可观察的验收条件。',
  validateRunId:value => !value,
  checkBaseline:async modules => (await import('./workspace-gate.mjs')).inspectBaselineGate(modules[0]),
  load:() => import('./workspace-gate.mjs'),
};
const drivers = new Map([[generic.id, generic]]);
if (process.env.MULTIAGENTER_INTEGRATIONS !== 'off' && existsSync(new URL('./receipt-driver.mjs',import.meta.url))) {
  const { receipt } = require('./receipt-driver.mjs');
  drivers.set(receipt.id, receipt);
}
export const driverChoices = () => [...drivers.values()].map(({id,title,modules,exchanges,defaultContract}) =>
  ({id,title,modules,exchanges:exchanges ?? [],defaultContract:defaultContract()}));
export const defaultDriver = generic;
export const driverById = id => drivers.get(id);
export function matchesModules(driver, modules) {
  if (!driver.modules) return modules.length >= 2;
  const ids = new Set(modules.map(module => module.id));
  return ids.size === driver.modules.length && driver.modules.every(id => ids.has(id));
}
export async function publishedCapabilities(stateDir) {
  const lists = await Promise.all([...drivers.values()].map(async driver => (await driver.load()).listCapabilities({ stateDir })));
  return lists.flat();
}
