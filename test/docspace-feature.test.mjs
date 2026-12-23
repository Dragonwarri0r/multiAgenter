import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const gitAdapter = new URL('../adapters/git.mjs', import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url !== gitAdapter) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export const diffs = new Map();
        export async function changedCandidateFiles(_directories, _baseline, commit) {
          return diffs.get(commit);
        }
      `,
    };
  },
});
const [{describeFeature}, {diffs}] = await Promise.all([
  import('../docspace/feature.mjs'),
  import(gitAdapter),
]).finally(() => hooks.deregister());

const title = '重启后恢复历史记录';
const baseline = 'a'.repeat(40);

function project(moduleId, files, tests = []) {
  const commit = (diffs.size + 1).toString(16).padStart(40, '0');
  diffs.set(commit, files.map(([change, path]) => ({change, path})));
  return {moduleId, workspace: '/workspace/' + moduleId, baseline, candidate: {commit, tests}};
}

function describe(task) {
  return describeFeature({id: 'history', title, ...task}, assert.fail, undefined, '/state');
}

function assertFileList(body, files) {
  assert.ok(body.includes(files.map(([change, path]) => '- ' + change + ' `' + path + '`').join('\n')));
}

test('多份前置说明中优先推荐 Android 实现、单测和首份说明', async () => {
  const source = 'app/src/main/java/com/example/history/History.kt';
  const unitTest = 'app/src/test/java/com/example/history/HistoryTest.kt';
  const doc = '01-需求说明.md';
  const files = [
    ['D', '00-旧说明.md'],
    ['M', doc],
    ['A', '02-实施说明.md'],
    ['M', '03-验收说明.md'],
    ['M', 'app/build.gradle.kts'],
    ['M', source],
    ['A', unitTest],
  ];
  const result = await describe(project('android', files, [
    {command: './gradlew lintDebug', passed: false},
    {command: './gradlew testDebugUnitTest', passed: true},
  ]));
  assert.deepEqual(result.locations, [source, unitTest, doc].map(path => ({module: 'android', path})));
  assert.equal(result.practice, 'android 上次变更涉及 ' + [source, unitTest, doc].join('、') +
    '。\n该候选通过的自测入口为 ./gradlew testDebugUnitTest。');
  assert.equal(result.applies, title);
  assertFileList(result.body, files);
  assert.ok(result.body.includes('- 未通过 · `./gradlew lintDebug`\n- 通过 · `./gradlew testDebugUnitTest`'));
});

test('各工程独立推荐实现、文档及对应的测试路径', async () => {
  const projects = [
    ['android', 'app/src/main/java/com/example/History.kt', 'app/src/androidTest/java/com/example/HistorySmoke.kt'],
    ['desktop', 'desktop/src/history.js', 'desktop/test/history-harness.js'],
    ['riftwalker', 'desktop/src/history.js', 'tools/riftwalker-accuracy/check-history.sh'],
    ['web', 'src/history.tsx', 'ui/history.spec.tsx'],
    ['service', 'lib/history.cjs', 'checks/history.test.cjs'],
  ];
  const doc = 'README.md';
  const lines = projects.map(([module, source, verification]) =>
    project(module, [doc, ...[source, verification].sort()].map(path => ['M', path])));
  const result = await describe({multi: {lines}});
  assert.deepEqual(result.locations, projects.flatMap(([module, source, verification]) =>
    [source, verification, doc].map(path => ({module, path}))));
  assert.equal(result.practice, projects.map(([module, source, verification]) =>
    module + ' 上次变更涉及 ' + [source, verification, doc].join('、') + '。').join('\n'));
});

for (const {name, files, paths} of [
  {
    name: '缺少测试时补入下一个实现',
    files: [['M', 'README.md'], ['M', 'package.json'], ['M', 'src/history.js'], ['A', 'src/storage.js']],
    paths: ['src/history.js', 'README.md', 'src/storage.js'],
  },
  {
    name: '实现不足时用构建与配置文件补位',
    files: [['M', 'app/build.gradle.kts'], ['M', 'package.json'], ['A', 'src/history.js'], ['M', 'vite.config.js']],
    paths: ['src/history.js', 'app/build.gradle.kts', 'package.json'],
  },
  {
    name: '只有文档时按差异顺序最多推荐三份',
    files: [['M', 'README.md'], ['M', 'docs/design.markdown'], ['A', 'docs/howto.MD'], ['A', 'docs/release.md']],
    paths: ['README.md', 'docs/design.markdown', 'docs/howto.MD'],
  },
  {
    name: '全部删除时推荐为空且正文保留删除记录',
    files: [['D', 'README.md'], ['D', 'src/history.js'], ['D', 'test/history.test.js']],
    paths: [],
  },
]) {
  test(name, async () => {
    const result = await describe(project('history', files));
    assert.deepEqual(result.locations, paths.map(path => ({module: 'history', path})));
    assert.equal(result.practice, paths.length ? 'history 上次变更涉及 ' + paths.join('、') + '。' : '');
    assertFileList(result.body, files);
  });
}
