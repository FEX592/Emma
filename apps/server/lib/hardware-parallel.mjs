import os from 'node:os';
import { execFile } from 'node:child_process';
import { readFile, readdir, statfs } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { WarmPythonPool, JsWorkerPool } from './worker-pool.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function execFileText(cmd, args, timeoutMs = 450) {
  return new Promise(resolvePromise => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout) => {
        if (err) resolvePromise(null);
        else resolvePromise(String(stdout || '').trim());
      });
    } catch {
      resolvePromise(null);
    }
  });
}

export function classifyCpu({ cpus = os.cpus(), arch = process.arch, platform = process.platform, parallelism = typeof os.availableParallelism === 'function' ? os.availableParallelism() : null } = {}) {
  const cpuList = Array.isArray(cpus) ? cpus : [];
  const cores = Math.max(1, Number(parallelism) || cpuList.length || 1);
  const model = String(cpuList[0]?.model || '').trim() || `${arch} CPU`;
  const speedMhz = Number(cpuList[0]?.speed || 0) || 0;
  const load = os.loadavg();
  const load1m = Number.isFinite(load?.[0]) ? load[0] : 0;
  const load5m = Number.isFinite(load?.[1]) ? load[1] : 0;
  const load15m = Number.isFinite(load?.[2]) ? load[2] : 0;
  const lowerModel = model.toLowerCase();

  let tier = arch;
  if (platform === 'darwin' && (arch === 'arm64' || /apple\s*m\d/i.test(lowerModel))) {
    tier = 'apple-silicon';
  } else if (arch === 'arm64' || arch === 'arm') {
    tier = 'arm64';
  } else if (arch === 'x64' || arch === 'x86_64') {
    tier = /xeon|epyc|ryzen\s*[79]|threadripper|core.*i[79]|ultra\s*[79]/i.test(lowerModel)
      ? 'x86_64-high'
      : 'x86_64';
  }

  return {
    cores,
    arch,
    platform,
    model,
    speedMhz,
    tier,
    load1m: Number(load1m.toFixed(2)),
    load5m: Number(load5m.toFixed(2)),
    load15m: Number(load15m.toFixed(2)),
    loadPerCore: Number((load1m / cores).toFixed(2))
  };
}

export async function readMemoryInfo({ readMeminfo = null } = {}) {
  const totalBytes = Math.max(1, os.totalmem());
  const freeBytes = Math.max(0, os.freemem());
  let availableBytes = freeBytes;

  if (process.platform === 'linux' || typeof readMeminfo === 'function') {
    try {
      const meminfo = typeof readMeminfo === 'function'
        ? await readMeminfo()
        : await readFile('/proc/meminfo', 'utf8');
      const match = String(meminfo || '').match(/^MemAvailable:\s+(\d+)\s+kB/im);
      if (match) {
        const parsed = Number(match[1]) * 1024;
        if (Number.isFinite(parsed) && parsed > 0) {
          availableBytes = Math.min(totalBytes, Math.max(freeBytes, parsed));
        }
      }
    } catch {}
  }

  const usedRatio = clamp(1 - (availableBytes / totalBytes), 0, 1);
  return {
    totalBytes,
    freeBytes,
    availableBytes,
    totalMb: Math.round(totalBytes / MB),
    availableMb: Math.round(availableBytes / MB),
    usedRatio: Number(usedRatio.toFixed(3))
  };
}

const DRM_VENDOR_MAP = new Map([
  ['0x10de', { vendor: 'NVIDIA', backend: 'cuda', kind: 'discrete' }],
  ['0x1002', { vendor: 'AMD', backend: 'rocm', kind: 'discrete' }],
  ['0x8086', { vendor: 'Intel', backend: 'intel', kind: 'integrated' }]
]);

export async function probeDrmSysfs() {
  try {
    const entries = await readdir('/sys/class/drm');
    const cardNames = entries.filter(name => /^card\d+$/.test(name));
    if (!cardNames.length) return [];
    const results = await Promise.all(cardNames.map(async card => {
      const base = `/sys/class/drm/${card}/device`;
      const vendorRaw = await readFile(`${base}/vendor`, 'utf8').catch(() => '');
      const vendorId = vendorRaw.trim().toLowerCase();
      if (!vendorId) return null;
      const mapped = DRM_VENDOR_MAP.get(vendorId) || { vendor: vendorId, backend: 'drm', kind: 'integrated' };
      const [vramTotalRaw, vramUsedRaw] = await Promise.all([
        readFile(`${base}/mem_info_vram_total`, 'utf8').catch(() => ''),
        readFile(`${base}/mem_info_vram_used`, 'utf8').catch(() => '')
      ]);
      const vramTotalBytes = Number(vramTotalRaw.trim());
      const vramUsedBytes = Number(vramUsedRaw.trim());
      const vramTotalMb = Number.isFinite(vramTotalBytes) && vramTotalBytes > 0 ? Math.round(vramTotalBytes / MB) : 0;
      const vramFreeMb = Number.isFinite(vramTotalBytes) && vramTotalBytes > 0 && Number.isFinite(vramUsedBytes)
        ? Math.max(0, Math.round((vramTotalBytes - vramUsedBytes) / MB))
        : vramTotalMb;
      return {
        card,
        vendor: mapped.vendor,
        backend: mapped.backend,
        kind: mapped.kind,
        model: `${mapped.vendor} GPU (${card})`,
        vramTotalMb,
        vramFreeMb,
        utilizationPct: null
      };
    }));
    return results.filter(Boolean);
  } catch {
    return [];
  }
}

