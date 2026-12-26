import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as cbExecFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Store } from '../apps/server/lib/store.mjs';
import { createApp } from '../apps/server/server.mjs';
import {
  RESTART_SUPERVISOR_SCRIPT,
  SystemUpdater,
  UpdateError,
  buildRestartSupervisorInvocation,
  coerceBool,
  isValidGitRef,
  sanitizeRemoteUrl
} from '../apps/server/lib/updater.mjs';
import { AgentRuntime, executeTool, toolsFor, validateProposal } from '../apps/agent/engine.mjs';

const execFileAsync = promisify(cbExecFile);

async function createGitRepoFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'emma-updater-'));
  const bareDir = join(root, 'remote.git');
  const seedDir = join(root, 'seed');
  const localDir = join(root, 'local');
  const home = join(root, 'emma-home');
  await mkdir(bareDir, { recursive: true });
  await mkdir(seedDir, { recursive: true });
  await mkdir(home, { recursive: true });

  await execFileAsync('git', ['init', '--bare', bareDir]);
  await execFileAsync('git', ['init', '-b', 'main', seedDir]).catch(async () => {
    await execFileAsync('git', ['init', seedDir]);
    await execFileAsync('git', ['checkout', '-b', 'main'], { cwd: seedDir });
  });
  await execFileAsync('git', ['config', 'user.email', 'emma@example.test'], { cwd: seedDir });
  await execFileAsync('git', ['config', 'user.name', 'EMMA Test'], { cwd: seedDir });

  await writeFile(join(seedDir, 'package.json'), JSON.stringify({ name: 'emma-test', version: '0.1.0' }));
  await writeFile(join(seedDir, 'run.sh'), '#!/usr/bin/env bash\necho ok\n');
  await chmod(join(seedDir, 'run.sh'), 0o755);
  await writeFile(join(seedDir, 'README.md'), 'initial\n');
  await execFileAsync('git', ['add', '.'], { cwd: seedDir });
  await execFileAsync('git', ['commit', '-m', 'Initial commit'], { cwd: seedDir });
  await execFileAsync('git', ['remote', 'add', 'origin', bareDir], { cwd: seedDir });
  await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: seedDir });
  await execFileAsync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: bareDir });

  await execFileAsync('git', ['clone', bareDir, localDir]);
  await execFileAsync('git', ['config', 'user.email', 'emma@example.test'], { cwd: localDir });
  await execFileAsync('git', ['config', 'user.name', 'EMMA Test'], { cwd: localDir });

  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const pushRemoteCommit = async (message, fileName = 'CHANGELOG.md', content = `${message}\n`) => {
    await writeFile(join(seedDir, fileName), content);
    await execFileAsync('git', ['add', fileName], { cwd: seedDir });
    await execFileAsync('git', ['commit', '-m', message], { cwd: seedDir });
    await execFileAsync('git', ['push', 'origin', 'main'], { cwd: seedDir });
  };

  return { root, bareDir, seedDir, localDir, home, store, pushRemoteCommit };
}

function makeFakeExec({ pnpmFails = false, commands = [] } = {}) {
  return async (bin, args, options) => {
    commands.push({ bin, args, cwd: options?.cwd });
    if (bin === 'pnpm') {
      if (args[0] === '--version') return { stdout: '11.25.0\n', stderr: '' };
      if (args[0] === 'install') {
        if (pnpmFails) {
          const err = new Error('pnpm install failed');
          err.stderr = 'ERR_PNPM_FETCH_FAILED mock';
          throw err;
        }
        return { stdout: 'Done in 100ms\n', stderr: '' };
      }
    }
    if (bin === 'which' && args[0] === 'pnpm') {
      return { stdout: '/usr/local/bin/pnpm\n', stderr: '' };
    }
    return execFileAsync(bin, args, options);
  };
}

test('pure updater validation, credential redaction, and detached restart supervisor script', () => {
  assert.equal(isValidGitRef('main'), true);
  assert.equal(isValidGitRef('origin/release-2026.1'), true);
  assert.equal(isValidGitRef('../bad'), false);
  assert.equal(isValidGitRef('--upload-pack=evil'), false);
  assert.equal(isValidGitRef('bad branch'), false);

  assert.equal(coerceBool(true, false), true);
  assert.equal(coerceBool('true', false), true);
  assert.equal(coerceBool('false', true), false);
  assert.equal(coerceBool(undefined, true), true);

  assert.equal(
    sanitizeRemoteUrl('https://alice:ghp_secretToken123456@github.com/FEX592/Emma.git'),
    'https://github.com/FEX592/Emma.git'
  );

  const invocation = buildRestartSupervisorInvocation({
    repoRoot: '/tmp/emma repo',
    waitPid: 4242,
    logFile: '/tmp/emma/logs/update-restart.log',
    extraPath: '/usr/local/bin'
  });
  assert.equal(invocation.command, 'bash');
  assert.equal(invocation.args[0], '-c');
  assert.equal(invocation.args[1], RESTART_SUPERVISOR_SCRIPT);
  assert.equal(invocation.args[2], '--');
  assert.equal(invocation.args[3], '/tmp/emma repo');
  assert.equal(invocation.args[4], '4242');
  assert.equal(invocation.args[5], '/tmp/emma/logs/update-restart.log');
  assert.equal(invocation.args[6], '/usr/local/bin');
  assert.match(RESTART_SUPERVISOR_SCRIPT, /kill -0 "\$WAIT_PID"/);
  assert.match(RESTART_SUPERVISOR_SCRIPT, /kill -TERM "\$WAIT_PID"/);
  assert.match(RESTART_SUPERVISOR_SCRIPT, /kill -KILL "\$WAIT_PID"/);
  assert.doesNotMatch(RESTART_SUPERVISOR_SCRIPT, /pnpm install/);
  assert.match(RESTART_SUPERVISOR_SCRIPT, /exec \.\/run\.sh/);
});

