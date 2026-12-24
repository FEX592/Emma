import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  buildInstallLatestArgs,
  filterPendingUpdates,
  formatSavedVersion,
  isValidPackageName,
  loadDepsState,
  saveDepsState,
  syncPackageJsonVersions
} from '../scripts/check-updates.mjs';

const execFileAsync = promisify(execFile);

test('check-updates helpers validate package names, format saved versions, and build safe install args', () => {
  assert.equal(isValidPackageName('qrcode'), true);
  assert.equal(isValidPackageName('@whiskeysockets/baileys'), true);
  assert.equal(isValidPackageName('foo; rm -rf /'), false);
  assert.equal(isValidPackageName(''), false);

  assert.equal(formatSavedVersion('^1.5.4', '1.6.0'), '^1.6.0');
  assert.equal(formatSavedVersion('~2.1.0', '2.1.3'), '~2.1.3');
  assert.equal(formatSavedVersion('1.1.0', '1.2.0'), '1.2.0');

  assert.deepEqual(buildInstallLatestArgs({ hasPnpm: true, packages: ['qrcode', 'bad pkg!'], isDev: false }), {
    cmd: 'pnpm',
    args: ['add', '--save-prod', 'qrcode@latest']
  });
  assert.deepEqual(buildInstallLatestArgs({ hasPnpm: false, packages: ['eslint'], isDev: true }), {
    cmd: 'npm',
    args: ['install', '--no-audit', '--no-fund', '--save-dev', 'eslint@latest']
  });
});

test('filterPendingUpdates suppresses updates already installed or already saved in state', () => {
  const outdated = [
    ['qrcode', { current: '1.5.4', latest: '1.6.0' }],
    ['gitplog', { current: '1.1.0', latest: '1.2.0' }],
    ['cron-parser', { current: '5.10.7', latest: '5.12.0' }]
  ];
  const pending = filterPendingUpdates(outdated, {
    installedVersions: {
      qrcode: '1.6.0',
      gitplog: '1.2.0',
      'cron-parser': '5.10.7'
    },
    state: {
      updated: {
        gitplog: { version: '1.2.0', updatedAt: '2026-12-24T00:00:00.000Z' }
      }
    }
  });
  assert.deepEqual(pending.map(([name]) => name), ['cron-parser']);
});

test('syncPackageJsonVersions saves installed versions to package.json and persistent deps state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'emma-deps-sync-'));
  const statePath = join(root, 'state', 'deps-state.json');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });

  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'test-app',
    dependencies: { qrcode: '^1.5.4', gitplog: '1.1.0' },
    devDependencies: { 'demo-dev': '~0.1.0' }
  }, null, 2));

  await mkdir(join(root, 'node_modules', 'qrcode'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'gitplog'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'demo-dev'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'qrcode', 'package.json'), JSON.stringify({ version: '1.6.0' }));
  await writeFile(join(root, 'node_modules', 'gitplog', 'package.json'), JSON.stringify({ version: '1.2.5' }));
  await writeFile(join(root, 'node_modules', 'demo-dev', 'package.json'), JSON.stringify({ version: '0.2.0' }));

  const initialState = await loadDepsState(statePath);
  const synced = await syncPackageJsonVersions(root, ['qrcode', 'gitplog', 'demo-dev'], {
    state: initialState,
    isFreshInstall: true
  });
  assert.equal(synced.changedPkgJson, true);
  await saveDepsState(synced.state, statePath);

  const savedPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  assert.equal(savedPkg.dependencies.qrcode, '^1.6.0');
  assert.equal(savedPkg.dependencies.gitplog, '1.2.5');
  assert.equal(savedPkg.devDependencies['demo-dev'], '~0.2.0');

  const reloadedState = await loadDepsState(statePath);
  assert.equal(reloadedState.updated.qrcode.version, '1.6.0');
  assert.equal(reloadedState.updated.gitplog.version, '1.2.5');
  assert.ok(reloadedState.freshInstalledAt);

  // Next boot: outdated output reporting the same versions must be ignored.
  const nextPending = filterPendingUpdates(
    [
      ['qrcode', { current: '1.5.4', latest: '1.6.0' }],
      ['gitplog', { current: '1.1.0', latest: '1.2.5' }]
    ],
    {
      installedVersions: { qrcode: '1.6.0', gitplog: '1.2.5' },
      state: reloadedState
    }
  );
  assert.deepEqual(nextPending, []);
});

test('scripts/check-updates.mjs honors EMMA_SKIP_LATEST_INSTALL=1 in --install-latest mode', async () => {
  const { stdout } = await execFileAsync(process.execPath, ['scripts/check-updates.mjs', '--install-latest'], {
    cwd: process.cwd(),
    env: { ...process.env, EMMA_SKIP_LATEST_INSTALL: '1' }
  });
  assert.match(stdout, /Skipping latest dependency installation/i);
});