export async function probeNvidiaSmi() {
  const out = await execFileText(
    'nvidia-smi',
    ['--query-gpu=name,memory.total,memory.free,utilization.gpu', '--format=csv,noheader,nounits'],
    450
  );
  if (!out) return [];
  const devices = [];
  for (const line of out.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const parts = clean.split(',').map(p => p.trim());
    if (parts.length < 3) continue;
    const vramTotalMb = Math.max(0, Number.parseFloat(parts[1]) || 0);
    const vramFreeMb = Math.max(0, Number.parseFloat(parts[2]) || 0);
    const utilizationPct = parts[3] !== undefined && Number.isFinite(Number.parseFloat(parts[3]))
      ? clamp(Number.parseFloat(parts[3]), 0, 100)
      : null;
    devices.push({
      vendor: 'NVIDIA',
      backend: 'cuda',
      kind: 'discrete',
      model: parts[0] || 'NVIDIA GPU',
      vramTotalMb: Math.round(vramTotalMb),
      vramFreeMb: Math.round(vramFreeMb),
      utilizationPct
    });
  }
  return devices;
}

export async function detectGpu({
  platform = process.platform,
  arch = process.arch,
  cpu = null,
  memory = null,
  nvidiaProbe = probeNvidiaSmi,
  drmProbe = probeDrmSysfs
} = {}) {
  if (platform === 'darwin' && arch === 'arm64') {
    const unifiedTotalMb = Math.round((memory?.totalMb || Math.round(os.totalmem() / MB)) * 0.7);
    const unifiedFreeMb = Math.round((memory?.availableMb || Math.round(os.freemem() / MB)) * 0.7);
    const model = cpu?.model ? `${cpu.model} GPU` : 'Apple Silicon Unified GPU';
    return {
      available: true,
      count: 1,
      kind: 'unified',
      vendor: 'Apple',
      model,
      backend: 'metal',
      vramTotalMb: unifiedTotalMb,
      vramFreeMb: unifiedFreeMb,
      utilizationPct: null,
      devices: [{ vendor: 'Apple', backend: 'metal', kind: 'unified', model, vramTotalMb: unifiedTotalMb, vramFreeMb: unifiedFreeMb, utilizationPct: null }]
    };
  }

  let devices = [];
  if (platform === 'linux' || typeof nvidiaProbe === 'function') {
    devices = (await nvidiaProbe().catch(() => [])) || [];
  }
  if (devices.length === 0 && (platform === 'linux' || typeof drmProbe === 'function')) {
    devices = (await drmProbe().catch(() => [])) || [];
  }

  if (devices.length === 0) {
    return {
      available: false,
      count: 0,
      kind: 'none',
      vendor: null,
      model: null,
      backend: 'none',
      vramTotalMb: 0,
      vramFreeMb: 0,
      utilizationPct: null,
      devices: []
    };
  }

  const primary = devices[0];
  const vramTotalMb = devices.reduce((sum, d) => sum + (Number(d.vramTotalMb) || 0), 0);
  const vramFreeMb = devices.reduce((sum, d) => sum + (Number(d.vramFreeMb) || 0), 0);
  const utilValues = devices.map(d => d.utilizationPct).filter(v => typeof v === 'number' && Number.isFinite(v));
  const avgUtil = utilValues.length ? Math.round(utilValues.reduce((a, b) => a + b, 0) / utilValues.length) : null;

  return {
    available: true,
    count: devices.length,
    kind: devices.some(d => d.kind === 'discrete') ? 'discrete' : (primary.kind || 'integrated'),
    vendor: primary.vendor || null,
    model: primary.model || null,
    backend: primary.backend || 'drm',
    vramTotalMb,
    vramFreeMb,
    utilizationPct: avgUtil,
    devices
  };
}

