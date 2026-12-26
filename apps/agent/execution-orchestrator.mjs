import { spawn, execFile as cbExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { redact, sanitizeChildEnv } from '../server/lib/security.mjs';
import { PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS } from './outbound-guard.mjs';

const execFile = promisify(cbExecFile);

const DANGEROUS_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'IFS',
  'CDPATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PERL5OPT',
  'RUBYOPT'
]);

const SENSITIVE_ENV_KEY_RE = /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY|_AUTH_TOKEN|_ACCESS_KEY|_CREDENTIAL)$/i;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const AUTH_FILE_NAMES = new Set([
  'creds.json',
  'creds.json.bak'
]);
const AUTH_FILE_PREFIX_RE = /^(?:app-state-sync-(?:key|version)-|pre-key-|sender-key-|session-|lid-mapping-|device-list-|tctoken-)/i;

const DEFAULT_SPILL_DIR_NAME = 'emma-cmd-output';
const DEFAULT_BG_LOG_DIR_NAME = 'emma-bg-procs';
const MAX_TRACKED_BG_PROCS = 32;
const MAX_LIVE_BG_PROCS = 12;

export const DEFAULT_DISCOVERY_COMMANDS = Object.freeze([
  'node', 'npm', 'npx', 'python3', 'python', 'pip3', 'git', 'sh', 'bash',
  'curl', 'wget', 'jq', 'rg', 'grep', 'sed', 'awk', 'find', 'tar', 'gzip',
  'unzip', 'sqlite3', 'ffmpeg', 'ffprobe', 'magick', 'convert', 'docker',
  'ssh', 'rsync', 'openssl', 'make', 'gcc', 'rustc', 'cargo', 'go', 'gh'
]);

/**
 * Sanitize caller-supplied environment overrides for direct shell execution.
 * Strips secrets, dynamic loader hijack variables, and malformed keys.
 */
export function sanitizeCommandEnvOverrides(rawEnv = null) {
  const safe = {};
  const blocked = [];
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    return { env: safe, blocked };
  }
  for (const [key, rawVal] of Object.entries(rawEnv)) {
    const cleanKey = String(key || '').trim();
    if (!VALID_ENV_KEY_RE.test(cleanKey)) {
      blocked.push(cleanKey || '(empty)');
      continue;
    }
    const upper = cleanKey.toUpperCase();
    if (DANGEROUS_ENV_KEYS.has(upper) || SENSITIVE_ENV_KEY_RE.test(cleanKey)) {
      blocked.push(cleanKey);
      continue;
    }
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal === 'object') {
      blocked.push(cleanKey);
      continue;
    }
    const value = String(rawVal);
    if (value.includes('\u0000')) {
      blocked.push(cleanKey);
      continue;
    }
    safe[cleanKey] = value.slice(0, 8192);
  }
  return { env: safe, blocked };
}

/**
 * Returns true if a path targets Baileys authentication credentials or Signal key material.
 */
export function isProtectedAuthPath(targetPath, { authDirs = [] } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  const resolved = resolve(raw);
  const normalizedPosix = resolved.replace(/\\/g, '/').toLowerCase();
  const fileName = basename(resolved).toLowerCase();

  for (const dir of authDirs) {
    if (!dir) continue;
    const base = resolve(dir);
    if (resolved === base || resolved.startsWith(base + sep)) {
      return true;
    }
  }

  if (/(?:^|\/)auth\/baileys(?:\/|$)/i.test(normalizedPosix)) {
    return true;
  }
  if (/(?:^|\/)\.emma\/auth(?:\/|$)/i.test(normalizedPosix)) {
    return true;
  }
  if (AUTH_FILE_NAMES.has(fileName) && /(?:^|\/)(?:auth|baileys|whatsapp|session)(?:\/|$)/i.test(normalizedPosix)) {
    return true;
  }
  if (AUTH_FILE_PREFIX_RE.test(fileName) && /(?:^|\/)(?:auth|baileys)(?:\/|$)/i.test(normalizedPosix)) {
    return true;
  }
  return false;
}

