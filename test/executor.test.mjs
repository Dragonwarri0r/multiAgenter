import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createExecutor as makeExecutor, resolveWorkspace } from '../executor.mjs';
import { rolePrompt } from '../agents/prompts.mjs';
import { createTurnSelector } from '../agents/task-models.mjs';
import { exportSource } from '../scripts/oss.mjs';
import { bootstrapVersion, deliveryFormat } from '../src/contracts/repository-policy.mjs';
import { runTest } from '../src/adapters/sandbox/command.mjs';

function createExecutor(options) {
  const readContext = async () => ({checkedAt:new Date().toISOString(), catalogAvailable:true,
    quota:{status:'known',remainingPercent:60}, models:[{id:'gpt-6.2-sol',family:'sol'}]});
  return makeExecutor({...options,selectModel:createTurnSelector({readContext})});
}

const exec = promisify(execFile);
async function git(cwd, ...args) {
  const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false', ...args], { cwd });
  return stdout.trim();
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'multiagenter-exec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await git(source, 'init', '--quiet');
  await writeFile(join(source, 'hello.txt'), 'baseline\n');
  await git(source, 'add', '.');
  await git(source, 'commit', '--quiet', '-m', 'baseline');
  const pinned = await resolveWorkspace(source);
  const task = { id: randomUUID(), title: '更新问候语', description: '让输出为 candidate。', modelPolicy:{requestedModel:'Sol'} };
  const stateDir = join(root, 'state');
  const worktree = join(stateDir, 'worktrees', task.id, '1');
  return { ...pinned, task, worktree, stateDir };
}

const proposed = { summary: '更新 hello.txt', steps: ['替换旧问候语'], tests: ['grep -qx candidate hello.txt'] };
function sdk(perform) {
  return { startThread(options) {
    assert.equal(options.approvalPolicy, 'never');
    assert.equal(options.networkAccessEnabled, false);
    return { async runStreamed(prompt) {
      async function* events() {
        yield { type: 'thread.started', thread_id: `thread-${options.sandboxMode}` };
        const result = await perform(options, prompt);
        yield { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } };
        yield { type: 'turn.completed' };
      }
      return { events: events() };
    } };
  } };
}

function changingSdk(onPrompt) {
  return sdk(async ({ workingDirectory, sandboxMode }, prompt) => {
    onPrompt?.(sandboxMode, prompt);
    if (sandboxMode === 'read-only') {
      assert.equal(await readFile(join(workingDirectory, 'hello.txt'), 'utf8'), 'baseline\n');
      return proposed;
    }
    assert.equal(sandboxMode, 'workspace-write');
    await writeFile(join(workingDirectory, 'hello.txt'), 'candidate\n');
    return { summary: '已更新问候语' };
  });
}