async function resolveStatfsTarget(targetPath) {
  let candidate = resolve(String(targetPath || '.'));
  for (let i = 0; i < 8; i += 1) {
    try {
      const stats = await statfs(candidate);
      return { path: candidate, stats };
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  return null;
}

export async function readDiskSpace(paths = [process.cwd()], { statfsProbe = null } = {}) {
  const uniqueInputs = [...new Set((Array.isArray(paths) ? paths : [paths]).filter(Boolean).map(p => resolve(String(p))))];
  if (!uniqueInputs.length) uniqueInputs.push(process.cwd());

  const probed = [];
  if (typeof statfsProbe === 'function') {
    const resolved = await Promise.all(uniqueInputs.map(async p => {
      const stats = await statfsProbe(p).catch(() => null);
      return stats ? { path: p, stats } : null;
    }));
    for (const item of resolved) {
      if (item) probed.push(item);
    }
  } else {
    const resolved = await Promise.all(uniqueInputs.map(p => resolveStatfsTarget(p)));
    for (const item of resolved) {
      if (item?.stats) probed.push(item);
    }
  }

  if (!probed.length) {
    return {
      entries: [],
      totalBytes: 0,
      freeBytes: 0,
      availableBytes: 0,
      minAvailableBytes: 0,
      minTotalBytes: 0,
      availableMb: 0,
      totalMb: 0,
      usedRatio: 0,
      unknown: true
    };
  }

  const entries = probed.map(({ path, stats }) => {
    const bsize = Math.max(1, Number(stats.bsize || stats.frsize || 4096));
    const blocks = Math.max(0, Number(stats.blocks || 0));
    const bavail = Math.max(0, Number(stats.bavail ?? stats.bfree ?? 0));
    const bfree = Math.max(0, Number(stats.bfree ?? bavail ?? 0));
    const totalBytes = blocks * bsize;
    const availableBytes = bavail * bsize;
    const freeBytes = bfree * bsize;
    const usedRatio = totalBytes > 0 ? clamp(1 - (availableBytes / totalBytes), 0, 1) : 0;
    return {
      path,
      totalBytes,
      availableBytes,
      freeBytes,
      availableMb: Math.round(availableBytes / MB),
      totalMb: Math.round(totalBytes / MB),
      usedRatio: Number(usedRatio.toFixed(3))
    };
  });

  // Track the tightest mountpoint among EMMA's active paths so writing/logging never starves storage.
  let tightest = entries[0];
  for (const item of entries.slice(1)) {
    if (item.availableBytes < tightest.availableBytes) tightest = item;
  }

  return {
    entries,
    totalBytes: tightest.totalBytes,
    freeBytes: tightest.freeBytes,
    availableBytes: tightest.availableBytes,
    minAvailableBytes: tightest.availableBytes,
    minTotalBytes: tightest.totalBytes,
    availableMb: tightest.availableMb,
    totalMb: tightest.totalMb,
    usedRatio: tightest.usedRatio,
    unknown: false
  };
}

/**
 * Compute dynamic uncapped concurrency limits purely from live hardware capabilities and current pressure.
 * Zero static fixed ceilings (e.g., no arbitrary 8 or 10 caps): capacity scales up linearly with
 * CPU cores, GPU availability/VRAM, RAM headroom, and free disk space, and smoothly throttles down
 * whenever CPU load, memory pressure, event-loop lag, or disk usage threatens system responsiveness.
 */
export function computeParallelProfile(snapshot = {}) {
  const cpu = snapshot.cpu || { cores: 1, loadPerCore: 0, tier: process.arch };
  const memory = snapshot.memory || { totalBytes: 2 * GB, availableBytes: GB, usedRatio: 0.5 };
  const gpu = snapshot.gpu || { available: false, count: 0, kind: 'none', vramFreeMb: 0, utilizationPct: null };
  const disk = snapshot.disk || { unknown: true, totalBytes: 0, minAvailableBytes: 0, minTotalBytes: 0 };
  const eventLoopLagMs = Math.max(0, Number(snapshot.eventLoopLagMs || 0));

  const cores = Math.max(1, Number(cpu.cores || 1));
  const totalBytes = Math.max(1, Number(memory.totalBytes || GB));
  const availableBytes = Math.max(0, Number(memory.availableBytes ?? memory.freeBytes ?? 0));

  // Reserve a hardware-proportional OS memory safety floor (min 64MB, max 1GB, ~10% of total RAM).
  const ramSafetyFloor = clamp(Math.floor(totalBytes * 0.1), 64 * MB, GB);
  const usableRam = Math.max(0, availableBytes - ramSafetyFloor);

  const RAM_PER_IO_WORKER = 24 * MB;
  const RAM_PER_CPU_WORKER = 96 * MB;
  const RAM_PER_DISK_WORKER = 48 * MB;

  const memIoBudget = usableRam > 0 ? Math.max(1, Math.floor(usableRam / RAM_PER_IO_WORKER)) : 1;
  const memCpuBudget = usableRam > 0 ? Math.max(1, Math.floor(usableRam / RAM_PER_CPU_WORKER)) : 1;
  const memDiskBudget = usableRam > 0 ? Math.max(1, Math.floor(usableRam / RAM_PER_DISK_WORKER)) : 1;

  // CPU pressure multiplier based on 1m load per core and CPU architecture tier.
  const loadPerCore = Math.max(0, Number(cpu.loadPerCore || 0));
  const archBonus = cpu.tier === 'apple-silicon' || cpu.tier === 'x86_64-high' ? 1.25 : 1.0;
  let cpuLoadFactor = 1.0;
  if (loadPerCore > 0.7 && loadPerCore < 1.3) {
    cpuLoadFactor = clamp(1.0 - ((loadPerCore - 0.7) * 0.9), 0.45, 1.0);
  } else if (loadPerCore >= 1.3) {
    cpuLoadFactor = clamp(0.65 / loadPerCore, 0.15, 0.45);
  }

  // Event loop responsiveness multiplier (yields gracefully if JS event loop stalls).
  let lagFactor = 1.0;
  if (eventLoopLagMs > 60) {
    lagFactor = clamp(60 / eventLoopLagMs, 0.2, 0.85);
  }

  // Storage headroom assessment (proportional safety reserve so disk writes & SQLite WAL never stall).
  let diskSafetyFloorBytes = 0;
  let diskHeadroomBytes = 0;
  let diskStatus = 'ample';
  if (!disk.unknown && disk.minTotalBytes > 0) {
    diskSafetyFloorBytes = clamp(Math.floor(disk.minTotalBytes * 0.02), 32 * MB, 512 * MB);
    // Avoid false critical alerts on very small virtual mounts (< 512MB total): scale floor proportionally.
    if (disk.minTotalBytes < 512 * MB) {
      diskSafetyFloorBytes = Math.max(8 * MB, Math.floor(disk.minTotalBytes * 0.05));
    }
    const minAvail = Math.max(0, Number(disk.minAvailableBytes || 0));
    diskHeadroomBytes = Math.max(0, minAvail - diskSafetyFloorBytes);
    if (minAvail <= diskSafetyFloorBytes * 0.5) diskStatus = 'critical';
    else if (minAvail <= diskSafetyFloorBytes) diskStatus = 'low';
    else if (minAvail <= diskSafetyFloorBytes * 4) diskStatus = 'moderate';
    else diskStatus = 'ample';
  }

  const diskThrottleFactor = diskStatus === 'critical'
    ? 0.2
    : diskStatus === 'low'
      ? 0.45
      : diskStatus === 'moderate'
        ? 0.75
        : 1.0;

  // Dynamic uncapped CPU worker capacity: scales freely with core count & CPU/RAM headroom.
  const rawCpuWorkers = Math.round(cores * (cpuLoadFactor <= 1 ? cpuLoadFactor : 1) * (cpu.tier === 'apple-silicon' ? 1.15 : 1) * lagFactor);
  const cpuBudget = Math.max(1, Math.min(memCpuBudget, rawCpuWorkers));

  // Dynamic uncapped GPU capacity (0 when GPU-less so GPU workloads know to use CPU fallback).
  let gpuBudget = 0;
  if (gpu.available) {
    const utilFactor = typeof gpu.utilizationPct === 'number' && gpu.utilizationPct > 80
      ? clamp((100 - gpu.utilizationPct) / 20, 0.25, 1.0)
      : 1.0;
    if (gpu.kind === 'discrete') {
      const vramWorkers = gpu.vramFreeMb > 0
        ? Math.max(1, Math.floor(gpu.vramFreeMb / 512))
        : Math.max(2, cores);
      gpuBudget = Math.max(1, Math.round(Math.max(gpu.count, Math.min(vramWorkers, gpu.count * Math.max(4, Math.ceil(cores / 2)))) * utilFactor * lagFactor));
    } else if (gpu.kind === 'unified') {
      const unifiedWorkers = Math.max(2, Math.floor((gpu.vramFreeMb || memory.availableMb || 1024) / 768));
      gpuBudget = Math.max(1, Math.min(unifiedWorkers, Math.max(2, Math.round(cores * 0.75 * utilFactor * lagFactor))));
    } else {
      gpuBudget = Math.max(1, Math.round(Math.max(1, Math.floor(cores / 4)) * utilFactor * lagFactor));
    }
  }

  // Dynamic uncapped I/O capacity: async network/API/DB tasks scale beyond physical cores
  // scaled by CPU speed/arch, GPU offload headroom, RAM headroom, load, lag, and disk health.
  const ioPerCoreMultiplier = (gpu.available ? 8 : 6) * archBonus;
  const rawIoWorkers = Math.round(cores * ioPerCoreMultiplier * cpuLoadFactor * lagFactor * diskThrottleFactor);
  const minIo = usableRam >= 48 * MB && loadPerCore < 1.5 && diskStatus !== 'critical' ? Math.max(2, Math.min(cores, 4)) : 1;
  const ioBudget = Math.max(minIo, Math.min(memIoBudget, rawIoWorkers));

  // Dedicated high-priority WhatsApp triggers lane: never contends with blocked agent turns or chat queues.
  const triggersBudget = usableRam >= 48 * MB && loadPerCore < 1.8
    ? Math.max(4, Math.min(Math.max(4, memIoBudget), ioBudget * 2))
    : Math.max(2, ioBudget);

  // Dynamic uncapped Disk / Media worker capacity: governed by cores, RAM, and free disk space above reserve.
  const spacePerDiskWorker = 32 * MB;
  const diskSpaceBudget = disk.unknown
    ? Math.max(2, cores * 2)
    : (diskHeadroomBytes > 0 ? Math.max(1, Math.floor(diskHeadroomBytes / spacePerDiskWorker)) : 1);
  const rawDiskWorkers = Math.round(cores * 2 * diskThrottleFactor * lagFactor);
  const diskBudget = Math.max(1, Math.min(memDiskBudget, diskSpaceBudget, rawDiskWorkers));

  // Inbound chat admission & scheduler batch scale proportionally to live hardware I/O capacity.
  // Allow concurrent message screening, tool actions, and replies inside the same GC/DM without stalling
  // background tasks; throttle back to 1 per chat only under tight RAM, high CPU load, or critical disk pressure.
  const inboundTotal = ioBudget;
  const inboundPerChat = (usableRam >= 48 * MB && loadPerCore < 1.8 && diskStatus !== 'critical')
    ? Math.max(2, Math.min(ioBudget, Math.max(2, Math.ceil(ioBudget / 2))))
    : 1;
  const schedulerBatch = Math.max(4, ioBudget * 3);

  const reasons = [];
  if (usableRam < 96 * MB) reasons.push('low_free_ram');
  if (loadPerCore >= 1.1) reasons.push('high_cpu_load');
  if (eventLoopLagMs > 80) reasons.push('event_loop_lag');
  if (diskStatus === 'low' || diskStatus === 'critical') reasons.push(`disk_space_${diskStatus}`);

  const level = reasons.some(r => r === 'disk_space_critical' || usableRam < 32 * MB || loadPerCore >= 2.0)
    ? 'critical'
    : reasons.length > 0
      ? 'throttled'
      : (loadPerCore >= 0.7 || memory.usedRatio >= 0.8 || diskStatus === 'moderate')
        ? 'elevated'
        : 'optimal';

  return {
    uncappedDynamic: true,
    lanes: {
      io: ioBudget,
      cpu: cpuBudget,
      gpu: gpuBudget,
      disk: diskBudget,
      triggers: triggersBudget
    },
    inboundTotal,
    inboundPerChat,
    schedulerBatch,
    diskSafetyFloorBytes,
    diskHeadroomBytes,
    diskStatus,
    usableRamMb: Math.round(usableRam / MB),
    pressure: {
      level,
      reasons,
      cpuLoadFactor: Number(cpuLoadFactor.toFixed(2)),
      lagFactor: Number(lagFactor.toFixed(2)),
      diskThrottleFactor: Number(diskThrottleFactor.toFixed(2))
    }
  };
}

export function buildHardwareRuntimeEnv(baseEnv = process.env, snapshot = null, profile = null) {
  const snap = snapshot || {
    cpu: classifyCpu(),
    memory: { totalMb: Math.round(os.totalmem() / MB), availableMb: Math.round(os.freemem() / MB) },
    gpu: { available: false, vendor: null, model: null, backend: 'none', count: 0, vramTotalMb: 0 },
    disk: { unknown: true, availableMb: 0 }
  };
  const prof = profile || computeParallelProfile(snap);
  const env = { ...(baseEnv || process.env) };
  if (!env.UV_THREADPOOL_SIZE) {
    env.UV_THREADPOOL_SIZE = String(clamp(snap.cpu.cores * 2, 8, 128));
  }
  env.EMMA_CPU_CORES = String(snap.cpu.cores);
  env.EMMA_CPU_ARCH = String(snap.cpu.arch || process.arch);
  env.EMMA_CPU_TIER = String(snap.cpu.tier || process.arch);
  env.EMMA_CPU_MODEL = String(snap.cpu.model || '');
  env.EMMA_RAM_TOTAL_MB = String(snap.memory.totalMb || 0);
  env.EMMA_RAM_AVAILABLE_MB = String(snap.memory.availableMb || 0);
  env.EMMA_GPU_AVAILABLE = snap.gpu?.available ? '1' : '0';
  env.EMMA_GPU_VENDOR = String(snap.gpu?.vendor || 'none');
  env.EMMA_GPU_MODEL = String(snap.gpu?.model || 'none');
  env.EMMA_GPU_BACKEND = String(snap.gpu?.backend || 'none');
  env.EMMA_GPU_COUNT = String(snap.gpu?.count || 0);
  env.EMMA_GPU_VRAM_MB = String(snap.gpu?.vramTotalMb || 0);
  env.EMMA_DISK_FREE_MB = snap.disk?.unknown ? 'unknown' : String(snap.disk?.availableMb ?? 0);
  env.EMMA_PARALLEL_IO = String(prof.lanes.io);
  env.EMMA_PARALLEL_CPU = String(prof.lanes.cpu);
  env.EMMA_PARALLEL_GPU = String(prof.lanes.gpu);
  env.EMMA_PARALLEL_DISK = String(prof.lanes.disk);
  env.EMMA_PARALLEL_TRIGGERS = String(prof.lanes.triggers || prof.lanes.io);
  return env;
}

export function inferToolLane(toolName = '', args = {}) {
  const name = String(toolName || '').trim().toLowerCase();
  if (name === 'run_python') {
    const code = String(args?.code || '').toLowerCase();
    if (/(?:torch|cuda|cupy|mlx|tensorflow|onnxruntime|triton|gpu)/.test(code)) return 'gpu';
    return 'cpu';
  }
  if (name === 'run_command') {
    const cmd = String(args?.command || '').toLowerCase();
    if (/\b(?:nvidia-smi|nvcc|ffmpeg\s+-hwaccel|ollama|llama|vllm)\b/.test(cmd)) return 'gpu';
    return 'cpu';
  }
  if (['write_file', 'read_file', 'list_files', 'manage_sticker_packs'].includes(name)) return 'disk';
  if (name === 'whatsapp_operation' && ['pull_media', 'list_media', 'send_media', 'send_file'].includes(String(args?.operation || '').toLowerCase())) {
    return 'disk';
  }
  return 'io';
}

export function createHardwareCoordinator({
  paths = [],
  logger = null,
  probes = null,
  enableLoopMonitor = true
} = {}) {
  const trackedPaths = [...new Set((paths || []).filter(Boolean).map(p => resolve(String(p))))];
  if (!trackedPaths.length) trackedPaths.push(process.cwd());

  let loopHistogram = null;
  if (enableLoopMonitor) {
    try {
      loopHistogram = monitorEventLoopDelay({ resolution: 20 });
      loopHistogram.enable();
    } catch {
      loopHistogram = null;
    }
  }

  const state = {
    staticCpu: null,
    staticGpu: null,
    staticGpuAt: 0,
    lastMemory: null,
    lastDisk: null,
    lastSnapshotAt: 0,
    refreshPromise: null
  };

  const activeByLane = { io: 0, cpu: 0, gpu: 0, disk: 0, triggers: 0 };
  const waiters = [];

  function sampleLoopLagMs() {
    if (!loopHistogram) return 0;
    const p95Ns = Number(loopHistogram.percentile?.(95) || 0);
    const meanNs = Number(loopHistogram.mean || 0);
    const ms = Math.max(p95Ns, meanNs) / 1e6;
    if (loopHistogram.count > 100) loopHistogram.reset();
    return Number.isFinite(ms) ? Math.round(ms) : 0;
  }

  async function collectSnapshot({ force = false } = {}) {
    const now = Date.now();
    if (!force && state.lastSnapshotAt > 0 && (now - state.lastSnapshotAt) < 1200 && state.staticCpu && state.lastMemory && state.lastDisk && state.staticGpu) {
      const cpu = typeof probes?.cpu === 'function'
        ? state.staticCpu
        : classifyCpu({ cpus: os.cpus(), ...(probes?.cpuOptions || {}) });
      const lag = sampleLoopLagMs();
      const snap = {
        cpu,
        memory: state.lastMemory,
        gpu: state.staticGpu,
        disk: state.lastDisk,
        eventLoopLagMs: lag,
        capturedAt: new Date(now).toISOString()
      };
      return { ...snap, profile: computeParallelProfile(snap), active: { ...activeByLane } };
    }

    const gpuStale = force || !state.staticGpu || (now - state.staticGpuAt) > (state.staticGpu?.available ? 5000 : 60_000);
    const cpuPromise = Promise.resolve(
      typeof probes?.cpu === 'function' ? probes.cpu() : classifyCpu()
    );
    const memoryPromise = Promise.resolve(
      typeof probes?.memory === 'function'
        ? probes.memory()
        : readMemoryInfo({ readMeminfo: probes?.readMeminfo })
    );
    const diskPromise = Promise.resolve(
      typeof probes?.disk === 'function'
        ? probes.disk(trackedPaths)
        : readDiskSpace(trackedPaths, { statfsProbe: probes?.statfsProbe })
    );
    const lagPromise = typeof probes?.eventLoopLagMs === 'function'
      ? Promise.resolve(probes.eventLoopLagMs()).then(v => Number(v) || 0)
      : Promise.resolve(sampleLoopLagMs());

    let gpuPromise;
    if (!gpuStale) {
      gpuPromise = Promise.resolve(state.staticGpu);
    } else if (typeof probes?.gpu === 'function') {
      gpuPromise = Promise.all([cpuPromise, memoryPromise]).then(([cpu, memory]) => probes.gpu({ cpu, memory }));
    } else {
      gpuPromise = Promise.all([cpuPromise, memoryPromise]).then(([cpu, memory]) =>
        detectGpu({ cpu, memory, nvidiaProbe: probes?.nvidiaProbe, drmProbe: probes?.drmProbe })
      );
    }

    const [cpu, memory, gpu, disk, eventLoopLagMs] = await Promise.all([
      cpuPromise,
      memoryPromise,
      gpuPromise,
      diskPromise,
      lagPromise
    ]);

    state.staticCpu = cpu;
    if (gpuStale) {
      state.staticGpu = gpu;
      state.staticGpuAt = now;
    }
    state.lastMemory = memory;
    state.lastDisk = disk;
    state.lastSnapshotAt = now;

    const snap = {
      cpu,
      memory,
      gpu,
      disk,
      eventLoopLagMs,
      capturedAt: new Date(now).toISOString()
    };
    const profile = computeParallelProfile(snap);
    return { ...snap, profile, active: { ...activeByLane } };
  }

  function snapshotSync() {
    const now = Date.now();
    const cpu = state.staticCpu
      ? { ...state.staticCpu, load1m: Number((os.loadavg()?.[0] || 0).toFixed(2)), loadPerCore: Number(((os.loadavg()?.[0] || 0) / Math.max(1, state.staticCpu.cores)).toFixed(2)) }
      : classifyCpu();
    const totalBytes = Math.max(1, state.lastMemory?.totalBytes || os.totalmem());
    const freeBytes = os.freemem();
    const availableBytes = state.lastMemory?.availableBytes && (now - state.lastSnapshotAt) < 5000
      ? Math.max(freeBytes, state.lastMemory.availableBytes)
      : freeBytes;
    const memory = state.lastMemory && (now - state.lastSnapshotAt) < 2500
      ? state.lastMemory
      : {
          totalBytes,
          freeBytes,
          availableBytes,
          totalMb: Math.round(totalBytes / MB),
          availableMb: Math.round(availableBytes / MB),
          usedRatio: Number(clamp(1 - (availableBytes / totalBytes), 0, 1).toFixed(3))
        };
    const gpu = state.staticGpu || {
      available: process.platform === 'darwin' && process.arch === 'arm64',
      count: process.platform === 'darwin' && process.arch === 'arm64' ? 1 : 0,
      kind: process.platform === 'darwin' && process.arch === 'arm64' ? 'unified' : 'none',
      vendor: process.platform === 'darwin' && process.arch === 'arm64' ? 'Apple' : null,
      model: process.platform === 'darwin' && process.arch === 'arm64' ? 'Apple Silicon Unified GPU' : null,
      backend: process.platform === 'darwin' && process.arch === 'arm64' ? 'metal' : 'none',
      vramTotalMb: 0,
      vramFreeMb: 0,
      utilizationPct: null,
      devices: []
    };
    const disk = state.lastDisk || { unknown: true, totalBytes: 0, availableBytes: 0, minAvailableBytes: 0, minTotalBytes: 0, availableMb: 0, totalMb: 0, usedRatio: 0 };
    const snap = {
      cpu,
      memory,
      gpu,
      disk,
      eventLoopLagMs: sampleLoopLagMs(),
      capturedAt: new Date(now).toISOString()
    };
    const profile = computeParallelProfile(snap);
    if ((now - state.lastSnapshotAt) > 2500 && !state.refreshPromise) {
      state.refreshPromise = collectSnapshot().catch(() => null).finally(() => { state.refreshPromise = null; });
      state.refreshPromise.unref?.();
    }
    return { ...snap, profile, active: { ...activeByLane } };
  }

  function laneLimit(profile, lane) {
    if (lane === 'gpu') {
      return profile.lanes.gpu > 0 ? profile.lanes.gpu : profile.lanes.cpu;
    }
    if (lane === 'triggers') {
      return Math.max(2, Number(profile.lanes?.triggers || profile.lanes?.io || 4));
    }
    return Math.max(1, Number(profile.lanes?.[lane] || profile.lanes?.io || 1));
  }

  function drainWaiters() {
    if (!waiters.length) return;
    const snap = snapshotSync();
    let writeIdx = 0;
    for (let i = 0; i < waiters.length; i += 1) {
      const waiter = waiters[i];
      if (waiter.aborted) continue;
      const limit = laneLimit(snap.profile, waiter.lane);
      if (activeByLane[waiter.lane] < limit) {
        activeByLane[waiter.lane] += 1;
        waiter.resolve(() => {
          activeByLane[waiter.lane] = Math.max(0, activeByLane[waiter.lane] - 1);
          drainWaiters();
        });
      } else {
        waiters[writeIdx++] = waiter;
      }
    }
    waiters.length = writeIdx;
  }

  async function acquire(lane = 'io', { requiredDiskBytes = 0, signal = null } = {}) {
    const cleanLane = ['io', 'cpu', 'gpu', 'disk', 'triggers'].includes(lane) ? lane : 'io';
    if (signal?.aborted) {
      throw Object.assign(new Error('Parallel task aborted before acquiring hardware slot.'), { code: 'TASK_ABORTED' });
    }
    const snap = state.lastSnapshotAt > 0 ? snapshotSync() : await collectSnapshot();
    if (requiredDiskBytes > 0 && !snap.disk.unknown) {
      const reserve = snap.profile.diskSafetyFloorBytes || 0;
      if ((snap.disk.minAvailableBytes - requiredDiskBytes) < reserve) {
        const err = new Error(
          `Insufficient free disk space (${snap.disk.availableMb} MB free, need ${Math.ceil(requiredDiskBytes / MB)} MB plus ${Math.ceil(reserve / MB)} MB safety reserve) to prevent system slowdown.`
        );
        err.code = 'DISK_SPACE_LOW';
        throw err;
      }
    }
    const limit = laneLimit(snap.profile, cleanLane);
    if (activeByLane[cleanLane] < limit) {
      activeByLane[cleanLane] += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeByLane[cleanLane] = Math.max(0, activeByLane[cleanLane] - 1);
        drainWaiters();
      };
    }

    return await new Promise((resolvePromise, rejectPromise) => {
      const waiter = {
        lane: cleanLane,
        aborted: false,
        resolve: releaseFn => {
          cleanupAbort();
          let released = false;
          resolvePromise(() => {
            if (released) return;
            released = true;
            releaseFn();
          });
        }
      };
      const onAbort = () => {
        waiter.aborted = true;
        cleanupAbort();
        rejectPromise(Object.assign(new Error('Parallel task aborted while waiting for hardware slot.'), { code: 'TASK_ABORTED' }));
      };
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      waiters.push(waiter);
    });
  }

  async function runParallel(items, workerFn, { lane = 'io', laneForItem = null, requiredDiskBytes = 0, settled = false, signal = null } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return [];
    const results = new Array(list.length);
    const snap = state.lastSnapshotAt > 0 ? snapshotSync() : await collectSnapshot();
    const initialBudget = typeof laneForItem === 'function'
      ? Math.max(1, snap.profile.lanes.io)
      : laneLimit(snap.profile, lane);
    const runnerCount = Math.min(list.length, Math.max(1, initialBudget));

    let nextIndex = 0;
    let fatalError = null;

    const worker = async () => {
      while (!fatalError) {
        if (signal?.aborted) {
          fatalError = Object.assign(new Error('Parallel execution aborted.'), { code: 'TASK_ABORTED' });
          return;
        }
        const index = nextIndex;
        if (index >= list.length) return;
        nextIndex += 1;
        const item = list[index];
        const itemLane = typeof laneForItem === 'function' ? laneForItem(item, index) : lane;
        const release = await acquire(itemLane, { requiredDiskBytes, signal });
        try {
          const value = await workerFn(item, index);
          results[index] = settled ? { status: 'fulfilled', value } : value;
        } catch (error) {
          if (settled) {
            results[index] = { status: 'rejected', reason: error };
          } else {
            fatalError = error;
            return;
          }
        } finally {
          release();
        }
      }
    };

    await Promise.all(Array.from({ length: runnerCount }, () => worker()));
    if (fatalError) throw fatalError;
    return results;
  }

  async function runParallelSettled(items, workerFn, opts = {}) {
    return runParallel(items, workerFn, { ...opts, settled: true });
  }

  function formatPromptSummary(snap = snapshotSync()) {
    const gpuText = snap.gpu?.available
      ? `${snap.gpu.count}x ${snap.gpu.model} (${snap.gpu.backend}${snap.gpu.vramFreeMb ? `, ${snap.gpu.vramFreeMb}/${snap.gpu.vramTotalMb} MB VRAM free` : ''})`
      : 'none (CPU/I/O parallel execution)';
    const diskText = snap.disk?.unknown
      ? 'unknown'
      : `${snap.disk.availableMb} MB free / ${snap.disk.totalMb} MB (${snap.profile.diskStatus})`;
    return `CPU: ${snap.cpu.cores} cores (${snap.cpu.arch}, ${snap.cpu.tier}, ${snap.cpu.model}, load=${snap.cpu.load1m}) | GPU: ${gpuText} | RAM: ${snap.memory.availableMb}/${snap.memory.totalMb} MB free | Disk: ${diskText} | Dynamic uncapped workers right now -> I/O=${snap.profile.lanes.io}, CPU=${snap.profile.lanes.cpu}, Disk=${snap.profile.lanes.disk}, Triggers=${snap.profile.lanes.triggers || snap.profile.lanes.io}, GPU=${snap.profile.lanes.gpu} (pressure=${snap.profile.pressure.level}${snap.profile.pressure.reasons.length ? `: ${snap.profile.pressure.reasons.join(',')}` : ''})`;
  }

  let pythonPool = null;
  let jsPool = null;

  function ensurePythonPool() {
    if (!pythonPool) {
      pythonPool = new WarmPythonPool({ hardware: coordinatorApi });
    }
    return pythonPool;
  }

  function ensureJsPool() {
    if (!jsPool) {
      jsPool = new JsWorkerPool({ hardware: coordinatorApi });
    }
    return jsPool;
  }

  function warmPools({ python = 0, js = 1 } = {}) {
    const out = { python: 0, js: 0 };
    if (python > 0) {
      try { out.python = ensurePythonPool().warmUp(python); } catch {}
    }
    if (js > 0) {
      try { out.js = ensureJsPool().warmUp(js); } catch {}
    }
    return out;
  }

  function close() {
    try { loopHistogram?.disable?.(); } catch {}
    try { pythonPool?.close(); } catch {}
    try { jsPool?.close(); } catch {}
    pythonPool = null;
    jsPool = null;
    while (waiters.length) {
      const w = waiters.shift();
      w.aborted = true;
    }
    logger?.info?.('SYSTEM', 'Hardware parallel coordinator closed');
  }

  const coordinatorApi = {
    snapshot: collectSnapshot,
    snapshotSync,
    acquire,
    runParallel,
    runParallelSettled,
    formatPromptSummary,
    buildEnv: (baseEnv = process.env) => {
      const snap = snapshotSync();
      return buildHardwareRuntimeEnv(baseEnv, snap, snap.profile);
    },
    runPythonFast: (opts) => ensurePythonPool().execute(opts),
    runCpuTask: (op, payload, opts) => ensureJsPool().run(op, payload, opts),
    runCpuBatch: (op, items, opts) => ensureJsPool().runBatch(op, items, opts),
    warmPools,
    workerPoolStats: () => ({
      python: pythonPool ? pythonPool.stats() : { activeWorkers: 0, idleWorkers: 0, maxWorkers: snapshotSync().profile.lanes.cpu, totalExecuted: 0, totalWarmHits: 0 },
      js: jsPool ? jsPool.stats() : { activeWorkers: 0, idleWorkers: 0, maxWorkers: snapshotSync().profile.lanes.cpu, totalExecuted: 0 }
    }),
    activeCounts: () => ({ ...activeByLane }),
    multitaskingSummary: () => {
      const snap = snapshotSync();
      const totalActive = Object.values(activeByLane).reduce((sum, n) => sum + (Number(n) || 0), 0);
      const queuedWaiters = waiters.filter(w => !w.aborted).length;
      const pools = {
        python: pythonPool ? pythonPool.stats() : { activeWorkers: 0, idleWorkers: 0, maxWorkers: snap.profile.lanes.cpu, totalExecuted: 0, totalWarmHits: 0 },
        js: jsPool ? jsPool.stats() : { activeWorkers: 0, idleWorkers: 0, maxWorkers: snap.profile.lanes.cpu, totalExecuted: 0 }
      };
      return {
        busyLanes: { ...activeByLane },
        laneLimits: { ...snap.profile.lanes },
        totalActive,
        queuedWaiters,
        pressure: snap.profile.pressure.level,
        ...(snap.profile.pressure.reasons.length ? { pressureReasons: snap.profile.pressure.reasons } : {}),
        gpuAvailable: Boolean(snap.gpu?.available),
        pools: {
          pythonActive: pools.python.activeWorkers || 0,
          pythonIdle: pools.python.idleWorkers || 0,
          jsActive: pools.js.activeWorkers || 0,
          jsIdle: pools.js.idleWorkers || 0
        }
      };
    },
    close
  };

  return coordinatorApi;
}

let sharedCoordinator = null;

export function getDefaultHardwareCoordinator() {
  if (!sharedCoordinator) {
    sharedCoordinator = createHardwareCoordinator({ enableLoopMonitor: false });
  }
  return sharedCoordinator;
}

export { inferToolLane as inferHardwareLane };
