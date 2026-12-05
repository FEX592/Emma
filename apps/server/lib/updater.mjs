import { execFile as cbExecFile, spawn as nodeSpawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { closeSync, openSync } from 'node:fs';
import { access, mkdir, readFile, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { redact } from './security.mjs';

const execFileAsync = promisify(cbExecFile);
const VALID_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;

export class UpdateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'UpdateError';
    this.code = code;
    this.details = details;
  }
}

export function coerceBool(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (clean === 'true' || clean === '1' || clean === 'yes') return true;
    if (clean === 'false' || clean === '0' || clean === 'no') return false;
  }
  return fallback;
}

export function isValidGitRef(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || !VALID_REF_RE.test(trimmed)) return false;
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/')) return false;
  if (trimmed.includes('..') || trimmed.includes('//') || trimmed.endsWith('.lock')) return false;
  return true;
}

export function sanitizeRemoteUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    return redact(parsed.toString());
  } catch {
    return redact(text.replace(/\/\/[^/@\s]+@/g, '//[REDACTED]@'));
  }
}

export const RESTART_SUPERVISOR_SCRIPT = [
  'REPO_ROOT="$1"',
  'WAIT_PID="$2"',
  'LOG_FILE="$3"',
  'EXTRA_PATH="$4"',
  'if [ -n "$EXTRA_PATH" ]; then',
  '  export PATH="$EXTRA_PATH:$PATH"',
  'fi',
  'exec >>"$LOG_FILE" 2>&1',
  'printf "[%s] EMMA restart supervisor started (waiting for pid=%s)\\n" "$(date -Is 2>/dev/null || date)" "$WAIT_PID"',
  'if [ -n "$WAIT_PID" ] && [ "$WAIT_PID" -gt 0 ] 2>/dev/null; then',
  '  i=0',
  '  while kill -0 "$WAIT_PID" 2>/dev/null; do',
  '    i=$((i + 1))',
  '    if [ "$i" -ge 80 ]; then',
  '      printf "[%s] Timeout waiting for previous EMMA process %s; proceeding\\n" "$(date -Is 2>/dev/null || date)" "$WAIT_PID"',
  '      break',
  '    fi',
  '    sleep 0.25',
  '  done',
  'fi',
  'sleep 0.2',
  'cd "$REPO_ROOT" || exit 1',
  'printf "[%s] Running: pnpm install && ./run.sh\\n" "$(date -Is 2>/dev/null || date)"',
  'pnpm install && exec ./run.sh'
].join('\n');

export function buildRestartSupervisorInvocation({ repoRoot, waitPid, logFile, extraPath = '' }) {
  return {
    command: 'bash',
    args: ['-c', RESTART_SUPERVISOR_SCRIPT, '--', String(repoRoot), String(waitPid), String(logFile), String(extraPath)]
  };
}

async function defaultExecFile(file, args, options = {}) {
  return execFileAsync(file, args, { maxBuffer: 1024 * 1024, ...options });
}

function formatExecError(error) {
  const parts = [error?.stderr, error?.stdout, error?.message]
    .map(v => String(v || '').trim())
    .filter(Boolean);
  return redact(parts.join(' | ').slice(0, 500) || 'Command failed');
}

export class SystemUpdater {
  #activeRun = null;

  constructor({
    repoRoot = resolve('.'),
    home = process.env.EMMA_HOME || resolve(process.env.HOME || '.', '.emma'),
    store = null,
    logger = null,
    execFileImpl = defaultExecFile,
    spawnImpl = nodeSpawn,
    pid = process.pid,
    restartDelayMs = 1200,
    onShutdownRequested = null
  } = {}) {
    this.repoRoot = resolve(repoRoot);
    this.home = resolve(home);
    this.store = store;
    this.logger = logger;
    this.execFile = execFileImpl;
    this.spawn = spawnImpl;
    this.pid = pid;
    this.restartDelayMs = Number.isInteger(restartDelayMs) && restartDelayMs >= 0 ? restartDelayMs : 1200;
    this.onShutdownRequested = onShutdownRequested;
  }

