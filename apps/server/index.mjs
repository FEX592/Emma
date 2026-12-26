import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { mkdir, chmod, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadPrivateEnv } from './lib/env.mjs';
import { createLogger, installSignalLogFilter } from './lib/logger.mjs';
import { newSessionSecret } from './lib/security.mjs';
import { createApp } from './server.mjs';

if (!process.env.UV_THREADPOOL_SIZE) {
  const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus().length || 4);
  process.env.UV_THREADPOOL_SIZE = String(Math.min(128, Math.max(8, cpuCount * 2)));
}

const appLogger = createLogger();
installSignalLogFilter(appLogger);

dns.setDefaultResultOrder?.('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout?.(5000);

const TRANSIENT_NET_CODES = new Set([
  'ETIMEDOUT',
  'ENETUNREACH',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND'
]);

function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (TRANSIENT_NET_CODES.has(err.code)) return true;
  return Array.isArray(err.errors) && err.errors.some(inner => isTransientNetworkError(inner));
}

let serverListening = false;
let app = null;
let shuttingDown = false;
let shutdownPromise = null;

function signalExitCode(signal) {
  const map = { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143, SIGBREAK: 149 };
  return map[signal] || 1;
}

async function shutdown(reason = 'SIGTERM') {
  if (shuttingDown) {
    console.error(`\nForce exiting EMMA immediately (${reason}).`);
    try { app?.store?.close?.(); } catch {}
    process.exit(signalExitCode(reason));
    return;
  }
  shuttingDown = true;
  console.log(`\nReceived ${reason}; shutting down EMMA safely...`);

  const forceTimer = setTimeout(() => {
    console.error('Graceful shutdown timed out; forcing exit.');
    try { app?.store?.close?.(); } catch {}
    process.exit(1);
  }, 5000);
  forceTimer.unref?.();

  shutdownPromise = (async () => {
    try {
      if (app) {
        await app.close({ forceTimeoutMs: 3000 });
      }
      clearTimeout(forceTimer);
      console.log('EMMA stopped cleanly.');
      process.exit(0);
    } catch (error) {
      clearTimeout(forceTimer);
      console.error('Error during EMMA shutdown:', error?.message || error);
      try { app?.store?.close?.(); } catch {}
      process.exit(1);
    }
  })();

  return shutdownPromise;
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGBREAK']) {
  try {
    process.on(signal, () => { shutdown(signal); });
  } catch {}
}
process.on('message', (msg) => {
  if (msg === 'shutdown') shutdown('IPC_SHUTDOWN');
});

process.on('uncaughtException', (err) => {
  if (serverListening && isTransientNetworkError(err)) {
    console.error('Transient network error:', err?.message || err?.code || err);
    return;
  }
  console.error('Fatal uncaught exception:', err);
  if (shuttingDown) return;
  shuttingDown = true;
  const abortTimer = setTimeout(() => {
    try { app?.store?.close?.(); } catch {}
    process.exit(1);
  }, 1500);
  abortTimer.unref?.();
  Promise.resolve(app?.close({ forceTimeoutMs: 1000 }))
    .catch(() => {})
    .finally(() => {
      clearTimeout(abortTimer);
      process.exit(1);
    });
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason instanceof Error ? (reason.message || reason.code || reason) : reason);
});

const homeDir = resolve(process.env.HOME || os.homedir() || '.');
const rawHome = process.env.EMMA_HOME ? String(process.env.EMMA_HOME).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir) : resolve(homeDir, '.emma');
const home = resolve(rawHome);
await mkdir(home, { recursive: true, mode: 0o700 });
await chmod(home, 0o700).catch(() => {});
await loadPrivateEnv(resolve(home, '.env'));
if (shuttingDown) {
  if (shutdownPromise) await shutdownPromise;
  process.exit(0);
}
const rawAgentRoot = process.env.EMMA_AGENT_ROOT
  ? String(process.env.EMMA_AGENT_ROOT).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir)
  : resolve(homeDir, 'emma');
const agentRoot = resolve(rawAgentRoot);
await mkdir(agentRoot, { recursive: true, mode: 0o700 });

const isManagedContainer = Boolean(process.env.APPLET_ID || process.env.K_SERVICE);
const host = process.env.EMMA_HOST || (isManagedContainer ? '0.0.0.0' : '127.0.0.1');
const port = Number(process.env.EMMA_PORT || 3000);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('EMMA_PORT must be an integer from 1024 through 65535.');
const allowRemote = process.env.EMMA_ALLOW_REMOTE === '1' || process.env.EMMA_ALLOW_REMOTE === 'true';
if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !allowRemote && !isManagedContainer) {
  throw new Error('Refusing non-loopback bind; set EMMA_ALLOW_REMOTE=1 explicitly only behind authentication and TLS.');
}

const tokenFile = resolve(home, 'dashboard-token');
let dashboardToken = String(process.env.EMMA_DASHBOARD_TOKEN || '').trim();
let generatedToken = false;
if (!dashboardToken) {
  dashboardToken = (await readFile(tokenFile, 'utf8').catch(() => '')).trim();
}
if (!dashboardToken) {
  dashboardToken = newSessionSecret();
  await writeFile(tokenFile, `${dashboardToken}\n`, { mode: 0o600 });
  await chmod(tokenFile, 0o600).catch(() => {});
  generatedToken = true;
}

const trustedHosts = String(process.env.EMMA_TRUSTED_HOSTS || '')
  .split(',')
  .map(entry => entry.trim())
  .filter(Boolean);

let restartTimer = null;
app = await createApp({
  home,
  agentRoot,
  repoRoot: resolve('.'),
  host,
  port,
  allowRemote: allowRemote || isManagedContainer,
  trustedHosts,
  dashboardToken,
  authRequired: process.env.EMMA_AUTH_REQUIRED !== undefined
    ? (process.env.EMMA_AUTH_REQUIRED === '1' || process.env.EMMA_AUTH_REQUIRED === 'true')
    : (isManagedContainer ? Boolean(process.env.EMMA_DASHBOARD_TOKEN) : true),
  logger: appLogger,
  onRestartRequested: ({ reason = 'SELF_UPDATE_RESTART', delayMs = 1200 } = {}) => {
    if (shuttingDown || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      shutdown(reason);
    }, Math.max(50, delayMs));
    restartTimer.unref?.();
  }
});
if (shuttingDown) {
  await app.close({ forceTimeoutMs: 2000 });
  process.exit(0);
}
app.server.on('error', (err) => {
  console.error(`EMMA control plane failed to listen on http://${host}:${port}:`, err?.message || err);
  Promise.resolve(app?.close({ forceTimeoutMs: 1000 }))
    .catch(() => {})
    .finally(() => process.exit(1));
});
app.server.listen(port, host, () => {
  if (shuttingDown) return;
  serverListening = true;
  console.log(`EMMA control plane listening on http://${host}:${port} (adapter=${app.pairing.adapter.kind}; live WhatsApp integration=${app.pairing.adapter.liveIntegration ? 'enabled' : 'disabled'})`);
  if (generatedToken) {
    console.log(`Dashboard access token (created and saved to ${tokenFile}): ${dashboardToken}`);
  } else if (process.env.EMMA_DASHBOARD_TOKEN) {
    console.log('Dashboard login enabled via EMMA_DASHBOARD_TOKEN.');
  } else {
    console.log(`Dashboard login enabled (token file: ${tokenFile}).`);
  }
});
