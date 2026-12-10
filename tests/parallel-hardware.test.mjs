import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../apps/server/lib/store.mjs';
import { validateSettings } from '../apps/server/lib/settings.mjs';
import {
  classifyCpu,
  computeParallelProfile,
  createHardwareCoordinator,
  detectGpu,
  buildHardwareRuntimeEnv
} from '../apps/server/lib/hardware-parallel.mjs';
import { AgentRuntime, executeTool } from '../apps/agent/engine.mjs';
import { saveQuickAction, runQuickAction } from '../apps/agent/quick-actions.mjs';
import { ScheduledTaskService } from '../apps/server/lib/scheduler.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { createApp } from '../apps/server/server.mjs';

class LiveAdapterFixture {
  kind = 'baileys';
  liveIntegration = true;
  status = 'paired';
  onMessage = null;
  onEvent = null;
  onState = null;
  sent = [];
  async initialize() { return { state: 'paired' }; }
  state() { return { state: 'paired', adapter: 'baileys', liveIntegration: true }; }
  selfIdentity() { return { botJid: '15559990002@s.whatsapp.net', botNumber: '15559990002', botLid: null, botName: 'EMMA' }; }
  async sendTyping() {}
  async sendText(chatId, text) {
    this.sent.push({ chatId, text });
    return { ok: true, messageId: `txt-${this.sent.length}` };
  }
  async executeOperation(payload) {
    if (payload?.operation === 'send_text') {
      this.sent.push({ chatId: payload.jid || payload.chatId, text: payload.text });
    }
    return { ok: true, operation: payload?.operation, messageId: `op-${this.sent.length}` };
  }
  async receive(message) { return this.onMessage?.(message); }
  isSelfMessage(msg) { return Boolean(msg?.senderJid?.startsWith('15559990002')); }
  getChatParticipants() { return []; }
}

const GB = 1024 * 1024 * 1024;
const TB = 1024 * GB;

test('computeParallelProfile scales dynamically with CPU/GPU/RAM/disk without an arbitrary fixed cap', () => {
  const highEndServer = computeParallelProfile({
    cpu: { cores: 64, arch: 'x64', tier: 'x86_64-high', loadPerCore: 0.1 },
    memory: { totalBytes: 256 * GB, availableBytes: 220 * GB, availableMb: 220 * 1024, usedRatio: 0.14 },
    gpu: { available: true, count: 2, kind: 'discrete', vramTotalMb: 48 * 1024, vramFreeMb: 44 * 1024, utilizationPct: 10 },
    disk: { unknown: false, minTotalBytes: 2 * TB, minAvailableBytes: 1.5 * TB },
    eventLoopLagMs: 0
  });

  assert.equal(highEndServer.uncappedDynamic, true);
  assert.ok(highEndServer.lanes.io > 64, `expected high io concurrency (>64), got ${highEndServer.lanes.io}`);
  assert.ok(highEndServer.lanes.cpu >= 64, `expected cpu concurrency >= 64, got ${highEndServer.lanes.cpu}`);
  assert.ok(highEndServer.lanes.gpu >= 16, `expected gpu concurrency >= 16, got ${highEndServer.lanes.gpu}`);
  assert.ok(highEndServer.lanes.disk >= 64, `expected disk concurrency >= 64, got ${highEndServer.lanes.disk}`);
  assert.ok(highEndServer.inboundTotal > 64);
  assert.ok(highEndServer.schedulerBatch > 100);
  assert.equal(highEndServer.pressure.level, 'optimal');

  // Verify CPU-only workstation scales accurately with gpu=0
  const cpuOnly = computeParallelProfile({
    cpu: { cores: 16, arch: 'x64', tier: 'x86_64', loadPerCore: 0.15 },
    memory: { totalBytes: 32 * GB, availableBytes: 24 * GB, availableMb: 24 * 1024, usedRatio: 0.25 },
    gpu: { available: false, count: 0, kind: 'none', vramFreeMb: 0 },
    disk: { unknown: false, minTotalBytes: 500 * GB, minAvailableBytes: 300 * GB },
    eventLoopLagMs: 0
  });
  assert.equal(cpuOnly.lanes.gpu, 0);
  assert.equal(cpuOnly.lanes.cpu, 16);
  assert.ok(cpuOnly.lanes.io >= 32);
  assert.ok(cpuOnly.lanes.io < highEndServer.lanes.io);
});