  get inProgress() {
    return Boolean(this.#activeRun);
  }

  get logFilePath() {
    return join(this.home, 'logs', 'update-restart.log');
  }

  async #runCmd(bin, args, { timeout = 30_000, env = process.env } = {}) {
    return this.execFile(bin, args, { cwd: this.repoRoot, timeout, env });
  }

  async #hasRunScript() {
    const target = join(this.repoRoot, 'run.sh');
    const info = await stat(target).catch(() => null);
    if (!info?.isFile()) return false;
    try {
      await access(target, fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  async #readPackageVersion() {
    try {
      const raw = await readFile(join(this.repoRoot, 'package.json'), 'utf8');
      return JSON.parse(raw)?.version || '0.1.0';
    } catch {
      return '0.1.0';
    }
  }

  async #resolvePnpm() {
    try {
      const res = await this.#runCmd('pnpm', ['--version'], { timeout: 10_000 });
      const version = String(res?.stdout || '').trim();
      let binDir = '';
      try {
        const whichRes = await this.#runCmd('which', ['pnpm'], { timeout: 5_000 });
        const found = String(whichRes?.stdout || '').trim().split(/\r?\n/)[0];
        if (found) binDir = dirname(found);
      } catch {}
      return { available: true, bin: 'pnpm', version: version || 'unknown', binDir };
    } catch {
      return { available: false, bin: 'pnpm', version: null, binDir: '' };
    }
  }

