/**
 * EMMA V2 Native Execution Foundation.
 *
 * Direct native execution interfaces without model tool-call mediation.
 *
 * The model reasons and emits plain-text execution intent; this module
 * parses intent, enforces security at the native boundary, and executes
 * directly via shell, Baileys, skills, quick actions, or hybrid combinations.
 *
 * No tool declarations, schemas, argument parsing, dispatch loops, or
 * tool-call-specific retry/repair are involved.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, lstatSync, statSync } from 'node:fs';
import { lstat as lstatAsync } from 'node:fs/promises';
import { chmod, mkdir, readFile, readdir, rename, stat as statAsync, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sanitizeChildEnv, resolveShell, redact } from '../server/lib/security.mjs';
import { authorizeExecution } from './security/execution-guard.mjs';
import {
  assertAuthorizedCwd,
  assertCommandRespectsBoundaries,
  classifyExecutionFailure,
  sanitizeCommandEnvOverrides,
  BackgroundProcessRegistry
} from './execution-orchestrator.mjs';

const DEFAULT_BG_REGISTRY = new BackgroundProcessRegistry();

const MAX_COMMAND_TIMEOUT_MS = 600_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_BYTES = 128 * 1024;
const MAX_SPILL_CAPTURE_BYTES = 10 * 1024 * 1024;

const AUTH_FILE_PREFIX_RE = /^(?:app-state-sync-(?:key|version)-|pre-key-|sender-key-|session-|lid-mapping-|device-list-|tctoken-)/i;

function isProtectedAuthPath(targetPath, { authDirs = [] } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  const resolved = resolve(raw);
  const normalizedPosix = resolved.replace(/\\/g, '/').toLowerCase();
  const fileName = basename(resolved).toLowerCase();

  for (const dir of authDirs) {
    if (!dir) continue;
    const base = resolve(dir);
    if (resolved === base || resolved.startsWith(base + sep)) return true;
  }

  if (/(?:^|\/)auth\/baileys(?:\/|$)/i.test(normalizedPosix)) return true;
  if (/(?:^|\/)\.emma\/auth(?:\/|$)/i.test(normalizedPosix)) return true;
  if (['creds.json', 'creds.json.bak'].includes(fileName) && /(?:^|\/)(?:auth|baileys|whatsapp|session)(?:\/|$)/i.test(normalizedPosix)) return true;
  if (AUTH_FILE_PREFIX_RE.test(fileName) && /(?:^|\/)(?:auth|baileys)(?:\/|$)/i.test(normalizedPosix)) return true;
  return false;
}

function sanitizeCommandEnv(rawEnv = null) {
  const safe = {};
  const blocked = [];
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return { env: safe, blocked };
  const DANGEROUS_ENV_KEYS = new Set([
    'LD_PRELOAD','LD_LIBRARY_PATH','LD_AUDIT','DYLD_INSERT_LIBRARIES','DYLD_LIBRARY_PATH',
    'DYLD_FRAMEWORK_PATH','NODE_OPTIONS','NODE_PATH','BASH_ENV','ENV','SHELLOPTS','BASHOPTS',
    'IFS','CDPATH','PYTHONSTARTUP','PYTHONPATH','PERL5OPT','RUBYOPT'
  ]);
  const SENSITIVE_ENV_KEY_RE = /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY|_AUTH_TOKEN|_ACCESS_KEY|_CREDENTIAL)$/i;
  const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

  for (const [key, rawVal] of Object.entries(rawEnv)) {
    const cleanKey = String(key || '').trim();
    if (!VALID_ENV_KEY_RE.test(cleanKey)) { blocked.push(cleanKey || '(empty)'); continue; }
    if (DANGEROUS_ENV_KEYS.has(cleanKey.toUpperCase()) || SENSITIVE_ENV_KEY_RE.test(cleanKey)) { blocked.push(cleanKey); continue; }
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal === 'object') { blocked.push(cleanKey); continue; }
    const value = String(rawVal);
    if (value.includes('\u0000')) { blocked.push(cleanKey); continue; }
    safe[cleanKey] = value.slice(0, 8192);
  }
  return { env: safe, blocked };
}

/**
 * Direct native shell execution.
 *
 * Arbitrary command construction and execution inside the authorized workspace.
 * No artificial command whitelist; security is enforced at this boundary
 * (workspace confinement, auth-path protection, sensitive env stripping).
 *
 * @param {object} args - { command, argv, cwd, env, stdin, background, processAction, procId, tailBytes, timeoutMs }
 * @param {object} opts - runtime dependencies
 * @returns {Promise<object>} execution result
 */
