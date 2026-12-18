#!/usr/bin/env node
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { loadPrivateEnv } from '../apps/server/lib/env.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { SystemUpdater } from '../apps/server/lib/updater.mjs';

const args = process.argv.slice(2);
const hasFlag = flag => args.includes(flag);
const flagValue = flag => {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const pref = args.find(a => a.startsWith(`${flag}=`));
  return pref ? pref.slice(flag.length + 1) : undefined;
};

const homeDir = resolve(process.env.HOME || homedir() || '.');
const rawHome = process.env.EMMA_HOME ? String(process.env.EMMA_HOME).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir) : resolve(homeDir, '.emma');
const home = resolve(rawHome);
await loadPrivateEnv(resolve(home, '.env')).catch(() => {});
const store = await new Store(resolve(home, 'data', 'emma.sqlite')).open().catch(() => null);

const updater = new SystemUpdater({
  repoRoot: resolve('.'),
  home,
  store,
  onShutdownRequested: ({ delayMs }) => {
    setTimeout(() => process.exit(0), delayMs || 50).unref?.();
  }
});

try {
  if (hasFlag('--status')) {
    console.log(JSON.stringify(await updater.getStatus(), null, 2));
  } else if (hasFlag('--check')) {
    console.log(JSON.stringify(await updater.checkForUpdates({ remote: flagValue('--remote'), branch: flagValue('--branch') }), null, 2));
  } else if (hasFlag('--restart')) {
    console.log(JSON.stringify(await updater.restartService({ source: 'cli' }), null, 2));
  } else {
    const result = await updater.applyUpdate({
      remote: flagValue('--remote'),
      branch: flagValue('--branch'),
      allowDirty: hasFlag('--allow-dirty'),
      restart: !hasFlag('--no-restart'),
      source: 'cli'
    });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error?.code || 'UPDATE_FAILED', message: error?.message || String(error) }, null, 2));
  process.exitCode = 1;
} finally {
  store?.close?.();
}
