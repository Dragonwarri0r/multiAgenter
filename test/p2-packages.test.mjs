import test from 'node:test';
import assert from 'node:assert/strict';
import { retainedPackages } from '../p2/roles.mjs';

test('改一个界面状态时按包的全部设计依赖失效，跨区工作包也要重审', () => {
  const inputs = { product:{ref:'docspace:1',digest:'product'},teamVersion:1,baseline:'git-sha',
    design:{parts:[{id:'a',digest:'a1'},{id:'b',digest:'b1'},{id:'c',digest:'c1'}]} };
  const packages = [{id:'a', dependsOn:['a']}, {id:'b', dependsOn:['b','c']}, {id:'c', dependsOn:['c']}];
  const prior = {inputs,artifact:{packages}};
  const changed = structuredClone(inputs);
  changed.design.parts[2].digest='c2';
  assert.deepEqual([...retainedPackages(prior,changed).values()], [packages[0]]);
  changed.product.ref='docspace:2';
  assert.equal(retainedPackages(prior,changed).size,0);
});