export async function executeShell(args = {}, opts = {}) {
  const {
    workspace, store, taskId, actorId, actorRole, gateway, home, repoRoot,
    activeChildren, capabilities, logger, env: processEnv = process.env
  } = opts;

  const procAction = args.processAction ? String(args.processAction).trim().toLowerCase() : 'run';

  if (procAction === 'ps' || procAction === 'logs' || procAction === 'stop') {
    const auth = authorizeExecution({
      tool: 'run_command',
      args: { command: `process:${procAction}${args.procId ? ` ${args.procId}` : ''}`, processAction: procAction, procId: args.procId },
      actorId: actorId || null,
      actorRole: actorRole ? String(actorRole).trim() : null,
      taskGoal: opts.taskGoal || '',
      taskProvenance: opts.taskProvenance || null,
      taintedContext: opts.taintedContext || null,
      store,
      taskId,
      conversationId: opts.conversationId || null,
      participants: Array.isArray(opts.participants) ? opts.participants : [],
      gateway: gateway || null,
      ownerPermitted: Boolean(opts.ownerPermitted)
    });
    if (!auth.allowed) {
      const authErr = new Error(`${auth.code || 'ACCESS_DENIED'}: ${auth.reason || 'Process management denied.'}`);
      authErr.code = auth.code || 'ACCESS_DENIED';
      throw authErr;
    }
    store?.audit?.({ action: `agent.command.bg_${procAction}`, correlationId: taskId, details: { processAction: procAction, ...(args.procId ? { procId: String(args.procId).slice(0, 64) } : {}) } });
    if (procAction === 'ps') {
      return { ok: true, processes: DEFAULT_BG_REGISTRY.list({ includeExited: true }) };
    }
    if (procAction === 'logs') {
      return DEFAULT_BG_REGISTRY.logs(args.procId, { tailBytes: args.tailBytes });
    }
    return DEFAULT_BG_REGISTRY.stop(args.procId);
  }

  const hasArgv = Array.isArray(args.argv) && args.argv.length > 0;
  if (!hasArgv && (typeof args.command !== 'string' || !args.command.trim())) {
    const _e1 = new Error('COMMAND_INVALID: Provide a non-empty shell command or argv array.'); _e1.code = 'COMMAND_INVALID'; throw _e1;
  }

  const authCmdText = hasArgv ? args.argv.map(String).join(' ') : args.command;
  const auth = authorizeExecution({
    tool: opts._authTool || 'run_command',
    args: opts._authTool === 'run_python'
      ? { code: typeof args.stdin === 'string' ? args.stdin : authCmdText }
      : { command: authCmdText, argv: hasArgv ? args.argv : undefined, cwd: args.cwd },
    actorId: actorId || null,
    actorRole: actorRole ? String(actorRole).trim() : null,
    taskGoal: opts.taskGoal || '',
    taskProvenance: opts.taskProvenance || null,
    taintedContext: opts.taintedContext || null,
    store,
    taskId,
    conversationId: opts.conversationId || null,
    participants: Array.isArray(opts.participants) ? opts.participants : [],
    gateway: gateway || null,
    ownerPermitted: Boolean(opts.ownerPermitted)
  });
  if (!auth.allowed) {
    const authErr = new Error(`${auth.code || 'ACCESS_DENIED'}: ${auth.reason || 'Shell execution denied.'}`);
    authErr.code = auth.code || 'ACCESS_DENIED';
    throw authErr;
  }

  const timeoutMs = (args.timeoutMs === undefined || args.timeoutMs === null || args.timeoutMs === '')
    ? DEFAULT_COMMAND_TIMEOUT_MS : args.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
    const _e2 = new Error('COMMAND_TIMEOUT_INVALID: Command timeout must be a positive safe integer no greater than 600000 ms.'); _e2.code = 'COMMAND_TIMEOUT_INVALID'; throw _e2;
  }

  const root = resolve(workspace);
  const rootInfo = await statAsync(root).catch(() => null);
  if (!rootInfo?.isDirectory()) { const _e3 = new Error('WORKSPACE_NOT_FOUND: The configured agent root was not found.'); _e3.code = 'WORKSPACE_NOT_FOUND'; throw _e3; }

  const effectiveCwd = assertAuthorizedCwd(args.cwd, root, { authDirs: gateway?.authDir ? [gateway.authDir] : [] });
  await assertNoSymlink(effectiveCwd, root);
  const cwdInfo = await statAsync(effectiveCwd).catch(() => null);
  if (!cwdInfo?.isDirectory()) { const _e4 = new Error(`WORKSPACE_NOT_FOUND: Working directory "${args.cwd || '.'}" was not found.`); _e4.code = 'WORKSPACE_NOT_FOUND'; throw _e4; }

  const effectiveStdin = typeof args.stdin === 'string' ? args.stdin : null;
  assertCommandRespectsBoundaries({
    command: hasArgv ? '' : args.command,
    argv: hasArgv ? args.argv : null,
    stdin: effectiveStdin || '',
    cwd: effectiveCwd,
    authDirs: gateway?.authDir ? [gateway.authDir] : []
  });

  const { env: extraEnv, blocked: blockedEnvKeys } = sanitizeCommandEnv(args.env);
  const safeEnv = { ...sanitizeChildEnv(processEnv || process.env), ...extraEnv };

  const execFileName = hasArgv ? String(args.argv[0]) : resolveShell(safeEnv);
  const execArgs = hasArgv ? args.argv.slice(1).map(String) : ['-c', args.command];

  const commandPreview = redact(typeof effectiveStdin === 'string' && opts._authTool === 'run_python'
    ? `python3 - <<'PY'\n${effectiveStdin}`
    : (hasArgv ? args.argv.map(String).join(' ') : args.command)).slice(0, 400);
  const relCwd = relative(root, effectiveCwd) || '.';
  const startedAt = Date.now();

  if (args.background === true) {
    store?.audit?.({ action: 'agent.command.bg_start', correlationId: taskId, details: {
      mode: hasArgv ? 'argv' : 'shell',
      command: commandPreview,
      cwd: relCwd,
      blockedEnvKeys: blockedEnvKeys.length || undefined
    } });
    logger?.tool?.('Starting background command', { taskId: taskId?.slice?.(0, 8), cwd: relCwd, command: commandPreview });
    const started = await DEFAULT_BG_REGISTRY.start({
      file: execFileName,
      args: execArgs,
      shell: false,
      cwd: effectiveCwd,
      env: safeEnv,
      label: hasArgv ? args.argv.join(' ') : args.command,
      taskId,
      stdinText: effectiveStdin
    });
    return { ...started, command: commandPreview, cwd: relCwd, ...(blockedEnvKeys.length ? { blockedEnvKeys } : {}) };
  }

  store?.audit?.({ action: 'agent.command.start', correlationId: taskId, details: {
    mode: hasArgv ? 'argv' : 'shell',
    command: commandPreview,
    cwd: relCwd,
    timeoutMs,
    commandLength: typeof effectiveStdin === 'string' ? effectiveStdin.length : (hasArgv ? args.argv.join(' ').length : args.command.length)
  } });
  logger?.tool?.('Running command', { taskId: taskId?.slice?.(0, 8), cwd: relCwd, command: commandPreview });

  return await new Promise((resolvePromise, rejectPromise) => {
    let stdout = ''; let stderr = ''; let stdoutTruncated = false; let stderrTruncated = false; let timedOut = false;
    let killTimer = null; let timer = null;
    const rawStdoutChunks = []; const rawStderrChunks = [];
    let stdoutBytes = 0; let stderrBytes = 0;
    const hasStdin = typeof effectiveStdin === 'string';

    const child = spawn(execFileName, execArgs, {
      cwd: effectiveCwd, env: safeEnv, shell: false, detached: true,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(effectiveStdin);
    }

    const terminateChild = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 400);
        killTimer.unref?.();
      }
    };

    const tracked = { pid: child.pid, terminate: terminateChild };
    activeChildren?.add(tracked);
    const cleanup = () => {
      activeChildren?.delete(tracked);
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    const headLimit = Math.floor(MAX_CAPTURE_BYTES * 0.7);
    const tailLimit = Math.floor(MAX_CAPTURE_BYTES * 0.3);
    const capture = (chunk, rawChunks, state) => {
      state.bytes += chunk.length;
      if (state.bytes <= MAX_SPILL_CAPTURE_BYTES) rawChunks.push(chunk);
      if (!state.truncated) {
        if (state.headBuf.length + chunk.length <= MAX_CAPTURE_BYTES) {
          state.headBuf = Buffer.concat([state.headBuf, chunk]);
        } else {
          state.truncated = true;
          const combined = Buffer.concat([state.headBuf, chunk]);
          state.headBuf = combined.subarray(0, headLimit);
          state.tailBuf = combined.subarray(Math.max(headLimit, combined.length - tailLimit));
        }
      } else {
        const nextTail = Buffer.concat([state.tailBuf, chunk]);
        state.tailBuf = nextTail.length > tailLimit ? nextTail.subarray(nextTail.length - tailLimit) : nextTail;
      }
    };
    const formatCaptured = (state) => {
      if (!state.truncated) return state.headBuf.toString('utf8');
      return `${state.headBuf.toString('utf8')}\n…[output truncated]…\n${state.tailBuf.toString('utf8')}`;
    };
    const stdoutState = { headBuf: Buffer.alloc(0), tailBuf: Buffer.alloc(0), bytes: 0, truncated: false };
    const stderrState = { headBuf: Buffer.alloc(0), tailBuf: Buffer.alloc(0), bytes: 0, truncated: false };

    child.stdout.on('data', chunk => capture(chunk, rawStdoutChunks, stdoutState));
    child.stderr.on('data', chunk => capture(chunk, rawStderrChunks, stderrState));

    let settled = false;
    const finalize = async (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanup();

      stdout = formatCaptured(stdoutState);
      stderr = formatCaptured(stderrState);
      stdoutTruncated = stdoutState.truncated;
      stderrTruncated = stderrState.truncated;
      stdoutBytes = stdoutState.bytes;
      stderrBytes = stderrState.bytes;

      let stdoutPath = null; let stderrPath = null;
      if (stdoutTruncated || stderrTruncated) {
        try {
          const spillDir = join(root, 'emma-cmd-output');
          await mkdir(spillDir, { recursive: true, mode: 0o700 });
          await chmod(spillDir, 0o700).catch(() => {});
          const spillTag = `${String(taskId || 'cmd').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)}-${process.pid}-${Date.now()}`;
          if (stdoutTruncated) {
            const targetOut = join(spillDir, `${spillTag}-stdout.txt`);
            await writeFile(targetOut, Buffer.concat(rawStdoutChunks), { mode: 0o600 });
            await chmod(targetOut, 0o600).catch(() => {});
            stdoutPath = targetOut;
          }
          if (stderrTruncated) {
            const targetErr = join(spillDir, `${spillTag}-stderr.txt`);
            await writeFile(targetErr, Buffer.concat(rawStderrChunks), { mode: 0o600 });
            await chmod(targetErr, 0o600).catch(() => {});
            stderrPath = targetErr;
          }
        } catch {}
      }

      const durationMs = Date.now() - startedAt;
      const ok = exitCode === 0 && !timedOut;
      const outcome = timedOut ? 'timeout' : (ok ? 'success' : 'nonzero');
      store?.audit?.({
        action: 'agent.command.finish',
        correlationId: taskId,
        outcome,
        details: {
          mode: hasArgv ? 'argv' : 'shell',
          command: commandPreview,
          cwd: relCwd,
          exitCode,
          signal: signal || undefined,
          timedOut,
          durationMs,
          stdoutBytes,
          stderrBytes,
          stdoutTruncated,
          stderrTruncated
        }
      });
      logger?.tool?.(ok ? 'Command finished' : 'Command finished with error', {
        taskId: taskId?.slice?.(0, 8),
        exitCode,
        timedOut: timedOut || undefined,
        durationMs,
        command: commandPreview
      });

      const recoveryHint = !ok
        ? classifyExecutionFailure({
            tool: opts._authTool || 'run_command',
            result: { exitCode, timedOut, stdout, stderr }
          })
        : null;

      resolvePromise({
        ok,
        mode: hasArgv ? 'argv' : 'shell',
        exitCode,
        signal: signal || null,
        timedOut,
        durationMs,
        command: commandPreview,
        cwd: relCwd,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        ...(stdoutPath ? { stdoutPath } : {}),
        ...(stderrPath ? { stderrPath } : {}),
        ...(blockedEnvKeys.length ? { blockedEnvKeys } : {}),
        ...(recoveryHint ? { recoveryHint } : {}),
        executionReceipt: { tool: opts._authTool || 'shell', exitCode, timedOut, durationMs, truncated: stdoutTruncated || stderrTruncated }
      });
    };

    timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs).unref?.();

    child.once('error', error => {
      cleanup();
      const durationMs = Date.now() - startedAt;
      store?.audit?.({
        action: 'agent.command.finish',
        correlationId: taskId,
        outcome: 'error',
        details: {
          mode: hasArgv ? 'argv' : 'shell',
          command: commandPreview,
          cwd: relCwd,
          durationMs,
          errorCode: error.code || 'SPAWN_ERROR'
        }
      });
      logger?.warn?.('TOOL', 'Command failed to start', {
        taskId: taskId?.slice?.(0, 8),
        code: error.code || 'SPAWN_ERROR',
        command: commandPreview
      });
      const recoveryHint = classifyExecutionFailure({
        tool: opts._authTool || 'run_command',
        error
      });
      const spawnErr = new Error(`COMMAND_EXECUTION_FAILED: The command could not start (${error.code || 'spawn error'}).`);
      spawnErr.code = 'COMMAND_EXECUTION_FAILED';
      spawnErr.details = { spawnCode: error.code || 'SPAWN_ERROR', recoveryHint };
      rejectPromise(spawnErr);
    });
    child.once('close', (exitCode, signal) => { void finalize(exitCode, signal); });
  });
}

