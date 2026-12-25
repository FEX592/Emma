import { appendFile, chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SANDBOX_CONFIG,
  VALID_ISOLATION_FLOORS,
  VALID_NETWORK_MODES,
  buildRedactedAuditEntry,
  makeSandboxError,
  sanitizeSandboxLimits,
  validateEnvId
} from './constants.mjs';

async function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
  await chmod(filePath, 0o600).catch(() => {});
}

async function readJsonSafe(filePath, fallback) {
  try {
    const text = await readFile(filePath, 'utf8');
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function validateSandboxConfig(raw = {}, base = DEFAULT_SANDBOX_CONFIG) {
  const merged = {
    ...DEFAULT_SANDBOX_CONFIG,
    ...(base || {}),
    ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {})
  };
  const preferredBackend = String(merged.preferredBackend || 'auto').trim().toLowerCase() || 'auto';
  if (!/^[a-z0-9._-]{1,48}$/.test(preferredBackend)) {
    throw makeSandboxError('SANDBOX_CONFIG_INVALID', 'preferredBackend must be "auto" or a valid backend ID.');
  }
  const fallbackOrder = Array.isArray(merged.fallbackOrder)
    ? [...new Set(merged.fallbackOrder.map(x => String(x || '').trim().toLowerCase()).filter(x => /^[a-z0-9._-]{1,48}$/.test(x)))]
    : [...DEFAULT_SANDBOX_CONFIG.fallbackOrder];
  const defaultIsolationFloor = VALID_ISOLATION_FLOORS.has(merged.defaultIsolationFloor)
    ? merged.defaultIsolationFloor
    : DEFAULT_SANDBOX_CONFIG.defaultIsolationFloor;
  const defaultNetworkMode = VALID_NETWORK_MODES.has(merged.defaultNetworkMode)
    ? merged.defaultNetworkMode
    : DEFAULT_SANDBOX_CONFIG.defaultNetworkMode;
  const allowHostEnvKeys = Array.isArray(merged.allowHostEnvKeys)
    ? [...new Set(merged.allowHostEnvKeys.map(k => String(k || '').trim()).filter(k => /^[A-Z_][A-Z0-9_]{0,63}$/i.test(k)))]
    : [...DEFAULT_SANDBOX_CONFIG.allowHostEnvKeys];
  const defaultMounts = Array.isArray(merged.defaultMounts)
    ? merged.defaultMounts.slice(0, 32).filter(m => m && typeof m === 'object' && typeof m.source === 'string' && typeof m.target === 'string')
    : [];
  const customAdapters = Array.isArray(merged.customAdapters)
    ? merged.customAdapters.slice(0, 32).filter(a => a && typeof a === 'object' && typeof a.id === 'string' && typeof a.modulePath === 'string')
    : [];
  return {
    version: 1,
    preferredBackend,
    fallbackOrder: fallbackOrder.length ? fallbackOrder : [...DEFAULT_SANDBOX_CONFIG.fallbackOrder],
    allowWeakFallback: Boolean(merged.allowWeakFallback),
    defaultIsolationFloor,
    defaultNetworkMode,
    defaultLimits: sanitizeSandboxLimits(merged.defaultLimits, DEFAULT_SANDBOX_CONFIG.defaultLimits),
    defaultMounts,
    allowHostEnvKeys,
    autoRepair: merged.autoRepair !== false,
    auditMaxLines: Math.min(20_000, Math.max(100, Number.parseInt(String(merged.auditMaxLines || 2000), 10) || 2000)),
    customAdapters
  };
}

export class SandboxStore {
  constructor(home) {
    this.home = resolve(home);
    this.configFile = join(this.home, 'config.json');
    this.envsFile = join(this.home, 'environments.json');
    this.auditFile = join(this.home, 'audit.jsonl');
    this.workspacesDir = join(this.home, 'workspaces');
    this.runtimeDir = join(this.home, 'runtime');
    this.logsDir = join(this.runtimeDir, 'logs');
    this.procsFile = join(this.runtimeDir, 'processes.json');
    this.config = validateSandboxConfig(DEFAULT_SANDBOX_CONFIG);
    this.environments = new Map();
    this.processes = new Map();
    this.initialized = false;
  }

  async ensureDirs() {
    for (const dir of [this.home, this.workspacesDir, this.runtimeDir, this.logsDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
    }
  }

  async open() {
    await this.ensureDirs();
    const rawConfig = await readJsonSafe(this.configFile, null);
    if (rawConfig && typeof rawConfig === 'object') {
      this.config = validateSandboxConfig(rawConfig, DEFAULT_SANDBOX_CONFIG);
    } else {
      this.config = validateSandboxConfig(DEFAULT_SANDBOX_CONFIG);
      await writeJsonAtomic(this.configFile, this.config);
    }
    const rawEnvs = await readJsonSafe(this.envsFile, { environments: [] });
    this.environments.clear();
    if (Array.isArray(rawEnvs?.environments)) {
      for (const env of rawEnvs.environments) {
        if (!env || typeof env !== 'object' || !env.id) continue;
        try {
          const id = validateEnvId(env.id);
          this.environments.set(id, { ...env, id });
        } catch {}
      }
    }
    const rawProcs = await readJsonSafe(this.procsFile, { processes: [] });
    this.processes.clear();
    if (Array.isArray(rawProcs?.processes)) {
      for (const proc of rawProcs.processes) {
        if (proc && proc.id) this.processes.set(proc.id, proc);
      }
    }
    this.initialized = true;
    return this;
  }

  workspaceDirFor(envId) {
    const id = validateEnvId(envId);
    return join(this.workspacesDir, id);
  }

  processLogFile(procId) {
    const clean = String(procId || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!clean) throw makeSandboxError('SANDBOX_PROCESS_INVALID', 'Invalid process ID.');
    return join(this.logsDir, `${clean}.log`);
  }

  getConfig() {
    return structuredClone(this.config);
  }

  async saveConfig(patch = {}) {
    await this.ensureDirs();
    this.config = validateSandboxConfig(patch, this.config);
    await writeJsonAtomic(this.configFile, this.config);
    return this.getConfig();
  }

  listEnvironments() {
    return [...this.environments.values()]
      .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
      .map(e => structuredClone(e));
  }

  getEnvironment(id) {
    const found = this.environments.get(String(id || ''));
    return found ? structuredClone(found) : null;
  }

  async saveEnvironment(record) {
    await this.ensureDirs();
    const id = validateEnvId(record.id);
    const next = {
      ...record,
      id,
      updatedAt: new Date().toISOString()
    };
    this.environments.set(id, next);
    await writeJsonAtomic(this.envsFile, { version: 1, environments: [...this.environments.values()] });
    return structuredClone(next);
  }

  async deleteEnvironment(id, { preserveWorkspace = true } = {}) {
    const cleanId = validateEnvId(id);
    const existing = this.environments.get(cleanId);
    if (!existing) return { deleted: false, preservedWorkspace: false };
    this.environments.delete(cleanId);
    await writeJsonAtomic(this.envsFile, { version: 1, environments: [...this.environments.values()] });
    const wsPath = existing.workspace || this.workspaceDirFor(cleanId);
    let workspaceRemoved = false;
    if (!preserveWorkspace && wsPath && resolve(wsPath).startsWith(this.workspacesDir + '/')) {
      await rm(wsPath, { recursive: true, force: true }).catch(() => {});
      workspaceRemoved = true;
    }
    return { deleted: true, workspaceRemoved, preservedWorkspace: !workspaceRemoved, workspace: wsPath };
  }

  listProcesses({ envId = null, activeOnly = false } = {}) {
    let list = [...this.processes.values()];
    if (envId) list = list.filter(p => p.envId === envId);
    if (activeOnly) list = list.filter(p => p.status === 'running');
    return list
      .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
      .map(p => structuredClone(p));
  }

  getProcess(procId) {
    const found = this.processes.get(String(procId || ''));
    return found ? structuredClone(found) : null;
  }

  async saveProcess(record) {
    await this.ensureDirs();
    if (!record?.id) throw makeSandboxError('SANDBOX_PROCESS_INVALID', 'Process record requires an id.');
    this.processes.set(record.id, { ...record });
    // Retain up to 200 most recent finished processes to prevent unbounded metadata growth.
    const all = [...this.processes.values()];
    if (all.length > 250) {
      const running = all.filter(p => p.status === 'running');
      const finished = all
        .filter(p => p.status !== 'running')
        .sort((a, b) => String(b.endedAt || b.startedAt || '').localeCompare(String(a.endedAt || a.startedAt || '')))
        .slice(0, 200);
      this.processes = new Map([...running, ...finished].map(p => [p.id, p]));
    }
    await writeJsonAtomic(this.procsFile, { version: 1, processes: [...this.processes.values()] });
    return structuredClone(record);
  }

  async deleteProcess(procId) {
    const existed = this.processes.delete(String(procId || ''));
    if (existed) {
      await writeJsonAtomic(this.procsFile, { version: 1, processes: [...this.processes.values()] });
    }
    return existed;
  }

  async audit(action, meta = {}) {
    await this.ensureDirs();
    const entry = buildRedactedAuditEntry(action, meta);
    await appendFile(this.auditFile, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 }).catch(() => {});
    // Trim infrequently if log exceeds maxLines * 1.5
    const info = await stat(this.auditFile).catch(() => null);
    if (info && info.size > Math.max(256 * 1024, this.config.auditMaxLines * 400)) {
      const lines = (await readFile(this.auditFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
      if (lines.length > this.config.auditMaxLines) {
        const trimmed = lines.slice(-this.config.auditMaxLines).join('\n') + '\n';
        const tmp = `${this.auditFile}.${process.pid}.tmp`;
        await writeFile(tmp, trimmed, { encoding: 'utf8', mode: 0o600 });
        await rename(tmp, this.auditFile);
      }
    }
    return entry;
  }

  async readAudit({ limit = 50, envId = null } = {}) {
    const max = Math.min(500, Math.max(1, Number(limit) || 50));
    if (!existsSync(this.auditFile)) return [];
    const lines = (await readFile(this.auditFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const entries = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < max; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (envId && parsed.envId !== envId) continue;
        entries.push(parsed);
      } catch {}
    }
    return entries;
  }

  async integrityCheck() {
    const issues = [];
    for (const dir of [this.home, this.workspacesDir, this.runtimeDir, this.logsDir]) {
      const info = await stat(dir).catch(() => null);
      if (!info?.isDirectory()) issues.push({ code: 'SANDBOX_DIR_MISSING', path: dir });
    }
    const rawConfig = await readJsonSafe(this.configFile, null);
    if (!rawConfig || typeof rawConfig !== 'object') {
      issues.push({ code: 'SANDBOX_CONFIG_MISSING_OR_CORRUPT', path: this.configFile });
    }
    return { ok: issues.length === 0, issues };
  }
}
