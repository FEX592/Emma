import { chmod, lstat, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SANDBOX_CONFIG,
  ISOLATION_LEVELS,
  SANDBOX_VERSION,
  VALID_NETWORK_MODES,
  assertPathInside,
  isIsolationAtLeast,
  isolationRank,
  makeSandboxError,
  resolveSandboxHome,
  sanitizeSandboxLimits,
  validateEnvId
} from './constants.mjs';
import { SandboxStore, validateSandboxConfig } from './store.mjs';
import { detectHostCapabilities } from './detect.mjs';
import { createDefaultAdapters } from './adapters/index.mjs';
import { killProcessGroup, validateAdapter, validateMounts } from './adapters/base.mjs';

const PACKAGE_TOKEN_RE = /^[a-zA-Z0-9@._/+:~=-]{1,120}$/;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function assertNoSymlinkEscape(baseDir, targetPath) {
  const base = resolve(baseDir);
  const target = resolve(targetPath);
  if (target !== base && !target.startsWith(base + sep)) {
    throw makeSandboxError('SANDBOX_PATH_ESCAPE', 'Path escapes sandbox workspace boundary.');
  }
  const rel = relative(base, target);
  if (!rel) return;
  let current = base;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (!info) break;
    if (info.isSymbolicLink()) {
      throw makeSandboxError('SANDBOX_SYMLINK_DENIED', `Symlink traversal is blocked inside sandbox file operations (${part}).`);
    }
  }
}

