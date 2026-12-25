import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeSandboxError, sanitizeSandboxLimits } from '../constants.mjs';
import {
  buildPrlimitArgs,
  buildSafeSandboxEnv,
  buildShellCommandForRuntime,
  resolveRuntimeShell,
  runSpawnedProcess,
  spawnDetachedBackground,
  validateAdapter,
  validateMounts
} from './base.mjs';

function buildNamespaceBootstrapScript({ hasUts, hasNet, hasMount, hostname }) {
  const lines = [];
  if (hasUts && hostname) {
    lines.push(`hostname ${JSON.stringify(hostname)} 2>/dev/null || true`);
  }
  if (hasNet) {
    lines.push('if command -v ip >/dev/null 2>&1; then ip link set lo up 2>/dev/null || true; fi');
  }
  if (hasMount) {
    lines.push('mount -t proc proc /proc 2>/dev/null || true');
  }
  lines.push('target_dir="$1"');
  lines.push('shift');
  lines.push('if [ -n "$target_dir" ] && [ -d "$target_dir" ]; then cd -- "$target_dir" || exit 1; fi');
  lines.push('exec "$@"');
  return lines.join('\n');
}

export function createNamespacesAdapter() {
  return validateAdapter({
    id: 'namespaces',
    name: 'Native Linux Namespaces + prlimit',
    isolationLevel: 'namespace',
    requiresRoot: false,

    probe(hostInfo) {
      const hasUnshare = Boolean(hostInfo?.binaries?.unshare);
      const userOk = Boolean(hostInfo?.probes?.unshareUser);
      const mountOk = Boolean(hostInfo?.probes?.unshareMount);
      const pidOk = Boolean(hostInfo?.probes?.unsharePid);
      const netOk = Boolean(hostInfo?.probes?.unshareNet);
      const utsOk = Boolean(hostInfo?.probes?.unshareUts);
      const ipcOk = Boolean(hostInfo?.probes?.unshareIpc);
      const prlimitOk = Boolean(hostInfo?.probes?.prlimit);
      const cgroupDelegated = Boolean(hostInfo?.cgroups?.delegated);
      const usable = hasUnshare && userOk;

      const guarantees = [];
      const limitations = [];
      const warnings = [];
      if (userOk) guarantees.push('Unprivileged user namespace isolation (--user --map-root-user)');
      if (pidOk) guarantees.push('Isolated PID namespace (processes cannot signal host PIDs)');
      if (mountOk) guarantees.push('Private mount namespace');
      if (utsOk) guarantees.push('Isolated hostname/UTS namespace');
      if (ipcOk) guarantees.push('Isolated IPC namespace');
      if (netOk) guarantees.push('Optional isolated loopback-only network namespace (--net)');
      if (prlimitOk) guarantees.push('Process resource caps via prlimit (memory AS, CPU time, file size, open files)');

      limitations.push('Shares the host Linux kernel (not a VM boundary)');
      if (!cgroupDelegated) limitations.push('No delegated cgroup v2 hierarchy available for hard RSS/CPU-quota accounting');
      limitations.push('Filesystem view shares readable host paths unless combined with Bubblewrap or container rootfs');
      if (hostInfo?.environment?.flags?.isGvisor) {
        warnings.push('Running on gVisor kernel; namespace isolation works inside the gVisor guest.');
      }
      if (!prlimitOk) warnings.push('prlimit is unavailable or blocked; OS resource caps are not enforced.');
      if (!usable) {
        limitations.unshift(
          !hasUnshare
            ? 'unshare binary is not installed.'
            : (hostInfo?.probeDetails?.unshareUser || 'Unprivileged user namespaces are disabled by kernel/policy.')
        );
      }

      return {
        id: 'namespaces',
        name: 'Native Linux Namespaces + prlimit',
        isolationLevel: 'namespace',
        available: hasUnshare,
        usable,
        requiresRoot: false,
        supportsNetworkIsolation: netOk,
        supportsMountIsolation: mountOk,
        supportsPidIsolation: pidOk,
        supportsResourceLimits: prlimitOk || cgroupDelegated,
        reason: usable ? 'Live-probed unprivileged Linux namespaces ready' : (hasUnshare ? 'User namespaces unavailable' : 'unshare not installed'),
        guarantees,
        limitations,
        warnings
      };
    },

    buildInvocation(envRecord, request, hostInfo) {
      const probes = hostInfo?.probes || {};
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const networkMode = request.networkMode || envRecord.networkMode || 'none';
      const unshareBin = hostInfo?.binaries?.unshare || 'unshare';
      const prlimitBin = hostInfo?.binaries?.prlimit || 'prlimit';
      const shell = resolveRuntimeShell(request.env || process.env);
      const workCwd = request.cwd ? resolve(envRecord.workspace, request.cwd) : envRecord.workspace;
      const runtimeCmd = buildShellCommandForRuntime({
        command: request.command,
        code: request.code,
        runtime: request.runtime,
        cwd: workCwd,
        shell
      });

      const unshareArgs = ['--user', '--map-root-user'];
      if (probes.unshareMount) unshareArgs.push('--mount');
      if (probes.unsharePid) unshareArgs.push('--pid', '--fork');
      if (probes.unshareIpc) unshareArgs.push('--ipc');
      if (probes.unshareUts) unshareArgs.push('--uts');
      const isolateNet = (networkMode === 'none' || networkMode === 'loopback') && probes.unshareNet;
      if (isolateNet) unshareArgs.push('--net');

      const hostname = `emma-${String(envRecord.id || 'sbx').replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 20)}`;
      const bootstrap = buildNamespaceBootstrapScript({
        hasUts: Boolean(probes.unshareUts),
        hasNet: isolateNet,
        hasMount: Boolean(probes.unshareMount && probes.unsharePid),
        hostname
      });

      // Avoid breaking Node/V8 virtual memory reservations with overly tight RLIMIT_AS.
      const isNodeRuntime = runtimeCmd.cmd === 'node' || /\bnode\b/.test(String(request.command || ''));
      const includeAs = probes.prlimit && !(isNodeRuntime && limits.memoryMb < 2048);
      const prlimitArgs = probes.prlimit ? buildPrlimitArgs(limits, { includeAddressSpace: includeAs }) : [];

      const inner = [shell, '-c', bootstrap, '--', workCwd, runtimeCmd.cmd, ...runtimeCmd.args];
      const wrapped = prlimitArgs.length > 0 ? [prlimitBin, ...prlimitArgs, '--', ...inner] : inner;

      return {
        cmd: unshareBin,
        args: [...unshareArgs, ...wrapped],
        stdinText: runtimeCmd.stdinText,
        effectiveNetworkMode: isolateNet ? 'isolated-loopback' : 'host',
        limitsApplied: prlimitArgs.length > 0 ? prlimitArgs : ['timeout-only']
      };
    },

    async exec(envRecord, request, ctx) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const safeEnv = buildSafeSandboxEnv({
        hostEnv: ctx.hostEnv,
        envRecord,
        requestEnv: request.env,
        allowHostEnvKeys: ctx.allowHostEnvKeys
      });
      const inv = this.buildInvocation(envRecord, { ...request, limits, env: safeEnv }, ctx.hostInfo);
      const res = await runSpawnedProcess(inv.cmd, inv.args, {
        cwd: envRecord.workspace,
        env: safeEnv,
        stdinText: inv.stdinText,
        timeoutMs: limits.timeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        signal: request.signal || null
      });
      return {
        ...res,
        backend: this.id,
        isolationLevel: this.isolationLevel,
        networkMode: inv.effectiveNetworkMode,
        limitsApplied: inv.limitsApplied,
        warnings: inv.effectiveNetworkMode === 'host' && (request.networkMode || envRecord.networkMode) === 'none'
          ? ['Network namespace isolation was requested but unavailable; host network was used.']
          : []
      };
    },

    spawnBackground(envRecord, request, ctx) {
      const safeEnv = buildSafeSandboxEnv({
        hostEnv: ctx.hostEnv,
        envRecord,
        requestEnv: request.env,
        allowHostEnvKeys: ctx.allowHostEnvKeys
      });
      const inv = this.buildInvocation(envRecord, { ...request, env: safeEnv }, ctx.hostInfo);
      const spawned = spawnDetachedBackground(inv.cmd, inv.args, {
        cwd: envRecord.workspace,
        env: safeEnv,
        logFile: request.logFile
      });
      return {
        ...spawned,
        backend: this.id,
        isolationLevel: this.isolationLevel,
        networkMode: inv.effectiveNetworkMode
      };
    },

    async health(envRecord, hostInfo) {
      const probe = this.probe(hostInfo);
      return { ok: probe.usable && existsSync(envRecord.workspace), backend: this.id, probe };
    }
  });
}

