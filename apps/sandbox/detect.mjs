import os from 'node:os';
import { execFile } from 'node:child_process';
import { access, constants as fsConstants, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

function execProbe(cmd, args = [], timeoutMs = 1500) {
  return new Promise(resolvePromise => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          resolvePromise({
            ok: false,
            code: err.code ?? null,
            stdout: String(stdout || '').trim(),
            stderr: String(stderr || err.message || '').trim()
          });
        } else {
          resolvePromise({
            ok: true,
            code: 0,
            stdout: String(stdout || '').trim(),
            stderr: String(stderr || '').trim()
          });
        }
      });
    } catch (err) {
      resolvePromise({ ok: false, code: err?.code ?? null, stdout: '', stderr: String(err?.message || '') });
    }
  });
}

async function whichBinary(name, pathEnv = process.env.PATH || '') {
  const dirs = String(pathEnv || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = resolve(dir, name);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function parseOsRelease(text = '') {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return {
    id: (out.ID || '').toLowerCase() || null,
    idLike: (out.ID_LIKE || '').toLowerCase().split(/\s+/).filter(Boolean),
    name: out.NAME || null,
    prettyName: out.PRETTY_NAME || out.NAME || null,
    versionId: out.VERSION_ID || null
  };
}

export function classifyEnvironment({
  platform = process.platform,
  release = os.release(),
  osRelease = {},
  env = process.env,
  procVersion = '',
  procStatus = ''
} = {}) {
  const relLower = String(release || '').toLowerCase();
  const verLower = String(procVersion || '').toLowerCase();
  const prefix = String(env?.PREFIX || '');
  const isTermux = Boolean(env?.TERMUX_VERSION || prefix.includes('com.termux'));
  const isProot = Boolean(
    env?.PROOT_TMP_DIR
    || env?.PROOT_L2S_DIR
    || /proot/i.test(String(env?.LD_PRELOAD || ''))
    || existsSync('/.proot-distro')
  );
  const isWsl = Boolean(
    env?.WSL_DISTRO_NAME
    || env?.WSL_INTEROP
    || relLower.includes('microsoft')
    || verLower.includes('microsoft')
  );
  const isGvisor = relLower.includes('gvisor') || verLower.includes('gvisor');
  const isAndroid = isTermux || relLower.includes('android') || existsSync('/system/build.prop');
  const isContainer = Boolean(
    env?.APPLET_ID
    || env?.K_SERVICE
    || existsSync('/.dockerenv')
    || existsSync('/run/.containerenv')
    || isGvisor
  );

  let family = 'linux-unknown';
  const id = String(osRelease?.id || '').toLowerCase();
  const idLike = Array.isArray(osRelease?.idLike) ? osRelease.idLike : [];
  const matches = token => id === token || idLike.includes(token);

  if (isTermux) family = 'termux';
  else if (matches('alpine')) family = 'alpine';
  else if (matches('ubuntu')) family = 'ubuntu';
  else if (matches('debian')) family = 'debian';
  else if (matches('fedora') || matches('rhel') || matches('centos') || matches('rocky') || matches('alma')) family = 'fedora-rhel';
  else if (matches('arch') || matches('manjaro') || matches('endeavouros')) family = 'arch';
  else if (matches('opensuse') || matches('suse')) family = 'opensuse';
  else if (matches('void')) family = 'void';
  else if (platform === 'linux') family = 'linux-generic';
  else family = platform;

  const statusMap = {};
  for (const line of String(procStatus || '').split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z]+):\s*(.+)$/);
    if (m) statusMap[m[1]] = m[2].trim();
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const seccompMode = statusMap.Seccomp !== undefined ? Number(statusMap.Seccomp) : null;
  const noNewPrivs = statusMap.NoNewPrivs === '1';
  const capEff = statusMap.CapEff || null;

  return {
    platform,
    arch: process.arch,
    kernelRelease: release,
    distro: osRelease?.id ? osRelease : { id: family, idLike: [], name: family, prettyName: osRelease?.prettyName || family, versionId: null },
    family,
    flags: {
      isTermux,
      isProot,
      isWsl,
      isGvisor,
      isAndroid,
      isContainer,
      isRoot: uid === 0
    },
    process: {
      uid,
      gid: typeof process.getgid === 'function' ? process.getgid() : null,
      capEff,
      noNewPrivs,
      seccompMode
    }
  };
}