/**
 * Direct Python execution via shell.
 */
export async function executePython(args = {}, opts = {}) {
  const code = typeof args.code === 'string' && args.code.trim()
    ? args.code
    : (typeof args.script === 'string' && args.script.trim() ? args.script : '');
  if (!code) {
    const _e6 = new Error('PYTHON_CODE_INVALID: Provide a non-empty Python script.'); _e6.code = 'PYTHON_CODE_INVALID'; throw _e6;
  }
  const timeoutMs = (args.timeoutMs === undefined || args.timeoutMs === null || args.timeoutMs === '')
    ? DEFAULT_COMMAND_TIMEOUT_MS : args.timeoutMs;
  return executeShell({
    command: 'python3 -',
    timeoutMs,
    stdin: code,
    cwd: args.cwd,
    env: args.env,
    background: args.background === true
  }, { ...opts, _authTool: 'run_python' });
}

/**
 * Direct Baileys socket/gateway execution.
 *
 * Calls existing gateway.executeOperation directly — no second WhatsApp
 * connection, no pairing/auth lifecycle manipulation, no wrapper registry.
 * Security enforced here via authorizeExecution.
 *
 * @param {object} args - { operation, socketArgs, jid, target, text, ... }
 * @param {object} opts - runtime dependencies
 * @returns {Promise<object>} gateway result
 */
