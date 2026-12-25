import os from 'node:os';
import { resolve, sep } from 'node:path';
import { redact, sanitizeChildEnv } from '../server/lib/security.mjs';

export const SANDBOX_VERSION = '1.0.0';

/**
 * Honest isolation strength ranking.
 * Higher score = stronger boundary against host escape / lateral access.
 * PRoot and host-limited MUST never be ranked or labeled as equivalent to namespaces, containers, or VMs.
 */
export const ISOLATION_LEVELS = Object.freeze({
  strong: { rank: 5, label: 'Strong (VM / hardware isolation)' },
  container: { rank: 4, label: 'Container (kernel namespaces + dropped caps)' },
  namespace: { rank: 3, label: 'Namespace (unprivileged Linux namespaces)' },
  'userspace-emulation': { rank: 2, label: 'Userspace emulation (PRoot — NOT a security boundary)' },
  'process-limited': { rank: 1, label: 'Process-limited (shared host OS — weak isolation)' }
});

export const BACKEND_PRIORITY = Object.freeze([
  'vm',
  'podman',
  'docker',
  'bwrap',
  'namespaces',
  'proot',
  'host-limited'
]);

export const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: 120_000,
  maxTimeoutMs: 600_000,
  memoryMb: 1024,
  cpuTimeSec: 120,
  cpuCores: 0, // 0 = adaptive / unconstrained
  pidsMax: 128,
  fileSizeMb: 256,
  nofile: 1024,
  maxOutputBytes: 128 * 1024
});

export const DEFAULT_SANDBOX_CONFIG = Object.freeze({
  version: 1,
  preferredBackend: 'auto',
  fallbackOrder: [...BACKEND_PRIORITY],
  allowWeakFallback: true,
  defaultIsolationFloor: 'process-limited',
  defaultNetworkMode: 'none',
  defaultLimits: { ...DEFAULT_LIMITS },
  defaultMounts: [],
  allowHostEnvKeys: ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ', 'PREFIX', 'LD_LIBRARY_PATH'],
  autoRepair: true,
  auditMaxLines: 2000,
  customAdapters: []
});

export const VALID_NETWORK_MODES = new Set(['none', 'loopback', 'host', 'restricted']);
export const VALID_ISOLATION_FLOORS = new Set(Object.keys(ISOLATION_LEVELS));

export function expandUserPath(rawPath, homeDir = process.env.HOME || os.homedir() || '.') {
  const home = resolve(String(homeDir || '.'));
  const text = String(rawPath || '').trim();
  if (!text) return home;
  return resolve(
    text
      .replace(/^\$HOME(?=\/|$)/, home)
      .replace(/^~(?=\/|$)/, home)
  );
}

export function resolveSandboxHome(explicitHome = null, env = process.env) {
  if (explicitHome) return expandUserPath(explicitHome);
  if (env?.EMMA_SANDBOX_HOME) return expandUserPath(env.EMMA_SANDBOX_HOME);
  const emmaHome = env?.EMMA_HOME
    ? expandUserPath(env.EMMA_HOME)
    : resolve(process.env.HOME || os.homedir() || '.', '.emma');
  return resolve(emmaHome, 'sandbox');
}

export function isolationRank(level) {
  return ISOLATION_LEVELS[level]?.rank || 0;
}

export function isIsolationAtLeast(actualLevel, requiredLevel) {
  if (!requiredLevel) return true;
  return isolationRank(actualLevel) >= isolationRank(requiredLevel);
}

export function validateEnvId(rawId) {
  const id = String(rawId || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    const err = new Error('Sandbox environment ID must be 1–64 chars using letters, numbers, dots, hyphens, or underscores.');
    err.code = 'SANDBOX_ID_INVALID';
    throw err;
  }
  return id;
}

export function assertPathInside(baseDir, candidatePath) {
  const base = resolve(baseDir);
  const target = resolve(base, String(candidatePath || '.'));
  if (target !== base && !target.startsWith(base + sep)) {
    const err = new Error('Path escapes the sandbox workspace boundary.');
    err.code = 'SANDBOX_PATH_ESCAPE';
    throw err;
  }
  return { base, target };
}