export function createBubblewrapAdapter() {
  return validateAdapter({
    id: 'bwrap',
    name: 'Bubblewrap (unprivileged sandbox)',
    isolationLevel: 'namespace',
    requiresRoot: false,

    probe(hostInfo) {
      const available = Boolean(hostInfo?.binaries?.bwrap);
      const usable = Boolean(hostInfo?.probes?.bwrap);
      return {
        id: 'bwrap',
        name: 'Bubblewrap (unprivileged sandbox)',
        isolationLevel: 'namespace',
        available,
        usable,
        requiresRoot: false,
        supportsNetworkIsolation: usable,
        supportsMountIsolation: usable,
        supportsPidIsolation: usable,
        supportsResourceLimits: Boolean(hostInfo?.probes?.prlimit),
        reason: usable ? 'Bubblewrap live probe passed' : (available ? (hostInfo?.probeDetails?.bwrap || 'Bubblewrap probe failed') : 'bwrap not installed'),
        guarantees: usable
          ? ['Strict read-only rootfs bind view', 'Explicit writable workspace and user mounts', 'Unshared PID/IPC/UTS/user/network namespaces', 'Automatic child cleanup (--die-with-parent)']
          : [],
        limitations: ['Shares the host Linux kernel (not a VM boundary)', 'Requires unprivileged user namespaces on host'],
        warnings: available && !usable ? ['bwrap is installed but blocked by host kernel/AppArmor policy.'] : []
      };
    },

    buildInvocation(envRecord, request, hostInfo) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const networkMode = request.networkMode || envRecord.networkMode || 'none';
      const mounts = validateMounts([...(envRecord.mounts || []), ...(request.mounts || [])]);
      const shell = resolveRuntimeShell(request.env || process.env);
      const workCwd = request.cwd ? resolve(envRecord.workspace, request.cwd) : envRecord.workspace;
      const runtimeCmd = buildShellCommandForRuntime({
        command: request.command,
        code: request.code,
        runtime: request.runtime,
        cwd: workCwd,
        shell
      });

      const args = [
        '--die-with-parent',
        '--new-session',
        '--unshare-user',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts'
      ];
      if (networkMode === 'none' || networkMode === 'loopback') args.push('--unshare-net');
      else args.push('--share-net');

      for (const roDir of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']) {
        if (existsSync(roDir)) args.push('--ro-bind', roDir, roDir);
      }
      args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
      args.push('--bind', envRecord.workspace, envRecord.workspace);
      for (const m of mounts) {
        if (existsSync(m.source)) {
          args.push(m.mode === 'ro' ? '--ro-bind' : '--bind', m.source, m.target);
        }
      }
      args.push('--chdir', workCwd);

      const safeEnv = request.env || {};
      args.push('--clearenv');
      for (const [k, v] of Object.entries(safeEnv)) {
        if (v !== undefined && v !== null) args.push('--setenv', k, String(v));
      }

      const prlimitArgs = hostInfo?.probes?.prlimit ? buildPrlimitArgs(limits, { includeAddressSpace: true }) : [];
      const bwrapBin = hostInfo?.binaries?.bwrap || 'bwrap';
      const prlimitBin = hostInfo?.binaries?.prlimit || 'prlimit';
      args.push('--', runtimeCmd.cmd, ...runtimeCmd.args);
      return {
        cmd: prlimitArgs.length ? prlimitBin : bwrapBin,
        args: prlimitArgs.length ? [...prlimitArgs, '--', bwrapBin, ...args] : args,
        stdinText: runtimeCmd.stdinText,
        effectiveNetworkMode: networkMode === 'none' || networkMode === 'loopback' ? 'none' : 'host'
      };
    },

    async exec(envRecord, request, ctx) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, limits, env: safeEnv }, ctx.hostInfo);
      const res = await runSpawnedProcess(inv.cmd, inv.args, {
        cwd: envRecord.workspace,
        env: safeEnv,
        stdinText: inv.stdinText,
        timeoutMs: limits.timeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        signal: request.signal || null
      });
      return { ...res, backend: this.id, isolationLevel: this.isolationLevel, networkMode: inv.effectiveNetworkMode, warnings: [] };
    },

    spawnBackground(envRecord, request, ctx) {
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, env: safeEnv }, ctx.hostInfo);
      return { ...spawnDetachedBackground(inv.cmd, inv.args, { cwd: envRecord.workspace, env: safeEnv, logFile: request.logFile }), backend: this.id, isolationLevel: this.isolationLevel };
    },

    async health(envRecord, hostInfo) {
      const probe = this.probe(hostInfo);
      return { ok: probe.usable && existsSync(envRecord.workspace), backend: this.id, probe };
    }
  });
}

