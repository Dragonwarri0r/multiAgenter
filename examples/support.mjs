import { setTimeout as delay } from 'node:timers/promises';
import { createController } from '../controller.mjs';
import { resolveWorkspace } from '../executor.mjs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../adapters/git.mjs';
import { publicEnv } from '../src/adapters/isolated-env.mjs';

export async function inDemo(run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'multiagenter-demo-')));
  const original = process.env;
  try {
    process.env = publicEnv(root);
    await run(root, join(root, 'state'));
  } finally {
    process.env = original;
    await rm(root, { recursive: true, force: true });
  }
}

async function commit(directory, changes, message) {
  for (const [name, contents] of Object.entries(changes)) {
    const file = join(directory, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  await git(directory, ['add', '--all']);
  await git(directory, ['-c', 'user.name=Demo', '-c', 'user.email=demo@localhost',
    'commit', '--quiet', '-m', message]);
  return git(directory, ['rev-parse', 'HEAD']);
}

export async function repository(root, name, files) {
  const path = join(root, name);
  await mkdir(path);
  await git(path, ['init', '--quiet']);
  return { path, baseline:await commit(path, files, 'Baseline') };
}

// Script only the model response. The controller and the underlying Git and sandbox adapters run normally.
export function demoController(stateDir, answerFor) {
  let sequence = 0;
  const sdkClient = {
    startThread({workingDirectory, sandboxMode}) {
      const thread = 'demo-' + ++sequence;
      return { async runStreamed(prompt, {outputSchema}) {
        const answer = await answerFor(workingDirectory, sandboxMode, outputSchema.properties, prompt);
        return {events:[
          {type:'thread.started', thread_id:thread},
          {type:'item.completed', item:{type:'agent_message', text:JSON.stringify(answer)}},
          {type:'turn.completed'},
        ]};
      }};
    },
  };
  return createController({stateDir, resolveWorkspace, sdkClient, readModelContext:async () => ({
    catalogAvailable:true, models:[{id:'demo-local',family:'other'}], quota:{status:'known',remainingPercent:100},
  })});
}

export async function waitFor(controller, id, expected) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const task = controller.get(id);
    if (task.status === expected) return task;
    if (task.status === 'blocked') throw new Error(task.error + ' ' + (task.failureTests?.[0]?.output || ''));
    await delay(25);
  }
  throw new Error('等待超时 ' + expected);
}