export function sanitizeSandboxLimits(raw = {}, fallback = DEFAULT_LIMITS) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const base = { ...DEFAULT_LIMITS, ...(fallback || {}) };
  const clampInt = (val, def, min, max) => {
    if (val === undefined || val === null || val === '') return def;
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  };
  const clampNum = (val, def, min, max) => {
    if (val === undefined || val === null || val === '') return def;
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  };
  const maxTimeoutMs = clampInt(src.maxTimeoutMs, base.maxTimeoutMs, 1000, 3_600_000);
  return {
    timeoutMs: clampInt(src.timeoutMs, base.timeoutMs, 100, maxTimeoutMs),
    maxTimeoutMs,
    memoryMb: clampInt(src.memoryMb, base.memoryMb, 32, 524_288),
    cpuTimeSec: clampInt(src.cpuTimeSec, base.cpuTimeSec, 1, 86_400),
    cpuCores: clampNum(src.cpuCores, base.cpuCores, 0, 1024),
    pidsMax: clampInt(src.pidsMax, base.pidsMax, 4, 32_768),
    fileSizeMb: clampInt(src.fileSizeMb, base.fileSizeMb, 1, 1_048_576),
    nofile: clampInt(src.nofile, base.nofile, 64, 1_048_576),
    maxOutputBytes: clampInt(src.maxOutputBytes, base.maxOutputBytes, 1024, 8 * 1024 * 1024)
  };
}

export function buildRedactedAuditEntry(action, { envId = null, backend = null, outcome = 'ok', summary = '', details = {} } = {}) {
  const safeDetails = {};
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    for (const [k, v] of Object.entries(details)) {
      if (typeof v === 'string') safeDetails[k] = redact(v).slice(0, 500);
      else if (typeof v === 'number' || typeof v === 'boolean' || v === null) safeDetails[k] = v;
      else if (Array.isArray(v)) safeDetails[k] = v.slice(0, 20).map(item => typeof item === 'string' ? redact(item).slice(0, 200) : item);
      else if (v && typeof v === 'object') {
        try { safeDetails[k] = JSON.parse(redact(JSON.stringify(v)).slice(0, 800)); } catch { safeDetails[k] = '[object]'; }
      }
    }
  }
  return {
    at: new Date().toISOString(),
    action: String(action || 'sandbox.event').slice(0, 80),
    outcome: String(outcome || 'ok').slice(0, 32),
    ...(envId ? { envId: String(envId).slice(0, 64) } : {}),
    ...(backend ? { backend: String(backend).slice(0, 48) } : {}),
    ...(summary ? { summary: redact(String(summary)).slice(0, 400) } : {}),
    details: safeDetails
  };
}

export function makeSandboxError(code, message, details = {}) {
  const err = new Error(message);
  err.name = 'SandboxError';
  err.code = String(code || 'SANDBOX_ERROR');
  err.details = details;
  return err;
}

export function sanitizeBaseEnv(env = process.env, extra = {}, allowHostKeys = DEFAULT_SANDBOX_CONFIG.allowHostEnvKeys) {
  const safeHost = sanitizeChildEnv(env || {});
  const out = {};
  const allowSet = new Set((allowHostKeys || []).map(k => String(k).toUpperCase()));
  for (const [k, v] of Object.entries(safeHost)) {
    if (v === undefined || v === null) continue;
    if (allowSet.size === 0 || allowSet.has(k.toUpperCase())) {
      out[k] = String(v);
    }
  }
  if (!out.PATH) {
    out.PATH = safeHost.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  }
  // Apply caller-supplied overrides while still stripping known sensitive key names unless explicitly allowed in extra.
  const sanitizedExtra = sanitizeChildEnv(extra || {});
  for (const [k, v] of Object.entries(sanitizedExtra)) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}