function validateContainerImage(image) {
  const ref = String(image || 'alpine:3.21').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,200}$/.test(ref)) {
    throw makeSandboxError('SANDBOX_IMAGE_INVALID', `Invalid container image reference "${ref}".`);
  }
  return ref;
}

export function createContainerAdapter(engine = 'docker') {
  const id = engine === 'podman' ? 'podman' : 'docker';
  const displayName = id === 'podman' ? 'Podman Container' : 'Docker Container';

  return validateAdapter({
    id,
    name: displayName,
    isolationLevel: 'container',
    requiresRoot: false,

    probe(hostInfo) {
      const available = Boolean(hostInfo?.binaries?.[id]);
      const usable = Boolean(hostInfo?.probes?.[id]);
      const rootless = Boolean(hostInfo?.probes?.[`${id}Rootless`]);
      const warnings = [
        'Container root is NOT equivalent to host-level VM isolation; treat untrusted kernel exploits as out-of-scope for containers.'
      ];
      if (usable && !rootless && id === 'docker') {
        warnings.push('Docker daemon appears rootful; prefer rootless Docker/Podman where possible.');
      }
      return {
        id,
        name: displayName,
        isolationLevel: 'container',
        available,
        usable,
        rootless,
        requiresRoot: false,
        supportsNetworkIsolation: usable,
        supportsMountIsolation: usable,
        supportsPidIsolation: usable,
        supportsResourceLimits: usable,
        reason: usable
          ? `${displayName} reachable (${rootless ? 'rootless' : 'daemon'})`
          : (available ? (hostInfo?.probeDetails?.[id] || `${displayName} unreachable`) : `${id} not installed`),
        guarantees: usable
          ? ['Dedicated container rootfs & namespaces', 'All Linux capabilities dropped (--cap-drop=ALL)', 'no-new-privileges enforced', 'Hard memory/CPU/PID cgroup limits', 'Explicit bind mounts only']
          : [],
        limitations: ['Shares host Linux kernel', 'Requires pre-pulled or reachable OCI image'],
        warnings
      };
    },

    buildInvocation(envRecord, request, hostInfo) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const image = validateContainerImage(request.image || envRecord.image || 'alpine:3.21');
      const networkMode = request.networkMode || envRecord.networkMode || 'none';
      const mounts = validateMounts([...(envRecord.mounts || []), ...(request.mounts || [])]);
      const netFlag = networkMode === 'host' ? 'host' : (networkMode === 'none' || networkMode === 'loopback' ? 'none' : 'bridge');
      const args = [
        'run', '--rm',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        `--network=${netFlag}`,
        `--memory=${Math.max(64, limits.memoryMb)}m`,
        `--pids-limit=${Math.max(8, limits.pidsMax)}`
      ];
      if (limits.cpuCores > 0) args.push(`--cpus=${limits.cpuCores}`);
      if (typeof process.getuid === 'function' && typeof process.getgid === 'function' && !(id === 'podman' && hostInfo?.probes?.podmanRootless)) {
        args.push('--user', `${process.getuid()}:${process.getgid()}`);
      }
      args.push('--pull=missing');
      args.push('-v', `${envRecord.workspace}:/workspace:rw`);
      for (const m of mounts) {
        if (existsSync(m.source)) args.push('-v', `${m.source}:${m.target}:${m.mode}`);
      }
      args.push('-w', '/workspace');

      const safeEnv = request.env || {};
      for (const [k, v] of Object.entries(safeEnv)) {
        if (/^[A-Z_][A-Z0-9_]{0,63}$/i.test(k) && v !== undefined && v !== null) {
          args.push('-e', `${k}=${String(v)}`);
        }
      }

      const runtimeCmd = buildShellCommandForRuntime({
        command: request.command,
        code: request.code,
        runtime: request.runtime,
        shell: '/bin/sh'
      });
      if (runtimeCmd.stdinText) args.push('-i');
      args.push(image, runtimeCmd.cmd, ...runtimeCmd.args);
      return {
        cmd: hostInfo?.binaries?.[id] || id,
        args,
        stdinText: runtimeCmd.stdinText,
        effectiveNetworkMode: netFlag
      };
    },

    async exec(envRecord, request, ctx) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, limits, env: safeEnv }, ctx.hostInfo);
      const res = await runSpawnedProcess(inv.cmd, inv.args, {
        cwd: envRecord.workspace,
        env: ctx.hostEnv,
        stdinText: inv.stdinText,
        timeoutMs: limits.timeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        signal: request.signal || null
      });
      return {
        ...res,
        backend: this.id,
        isolationLevel: this.isolationLevel,
        networkMode: inv.effectiveNetworkMode,
        warnings: ['Container isolation shares the host kernel; container root is not host-level VM isolation.']
      };
    },

    spawnBackground(envRecord, request, ctx) {
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, env: safeEnv }, ctx.hostInfo);
      return { ...spawnDetachedBackground(inv.cmd, inv.args, { cwd: envRecord.workspace, env: ctx.hostEnv, logFile: request.logFile }), backend: this.id, isolationLevel: this.isolationLevel };
    },

    async health(envRecord, hostInfo) {
      const probe = this.probe(hostInfo);
      return { ok: probe.usable && existsSync(envRecord.workspace), backend: this.id, probe };
    }
  });
}

