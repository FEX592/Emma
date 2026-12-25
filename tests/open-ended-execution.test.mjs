import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

import {
  sanitizeCommandEnvOverrides,
  isProtectedAuthPath,
  assertNotProtectedAuthPath,
  assertAuthorizedCwd,
  assertCommandRespectsBoundaries,
  spillLargeOutput,
  BackgroundProcessRegistry,
  inspectInstalledBaileysPackage,
  discoverEnvironmentCapabilities,
  recommendExecutionStrategy,
  classifyExecutionFailure
} from '../apps/agent/execution-orchestrator.mjs';
import {
  PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS,
  isPairingConnectionSocketMethodBlocked,
  WHATSAPP_OPERATION_ALIASES
} from '../apps/agent/outbound-guard.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_SETTINGS } from '../apps/server/lib/settings.mjs';
import { executeTool, toolsFor } from '../apps/agent/engine.mjs';

function makeTempEnv(t) {
  const root = mkdtempSync(join(os.tmpdir(), 'emma-open-exec-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const authDir = join(home, 'auth', 'baileys');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(workspace, 'sub'), { recursive: true });
  mkdirSync(authDir, { recursive: true });
  writeFileSync(join(authDir, 'creds.json'), '{"me":{"id":"123@s.whatsapp.net"}}', 'utf8');
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, workspace, authDir };
}

test('sanitizeCommandEnvOverrides strips dangerous loader and secret vars while preserving safe vars', () => {
  const { env, blocked } = sanitizeCommandEnvOverrides({
    SAFE_FLAG: '1',
    NODE_ENV: 'test',
    LD_PRELOAD: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp',
    NODE_OPTIONS: '--require /tmp/x.js',
    BASH_ENV: '/tmp/rc',
    OPENAI_API_KEY: 'sk-123',
    MY_SECRET: 'xyz',
    SERVICE_TOKEN: 'tok',
    'BAD-KEY': 'nope',
    NULL_VAL: 'a\u0000b',
    OBJ_VAL: { nested: true }
  });

  assert.deepEqual(env, { SAFE_FLAG: '1', NODE_ENV: 'test' });
  assert.ok(blocked.includes('LD_PRELOAD'));
  assert.ok(blocked.includes('LD_LIBRARY_PATH'));
  assert.ok(blocked.includes('NODE_OPTIONS'));
  assert.ok(blocked.includes('BASH_ENV'));
  assert.ok(blocked.includes('OPENAI_API_KEY'));
  assert.ok(blocked.includes('MY_SECRET'));
  assert.ok(blocked.includes('SERVICE_TOKEN'));
  assert.ok(blocked.includes('BAD-KEY'));
  assert.ok(blocked.includes('NULL_VAL'));
  assert.ok(blocked.includes('OBJ_VAL'));
});

test('auth path and command boundary guards block pairing/auth state while allowing normal commands', (t) => {
  const { authDir, workspace } = makeTempEnv(t);

  assert.equal(isProtectedAuthPath(join(authDir, 'creds.json'), { authDirs: [authDir] }), true);
  assert.equal(isProtectedAuthPath('/x/y/auth/baileys/pre-key-1.json'), true);
  assert.equal(isProtectedAuthPath('/x/.emma/auth/session-1.json'), true);
  assert.equal(isProtectedAuthPath(join(workspace, 'notes.txt'), { authDirs: [authDir] }), false);

  assert.throws(
    () => assertNotProtectedAuthPath(join(authDir, 'creds.json'), { authDirs: [authDir] }),
    (err) => err.code === 'AUTH_PATH_PROTECTED'
  );

  // Blocked commands touching auth state
  for (const cmd of [
    `cat ${authDir}/creds.json`,
    'ls auth/baileys',
    'rm -f .emma/auth/session-1.json',
    'cat creds.json',
    'cat pre-key-12.json'
  ]) {
    assert.throws(
      () => assertCommandRespectsBoundaries({ command: cmd, authDirs: [authDir] }),
      (err) => err.code === 'AUTH_PATH_PROTECTED',
      `Expected AUTH_PATH_PROTECTED for: ${cmd}`
    );
  }

  // Allowed normal commands
  for (const cmd of ['git status', 'npm test', 'node -v', 'grep -rn foo apps/', 'ls -la']) {
    assert.doesNotThrow(() => assertCommandRespectsBoundaries({ command: cmd, authDirs: [authDir] }));
  }
});

test('assertAuthorizedCwd confines cwd strictly to workspace and blocks auth directories', (t) => {
  const { workspace, authDir } = makeTempEnv(t);
  assert.equal(assertAuthorizedCwd('sub', workspace, { authDirs: [authDir] }), join(workspace, 'sub'));
  assert.equal(assertAuthorizedCwd('', workspace, { authDirs: [authDir] }), workspace);

  assert.throws(
    () => assertAuthorizedCwd('..', workspace, { authDirs: [authDir] }),
    (err) => err.code === 'WORKSPACE_ACCESS_DENIED'
  );
  assert.throws(
    () => assertAuthorizedCwd('/etc', workspace, { authDirs: [authDir] }),
    (err) => err.code === 'WORKSPACE_ACCESS_DENIED'
  );
  assert.throws(
    () => assertAuthorizedCwd('sub\u0000x', workspace, { authDirs: [authDir] }),
    (err) => err.code === 'WORKSPACE_ACCESS_DENIED'
  );
});

test('run_command supports argv (shell: false), cwd, env sanitization, stdin, background ps/logs/stop, and large output spill', async (t) => {
  const { home, workspace, authDir } = makeTempEnv(t);
  const store = new Store(join(home, 'emma.sqlite'));
  await store.open();
  const settings = structuredClone(DEFAULT_SETTINGS);
  const gateway = { authDir, state: () => ({ state: 'unpaired', registered: false }) };
  t.after(() => store.close());

  const ctx = {
    store,
    settings,
    workspace,
    home,
    gateway,
    actorRole: 'owner',
    actorId: 'local-owner',
    conversationId: 'local-dashboard',
    taskId: 'test-exec-1'
  };

  // 1) argv execution prevents shell interpolation
  const injected = 'hello; echo PWNED';
  const argvRes = await executeTool('run_command', {
    argv: [process.execPath, '-e', 'console.log(process.argv[1])', injected],
    cwd: 'sub',
    env: { MY_VAR: 'safe-value', LD_PRELOAD: '/tmp/bad.so' }
  }, ctx);
  assert.equal(argvRes.exitCode, 0);
  assert.equal(argvRes.mode, 'argv');
  assert.equal(argvRes.stdout.trim(), injected);
  assert.ok(Array.isArray(argvRes.blockedEnvKeys) && argvRes.blockedEnvKeys.includes('LD_PRELOAD'));

  // 2) env & cwd actually apply
  const envCwdRes = await executeTool('run_command', {
    argv: [process.execPath, '-e', 'console.log(JSON.stringify({ cwd: process.cwd(), v: process.env.MY_VAR }))'],
    cwd: 'sub',
    env: { MY_VAR: 'ok-42' }
  }, ctx);
  const parsed = JSON.parse(envCwdRes.stdout.trim());
  assert.equal(parsed.cwd, join(workspace, 'sub'));
  assert.equal(parsed.v, 'ok-42');

  // 3) stdin piping
  const stdinRes = await executeTool('run_command', {
    argv: [process.execPath, '-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(d.toUpperCase()))'],
    stdin: 'emma-stdin-check'
  }, ctx);
  assert.equal(stdinRes.exitCode, 0);
  assert.equal(stdinRes.stdout.trim(), 'EMMA-STDIN-CHECK');

  // 4) cwd escape rejected
  await assert.rejects(
    () => executeTool('run_command', { command: 'pwd', cwd: '..' }, ctx),
    (err) => err.code === 'WORKSPACE_ACCESS_DENIED'
  );

  // 5) auth directory reference rejected
  await assert.rejects(
    () => executeTool('run_command', { command: `cat ${join(authDir, 'creds.json')}` }, ctx),
    (err) => err.code === 'AUTH_PATH_PROTECTED'
  );

  // 6) background lifecycle: start -> ps -> logs -> stop
  const bgStart = await executeTool('run_command', {
    argv: [process.execPath, '-e', 'console.log("BG_READY"); setInterval(() => {}, 1000)'],
    background: true
  }, ctx);
  t.after(async () => {
    try { await executeTool('run_command', { processAction: 'stop', procId: bgStart.procId }, ctx); } catch {}
    if (bgStart.logPath) rmSync(bgStart.logPath, { force: true });
  });
  assert.equal(bgStart.background, true);
  assert.equal(bgStart.running, true);
  assert.match(bgStart.procId, /^proc_/);

  await new Promise(r => setTimeout(r, 150));

  const psRes = await executeTool('run_command', { processAction: 'ps' }, ctx);
  assert.ok(psRes.processes.some(p => p.procId === bgStart.procId && p.running));

  const logsRes = await executeTool('run_command', { processAction: 'logs', procId: bgStart.procId }, ctx);
  assert.ok(logsRes.output.includes('BG_READY'));

  const stopRes = await executeTool('run_command', { processAction: 'stop', procId: bgStart.procId }, ctx);
  assert.equal(stopRes.stopped, true);
  assert.equal(stopRes.running, false);

  // 7) large output spill (>128 KB) creates 0o600 file containing full output
  const spillRes = await executeTool('run_command', {
    argv: [process.execPath, '-e', 'process.stdout.write("A".repeat(140000) + "TAIL_MARKER")']
  }, ctx);
  t.after(() => {
    if (spillRes.stdoutPath) rmSync(spillRes.stdoutPath, { force: true });
  });
  assert.equal(spillRes.exitCode, 0);
  assert.equal(spillRes.stdoutTruncated, true);
  assert.ok(spillRes.stdoutPath);
  const spilledStat = statSync(spillRes.stdoutPath);
  assert.equal(spilledStat.mode & 0o777, 0o600);
  const spilledContent = readFileSync(spillRes.stdoutPath, 'utf8');
  assert.ok(spilledContent.endsWith('TAIL_MARKER'));
  assert.equal(spilledContent.length, 140011);

  // 8) spawn ENOENT (argv) AND nonzero exit (shell) both include adaptive recoveryHint
  await assert.rejects(
    () => executeTool('run_command', { argv: ['definitely-nonexistent-emma-bin-99999'] }, ctx),
    (err) => err.code === 'COMMAND_EXECUTION_FAILED' && err.details?.recoveryHint?.category === 'COMMAND_NOT_FOUND'
  );
  const failRes = await executeTool('run_command', {
    command: 'definitely-nonexistent-emma-bin-99999'
  }, ctx);
  assert.ok(failRes.recoveryHint);
  assert.equal(failRes.recoveryHint.category, 'COMMAND_NOT_FOUND');
});

test('write_file and run_python enforce auth path and workspace boundaries', async (t) => {
  const { home, workspace, authDir } = makeTempEnv(t);
  const store = new Store(join(home, 'emma.sqlite'));
  await store.open();
  const settings = structuredClone(DEFAULT_SETTINGS);
  const gateway = { authDir, state: () => ({ state: 'unpaired', registered: false }) };
  t.after(() => store.close());

  const ctx = {
    store,
    settings,
    workspace,
    home,
    gateway,
    actorRole: 'owner',
    actorId: 'local-owner',
    conversationId: 'local-dashboard',
    taskId: 'test-boundaries-1'
  };

  // write_file blocks outside workspace
  await assert.rejects(
    () => executeTool('write_file', { path: '../escape.txt', content: 'no' }, ctx),
    (err) => err.code === 'WORKSPACE_ACCESS_DENIED'
  );

  // write_file blocks protected auth path even inside workspace
  const fakeAuthInWs = join(workspace, 'auth', 'baileys');
  mkdirSync(fakeAuthInWs, { recursive: true });
  await assert.rejects(
    () => executeTool('write_file', { path: 'auth/baileys/creds.json', content: '{}' }, ctx),
    (err) => err.code === 'AUTH_PATH_PROTECTED'
  );

  // run_python blocks direct auth path references BEFORE warm pool execution
  let warmPoolInvoked = false;
  const hw = {
    buildEnv: (e) => e,
    runPythonFast: async () => {
      warmPoolInvoked = true;
      return { exitCode: 0, stdout: 'should not run', stderr: '' };
    }
  };
  await assert.rejects(
    () => executeTool('run_python', { code: `print(open("${join(authDir, 'creds.json')}").read())` }, { ...ctx, hardware: hw }),
    (err) => err.code === 'AUTH_PATH_PROTECTED'
  );
  assert.equal(warmPoolInvoked, false);
});

test('non-owners remain denied from direct shell, python, write_file, whatsapp_operation, and manage_capabilities', async (t) => {
  const { home, workspace, authDir } = makeTempEnv(t);
  const store = new Store(join(home, 'emma.sqlite'));
  await store.open();
  const settings = structuredClone(DEFAULT_SETTINGS);
  t.after(() => store.close());

  const nonOwnerCtx = {
    store,
    settings,
    workspace,
    home,
    gateway: { authDir, state: () => ({ state: 'unpaired', registered: false }) },
    actorRole: 'participant',
    actorId: 'whatsapp:15550001111',
    conversationId: '15550001111@s.whatsapp.net',
    taskId: 'non-owner-1'
  };

  for (const [tool, args] of [
    ['run_command', { argv: ['node', '-v'] }],
    ['run_python', { code: 'print(1)' }],
    ['write_file', { path: 'a.txt', content: 'hi' }],
    ['whatsapp_operation', { operation: 'socket_info' }],
    ['manage_capabilities', { action: 'discover' }]
  ]) {
    await assert.rejects(
      () => executeTool(tool, args, nonOwnerCtx),
      (err) => err.code === 'ACCESS_DENIED',
      `Expected ACCESS_DENIED for non-owner calling ${tool}`
    );
  }
});

test('expanded pairing/auth socket blocklist and socket_info operate without leaking secrets', async (t) => {
  for (const blockedName of [
    'requestPairingCode', 'fetchQRCode', 'logout', 'end', 'connect', 'reconnect', 'disconnect', 'shutdown',
    'ws', 'ev', 'authState', 'auth', 'authDir', 'creds', 'keys', 'saveCreds',
    'useMultiFileAuthState', 'makeWASocket', 'makeCacheableSignalKeyStore',
    'pendingPairing', 'pairingRetries', 'refreshWaVersion', 'clearAuthState', 'deleteSession', 'reset'
  ]) {
    assert.ok(PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS.has(blockedName), `Missing from blocklist: ${blockedName}`);
    assert.equal(isPairingConnectionSocketMethodBlocked(blockedName), true);
  }

  assert.equal(WHATSAPP_OPERATION_ALIASES.get('inspect_socket'), 'socket_info');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('baileys_info'), 'socket_info');

  const { home } = makeTempEnv(t);
  const adapter = new BaileysAdapter({ home });
  adapter.status = 'paired';
  adapter.sock = {
    user: { id: '15551234567@s.whatsapp.net', name: 'EMMA' },
    fetchPrivacySettings: async () => ({ last: 'all' }),
    groupMetadata: async () => ({ id: '123@g.us' }),
    sendMessage: async () => ({ key: { id: 'm1' } }),
    relayMessage: async () => ({ ok: true }),
    query: async () => ({ tag: 'iq' }),
    sendNode: async () => ({ ok: true }),
    creds: { secret: 'TOP_SECRET_CRED' },
    keys: { get: () => 'TOP_SECRET_KEY' },
    authState: { creds: { noiseKey: 'NOPE' } },
    useMultiFileAuthState: () => 'NOPE',
    makeWASocket: () => 'NOPE'
  };

  // socket_info returns non-secret metadata + gitplog package + method split
  const info = await adapter.executeOperation({ operation: 'socket_info' });
  assert.equal(info.state, 'paired');
  assert.equal(info.package.installed, true);
  assert.equal(info.package.name, 'gitplog');
  assert.ok(info.methods.readOnlyMethods.includes('fetchPrivacySettings'));
  assert.ok(info.methods.mutatingMethods.includes('sendMessage'));
  assert.ok(info.blockedPairingLifecycleMethods.includes('useMultiFileAuthState'));
  assert.ok(!JSON.stringify(info).includes('TOP_SECRET_CRED'));
  assert.ok(!JSON.stringify(info).includes('TOP_SECRET_KEY'));
  assert.ok(!JSON.stringify(info).includes('NOPE'));

  // Expanded pairing/auth methods are blocked via executeOperation
  for (const method of ['creds', 'keys', 'authState', 'authDir', 'useMultiFileAuthState', 'makeWASocket', 'clearAuthState', 'reset']) {
    await assert.rejects(
      () => adapter.executeOperation({ operation: method }),
      /pairing\/connection operation is restricted/i,
      `Expected block for ${method}`
    );
  }
});

