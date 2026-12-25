import { spawn } from 'node:child_process';
import { existsSync, openSync, closeSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { resolveShell } from '../../server/lib/security.mjs';
import {
  DEFAULT_LIMITS,
  ISOLATION_LEVELS,
  makeSandboxError,
  sanitizeBaseEnv,
  sanitizeSandboxLimits
} from '../constants.mjs';

const REQUIRED_ADAPTER_METHODS = ['probe', 'exec', 'spawnBackground', 'health'];

export function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw makeSandboxError('SANDBOX_ADAPTER_INVALID', 'Sandbox adapter must be an object.');
  }
  const id = String(adapter.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(id)) {
    throw makeSandboxError('SANDBOX_ADAPTER_INVALID', 'Adapter id must be 1–48 lowercase alphanumeric/dot/hyphen/underscore chars.');
  }
  if (!ISOLATION_LEVELS[adapter.isolationLevel]) {
    throw makeSandboxError('SANDBOX_ADAPTER_INVALID', `Adapter "${id}" has invalid isolationLevel "${adapter.isolationLevel}".`);
  }
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[method] !== 'function') {
      throw makeSandboxError('SANDBOX_ADAPTER_INVALID', `Adapter "${id}" is missing required method "${method}()".`);
    }
  }
  return adapter;
}

export function validateMounts(mounts = [], { allowSystemMounts = false } = {}) {
  if (!Array.isArray(mounts)) return [];
  const blockedTargets = new Set(['/', '/proc', '/sys', '/dev', '/boot']);
  const out = [];
  for (const item of mounts) {
    if (!item || typeof item !== 'object') continue;
    const source = resolve(String(item.source || '').trim());
    const target = String(item.target || '').trim();
    if (!source || !target || !isAbsolute(target)) {
      throw makeSandboxError('SANDBOX_MOUNT_INVALID', 'Each mount requires an existing source path and an absolute target path.');
    }
    if (target.includes(':') || source.includes(':') || /[\u0000\r\n]/.test(source + target)) {
      throw makeSandboxError('SANDBOX_MOUNT_INVALID', 'Mount paths must not contain colons, newlines, or null bytes.');
    }
    if (!allowSystemMounts && blockedTargets.has(resolve(target))) {
      throw makeSandboxError('SANDBOX_MOUNT_DENIED', `Mounting over sensitive target "${target}" is blocked by default.`);
    }
    if (/(?:docker\.sock|podman\.sock|\/\.emma\/auth)/i.test(source)) {
      throw makeSandboxError('SANDBOX_MOUNT_DENIED', `Mounting sensitive host credential/socket path "${source}" is denied.`);
    }
    out.push({
      source,
      target: resolve(target),
      mode: item.mode === 'ro' ? 'ro' : 'rw'
    });
  }
  return out;
}

export function buildPrlimitArgs(limits = DEFAULT_LIMITS, { includeAddressSpace = true } = {}) {
  const safe = sanitizeSandboxLimits(limits);
  const args = [];
  if (includeAddressSpace && safe.memoryMb > 0) {
    const bytes = Math.max(64, safe.memoryMb) * 1024 * 1024;
    args.push(`--as=${bytes}`);
  }
  if (safe.cpuTimeSec > 0) args.push(`--cpu=${safe.cpuTimeSec}`);
  if (safe.fileSizeMb > 0) args.push(`--fsize=${safe.fileSizeMb * 1024 * 1024}`);
  if (safe.nofile > 0) args.push(`--nofile=${safe.nofile}`);
  // Note: prlimit --nproc counts ALL threads/processes for the UID on Linux; skip when running as shared non-root UID
  // unless inside an isolated PID/user namespace where low nproc won't accidentally block sibling host processes.
  return args;
}

export function buildSafeSandboxEnv({ hostEnv = process.env, envRecord = null, requestEnv = null, allowHostEnvKeys = undefined } = {}) {
  const mergedExtra = {
    ...(envRecord?.env && typeof envRecord.env === 'object' ? envRecord.env : {}),
    ...(requestEnv && typeof requestEnv === 'object' ? requestEnv : {})
  };
  const safe = sanitizeBaseEnv(hostEnv, mergedExtra, allowHostEnvKeys);
  if (envRecord?.id) safe.EMMA_SANDBOX_ENV_ID = envRecord.id;
  if (envRecord?.backend) safe.EMMA_SANDBOX_BACKEND = envRecord.backend;
  if (envRecord?.workspace) safe.EMMA_SANDBOX_WORKSPACE = envRecord.workspace;
  return safe;
}

