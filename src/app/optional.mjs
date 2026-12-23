import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// Only host-owned entry points can be loaded. No paths from a task or its repository.
const require = createRequire(import.meta.url);
const entry = '../../integrations/android/index.mjs';
export const deviceInstalled = process.env.MULTIAGENTER_INTEGRATIONS !== 'off' &&
  existsSync(new URL(entry, import.meta.url));
function unavailable() {
  throw Object.assign(new Error('当前安装未启用 Android 独立验收接入，请在原工作台继续验收。'), {status:503});
}
export const deviceVerification = () => deviceInstalled ? require(entry) : unavailable();
export const getHandoffPlan = id => deviceVerification().getHandoffPlan(id);

export function createDeviceServices(options) {
  let loaded;
  const load = () => loaded ??= deviceVerification().initialize(options);
  const registered = () => deviceInstalled && existsSync(join(options.stateDir, 'p3', 'android-handoff.json'));
  // Preserve task ownership on a managed restart, even if the pilot was unregistered.
  if (deviceInstalled && existsSync(join(options.stateDir,'p3','android-handoff.owner.json'))) load();
  const android = {
    busy: () => loaded?.android.busy() ?? false,
    close: () => loaded?.android.close(),
    recover: task => { if (deviceInstalled) load().android.recover(task); },
    start: (...args) => load().android.start(...args),
    artifact: (...args) => load().android.artifact(...args),
    baseState: (...args) => load().android.baseState(...args),
    discoverDevices: () => deviceInstalled ? load().android.discoverDevices() : [],
    handoffBaseState: (...args) => load().android.handoffBaseState(...args),
    startHandoff: (...args) => load().android.startHandoff(...args),
  };
  const handoff = {
    owner: () => loaded?.handoff.owner() ?? null,
    owns: task => Boolean(loaded?.handoff.owns(task)),
    configure(input) {
      if (Object.hasOwn(input,'androidHandoff') && typeof input.androidHandoff !== 'boolean')
        throw new options.RequestError(400,'androidHandoff 需要 JSON 布尔值。');
      if (input.route === 'android-qa' && !deviceInstalled) unavailable();
      if (input.androidHandoff || (input.route === 'auto' && registered())) return load().handoff.configure(input);
      return null;
    },
    options: () => registered() ? load().handoff.options() : {projects:[],devices:[]},
    preset: () => registered() ? load().handoff.preset() : null,
    requirePilot: (...args) => load().handoff.requirePilot(...args),
    inheritBaseline: (...args) => load().handoff.inheritBaseline(...args),
    initial: (...args) => load().handoff.initial(...args),
    readPinned: (...args) => load().handoff.readPinned(...args),
    execute: (...args) => load().handoff.execute(...args),
  };
  return {android, handoff};
}
