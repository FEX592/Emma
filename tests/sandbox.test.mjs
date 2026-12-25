import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { classifyEnvironment, parseOsRelease } from '../apps/sandbox/detect.mjs';
import { createDefaultAdapters, createContainerAdapter, createBubblewrapAdapter, createProotAdapter, createQemuVmAdapter } from '../apps/sandbox/adapters/index.mjs';
import { validateMounts, buildPrlimitArgs, buildSafeSandboxEnv } from '../apps/sandbox/adapters/base.mjs';
import { createSandboxManager } from '../apps/sandbox/manager.mjs';
import { createSandboxServer } from '../apps/sandbox/server.mjs';
import { executeTool, toolsFor } from '../apps/agent/engine.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { createApp } from '../apps/server/server.mjs';

async function makeTempHome(prefix = 'emma-sb-test-') {
  return mkdtemp(join(tmpdir(), prefix));
}

test('classifyEnvironment accurately identifies Linux distros, Termux, PRoot, WSL, and gVisor', () => {
  const ubuntu = classifyEnvironment({ release: '6.8.0-generic', osRelease: parseOsRelease('ID=ubuntu\nPRETTY_NAME="Ubuntu 24.04 LTS"\n'), env: {}, procVersion: 'Linux version 6.8.0' });
  assert.equal(ubuntu.distro.id, 'ubuntu');
  assert.equal(ubuntu.flags.isWsl, false);
  assert.equal(ubuntu.flags.isGvisor, false);

  const wsl = classifyEnvironment({ osRelease: parseOsRelease('ID=debian\nNAME="Debian"\n'), env: { WSL_DISTRO_NAME: 'Ubuntu' }, procVersion: 'Linux version 5.15.0-microsoft-standard-WSL2' });
  assert.equal(wsl.flags.isWsl, true);

  const termux = classifyEnvironment({ osRelease: {}, env: { PREFIX: '/data/data/com.termux/files/usr', TERMUX_VERSION: '0.118' }, procVersion: 'Linux version 5.10.0' });
  assert.equal(termux.flags.isTermux, true);

  const proot = classifyEnvironment({ osRelease: parseOsRelease('ID=alpine\n'), env: { PROOT_TMP_DIR: '/tmp' }, procVersion: 'Linux version 5.10.0' });
  assert.equal(proot.flags.isProot, true);

  const gvisor = classifyEnvironment({ osRelease: parseOsRelease('ID=debian\n'), env: {}, procVersion: 'Linux version 4.19.0-gvisor #1 SMP' });
  assert.equal(gvisor.flags.isGvisor, true);
});