/**
 * Throws AUTH_PATH_PROTECTED when a mutating file tool targets live WhatsApp auth state.
 */
export function assertNotProtectedAuthPath(targetPath, { authDirs = [], operation = 'write' } = {}) {
  if (isProtectedAuthPath(targetPath, { authDirs })) {
    const err = new Error(
      `Cannot ${operation} protected WhatsApp authentication/pairing path (${basename(String(targetPath))}). Pairing and credential persistence stay under the authorized pairing coordinator.`
    );
    err.code = 'AUTH_PATH_PROTECTED';
    throw err;
  }
}

/**
 * Ensures a requested command working directory stays strictly inside the authorized root directory.
 */
export function assertAuthorizedCwd(requestedCwd, workspaceRoot, { authDirs = [] } = {}) {
  const base = resolve(workspaceRoot);
  if (requestedCwd === undefined || requestedCwd === null || String(requestedCwd).trim() === '') {
    return base;
  }
  const raw = String(requestedCwd).trim();
  if (raw.includes('\u0000')) {
    const err = new Error('Working directory contains invalid null byte.');
    err.code = 'WORKSPACE_ACCESS_DENIED';
    throw err;
  }
  const target = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
  if (target !== base && !target.startsWith(base + sep)) {
    const err = new Error(`Working directory "${raw}" is outside the authorized directory.`);
    err.code = 'WORKSPACE_ACCESS_DENIED';
    throw err;
  }
  assertNotProtectedAuthPath(target, { authDirs, operation: 'enter' });
  return target;
}