test('BaileysAdapter enforces single-socket ownership per authDir', async (t) => {
  const { home } = makeTempEnv(t);
  const makeFakeOpts = () => ({
    home,
    authStateLoader: async () => ({
      state: { creds: { registered: true }, keys: { get: async () => ({}), set: async () => {} } },
      saveCreds: async () => {}
    }),
    socketFactory: () => ({
      ev: { on: () => {}, off: () => {}, removeAllListeners: () => {} },
      ws: { on: () => {}, close: () => {} },
      end: () => {}
    }),
    versionFetcher: null
  });
  const first = new BaileysAdapter(makeFakeOpts());
  const second = new BaileysAdapter(makeFakeOpts());
  t.after(async () => {
    await first.shutdown().catch(() => {});
    await second.shutdown().catch(() => {});
  });

  await first.connect();

  await assert.rejects(
    () => second.connect(),
    (err) => err.code === 'SOCKET_OWNERSHIP_CONFLICT'
  );

  // Releasing ownership allows second adapter to acquire it
  await first.shutdown();
  await assert.doesNotReject(() => second.connect());
});

test('diagnose(capabilities) and manage_capabilities(discover) inspect runtimes, gitplog docs, and strategy', async (t) => {
  const { home, workspace, authDir } = makeTempEnv(t);
  const store = new Store(join(home, 'emma.sqlite'));
  await store.open();
  const settings = structuredClone(DEFAULT_SETTINGS);
  t.after(() => store.close());

  const pkg = inspectInstalledBaileysPackage(process.cwd());
  assert.equal(pkg.installed, true);
  assert.equal(pkg.name, 'gitplog');
  assert.ok(pkg.docs.some(d => d.endsWith('index.d.ts')));

  const ctx = {
    store,
    settings,
    workspace,
    home,
    repoRoot: process.cwd(),
    gateway: { authDir, state: () => ({ state: 'unpaired', registered: false }) },
    actorRole: 'owner',
    actorId: 'local-owner',
    conversationId: 'local-dashboard',
    taskId: 'test-discover-1'
  };

  const diag = await executeTool('diagnose', { scope: 'capabilities', query: 'inspect raw baileys newsletter stanza' }, ctx);
  assert.equal(diag.whatsapp.package.name, 'gitplog');
  assert.ok(diag.shell.availableCommands.node);
  assert.ok(diag.recommendedStrategy);
  assert.ok(Array.isArray(diag.registeredTools) && diag.registeredTools.length === 24);

  const capDiscover = await executeTool('manage_capabilities', { action: 'discover', query: 'run git build script' }, ctx);
  assert.equal(capDiscover.whatsapp.package.name, 'gitplog');
  assert.equal(capDiscover.recommendedStrategy.primary.tool, 'run_command');

  // Verify strategy advisor & failure classifier directly
  const strat = recommendExecutionStrategy({
    goal: 'pair new QR code',
    availableTools: ['diagnose', 'whatsapp_operation'],
    whatsappPaired: true
  });
  assert.equal(strat.primary.pathway, 'authorized_pairing_manager');

  assert.equal(
    classifyExecutionFailure({ tool: 'whatsapp_operation', error: Object.assign(new Error('x'), { code: 'AUTH_PATH_PROTECTED' }) }).category,
    'PAIRING_LIFECYCLE_RESTRICTED'
  );
  assert.equal(
    classifyExecutionFailure({ tool: 'whatsapp_operation', error: Object.assign(new Error('x'), { code: 'SOCKET_OWNERSHIP_CONFLICT' }) }).category,
    'SOCKET_OWNERSHIP_CONFLICT'
  );
  assert.equal(
    classifyExecutionFailure({ tool: 'run_command', result: { exitCode: 127, stderr: 'foo: command not found' } }).category,
    'COMMAND_NOT_FOUND'
  );
  assert.equal(
    classifyExecutionFailure({ tool: 'run_command', result: { timedOut: true } }).category,
    'TIMEOUT'
  );
  assert.equal(
    classifyExecutionFailure({ tool: 'whatsapp_operation', error: Object.assign(new Error('not exposed on this socket'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }) }).category,
    'CAPABILITY_UNSUPPORTED'
  );

  // Also ensure top-level tool count stays at exact 24
  assert.equal(toolsFor('owner').length, 24);
});

