import os from 'node:os';
import { existsSync, statSync, statfsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { resolveShell } from '../apps/server/lib/security.mjs';

const checks = [];
const record = (name, ok, detail, fix = '') => {
  checks.push({ name, ok, detail, fix });
  const mark = ok ? 'OK  ' : 'WARN';
  console.log(`[${mark}] ${name}: ${detail}${!ok && fix ? `\n       Fix: ${fix}` : ''}`);
};

const [maj, min] = process.versions.node.split('.').map(n => Number.parseInt(n, 10) || 0);
const nodeOk = maj > 22 || (maj === 22 && min >= 13);
record('Node.js', nodeOk, `v${process.versions.node}`, 'Install Node.js >= 22.13.0.');

try {
  await import('node:sqlite');
  record('SQLite (node:sqlite)', true, 'available');
} catch (err) {
  record('SQLite (node:sqlite)', false, err?.message || 'unavailable', 'Upgrade to Node.js >= 22.13.0 with built-in node:sqlite.');
}

const shell = resolveShell(process.env);
record('Shell', Boolean(shell), shell, 'Set SHELL or ensure /bin/sh or /usr/bin/sh exists.');

const checkCmd = (name, cmd, args = ['--version'], fix = '') => {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\r?\n/)[0];
    record(name, true, out || 'found');
  } catch {
    record(name, false, 'not found', fix);
  }
};

checkCmd('python3', 'python3', ['--version'], 'Optional for run_python tool; install python3 via your package manager.');
checkCmd('ffmpeg', 'ffmpeg', ['-version'], 'Optional for voice note/media conversion; install ffmpeg if you use audio/media tools.');
checkCmd('pnpm', 'pnpm', ['--version'], 'Optional if using npm; install pnpm >= 11.25.0 (curl -fsSL https://get.pnpm.io/install.sh | sh -).');

const totalMb = Math.round(os.totalmem() / (1024 * 1024));
const freeMb = Math.round(os.freemem() / (1024 * 1024));
record('Memory', totalMb >= 512, `${freeMb} MB free / ${totalMb} MB total`, 'Low-memory hosts (<512 MB) should keep concurrency minimal and avoid heavy local tools.');

const homeDir = resolve(process.env.HOME || os.homedir() || '.');
const emmaHome = resolve(
  process.env.EMMA_HOME
    ? String(process.env.EMMA_HOME).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir)
    : resolve(homeDir, '.emma')
);

if (existsSync(emmaHome)) {
  const mode = statSync(emmaHome).mode & 0o777;
  const privateOk = (mode & 0o077) === 0;
  record('EMMA_HOME permissions', privateOk, `${emmaHome} (mode 0${mode.toString(8)})`, `Run: chmod 700 "${emmaHome}"`);
} else {
  record('EMMA_HOME permissions', true, `${emmaHome} (not created yet; will be created with mode 0700)`);
}

try {
  const fs = statfsSync(existsSync(emmaHome) ? emmaHome : process.cwd());
  const freeDiskMb = Math.round((Number(fs.bavail) * Number(fs.bsize)) / (1024 * 1024));
  record('Free disk', freeDiskMb >= 256, `${freeDiskMb} MB free`, 'Free at least 256 MB for SQLite state, logs, and temporary media.');
} catch {
  record('Free disk', true, 'unable to query statfs on this filesystem');
}

const checkNet = process.env.EMMA_DOCTOR_OFFLINE !== '1';
if (checkNet) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://web.whatsapp.com/sw.js', { method: 'HEAD', signal: controller.signal });
    clearTimeout(timer);
    record('WhatsApp reachability', res.ok || res.status < 500, `HTTP ${res.status} from web.whatsapp.com/sw.js`, 'Check outbound HTTPS, DNS, or proxy settings.');
  } catch (err) {
    record('WhatsApp reachability', false, err?.message || 'unreachable', 'Check outbound HTTPS, DNS, firewall, or proxy settings.');
  }
}

try {
  const { detectHostCapabilities } = await import('../apps/sandbox/detect.mjs');
  const caps = await detectHostCapabilities({ skipLiveProbes: process.env.EMMA_DOCTOR_OFFLINE === '1' });
  const envLabel = [caps.env?.distroName || caps.env?.os || 'linux', caps.env?.isGvisor ? 'gvisor' : null, caps.env?.isTermux ? 'termux' : null, caps.env?.isProot ? 'proot' : null, caps.env?.isWsl ? 'wsl' : null].filter(Boolean).join(', ');
  const available = [
    caps.capabilities?.qemu?.available && caps.capabilities?.kvm?.available ? 'vm' : null,
    caps.capabilities?.podman?.available ? 'podman' : null,
    caps.capabilities?.docker?.available ? 'docker' : null,
    caps.capabilities?.bwrap?.available ? 'bwrap' : null,
    caps.capabilities?.namespaces?.user && caps.capabilities?.namespaces?.mount ? 'namespaces' : null,
    caps.capabilities?.proot?.available ? 'proot' : null
  ].filter(Boolean);
  record('Sandbox backends', available.length > 0, `${envLabel}; available: ${available.length ? available.join(', ') : 'host-limited only'}`, 'Optional: install bubblewrap, podman, docker, or qemu for stronger isolation.');
} catch (err) {
  record('Sandbox backends', true, `skipped (${err?.message || 'error'})`);
}

const resourcesHome = resolve(emmaHome, 'resources');
record('Resources registry', true, existsSync(resourcesHome) ? `${resourcesHome} (initialized)` : `${resourcesHome} (will initialize on first run)`);

const failedRequired = checks.filter(c => !c.ok && ['Node.js', 'SQLite (node:sqlite)', 'Shell'].includes(c.name));
if (failedRequired.length > 0) {
  process.exitCode = 1;
}