test('validateMounts rejects dangerous host mounts and allows safe workspace binds', async () => {
  const home = await makeTempHome();
  try {
    const safeDir = join(home, 'safe');
    const validated = validateMounts([{ source: safeDir, target: '/mnt/safe', mode: 'ro' }]);
    assert.equal(validated.length, 1);
    assert.equal(validated[0].mode, 'ro');

    for (const badTarget of ['/', '/proc', '/sys', '/dev', '/boot']) {
      assert.throws(() => validateMounts([{ source: safeDir, target: badTarget }]), { code: 'SANDBOX_MOUNT_DENIED' });
    }
    for (const badSource of ['/var/run/docker.sock', '/var/run/podman.sock', '/home/u/.emma/auth']) {
      assert.throws(() => validateMounts([{ source: badSource, target: '/mnt/bad' }]), { code: 'SANDBOX_MOUNT_DENIED' });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('buildSafeSandboxEnv strips secrets and buildPrlimitArgs maps memory/process limits', () => {
  const env = buildSafeSandboxEnv({
    hostEnv: { PATH: '/usr/bin:/bin', OPENAI_API_KEY: 'sk-secret-123', GITHUB_TOKEN: 'ghp_abc', HOME: '/tmp/home' },
    requestEnv: { MY_VAR: 'hello', ANTHROPIC_API_KEY: 'sk-ant-bad' }
  });
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.HOME, '/tmp/home');
  assert.equal(env.MY_VAR, 'hello');

  const args = buildPrlimitArgs({ memoryMb: 256, cpuTimeSec: 30, fileSizeMb: 16, nofile: 256 });
  assert.ok(args.some(a => a.startsWith('--as=')));
  assert.ok(args.some(a => a.startsWith('--cpu=30')));
  assert.ok(args.some(a => a.startsWith('--fsize=')));
  assert.ok(args.some(a => a.startsWith('--nofile=256')));
});

test('honest isolation metadata and probe warnings for docker, podman, bwrap, proot, and vm', () => {
  const docker = createContainerAdapter('docker');
  const podman = createContainerAdapter('podman');
  const bwrap = createBubblewrapAdapter();
  const proot = createProotAdapter();
  const vm = createQemuVmAdapter();

  assert.equal(docker.isolationLevel, 'container');
  assert.equal(podman.isolationLevel, 'container');
  assert.equal(bwrap.isolationLevel, 'namespace');
  assert.equal(proot.isolationLevel, 'userspace-emulation');
  assert.equal(vm.isolationLevel, 'strong');

  const emptyHost = { binaries: {}, probes: {}, environment: { flags: {} }, cgroups: { delegated: false } };
  const prootProbe = proot.probe(emptyHost);
  const dockerProbe = docker.probe(emptyHost);
  assert.ok([...prootProbe.limitations, ...prootProbe.warnings].some(w => /not.*security|emulation/i.test(w)));
  assert.ok([...dockerProbe.limitations, ...dockerProbe.warnings].some(w => /not.*vm|not equivalent/i.test(w)));

  const defaults = createDefaultAdapters();
  assert.ok(defaults.length >= 6);
});

test('sandbox manager live namespaces execution, isolation checks, path traversal & symlink guards, bg processes, diagnose & repair', async () => {
  const home = await makeTempHome();
  const sb = createSandboxManager({ home: join(home, 'sandbox') });
  try {
    await sb.init();
    const st = sb.status();
    assert.equal(st.initialized, true);
    assert.ok(st.recommended?.backend, 'expected a usable backend on this host');

    // Enforce requireIsolation
    await assert.rejects(
      sb.createEnvironment({ id: 'too-strong', backend: 'host-limited', requireIsolation: 'strong' }),
      { code: 'SANDBOX_BACKEND_UNAVAILABLE' }
    );

    const envRec = await sb.createEnvironment({ id: 'ws-alpha', backend: 'auto', networkMode: 'none' });
    assert.equal(envRec.id, 'ws-alpha');

    const check = await sb.exec('ws-alpha', {
      command: 'echo "pid=$$ host=$(hostname) secret=${OPENAI_API_KEY:-none}"',
      env: { OPENAI_API_KEY: 'sk-should-be-stripped' }
    });
    assert.equal(check.exitCode, 0);
    assert.match(check.stdout, /secret=none/);
    assert.equal(check.timedOut, false);

    // Timeout enforcement
    const timeoutRes = await sb.exec('ws-alpha', { command: 'sleep 5', timeoutMs: 250 });
    assert.equal(timeoutRes.timedOut, true);

    // Output truncation
    const big = await sb.exec('ws-alpha', { command: 'node -e "process.stdout.write(\'x\'.repeat(300000))"', maxOutputBytes: 4096 });
    assert.equal(big.stdoutTruncated, true);
    assert.ok(big.stdout.length <= 4200);

    // Multi-env isolation & confined file ops
    await sb.createEnvironment({ id: 'ws-beta', backend: 'auto' });
    await sb.files('ws-alpha', { action: 'write', path: 'hello.txt', content: 'alpha-only' });
    const readBack = await sb.files('ws-alpha', { action: 'read', path: 'hello.txt' });
    assert.equal(readBack.content, 'alpha-only');
    await assert.rejects(sb.files('ws-beta', { action: 'read', path: 'hello.txt' }), { code: 'SANDBOX_PATH_NOT_FOUND' });

    // Path traversal block
    await assert.rejects(sb.files('ws-alpha', { action: 'read', path: '../ws-beta/hello.txt' }), { code: 'SANDBOX_PATH_ESCAPE' });

    // Symlink escape block
    const outsideFile = join(home, 'secret.txt');
    await writeFile(outsideFile, 'top-secret');
    const wsDir = envRec.workspace || envRec.workspaceDir;
    await symlink(outsideFile, join(wsDir, 'evil-link'));
    await assert.rejects(sb.files('ws-alpha', { action: 'read', path: 'evil-link' }), { code: 'SANDBOX_SYMLINK_DENIED' });

    // Background process start / list / logs / stop
    const bg = await sb.exec('ws-alpha', { command: 'echo bg-started; sleep 10', background: true });
    const procId = bg.process?.id || bg.procId;
    assert.ok(procId);
    const procs = await sb.processes('ws-alpha');
    assert.ok(procs.some(p => p.id === procId));
    await new Promise(r => setTimeout(r, 200));
    const logs = await sb.readProcessLogs('ws-alpha', procId);
    assert.match(logs.logs || logs.stdout || '', /bg-started/);
    const stopped = await sb.stopProcess('ws-alpha', procId);
    assert.equal(stopped.ok, true);

    // Custom adapter registration & removal
    const reg = sb.registerAdapter({
      id: 'custom-noop',
      name: 'Custom Noop',
      isolationLevel: 'process-limited',
      probe: () => ({ id: 'custom-noop', available: true, usable: true, warnings: ['Test custom adapter'] }),
      exec: async () => ({ exitCode: 0, stdout: 'noop-ok', stderr: '', timedOut: false, stdoutTruncated: false, stderrTruncated: false }),
      spawnBackground: async () => ({ pid: 0, logFile: '' }),
      health: async () => ({ ok: true })
    });
    assert.equal(reg.registered, 'custom-noop');
    assert.equal(sb.removeAdapter('custom-noop').removed, true);

    // Audit redaction
    const audit = await sb.audit({ limit: 50 });
    assert.ok(audit.length > 0);
    assert.ok(!JSON.stringify(audit).includes('sk-should-be-stripped'));

    // Diagnose & workspace-preserving repair
    const diag = await sb.diagnose('ws-alpha');
    assert.equal(diag.ok, true);
    const repaired = await sb.repair('ws-alpha');
    assert.equal(repaired.ok, true);
    assert.equal(await readFile(join(wsDir, 'hello.txt'), 'utf8'), 'alpha-only');

    // Persistent config
    await sb.updateConfig({ defaultLimits: { memoryMb: 768 } });
    assert.equal(sb.getConfig().defaultLimits.memoryMb, 768);
  } finally {
    await sb.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('standalone sandbox server enforces Bearer auth and serves /v1 routes', async () => {
  const home = await makeTempHome();
  const srv = await createSandboxServer({ home: join(home, 'sandbox'), port: 0, token: 'test-sb-token-123' });
  try {
    const base = `http://${srv.host}:${srv.port}`;
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);

    const unauth = await fetch(`${base}/v1/status`);
    assert.equal(unauth.status, 401);

    const authHeaders = { authorization: 'Bearer test-sb-token-123', 'content-type': 'application/json' };
    const statusRes = await fetch(`${base}/v1/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.equal(statusData.initialized, true);
  } finally {
    await srv.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('sandbox CLI status smoke test and owner-only manage_sandbox + diagnostics + /api/sandbox/*', async () => {
  const home = await makeTempHome();
  const sbHome = join(home, 'sandbox-cli');
  const cliOut = execFileSync(process.execPath, ['apps/sandbox/cli.mjs', 'status', '--home', sbHome, '--skip-probes'], { encoding: 'utf8' });
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.initialized, true);

  // Tool visibility: owner-only
  assert.equal(toolsFor('owner').some(t => t.name === 'manage_sandbox'), true);
  assert.equal(toolsFor('unknown-user').some(t => t.name === 'manage_sandbox'), false);
  assert.equal(toolsFor('unknown-user', { nonOwnerTools: 'full' }).some(t => t.name === 'manage_sandbox'), false);

  const app = await createApp({
    home: join(home, 'app'),
    agentRoot: join(home, 'workspace'),
    port: 0,
    authRequired: true,
    dashboardToken: 'dash-secret-token',
    adapter: { kind: 'baileys', liveIntegration: true, state: () => ({ state: 'unpaired', registered: false }), initialize: async () => {}, shutdown: async () => {} }
  });
  try {
    const ownerRes = await executeTool('manage_sandbox', { action: 'status' }, { actorRole: 'owner', sandbox: app.sandbox });
    assert.equal(ownerRes.initialized, true);
    await assert.rejects(
      executeTool('manage_sandbox', { action: 'status' }, { actorRole: 'participant', sandbox: app.sandbox }),
      { code: 'ACCESS_DENIED' }
    );

    const diag = await runDiagnostics({ scope: 'sandbox' }, { sandbox: app.sandbox });
    assert.equal(diag.available, true);

    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const addr = app.server.address();
    const base = `http://127.0.0.1:${addr.port}`;

    assert.equal((await fetch(`${base}/api/sandbox`)).status, 401);

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token: 'dash-secret-token' })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const headers = { cookie, origin: base, 'content-type': 'application/json' };

    // Cross-origin POST denied
    const csrfRes = await fetch(`${base}/api/sandbox/environments`, {
      method: 'POST',
      headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'csrf-env' })
    });
    assert.equal(csrfRes.status, 403);

    const getRes = await fetch(`${base}/api/sandbox`, { headers });
    assert.equal(getRes.status, 200);
    const createRes = await fetch(`${base}/api/sandbox/environments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'api-env', backend: 'auto' })
    });
    assert.equal(createRes.status, 201);
    const execRes = await fetch(`${base}/api/sandbox/environments/api-env/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'echo api-exec-ok' })
    });
    assert.equal(execRes.status, 200);
    const execData = await execRes.json();
    assert.match(execData.stdout, /api-exec-ok/);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