export async function executeBaileys(args = {}, opts = {}) {
  const { gateway, store, taskId, actorId, actorRole, conversationId, home, workspace, logger } = opts;

  if (!gateway || typeof gateway.executeOperation !== 'function') {
    const _e7 = new Error('GATEWAY_UNAVAILABLE: WhatsApp gateway is not attached.'); _e7.code = 'GATEWAY_UNAVAILABLE'; throw _e7;
  }

  const gwState = typeof gateway.state === 'function' ? gateway.state() : null;
  if (gwState?.state && gwState.state !== 'paired') {
    const err = new Error(`WHATSAPP_NOT_PAIRED: Live WhatsApp socket is not connected (state="${gwState.state || 'unknown'}"). Run diagnose(scope="whatsapp") or report the disconnected state.`);
    err.code = 'WHATSAPP_NOT_PAIRED';
    throw err;
  }

  const operationArgs = { ...args };
  const codeCandidate = operationArgs.code ?? operationArgs.script ?? operationArgs.js ?? operationArgs.javascript;
  if (!String(operationArgs.operation || '').trim() && typeof codeCandidate === 'string' && codeCandidate.trim()) {
    operationArgs.operation = 'baileys_exec';
    operationArgs.code = codeCandidate;
  }
  const op = String(operationArgs.operation || '').trim();
  if (!op) { const _e9 = new Error('WHATSAPP_OP_INVALID: A WhatsApp operation is required.'); _e9.code = 'WHATSAPP_OP_INVALID'; throw _e9; }
  if (op === 'baileys_exec') {
    if (operationArgs.code === undefined && typeof codeCandidate === 'string' && codeCandidate.trim()) {
      operationArgs.code = codeCandidate;
    }
    if (operationArgs.code !== undefined && operationArgs.code !== null && typeof operationArgs.code !== 'string') {
      const err = new Error('INPUT_INVALID: baileys_exec "code" must be a JavaScript string.');
      err.code = 'INPUT_INVALID';
      throw err;
    }
    if (operationArgs.timeoutMs !== undefined) {
      const parsedTimeout = Number(operationArgs.timeoutMs);
      if (Number.isFinite(parsedTimeout)) {
        operationArgs.timeoutMs = Math.max(1000, Math.min(60_000, Math.round(parsedTimeout)));
      }
    }
    if (typeof operationArgs.code === 'string' && operationArgs.code.trim()) {
      const normalizedRole = actorRole ? String(actorRole).trim() : null;
      const isOwner = Boolean(normalizedRole && ['owner', 'superadmin', 'admin', 'system'].includes(normalizedRole.toLowerCase()));
      const isGroup = Boolean(typeof conversationId === 'string' && conversationId.trim().endsWith('@g.us'));
      operationArgs.context = {
        chatJid: conversationId || null,
        senderJid: actorId || null,
        messageId: opts.triggerMessageId || null,
        quotedMessageId: opts.quotedMessageId || null,
        isOwner,
        isGroup,
        actorRole: normalizedRole,
        ...(operationArgs.context && typeof operationArgs.context === 'object' ? operationArgs.context : {})
      };
    }
  }

  const BLOCKED_PAIRING_METHODS = new Set([
    'requestPairingCode','fetchQRCode','logout','end','connect','reconnect','disconnect',
    'shutdown','ws','ev','authState','authDir','creds','keys','saveCreds',
    'useMultiFileAuthState','makeWASocket','makeCacheableSignalKeyStore','pendingPairing',
    'pairingRetries','refreshWaVersion','clearAuthState','deleteSession','reset'
  ]);
  if (BLOCKED_PAIRING_METHODS.has(op)) {
    const err = new Error(`CAPABILITY_UNSUPPORTED: Pairing/connection lifecycle method "${op}" is strictly managed by the gateway and cannot be invoked directly.`);
    err.code = 'CAPABILITY_UNSUPPORTED';
    throw err;
  }

  const auth = authorizeExecution({
    tool: 'whatsapp_operation',
    args: operationArgs,
    actorId: actorId || null,
    actorRole: actorRole ? String(actorRole).trim() : null,
    taskGoal: opts.taskGoal || '',
    taskProvenance: opts.taskProvenance || null,
    taintedContext: opts.taintedContext || null,
    store,
    taskId,
    conversationId: conversationId || null,
    participants: Array.isArray(opts.participants) ? opts.participants : [],
    gateway: gateway || null,
    isGroupAdmin: typeof opts.isGroupAdmin === 'boolean' ? opts.isGroupAdmin : null,
    ownerPermitted: Boolean(opts.ownerPermitted),
    identityResolution: opts.identityResolution || opts.senderIdentity || null
  });
  if (!auth.allowed) {
    const authErr = new Error(`${auth.code || 'ACCESS_DENIED'}: ${auth.reason || `Execution denied for WhatsApp operation "${op}".`}`);
    authErr.code = auth.code || 'ACCESS_DENIED';
    throw authErr;
  }

  const startedAt = Date.now();
  const target = operationArgs.jid || operationArgs.target || operationArgs.chatId || undefined;
  logger?.tool?.('Running Baileys operation', { taskId: taskId?.slice?.(0, 8), operation: op, target });
  try {
    const result = await gateway.executeOperation(operationArgs);
    const durationMs = Date.now() - startedAt;
    store?.audit?.({
      action: 'agent.baileys.exec',
      correlationId: taskId,
      outcome: result?.ok === false ? 'error' : 'success',
      details: { operation: op, ...(target ? { target: redact(String(target)).slice(0, 120) } : {}), durationMs }
    });
    if (result && typeof result === 'object' && !Array.isArray(result) && !result.executionReceipt) {
      return {
        ...result,
        executionReceipt: {
          tool: 'baileys',
          operation: op,
          mode: result.mode || op,
          durationMs,
          ok: result.ok !== false,
          hasLogs: Array.isArray(result.logs) && result.logs.length > 0
        }
      };
    }
    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (err && typeof err === 'object') {
      err.details = {
        ...(err.details && typeof err.details === 'object' ? err.details : {}),
        operation: op,
        durationMs: Number.isFinite(err?.details?.durationMs) ? err.details.durationMs : durationMs
      };
    }
    store?.audit?.({
      action: 'agent.baileys.exec',
      correlationId: taskId,
      outcome: 'error',
      details: {
        operation: op,
        ...(target ? { target: redact(String(target)).slice(0, 120) } : {}),
        durationMs,
        errorCode: err?.code || 'BAILEYS_ERROR',
        reason: redact(String(err?.message || '')).slice(0, 240)
      }
    });
    throw err;
  }
}

