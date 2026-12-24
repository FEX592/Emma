import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

export function isValidPackageName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 214 && PACKAGE_NAME_RE.test(name);
}

export function resolveDepsStatePath() {
  if (process.env.EMMA_DEPS_STATE_FILE) {
    return resolve(process.env.EMMA_DEPS_STATE_FILE);
  }
  const homeDir = resolve(process.env.HOME || homedir() || '.');
  const rawHome = process.env.EMMA_HOME
    ? String(process.env.EMMA_HOME).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir)
    : resolve(homeDir, '.emma');
  return join(resolve(rawHome), 'data', 'deps-state.json');
}

export async function loadDepsState(statePath = resolveDepsStatePath()) {
  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        updated: parsed.updated && typeof parsed.updated === 'object' ? parsed.updated : {},
        lastCheckedAt: typeof parsed.lastCheckedAt === 'string' ? parsed.lastCheckedAt : null,
        lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' ? parsed.lastUpdatedAt : null,
        freshInstalledAt: typeof parsed.freshInstalledAt === 'string' ? parsed.freshInstalledAt : null
      };
    }
  } catch {}
  return { updated: {}, lastCheckedAt: null, lastUpdatedAt: null, freshInstalledAt: null };
}

export async function saveDepsState(state, statePath = resolveDepsStatePath()) {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export async function readInstalledVersion(root, pkgName) {
  if (!isValidPackageName(pkgName)) return null;
  try {
    const pkgJson = JSON.parse(await readFile(join(root, 'node_modules', pkgName, 'package.json'), 'utf8'));
    return typeof pkgJson?.version === 'string' && pkgJson.version.trim() ? pkgJson.version.trim() : null;
  } catch {
    return null;
  }
}

export function formatSavedVersion(existingRange, installedVersion) {
  const clean = String(installedVersion || '').trim();
  if (!clean) return existingRange;
  const raw = String(existingRange || '').trim();
  if (raw.startsWith('^')) return `^${clean}`;
  if (raw.startsWith('~')) return `~${clean}`;
  // Exact pins (and anything else) save as the exact installed version so future boots match cleanly.
  return clean;
}

export function filterPendingUpdates(outdatedEntries, { installedVersions = {}, state = {} } = {}) {
  const updatedMap = state?.updated && typeof state.updated === 'object' ? state.updated : {};
  const pending = [];
  for (const [name, info] of outdatedEntries) {
    if (!isValidPackageName(name)) continue;
    const latest = typeof info?.latest === 'string' ? info.latest.trim() : '';
    const current = installedVersions[name] || (typeof info?.current === 'string' ? info.current.trim() : '') || (typeof info?.wanted === 'string' ? info.wanted.trim() : '');
    if (!latest || latest === 'unknown') continue;
    if (current && current === latest) continue;
    const saved = updatedMap[name];
    if (saved && typeof saved.version === 'string' && saved.version === latest && (!current || current === saved.version)) {
      continue;
    }
    pending.push([name, { ...info, current: current || 'unknown', latest }]);
  }
  return pending;
}

export function buildInstallLatestArgs({ hasPnpm, packages, isDev = false }) {
  const specs = packages.filter(isValidPackageName).map(name => `${name}@latest`);
  if (hasPnpm) {
    return {
      cmd: 'pnpm',
      args: ['add', isDev ? '--save-dev' : '--save-prod', ...specs]
    };
  }
  return {
    cmd: 'npm',
    args: ['install', '--no-audit', '--no-fund', isDev ? '--save-dev' : '--save', ...specs]
  };
}

export async function syncPackageJsonVersions(root, pkgNames, { state, isFreshInstall = false } = {}) {
  const pkgPath = join(root, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const now = new Date().toISOString();
  const nextState = {
    updated: { ...(state?.updated || {}) },
    lastCheckedAt: now,
    lastUpdatedAt: state?.lastUpdatedAt || null,
    freshInstalledAt: isFreshInstall ? now : (state?.freshInstalledAt || null)
  };
  const updatedSummary = [];
  let changedPkgJson = false;

  for (const name of pkgNames) {
    if (!isValidPackageName(name)) continue;
    const installedVersion = await readInstalledVersion(root, name);
    if (!installedVersion) continue;
    let section = null;
    if (pkg.dependencies && Object.prototype.hasOwnProperty.call(pkg.dependencies, name)) section = 'dependencies';
    else if (pkg.devDependencies && Object.prototype.hasOwnProperty.call(pkg.devDependencies, name)) section = 'devDependencies';
    if (section) {
      const nextSpec = formatSavedVersion(pkg[section][name], installedVersion);
      if (pkg[section][name] !== nextSpec) {
        pkg[section][name] = nextSpec;
        changedPkgJson = true;
      }
    }
    nextState.updated[name] = { version: installedVersion, updatedAt: now };
    updatedSummary.push({ name, version: installedVersion });
  }

  if (changedPkgJson) {
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
  if (updatedSummary.length > 0 || isFreshInstall) {
    nextState.lastUpdatedAt = now;
  }
  return { changedPkgJson, updatedSummary, state: nextState };
}

async function promptUser(query) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolvePrompt => {
    rl.question(query, answer => {
      rl.close();
      resolvePrompt(answer.trim());
    });
  });
}

function detectPnpm() {
  try {
    execFileSync('pnpm', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function parseRootArg(argv) {
  const idx = argv.indexOf('--root');
  if (idx >= 0 && argv[idx + 1]) return resolve(argv[idx + 1]);
  const pref = argv.find(a => a.startsWith('--root='));
  if (pref) return resolve(pref.slice('--root='.length));
  if (process.env.EMMA_ROOT) return resolve(process.env.EMMA_ROOT);
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function splitBySection(pkg, names) {
  const prod = [];
  const dev = [];
  for (const name of names) {
    if (!isValidPackageName(name)) continue;
    if (pkg.devDependencies && Object.prototype.hasOwnProperty.call(pkg.devDependencies, name)
      && !(pkg.dependencies && Object.prototype.hasOwnProperty.call(pkg.dependencies, name))) {
      dev.push(name);
    } else {
      prod.push(name);
    }
  }
  return { prod, dev };
}

function applyLatestInstall({ root, hasPnpm, pkg, names }) {
  const { prod, dev } = splitBySection(pkg, names);
  if (prod.length > 0) {
    const { cmd, args } = buildInstallLatestArgs({ hasPnpm, packages: prod, isDev: false });
    execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
  }
  if (dev.length > 0) {
    const { cmd, args } = buildInstallLatestArgs({ hasPnpm, packages: dev, isDev: true });
    execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
  }
  return [...prod, ...dev];
}

function parseOutdatedEntries(raw) {
  if (!raw || !raw.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    return parsed.filter(item => item && item.name).map(item => [item.name, item]);
  }
  if (parsed && typeof parsed === 'object') {
    return Object.entries(parsed);
  }
  return [];
}

async function main() {
  const argv = process.argv.slice(2);
  const installLatestMode = argv.includes('--install-latest');
  const root = parseRootArg(argv);
  const statePath = resolveDepsStatePath();

  let pkg;
  try {
    pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch {
    return;
  }

  const allDepNames = [...new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {})
  ])].filter(isValidPackageName);
  if (allDepNames.length === 0) return;

  const hasPnpm = detectPnpm();
  const state = await loadDepsState(statePath);

  if (installLatestMode) {
    if (process.env.EMMA_SKIP_LATEST_INSTALL === '1') {
      console.log('Skipping latest dependency installation (EMMA_SKIP_LATEST_INSTALL=1).');
      return;
    }
    console.log('Installing latest dependency versions for fresh install...');
    try {
      const upgraded = applyLatestInstall({ root, hasPnpm, pkg, names: allDepNames });
      const synced = await syncPackageJsonVersions(root, upgraded, { state, isFreshInstall: true });
      await saveDepsState(synced.state, statePath);
      if (synced.updatedSummary.length > 0) {
        console.log('Saved latest dependency versions:');
        for (const item of synced.updatedSummary) {
          console.log(` - ${item.name}@${item.version}`);
        }
      }
    } catch (err) {
      console.log(`Could not fetch latest dependency versions (${err?.message || err}); continuing with installed versions.`);
      const synced = await syncPackageJsonVersions(root, allDepNames, { state, isFreshInstall: true });
      await saveDepsState(synced.state, statePath);
    }
    return;
  }

  console.log('Inspecting installed dependencies for updates...');
  let outdatedRaw = '';
  try {
    const cmd = hasPnpm ? 'pnpm' : 'npm';
    outdatedRaw = execFileSync(cmd, ['outdated', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    outdatedRaw = typeof err?.stdout === 'string' ? err.stdout : (err?.stdout ? String(err.stdout) : '');
  }

  const outdatedEntries = parseOutdatedEntries(outdatedRaw);
  if (outdatedEntries === null) {
    console.log('Could not parse dependency update output; continuing with existing dependencies.');
    return;
  }

  const installedVersions = {};
  for (const name of allDepNames) {
    const v = await readInstalledVersion(root, name);
    if (v) installedVersions[name] = v;
  }

  const pendingEntries = filterPendingUpdates(outdatedEntries, { installedVersions, state });
  if (pendingEntries.length === 0) {
    state.lastCheckedAt = new Date().toISOString();
    await saveDepsState(state, statePath).catch(() => {});
    console.log('All dependencies are up to date.');
    return;
  }

  console.log('\nAvailable dependency updates:');
  for (const [name, info] of pendingEntries) {
    console.log(` - ${name}: current ${info.current} -> latest ${info.latest}`);
  }

  if (!process.stdin.isTTY) {
    console.log('Non-interactive shell detected; skipping dependency update prompt.');
    return;
  }

  const choice = (await promptUser('\nDo you want to apply these updates? [Y]es / [N]o / [S]elect: ')).toUpperCase();
  if (choice === 'N' || choice === 'NO') {
    console.log('Skipping updates, continuing with existing dependencies...');
    return;
  }

  let selectedNames = [];
  if (choice === 'S' || choice === 'SELECT') {
    for (const [name] of pendingEntries) {
      const ans = (await promptUser(`Upgrade package "${name}"? [y/N]: `)).toLowerCase();
      if (ans === 'y' || ans === 'yes') selectedNames.push(name);
    }
    if (selectedNames.length === 0) {
      console.log('No packages selected for upgrade.');
      return;
    }
    console.log(`Upgrading selected packages: ${selectedNames.join(', ')}...`);
  } else {
    selectedNames = pendingEntries.map(([name]) => name);
    console.log('Upgrading all outdated dependencies to latest and saving...');
  }

  const upgraded = applyLatestInstall({ root, hasPnpm, pkg, names: selectedNames });
  const synced = await syncPackageJsonVersions(root, upgraded, { state });
  await saveDepsState(synced.state, statePath);
  if (synced.updatedSummary.length > 0) {
    console.log('Updated and saved dependencies (will not re-apply on next boot):');
    for (const item of synced.updatedSummary) {
      console.log(` - ${item.name}@${item.version}`);
    }
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch(err => {
    console.error('Dependency update check error:', err?.message || err);
  });
}