export function createProotAdapter() {
  return validateAdapter({
    id: 'proot',
    name: 'PRoot (userspace emulation)',
    isolationLevel: 'userspace-emulation',
    requiresRoot: false,

    probe(hostInfo) {
      const available = Boolean(hostInfo?.binaries?.proot);
      const usable = Boolean(hostInfo?.probes?.proot);
      return {
        id: 'proot',
        name: 'PRoot (userspace emulation)',
        isolationLevel: 'userspace-emulation',
        available,
        usable,
        requiresRoot: false,
        supportsNetworkIsolation: false,
        supportsMountIsolation: usable,
        supportsPidIsolation: false,
        supportsResourceLimits: Boolean(hostInfo?.probes?.prlimit),
        reason: usable ? 'PRoot binary available and runnable' : (available ? (hostInfo?.probeDetails?.proot || 'PRoot probe failed') : 'proot not installed'),
        guarantees: usable ? ['Userspace rootfs/path remapping without root privileges (useful on Termux/Android)'] : [],
        limitations: [
          'NOT a security isolation boundary — ptrace syscall translation can be bypassed or share host resources',
          'No PID namespace isolation',
          'No network namespace isolation',
          'Noticeable ptrace syscall overhead on I/O-heavy builds'
        ],
        warnings: ['PRoot must NEVER be treated as equivalent to kernel namespaces, containers, or VM isolation.']
      };
    },

    buildInvocation(envRecord, request, hostInfo) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const mounts = validateMounts([...(envRecord.mounts || []), ...(request.mounts || [])]);
      const shell = resolveRuntimeShell(request.env || process.env);
      const rootfs = envRecord.rootfs && existsSync(envRecord.rootfs) ? envRecord.rootfs : '/';
      const workCwd = request.cwd ? resolve(envRecord.workspace, request.cwd) : envRecord.workspace;
      const runtimeCmd = buildShellCommandForRuntime({
        command: request.command,
        code: request.code,
        runtime: request.runtime,
        cwd: workCwd,
        shell
      });
      const args = ['-r', rootfs, '-b', `${envRecord.workspace}:${envRecord.workspace}`, '-w', workCwd];
      for (const m of mounts) {
        if (existsSync(m.source)) args.push('-b', `${m.source}:${m.target}`);
      }
      args.push(runtimeCmd.cmd, ...runtimeCmd.args);
      const prlimitArgs = hostInfo?.probes?.prlimit ? buildPrlimitArgs(limits, { includeAddressSpace: false }) : [];
      const prootBin = hostInfo?.binaries?.proot || 'proot';
      const prlimitBin = hostInfo?.binaries?.prlimit || 'prlimit';
      return {
        cmd: prlimitArgs.length ? prlimitBin : prootBin,
        args: prlimitArgs.length ? [...prlimitArgs, '--', prootBin, ...args] : args,
        stdinText: runtimeCmd.stdinText
      };
    },

    async exec(envRecord, request, ctx) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, limits, env: safeEnv }, ctx.hostInfo);
      const res = await runSpawnedProcess(inv.cmd, inv.args, {
        cwd: envRecord.workspace,
        env: safeEnv,
        stdinText: inv.stdinText,
        timeoutMs: limits.timeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        signal: request.signal || null
      });
      return {
        ...res,
        backend: this.id,
        isolationLevel: this.isolationLevel,
        networkMode: 'host',
        warnings: ['PRoot provides userspace compatibility only — NOT kernel-level security isolation.']
      };
    },

    spawnBackground(envRecord, request, ctx) {
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, env: safeEnv }, ctx.hostInfo);
      return { ...spawnDetachedBackground(inv.cmd, inv.args, { cwd: envRecord.workspace, env: safeEnv, logFile: request.logFile }), backend: this.id, isolationLevel: this.isolationLevel };
    },

    async health(envRecord, hostInfo) {
      const probe = this.probe(hostInfo);
      return { ok: probe.usable && existsSync(envRecord.workspace), backend: this.id, probe };
    }
  });
}