test('SystemUpdater runs git pull, guards dirty trees, works without pnpm on PATH, and triggers complete shutdown before ./run.sh', async t => {
  const { localDir, home, store, pushRemoteCommit } = await createGitRepoFixture(t);
  const commands = [];
  const spawned = [];
  const shutdownCalls = [];

  const updater = new SystemUpdater({
    repoRoot: localDir,
    home,
    store,
    pid: 999999,
    restartDelayMs: 25,
    execFileImpl: makeFakeExec({ commands, pnpmFails: true }),
    spawnImpl: (cmd, args, opts) => {
      let unrefCalled = false;
      spawned.push({ cmd, args, opts, markUnref: () => { unrefCalled = true; }, get unrefCalled() { return unrefCalled; } });
      return { pid: 88888, unref: () => { spawned[spawned.length - 1].markUnref(); } };
    },
    onShutdownRequested: payload => shutdownCalls.push(payload)
  });

  const initial = await updater.getStatus();
  assert.equal(initial.isGitRepo, true);
  assert.equal(initial.branch, 'main');
  assert.equal(initial.dirty, false);
  assert.equal(initial.restartAvailable, true);

  await pushRemoteCommit('feat: add auto update endpoint');
  const checked = await updater.checkForUpdates();
  assert.equal(checked.updateAvailable, true);
  assert.equal(checked.behindCount, 1);
  assert.equal(checked.incomingCommits[0].subject, 'feat: add auto update endpoint');

  // Dirty tracked file blocks update unless allowDirty is set
  await writeFile(join(localDir, 'README.md'), 'dirty local edit\n');
  await assert.rejects(updater.applyUpdate({ restart: true }), { code: 'GIT_DIRTY_WORKING_TREE' });
  assert.equal(spawned.length, 0);
  assert.equal(shutdownCalls.length, 0);

  // Restore clean tree, and verify non-existent remote git pull failure keeps EMMA alive without shutdown
  await execFileAsync('git', ['checkout', '--', 'README.md'], { cwd: localDir });
  await assert.rejects(updater.applyUpdate({ remote: 'missing-remote', restart: true }), { code: 'GIT_PULL_FAILED' });
  assert.equal(store.getSetting('system.pendingUpdateRestart') ?? null, null);
  assert.equal(store.listDiagnostics().some(d => d.code === 'SYSTEM_UPDATE_PULL_FAILED'), true);
  assert.equal(spawned.length, 0);
  assert.equal(shutdownCalls.length, 0);

  // Now push a second commit and perform git pull + complete shutdown + detached ./run.sh
  await pushRemoteCommit('fix: tighten restart flow');
  const result = await updater.applyUpdate({
    restart: true,
    conversationId: '15550001111@s.whatsapp.net',
    actorId: 'whatsapp:15550001111',
    source: 'whatsapp-owner'
  });

  assert.equal(result.ok, true);
  assert.equal(result.updated, true);
  assert.equal(result.restarting, true);
  assert.equal(result.command, './run.sh');
  assert.notEqual(result.previousCommit, result.currentCommit);

  const pnpmInstallCalls = commands.filter(c => c.bin === 'pnpm' && c.args[0] === 'install');
  assert.equal(pnpmInstallCalls.length, 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].unrefCalled, true);
  assert.equal(spawned[0].args[3], localDir);
  assert.equal(spawned[0].args[4], '999999');
  assert.equal(shutdownCalls.length, 1);
  assert.equal(shutdownCalls[0].reason, 'SELF_UPDATE_RESTART');

  const pending = store.getSetting('system.pendingUpdateRestart');
  assert.equal(pending.kind, 'update');
  assert.equal(pending.conversationId, '15550001111@s.whatsapp.net');
  assert.equal(pending.targetCommit, result.currentCommit);
});