/**
 * Direct filesystem operations (read_file / write_file / list_files).
 *
 * Enforced at this boundary: workspace confinement, auth-path protection,
 * symlink blocking.
 */
export async function executeFileOp(args = {}, opts = {}) {
  const { workspace, store, taskId, actorId, actorRole, gateway, home, repoRoot, env: processEnv = process.env } = opts;
  const op = args.op || args.operation || 'read_file';
  if (op === 'write_file') {
    const auth = authorizeExecution({
      tool: 'write_file',
      args,
      actorId: actorId || null,
      actorRole: actorRole ? String(actorRole).trim() : null,
      taskGoal: opts.taskGoal || '',
      taskProvenance: opts.taskProvenance || null,
      taintedContext: opts.taintedContext || null,
      store,
      taskId,
      conversationId: opts.conversationId || null,
      participants: Array.isArray(opts.participants) ? opts.participants : [],
      gateway: gateway || null,
      ownerPermitted: Boolean(opts.ownerPermitted)
    });
    if (!auth.allowed) {
      const authErr = new Error(`${auth.code || 'ACCESS_DENIED'}: ${auth.reason || 'File write denied.'}`);
      authErr.code = auth.code || 'ACCESS_DENIED';
      throw authErr;
    }
  }
  const path = args.path || args.file || '';
  const authDirs = gateway?.authDir ? [gateway.authDir] : [];
  const location = resolvePathSafely(path, workspace, repoRoot, home, processEnv, authDirs);
  if (isProtectedAuthPath(location.target, { authDirs })) {
    const authPathErr = new Error('AUTH_PATH_PROTECTED: Cannot access protected WhatsApp authentication/pairing files.');
    authPathErr.code = 'AUTH_PATH_PROTECTED';
    throw authPathErr;
  }

  if (op === 'list_files') {
    const recursive = Boolean(args.recursive);
    const maxEntries = Number.isInteger(args.maxEntries) ? Math.max(1, Math.min(500, args.maxEntries)) : 200;
    const targetInfo = await statAsync(location.target).catch(() => null);
    if (!targetInfo) { const _e11 = new Error('WORKSPACE_NOT_FOUND: Workspace directory was not found.'); _e11.code = 'WORKSPACE_NOT_FOUND'; throw _e11; }
    if (!targetInfo.isDirectory()) { const _e12 = new Error(`WORKSPACE_NOT_DIRECTORY: "${location.relative}" is not a directory.`); _e12.code = 'WORKSPACE_NOT_DIRECTORY'; throw _e12; }
    if (!recursive) {
      const entries = await readdir(location.target, { withFileTypes: true }).catch(() => { const _e13 = new Error('WORKSPACE_NOT_FOUND: Workspace directory was not found.'); _e13.code = 'WORKSPACE_NOT_FOUND'; throw _e13; });
      return { path: location.relative, entries: entries.map(e => ({ name: e.name, type: e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other' })) };
    }
    const collected = []; let truncated = false;
    const walk = async (dir, prefix) => {
      if (truncated) return;
      const dirEntries = await readdir(dir, { withFileTypes: true }).catch(() => { const _ew = new Error('WORKSPACE_NOT_FOUND: Workspace directory was not found.'); _ew.code = 'WORKSPACE_NOT_FOUND'; throw _ew; });
      dirEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirEntries) {
        if (collected.length >= maxEntries) { truncated = true; return; }
        const relName = prefix ? `${prefix}/${entry.name}` : entry.name;
        const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
        collected.push({ name: relName, type });
        if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
          await walk(join(dir, entry.name), relName);
          if (truncated) return;
        }
      }
    };
    await walk(location.target, '');
    return { path: location.relative, recursive: true, truncated, entries: collected };
  }

  if (op === 'read_file') {
    const startLine = Number.isSafeInteger(args.startLine) && args.startLine >= 1 ? args.startLine : 1;
    const endLine = Number.isSafeInteger(args.endLine) && args.endLine >= startLine ? args.endLine : startLine + 199;
    const info = await statAsync(location.target).catch(() => null);
    if (!info) { const _e14 = new Error('WORKSPACE_NOT_FOUND: File was not found.'); _e14.code = 'WORKSPACE_NOT_FOUND'; throw _e14; }
    if (!info.isFile()) { const _e15 = new Error('WORKSPACE_NOT_FILE: Path is not a file.'); _e15.code = 'WORKSPACE_NOT_FILE'; throw _e15; }
    if (info.size === 0) return { path: location.relative, startLine, endLine: 0, totalLines: 0, content: '', eof: true, message: 'File is empty (0 bytes).' };
    const rawContent = await readFile(location.target, 'utf8');
    const lines = rawContent.split(/\r?\n/);
    const totalLines = lines.length;
    if (startLine > totalLines) return { path: location.relative, startLine, endLine: totalLines, totalLines, content: '', eof: true, message: `Requested startLine ${startLine} is beyond EOF (${totalLines} total lines).` };
    const slice = lines.slice(startLine - 1, endLine).join('\n');
    return { path: location.relative, startLine, endLine: Math.min(totalLines, endLine), totalLines, content: slice };
  }

  if (op === 'write_file') {
    if (typeof args.content !== 'string') { const _e16 = new Error('INPUT_INVALID: File content must be text.'); _e16.code = 'INPUT_INVALID'; throw _e16; }
    if (location.info?.isDirectory()) { const _e17 = new Error('WORKSPACE_IS_DIRECTORY: Path is a directory and cannot be overwritten.'); _e17.code = 'WORKSPACE_IS_DIRECTORY'; throw _e17; }
    await mkdir(resolve(location.target, '..'), { recursive: true, mode: 0o700 });
    const temp = `${location.target}.emma-${process.pid}-${randomUUID()}.tmp`;
    try {
      await writeFile(temp, args.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temp, location.target);
      store?.audit?.({ action: 'agent.file.write', correlationId: taskId, details: { path: location.relative, bytes: args.content.length } });
      return { path: location.relative, bytes: args.content.length, written: true };
    } catch (writeErr) {
      await unlink(temp).catch(() => {});
      throw writeErr;
    }
  }

  const _eu = new Error(`CAPABILITY_UNSUPPORTED: Unsupported file operation "${op}".`);
  _eu.code = 'CAPABILITY_UNSUPPORTED';
  throw _eu;
}

/**
 * Resolve a file path safely: workspace confinement, symlink blocking, auth-path protection.
 */
function resolvePathSafely(rawPath, workspace, repoRoot, home, env, authDirs) {
  const expanded = expandUserHomePath(String(rawPath || '').trim(), env);
  const wsBase = resolve(workspace);

  try {
    const wsLoc = workspacePathResolve(expanded, wsBase);
    assertNoSymlinkSync(wsLoc.target, wsLoc.base);
    const wsInfo = statSyncSafe(wsLoc.target);
    if (wsInfo) return { target: wsLoc.target, relative: wsLoc.relative, base: wsLoc.base, info: wsInfo };
    if (repoRoot && resolve(repoRoot) !== wsBase) {
      const repoLoc = workspacePathResolve(expanded, resolve(repoRoot));
      assertNoSymlinkSync(repoLoc.target, repoLoc.base);
      const repoInfo = statSyncSafe(repoLoc.target);
      if (repoInfo) return { target: repoLoc.target, relative: repoLoc.relative, base: repoLoc.base, info: repoInfo };
    }
    return { target: wsLoc.target, relative: wsLoc.relative, base: wsLoc.base, info: null };
  } catch (wsErr) {
    if (wsErr?.code !== 'WORKSPACE_ACCESS_DENIED') throw wsErr;

    if (repoRoot && resolve(repoRoot) !== wsBase) {
      const repoBase = resolve(repoRoot);
      const resolvedExpanded = isAbsolute(expanded) ? resolve(expanded) : null;
      if (resolvedExpanded && (resolvedExpanded === repoBase || resolvedExpanded.startsWith(repoBase + sep))) {
        const repoLoc = workspacePathResolve(resolvedExpanded, repoBase);
        assertNoSymlinkSync(repoLoc.target, repoLoc.base);
        const repoInfo = statSyncSafe(repoLoc.target);
        return { target: repoLoc.target, relative: repoLoc.relative, base: repoLoc.base, info: repoInfo };
      }
    }

    if (home) {
      const mediaInboundRoot = join(resolve(home), 'media', 'inbound');
      const resolvedExpanded = isAbsolute(expanded) ? resolve(expanded) : null;
      if (resolvedExpanded && (resolvedExpanded === mediaInboundRoot || resolvedExpanded.startsWith(mediaInboundRoot + sep))) {
        const mediaLoc = workspacePathResolve(resolvedExpanded, mediaInboundRoot);
        assertNoSymlinkSync(mediaLoc.target, mediaLoc.base);
        const mediaInfo = statSyncSafe(mediaLoc.target);
        return { target: mediaLoc.target, relative: mediaLoc.relative, base: mediaLoc.base, info: mediaInfo };
      }
    }

    throw wsErr;
  }
}

function expandUserHomePath(p, env) {
  if (!p.startsWith('~/')) return p;
  const homeDir = env?.HOME || env?.USERPROFILE || process.env.HOME || process.env.USERPROFILE || '';
  return homeDir ? p.replace(/^~\//, `${homeDir}/`) : p;
}

function workspacePathResolve(p, base) {
  const target = isAbsolute(p) ? resolve(p) : resolve(base, p);
  const rel = relative(base, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    const err = new Error(`WORKSPACE_ACCESS_DENIED: Path "${p}" is outside the authorized directory.`);
    err.code = 'WORKSPACE_ACCESS_DENIED';
    throw err;
  }
  return { target, relative: rel || '.', base };
}

function statSyncSafe(target) {
  try { return statSync(target); } catch { return null; }
}

function assertNoSymlinkSync(target, base) {
  const rel = base ? relative(resolve(base), resolve(target)) : '';
  const segments = rel && !rel.startsWith('..') && !isAbsolute(rel)
    ? rel.split(sep).filter(Boolean)
    : null;
  if (segments && segments.length > 0) {
    let cursor = resolve(base);
    for (const seg of segments) {
      cursor = join(cursor, seg);
      let info;
      try { info = lstatSync(cursor); } catch { break; }
      if (info.isSymbolicLink()) {
        const err = new Error('WORKSPACE_SYMLINK_DENIED: Symlinked paths are not allowed.');
        err.code = 'WORKSPACE_SYMLINK_DENIED';
        throw err;
      }
    }
    return;
  }
  let info;
  try {
    info = lstatSync(target);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) {
    const err = new Error('WORKSPACE_SYMLINK_DENIED: Symlinked paths are not allowed.');
    err.code = 'WORKSPACE_SYMLINK_DENIED';
    throw err;
  }
}

/**
 * Async symlink guard (checks all path segments inside base).
 */
async function assertNoSymlink(target, base) {
  const rel = base ? relative(resolve(base), resolve(target)) : '';
  const segments = rel && !rel.startsWith('..') && !isAbsolute(rel)
    ? rel.split(sep).filter(Boolean)
    : null;
  if (segments && segments.length > 0) {
    let cursor = resolve(base);
    for (const seg of segments) {
      cursor = join(cursor, seg);
      let info;
      try { info = await lstatAsync(cursor); } catch { break; }
      if (info.isSymbolicLink()) {
        const err = new Error('WORKSPACE_SYMLINK_DENIED: Symlinked paths are not allowed.');
        err.code = 'WORKSPACE_SYMLINK_DENIED';
        throw err;
      }
    }
    return;
  }
  let info;
  try {
    info = await lstatAsync(target);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) {
    const err = new Error('WORKSPACE_SYMLINK_DENIED: Symlinked paths are not allowed.');
    err.code = 'WORKSPACE_SYMLINK_DENIED';
    throw err;
  }
}