const DIRECT_AUTH_CMD_RE = /(?:^|[\s"'`=:(/])(?:auth\/baileys|\.emma\/auth|creds\.json(?:\.bak)?|app-state-sync-(?:key|version)-[^\s"'`]*|pre-key-\d+[^\s"'`]*|sender-key-[^\s"'`]*)(?:$|[\s"'`/:;,)])/i;

/**
 * Blocks direct shell/argv invocations that target live WhatsApp pairing/authentication directories or credential files.
 * Normal commands (git, npm, node, python, grep, tests, builds, etc.) pass untouched.
 */
export function assertCommandRespectsBoundaries({ command = '', argv = null, cwd = null, authDirs = [] } = {}) {
  if (cwd) assertNotProtectedAuthPath(cwd, { authDirs, operation: 'enter' });
  const joined = Array.isArray(argv) ? argv.map(String).join(' ') : String(command || '');
  for (const dir of authDirs) {
    if (!dir) continue;
    const cleanDir = resolve(dir);
    if (cleanDir && joined.includes(cleanDir)) {
      const err = new Error('Shell commands cannot access the live WhatsApp authentication/pairing directory.');
      err.code = 'AUTH_PATH_PROTECTED';
      throw err;
    }
  }
  if (DIRECT_AUTH_CMD_RE.test(joined)) {
    const err = new Error('Shell commands cannot access or modify WhatsApp pairing/authentication files (auth/baileys, creds.json, Signal key files).');
    err.code = 'AUTH_PATH_PROTECTED';
    throw err;
  }
}

/**
 * Persist oversized command stdout/stderr into a private temp file (0o600) so no data is lost.
 */
export async function spillLargeOutput(fullText, { stream = 'stdout', taskId = 'cmd', baseDir = null } = {}) {
  try {
    const text = String(fullText || '');
    if (!text) return null;
    const dir = baseDir ? resolve(baseDir) : join(os.tmpdir(), DEFAULT_SPILL_DIR_NAME);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const safeTask = String(taskId || 'cmd').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 16) || 'cmd';
    const safeStream = stream === 'stderr' ? 'stderr' : 'stdout';
    const filePath = join(dir, `${safeTask}-${Date.now()}-${randomUUID().slice(0, 6)}.${safeStream}.log`);
    await writeFile(filePath, text, { encoding: 'utf8', mode: 0o600 });
    await chmod(filePath, 0o600).catch(() => {});
    return filePath;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Bounded manager for background shell processes launched via run_command(background=true).
 */
export class BackgroundProcessRegistry {
  constructor({ baseDir = null, maxLive = MAX_LIVE_BG_PROCS, maxTracked = MAX_TRACKED_BG_PROCS } = {}) {
    this.baseDir = baseDir ? resolve(baseDir) : join(os.tmpdir(), DEFAULT_BG_LOG_DIR_NAME);
    this.maxLive = maxLive;
    this.maxTracked = maxTracked;
    this.entries = new Map();
  }

  _prune() {
    while (this.entries.size > this.maxTracked) {
      let removableKey = null;
      for (const [id, rec] of this.entries.entries()) {
        if (!rec.running) {
          removableKey = id;
          break;
        }
      }
      if (!removableKey) break;
      this.entries.delete(removableKey);
    }
  }

  list({ includeExited = true } = {}) {
    const out = [];
    for (const rec of this.entries.values()) {
      if (rec.running && !isPidAlive(rec.pid)) {
        rec.running = false;
        rec.exitedAt = rec.exitedAt || new Date().toISOString();
      }
      if (!includeExited && !rec.running) continue;
      out.push(this._serialize(rec));
    }
    return out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  }

  _serialize(rec) {
    return {
      procId: rec.procId,
      pid: rec.pid,
      mode: rec.mode,
      label: rec.label,
      cwd: rec.cwd,
      running: Boolean(rec.running),
      exitCode: rec.exitCode,
      signal: rec.signal,
      logPath: rec.logPath,
      startedAt: rec.startedAt,
      exitedAt: rec.exitedAt || null,
      taskId: rec.taskId || null
    };
  }

  async start({ file, args = [], shell = false, cwd, env, label = '', taskId = null, stdinText = null }) {
    const liveCount = this.list({ includeExited: false }).length;
    if (liveCount >= this.maxLive) {
      const err = new Error(`Background process limit reached (${this.maxLive} running). Stop an existing process first.`);
      err.code = 'BG_PROCESS_LIMIT';
      throw err;
    }
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    const procId = `proc_${randomUUID().slice(0, 8)}`;
    const logPath = join(this.baseDir, `${procId}.log`);
    const outFd = openSync(logPath, 'a', 0o600);
    let child;
    try {
      const hasStdin = typeof stdinText === 'string';
      child = spawn(file, args, {
        cwd,
        env: sanitizeChildEnv(env || process.env),
        shell: Boolean(shell),
        detached: true,
        stdio: [hasStdin ? 'pipe' : 'ignore', outFd, outFd]
      });
      if (hasStdin && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(stdinText);
      }
    } finally {
      try { closeSync(outFd); } catch {}
    }

    const rec = {
      procId,
      pid: child.pid,
      mode: args.length && !shell ? 'argv' : 'shell',
      label: redact(String(label || file)).slice(0, 160),
      cwd,
      running: true,
      exitCode: null,
      signal: null,
      logPath,
      startedAt: new Date().toISOString(),
      exitedAt: null,
      taskId: taskId || null,
      child
    };
    this.entries.set(procId, rec);
    this._prune();

    child.once('error', () => {
      rec.running = false;
      rec.exitedAt = new Date().toISOString();
    });
    child.once('close', (exitCode, signal) => {
      rec.running = false;
      rec.exitCode = exitCode;
      rec.signal = signal;
      rec.exitedAt = new Date().toISOString();
    });
    child.unref?.();

    return {
      ok: true,
      background: true,
      ...this._serialize(rec)
    };
  }

  async logs(procId, { tailBytes = 16_384 } = {}) {
    const rec = this.entries.get(String(procId || '').trim());
    if (!rec) {
      const err = new Error(`Background process "${procId}" was not found.`);
      err.code = 'BG_PROCESS_NOT_FOUND';
      throw err;
    }
    const maxBytes = Math.max(512, Math.min(128 * 1024, Number(tailBytes) || 16_384));
    const info = await stat(rec.logPath).catch(() => null);
    let output = '';
    let truncated = false;
    if (info?.isFile() && info.size > 0) {
      const raw = await readFile(rec.logPath);
      if (raw.length > maxBytes) {
        output = raw.subarray(raw.length - maxBytes).toString('utf8');
        truncated = true;
      } else {
        output = raw.toString('utf8');
      }
    }
    if (rec.running && !isPidAlive(rec.pid)) {
      rec.running = false;
      rec.exitedAt = rec.exitedAt || new Date().toISOString();
    }
    return {
      ok: true,
      ...this._serialize(rec),
      output: redact(output),
      bytes: info?.size || 0,
      truncated
    };
  }

  async stop(procId, { signal = 'SIGTERM', graceMs = 600 } = {}) {
    const rec = this.entries.get(String(procId || '').trim());
    if (!rec) {
      const err = new Error(`Background process "${procId}" was not found.`);
      err.code = 'BG_PROCESS_NOT_FOUND';
      throw err;
    }
    if (!rec.running || !isPidAlive(rec.pid)) {
      rec.running = false;
      rec.exitedAt = rec.exitedAt || new Date().toISOString();
      return { ok: true, alreadyStopped: true, ...this._serialize(rec) };
    }
    const sig = ['SIGTERM', 'SIGKILL', 'SIGINT'].includes(String(signal).toUpperCase())
      ? String(signal).toUpperCase()
      : 'SIGTERM';
    try { process.kill(-rec.pid, sig); } catch {
      try { process.kill(rec.pid, sig); } catch {}
    }
    const deadline = Date.now() + Math.max(50, Math.min(5000, Number(graceMs) || 600));
    while (Date.now() < deadline && isPidAlive(rec.pid)) {
      await new Promise(r => setTimeout(r, 40));
    }
    if (isPidAlive(rec.pid) && sig !== 'SIGKILL') {
      try { process.kill(-rec.pid, 'SIGKILL'); } catch {
        try { process.kill(rec.pid, 'SIGKILL'); } catch {}
      }
      await new Promise(r => setTimeout(r, 60));
    }
    rec.running = isPidAlive(rec.pid);
    if (!rec.running) rec.exitedAt = new Date().toISOString();
    return { ok: true, stopped: !rec.running, ...this._serialize(rec) };
  }

  async stopAll() {
    const ids = [...this.entries.keys()];
    await Promise.allSettled(ids.map(id => this.stop(id, { graceMs: 250 })));
  }
}

/**
 * Inspect the installed gitplog/Baileys package metadata and doc/type entry paths
 * so EMMA can read exact API definitions on demand without inventing methods.
 */
export function inspectInstalledBaileysPackage(repoRoot = process.cwd()) {
  const candidates = ['gitplog', '@whiskeysockets/baileys'];
  for (const pkgName of candidates) {
    const pkgDir = join(resolve(repoRoot), 'node_modules', ...pkgName.split('/'));
    const pkgJsonPath = join(pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      const libDir = join(pkgDir, 'lib');
      const docs = [];
      if (existsSync(join(pkgDir, 'README.md'))) docs.push(join(pkgDir, 'README.md'));
      if (existsSync(join(libDir, 'index.d.ts'))) docs.push(join(libDir, 'index.d.ts'));
      let libModules = [];
      if (existsSync(libDir)) {
        libModules = readdirSync(libDir).filter(Boolean).sort().slice(0, 40);
      }
      const typeFiles = [];
      for (const subdir of ['Types', 'Socket']) {
        const subPath = join(libDir, subdir);
        if (!existsSync(subPath)) continue;
        try {
          for (const entry of readdirSync(subPath)) {
            if (entry.endsWith('.d.ts') || entry.endsWith('.js')) {
              typeFiles.push(`${subdir}/${entry}`);
            }
          }
        } catch {}
      }
      return {
        installed: true,
        name: pkg.name || pkgName,
        version: pkg.version || null,
        packageRoot: pkgDir,
        main: pkg.main || null,
        types: pkg.types || (existsSync(join(libDir, 'index.d.ts')) ? 'lib/index.d.ts' : null),
        docs,
        libModules,
        socketAndTypeFiles: typeFiles.sort().slice(0, 60)
      };
    } catch {
      return { installed: true, name: pkgName, packageRoot: pkgDir, readError: true };
    }
  }
  return { installed: false, name: null, packageRoot: null, docs: [], libModules: [] };
}

function findExecutableOnPath(cmd, pathEnv = process.env.PATH || '') {
  const dirs = String(pathEnv || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, cmd);
    try {
      const st = statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {}
  }
  return null;
}

function listDirSafe(dirPath, { onlyExt = null, limit = 40 } = {}) {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter(entry => {
        if (entry.name.startsWith('.')) return false;
        if (onlyExt && !entry.name.endsWith(onlyExt)) return false;
        return entry.isFile();
      })
      .map(entry => entry.name)
      .sort()
      .slice(0, limit);
  } catch {
    return [];
  }
}

/**
 * Dynamic, zero-side-effect capability discovery across shell utilities,
 * runtimes, project scripts, Baileys/gitplog APIs, skills, quick actions,
 * and registered tools.
 */
export async function discoverEnvironmentCapabilities({
  workspace = process.cwd(),
  repoRoot = process.cwd(),
  env = process.env,
  gateway = null,
  tools = [],
  quickActions = [],
  backgroundProcesses = [],
  commandsToProbe = DEFAULT_DISCOVERY_COMMANDS,
  includeRuntimeVersions = true
} = {}) {
  const pathEnv = String(env?.PATH || process.env.PATH || '');
  const availableCommands = {};
  const missingCommands = [];
  for (const cmd of commandsToProbe) {
    const resolvedBin = findExecutableOnPath(cmd, pathEnv);
    if (resolvedBin) availableCommands[cmd] = resolvedBin;
    else missingCommands.push(cmd);
  }

  const runtimes = {
    node: process.version,
    platform: process.platform,
    arch: process.arch
  };
  if (includeRuntimeVersions && availableCommands.python3) {
    try {
      const { stdout } = await execFile(availableCommands.python3, ['--version'], { timeout: 2000 });
      runtimes.python3 = String(stdout || '').trim() || null;
    } catch {}
  }
  if (includeRuntimeVersions && availableCommands.git) {
    try {
      const { stdout } = await execFile(availableCommands.git, ['--version'], { timeout: 2000 });
      runtimes.git = String(stdout || '').trim() || null;
    } catch {}
  }

  let packageScripts = {};
  try {
    const pkgRaw = JSON.parse(readFileSync(join(resolve(repoRoot), 'package.json'), 'utf8'));
    if (pkgRaw?.scripts && typeof pkgRaw.scripts === 'object') {
      packageScripts = pkgRaw.scripts;
    }
  } catch {}

  const baileysPackage = inspectInstalledBaileysPackage(repoRoot);
  const gatewayState = typeof gateway?.state === 'function' ? gateway.state() : { state: 'unavailable' };
  const liveSocketInfo = typeof gateway?.socketInfo === 'function'
    ? gateway.socketInfo()
    : null;
  const gatewayCapabilities = typeof gateway?.capabilities === 'function' && gatewayState?.state === 'paired'
    ? gateway.capabilities()
    : [];

  return {
    discoveredAt: new Date().toISOString(),
    workspace: resolve(workspace),
    repoRoot: resolve(repoRoot),
    runtimes,
    shell: {
      executionModes: ['argv (preferred, shell: false)', 'command (shell string)', 'background (managed process)'],
      availableCommands,
      availableCount: Object.keys(availableCommands).length,
      missingCommonCommands: missingCommands,
      discoveryNote: 'availableCommands probes common CLI tools only; any installed binary on PATH or absolute path can be run directly via run_command.'
    },
    project: {
      packageScripts,
      scripts: listDirSafe(join(resolve(repoRoot), 'scripts'), { limit: 40 }),
      skills: listDirSafe(join(resolve(repoRoot), 'skills'), { onlyExt: '.md', limit: 40 }),
      quickActionDocs: listDirSafe(join(resolve(repoRoot), 'quick-actions'), { onlyExt: '.md', limit: 40 }),
      socketDocs: listDirSafe(join(resolve(repoRoot), 'sockets', 'bailey'), { onlyExt: '.md', limit: 40 })
    },
    whatsapp: {
      state: gatewayState?.state || 'unavailable',
      registered: Boolean(gatewayState?.registered),
      package: baileysPackage,
      liveSocketInfo: liveSocketInfo || {
        availableMethodsCount: gatewayCapabilities.length,
        pairingBoundary: [...PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS].sort()
      }
    },
    registeredTools: Array.isArray(tools) ? tools.map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean) : [],
    quickActionsCount: Array.isArray(quickActions) ? quickActions.length : 0,
    backgroundProcessesCount: Array.isArray(backgroundProcesses) ? backgroundProcesses.length : 0,
    principle: 'Registered tools are convenience pathways, not limits: combine structured tools, direct shell (argv/command), Python, and raw Baileys socket methods freely within authorized boundaries.'
  };
}

/**
 * Lightweight deterministic execution-strategy advisor for unified orchestration.
 * Advisory only: never blocks or restricts EMMA from choosing a better authorized method.
 */
export function recommendExecutionStrategy({
  goal = '',
  availableTools = [],
  whatsappPaired = false
} = {}) {
  const text = String(goal || '').toLowerCase();
  const toolSet = new Set(Array.isArray(availableTools) ? availableTools : []);
  const strategies = [];

  if (/\b(?:pair|qr|relink|logout|auth\s*state|creds\.json)\b/.test(text)) {
    strategies.push({
      pathway: 'authorized_pairing_manager',
      tool: 'diagnose',
      reason: 'Pairing, QR/link codes, credentials, and logout remain strictly under the authorized pairing coordinator; diagnose first rather than calling raw socket lifecycle methods.'
    });
  }
  if (whatsappPaired && /\b(?:raw|stanza|iq|newsletter|channel|poll|reaction|whatsapp|baileys|gitplog|group|forward|pin|star)\b/.test(text) && toolSet.has('whatsapp_operation')) {
    strategies.push({
      pathway: 'whatsapp_gateway_or_raw_socket',
      tool: 'whatsapp_operation',
      reason: 'Use the existing authenticated gateway socket (convenience ops, socket_info, raw_send/raw_relay/raw_query/raw_node, or socketArgs=[...]) instead of creating a competing socket.'
    });
  }
  if (/\b(?:git|npm|node|python|build|test|compile|lint|install|process|service|curl|jq|ffmpeg|sqlite|script|cli|which|command|shell|diagnos)\b/.test(text) && toolSet.has('run_command')) {
    strategies.push({
      pathway: 'direct_shell',
      tool: 'run_command',
      reason: 'Use run_command with argv=[...] for safe native execution (or command for shell pipelines), cwd/env/stdin as needed, and background=true for long-running processes.'
    });
  }
  if (/\b(?:discover|what\s+tools|what\s+commands|installed|capabilities|unfamiliar|api|documentation|types)\b/.test(text)) {
    strategies.push({
      pathway: 'dynamic_discovery',
      tool: 'diagnose',
      reason: 'Inspect live runtimes, CLI binaries, package scripts, gitplog package docs/types, and socket capabilities via diagnose(scope="capabilities") or whatsapp_operation(operation="socket_info").'
    });
  }
  if (/\b(?:quick[\s_-]?action|\/[a-z0-9_-]+|trigger|automation|schedule|cron|remind)\b/.test(text)) {
    strategies.push({
      pathway: 'reusable_automation',
      tool: toolSet.has('manage_whatsapp_modules') ? 'manage_whatsapp_modules' : 'quick_action',
      reason: 'Prefer self-programmable WhatsApp event modules (manage_whatsapp_modules), quick actions, and schedules for repeatable event/time-driven workflows.'
    });
  }
  if (strategies.length === 0) {
    strategies.push({
      pathway: 'adaptive_combine',
      tool: toolSet.has('read_file') ? 'read_file' : (availableTools[0] || null),
      reason: 'Start with the smallest structured read/inspection tool, then switch to direct shell or raw socket methods when a structured wrapper is insufficient.'
    });
  }

  return {
    primary: strategies[0],
    alternatives: strategies.slice(1),
    principle: 'Select the cleanest combination of structured tools, direct shell, and raw Baileys socket methods; verify outcomes before concluding.'
  };
}

/**
 * Classify shell/socket/execution failures and return actionable adaptive recovery hints.
 */
export function classifyExecutionFailure({ tool = '', error = null, result = null } = {}) {
  const code = String(error?.code || result?.errorCode || result?.code || '').toUpperCase();
  const message = String(error?.message || result?.stderr || result?.error || result?.message || '');
  const exitCode = Number.isFinite(result?.exitCode) ? result.exitCode : null;

  if (code === 'AUTH_PATH_PROTECTED' || /pairing\/connection operation is restricted|pairing lifecycle/i.test(message)) {
    return {
      category: 'PAIRING_LIFECYCLE_RESTRICTED',
      retryable: false,
      strategy: 'Do not retry on raw socket or auth files. Use diagnose(scope="whatsapp") to inspect state or request the authorized pairing coordinator.'
    };
  }
  if (code === 'SOCKET_OWNERSHIP_CONFLICT') {
    return {
      category: 'SOCKET_OWNERSHIP_CONFLICT',
      retryable: false,
      strategy: 'Another active BaileysGateway already owns this auth directory. Reuse the existing authenticated instance instead of spawning a second socket.'
    };
  }
  if (code === 'ACCESS_DENIED' || code === 'EACCES' || code === 'EPERM' || /permission denied/i.test(message)) {
    return {
      category: 'PERMISSION_DENIED',
      retryable: false,
      strategy: 'Check actor authority or file permissions (ls -la). Do not repeat the same forbidden mutation unchanged.'
    };
  }
  if (exitCode === 127 || code === 'ENOENT' || /command not found|not recognized as/i.test(message)) {
    return {
      category: 'COMMAND_NOT_FOUND',
      retryable: true,
      strategy: 'Run diagnose(scope="capabilities") or inspect PATH with run_command(argv=["sh","-c","command -v <tool>"]) to discover an installed alternative.'
    };
  }
  if (/MODULE_NOT_FOUND|Cannot find module|No module named|ImportError/i.test(message)) {
    return {
      category: 'MISSING_DEPENDENCY',
      retryable: true,
      strategy: 'Verify the working directory (cwd), installed package list, or Python virtualenv before installing only what is missing and authorized.'
    };
  }
  if (result?.timedOut || code === 'ETIMEDOUT' || /timed? out/i.test(message)) {
    return {
      category: 'TIMEOUT',
      retryable: true,
      strategy: 'Narrow the command scope, use background=true for long-running processes, or increase timeoutMs intentionally.'
    };
  }
  if (code === 'WHATSAPP_OPERATION_UNSUPPORTED' || /not exposed on this socket/i.test(message)) {
    return {
      category: 'CAPABILITY_UNSUPPORTED',
      retryable: true,
      strategy: 'Call whatsapp_operation(operation="socket_info") to inspect live callable methods and read gitplog lib/index.d.ts for the exact method signature.'
    };
  }
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|rate-overlimit|429|503|502/i.test(message) || code === 'NETWORK_TIMEOUT') {
    return {
      category: 'TRANSIENT_NETWORK',
      retryable: true,
      strategy: 'Wait briefly and retry once with backoff or verify connectivity; avoid spamming external endpoints.'
    };
  }
  return {
    category: exitCode && exitCode !== 0 ? 'COMMAND_ERROR' : 'UNKNOWN',
    retryable: tool === 'run_command' || tool === 'run_python',
    strategy: 'Inspect stderr/error details and adapt the command arguments, path, or method before retrying.'
  };
}