test('computeParallelProfile throttles cleanly under high CPU load, low RAM, event-loop lag, or low disk space', () => {
  const throttledRam = computeParallelProfile({
    cpu: { cores: 16, arch: 'x64', tier: 'x86_64', loadPerCore: 0.2 },
    memory: { totalBytes: 2 * GB, availableBytes: 270 * 1024 * 1024, availableMb: 270, usedRatio: 0.87 },
    gpu: { available: false, count: 0, kind: 'none', vramFreeMb: 0 },
    disk: { unknown: false, minTotalBytes: 100 * GB, minAvailableBytes: 50 * GB },
    eventLoopLagMs: 5
  });
  assert.ok(throttledRam.lanes.io <= 4);
  assert.equal(throttledRam.pressure.level, 'throttled');
  assert.ok(throttledRam.pressure.reasons.includes('low_free_ram'));

  const criticalDisk = computeParallelProfile({
    cpu: { cores: 16, arch: 'x64', tier: 'x86_64', loadPerCore: 0.2 },
    memory: { totalBytes: 16 * GB, availableBytes: 12 * GB, availableMb: 12 * 1024, usedRatio: 0.25 },
    gpu: { available: false, count: 0, kind: 'none', vramFreeMb: 0 },
    disk: { unknown: false, minTotalBytes: 100 * GB, minAvailableBytes: 120 * 1024 * 1024 },
    eventLoopLagMs: 0
  });
  assert.equal(criticalDisk.diskStatus, 'critical');
  assert.equal(criticalDisk.pressure.level, 'critical');
  assert.ok(criticalDisk.pressure.reasons.includes('disk_space_critical'));
  assert.ok(criticalDisk.lanes.disk <= 2);

  const highLoadLag = computeParallelProfile({
    cpu: { cores: 8, arch: 'arm64', tier: 'apple-silicon', loadPerCore: 2.5 },
    memory: { totalBytes: 16 * GB, availableBytes: 12 * GB, availableMb: 12 * 1024, usedRatio: 0.25 },
    gpu: { available: true, count: 1, kind: 'unified', vramFreeMb: 8192 },
    disk: { unknown: false, minTotalBytes: 256 * GB, minAvailableBytes: 128 * GB },
    eventLoopLagMs: 240
  });
  assert.equal(highLoadLag.pressure.level, 'critical');
  assert.ok(highLoadLag.pressure.reasons.includes('high_cpu_load'));
  assert.ok(highLoadLag.pressure.reasons.includes('event_loop_lag'));
  assert.ok(highLoadLag.lanes.cpu < 4);
});

test('detectGpu identifies NVIDIA, DRM, and Apple Silicon unified GPUs safely', async () => {
  const apple = await detectGpu({
    platform: 'darwin',
    arch: 'arm64',
    cpu: { model: 'Apple M3 Max' },
    memory: { totalMb: 65536, availableMb: 40000 }
  });
  assert.equal(apple.available, true);
  assert.equal(apple.kind, 'unified');
  assert.equal(apple.backend, 'metal');

  const nvidia = await detectGpu({
    platform: 'linux',
    arch: 'x64',
    nvidiaProbe: async () => [{ vendor: 'NVIDIA', backend: 'cuda', kind: 'discrete', model: 'RTX 4090', vramTotalMb: 24576, vramFreeMb: 22000, utilizationPct: 5 }],
    drmProbe: async () => []
  });
  assert.equal(nvidia.available, true);
  assert.equal(nvidia.kind, 'discrete');
  assert.equal(nvidia.backend, 'cuda');
  assert.equal(nvidia.vramFreeMb, 22000);

  const none = await detectGpu({
    platform: 'linux',
    arch: 'x64',
    nvidiaProbe: async () => [],
    drmProbe: async () => []
  });
  assert.equal(none.available, false);
  assert.equal(none.kind, 'none');
});

test('createHardwareCoordinator runParallel preserves order, enforces disk reserve, and populates hardware runtime env', async () => {
  const coord = createHardwareCoordinator({
    enableLoopMonitor: false,
    probes: {
      cpu: async () => classifyCpu({ cpus: new Array(8).fill({ model: 'Test Core', speed: 3500 }), arch: 'x64', platform: 'linux', parallelism: 8 }),
      memory: async () => ({ totalBytes: 16 * GB, freeBytes: 8 * GB, availableBytes: 10 * GB, totalMb: 16384, availableMb: 10240, usedRatio: 0.375 }),
      gpu: async () => ({ available: true, count: 1, kind: 'discrete', vendor: 'NVIDIA', model: 'L4', backend: 'cuda', vramTotalMb: 24576, vramFreeMb: 20000, utilizationPct: 12, devices: [] }),
      disk: async () => ({ unknown: false, totalBytes: 200 * GB, freeBytes: 2 * GB, availableBytes: 2 * GB, minAvailableBytes: 2 * GB, minTotalBytes: 200 * GB, availableMb: 2048, totalMb: 204800, usedRatio: 0.99, entries: [] }),
      eventLoopLagMs: async () => 1
    }
  });
  const snap = await coord.snapshot({ force: true });
  assert.ok(snap.profile.lanes.io >= 16);

  const out = await coord.runParallel([10, 20, 30, 40], async (n, i) => {
    await new Promise(r => setTimeout(r, (4 - i) * 5));
    return n * 2;
  }, { lane: 'io' });
  assert.deepEqual(out, [20, 40, 60, 80]);

  await assert.rejects(
    coord.acquire('disk', { requiredDiskBytes: 3 * GB }),
    { code: 'DISK_SPACE_LOW' }
  );

  const env = buildHardwareRuntimeEnv({}, snap, snap.profile);
  assert.equal(env.EMMA_CPU_CORES, '8');
  assert.equal(env.EMMA_GPU_AVAILABLE, '1');
  assert.equal(env.EMMA_GPU_MODEL, 'L4');
  assert.equal(env.EMMA_DISK_FREE_MB, '2048');
  assert.ok(Number(env.EMMA_PARALLEL_IO) >= 16);
  coord.close();
});