const KNOWN_BINARIES = [
  'unshare', 'nsenter', 'bwrap', 'proot', 'docker', 'podman', 'firejail',
  'systemd-run', 'prlimit', 'taskset', 'mount', 'umount', 'chroot',
  'qemu-system-x86_64', 'qemu-system-aarch64',
  'sh', 'bash', 'git', 'python3', 'pip3', 'node', 'npm', 'pnpm',
  'gcc', 'clang', 'make', 'cargo', 'go', 'java', 'adb', 'gradle', 'flutter',
  'apt-get', 'apk', 'dnf', 'pacman', 'zypper', 'xbps-install', 'pkg', 'curl'
];

function detectPackageManagers(binaries, environment) {
  const candidates = [];
  if (environment.flags.isTermux && binaries.pkg) candidates.push({ id: 'pkg', path: binaries.pkg, rootRequired: false });
  if (binaries.apk) candidates.push({ id: 'apk', path: binaries.apk, rootRequired: !environment.flags.isRoot });
  if (binaries['apt-get']) candidates.push({ id: 'apt-get', path: binaries['apt-get'], rootRequired: !environment.flags.isRoot });
  if (binaries.dnf) candidates.push({ id: 'dnf', path: binaries.dnf, rootRequired: !environment.flags.isRoot });
  if (binaries.pacman) candidates.push({ id: 'pacman', path: binaries.pacman, rootRequired: !environment.flags.isRoot });
  if (binaries.zypper) candidates.push({ id: 'zypper', path: binaries.zypper, rootRequired: !environment.flags.isRoot });
  if (binaries['xbps-install']) candidates.push({ id: 'xbps-install', path: binaries['xbps-install'], rootRequired: !environment.flags.isRoot });
  return candidates;
}

async function detectCgroups() {
  try {
    const entries = await readdir('/sys/fs/cgroup');
    const hasV2Controllers = existsSync('/sys/fs/cgroup/cgroup.controllers');
    let controllers = [];
    if (hasV2Controllers) {
      const raw = await readFile('/sys/fs/cgroup/cgroup.controllers', 'utf8').catch(() => '');
      controllers = raw.trim().split(/\s+/).filter(Boolean);
    }
    return {
      present: entries.length > 0,
      version: hasV2Controllers ? 2 : (entries.length > 0 ? 1 : 0),
      controllers,
      delegated: false
    };
  } catch {
    return { present: false, version: 0, controllers: [], delegated: false };
  }
}