export function appendCapturedOutput(state, streamKey, chunk, maxBytes) {
  const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8');
  const currentBuf = state[streamKey];
  if (currentBuf.length + incoming.length <= maxBytes) {
    state[streamKey] = Buffer.concat([currentBuf, incoming]);
    return;
  }
  const combined = Buffer.concat([currentBuf, incoming]);
  const headLen = Math.floor(maxBytes * 0.7);
  const tailLen = Math.max(0, maxBytes - headLen);
  const head = combined.subarray(0, headLen);
  const tail = combined.subarray(combined.length - tailLen);
  state[streamKey] = Buffer.concat([head, Buffer.from('\n…[output truncated]…\n'), tail]);
  state[`${streamKey}Truncated`] = true;
}

export function killProcessGroup(pid, signal = 'SIGTERM') {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

export async function runSpawnedProcess(cmd, args, {
  cwd,
  env,
  stdinText = null,
  timeoutMs = DEFAULT_LIMITS.timeoutMs,
  maxOutputBytes = DEFAULT_LIMITS.maxOutputBytes,
  signal = null
} = {}) {
  const safeTimeout = Math.max(50, Math.min(3_600_000, Number(timeoutMs) || DEFAULT_LIMITS.timeoutMs));
  const startedAt = Date.now();
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer = null;
    let forceCloseTimer = null;
    const capture = {
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      stdoutTruncated: false,
      stderrTruncated: false
    };

    const hasStdin = typeof stdinText === 'string' && stdinText.length > 0;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: cwd && existsSync(cwd) ? cwd : undefined,
        env,
        detached: true,
        windowsHide: true,
        stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      rejectPromise(makeSandboxError('SANDBOX_SPAWN_FAILED', `Failed to start sandbox command "${cmd}": ${err?.message || err}`));
      return;
    }

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText);
    }

    child.stdout?.on('data', chunk => appendCapturedOutput(capture, 'stdout', chunk, maxOutputBytes));
    child.stderr?.on('data', chunk => appendCapturedOutput(capture, 'stderr', chunk, maxOutputBytes));

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };

    const finalize = (exitCode, termSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        exitCode: (timedOut || aborted) ? null : exitCode,
        signal: termSignal || null,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        stdout: capture.stdout.toString('utf8'),
        stderr: capture.stderr.toString('utf8'),
        stdoutTruncated: capture.stdoutTruncated,
        stderrTruncated: capture.stderrTruncated
      });
    };

    const terminate = (reason) => {
      if (reason === 'timeout') timedOut = true;
      else aborted = true;
      killProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
        forceCloseTimer = setTimeout(() => {
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finalize(null, 'SIGKILL');
        }, 400);
        forceCloseTimer.unref?.();
      }, 600);
      killTimer.unref?.();
    };

    const onAbort = () => terminate('abort');
    if (signal) {
      if (signal.aborted) {
        terminate('abort');
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => terminate('timeout'), safeTimeout);
    timer.unref?.();

    child.once('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(makeSandboxError('SANDBOX_SPAWN_FAILED', `Sandbox command "${cmd}" failed: ${err?.message || err}`));
    });
    child.once('close', (code, sig) => finalize(code, sig));
  });
}

export function spawnDetachedBackground(cmd, args, { cwd, env, logFile }) {
  const fd = openSync(logFile, 'a', 0o600);
  try {
    const child = spawn(cmd, args, {
      cwd: cwd && existsSync(cwd) ? cwd : undefined,
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd]
    });
    child.unref?.();
    return { pid: child.pid, child };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

export function resolveRuntimeShell(env = process.env) {
  return resolveShell(env);
}

export function buildShellCommandForRuntime({ command, code, runtime = 'shell', cwd = null, shell = '/bin/sh' }) {
  const rt = String(runtime || 'shell').toLowerCase();
  if (typeof command === 'string' && command.trim()) {
    return { cmd: shell, args: ['-c', command], stdinText: null };
  }
  if (rt === 'python' || rt === 'python3') {
    return { cmd: 'python3', args: ['-'], stdinText: String(code || '') };
  }
  if (rt === 'node' || rt === 'js' || rt === 'javascript') {
    return { cmd: 'node', args: ['-e', String(code || '')], stdinText: null };
  }
  return { cmd: shell, args: ['-c', String(code || '')], stdinText: null };
}

export function formatCdPrefix(cwd) {
  if (!cwd) return '';
  return `cd -- "$1" && shift && exec "$@"`;
}
