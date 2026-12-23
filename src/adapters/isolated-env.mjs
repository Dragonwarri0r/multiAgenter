import { delimiter, dirname, isAbsolute, join } from 'node:path';

export function publicEnv(home, scratch = home) {
  const bins = (process.env.PATH || '').split(delimiter).filter(dir =>
    isAbsolute(dir) && !dir.split('/').includes('node_modules'));
  return {HOME:home,CODEX_HOME:join(home,'.codex'),PATH:[dirname(process.execPath),...bins].join(delimiter),
    TMPDIR:scratch,LANG:process.env.LANG || 'en_US.UTF-8',npm_config_offline:'true',
    MULTIAGENTER_DOCUMENTS:'markdown',MULTIAGENTER_INTEGRATIONS:'off',
    MULTIAGENTER_OPENPENCIL:join(home,'unconfigured'),MULTIAGENTER_DOCSPACE_BIN:join(home,'unconfigured')};
}