export async function detectHostCapabilities({ env = process.env, probeRunner = execProbe, binaryFinder = whichBinary, skipLiveProbes = false } = {}) {
  const [osReleaseText, procVersion, procStatus, cgroups] = await Promise.all([
    readFile('/etc/os-release', 'utf8').catch(() => ''),
    readFile('/proc/version', 'utf8').catch(() => ''),
    readFile('/proc/self/status', 'utf8').catch(() => ''),
    detectCgroups()
  ]);

  const osRelease = parseOsRelease(osReleaseText);
  const environment = classifyEnvironment({ osRelease, env, procVersion, procStatus });

  const binaries = {};
  await Promise.all(KNOWN_BINARIES.map(async name => {
    binaries[name] = await binaryFinder(name, env?.PATH || '');
  }));

  const kvmAccessible = await access('/dev/kvm', fsConstants.R_OK | fsConstants.W_OK).then(() => true, () => false);
  const qemuBinary = binaries['qemu-system-x86_64'] || binaries['qemu-system-aarch64'] || null;

  const probes = {
    unshareUser: false,
    unshareMount: false,
    unsharePid: false,
    unshareNet: false,
    unshareUts: false,
    unshareIpc: false,
    unshareAll: false,
    mountBind: false,
    prlimit: false,
    bwrap: false,
    proot: false,
    docker: false,
    dockerRootless: false,
    podman: false,
    podmanRootless: false,
    vm: false,
    kvm: kvmAccessible
  };
  const probeDetails = {};

  if (!skipLiveProbes) {
    const tasks = [];

    if (binaries.unshare) {
      tasks.push(probeRunner(binaries.unshare, ['--user', '--map-root-user', 'true'], 1500).then(async r => {
        probes.unshareUser = r.ok;
        if (!r.ok) { probeDetails.unshareUser = r.stderr || 'failed'; return; }
        const sub = await Promise.all([
          probeRunner(binaries.unshare, ['--user', '--map-root-user', '--mount', 'true'], 1500),
          probeRunner(binaries.unshare, ['--user', '--map-root-user', '--pid', '--fork', 'true'], 1500),
          probeRunner(binaries.unshare, ['--user', '--map-root-user', '--net', 'true'], 1500),
          probeRunner(binaries.unshare, ['--user', '--map-root-user', '--uts', 'true'], 1500),
          probeRunner(binaries.unshare, ['--user', '--map-root-user', '--ipc', 'true'], 1500)
        ]);
        probes.unshareMount = sub[0].ok;
        probes.unsharePid = sub[1].ok;
        probes.unshareNet = sub[2].ok;
        probes.unshareUts = sub[3].ok;
        probes.unshareIpc = sub[4].ok;
        probes.unshareAll = probes.unshareMount && probes.unsharePid && probes.unshareNet && probes.unshareUts && probes.unshareIpc;
        if (probes.unshareMount) {
          const bindProbe = await probeRunner(binaries.unshare, [
            '--user', '--map-root-user', '--mount',
            binaries.sh || 'sh', '-c',
            'd=$(mktemp -d /tmp/emma-p1.XXXXXX) && m=$(mktemp -d /tmp/emma-p2.XXXXXX) && trap "umount \"$m\" 2>/dev/null; rmdir \"$d\" \"$m\" 2>/dev/null" EXIT && mount --bind "$d" "$m"'
          ], 2000);
          probes.mountBind = bindProbe.ok;
          if (!bindProbe.ok) probeDetails.mountBind = bindProbe.stderr || 'bind mount failed';
        }
      }));
    }

    if (binaries.prlimit) {
      tasks.push(probeRunner(binaries.prlimit, ['--as=536870912', '--', binaries.sh || 'sh', '-c', 'true'], 1200).then(r => {
        probes.prlimit = r.ok;
        if (!r.ok) probeDetails.prlimit = r.stderr || 'prlimit failed';
      }));
    }

    if (binaries.bwrap) {
      tasks.push(probeRunner(binaries.bwrap, [
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--tmpfs', '/tmp',
        '--unshare-all',
        binaries.sh || 'sh', '-c', 'true'
      ], 2000).then(r => {
        probes.bwrap = r.ok;
        if (!r.ok) probeDetails.bwrap = r.stderr || 'bwrap test failed';
      }));
    }

    if (binaries.proot) {
      tasks.push(probeRunner(binaries.proot, ['-r', '/', binaries.sh || 'sh', '-c', 'true'], 2000).then(r => {
        probes.proot = r.ok;
        if (!r.ok) probeDetails.proot = r.stderr || 'proot test failed';
      }));
    }

    if (binaries.docker) {
      tasks.push(probeRunner(binaries.docker, ['info', '--format', '{{json .SecurityOptions}}'], 2500).then(r => {
        probes.docker = r.ok;
        probes.dockerRootless = r.ok && /rootless/i.test(r.stdout);
        if (!r.ok) probeDetails.docker = r.stderr || 'docker daemon unreachable';
      }));
    }

    if (binaries.podman) {
      tasks.push(probeRunner(binaries.podman, ['info', '--format', '{{.Host.Security.Rootless}}'], 2500).then(r => {
        probes.podman = r.ok;
        probes.podmanRootless = r.ok && /^true$/i.test(r.stdout.trim());
        if (!r.ok) probeDetails.podman = r.stderr || 'podman unreachable';
      }));
    }

    if (qemuBinary) {
      tasks.push(probeRunner(qemuBinary, ['--version'], 1500).then(r => {
        probes.vm = r.ok && kvmAccessible;
        if (!kvmAccessible) probeDetails.vm = '/dev/kvm is not accessible on this host';
        else if (!r.ok) probeDetails.vm = r.stderr || 'qemu failed';
      }));
    }

    await Promise.all(tasks);
  }

  return {
    detectedAt: new Date().toISOString(),
    environment,
    cgroups,
    binaries,
    packageManagers: detectPackageManagers(binaries, environment),
    runtimes: {
      node: binaries.node ? process.version : null,
      python3: Boolean(binaries.python3),
      git: Boolean(binaries.git),
      compilers: ['gcc', 'clang', 'make', 'cargo', 'go', 'java'].filter(k => Boolean(binaries[k])),
      mobile: ['adb', 'gradle', 'flutter'].filter(k => Boolean(binaries[k]))
    },
    probes,
    probeDetails,
    resources: {
      cpuCores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus()?.length || 1),
      totalMemoryMb: Math.round(os.totalmem() / (1024 * 1024)),
      freeMemoryMb: Math.round(os.freemem() / (1024 * 1024))
    }
  };
}