test('自举从固定快照产生无业务标题的候选，宿主先检查候选再自测', async t=>{
  const root=await mkdtemp(join(tmpdir(),'self-host-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source'),stateDir=join(root,'state');
  await exportSource(source);
  await git(source,'init','-q');
  await git(source,'add','.');
  await git(source,'commit','-qm','fixture');
  const repo=await resolveWorkspace(source);
  const task={...repo,id:randomUUID(),title:'Private request',description:'Update docs',modelPolicy:{requestedModel:'Sol'}};
  let turns=0, tests=0, leak=false;
  const client=sdk(async ({workingDirectory,sandboxMode},prompt)=>{
    assert.ok(prompt.includes(bootstrapVersion));
    turns++;
    if (sandboxMode==='read-only') return {...proposed,tests:[
      'node --check server.mjs','node --test test/frame-average.test.mjs','node scripts/oss.mjs check',
    ]};
    await writeFile(join(workingDirectory,'README.md'),leak?JSON.stringify({format:deliveryFormat}):'Example');
    return {summary:'Revised'};
  });
  const executor=createExecutor({stateDir,client,testCommand:async (command,cwd,signal,opts)=>{
    assert.equal(opts.bootstrap,bootstrapVersion);
    tests++;
    return runTest(command,cwd,signal,opts);
  }});
  const input={...repo,task,worktree:join(stateDir,'worktrees',task.id,'1')};
  await assert.rejects(executor.plan({...input,task:{...task,bootstrap:undefined}}),/自举协议/);
  const plan=await executor.plan(input);
  await assert.rejects(executor.implement({...input,plan:{...plan,tests:['git push']}}),/自举自测/);
  assert.equal(turns,1);
  const result=await executor.implement({...input,plan});
  assert.equal(await git(input.worktree,'log','-1','--format=%s',result.commit),'Update Multiagenter framework');
  assert.equal(await git(source,'rev-parse','HEAD'),repo.baseline);
  leak=true;
  await assert.rejects(executor.implement({...input,plan,worktree:join(stateDir,'worktrees',task.id,'2')}),/业务记录/);
  assert.equal(tests,plan.tests.length);
});

test('quick guidance reaches the SDK prompts for single-repository tasks only', async t => {
  const cases = [
    { name: 'ordinary quick', fields: { route: 'quick' }, quick: true, android: false },
    { name: 'Android quick', fields: { route: 'quick', androidHandoff: {} }, quick: true, android: true },
    { name: 'historical quick without route', fields: {}, quick: true, android: false },
    { name: 'cross-repository line without route', quick: false, android: false, fields: {
      parentTaskId: 'workspace-task', moduleId: 'workbench', description: '共享接口以已固定的 v2 条款为准。',
    } },
  ];
  for (const { name, fields, quick, android } of cases) {
    await t.test(name, async t => {
      const f = await fixture(t);
      const task = { ...f.task, ...fields };
      const turns = [];
      const executor = createExecutor({ stateDir: f.stateDir,
        client: changingSdk((mode, prompt) => turns.push({ mode, prompt })),
        testCommand: async command => ({ command, passed: true, output: '' }),
      });
      const input = { ...f, task };
      const plan = await executor.plan(input);
      await executor.implement({ ...input, plan });
      assert.deepEqual(turns.map(({ mode }) => mode), ['read-only', 'workspace-write']);
      for (const { mode, prompt } of turns) {
        const planning = mode === 'read-only';
        assert.equal(prompt.includes('快速规划：'), quick && planning, mode);
        assert.equal(prompt.includes('快速实施：'), quick && !planning, mode);
        assert.equal(prompt.includes(rolePrompt.androidHandoff), android, mode);
        assert.ok(prompt.includes(planning ? rolePrompt.engineer : rolePrompt.implementation), mode);
        assert.ok(prompt.includes(rolePrompt.selfTest), mode);
        assert.ok(prompt.includes(task.description), mode);
      }
    });
  }
});

test('plan and candidate use the same committed content while the original branch advances', async t => {
  const f = await fixture(t);
  await writeFile(join(f.workspace, 'hello.txt'), 'user edits\n');
  const executor = createExecutor({ stateDir: f.stateDir, client: changingSdk(), testCommand: async (command, cwd) => {
    assert.equal(cwd, f.worktree);
    assert.equal(command, proposed.tests[0]);
    await exec('grep', ['-qx', 'candidate', 'hello.txt'], { cwd });
    return { command, passed: true, output: '' };
  } });
  const threads = [];
  const input = { ...f, onThread: id => threads.push(id) };
  const plan = await executor.plan(input);
  assert.deepEqual(plan, proposed);
  await git(f.workspace, 'commit', '-am', 'user commit');
  const sourceHead = await git(f.workspace, 'rev-parse', 'HEAD');
  const candidate = await executor.implement({ ...input, plan });
  assert.equal(await git(f.worktree, 'rev-parse', 'HEAD^'), f.baseline);
  assert.equal(candidate.commit, await git(f.worktree, 'rev-parse', 'HEAD'));
  assert.equal(await git(f.worktree, 'show', 'HEAD:hello.txt'), 'candidate');
  assert.deepEqual(candidate.tests, [{ command: proposed.tests[0], passed: true, output: '' }]);
  assert.deepEqual(threads, ['thread-read-only', 'thread-workspace-write']);
  assert.equal(await git(f.workspace, 'rev-parse', 'HEAD'), sourceHead);
  assert.equal(await git(f.workspace, 'status', '--porcelain'), '');
  assert.equal((await git(f.workspace, 'worktree', 'list', '--porcelain')).split('worktree ').length, 2);
});

test('重复使用快照时拒绝本地脏文件，保留原文件供核对', async t=>{
  const f=await fixture(t);
  const executor=createExecutor({stateDir:f.stateDir,client:changingSdk()});
  await executor.plan(f);
  const file=join(f.stateDir,'baselines',f.task.id,f.baseline,'hello.txt');
  await writeFile(file,'unrecorded');
  await assert.rejects(executor.plan(f),/方案快照包含未记录/);
  assert.equal(await readFile(file,'utf8'),'unrecorded');
});

test('a failed self-test retains the failed command and leaves the attempt without a commit', async t => {
  const f = await fixture(t);
  const failure = { command: proposed.tests[0], passed: false, output: 'mismatch' };
  const executor = createExecutor({ stateDir: f.stateDir, client: changingSdk(), testCommand: async () => failure });
  const plan = await executor.plan(f);
  await assert.rejects(executor.implement({ ...f, plan }), error => {
    assert.deepEqual(error.tests, [failure]);
    return /mismatch/.test(error.message);
  });
  assert.equal(await git(f.worktree, 'rev-parse', 'HEAD'), f.baseline);
});

test('self-tests cannot change the candidate after it is staged for verification', async t => {
  const f = await fixture(t);
  const executor = createExecutor({ stateDir: f.stateDir, client: changingSdk(), testCommand: async (command, cwd) => {
    await writeFile(join(cwd, 'hello.txt'), 'later edit');
    return { command, passed: true, output: '' };
  } });
  const plan = await executor.plan(f);
  await assert.rejects(executor.implement({ ...f, plan }), /自测改变了候选文件/);
  assert.equal(await git(f.worktree, 'rev-parse', 'HEAD'), f.baseline);
});

test('plan and candidate see the pinned commit history and reachable tags only', async t => {
  const f = await fixture(t);
  await git(f.workspace, 'tag', '-a', 'v1', '-m', 'release');
  await git(f.workspace, 'commit', '--allow-empty', '-m', 'increment');
  await git(f.workspace, 'tag', 'build');
  const baseline = await git(f.workspace, 'rev-parse', 'HEAD');
  const sourceDescription = await git(f.workspace, 'describe', '--long');
  await git(f.workspace, 'checkout', '-b', 'unrelated', 'v1');
  await git(f.workspace, 'commit', '--allow-empty', '-m', 'unrelated change');
  await git(f.workspace, 'tag', 'unrelated-build');
  const unrelated = await git(f.workspace, 'rev-parse', 'HEAD');
  const checkVersion = async cwd => {
    assert.equal(await git(cwd, 'rev-parse', 'HEAD'), baseline);
    assert.equal(await git(cwd, 'rev-list', '--count', 'HEAD'), '2');
    assert.equal(await git(cwd, 'describe', '--long'), sourceDescription);
    assert.equal(await git(cwd, 'tag', '--list'), 'build\nv1');
    await assert.rejects(git(cwd, 'cat-file', '-e', unrelated));
  };
  const executor = createExecutor({ stateDir: f.stateDir, client: sdk(async ({ workingDirectory, sandboxMode }) => {
    await checkVersion(workingDirectory);
    if (sandboxMode === 'read-only') return proposed;
    await writeFile(join(workingDirectory, 'hello.txt'), 'candidate\n');
    return { summary: '更新问候语' };
  }), testCommand: async (command, cwd) => {
    await checkVersion(cwd);
    return { command, passed: true, output: sourceDescription };
  } });
  const input = { ...f, baseline };
  const plan = await executor.plan(input);
  await git(f.workspace, 'tag', '-d', 'build');
  await executor.implement({ ...input, plan });
});

test('missing self-test instructions and unfinished repositories are rejected', async t => {
  const f = await fixture(t);
  await assert.rejects(resolveWorkspace(f.stateDir), /Git 工作目录/);
  const executor = createExecutor({ stateDir: f.stateDir, client: sdk(() => ({ ...proposed, tests: [] })) });
  await assert.rejects(executor.plan(f), /自测命令/);
});

test('an approved depth-one snapshot from an earlier controller gains its available history', async t => {
  const f = await fixture(t);
  await git(f.workspace, 'tag', '-a', 'v1', '-m', 'release');
  await git(f.workspace, 'commit', '--allow-empty', '-m', 'second commit');
  const baseline = await git(f.workspace, 'rev-parse', 'HEAD');
  const snapshot = join(f.stateDir, 'baselines', f.task.id, baseline);
  await mkdir(snapshot, { recursive: true });
  await git(snapshot, 'init', '--quiet');
  await git(snapshot, 'fetch', '--depth=1', '--no-tags', '--', f.workspace, baseline);
  await git(snapshot, 'checkout', '--detach', baseline);
  assert.equal(await git(snapshot, 'rev-list', '--count', 'HEAD'), '1');
  const executor = createExecutor({ stateDir: f.stateDir, client: changingSdk(), testCommand: async (command, cwd) => {
    assert.equal(await git(cwd, 'rev-list', '--count', 'HEAD'), '2');
    assert.equal(await git(cwd, 'tag', '--list'), 'v1');
    return { command, passed: true, output: 'ok' };
  } });
  await executor.implement({ ...f, baseline, plan: proposed });
});

test('both real SDK threads receive only local tools and omit MCP transport details', async t => {
  const f = await fixture(t);
  const cli = join(f.stateDir, 'fixture-cli.mjs');
  const calls = join(f.stateDir, 'calls.jsonl');
  await mkdir(f.stateDir, { recursive: true });
  await writeFile(cli, [
    '#!/usr/bin/env node',
    "import { appendFileSync, writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    `appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
    "if (args[0] === 'mcp') {",
    "  const enabled = !args.includes('mcp_servers={\"configured.server\"={enabled=false}}');",
    "  console.log(JSON.stringify([{ name: 'configured.server', enabled, transport: { token: ['fixture','private','value'].join('-') } }]));",
    '} else {',
    "  const cwd = args[args.indexOf('--cd') + 1];",
    "  const planning = args.includes('read-only');",
    "  if (!planning) writeFileSync(cwd + '/hello.txt', 'candidate');",
    `  const response = planning ? ${JSON.stringify(proposed)} : {summary: 'updated'};`,
    "  const events = [{ type: 'thread.started', thread_id: 'probe' },",
    "    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(response) } },",
    "    { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }];",
    "  for (const event of events) console.log(JSON.stringify(event));",
    '}',
  ].join('\n'), { mode: 0o700 });
  const previous = process.env.MULTIAGENTER_CODEX_PATH;
  process.env.MULTIAGENTER_CODEX_PATH = cli;
  t.after(() => {
    if (previous === undefined) delete process.env.MULTIAGENTER_CODEX_PATH;
    else process.env.MULTIAGENTER_CODEX_PATH = previous;
  });
  const executor = createExecutor({ stateDir: f.stateDir, testCommand: async command => ({ command, passed: true, output: '' }) });
  const plan = await executor.plan(f);
  await executor.implement({ ...f, plan });
  const recorded = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(recorded.map(args => args[0]), ['mcp', 'mcp', 'exec', 'mcp', 'mcp', 'exec']);
  for (const args of recorded.filter(args => args[0] === 'exec')) {
    assert.equal(args[args.indexOf('--model') + 1],'gpt-6.2-sol');
    for (const override of ['features.apps=false', 'features.plugins=false', 'features.hooks=false','features.multi_agent=false','features.multi_agent_v2=false',
      'mcp_servers={"configured.server"={enabled=false}}']) assert.ok(args.includes(override));
  }
  assert.ok(!JSON.stringify(recorded).includes('fixture-private-value'));
});