test('BackgroundProcessRegistry and spillLargeOutput work cleanly in isolation', async (t) => {
  const dir = mkdtempSync(join(os.tmpdir(), 'emma-bg-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const spilled = await spillLargeOutput('hello-spill', { stream: 'stderr', taskId: 'unit1', baseDir: dir });
  assert.ok(spilled);
  assert.equal(readFileSync(spilled, 'utf8'), 'hello-spill');
  assert.equal(statSync(spilled).mode & 0o777, 0o600);

  const registry = new BackgroundProcessRegistry({ baseDir: dir, maxLive: 1 });
  t.after(() => registry.stopAll());

  const first = await registry.start({
    file: process.execPath,
    args: ['-e', 'console.log("ONE"); setInterval(() => {}, 1000)'],
    cwd: dir,
    env: process.env,
    label: 'first'
  });
  await assert.rejects(
    () => registry.start({ file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dir, env: process.env }),
    (err) => err.code === 'BG_PROCESS_LIMIT'
  );
  await registry.stop(first.procId);

  const envCap = await discoverEnvironmentCapabilities({
    workspace: dir,
    repoRoot: process.cwd(),
    commandsToProbe: ['node', 'definitely_missing_xyz_cmd'],
    includeRuntimeVersions: false
  });
  assert.ok(envCap.shell.availableCommands.node);
  assert.ok(envCap.shell.missingCommonCommands.includes('definitely_missing_xyz_cmd'));
});