test('SQLite Store applies hyper-fast WAL, MEMORY temp_store, NORMAL synchronous, and RAM-scaled cache/mmap pragmas', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-sqlite-tune-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });

  const stats = store.systemStats();
  assert.equal(stats.journalMode, 'wal');
  assert.equal(stats.tuning.synchronous, 1); // NORMAL
  assert.equal(stats.tuning.tempStore, 2); // MEMORY
  assert.ok(stats.tuning.cacheSize < 0);
  assert.ok(stats.tuning.mmapSize >= 33_554_432);
});

test('AgentRuntime executes batched tool_calls (> 8 calls) concurrently and injects hardware env into run_command', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-parallel-agent-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });

  const settings = validateSettings({ provider: 'custom', model: 'test-model', endpoint: 'http://localhost:11434/v1' });
  let turn = 0;
  let capturedSystem = '';
  const batchCalls = Array.from({ length: 12 }, (_, idx) => ({
    type: 'tool_call',
    tool: 'write_file',
    arguments: { path: `file-${idx}.txt`, content: `content-${idx}` }
  }));

  const provider = {
    async complete(messages) {
      turn += 1;
      capturedSystem = messages[0].content;
      if (turn === 1) {
        return {
          type: 'tool_calls',
          intent: 'Write 12 files in parallel and check hardware env',
          calls: [
            ...batchCalls,
            { type: 'tool_call', tool: 'run_command', arguments: { command: 'printf "%s:%s" "$EMMA_CPU_CORES" "$EMMA_PARALLEL_IO"' } }
          ]
        };
      }
      return { type: 'final', text: 'All 13 parallel calls finished.' };
    }
  };

  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const task = await agent.createTask({ goal: 'Write 12 files and check hardware env', actorId: 'local-owner', actorRole: 'owner' });
  await agent.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.match(capturedSystem, /Live host hardware & uncapped parallel capacity/);

  const traces = store.listTaskTraces(task.id).filter(tr => tr.event === 'tool.result');
  assert.equal(traces.length, 13, 'all 13 batched calls (beyond old 8-call cap) should execute');

  const cmdRes = await executeTool('run_command', { command: 'printf "%s|%s|%s" "$EMMA_CPU_CORES" "$EMMA_PARALLEL_IO" "$EMMA_DISK_FREE_MB"' }, { workspace, store, taskId: 'env-test' });
  const [coresStr, ioStr, diskStr] = cmdRes.stdout.split('|');
  assert.ok(Number(coresStr) >= 1);
  assert.ok(Number(ioStr) >= 1);
  assert.ok(diskStr.length >= 1);
});

test('runQuickAction executes independent steps concurrently while respecting {{steps.alias}} dependencies', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-parallel-qa-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(home, { recursive: true, force: true }));

  await saveQuickAction({
    slug: 'parallel-dag-check',
    title: 'Parallel DAG check',
    description: 'Run two independent steps in parallel then one dependent summary step.',
    parameters: [{ name: 'tag', required: false, default: 'ok' }],
    steps: [
      { alias: 'a', tool: 'list_files', arguments: { path: '.' } },
      { alias: 'b', tool: 'list_files', arguments: { path: '.' } },
      { alias: 'c', tool: 'write_file', arguments: { path: 'summary.txt', content: '{{steps.a.tag}}|{{steps.b.tag}}|{{tag}}' } }
    ]
  }, { workspace });

  let inFlight = 0;
  let peakConcurrent = 0;
  const order = [];
  const res = await runQuickAction({
    nameOrCommand: '/parallel-dag-check tag=done',
    workspace,
    executeStep: async (tool, args, meta) => {
      order.push(`start:${meta.alias}`);
      inFlight += 1;
      peakConcurrent = Math.max(peakConcurrent, inFlight);
      await new Promise(r => setTimeout(r, 25));
      inFlight -= 1;
      order.push(`end:${meta.alias}`);
      if (meta.alias === 'a' || meta.alias === 'b') return { tag: meta.alias.toUpperCase() };
      return { content: args.content };
    }
  });

  assert.equal(res.ok, true);
  assert.equal(peakConcurrent, 2, 'independent steps a and b must run in parallel');
  assert.ok(order.indexOf('end:a') < order.indexOf('start:c'));
  assert.ok(order.indexOf('end:b') < order.indexOf('start:c'));
  assert.equal(res.finalResult.content, 'A|B|done');
});