export function createQemuVmAdapter() {
  return validateAdapter({
    id: 'vm',
    name: 'QEMU/KVM Virtual Machine',
    isolationLevel: 'strong',
    requiresRoot: false,

    probe(hostInfo) {
      const qemu = hostInfo?.binaries?.['qemu-system-x86_64'] || hostInfo?.binaries?.['qemu-system-aarch64'] || null;
      const kvm = Boolean(hostInfo?.probes?.kvm);
      const usable = Boolean(qemu && kvm);
      return {
        id: 'vm',
        name: 'QEMU/KVM Virtual Machine',
        isolationLevel: 'strong',
        available: Boolean(qemu),
        usable,
        requiresRoot: false,
        supportsNetworkIsolation: usable,
        supportsMountIsolation: usable,
        supportsPidIsolation: usable,
        supportsResourceLimits: usable,
        reason: usable
          ? 'QEMU + /dev/kvm available (requires a guest VM disk image per environment)'
          : (!qemu ? 'qemu-system binary not installed' : '/dev/kvm is not accessible on this host'),
        guarantees: usable ? ['Hardware-assisted guest kernel isolation', 'Dedicated virtual memory/CPU/disk'] : [],
        limitations: ['Requires a pre-provisioned guest Linux image and SSH/virtio-serial agent inside the VM'],
        warnings: usable ? [] : ['VM backend cannot run without both QEMU and accessible /dev/kvm.']
      };
    },

    async exec() {
      throw makeSandboxError(
        'SANDBOX_VM_IMAGE_REQUIRED',
        'QEMU/KVM backend requires a configured guest disk image and guest runner; configure an image or select a container/namespace backend.'
      );
    },

    spawnBackground() {
      throw makeSandboxError(
        'SANDBOX_VM_IMAGE_REQUIRED',
        'QEMU/KVM backend requires a configured guest disk image and guest runner.'
      );
    },

    async health(envRecord, hostInfo) {
      const probe = this.probe(hostInfo);
      const hasImage = Boolean(envRecord.image && existsSync(envRecord.image));
      return { ok: probe.usable && hasImage, backend: this.id, probe, ...(hasImage ? {} : { issue: 'Missing guest VM disk image.' }) };
    }
  });
}