  async #git(args, timeout = 30_000) {
    return this.#runCmd('git', args, { timeout });
  }

  async #isGitRepo() {
    const dotGit = await stat(join(this.repoRoot, '.git')).catch(() => null);
    if (!dotGit) return false;
    try {
      const out = await this.#git(['rev-parse', '--is-inside-work-tree'], 8_000);
      return String(out?.stdout || '').trim() === 'true';
    } catch {
      return false;
    }
  }

  async #resolveRemoteAndBranch({ remote, branch } = {}) {
    if (remote !== undefined && remote !== '' && !isValidGitRef(remote)) {
      throw new UpdateError('GIT_REMOTE_INVALID', 'Invalid git remote name.');
    }
    if (branch !== undefined && branch !== '' && !isValidGitRef(branch)) {
      throw new UpdateError('GIT_BRANCH_INVALID', 'Invalid git branch name.');
    }

    const currentBranchRes = await this.#git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
    const currentBranch = String(currentBranchRes?.stdout || '').trim();
    const resolvedBranch = (branch && branch.trim()) || (currentBranch && currentBranch !== 'HEAD' ? currentBranch : '');

    let resolvedRemote = remote && remote.trim() ? remote.trim() : '';
    if (!resolvedRemote && resolvedBranch) {
      const cfgRemote = await this.#git(['config', '--get', `branch.${resolvedBranch}.remote`]).catch(() => null);
      resolvedRemote = String(cfgRemote?.stdout || '').trim();
    }
    if (!resolvedRemote) {
      const remotesRes = await this.#git(['remote']).catch(() => null);
      const remotes = String(remotesRes?.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      resolvedRemote = remotes.includes('origin') ? 'origin' : (remotes[0] || '');
    }

    if (resolvedRemote && !isValidGitRef(resolvedRemote)) {
      throw new UpdateError('GIT_REMOTE_INVALID', 'Invalid resolved git remote name.');
    }
    if (resolvedBranch && !isValidGitRef(resolvedBranch)) {
      throw new UpdateError('GIT_BRANCH_INVALID', 'Invalid resolved git branch name.');
    }

    return { remote: resolvedRemote, branch: resolvedBranch };
  }

  async getStatus() {
    const [appVersion, runScriptPresent, pnpmInfo, gitVersionRes, isGitRepo] = await Promise.all([
      this.#readPackageVersion(),
      this.#hasRunScript(),
      this.#resolvePnpm(),
      this.#git(['--version'], 5_000).catch(() => null),
      this.#isGitRepo()
    ]);

    const gitAvailable = Boolean(gitVersionRes);
    const lastCheck = this.store?.getSetting?.('system.lastUpdateCheck') || null;
    const lastUpdate = this.store?.getSetting?.('system.lastUpdate') || null;
    const base = {
      ok: true,
      appVersion,
      repoRoot: this.repoRoot,
      runScriptPresent,
      gitAvailable,
      isGitRepo,
      pnpmAvailable: pnpmInfo.available,
      pnpmVersion: pnpmInfo.version,
      restartAvailable: Boolean(runScriptPresent && pnpmInfo.available && typeof this.onShutdownRequested === 'function'),
      inProgress: this.inProgress,
      branch: null,
      commit: null,
      shortCommit: null,
      commitSubject: null,
      commitDate: null,
      remote: null,
      remoteUrl: null,
      dirty: false,
      dirtyFilesCount: 0,
      dirtyFiles: [],
      behindCount: lastCheck?.behindCount ?? null,
      aheadCount: lastCheck?.aheadCount ?? null,
      updateAvailable: Boolean(lastCheck?.updateAvailable),
      incomingCommits: Array.isArray(lastCheck?.incomingCommits) ? lastCheck.incomingCommits : [],
      lastCheckedAt: lastCheck?.checkedAt || null,
      lastUpdate
    };

    if (!gitAvailable || !isGitRepo) {
      return base;
    }

    const [headRes, shortRes, logRes, statusRes, refInfo] = await Promise.all([
      this.#git(['rev-parse', 'HEAD']).catch(() => null),
      this.#git(['rev-parse', '--short', 'HEAD']).catch(() => null),
      this.#git(['log', '-1', '--format=%s%n%cI']).catch(() => null),
      this.#git(['status', '--porcelain']).catch(() => null),
      this.#resolveRemoteAndBranch().catch(() => ({ remote: '', branch: '' }))
    ]);

    const logLines = String(logRes?.stdout || '').trim().split(/\r?\n/);
    const dirtyLines = String(statusRes?.stdout || '').split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean);
    const dirtyFiles = dirtyLines.slice(0, 20).map(line => line.slice(3).trim() || line.trim());

    let remoteUrl = null;
    if (refInfo.remote) {
      const urlRes = await this.#git(['remote', 'get-url', refInfo.remote]).catch(() => null);
      const rawUrl = String(urlRes?.stdout || '').trim();
      if (rawUrl) remoteUrl = sanitizeRemoteUrl(rawUrl);
    }

    return {
      ...base,
      branch: refInfo.branch || null,
      commit: String(headRes?.stdout || '').trim() || null,
      shortCommit: String(shortRes?.stdout || '').trim() || null,
      commitSubject: logLines[0] || null,
      commitDate: logLines[1] || null,
      remote: refInfo.remote || null,
      remoteUrl,
      dirty: dirtyLines.length > 0,
      dirtyFilesCount: dirtyLines.length,
      dirtyFiles
    };
  }

  async checkForUpdates({ remote, branch } = {}) {
    const status = await this.getStatus();
    if (!status.gitAvailable) throw new UpdateError('GIT_NOT_FOUND', 'git is not installed in this environment.');
    if (!status.isGitRepo) throw new UpdateError('NOT_GIT_REPO', 'This installation directory is not a git repository; cannot fetch git updates.');

    const resolved = await this.#resolveRemoteAndBranch({ remote, branch });
    if (!resolved.remote) {
      throw new UpdateError('GIT_CHECK_FAILED', 'No git remote is configured for this repository.');
    }

    try {
      const fetchArgs = resolved.branch
        ? ['fetch', '--prune', resolved.remote, `+refs/heads/${resolved.branch}:refs/remotes/${resolved.remote}/${resolved.branch}`]
        : ['fetch', '--prune', resolved.remote];
      await this.#git(fetchArgs, 45_000);
    } catch (error) {
      throw new UpdateError('GIT_CHECK_FAILED', `git fetch failed: ${formatExecError(error)}`);
    }

    const compareTarget = resolved.branch ? `${resolved.remote}/${resolved.branch}` : 'FETCH_HEAD';
    let behindCount = 0;
    let aheadCount = 0;
    let incomingCommits = [];

    try {
      const countRes = await this.#git(['rev-list', '--left-right', '--count', `HEAD...${compareTarget}`], 15_000);
      const parts = String(countRes?.stdout || '').trim().split(/\s+/);
      aheadCount = Number.parseInt(parts[0] || '0', 10) || 0;
      behindCount = Number.parseInt(parts[1] || '0', 10) || 0;
      if (behindCount > 0) {
        const logRes = await this.#git(['log', '--format=%h%x09%s', '-n', '12', `HEAD..${compareTarget}`], 15_000);
        incomingCommits = String(logRes?.stdout || '')
          .split(/\r?\n/)
          .filter(Boolean)
          .map(line => {
            const [hash, ...rest] = line.split('\t');
            return { hash: hash || '', subject: rest.join('\t') || '' };
          });
      }
    } catch (error) {
      throw new UpdateError('GIT_CHECK_FAILED', `Could not compare local HEAD with ${compareTarget}: ${formatExecError(error)}`);
    }

    const checkRecord = {
      checkedAt: new Date().toISOString(),
      remote: resolved.remote,
      branch: resolved.branch || status.branch,
      compareTarget,
      behindCount,
      aheadCount,
      updateAvailable: behindCount > 0,
      incomingCommits
    };
    this.store?.setSetting?.('system.lastUpdateCheck', checkRecord);
    this.store?.audit?.({
      action: 'system.update.check',
      details: { remote: checkRecord.remote, branch: checkRecord.branch, behindCount, aheadCount }
    });

    const refreshed = await this.getStatus();
    return { ...refreshed, ...checkRecord };
  }

  async #withLock(fn) {
    if (this.#activeRun) {
      throw new UpdateError('UPDATE_IN_PROGRESS', 'An update or restart operation is already in progress.');
    }
    const work = Promise.resolve().then(fn);
    this.#activeRun = work;
    try {
      return await work;
    } finally {
      if (this.#activeRun === work) this.#activeRun = null;
    }
  }

  async spawnDetachedRestart() {
    if (!(await this.#hasRunScript())) {
      throw new UpdateError('RUN_SCRIPT_NOT_FOUND', 'run.sh was not found in the EMMA repository root.');
    }
    const pnpmInfo = await this.#resolvePnpm();
    if (!pnpmInfo.available) {
      throw new UpdateError('PNPM_NOT_FOUND', 'pnpm is not installed or not on PATH.');
    }

    const logDir = dirname(this.logFilePath);
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    const extraPathEntries = [dirname(process.execPath), pnpmInfo.binDir].filter(Boolean);
    const extraPath = [...new Set(extraPathEntries)].join(delimiter);
    const { command, args } = buildRestartSupervisorInvocation({
      repoRoot: this.repoRoot,
      waitPid: this.pid,
      logFile: this.logFilePath,
      extraPath
    });

    let logFd = null;
    try {
      logFd = openSync(this.logFilePath, 'a', 0o600);
      const child = this.spawn(command, args, {
        cwd: this.repoRoot,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          ...(extraPath ? { PATH: `${extraPath}${delimiter}${process.env.PATH || ''}` } : {})
        }
      });
      if (!child || typeof child.unref !== 'function') {
        throw new Error('spawn did not return a child process.');
      }
      child.unref();
      return { spawned: true, supervisorPid: child.pid || null, logFile: this.logFilePath, command: 'pnpm install && ./run.sh' };
    } catch (error) {
      throw new UpdateError('RESTART_SPAWN_FAILED', `Could not launch detached restart runner: ${formatExecError(error)}`);
    } finally {
      if (logFd !== null) {
        try { closeSync(logFd); } catch {}
      }
    }
  }

  async applyUpdate({
    remote,
    branch,
    allowDirty = false,
    restart = true,
    conversationId = null,
    actorId = null,
    source = 'tool'
  } = {}) {
    return this.#withLock(async () => {
      const shouldRestart = coerceBool(restart, true);
      const permitDirty = coerceBool(allowDirty, false);
      const status = await this.getStatus();

      if (!status.gitAvailable) throw new UpdateError('GIT_NOT_FOUND', 'git is not installed in this environment.');
      if (!status.isGitRepo) throw new UpdateError('NOT_GIT_REPO', 'This installation directory is not a git repository; cannot pull updates.');
      if (!status.pnpmAvailable) throw new UpdateError('PNPM_NOT_FOUND', 'pnpm is required to install dependencies after updating.');
      if (shouldRestart && !status.runScriptPresent) {
        throw new UpdateError('RUN_SCRIPT_NOT_FOUND', 'run.sh was not found in the EMMA repository root.');
      }
      if (shouldRestart && typeof this.onShutdownRequested !== 'function') {
        throw new UpdateError('RESTART_UNAVAILABLE', 'Process restart handler is not wired into this runtime instance.');
      }

      if (status.dirty && !permitDirty) {
        throw new UpdateError(
          'GIT_DIRTY_WORKING_TREE',
          `Working tree has ${status.dirtyFilesCount} uncommitted change(s): ${status.dirtyFiles.slice(0, 6).join(', ')}. Commit/stash them or set allowDirty=true to continue.`,
          { dirtyFiles: status.dirtyFiles }
        );
      }

      const resolved = await this.#resolveRemoteAndBranch({ remote, branch });
      if (!resolved.remote) {
        throw new UpdateError('GIT_PULL_FAILED', 'No git remote is configured for this repository.');
      }

      const beforeCommit = status.commit;
      const pullArgs = resolved.branch
        ? ['pull', '--ff-only', resolved.remote, resolved.branch]
        : ['pull', '--ff-only', resolved.remote];

      let pullStdout = '';
      try {
        const pullRes = await this.#git(pullArgs, 90_000);
        pullStdout = redact(String(pullRes?.stdout || '').trim());
      } catch (error) {
        const detail = formatExecError(error);
        this.store?.diagnostic?.({
          level: 'error',
          code: 'SYSTEM_UPDATE_PULL_FAILED',
          summary: `git pull --ff-only failed; EMMA stayed online. ${detail}`
        });
        throw new UpdateError('GIT_PULL_FAILED', `git pull failed (EMMA stayed online): ${detail}`);
      }

      const afterRes = await this.#git(['rev-parse', 'HEAD'], 8_000).catch(() => null);
      const afterCommit = String(afterRes?.stdout || '').trim() || beforeCommit;
      const updated = Boolean(beforeCommit && afterCommit && beforeCommit !== afterCommit);

      let commitsSummary = [];
      if (updated) {
        const logRes = await this.#git(['log', '--format=%h%x09%s', '-n', '10', `${beforeCommit}..${afterCommit}`], 15_000).catch(() => null);
        commitsSummary = String(logRes?.stdout || '')
          .split(/\r?\n/)
          .filter(Boolean)
          .map(line => {
            const [hash, ...rest] = line.split('\t');
            return { hash: hash || '', subject: rest.join('\t') || '' };
          });
      }

      try {
        await this.#runCmd('pnpm', ['install'], { timeout: 180_000 });
      } catch (error) {
        const detail = formatExecError(error);
        this.store?.diagnostic?.({
          level: 'error',
          code: 'SYSTEM_UPDATE_PNPM_FAILED',
          summary: `pnpm install failed after pull; EMMA aborted restart and stayed online. ${detail}`
        });
        throw new UpdateError('PNPM_INSTALL_FAILED', `pnpm install failed (aborted restart so EMMA stayed online): ${detail}`, {
          previousCommit: beforeCommit,
          currentCommit: afterCommit
        });
      }

      const updateMeta = {
        updatedAt: new Date().toISOString(),
        previousCommit: beforeCommit,
        currentCommit: afterCommit,
        updated,
        remote: resolved.remote,
        branch: resolved.branch || status.branch,
        source,
        commitsSummary
      };
      this.store?.setSetting?.('system.lastUpdate', updateMeta);
      this.store?.setSetting?.('system.lastUpdateCheck', {
        checkedAt: updateMeta.updatedAt,
        remote: updateMeta.remote,
        branch: updateMeta.branch,
        behindCount: 0,
        aheadCount: 0,
        updateAvailable: false,
        incomingCommits: []
      });
      this.store?.audit?.({
        action: 'system.update.apply',
        details: {
          updated,
          previousCommit: beforeCommit,
          currentCommit: afterCommit,
          restarting: shouldRestart,
          source
        }
      });

      if (!shouldRestart) {
        return {
          ok: true,
          updated,
          restarting: false,
          previousCommit: beforeCommit,
          currentCommit: afterCommit,
          branch: updateMeta.branch,
          remote: updateMeta.remote,
          pullOutput: pullStdout,
          commitsSummary,
          pnpmInstalled: true,
          message: updated
            ? `Updated from ${beforeCommit?.slice(0, 7)} to ${afterCommit?.slice(0, 7)} and ran pnpm install (restart skipped).`
            : 'Already up to date; verified pnpm install (restart skipped).'
        };
      }

      const pendingMarker = {
        kind: 'update',
        source,
        conversationId: conversationId || null,
        actorId: actorId || null,
        previousCommit: beforeCommit,
        targetCommit: afterCommit,
        updated,
        requestedAt: new Date().toISOString()
      };
      this.store?.setSetting?.('system.pendingUpdateRestart', pendingMarker);

      let supervisor;
      try {
        supervisor = await this.spawnDetachedRestart();
      } catch (error) {
        this.store?.setSetting?.('system.pendingUpdateRestart', null);
        throw error;
      }

      this.logger?.info?.('SYSTEM', 'Scheduling EMMA shutdown for detached update restart', {
        previousCommit: beforeCommit?.slice(0, 7),
        targetCommit: afterCommit?.slice(0, 7),
        logFile: supervisor.logFile
      });
      this.onShutdownRequested({ reason: 'SELF_UPDATE_RESTART', delayMs: this.restartDelayMs });

      return {
        ok: true,
        updated,
        restarting: true,
        previousCommit: beforeCommit,
        currentCommit: afterCommit,
        branch: updateMeta.branch,
        remote: updateMeta.remote,
        pullOutput: pullStdout,
        commitsSummary,
        pnpmInstalled: true,
        command: supervisor.command,
        logFile: supervisor.logFile,
        message: updated
          ? `Pulled ${commitsSummary.length || 'new'} update(s) (${beforeCommit?.slice(0, 7)} -> ${afterCommit?.slice(0, 7)}), ran pnpm install, and scheduled detached restart via pnpm install && ./run.sh.`
          : 'Already on the latest commit; ran pnpm install and scheduled detached restart via pnpm install && ./run.sh.'
      };
    });
  }

  async restartService({ conversationId = null, actorId = null, source = 'tool' } = {}) {
    return this.#withLock(async () => {
      if (!(await this.#hasRunScript())) {
        throw new UpdateError('RUN_SCRIPT_NOT_FOUND', 'run.sh was not found in the EMMA repository root.');
      }
      const pnpmInfo = await this.#resolvePnpm();
      if (!pnpmInfo.available) {
        throw new UpdateError('PNPM_NOT_FOUND', 'pnpm is required to run pnpm install && ./run.sh.');
      }
      if (typeof this.onShutdownRequested !== 'function') {
        throw new UpdateError('RESTART_UNAVAILABLE', 'Process restart handler is not wired into this runtime instance.');
      }

      const currentHead = (await this.#isGitRepo())
        ? String((await this.#git(['rev-parse', 'HEAD']).catch(() => null))?.stdout || '').trim() || null
        : null;

      this.store?.setSetting?.('system.pendingUpdateRestart', {
        kind: 'restart',
        source,
        conversationId: conversationId || null,
        actorId: actorId || null,
        previousCommit: currentHead,
        targetCommit: currentHead,
        updated: false,
        requestedAt: new Date().toISOString()
      });
      this.store?.audit?.({
        action: 'system.restart',
        details: { source, commit: currentHead }
      });

      let supervisor;
      try {
        supervisor = await this.spawnDetachedRestart();
      } catch (error) {
        this.store?.setSetting?.('system.pendingUpdateRestart', null);
        throw error;
      }

      this.logger?.info?.('SYSTEM', 'Scheduling EMMA shutdown for detached restart', {
        logFile: supervisor.logFile
      });
      this.onShutdownRequested({ reason: 'SELF_RESTART', delayMs: this.restartDelayMs });

      return {
        ok: true,
        restarting: true,
        command: supervisor.command,
        logFile: supervisor.logFile,
        commit: currentHead,
        message: 'Detached restart launched; EMMA is shutting down now so pnpm install && ./run.sh can start cleanly.'
      };
    });
  }
}