test('createApp clears pendingUpdateRestart, records completion diagnostic, and notifies WhatsApp requester after reboot', async t => {
  const { home, store } = await createGitRepoFixture(t);
  store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  store.setSetting('system.pendingUpdateRestart', {
    kind: 'update',
    source: 'whatsapp-owner',
    conversationId: '15550001111@s.whatsapp.net',
    actorId: 'whatsapp:15550001111',
    previousCommit: '1111111aaaa',
    targetCommit: '2222222bbbb',
    updated: true,
    requestedAt: '2026-12-05T10:00:00.000Z'
  });

  const sent = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    state: () => ({ state: 'paired', adapter: 'baileys' }),
    async initialize() { return { state: 'paired' }; },
    async sendText(chatId, text) {
      sent.push({ chatId, text });
      return { messageId: `msg-${sent.length}` };
    },
    async listSessions() { return []; }
  };

  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, store });
  t.after(async () => { await app.close(); });

  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(store.getSetting('system.pendingUpdateRestart'), null);
  assert.equal(store.listDiagnostics().some(d => d.code === 'SYSTEM_UPDATE_RESTART_COMPLETED'), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, '15550001111@s.whatsapp.net');
  assert.match(sent[0].text, /1111111 -> 2222222/);
});

test('manage_system_update tool and /update-restart quick action enforce owner-only access and support natural aliases', async t => {
  const { localDir, home, store } = await createGitRepoFixture(t);
  const updater = new SystemUpdater({
    repoRoot: localDir,
    home,
    store,
    execFileImpl: makeFakeExec(),
    spawnImpl: () => ({ pid: 7777, unref() {} }),
    onShutdownRequested: () => {}
  });

  assert.equal(toolsFor('owner').some(tool => tool.name === 'manage_system_update'), true);
  assert.equal(toolsFor('participant', { nonOwnerTools: 'full' }).some(tool => tool.name === 'manage_system_update'), false);

  await assert.rejects(
    executeTool('manage_system_update', { action: 'status' }, {
      workspace: localDir,
      store,
      taskId: 'non-owner-update',
      actorId: 'whatsapp:15559998888',
      actorRole: 'participant',
      updater
    }),
    { code: 'ACCESS_DENIED' }
  );

  // Proposal alias resolution
  const aliased = validateProposal({ type: 'tool_call', tool: 'restart_emma', arguments: {} }, 't1', 's1', toolsFor('owner'));
  assert.equal(aliased.tool, 'manage_system_update');
  assert.equal(aliased.arguments.action, 'restart');

  // Execute /update-restart via quick_action in check mode as owner
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 5000, maxRetries: 0 },
    workspace: process.cwd(),
    updater,
    provider: {
      async complete() {
        return { type: 'final', text: 'Done.' };
      }
    }
  });
  const res = await executeTool('quick_action', { action: 'run', command: '/update-restart mode=check' }, {
    workspace: process.cwd(),
    store,
    taskId: 'owner-qa-update',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net',
    updater: runtime.updater
  });
  assert.equal(res.ok, true);
  assert.equal(res.steps[0].result.branch, 'main');
  assert.equal(res.steps[0].result.behindCount, 0);
});

test('HTTP /api/system/update* endpoints require session + origin and drive updater lifecycle', async t => {
  const { localDir, home, store, pushRemoteCommit } = await createGitRepoFixture(t);
  const shutdownCalls = [];
  const updater = new SystemUpdater({
    repoRoot: localDir,
    home,
    store,
    restartDelayMs: 50,
    execFileImpl: makeFakeExec(),
    spawnImpl: () => ({ pid: 5555, unref() {} }),
    onShutdownRequested: payload => shutdownCalls.push(payload)
  });
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    state: () => ({ state: 'unpaired', adapter: 'baileys' }),
    async initialize() { return { state: 'unpaired' }; },
    async listSessions() { return []; }
  };

  const dashboardToken = 'updater-test-token-123456';
  const app = await createApp({ home, repoRoot: localDir, host: '127.0.0.1', port: 0, adapter, store, updater, dashboardToken });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => { await app.close(); });

  const unauthRes = await fetch(`${base}/api/system/update`);
  assert.equal(unauthRes.status, 401);

  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ token: dashboardToken })
  });
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const badOrigin = await fetch(`${base}/api/system/update/check`, {
    method: 'POST',
    headers: { cookie, origin: 'http://evil.example', 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(badOrigin.status, 403);

  await pushRemoteCommit('feat: dashboard check');
  const checkRes = await fetch(`${base}/api/system/update/check`, {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.updateAvailable, true);
  assert.equal(checkJson.behindCount, 1);

  const applyRes = await fetch(`${base}/api/system/update/apply`, {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ restart: true })
  });
  assert.equal(applyRes.status, 200);
  const applyJson = await applyRes.json();
  assert.equal(applyJson.ok, true);
  assert.equal(applyJson.updated, true);
  assert.equal(applyJson.restarting, true);
  assert.equal(shutdownCalls.length, 1);

  const restartRes = await fetch(`${base}/api/system/restart`, {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(restartRes.status, 200);
  const restartJson = await restartRes.json();
  assert.equal(restartJson.ok, true);
  assert.equal(restartJson.restarting, true);
  assert.equal(shutdownCalls.length, 2);
});