export function createHostLimitedAdapter() {
  return validateAdapter({
    id: 'host-limited',
    name: 'Host Process (workspace + limits only)',
    isolationLevel: 'process-limited',
    requiresRoot: false,

    probe(hostInfo) {
      const prlimitOk = Boolean(hostInfo?.probes?.prlimit);
      return {
        id: 'host-limited',
        name: 'Host Process (workspace + limits only)',
        isolationLevel: 'process-limited',
        available: true,
        usable: true,
        requiresRoot: false,
        supportsNetworkIsolation: false,
        supportsMountIsolation: false,
        supportsPidIsolation: false,
        supportsResourceLimits: prlimitOk,
        reason: prlimitOk ? 'Fallback host execution with prlimit + sanitized env' : 'Fallback host execution with timeout + sanitized env only',
        guarantees: [
          'Isolated workspace working directory',
          'Sanitized child environment (secrets stripped)',
          'Execution timeout and detached process-group termination',
          ...(prlimitOk ? ['prlimit CPU time / file size / nofile limits'] : [])
        ],
        limitations: [
          'NO filesystem isolation — shares host OS filesystem permissions',
          'NO PID namespace isolation',
          'NO network isolation',
          'Weakest available backend; only for trusted tasks or environments lacking namespaces/containers'
        ],
        warnings: ['Weak isolation: commands run with the host process UID permissions and can reach host files/network.']
      };
    },

    buildInvocation(envRecord, request, hostInfo) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const shell = resolveRuntimeShell(request.env || process.env);
      const runtimeCmd = buildShellCommandForRuntime({
        command: request.command,
        code: request.code,
        runtime: request.runtime,
        cwd: request.cwd ? resolve(envRecord.workspace, request.cwd) : envRecord.workspace,
        shell
      });
      const isNodeRuntime = runtimeCmd.cmd === 'node' || /\bnode\b/.test(String(request.command || ''));
      const includeAs = hostInfo?.probes?.prlimit && !(isNodeRuntime && limits.memoryMb < 2048);
      const prlimitArgs = hostInfo?.probes?.prlimit ? buildPrlimitArgs(limits, { includeAddressSpace: includeAs }) : [];
      const prlimitBin = hostInfo?.binaries?.prlimit || 'prlimit';
      return {
        cmd: prlimitArgs.length ? prlimitBin : runtimeCmd.cmd,
        args: prlimitArgs.length ? [...prlimitArgs, '--', runtimeCmd.cmd, ...runtimeCmd.args] : runtimeCmd.args,
        stdinText: runtimeCmd.stdinText,
        cwd: request.cwd ? resolve(envRecord.workspace, request.cwd) : envRecord.workspace
      };
    },

    async exec(envRecord, request, ctx) {
      const limits = sanitizeSandboxLimits(request.limits || envRecord.limits);
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, limits, env: safeEnv }, ctx.hostInfo);
      const res = await runSpawnedProcess(inv.cmd, inv.args, {
        cwd: inv.cwd,
        env: safeEnv,
        stdinText: inv.stdinText,
        timeoutMs: limits.timeoutMs,
        maxOutputBytes: limits.maxOutputBytes,
        signal: request.signal || null
      });
      return {
        ...res,
        backend: this.id,
        isolationLevel: this.isolationLevel,
        networkMode: 'host',
        warnings: ['Weak isolation: running as host-limited process sharing host OS filesystem, PIDs, and network.']
      };
    },

    spawnBackground(envRecord, request, ctx) {
      const safeEnv = buildSafeSandboxEnv({ hostEnv: ctx.hostEnv, envRecord, requestEnv: request.env, allowHostEnvKeys: ctx.allowHostEnvKeys });
      const inv = this.buildInvocation(envRecord, { ...request, env: safeEnv }, ctx.hostInfo);
      return { ...spawnDetachedBackground(inv.cmd, inv.args, { cwd: inv.cwd, env: safeEnv, logFile: request.logFile }), backend: this.id, isolationLevel: this.isolationLevel };
    },

    async health(envRecord, hostInfo) {
      return { ok: existsSync(envRecord.workspace), backend: this.id, probe: this.probe(hostInfo) };
    }
  });
}

export function createDefaultAdapters() {
  return [
    createQemuVmAdapter(),
    createContainerAdapter('podman'),
    createContainerAdapter('docker'),
    createBubblewrapAdapter(),
    createNamespacesAdapter(),
    createProotAdapter(),
    createHostLimitedAdapter()
  ];
}
