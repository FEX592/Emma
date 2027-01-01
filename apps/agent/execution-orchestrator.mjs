import { spawn, execFile as cbExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
export function assertCommandRespectsBoundaries({ command = '', argv = null, stdin = '', cwd = null, authDirs = [] } = {}) {
  if (cwd) assertNotProtectedAuthPath(cwd, { authDirs, operation: 'enter' });
  const parts = [Array.isArray(argv) ? argv.map(String).join(' ') : String(command || '')];
  if (typeof stdin === 'string' && stdin) parts.push(stdin);
  const joined = parts.join('\n');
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

function assertNoSymlinkInside(target, base) {
  const rel = relative(base, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
  let cursor = base;
  for (const seg of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      const err = new Error('BAILEYS_LIBRARY_SYMLINK_DENIED: Symlinked paths are not allowed.');
      err.code = 'WORKSPACE_SYMLINK_DENIED';
      throw err;
    }
  }
}

export function listInstalledBaileysFiles(repoRoot = process.cwd(), { query = '', limit = 400 } = {}) {
  const pkg = inspectInstalledBaileysPackage(repoRoot);
  if (!pkg.installed || !pkg.packageRoot) {
    return { installed: false, name: null, version: null, totalFiles: 0, truncated: false, files: [] };
  }
  const base = resolve(pkg.packageRoot);
  const q = String(query || '').trim().toLowerCase();
  const maxFiles = Math.max(1, Math.min(1000, Number(limit) || 400));
  const files = [];
  let totalFiles = 0;
  let truncated = false;

  const walk = (dir, prefix) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = join(dir, entry.name);
      let st;
      try { st = lstatSync(fullPath); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (st.isDirectory()) {
        walk(fullPath, relPath);
      } else if (st.isFile()) {
        totalFiles += 1;
        if (q && !relPath.toLowerCase().includes(q)) continue;
        if (files.length >= maxFiles) {
          truncated = true;
          continue;
        }
        files.push({
          path: relPath,
          size: st.size,
          ext: extname(entry.name).toLowerCase()
        });
      }
    }
  };

  walk(base, '');
  return {
    installed: true,
    name: pkg.name,
    version: pkg.version,
    main: pkg.main,
    types: pkg.types,
    totalFiles,
    truncated,
    files
  };
}

export function readInstalledBaileysFile(relPath, repoRoot = process.cwd(), { startLine = 1, endLine = 250 } = {}) {
  const pkg = inspectInstalledBaileysPackage(repoRoot);
  if (!pkg.installed || !pkg.packageRoot) {
    const err = new Error('BAILEYS_LIBRARY_NOT_FOUND: No installed gitplog/Baileys package was found.');
    err.code = 'RESOURCE_NOT_FOUND';
    throw err;
  }
  const requested = String(relPath || '').trim().replace(/^\/+/, '');
  if (!requested || requested.includes('\0')) {
    const err = new Error('INPUT_INVALID: A valid relative file path inside the Baileys package is required.');
    err.code = 'INPUT_INVALID';
    throw err;
  }
  const base = resolve(pkg.packageRoot);
  const target = resolve(base, requested);
  if (target !== base && !target.startsWith(base + sep)) {
    const err = new Error('RESOURCE_PATH_ESCAPE: Requested file is outside the installed Baileys package.');
    err.code = 'RESOURCE_PATH_ESCAPE';
    throw err;
  }
  let st;
  try {
    assertNoSymlinkInside(target, base);
    st = lstatSync(target);
  } catch (fsErr) {
    if (fsErr?.code === 'WORKSPACE_SYMLINK_DENIED') throw fsErr;
    const err = new Error(`RESOURCE_NOT_FOUND: "${requested}" was not found in ${pkg.name}.`);
    err.code = 'RESOURCE_NOT_FOUND';
    throw err;
  }
  if (!st.isFile()) {
    const err = new Error(`INPUT_INVALID: "${requested}" is not a file.`);
    err.code = 'INPUT_INVALID';
    throw err;
  }
  const maxBytes = 2 * 1024 * 1024;
  if (st.size > maxBytes) {
    const err = new Error(`INPUT_INVALID: "${requested}" exceeds the 2 MB viewer limit (${st.size} bytes).`);
    err.code = 'INPUT_INVALID';
    throw err;
  }
  const buf = readFileSync(target);
  if (buf.subarray(0, 4096).includes(0)) {
    const err = new Error(`INPUT_INVALID: "${requested}" appears to be a binary file and cannot be displayed as text.`);
    err.code = 'INPUT_INVALID';
    throw err;
  }
  const lines = buf.toString('utf8').split(/\r?\n/);
  const totalLines = lines.length;
  const safeStart = Math.max(1, Math.min(totalLines || 1, Number.parseInt(String(startLine), 10) || 1));
  const rawEnd = Number.parseInt(String(endLine), 10);
  const safeEnd = Math.max(safeStart, Math.min(totalLines || 1, Number.isFinite(rawEnd) ? rawEnd : safeStart + 249));
  const content = totalLines === 0 ? '' : lines.slice(safeStart - 1, Math.min(safeEnd, safeStart + 599)).join('\n');
  return {
    packageName: pkg.name,
    version: pkg.version,
    path: relative(base, target).split(sep).join('/'),
    size: st.size,
    startLine: safeStart,
    endLine: Math.min(totalLines, Math.min(safeEnd, safeStart + 599)),
    totalLines,
    truncated: Math.min(safeEnd, safeStart + 599) < totalLines,
    content
  };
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
 * Classify execution route category for shared verification and routing telemetry.
 */
export function resolveExecutionRoute(tool = '', args = {}) {
  const name = String(tool || '').trim().toLowerCase();
  if (name === 'run_command') return 'raw_shell';
  if (name === 'run_python') return 'raw_python';
  if (name === 'whatsapp_operation') {
    const op = String(args?.operation || '').trim().toLowerCase();
    if (['raw_send', 'raw_relay', 'raw_query', 'raw_node', 'baileys_exec'].includes(op) || Array.isArray(args?.socketArgs)) {
      return 'raw_baileys';
    }
    return 'structured_whatsapp';
  }
  return 'structured_tool';
}

/**
 * Shared execution verification envelope across structured tools, raw shell, raw python, and raw Baileys.
 * Explicitly distinguishes requested operation, accepted, executed, resulting state, and verified outcome.
 */
export function buildExecutionReceipt({
  tool = '',
  args = {},
  result = null,
  error = null,
  accepted = true,
  executed = undefined,
  verified = undefined,
  verificationMethod = null
} = {}) {
  const route = resolveExecutionRoute(tool, args);
  const opLabel = (() => {
    if (tool === 'whatsapp_operation') return `whatsapp_operation.${String(args?.operation || 'unknown')}`;
    if (tool === 'run_command') {
      const procAction = args?.processAction ? String(args.processAction).trim().toLowerCase() : 'run';
      if (procAction !== 'run') return `run_command.${procAction}`;
      if (Array.isArray(args?.argv) && args.argv.length) return `run_command(${args.argv[0]})`;
      return `run_command(${String(args?.command || '').trim().split(/\s+/)[0] || 'shell'})`;
    }
    if (tool === 'run_python') return 'run_python';
    if (args && typeof args === 'object' && typeof args.action === 'string' && args.action.trim()) {
      return `${tool}.${args.action.trim()}`;
    }
    return String(tool || 'unknown');
  })();

  if (error) {
    const errCode = String(error?.code || '').toUpperCase();
    const isRejected = ['MODEL_PROPOSAL_INVALID', 'MODEL_RESPONSE_INVALID', 'CAPABILITY_UNSUPPORTED', 'INPUT_INVALID', 'WORKSPACE_PATH_INVALID', 'COMMAND_INVALID', 'COMMAND_TIMEOUT_INVALID', 'WHATSAPP_OPERATION_UNSUPPORTED'].includes(errCode);
    const isBlocked = ['ACCESS_DENIED', 'AUTH_PATH_PROTECTED', 'WORKSPACE_ACCESS_DENIED', 'WORKSPACE_SYMLINK_DENIED', 'ACTION_RETHINK_BLOCKED', 'MEMORY_SECRET_DENIED', 'MEMORY_POISONING_BLOCKED', 'SOCKET_OWNERSHIP_CONFLICT'].includes(errCode);
    const actualAccepted = accepted && !isRejected && !isBlocked;
    const actualExecuted = executed !== undefined ? Boolean(executed) : (actualAccepted && !isBlocked && !isRejected && errCode !== 'COMMAND_EXECUTION_FAILED');
    return {
      requested: opLabel,
      route,
      accepted: actualAccepted,
      executed: actualExecuted,
      resultingState: isBlocked ? 'blocked' : isRejected ? 'rejected' : 'failed',
      verified: false,
      verificationMethod: verificationMethod || (isBlocked ? 'authorization_guard' : isRejected ? 'schema_validation' : 'error_caught'),
      errorCode: errCode || 'TOOL_ERROR'
    };
  }

  const res = result && typeof result === 'object' && !Array.isArray(result) ? result : null;

  // Shell / Python results
  if (tool === 'run_command' || tool === 'run_python') {
    if (res?.background === true) {
      return {
        requested: opLabel,
        route,
        accepted: true,
        executed: Boolean(res.pid || res.procId),
        resultingState: res.running ? 'accepted_only' : 'executed_unverified',
        verified: false,
        verificationMethod: 'background_spawn_only'
      };
    }
    if (res?.timedOut) {
      return {
        requested: opLabel,
        route,
        accepted: true,
        executed: true,
        resultingState: 'timed_out',
        verified: false,
        verificationMethod: 'timeout_signal'
      };
    }
    if ('exitCode' in (res || {})) {
      const okExit = res.exitCode === 0;
      return {
        requested: opLabel,
        route,
        accepted: true,
        executed: true,
        resultingState: okExit ? 'verified_success' : 'failed',
        verified: okExit,
        verificationMethod: okExit ? 'exit_code_zero' : 'exit_code_nonzero',
        exitCode: res.exitCode
      };
    }
    if (res?.ok === true) {
      return {
        requested: opLabel,
        route,
        accepted: true,
        executed: true,
        resultingState: 'verified_success',
        verified: true,
        verificationMethod: verificationMethod || 'process_registry_ack'
      };
    }
  }

  // Explicit verification metadata wins when already computed (e.g. read-back checks)
  const explicitVerified = res?.verification?.verified ?? res?.verified;
  if (explicitVerified === true) {
    return {
      requested: opLabel,
      route,
      accepted: true,
      executed: true,
      resultingState: 'verified_success',
      verified: true,
      verificationMethod: res?.verification?.checkedVia || verificationMethod || 'read_back'
    };
  }
  if (explicitVerified === false) {
    return {
      requested: opLabel,
      route,
      accepted: true,
      executed: true,
      resultingState: 'failed',
      verified: false,
      verificationMethod: res?.verification?.checkedVia || verificationMethod || 'read_back_mismatch'
    };
  }
  if (res?.ok === false || (typeof res?.error === 'string' && res.error)) {
    return {
      requested: opLabel,
      route,
      accepted: true,
      executed: executed !== undefined ? Boolean(executed) : true,
      resultingState: 'failed',
      verified: false,
      verificationMethod: verificationMethod || 'result_error_flag',
      errorCode: String(res.error || 'TOOL_FAILED').slice(0, 80)
    };
  }

  // WhatsApp outbound/socket operations: message key/id confirms gateway send ack, not final user receipt.
  if (tool === 'whatsapp_operation') {
    const hasMessageKey = Boolean(res?.messageId || res?.key?.id || res?.id);
    const hasResultData = res !== null && Object.keys(res).length > 0;
    const isReadOnlyOp = ['get_reading_priorities', 'list_events', 'read_chat_history', 'list_media', 'pull_media', 'socket_info', 'discover', 'list_groups', 'find_group', 'group_metadata', 'group_online', 'contact_lookup', 'profile_picture', 'fetch_status', 'privacy_settings', 'blocklist', 'poll_results', 'inspect_message', 'resolve_jid'].includes(String(args?.operation || '').trim());
    if (isReadOnlyOp) {
      return {
        requested: opLabel,
        route,
        accepted: true,
        executed: true,
        resultingState: hasResultData ? 'verified_success' : 'executed_unverified',
        verified: hasResultData ? true : 'unverified',
        verificationMethod: verificationMethod || 'structured_read'
      };
    }
    if (hasMessageKey || res?.sent === true || res?.saved === true) {
      return {
        requested: opLabel,
        route,
        accepted: true,
        executed: true,
        resultingState: 'executed_unverified',
        verified: 'unverified',
        verificationMethod: hasMessageKey ? 'gateway_message_ack' : 'gateway_ack'
      };
    }
    return {
      requested: opLabel,
      route,
      accepted: true,
      executed: true,
      resultingState: 'executed_unverified',
      verified: verified ?? 'unverified',
      verificationMethod: verificationMethod || (route === 'raw_baileys' ? 'raw_socket_return' : 'gateway_return')
    };
  }

  return {
    requested: opLabel,
    route,
    accepted: true,
    executed: executed !== undefined ? Boolean(executed) : true,
    resultingState: res ? 'verified_success' : 'executed_unverified',
    verified: verified !== undefined ? verified : (res ? true : 'unverified'),
    verificationMethod: verificationMethod || 'structured_result'
  };
}

/**
 * Attach a non-destructive executionReceipt to an object tool result without altering existing fields.
 */
export function attachExecutionReceipt(result, meta = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (result.executionReceipt) return result;
  return {
    ...result,
    executionReceipt: buildExecutionReceipt({ ...meta, result })
  };
}

/**
 * Task-aware deterministic execution-strategy advisor for unified orchestration.
 * Treats structured tools, raw shell (run_command / run_python), and raw Baileys
 * socket access as peer first-class capabilities available from initial task planning.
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

  const isPairingGoal = /\b(?:pair|qr|relink|logout|auth\s*state|creds\.json)\b/.test(text);
  const isComplexRepoInspection = /\b(?:repo(?:sitory)?|codebase|entire\s+project|across\s+(?:the\s+)?(?:files|repo|codebase)|search\s+all|audit\s+(?:the\s+)?(?:code|files|tools|repo)|grep|ripgrep|\brg\b|find\s+all|refactor|multi[- ]file|dependency\s+graph|git\s+(?:log|diff|blame|history|status))\b/.test(text);
  const isShellWorkflow = /\b(?:git|npm|node|python|build|test|compile|lint|install|process|service|curl|wget|jq|ffmpeg|ffprobe|sqlite|script|cli|which|command|shell|pipeline|awk|sed|tar|zip|unzip|docker|ssh|rsync|benchmark|parse|csv|json\s+transform|automate|debug)\b/.test(text);
  const isComplexBaileys = /\b(?:raw|stanza|iq|newsletter|channel|relay|query|sendnode|raw_send|raw_relay|raw_query|raw_node|baileys|gitplog|socket(?:args|_info)?|protocol|custom\s+message|album|interactive|nativeflow|carousel|vcard|ephemeral)\b/.test(text);
  const isSimpleWhatsApp = /\b(?:send|reply|react|mute|unmute|pin|unpin|star|group|contact|poll|forward|block|unblock|profile|status|whatsapp|chat\s+history|media|sticker|voice)\b/.test(text);
  const isDiscovery = /\b(?:discover|what\s+tools|what\s+commands|installed|capabilities|unfamiliar|api|documentation|types)\b/.test(text);
  const isAutomation = /\b(?:quick[\s_-]?action|\/[a-z0-9_-]+|trigger|automation|schedule|cron|remind|event\s+module)\b/.test(text);
  const isSimpleFileRead = /\b(?:read|show|view|open|check)\s+(?:the\s+)?file\b/.test(text) && !isComplexRepoInspection;
  const isSimpleWrite = /\b(?:write|create|save)\s+(?:a\s+)?file\b/.test(text) && !isShellWorkflow;

  const hasShell = toolSet.has('run_command') || toolSet.has('run_python');
  const hasWhatsApp = toolSet.has('whatsapp_operation');

  if (isPairingGoal) {
    strategies.push({
      pathway: 'authorized_pairing_manager',
      tool: toolSet.has('diagnose') ? 'diagnose' : (availableTools[0] || null),
      route: 'coordinator',
      reason: 'Pairing, QR/link codes, credentials, and logout remain strictly under the authorized pairing coordinator; diagnose first rather than calling raw socket lifecycle methods.'
    });
  }
  if (whatsappPaired && isComplexBaileys && hasWhatsApp) {
    strategies.push({
      pathway: 'whatsapp_gateway_or_raw_socket',
      tool: 'whatsapp_operation',
      route: 'raw_baileys',
      reason: 'Complex/protocol-level WhatsApp work benefits from direct raw Baileys socket access on the existing authenticated socket (socket_info, raw_send/raw_relay/raw_query/raw_node, or exact live method with socketArgs=[...]).'
    });
  }
  if ((isComplexRepoInspection || isShellWorkflow) && hasShell) {
    strategies.push({
      pathway: 'direct_shell',
      tool: toolSet.has('run_command') ? 'run_command' : 'run_python',
      route: 'raw_shell',
      reason: isComplexRepoInspection
        ? 'Broad codebase/repository inspection is fastest and most reliable via raw shell composition (argv/command with rg/grep/find/git) rather than many sequential read_file calls.'
        : 'Multi-step workflows, builds, tests, scripting, and command composition are first-class via run_command (argv=[...] or shell pipeline) and run_python; mix freely with structured tools as needed.'
    });
  }
  if (isAutomation) {
    strategies.push({
      pathway: 'reusable_automation',
      tool: toolSet.has('manage_whatsapp_modules') ? 'manage_whatsapp_modules' : (toolSet.has('quick_action') ? 'quick_action' : (availableTools[0] || null)),
      route: 'structured_tool',
      reason: 'Prefer self-programmable WhatsApp event modules (manage_whatsapp_modules), quick actions, and schedules for repeatable event/time-driven workflows.'
    });
  }
  if (whatsappPaired && isSimpleWhatsApp && !isComplexBaileys && hasWhatsApp) {
    strategies.push({
      pathway: 'structured_whatsapp',
      tool: 'whatsapp_operation',
      route: 'structured_whatsapp',
      reason: 'Simple WhatsApp actions map cleanly and precisely to structured whatsapp_operation convenience ops (send_text, react, list_groups, group_update, read_chat_history, pull_media) with built-in verification.'
    });
  }
  if (isDiscovery && toolSet.has('diagnose')) {
    strategies.push({
      pathway: 'dynamic_discovery',
      tool: 'diagnose',
      route: 'structured_tool',
      reason: 'Inspect live runtimes, CLI binaries, package scripts, gitplog package docs/types, and socket capabilities via diagnose(scope="capabilities") or whatsapp_operation(operation="socket_info").'
    });
  }
  if ((isSimpleFileRead && toolSet.has('read_file')) || (isSimpleWrite && toolSet.has('write_file'))) {
    strategies.push({
      pathway: 'structured_file_io',
      tool: isSimpleWrite && toolSet.has('write_file') ? 'write_file' : 'read_file',
      route: 'structured_tool',
      reason: 'Single-file read/write is lowest-overhead via read_file/write_file; switch to run_command/run_python if bulk edits, searches, or transformations are needed.'
    });
  }
  if (strategies.length === 0) {
    strategies.push({
      pathway: 'adaptive_combine',
      tool: hasShell ? 'run_command' : (toolSet.has('read_file') ? 'read_file' : (availableTools[0] || null)),
      route: hasShell ? 'hybrid' : 'structured_tool',
      reason: 'Evaluate each subtask independently: use structured tools for exact single-purpose actions, raw shell/python for inspection, scripts, and multi-step composition, and raw Baileys for protocol-level WhatsApp operations.'
    });
  }

  const distinctRoutes = new Set(strategies.map(s => s.route).filter(Boolean));
  const executionMode = distinctRoutes.size > 1
    ? 'hybrid'
    : (strategies[0]?.route || 'structured_tool');

  return {
    executionMode,
    canMixRoutes: true,
    factors: {
      complexity: (isComplexRepoInspection || isShellWorkflow || isComplexBaileys || distinctRoutes.size > 1) ? 'high' : 'low',
      needsComposition: Boolean(isComplexRepoInspection || isShellWorkflow),
      needsProtocolFlexibility: Boolean(isComplexBaileys),
      touchesPairingBoundary: Boolean(isPairingGoal),
      whatsappPaired: Boolean(whatsappPaired)
    },
    primary: strategies[0],
    alternatives: strategies.slice(1),
    principle: 'Select structured tools, raw shell/Python, or raw Baileys per subtask based on fit, precision, overhead, and verification needs. Raw execution is a first-class option from step 1.'
  };
}

/**
 * Compact, model-independent routing directive for initial task planning prompts.
 */
export function buildExecutionRoutingGuidance({ goal = '', availableTools = [], whatsappPaired = false } = {}) {
  const toolSet = new Set(Array.isArray(availableTools) ? availableTools : []);
  if (toolSet.size === 0) return '';
  const strategy = recommendExecutionStrategy({ goal, availableTools, whatsappPaired });
  const altText = strategy.alternatives.slice(0, 2).map(a => `${a.tool || a.pathway} (${a.route})`).join(', ');
  const rawRoutes = [
    toolSet.has('run_command') ? 'run_command (argv/shell/bg)' : '',
    toolSet.has('run_python') ? 'run_python (scripting/data)' : '',
    toolSet.has('whatsapp_operation') ? `whatsapp_operation (structured + raw Baileys${whatsappPaired ? '' : ' when paired'})` : ''
  ].filter(Boolean);
  return `Execution routing (${strategy.executionMode}): primary=${strategy.primary.tool || strategy.primary.pathway} (${strategy.primary.route}) — ${strategy.primary.reason}${altText ? ` | co-routes: ${altText}` : ''}${rawRoutes.length ? ` | first-class raw: ${rawRoutes.join('; ')}` : ''} Mix structured tools and raw execution per subtask; verify resulting state before reporting success.`;
}

const TOOL_ROUTING_METADATA = Object.freeze({
  list_files: { bestFor: 'Quick single/recursive directory listing inside workspace', avoidWhen: 'Broad content search or repo-wide filtering (prefer run_command with rg/grep/find)', alt: 'run_command' },
  read_file: { bestFor: 'Reading one known UTF-8 file or exact line slice', avoidWhen: 'Searching/aggregating across many files (prefer run_command)', alt: 'run_command' },
  write_file: { bestFor: 'Creating or replacing one UTF-8 file inside workspace', avoidWhen: 'Surgical multi-file edits or scripted transforms (prefer run_command/run_python)', alt: 'run_command, run_python' },
  run_command: { bestFor: 'Repo inspection, multi-step workflows, git/npm/builds/tests, CLI pipelines, background processes', avoidWhen: 'Simple WhatsApp actions or touching auth/pairing paths', alt: 'run_python, read_file, write_file' },
  run_python: { bestFor: 'Data parsing, calculations, structured transforms, complex scripting', avoidWhen: 'Simple shell pipelines or WhatsApp protocol calls', alt: 'run_command' },
  whatsapp_operation: { bestFor: 'All WhatsApp ops: convenience ops (simple) + raw Baileys socket/stanza methods (complex)', avoidWhen: 'Pairing/auth/logout/ws/ev lifecycle changes (blocked)', alt: 'manage_whatsapp_modules, quick_action, diagnose' },
  diagnose: { bestFor: 'Inspecting system/whatsapp/provider/capabilities/sandbox/resources/recent_failures', avoidWhen: 'Normal file inspection', alt: 'run_command, whatsapp_operation(socket_info)' },
  repair: { bestFor: 'Safe targeted runtime repairs (verify afterward)', avoidWhen: 'Code edits or unverified guessing', alt: 'diagnose, run_command' },
  manage_tasks: { bestFor: 'Plans, steps, TODOs, outbound ledger, pausing/steering/listing tasks', avoidWhen: 'Consecutive meta-only turns with no real work', alt: 'direct tool execution' },
  manage_whatsapp_modules: { bestFor: 'Persistent JS/ESM WhatsApp event listeners/automations on live ctx.sock', avoidWhen: 'One-off sends or regular workspace file edits', alt: 'whatsapp_operation, read_file, write_file' },
  quick_action: { bestFor: 'Reusable parameterized /command workflows', avoidWhen: 'Ad-hoc shell/code tasks', alt: 'run_command, whatsapp_operation' },
  load_skill: { bestFor: 'Reading markdown docs (index_tools.md, skills/..., sockets/..., quick-actions/...)', avoidWhen: 'Callable tool names (call tools directly)', alt: 'direct tool call' }
});

/**
 * Concise, non-redundant routing catalog for currently authorized tools.
 */
export function buildToolGuidanceCatalog(tools = []) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const lines = [];
  for (const t of tools) {
    const name = typeof t === 'string' ? t : t?.name;
    if (!name || !TOOL_ROUTING_METADATA[name]) continue;
    const meta = TOOL_ROUTING_METADATA[name];
    lines.push(`- ${name}: use for ${meta.bestFor}; avoid when ${meta.avoidWhen}; alt: ${meta.alt}.`);
  }
  return lines.join('\n');
}

/**
 * Classify model-generation, schema, policy, shell, socket, and external execution failures
 * and return actionable adaptive recovery hints.
 */
export function classifyExecutionFailure({ tool = '', error = null, result = null } = {}) {
  const code = String(error?.code || result?.errorCode || result?.error || result?.code || '').toUpperCase();
  const message = String(error?.message || result?.stderr || result?.error || result?.message || '');
  const exitCode = Number.isFinite(result?.exitCode) ? result.exitCode : null;

  if (code === 'MODEL_RESPONSE_INVALID' || /malformed json|invalid or non-tool entry|non-object tool input/i.test(message)) {
    return {
      category: 'MALFORMED_TOOL_CALL',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Model emitted malformed JSON or an incomplete tool-call structure. Fix the syntax/envelope to match the schema, or use a simpler direct execution interface (e.g. run_command or plain text).'
    };
  }
  if (code === 'UNEXPECTED_ARGUMENTS' || /unexpected argument/i.test(message)) {
    return {
      category: 'UNEXPECTED_ARGUMENTS',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'Remove unrecognized parameter keys and submit only documented schema properties (or switch to run_command/raw Baileys socketArgs if you need lower-level flexibility).'
    };
  }
  if (code === 'MODEL_PROPOSAL_INVALID' || code === 'INPUT_INVALID' || code === 'COMMAND_INVALID' || code === 'COMMAND_TIMEOUT_INVALID' || code === 'WORKSPACE_PATH_INVALID') {
    return {
      category: 'INVALID_ARGUMENTS',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Compare your arguments against the tool schema (missing required fields, wrong types, or invalid enum/range). Correct the specific fields before retrying; do not resubmit unchanged.'
    };
  }
  if (code === 'BAILEYS_CODE_SYNTAX_ERROR' || /BAILEYS_CODE_SYNTAX_ERROR/i.test(message)) {
    return {
      category: 'BAILEYS_CODE_SYNTAX_ERROR',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Fix the JS syntax in baileys_exec (no ES import/export, no markdown fences). Use pre-bound sock, baileys, proto, helpers, ctx, console, Buffer and return your value.'
    };
  }
  if (code === 'BAILEYS_CODE_ERROR' || /BAILEYS_CODE_RUNTIME_ERROR/i.test(message)) {
    return {
      category: 'BAILEYS_CODE_RUNTIME_ERROR',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Read the returned logs/hint/suggestions from the failed baileys_exec call, then inspect the local Baileys source in node_modules/gitplog/lib/index.d.ts or lib/Socket/* via raw shell before retrying raw sock code.'
    };
  }
  if (code === 'WHATSAPP_JID_INVALID') {
    return {
      category: 'WHATSAPP_JID_INVALID',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Pass a full JID (@s.whatsapp.net, @g.us, @newsletter, @lid, status@broadcast); normalize digits to `<digits>@s.whatsapp.net` or use jidNormalizedUser(jid).'
    };
  }
  if (code === 'WHATSAPP_NOT_PAIRED') {
    return {
      category: 'WHATSAPP_NOT_PAIRED',
      errorOrigin: 'runtime',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'WhatsApp socket is disconnected. Do not retry socket calls; report the disconnected state clearly.'
    };
  }
  if (code === 'OUTBOUND_LEAK_BLOCKED') {
    return {
      category: 'OUTBOUND_LEAK_BLOCKED',
      errorOrigin: 'policy',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'Remove internal tokens, paths, secrets, or stack traces from the outgoing text/caption before retrying.'
    };
  }
  if (code === 'PAIRING_LIFECYCLE_BLOCKED' || code === 'SOCKET_MUTATION_BLOCKED' || code === 'SAFETY_CODE_BLOCKED') {
    return {
      category: 'PAIRING_LIFECYCLE_RESTRICTED',
      errorOrigin: 'policy',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Do not access sock.ev/ws/auth/lifecycle or host OS modules inside baileys_exec. Use raw shell for OS work and manage_whatsapp_modules for event listeners.'
    };
  }
  if (code === 'AUTH_PATH_PROTECTED' || /pairing\/connection operation is restricted|pairing lifecycle/i.test(message)) {
    return {
      category: 'PAIRING_LIFECYCLE_RESTRICTED',
      errorOrigin: 'policy',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'Do not retry on raw socket or auth files. Use diagnose(scope="whatsapp") to inspect state or request the authorized pairing coordinator.'
    };
  }
  if (code === 'SOCKET_OWNERSHIP_CONFLICT') {
    return {
      category: 'SOCKET_OWNERSHIP_CONFLICT',
      errorOrigin: 'runtime',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'Another active BaileysGateway already owns this auth directory. Reuse the existing authenticated instance instead of spawning a second socket.'
    };
  }
  if (code === 'ACCESS_DENIED' || code === 'EACCES' || code === 'EPERM' || code === 'WORKSPACE_ACCESS_DENIED' || code === 'WORKSPACE_SYMLINK_DENIED' || /permission denied/i.test(message)) {
    return {
      category: 'PERMISSION_DENIED',
      errorOrigin: 'policy',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'Check actor authority, workspace boundaries, or file permissions. Do not repeat the same forbidden action unchanged.'
    };
  }
  if (/not-authorized|forbidden|\b403\b/i.test(message) && String(tool).toLowerCase().includes('whatsapp')) {
    return {
      category: 'WHATSAPP_NOT_AUTHORIZED',
      errorOrigin: 'external',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: false,
      strategy: 'WhatsApp rejected this action (admin rights required or privacy settings block it). Report clearly instead of retrying.'
    };
  }
  if (/item-not-found|\b404\b/i.test(message) && String(tool).toLowerCase().includes('whatsapp')) {
    return {
      category: 'WHATSAPP_ITEM_NOT_FOUND',
      errorOrigin: 'external',
      retryable: false,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Verify the JID, group invite code, or message ID exists before trying again.'
    };
  }
  if (code === 'WHATSAPP_OPERATION_UNSUPPORTED' || /not exposed on this socket/i.test(message)) {
    return {
      category: 'CAPABILITY_UNSUPPORTED',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Call whatsapp_operation(operation="socket_info") or helpers.listCallableMethods() to inspect live callable methods and read node_modules/gitplog/lib/index.d.ts for the exact method signature.'
    };
  }
  if (code === 'CAPABILITY_UNSUPPORTED') {
    return {
      category: 'UNSUPPORTED_TOOL',
      errorOrigin: 'model',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Inspect allowed tool names and switch to a supported tool, raw shell (run_command/run_python), or raw Baileys socket method.'
    };
  }
  if (exitCode === 127 || code === 'ENOENT' || /command not found|not recognized as/i.test(message)) {
    return {
      category: 'COMMAND_NOT_FOUND',
      errorOrigin: 'runtime',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Run diagnose(scope="capabilities") or inspect PATH with run_command(argv=["sh","-c","command -v <tool>"]) to discover an installed alternative.'
    };
  }
  if (/MODULE_NOT_FOUND|Cannot find module|No module named|ImportError/i.test(message)) {
    return {
      category: 'MISSING_DEPENDENCY',
      errorOrigin: 'runtime',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Verify the working directory (cwd), installed package list, or Python virtualenv before installing only what is missing and authorized.'
    };
  }
  if (result?.timedOut || code === 'ETIMEDOUT' || /timed? out/i.test(message)) {
    return {
      category: 'TIMEOUT',
      errorOrigin: 'runtime',
      retryable: true,
      allowIdenticalRetry: false,
      considerAlternativeRoute: true,
      strategy: 'Narrow the command scope, use background=true for long-running processes, or increase timeoutMs intentionally.'
    };
  }
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|rate-overlimit|429|503|502/i.test(message) || code === 'NETWORK_TIMEOUT' || code === 'WHATSAPP_RATE_LIMITED' || code === 'WHATSAPP_CONNECTION_CLOSED') {
    return {
      category: 'TRANSIENT_NETWORK',
      errorOrigin: 'external',
      retryable: true,
      allowIdenticalRetry: true,
      considerAlternativeRoute: false,
      strategy: 'Wait briefly and retry once with backoff or verify connectivity; avoid spamming external endpoints.'
    };
  }
  return {
    category: exitCode && exitCode !== 0 ? 'COMMAND_ERROR' : 'UNKNOWN',
    errorOrigin: 'runtime',
    retryable: tool === 'run_command' || tool === 'run_python',
    allowIdenticalRetry: false,
    considerAlternativeRoute: exitCode !== 0 && (tool === 'run_command' || tool === 'run_python' || tool === 'whatsapp_operation'),
    strategy: 'Inspect stderr/error details and adapt the command arguments, path, or execution method before retrying.'
  };
}

/**
 * Pure conflict detector for concurrent tool_calls batches and active sibling tasks.
 * Separates safe parallel work (wave 0) from mutations that target the same file,
 * WhatsApp module, or outbound recipient so they serialize cleanly without races.
 */
export function detectParallelConflicts(calls = [], siblingStates = []) {
  const list = Array.isArray(calls) ? calls : [];
  const conflicts = [];
  const readOnlyIndices = [];
  const parallelWaveIndices = [];
  const serializedWaveIndices = [];
  const seenWriteTargets = new Map();
  const seenOutboundTargets = new Map();

  const normalizeTargetKey = (raw) => String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();

  const classifyCallResource = (call) => {
    const tool = String(call?.tool || call?.name || '').trim().toLowerCase();
    const args = call?.arguments || call?.effectiveArgs || {};
    if (tool === 'write_file') {
      const p = normalizeTargetKey(args.path);
      return { kind: 'file_write', key: p ? `file:${p}` : null, label: args.path || 'file' };
    }
    if (tool === 'manage_whatsapp_modules') {
      const act = String(args.action || '').trim().toLowerCase();
      if (['create', 'update', 'write_file', 'delete_file', 'start', 'stop', 'reload', 'enable', 'disable', 'delete'].includes(act)) {
        const mod = normalizeTargetKey(args.id || args.name || args.path);
        return { kind: 'module_mutate', key: mod ? `module:${mod}` : null, label: `${act}:${args.id || args.name || args.path || 'module'}` };
      }
      return { kind: 'read', key: null, label: tool };
    }
    if (tool === 'whatsapp_operation') {
      const op = String(args.operation || '').trim().toLowerCase();
      if (['send_text', 'send_media', 'send_file', 'edit_message', 'delete_message', 'forward_message', 'react', 'send_poll', 'send_location', 'send_vcard', 'send_event', 'send_interactive', 'raw_send', 'raw_relay', 'group_update', 'group_participants'].includes(op)) {
        const jid = normalizeTargetKey(args.jid || args.target || args.targetJid || args.groupJid);
        return { kind: 'wa_mutate', key: jid ? `wa:${op}:${jid}` : `wa:${op}`, label: `${op}${jid ? `(${jid})` : ''}` };
      }
      return { kind: 'read', key: null, label: op || tool };
    }
    if (tool === 'read_file' || tool === 'list_files' || tool === 'search_memory' || tool === 'search_episodes' || tool === 'diagnose' || tool === 'load_skill') {
      return { kind: 'read', key: null, label: tool };
    }
    return { kind: 'other', key: null, label: tool };
  };

  for (let i = 0; i < list.length; i += 1) {
    const info = classifyCallResource(list[i]);
    if (info.kind === 'read') {
      readOnlyIndices.push(i);
      parallelWaveIndices.push(i);
      continue;
    }
    if (info.key) {
      if (info.kind === 'wa_mutate') {
        if (seenOutboundTargets.has(info.key)) {
          const firstIdx = seenOutboundTargets.get(info.key);
          conflicts.push({ type: 'duplicate_wa_mutation', key: info.key, indices: [firstIdx, i], label: info.label });
          serializedWaveIndices.push(i);
          continue;
        }
        seenOutboundTargets.set(info.key, i);
      } else {
        if (seenWriteTargets.has(info.key)) {
          const firstIdx = seenWriteTargets.get(info.key);
          conflicts.push({ type: 'shared_write_target', key: info.key, indices: [firstIdx, i], label: info.label });
          serializedWaveIndices.push(i);
          continue;
        }
        seenWriteTargets.set(info.key, i);
      }
    }
    parallelWaveIndices.push(i);
  }

  // Also detect cross-task overlap with active sibling inFlight tools (advisory for multitasking awareness).
  const siblingConflicts = [];
  if (Array.isArray(siblingStates) && siblingStates.length > 0) {
    const activeWriteKeys = new Set(seenWriteTargets.keys());
    const activeWaKeys = new Set(seenOutboundTargets.keys());
    for (const sib of siblingStates) {
      const inFlight = Array.isArray(sib?.inFlightTools)
        ? sib.inFlightTools
        : (Array.isArray(sib?.inFlight) ? sib.inFlight : []);
      for (const entry of inFlight) {
        const text = String(entry || '').toLowerCase();
        for (const key of activeWriteKeys) {
          const needle = key.replace(/^(?:file|module):/, '');
          if (needle && text.includes(needle)) {
            siblingConflicts.push({ type: 'sibling_resource_overlap', siblingRef: sib.ref || 'sibling', resource: key });
          }
        }
        for (const key of activeWaKeys) {
          const parts = key.split(':');
          const op = parts[1] || '';
          const jid = parts.slice(2).join(':');
          if (op && text.includes(op) && (!jid || text.includes(jid))) {
            siblingConflicts.push({ type: 'sibling_wa_overlap', siblingRef: sib.ref || 'sibling', resource: key });
          }
        }
      }
    }
  }

  return {
    hasConflicts: conflicts.length > 0 || siblingConflicts.length > 0,
    safeToRunAllInParallel: serializedWaveIndices.length === 0,
    conflicts,
    siblingConflicts,
    readOnlyIndices,
    parallelWaveIndices,
    serializedWaveIndices
  };
}

const OVERLAP_STOP_WORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'is', 'it', 'that', 'this',
  'me', 'my', 'you', 'your', 'can', 'could', 'would', 'will', 'please', 'pls', 'hey', 'emma',
  'just', 'now', 'do', 'be', 'at', 'with', 'from', 'are', 'was', 'were', 'been', 'has', 'have',
  'had', 'not', 'but', 'as', 'if', 'so', 'about', 'what', 'when', 'where', 'how', 'who', 'why',
  'up', 'out', 'all', 'also', 'too', 'still', 'right', 'there', 'here', 'them', 'they', 'their',
  'he', 'she', 'him', 'her', 'his', 'we', 'our', 'us', 'by', 'into', 'than', 'then', 'very'
]);

const PURE_STATUS_NUDGE_RE = /^(?:(?:are\s+)?(?:you|u)\s+)?(?:done|finished|ready|there|still\s+working|working\s+on\s+(?:it|that|this)|almost\s+done|any\s+update(?:s)?|update(?:s)?|status|eta|progress)(?:\s+yet)?[?.!]*$/i;

function tokenizeOverlapText(raw) {
  const cleaned = String(raw || '')
    .replace(/^\[Replying to [^\]]+\]\s*/i, '')
    .replace(/@\d{5,}/g, ' ')
    .replace(/https?:\/\/\S+/g, ' url ')
    .toLowerCase();
  const tokens = cleaned.match(/[a-z0-9_.-]{2,}/g) || [];
  return [...new Set(tokens.filter(t => !OVERLAP_STOP_WORDS.has(t)))];
}

/**
 * Evaluates whether an incoming message is truly an exact duplicate / pure status-nudge
 * of an active or just-finished task in the SAME chat, versus a similar, follow-up, or
 * distinct request that EMMA should still read, process, and coordinate smartly.
 */
export function assessActiveTaskOverlap(incomingText, parallelTasks = null) {
  const siblings = Array.isArray(parallelTasks?.siblings)
    ? parallelTasks.siblings.filter(s => s && s.sameChat === true)
    : [];
  if (siblings.length === 0) {
    return {
      hasActiveSameChatTask: false,
      hasSimilarTask: false,
      isLikelyExactDuplicate: false,
      isPureNudge: false,
      bestOverlap: 0,
      newTokens: [],
      matchedSibling: null,
      recommendedApproach: 'process_normally'
    };
  }

  const trimmed = String(incomingText || '').replace(/^\[Replying to [^\]]+\]\s*/i, '').replace(/@\d{5,}/g, ' ').trim();
  const isPureNudge = Boolean(trimmed && PURE_STATUS_NUDGE_RE.test(trimmed));
  const incomingTokens = tokenizeOverlapText(trimmed);

  let bestSibling = null;
  let bestContainment = 0;
  let bestJaccard = 0;
  let bestSharedCount = 0;
  let bestNewTokens = incomingTokens;

  for (const sib of siblings) {
    const goalTokens = tokenizeOverlapText(sib.goal || '');
    const goalSet = new Set(goalTokens);
    let shared = 0;
    const missing = [];
    for (const tok of incomingTokens) {
      if (goalSet.has(tok)) shared += 1;
      else missing.push(tok);
    }
    const containment = incomingTokens.length > 0 ? shared / incomingTokens.length : 0;
    const unionSize = new Set([...incomingTokens, ...goalTokens]).size;
    const jaccard = unionSize > 0 ? shared / unionSize : 0;
    const score = Math.max(containment, jaccard);
    if (!bestSibling || score > Math.max(bestContainment, bestJaccard) || (score === Math.max(bestContainment, bestJaccard) && shared > bestSharedCount)) {
      bestSibling = sib;
      bestContainment = containment;
      bestJaccard = jaccard;
      bestSharedCount = shared;
      bestNewTokens = missing;
    }
  }

  const bestOverlap = Number(Math.max(bestContainment, bestJaccard).toFixed(2));
  // Only treat as exact duplicate when:
  //  - It's an explicit short status nudge ("done yet?", "any update?"), OR
  //  - It shares almost all meaningful tokens with the matched same-chat task goal AND adds <= 1 new token
  //    (with strong bidirectional similarity so a short sub-phrase adding a different task never gets dropped).
  const isLikelyExactDuplicate = Boolean(
    isPureNudge
    || (incomingTokens.length > 0 && bestContainment >= 0.85 && bestJaccard >= 0.65 && bestNewTokens.length <= 1)
  );
  const hasSimilarTask = !isLikelyExactDuplicate && (bestOverlap >= 0.25 || bestSharedCount >= 2);
  const recommendedApproach = isLikelyExactDuplicate
    ? 'duplicate_skip'
    : (hasSimilarTask ? 'coordinate_parallel' : 'process_normally');

  return {
    hasActiveSameChatTask: siblings.some(s => s.status === 'running'),
    hasSimilarTask,
    isLikelyExactDuplicate,
    isPureNudge,
    bestOverlap,
    newTokens: bestNewTokens.slice(0, 8),
    matchedSibling: bestSibling ? {
      ref: bestSibling.ref,
      goal: bestSibling.goal,
      status: bestSibling.status,
      ...(Array.isArray(bestSibling.inFlight) && bestSibling.inFlight.length ? { inFlight: bestSibling.inFlight } : {})
    } : null,
    recommendedApproach
  };
}