function validatePackageList(packages) {
  if (!Array.isArray(packages) || packages.length === 0 || packages.length > 64) {
    throw makeSandboxError('SANDBOX_PACKAGES_INVALID', 'Provide 1–64 valid package names.');
  }
  const clean = [];
  for (const raw of packages) {
    const pkg = String(raw || '').trim();
    if (!pkg || pkg.startsWith('-') || !PACKAGE_TOKEN_RE.test(pkg)) {
      throw makeSandboxError('SANDBOX_PACKAGES_INVALID', `Invalid package specifier "${pkg}".`);
    }
    clean.push(pkg);
  }
  return clean;
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

export function createSandboxManager({
  home = null,
  env = process.env,
  repoRoot = process.cwd(),
  logger = null,
  hardware = null,
  adapters: initialAdapters = null,
  detectOptions = {}
} = {}) {
  const sandboxHome = resolveSandboxHome(home, env);
  const store = new SandboxStore(sandboxHome);
  const adapters = new Map();
  let hostInfo = null;
  let backendReports = [];
  let initialized = false;
  let running = false;
  const activeExecControllers = new Set();

  for (const adapter of (initialAdapters || createDefaultAdapters())) {
    adapters.set(adapter.id, validateAdapter(adapter));
  }

  function refreshBackendReports() {
    if (!hostInfo) return [];
    const reports = [];
    for (const adapter of adapters.values()) {
      try {
        const probe = adapter.probe(hostInfo);
        reports.push({
          ...probe,
          id: adapter.id,
          isolationLabel: ISOLATION_LEVELS[probe.isolationLevel]?.label || probe.isolationLevel,
          isolationRank: isolationRank(probe.isolationLevel)
        });
      } catch (err) {
        reports.push({
          id: adapter.id,
          name: adapter.name || adapter.id,
          isolationLevel: adapter.isolationLevel,
          isolationLabel: ISOLATION_LEVELS[adapter.isolationLevel]?.label || adapter.isolationLevel,
          isolationRank: isolationRank(adapter.isolationLevel),
          available: false,
          usable: false,
          reason: `Probe error: ${err?.message || err}`,
          guarantees: [],
          limitations: [],
          warnings: ['Adapter probe threw an error and is disabled until repaired.']
        });
      }
    }
    reports.sort((a, b) => (Number(b.usable) - Number(a.usable)) || (b.isolationRank - a.isolationRank));
    backendReports = reports;
    return reports;
  }

  async function ensureInit() {
    if (!initialized) await init();
  }

  async function discover({ force = false, skipLiveProbes = false } = {}) {
    await store.ensureDirs();
    if (!store.initialized) await store.open();
    if (force || !hostInfo) {
      hostInfo = await detectHostCapabilities({ env, skipLiveProbes, ...detectOptions });
      refreshBackendReports();
    }
    const recommended = selectBackendInternal({
      requested: store.config.preferredBackend,
      requireIsolation: store.config.defaultIsolationFloor,
      allowWeakFallback: store.config.allowWeakFallback
    });
    return {
      version: SANDBOX_VERSION,
      home: sandboxHome,
      host: hostInfo,
      backends: structuredClone(backendReports),
      recommended: recommended.ok ? recommended : null,
      recommendationError: recommended.ok ? null : recommended.error
    };
  }

  function selectBackendInternal({ requested = 'auto', requireIsolation = null, allowWeakFallback = null, networkMode = null } = {}) {
    const config = store.getConfig();
    const allowWeak = allowWeakFallback === null ? config.allowWeakFallback : Boolean(allowWeakFallback);
    const floor = requireIsolation || config.defaultIsolationFloor || 'process-limited';
    const reportsById = new Map(backendReports.map(r => [r.id, r]));

    const evaluateCandidate = (id) => {
      const report = reportsById.get(id);
      if (!report) return { ok: false, reason: `Backend "${id}" is not registered.` };
      if (!report.usable) return { ok: false, reason: `Backend "${id}" is not usable on this host: ${report.reason}` };
      if (!isIsolationAtLeast(report.isolationLevel, floor)) {
        return { ok: false, reason: `Backend "${id}" (${report.isolationLevel}) is weaker than required isolation floor "${floor}".` };
      }
      if ((report.isolationLevel === 'process-limited' || report.isolationLevel === 'userspace-emulation') && !allowWeak && requested === 'auto') {
        return { ok: false, reason: `Backend "${id}" provides weak isolation and allowWeakFallback is false.` };
      }
      return { ok: true, report };
    };

    const req = String(requested || 'auto').trim().toLowerCase();
    if (req && req !== 'auto') {
      const check = evaluateCandidate(req);
      if (!check.ok) {
        return { ok: false, error: check.reason };
      }
      return {
        ok: true,
        backend: check.report.id,
        isolationLevel: check.report.isolationLevel,
        isolationLabel: check.report.isolationLabel,
        warnings: [...(check.report.warnings || [])],
        report: check.report,
        networkIsolationRequested: networkMode === 'none' || networkMode === 'loopback'
      };
    }

    const ordered = [
      ...config.fallbackOrder,
      ...backendReports.map(r => r.id).filter(id => !config.fallbackOrder.includes(id))
    ];
    for (const id of ordered) {
      const check = evaluateCandidate(id);
      if (check.ok) {
        // When network isolation is requested, prefer the strongest usable backend that actually supports it.
        if ((networkMode === 'none' || networkMode === 'loopback') && !check.report.supportsNetworkIsolation) {
          const betterNet = ordered
            .map(cid => evaluateCandidate(cid))
            .find(c => c.ok && c.report.supportsNetworkIsolation);
          if (betterNet) {
            return {
              ok: true,
              backend: betterNet.report.id,
              isolationLevel: betterNet.report.isolationLevel,
              isolationLabel: betterNet.report.isolationLabel,
              warnings: [...(betterNet.report.warnings || [])],
              report: betterNet.report
            };
          }
        }
        return {
          ok: true,
          backend: check.report.id,
          isolationLevel: check.report.isolationLevel,
          isolationLabel: check.report.isolationLabel,
          warnings: [...(check.report.warnings || [])],
          report: check.report
        };
      }
    }

    return {
      ok: false,
      error: `No usable sandbox backend satisfies isolation floor "${floor}" (allowWeakFallback=${allowWeak}).`
    };
  }

  async function selectBackend(opts = {}) {
    await ensureInit();
    return selectBackendInternal(opts);
  }

  async function init({ skipLiveProbes = false } = {}) {
    await store.open();
    hostInfo = await detectHostCapabilities({ env, skipLiveProbes, ...detectOptions });
    refreshBackendReports();
    initialized = true;
    running = true;
    await store.audit('sandbox.init', {
      outcome: 'ok',
      summary: `Initialized sandbox subsystem (${hostInfo.environment.family}, usable backends: ${backendReports.filter(b => b.usable).map(b => b.id).join(', ') || 'none'})`
    });
    logger?.info?.('SANDBOX', 'Sandbox subsystem initialized', {
      home: sandboxHome,
      family: hostInfo.environment.family,
      usableBackends: backendReports.filter(b => b.usable).map(b => b.id)
    });
    return status();
  }

  function registerAdapter(adapter) {
    const valid = validateAdapter(adapter);
    adapters.set(valid.id, valid);
    if (hostInfo) refreshBackendReports();
    return { registered: valid.id, isolationLevel: valid.isolationLevel };
  }

  function removeAdapter(id) {
    const cleanId = String(id || '').trim().toLowerCase();
    if (cleanId === 'host-limited') {
      throw makeSandboxError('SANDBOX_ADAPTER_PROTECTED', 'The built-in host-limited fallback adapter cannot be removed.');
    }
    const removed = adapters.delete(cleanId);
    if (removed && hostInfo) refreshBackendReports();
    return { removed, id: cleanId };
  }

  function getConfig() {
    return store.getConfig();
  }

  async function updateConfig(patch = {}) {
    await ensureInit();
    if (patch?.preferredBackend && patch.preferredBackend !== 'auto' && !adapters.has(String(patch.preferredBackend).toLowerCase())) {
      throw makeSandboxError('SANDBOX_BACKEND_UNKNOWN', `Unknown backend "${patch.preferredBackend}". Registered: ${[...adapters.keys()].join(', ')}.`);
    }
    const next = await store.saveConfig(patch);
    await store.audit('sandbox.config.update', {
      outcome: 'ok',
      summary: `Updated sandbox config (preferred=${next.preferredBackend}, floor=${next.defaultIsolationFloor}, net=${next.defaultNetworkMode})`,
      details: { preferredBackend: next.preferredBackend, defaultIsolationFloor: next.defaultIsolationFloor, defaultNetworkMode: next.defaultNetworkMode, allowWeakFallback: next.allowWeakFallback }
    });
    return next;
  }

  async function createEnvironment(spec = {}) {
    await ensureInit();
    const id = validateEnvId(spec.id || `env-${randomUUID().slice(0, 8)}`);
    if (store.getEnvironment(id)) {
      throw makeSandboxError('SANDBOX_ENV_EXISTS', `Sandbox environment "${id}" already exists.`);
    }
    const config = store.getConfig();
    const networkMode = spec.networkMode && VALID_NETWORK_MODES.has(spec.networkMode)
      ? spec.networkMode
      : config.defaultNetworkMode;
    const requireIsolation = spec.requireIsolation || config.defaultIsolationFloor;
    const selection = selectBackendInternal({
      requested: spec.backend || config.preferredBackend,
      requireIsolation,
      allowWeakFallback: spec.allowWeakFallback ?? config.allowWeakFallback,
      networkMode
    });
    if (!selection.ok) {
      throw makeSandboxError('SANDBOX_BACKEND_UNAVAILABLE', selection.error);
    }

    const mounts = validateMounts([...(config.defaultMounts || []), ...(spec.mounts || [])]);
    const workspace = spec.workspace ? resolve(spec.workspace) : store.workspaceDirFor(id);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await chmod(workspace, 0o700).catch(() => {});

    const envRecord = {
      id,
      name: String(spec.name || id).trim().slice(0, 120),
      description: String(spec.description || '').trim().slice(0, 400),
      backend: selection.backend,
      isolationLevel: selection.isolationLevel,
      isolationLabel: selection.isolationLabel,
      requireIsolation,
      networkMode,
      workspace,
      image: spec.image ? String(spec.image).trim().slice(0, 220) : null,
      rootfs: spec.rootfs ? resolve(String(spec.rootfs)) : null,
      mounts,
      limits: sanitizeSandboxLimits(spec.limits, config.defaultLimits),
      env: spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)
        ? Object.fromEntries(Object.entries(spec.env).filter(([k, v]) => /^[A-Z_][A-Z0-9_]{0,63}$/i.test(k) && v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
        : {},
      installedRuntimes: [],
      warnings: selection.warnings || [],
      status: 'ready',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    const saved = await store.saveEnvironment(envRecord);
    await store.audit('sandbox.env.create', {
      envId: id,
      backend: saved.backend,
      summary: `Created sandbox environment "${id}" using ${saved.backend} (${saved.isolationLevel})`
    });
    return saved;
  }

  function listEnvironments() {
    return store.listEnvironments();
  }

  function getEnvironment(id) {
    return store.getEnvironment(id);
  }

  async function updateEnvironment(id, patch = {}) {
    await ensureInit();
    const existing = store.getEnvironment(id);
    if (!existing) throw makeSandboxError('SANDBOX_ENV_NOT_FOUND', `Sandbox environment "${id}" was not found.`);

    let nextBackend = existing.backend;
    let nextIsolation = existing.isolationLevel;
    let nextIsolationLabel = existing.isolationLabel;
    let nextWarnings = existing.warnings || [];
    const nextRequireIsolation = patch.requireIsolation || existing.requireIsolation;
    const nextNetworkMode = patch.networkMode && VALID_NETWORK_MODES.has(patch.networkMode)
      ? patch.networkMode
      : existing.networkMode;

    if (patch.backend || patch.requireIsolation) {
      const sel = selectBackendInternal({
        requested: patch.backend || existing.backend,
        requireIsolation: nextRequireIsolation,
        allowWeakFallback: patch.allowWeakFallback ?? store.config.allowWeakFallback,
        networkMode: nextNetworkMode
      });
      if (!sel.ok) throw makeSandboxError('SANDBOX_BACKEND_UNAVAILABLE', sel.error);
      nextBackend = sel.backend;
      nextIsolation = sel.isolationLevel;
      nextIsolationLabel = sel.isolationLabel;
      nextWarnings = sel.warnings || [];
    }

    const updated = await store.saveEnvironment({
      ...existing,
      ...(patch.name !== undefined ? { name: String(patch.name).trim().slice(0, 120) } : {}),
      ...(patch.description !== undefined ? { description: String(patch.description).trim().slice(0, 400) } : {}),
      backend: nextBackend,
      isolationLevel: nextIsolation,
      isolationLabel: nextIsolationLabel,
      requireIsolation: nextRequireIsolation,
      networkMode: nextNetworkMode,
      ...(patch.image !== undefined ? { image: patch.image ? String(patch.image).trim().slice(0, 220) : null } : {}),
      ...(patch.mounts !== undefined ? { mounts: validateMounts(patch.mounts) } : {}),
      ...(patch.limits !== undefined ? { limits: sanitizeSandboxLimits(patch.limits, existing.limits) } : {}),
      ...(patch.env !== undefined && patch.env && typeof patch.env === 'object'
        ? {
            env: Object.fromEntries(
              Object.entries(patch.env)
                .filter(([k, v]) => /^[A-Z_][A-Z0-9_]{0,63}$/i.test(k) && v !== undefined && v !== null)
                .map(([k, v]) => [k, String(v)])
            )
          }
        : {}),
      warnings: nextWarnings
    });
    await store.audit('sandbox.env.update', {
      envId: id,
      backend: updated.backend,
      summary: `Updated environment "${id}"`
    });
    return updated;
  }

  async function removeEnvironment(id, { preserveWorkspace = true } = {}) {
    await ensureInit();
    const existing = store.getEnvironment(id);
    if (!existing) return { deleted: false, id };
    for (const proc of store.listProcesses({ envId: id, activeOnly: true })) {
      await stopProcess(id, proc.id).catch(() => {});
    }
    const result = await store.deleteEnvironment(id, { preserveWorkspace });
    await store.audit('sandbox.env.delete', {
      envId: id,
      backend: existing.backend,
      summary: `Deleted environment "${id}" (workspace ${result.workspaceRemoved ? 'removed' : 'preserved'})`
    });
    return { id, ...result };
  }

  async function requireReadyEnvironment(id) {
    await ensureInit();
    const envRecord = store.getEnvironment(id);
    if (!envRecord) throw makeSandboxError('SANDBOX_ENV_NOT_FOUND', `Sandbox environment "${id}" was not found.`);
    const adapter = adapters.get(envRecord.backend);
    if (!adapter) {
      throw makeSandboxError('SANDBOX_BACKEND_UNKNOWN', `Backend "${envRecord.backend}" for environment "${id}" is not registered.`);
    }
    const probe = adapter.probe(hostInfo);
    if (!probe.usable) {
      throw makeSandboxError('SANDBOX_BACKEND_UNAVAILABLE', `Backend "${envRecord.backend}" is currently unavailable: ${probe.reason}`);
    }
    if (!existsSync(envRecord.workspace)) {
      throw makeSandboxError('SANDBOX_WORKSPACE_MISSING', `Workspace directory "${envRecord.workspace}" is missing; run repair to reconstruct it.`);
    }
    return { envRecord, adapter, probe };
  }

  async function exec(id, request = {}) {
    const { envRecord, adapter } = await requireReadyEnvironment(id);
    const hasCommand = typeof request.command === 'string' && request.command.trim().length > 0;
    const hasCode = typeof request.code === 'string' && request.code.trim().length > 0;
    if (!hasCommand && !hasCode) {
      throw makeSandboxError('SANDBOX_COMMAND_REQUIRED', 'Provide either command or code to execute.');
    }

    if (request.cwd) {
      assertPathInside(envRecord.workspace, request.cwd);
    }

    if (request.background) {
      return startBackgroundProcess(envRecord, adapter, request);
    }

    const controller = new AbortController();
    activeExecControllers.add(controller);
    const mergedSignal = request.signal
      ? AbortSignal.any([controller.signal, request.signal])
      : controller.signal;

    const releaseSlot = hardware?.acquire ? await hardware.acquire('cpu', { signal: mergedSignal }).catch(() => null) : null;
    try {
      const limitOverrides = {
        ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
        ...(request.maxOutputBytes !== undefined ? { maxOutputBytes: request.maxOutputBytes } : {}),
        ...(request.limits && typeof request.limits === 'object' ? request.limits : {})
      };
      const limits = sanitizeSandboxLimits(limitOverrides, envRecord.limits);
      const res = await adapter.exec(
        envRecord,
        { ...request, limits, signal: mergedSignal },
        { hostInfo, hostEnv: env, allowHostEnvKeys: store.config.allowHostEnvKeys, repoRoot }
      );
      await store.audit('sandbox.exec', {
        envId: envRecord.id,
        backend: res.backend,
        outcome: res.timedOut ? 'timeout' : (res.exitCode === 0 ? 'ok' : 'nonzero'),
        summary: `Executed ${hasCommand ? 'command' : request.runtime || 'script'} (exit=${res.exitCode}, ${res.durationMs}ms)`,
        details: { exitCode: res.exitCode, timedOut: res.timedOut, durationMs: res.durationMs, isolationLevel: res.isolationLevel }
      });
      return res;
    } finally {
      if (typeof releaseSlot === 'function') releaseSlot();
      activeExecControllers.delete(controller);
    }
  }

  async function startBackgroundProcess(envRecord, adapter, request) {
    const procId = `proc-${randomUUID().slice(0, 10)}`;
    const logFile = store.processLogFile(procId);
    await store.ensureDirs();
    await writeFile(logFile, '', { mode: 0o600 });
    const spawned = adapter.spawnBackground(
      envRecord,
      { ...request, logFile },
      { hostInfo, hostEnv: env, allowHostEnvKeys: store.config.allowHostEnvKeys, repoRoot }
    );
    const record = await store.saveProcess({
      id: procId,
      envId: envRecord.id,
      name: String(request.name || procId).slice(0, 80),
      backend: spawned.backend || envRecord.backend,
      isolationLevel: spawned.isolationLevel || envRecord.isolationLevel,
      pid: spawned.pid,
      command: String(request.command || `[${request.runtime || 'script'}]`).slice(0, 300),
      logFile,
      status: 'running',
      startedAt: new Date().toISOString(),
      endedAt: null
    });
    await store.audit('sandbox.process.start', {
      envId: envRecord.id,
      backend: record.backend,
      summary: `Started background process "${record.name}" (pid=${record.pid})`
    });
    return { ok: true, process: record };
  }

  async function refreshProcesses(envId = null) {
    const list = store.listProcesses({ envId });
    const updated = [];
    for (const proc of list) {
      if (proc.status === 'running' && !isPidAlive(proc.pid)) {
        const next = { ...proc, status: 'exited', endedAt: proc.endedAt || new Date().toISOString() };
        await store.saveProcess(next);
        updated.push(next);
      } else {
        updated.push(proc);
      }
    }
    return updated;
  }

  async function readProcessLogs(envId, procId, { tailBytes = 16_384 } = {}) {
    const proc = store.getProcess(procId);
    if (!proc || (envId && proc.envId !== envId)) {
      throw makeSandboxError('SANDBOX_PROCESS_NOT_FOUND', `Background process "${procId}" was not found.`);
    }
    const maxBytes = Math.min(256 * 1024, Math.max(256, Number(tailBytes) || 16_384));
    const buf = await readFile(proc.logFile).catch(() => Buffer.alloc(0));
    const slice = buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf;
    const alive = isPidAlive(proc.pid);
    if (proc.status === 'running' && !alive) {
      await store.saveProcess({ ...proc, status: 'exited', endedAt: new Date().toISOString() });
    }
    return {
      processId: proc.id,
      envId: proc.envId,
      status: alive ? 'running' : 'exited',
      pid: proc.pid,
      bytes: buf.length,
      truncated: buf.length > maxBytes,
      logs: slice.toString('utf8')
    };
  }

  async function stopProcess(envId, procId) {
    const proc = store.getProcess(procId);
    if (!proc || (envId && proc.envId !== envId)) {
      throw makeSandboxError('SANDBOX_PROCESS_NOT_FOUND', `Background process "${procId}" was not found.`);
    }
    if (isPidAlive(proc.pid)) {
      killProcessGroup(proc.pid, 'SIGTERM');
      await new Promise(r => setTimeout(r, 250));
      if (isPidAlive(proc.pid)) killProcessGroup(proc.pid, 'SIGKILL');
    }
    const updated = await store.saveProcess({
      ...proc,
      status: 'stopped',
      endedAt: new Date().toISOString()
    });
    await store.audit('sandbox.process.stop', {
      envId: proc.envId,
      backend: proc.backend,
      summary: `Stopped background process "${proc.name}" (pid=${proc.pid})`
    });
    return { ok: true, process: updated };
  }

  async function files(id, request = {}) {
    await ensureInit();
    const envRecord = store.getEnvironment(id);
    if (!envRecord) throw makeSandboxError('SANDBOX_ENV_NOT_FOUND', `Sandbox environment "${id}" was not found.`);
    const action = String(request.action || 'list').toLowerCase();
    const { base, target } = assertPathInside(envRecord.workspace, request.path || '.');
    await assertNoSymlinkEscape(base, target);

    if (action === 'list') {
      const info = await stat(target).catch(() => null);
      if (!info?.isDirectory()) throw makeSandboxError('SANDBOX_PATH_NOT_FOUND', 'Workspace directory not found.');
      const entries = [];
      const walk = async (dir, prefix, depth) => {
        const list = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const item of list.sort((a, b) => a.name.localeCompare(b.name))) {
          if (entries.length >= 300) return;
          const relName = prefix ? `${prefix}/${item.name}` : item.name;
          entries.push({ name: relName, type: item.isDirectory() ? 'directory' : (item.isFile() ? 'file' : 'other') });
          if (request.recursive && depth < 4 && item.isDirectory() && item.name !== 'node_modules' && item.name !== '.git') {
            await walk(join(dir, item.name), relName, depth + 1);
          }
        }
      };
      await walk(target, '', 0);
      return { envId: id, path: relative(base, target) || '.', entries };
    }

    if (action === 'read') {
      const info = await stat(target).catch(() => null);
      if (!info?.isFile()) throw makeSandboxError('SANDBOX_PATH_NOT_FOUND', 'File not found in workspace.');
      const text = await readFile(target, 'utf8');
      const lines = text.split('\n');
      const start = Math.max(1, Number(request.startLine) || 1);
      const end = Math.min(lines.length, Number(request.endLine) || lines.length);
      return {
        envId: id,
        path: relative(base, target),
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: lines.slice(start - 1, end).join('\n').slice(0, 64_000)
      };
    }

    if (action === 'write') {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, String(request.content ?? ''), { encoding: 'utf8', mode: 0o600 });
      return { envId: id, path: relative(base, target), written: Buffer.byteLength(String(request.content ?? ''), 'utf8') };
    }

    if (action === 'mkdir') {
      await mkdir(target, { recursive: true, mode: 0o700 });
      return { envId: id, path: relative(base, target) || '.', created: true };
    }

    if (action === 'delete') {
      if (target === base) throw makeSandboxError('SANDBOX_PATH_DENIED', 'Cannot delete the workspace root via file_op.');
      const info = await lstat(target).catch(() => null);
      if (!info) return { envId: id, path: relative(base, target), deleted: false };
      if (info.isDirectory()) await rm(target, { recursive: true, force: true });
      else await unlink(target);
      return { envId: id, path: relative(base, target), deleted: true };
    }

    throw makeSandboxError('SANDBOX_FILE_ACTION_INVALID', `Unsupported file action "${action}". Use list, read, write, mkdir, or delete.`);
  }

  async function installRuntime(id, { manager = 'auto', packages = [], timeoutMs = 180_000, networkMode = 'host' } = {}) {
    await ensureInit();
    const envRecord = store.getEnvironment(id);
    if (!envRecord) throw makeSandboxError('SANDBOX_ENV_NOT_FOUND', `Sandbox environment "${id}" was not found.`);
    const cleanPkgs = validatePackageList(packages);
    const mgr = String(manager || 'auto').toLowerCase();
    const pkgArgs = cleanPkgs.map(shellQuote).join(' ');

    const cmds = {
      npm: `npm install --no-audit --no-fund ${pkgArgs}`,
      pnpm: `pnpm add ${pkgArgs}`,
      pip: `pip3 install --user ${pkgArgs}`,
      pip3: `pip3 install --user ${pkgArgs}`,
      pkg: `pkg install -y ${pkgArgs}`,
      apk: `apk add --no-cache ${pkgArgs}`,
      'apt-get': `apt-get update && apt-get install -y ${pkgArgs}`,
      dnf: `dnf install -y ${pkgArgs}`,
      pacman: `pacman -S --needed --noconfirm ${pkgArgs}`,
      cargo: `cargo install ${pkgArgs}`,
      go: `go install ${pkgArgs}`
    };

    let selectedMgr = mgr;
    if (selectedMgr === 'auto') {
      if (hostInfo?.binaries?.npm) selectedMgr = 'npm';
      else if (hostInfo?.binaries?.pip3) selectedMgr = 'pip3';
      else if (hostInfo?.packageManagers?.[0]?.id) selectedMgr = hostInfo.packageManagers[0].id;
      else throw makeSandboxError('SANDBOX_PKG_MANAGER_MISSING', 'No supported package manager detected.');
    }
    const command = cmds[selectedMgr];
    if (!command) throw makeSandboxError('SANDBOX_PKG_MANAGER_INVALID', `Unsupported package manager "${selectedMgr}".`);

    const res = await exec(id, {
      command,
      timeoutMs,
      networkMode
    });
    if (res.exitCode === 0) {
      const updatedRuntimes = [...new Set([...(envRecord.installedRuntimes || []), ...cleanPkgs.map(p => `${selectedMgr}:${p}`)])].slice(-100);
      await store.saveEnvironment({ ...envRecord, installedRuntimes: updatedRuntimes });
    }
    return { manager: selectedMgr, packages: cleanPkgs, ...res };
  }

  async function diagnose(envId = null) {
    await ensureInit();
    const integrity = await store.integrityCheck();
    const issues = [...integrity.issues.map(i => ({ subsystem: 'store', severity: 'high', ...i }))];
    const envsToCheck = envId ? [store.getEnvironment(envId)].filter(Boolean) : store.listEnvironments();
    if (envId && envsToCheck.length === 0) {
      throw makeSandboxError('SANDBOX_ENV_NOT_FOUND', `Sandbox environment "${envId}" was not found.`);
    }

    const envReports = [];
    for (const envRec of envsToCheck) {
      const envIssues = [];
      const wsInfo = await stat(envRec.workspace).catch(() => null);
      if (!wsInfo?.isDirectory()) {
        envIssues.push({ code: 'SANDBOX_WORKSPACE_MISSING', severity: 'high', summary: `Workspace directory missing: ${envRec.workspace}` });
      }
      const adapter = adapters.get(envRec.backend);
      if (!adapter) {
        envIssues.push({ code: 'SANDBOX_BACKEND_MISSING', severity: 'high', summary: `Registered adapter "${envRec.backend}" is missing.` });
      } else {
        const health = await adapter.health(envRec, hostInfo).catch(err => ({ ok: false, issue: err?.message || String(err) }));
        if (!health.ok) {
          envIssues.push({ code: 'SANDBOX_BACKEND_UNHEALTHY', severity: 'high', summary: health.issue || `Backend "${envRec.backend}" failed health check.` });
        }
        if (envRec.isolationLevel === 'process-limited' || envRec.isolationLevel === 'userspace-emulation') {
          envIssues.push({ code: 'SANDBOX_WEAK_ISOLATION', severity: 'info', summary: `Environment uses weak isolation (${envRec.isolationLevel}).` });
        }
      }
      const staleProcs = (await refreshProcesses(envRec.id)).filter(p => p.status === 'exited').length;
      envReports.push({
        id: envRec.id,
        backend: envRec.backend,
        isolationLevel: envRec.isolationLevel,
        workspace: envRec.workspace,
        ok: envIssues.filter(i => i.severity !== 'info').length === 0,
        issues: envIssues,
        exitedProcessRecords: staleProcs
      });
      for (const ei of envIssues) {
        if (ei.severity !== 'info') issues.push({ subsystem: 'environment', envId: envRec.id, ...ei });
      }
    }

    const usableBackends = backendReports.filter(b => b.usable);
    if (usableBackends.length === 0) {
      issues.push({ subsystem: 'backends', severity: 'critical', code: 'SANDBOX_NO_USABLE_BACKEND', summary: 'No usable sandbox backend was discovered.' });
    }

    return {
      ok: issues.filter(i => i.severity === 'critical' || i.severity === 'high').length === 0,
      checkedAt: new Date().toISOString(),
      home: sandboxHome,
      hostFamily: hostInfo?.environment?.family || 'unknown',
      usableBackends: usableBackends.map(b => ({ id: b.id, isolationLevel: b.isolationLevel })),
      storeIntegrity: integrity,
      environments: envReports,
      issues
    };
  }

  async function repair(envId = null, { reconstruct = true, dryRun = false } = {}) {
    await ensureInit();
    const actionsTaken = [];
    const unresolved = [];

    if (!dryRun) {
      await store.ensureDirs();
      actionsTaken.push({ action: 'ensure_directories', ok: true });
      hostInfo = await detectHostCapabilities({ env, ...detectOptions });
      refreshBackendReports();
      actionsTaken.push({ action: 'reprobe_backends', ok: true, usable: backendReports.filter(b => b.usable).map(b => b.id) });
    }

    const envsToRepair = envId ? [store.getEnvironment(envId)].filter(Boolean) : store.listEnvironments();
    if (envId && envsToRepair.length === 0) {
      throw makeSandboxError('SANDBOX_ENV_NOT_FOUND', `Sandbox environment "${envId}" was not found.`);
    }

    for (const envRec of envsToRepair) {
      let mutated = false;
      const next = { ...envRec };

      if (!existsSync(envRec.workspace)) {
        if (reconstruct && !dryRun) {
          await mkdir(envRec.workspace, { recursive: true, mode: 0o700 });
          actionsTaken.push({ action: 'reconstruct_workspace', envId: envRec.id, path: envRec.workspace, preservedExistingData: true });
          mutated = true;
        } else {
          unresolved.push({ envId: envRec.id, code: 'SANDBOX_WORKSPACE_MISSING', summary: `Workspace missing at ${envRec.workspace}` });
        }
      }

      const currentReport = backendReports.find(b => b.id === envRec.backend);
      if (!currentReport || !currentReport.usable) {
        const replacement = selectBackendInternal({
          requested: 'auto',
          requireIsolation: envRec.requireIsolation || store.config.defaultIsolationFloor,
          allowWeakFallback: store.config.allowWeakFallback,
          networkMode: envRec.networkMode
        });
        if (replacement.ok) {
          if (!dryRun) {
            next.backend = replacement.backend;
            next.isolationLevel = replacement.isolationLevel;
            next.isolationLabel = replacement.isolationLabel;
            next.warnings = replacement.warnings || [];
            mutated = true;
          }
          actionsTaken.push({ action: 'rebind_backend', envId: envRec.id, from: envRec.backend, to: replacement.backend });
        } else {
          unresolved.push({ envId: envRec.id, code: 'SANDBOX_BACKEND_UNRECOVERABLE', summary: replacement.error });
        }
      }

      if (!dryRun) {
        const procs = await refreshProcesses(envRec.id);
        const reaped = procs.filter(p => p.status === 'exited').length;
        if (reaped > 0) {
          actionsTaken.push({ action: 'reconcile_processes', envId: envRec.id, exitedCount: reaped });
        }
      }

      if (mutated && !dryRun) {
        await store.saveEnvironment({ ...next, status: 'ready' });
      }
    }

    const postDiag = dryRun ? null : await diagnose(envId);
    await store.audit('sandbox.repair', {
      envId: envId || undefined,
      outcome: unresolved.length === 0 ? 'ok' : 'partial',
      summary: `Repair finished (actions=${actionsTaken.length}, unresolved=${unresolved.length})`,
      details: { dryRun, actionsCount: actionsTaken.length, unresolvedCount: unresolved.length }
    });
    return {
      ok: unresolved.length === 0 && (dryRun || Boolean(postDiag?.ok)),
      dryRun,
      actionsTaken,
      unresolved,
      ...(postDiag ? { health: postDiag } : {})
    };
  }

  function status() {
    const envs = store.listEnvironments();
    const activeProcs = store.listProcesses({ activeOnly: true }).filter(p => isPidAlive(p.pid));
    const recommended = hostInfo
      ? selectBackendInternal({
          requested: store.config.preferredBackend,
          requireIsolation: store.config.defaultIsolationFloor,
          allowWeakFallback: store.config.allowWeakFallback
        })
      : { ok: false, error: 'Not initialized yet.' };
    return {
      version: SANDBOX_VERSION,
      running,
      initialized,
      home: sandboxHome,
      config: store.getConfig(),
      host: hostInfo ? {
        family: hostInfo.environment.family,
        distro: hostInfo.environment.distro?.prettyName || hostInfo.environment.family,
        arch: hostInfo.environment.arch,
        kernelRelease: hostInfo.environment.kernelRelease,
        flags: hostInfo.environment.flags,
        cgroups: hostInfo.cgroups,
        packageManagers: hostInfo.packageManagers.map(p => p.id),
        runtimes: hostInfo.runtimes
      } : null,
      recommended: recommended.ok ? {
        backend: recommended.backend,
        isolationLevel: recommended.isolationLevel,
        isolationLabel: recommended.isolationLabel,
        warnings: recommended.warnings
      } : null,
      backends: backendReports.map(b => ({
        id: b.id,
        name: b.name,
        isolationLevel: b.isolationLevel,
        isolationLabel: b.isolationLabel,
        available: b.available,
        usable: b.usable,
        requiresRoot: b.requiresRoot,
        supportsNetworkIsolation: b.supportsNetworkIsolation,
        supportsMountIsolation: b.supportsMountIsolation,
        supportsPidIsolation: b.supportsPidIsolation,
        supportsResourceLimits: b.supportsResourceLimits,
        reason: b.reason,
        guarantees: b.guarantees,
        limitations: b.limitations,
        warnings: b.warnings
      })),
      environments: envs,
      activeProcesses: activeProcs.length
    };
  }

  async function close() {
    running = false;
    for (const controller of [...activeExecControllers]) {
      try { controller.abort(); } catch {}
    }
    activeExecControllers.clear();
    for (const proc of store.listProcesses({ activeOnly: true })) {
      if (isPidAlive(proc.pid)) {
        killProcessGroup(proc.pid, 'SIGTERM');
      }
    }
    await store.audit('sandbox.shutdown', { outcome: 'ok', summary: 'Sandbox subsystem stopped cleanly.' }).catch(() => {});
  }

  return {
    home: sandboxHome,
    store,
    init,
    discover,
    status,
    getConfig,
    updateConfig,
    registerAdapter,
    removeAdapter,
    selectBackend,
    createEnvironment,
    listEnvironments,
    getEnvironment,
    updateEnvironment,
    removeEnvironment,
    exec,
    processes: refreshProcesses,
    readProcessLogs,
    stopProcess,
    files,
    installRuntime,
    diagnose,
    repair,
    audit: (opts) => store.readAudit(opts),
    close
  };
}