test('ScheduledTaskService claims and runs more than 10 due schedules concurrently in one tick', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-parallel-sched-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });

  let inFlight = 0;
  let peakConcurrent = 0;
  const delivered = [];
  const scheduler = new ScheduledTaskService({
    store,
    agent: null,
    workspace,
    sendReply: async (chatId, text) => {
      inFlight += 1;
      peakConcurrent = Math.max(peakConcurrent, inFlight);
      await new Promise(r => setTimeout(r, 25));
      inFlight -= 1;
      delivered.push({ chatId, text });
      return { ok: true, messageId: `msg-${delivered.length}` };
    }
  });

  const pastDue = new Date(Date.now() - 5000).toISOString();
  for (let i = 0; i < 12; i += 1) {
    store.createScheduledTask({
      ownerActorId: 'local-owner',
      conversationId: '15551234567@s.whatsapp.net',
      goal: `Fast parallel reminder ${i}`,
      nextRunAt: pastDue,
      actionType: 'send_text',
      actionPayload: { text: `Ping ${i}` }
    });
  }

  await scheduler.tick();
  assert.equal(delivered.length, 12, 'all 12 due schedules should be claimed and executed in one tick without cap=10 bottleneck');
  assert.ok(peakConcurrent >= 4, `expected concurrent schedule execution (>=4), got ${peakConcurrent}`);
});

test('diagnose scope=system and /api/status report live hardware and parallel metrics and triggers execute in parallel', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-parallel-server-'));
  const adapter = new LiveAdapterFixture();
  const app = await createApp({ home, adapter, port: 0, host: '127.0.0.1' });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });

  const owner = '15551234567';
  const groupChat = '120363000000111222@g.us';
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);

  const sysDiag = await runDiagnostics({ scope: 'system' }, {
    store: app.store,
    gateway: adapter,
    workspace: app.agentRoot,
    home,
    hardware: app.hardware
  });
  assert.ok(sysDiag.hardware?.cpu?.cores >= 1);
  assert.ok(sysDiag.hardware?.parallel?.lanes?.io >= 2);
  assert.equal(sysDiag.hardware?.parallel?.uncappedDynamic, true);

  // Create two matching global/chat bypassAgent triggers with delayed actions to verify concurrent trigger execution.
  let concurrentTriggers = 0;
  let peakTriggerConcurrency = 0;
  const origExec = adapter.executeOperation.bind(adapter);
  adapter.executeOperation = async args => {
    concurrentTriggers += 1;
    peakTriggerConcurrency = Math.max(peakTriggerConcurrency, concurrentTriggers);
    await new Promise(r => setTimeout(r, 25));
    concurrentTriggers -= 1;
    return origExec(args);
  };

  app.store.createWhatsAppTrigger({
    ownerActorId: `whatsapp:${owner}`,
    conversationId: groupChat,
    scope: 'chat',
    name: 'Trigger One',
    eventType: 'messages.upsert',
    conditions: [{ path: 'text', contains: 'ping' }],
    actions: [{ type: 'send_text', text: 'Pong 1' }, { type: 'send_text', text: 'Pong 2' }],
    bypassAgent: true
  });
  app.store.createWhatsAppTrigger({
    ownerActorId: `whatsapp:${owner}`,
    conversationId: '*',
    scope: 'global',
    name: 'Trigger Two',
    eventType: 'messages.upsert',
    conditions: [{ path: 'text', contains: 'ping' }],
    actions: [{ type: 'send_text', text: 'Global Pong' }],
    bypassAgent: true
  });

  await adapter.receive({ senderJid: '15559998888@s.whatsapp.net', chatId: groupChat, text: 'ping everyone', messageId: 'trig-par-1' });
  assert.equal(adapter.sent.length, 3);
  assert.ok(peakTriggerConcurrency >= 2, `expected parallel trigger/action execution (>=2), got ${peakTriggerConcurrency}`);
});
