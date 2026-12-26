import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { createWhatsAppEventRuntime } from '../apps/server/lib/wa-event-runtime.mjs';
import { deterministicStandaloneToolCheck, executeStandaloneBotTool } from '../apps/server/lib/standalone-tools.mjs';
import { JsWorkerPool } from '../apps/server/lib/worker-pool.mjs';
import { createHardwareCoordinator, computeParallelProfile } from '../apps/server/lib/hardware-parallel.mjs';
import { AgentRuntime, executeTool } from '../apps/agent/engine.mjs';
import { saveQuickAction } from '../apps/agent/quick-actions.mjs';
import { createQuickActionEngine } from '../apps/server/lib/quick-action-engine.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { createApp } from '../apps/server/server.mjs';

class TriggerGatewayFixture {
  kind = 'baileys';
  liveIntegration = true;
  status = 'paired';
  onMessage = null;
  onEvent = null;
  onState = null;
  sent = [];
  operations = [];
  state() { return { state: 'paired', adapter: 'baileys', liveIntegration: true }; }
  async initialize() { return { state: 'paired' }; }
  selfIdentity() { return { botJid: '15559990002@s.whatsapp.net', botNumber: '15559990002', botLid: null, botName: 'EMMA' }; }
  async sendTyping() {}
  async sendText(chatId, text) {
    this.sent.push({ chatId, text });
    return { ok: true, messageId: `txt-${this.sent.length}` };
  }
  async executeOperation(payload) {
    this.operations.push(payload);
    if (payload?.operation === 'send_text') {
      this.sent.push({ chatId: payload.jid || payload.chatId, text: payload.text });
    }
    return { ok: true, operation: payload?.operation, messageId: `op-${this.operations.length}` };
  }
  async receive(message) { return this.onMessage?.(message); }
  getRuntimeHandle() {
    return {
      sock: new Proxy({}, {
        get: (_target, prop) => {
          if (prop === 'logout') {
            throw Object.assign(new Error('Socket method "logout" is blocked for pairing safety.'), { code: 'PAIRING_LIFECYCLE_BLOCKED' });
          }
          if (prop === 'sendMessage') {
            return async (jid, content) => {
              this.sent.push({ chatId: jid, text: content?.text || '' });
              return { key: { id: `sock-${this.sent.length}`, remoteJid: jid, fromMe: true } };
            };
          }
          return undefined;
        }
      }),
      isConnected: () => true,
      state: () => ({ state: 'paired', adapter: 'baileys' }),
      getOwnJid: () => '15559990002@s.whatsapp.net',
      getOwnNumber: () => '15559990002',
      normalizeJid: (jid, fb = null) => jid || fb || null,
      executeOperation: payload => this.executeOperation(payload),
      availableEvents: () => ['messages.upsert', 'group-participants.update']
    };
  }
  isSelfMessage(msg) { return Boolean(msg?.senderJid?.startsWith('15559990002')); }
  getChatParticipants() { return []; }
}

test('standalone TriggerEngine runs send_text, operation, quick_action, save_memory without AgentRuntime and enforces standalone safety', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-standalone-trig-'));
  const workspace = join(home, 'workspace');
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  await saveQuickAction({
    title: 'Ping Fast',
    slug: 'ping-fast',
    command: '/ping',
    description: 'Immediate standalone pong.',
    steps: [
      {
        alias: 'sendPong',
        tool: 'whatsapp_operation',
        arguments: { operation: 'send_text', jid: '{{chatId}}', text: 'Pong from quick action!' }
      }
    ]
  }, { workspace });

  store.setSetting('whatsapp.allowedNumbers', ['15551112222']);

  const gateway = new TriggerGatewayFixture();
  const hardware = createHardwareCoordinator();
  t.after(() => hardware.close());

  // Notice: zero agent, zero provider supplied anywhere
  const runtime = createWhatsAppEventRuntime({
    store,
    gateway,
    home,
    modulesDir: join(home, 'whatsapp-modules'),
    hardware
  });
  t.after(() => runtime.close());

  await runtime.create({
    id: 'standalone-multi-action',
    name: 'Standalone multi-action',
    code: `
      export const events = ['messages.upsert'];
      export const options = { dedupe: true };
      export async function handle(ev, ctx) {
        if (!/^!boost\\b/.test(ev.text)) return;
        await ctx.sendText(ev.chatId, 'Ack: ' + ev.text);
        await ctx.baileys.executeOperation({ operation: 'react', jid: ev.chatId, emoji: '⚡', messageId: ev.id });
        ctx.kv.set('last_boost', 'Triggered by ' + (ev.actorName || 'unknown'));
        let logoutBlocked = false;
        try { await ctx.sock.logout(); } catch (err) { logoutBlocked = err?.code === 'PAIRING_LIFECYCLE_BLOCKED'; }
        let leakBlocked = false;
        try { await ctx.sendText(ev.chatId, '<tool_call>{"tool":"run_command","arguments":{"command":"id"}}</tool_call>'); } catch (err) { leakBlocked = err?.code === 'OUTBOUND_LEAK_BLOCKED'; }
        return { bypassAgent: true, logoutBlocked, leakBlocked };
      }
    `
  });

  const message = {
    messageId: 'msg-boost-1',
    chatId: '15551112222@s.whatsapp.net',
    senderJid: '15551112222@s.whatsapp.net',
    text: '!boost status',
    timestamp: Math.floor(Date.now() / 1000),
    meta: { pushName: 'Alex' }
  };

  const res = await runtime.dispatch({ message, eventName: 'messages.upsert' });
  assert.deepEqual(res.matched, ['standalone-multi-action']);
  assert.equal(res.bypassedAgent, true);
  assert.equal(res.outcomes[0]?.result?.logoutBlocked, true);
  assert.equal(res.outcomes[0]?.result?.leakBlocked, true);

  assert.equal(gateway.sent.some(item => item.text === 'Ack: !boost status'), true);
  assert.equal(gateway.operations.some(op => op.operation === 'react' && op.emoji === '⚡'), true);
  assert.equal(gateway.operations.some(op => op.operation === 'logout'), false);
  assert.equal(gateway.sent.some(item => item.text.includes('run_command')), false);
  assert.equal(store.getWaModuleState('standalone-multi-action', 'last_boost'), 'Triggered by Alex');

  // Deduplication prevents firing twice for the same messageId
  const dupRes = await runtime.dispatch({ message, eventName: 'messages.upsert' });
  assert.deepEqual(dupRes.matched, []);

  // Standalone deterministic check & execution guard directly
  assert.equal(deterministicStandaloneToolCheck('run_command', { command: 'ls' }, { triggerMode: true }).action, 'rethink');
  assert.equal(deterministicStandaloneToolCheck('whatsapp_operation', { operation: 'send_text', text: 'ok' }, { gateway }).action, 'proceed');
  assert.equal(deterministicStandaloneToolCheck('save_memory', { key: 'token', content: 'api_key=abc' }).code, 'MEMORY_SECRET_DENIED');
  await assert.rejects(
    () => executeStandaloneBotTool('run_command', { command: 'ls' }, { store, gateway, hardware, triggerMode: true }),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
});

test('createApp fires triggers on independent parallel lane without stalling behind blocked AgentRuntime or chatQueues', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-trig-unblocked-'));
  const gateway = new TriggerGatewayFixture();

  let releaseSlowLlm;
  const slowLlmGate = new Promise(resolve => { releaseSlowLlm = resolve; });
  let slowLlmEntered = 0;

  const hangingProvider = {
    async complete() {
      slowLlmEntered += 1;
      await slowLlmGate;
      return { type: 'final', text: 'Slow response finally done.' };
    }
  };

  const app = await createApp({
    home,
    adapter: gateway,
    agentProvider: hangingProvider,
    reviewResponses: false
  });
  t.after(async () => {
    releaseSlowLlm?.();
    await app.close();
    await rm(home, { recursive: true, force: true });
  });

  app.store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'all',
    groupPolicy: 'all',
    groupReadMode: 'tagged_only'
  });

  await app.waEventRuntime.create({
    id: 'fast-instant-reply',
    name: 'Fast instant reply',
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (ev.text !== 'ping') return;
        await ctx.sendText(ev.chatId, 'instant pong');
        return { bypassAgent: true };
      }
    `
  });

  // Step 1: Send a slow LLM message that permanently blocks the chatQueue for this chat until releaseSlowLlm()
  const slowPromise = gateway.receive({
    messageId: 'slow-msg-1',
    chatId: '15550001111@s.whatsapp.net',
    senderJid: '15550001111@s.whatsapp.net',
    text: 'Do a deep slow analysis please',
    timestamp: Math.floor(Date.now() / 1000)
  });

  await new Promise(r => setTimeout(r, 40));
  assert.equal(slowLlmEntered, 1, 'slow LLM task should be actively occupying chatQueue');

  // Step 2: While the SAME chat queue is stalled on the LLM, send a trigger message.
  // Because triggers run BEFORE and OUTSIDE chatQueues without touching agent, it completes right away!
  const startedAt = Date.now();
  await gateway.receive({
    messageId: 'fast-trig-1',
    chatId: '15550001111@s.whatsapp.net',
    senderJid: '15550001111@s.whatsapp.net',
    text: 'ping',
    timestamp: Math.floor(Date.now() / 1000)
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(gateway.sent.some(m => m.text === 'instant pong'), true);
  assert.ok(elapsedMs < 500, `Expected standalone trigger to finish immediately while agent queue is blocked, took ${elapsedMs}ms`);
  // Make sure bypassAgent didn't even touch hangingProvider
  assert.equal(slowLlmEntered, 1);

  releaseSlowLlm();
  await slowPromise;
});

test('WhatsApp module store CRUD and runtime hot-reload cleanly replace active listeners without duplication', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-wamods-reload-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  const gateway = new TriggerGatewayFixture();
  const runtime = createWhatsAppEventRuntime({ store, gateway, home, modulesDir: join(home, 'whatsapp-modules') });
  t.after(async () => {
    await runtime.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  await runtime.create({
    id: 'cached-rule',
    name: 'Cached rule',
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (/^alpha-(\\d+)$/.test(ev.text)) await ctx.sendText(ev.chatId, 'alpha:' + ev.text);
      }
    `
  });

  const firstRead = store.listWaModules();
  assert.equal(firstRead.length, 1);
  assert.equal(firstRead[0].id, 'cached-rule');

  await runtime.update({
    id: 'cached-rule',
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (/^beta-(\\d+)$/.test(ev.text)) await ctx.sendText(ev.chatId, 'beta:' + ev.text);
      }
    `
  });

  await runtime.dispatch({ message: { messageId: 'r1', chatId: 'c@s.whatsapp.net', senderJid: 'c@s.whatsapp.net', text: 'alpha-42' }, eventName: 'messages.upsert' });
  await runtime.dispatch({ message: { messageId: 'r2', chatId: 'c@s.whatsapp.net', senderJid: 'c@s.whatsapp.net', text: 'beta-99' }, eventName: 'messages.upsert' });
  assert.deepEqual(gateway.sent, [{ chatId: 'c@s.whatsapp.net', text: 'beta:beta-99' }]);

  const removed = await runtime.delete('cached-rule');
  assert.equal(removed.deleted, true);
  assert.equal(store.listWaModules().length, 0);
});

test('JsWorkerPool.runBatch executes multi-chunk CPU ops concurrently and hardware exposes dedicated triggers lane & parallel collectSnapshot', async t => {
  const hw = createHardwareCoordinator();
  const pool = new JsWorkerPool({ hardware: hw });
  t.after(() => {
    pool.close();
    hw.close();
  });

  const profile = computeParallelProfile({
    cpu: { cores: 16, arch: 'x64', tier: 'x86_64', loadPerCore: 0.1 },
    memory: { totalBytes: 32 * 1024 ** 3, availableBytes: 24 * 1024 ** 3, availableMb: 24576, usedRatio: 0.25 },
    gpu: { available: false, count: 0, kind: 'none', vramFreeMb: 0 },
    disk: { unknown: false, minTotalBytes: 500 * 1024 ** 3, minAvailableBytes: 250 * 1024 ** 3 },
    eventLoopLagMs: 0
  });
  assert.ok(profile.lanes.triggers >= 16);

  const snap = await hw.snapshot({ force: true });
  assert.ok(snap.profile.lanes.triggers >= 1);

  const texts = Array.from({ length: 40 }, (_, i) => (i % 5 === 0 ? `urgent ticket #${i}` : `routine log line ${i}`));
  const regexMatches = await pool.runBatch('regexMatchMany', texts, {
    batchSize: 10,
    extraPayload: { pattern: 'urgent ticket #(\\d+)', flags: 'i' }
  });
  assert.equal(regexMatches.length, 40);
  assert.equal(regexMatches[0], true);
  assert.equal(regexMatches[1], false);
  assert.equal(regexMatches[5], true);

  const scored = await pool.runBatch('textScoreMany', [
    'deploy database migration script',
    'make coffee in the breakroom',
    'database backup script verified'
  ], {
    batchSize: 2,
    extraPayload: { terms: ['database', 'script'] }
  });
  assert.equal(scored.length, 3);
  assert.equal(scored[0], 2);
  assert.equal(scored[1], 0);
  assert.equal(scored[2], 2);
});

test('AgentRuntime runs batch rethink checks in parallel and preserves valid tool calls when one call in batch is blocked', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-agent-rethink-par-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  const baseHardware = createHardwareCoordinator();
  const hardware = {
    ...baseHardware,
    async runParallelSettled(items, workerFn, opts) {
      return Promise.all(items.map((item, index) => workerFn(item, index).then(
        value => ({ status: 'fulfilled', value }),
        reason => ({ status: 'rejected', reason })
      )));
    }
  };
  t.after(async () => {
    baseHardware.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  const gateway = new TriggerGatewayFixture();
  let modelStep = 0;
  let activeRethinkCalls = 0;
  let maxConcurrentRethinks = 0;

  const provider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('Pre-action rethink check')) {
        activeRethinkCalls += 1;
        maxConcurrentRethinks = Math.max(maxConcurrentRethinks, activeRethinkCalls);
        await new Promise(r => setTimeout(r, 80));
        activeRethinkCalls -= 1;
        const userPayload = JSON.parse(messages[1].content);
        if (userPayload?.proposedAction?.arguments?.messageId === 'BLOCK_THIS') {
          return { action: 'rethink', reason: 'blocked_in_batch', feedback: 'Blocked single bad call in batch' };
        }
        return { action: 'proceed' };
      }

      modelStep += 1;
      if (modelStep === 1) {
        return {
          type: 'tool_calls',
          calls: [
            { tool: 'whatsapp_operation', arguments: { operation: 'delete_message', jid: '15551112222@s.whatsapp.net', messageId: 'Batch one' } },
            { tool: 'whatsapp_operation', arguments: { operation: 'delete_message', jid: '15551112222@s.whatsapp.net', messageId: 'BLOCK_THIS' } },
            { tool: 'whatsapp_operation', arguments: { operation: 'delete_message', jid: '15551112222@s.whatsapp.net', messageId: 'Batch two' } }
          ]
        };
      }
      return { type: 'final', text: 'Deleted valid batch items and skipped the blocked one.' };
    }
  };

  const agent = new AgentRuntime({
    provider,
    store,
    workspace: join(home, 'workspace'),
    gateway,
    hardware,
    rethinkActions: true,
    reviewResponses: false
  });
  store.setSetting('whatsapp.allowedNumbers', ['15551112222']);

  const task = await agent.createTask({
    goal: 'Delete batch messages',
    actorId: 'whatsapp:15551112222',
    actorRole: 'owner',
    conversationId: '15551112222@s.whatsapp.net'
  });
  await agent.running.get(task.id);

  assert.ok(maxConcurrentRethinks >= 2, `Expected concurrent pre-action rethink checks (>=2), observed ${maxConcurrentRethinks}`);
  assert.equal(gateway.operations.some(op => op.messageId === 'Batch one'), true);
  assert.equal(gateway.operations.some(op => op.messageId === 'Batch two'), true);
  assert.equal(gateway.operations.some(op => op.messageId === 'BLOCK_THIS'), false);
});

test('BaileysAdapter.handleMessages processes upsert batches in parallel so fast text does not wait for slow media download', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-par-'));
  let releaseMedia;
  const mediaGate = new Promise(resolve => { releaseMedia = resolve; });
  const dispatched = [];

  let socket;
  const handlers = new Map();
  const ev = {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
    off(name, fn) { handlers.set(name, (handlers.get(name) || []).filter(x => x !== fn)); },
    async emit(name, payload) { for (const fn of handlers.get(name) || []) await fn(payload); }
  };

  const adapter = new BaileysAdapter({
    home,
    onMessage: msg => {
      dispatched.push({ messageId: msg.messageId, text: msg.text, at: Date.now() });
    },
    mediaDownloader: async () => {
      await mediaGate;
      return Buffer.from('fake-image-bytes');
    },
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15559990002@s.whatsapp.net' } }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: () => {
      socket = {
        ev,
        user: { id: '15559990002@s.whatsapp.net' },
        end() {}
      };
      queueMicrotask(() => ev.emit('connection.update', { connection: 'open' }));
      return socket;
    }
  });
  t.after(async () => {
    releaseMedia?.();
    await adapter.close?.();
    await rm(home, { recursive: true, force: true });
  });

  await adapter.initialize();
  await adapter.connect();

  const handlePromise = adapter.handleMessages({
    type: 'notify',
    messages: [
      {
        key: { id: 'slow-media-msg', remoteJid: '15551110001@s.whatsapp.net', fromMe: false },
        message: { imageMessage: { mimetype: 'image/jpeg', caption: 'heavy photo' } },
        messageTimestamp: 100
      },
      {
        key: { id: 'fast-text-msg', remoteJid: '15551110002@s.whatsapp.net', fromMe: false },
        message: { conversation: 'ping trigger' },
        messageTimestamp: 101
      }
    ]
  });

  // Fast text message should already have dispatched while slow media is still blocked!
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(dispatched.map(d => d.messageId), ['fast-text-msg']);

  releaseMedia();
  await handlePromise;
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].messageId, 'slow-media-msg');

  // Verify parallel listInboundMedia works cleanly on disk files
  const tmpPic = join(adapter.mediaDir, `${Date.now()}-abcdef-photo.jpg`);
  await writeFile(tmpPic, Buffer.from('abc'));
  const listed = await adapter.listInboundMedia({ kind: 'image' });
  assert.equal(listed.items.some(item => item.fileName === 'photo.jpg'), true);
});

test('Inbound /command quick actions run strictly standalone without AgentRuntime or stalling behind chatQueues, with full agent visibility', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-standalone-qa-'));
  const gateway = new TriggerGatewayFixture();

  let releaseSlowLlm;
  const slowLlmGate = new Promise(resolve => { releaseSlowLlm = resolve; });
  let llmCalls = 0;
  let selectorCalls = 0;

  const hangingProvider = {
    async complete() {
      llmCalls += 1;
      await slowLlmGate;
      return { type: 'final', text: 'Slow agent task finished.' };
    }
  };
  const spyingSelector = {
    noteReplySent() {},
    noteProcessedMessage() {},
    async select({ message }) {
      selectorCalls += 1;
      if (String(message?.text || '').startsWith('/')) {
        throw new Error('Quick actions must run standalone before ChatSelector.select()!');
      }
      return {
        engage: true,
        allowed: true,
        auth: { allowed: true, role: 'owner', isOwner: true },
        screening: { shouldReply: true, isTask: true, ack: '' }
      };
    },
    async selectEvent() {
      selectorCalls += 1;
      return { engage: false };
    }
  };

  const app = await createApp({
    home,
    adapter: gateway,
    agentProvider: hangingProvider,
    chatSelector: spyingSelector,
    reviewResponses: false
  });
  t.after(async () => {
    releaseSlowLlm?.();
    await app.close();
    await rm(home, { recursive: true, force: true });
  });

  app.store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  app.store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'all' });

  await saveQuickAction({
    slug: 'bot-greet',
    command: '/bot-greet',
    title: 'Standalone Bot Greet',
    description: 'Standalone quick greeting without AgentRuntime.',
    parameters: [{ name: 'target', required: false, default: 'friend', description: 'Recipient name' }],
    steps: [
      {
        alias: 'say',
        tool: 'whatsapp_operation',
        arguments: { operation: 'send_text', jid: '{{chatId}}', text: 'Yo {{target|friend}}!' }
      }
    ]
  }, { workspace: app.agentRoot });

  // Confirm manage_whatsapp_modules enforces owner-only access and rejects path traversal
  const ownerCtx = {
    workspace: app.agentRoot,
    store: app.store,
    waEventRuntime: app.waEventRuntime,
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net'
  };
  await assert.rejects(
    () => executeTool('manage_whatsapp_modules', {
      action: 'create',
      name: 'blocked-for-participant',
      code: 'export default () => {};'
    }, { ...ownerCtx, actorRole: 'participant' }),
    err => err.code === 'ACCESS_DENIED'
  );
  await assert.rejects(
    () => executeTool('manage_whatsapp_modules', {
      action: 'create',
      name: 'bad-path',
      entry: '../escape.mjs',
      code: 'export default () => {};'
    }, ownerCtx),
    err => err.code === 'MODULE_PATH_INVALID'
  );

  // Confirm a standalone module runs cleanly without waking AgentRuntime
  await app.waEventRuntime.create({
    id: 'standalone-no-agent',
    name: 'Standalone no agent',
    code: 'export const events = ["messages.upsert"]; export async function handle(ev) { if (ev.text === "legacy-trigger-test") return { handled: true, bypassAgent: true }; }'
  });
  const modRes = await app.waEventRuntime.dispatch({
    message: {
      messageId: 'msg-legacy-1',
      chatId: '15550001111@s.whatsapp.net',
      senderJid: '15550001111@s.whatsapp.net',
      text: 'legacy-trigger-test',
      timestamp: Math.floor(Date.now() / 1000)
    },
    eventName: 'messages.upsert'
  });
  assert.deepEqual(modRes.matched, ['standalone-no-agent']);
  assert.equal(app.store.listTasks().length, 0);

  // Occupy the chat queue with a stalled LLM task
  const slowChatPromise = gateway.receive({
    messageId: 'msg-slow-agent-1',
    chatId: '15550001111@s.whatsapp.net',
    senderJid: '15550001111@s.whatsapp.net',
    text: 'Wait on a slow response please',
    timestamp: Math.floor(Date.now() / 1000)
  });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(llmCalls, 1);
  assert.equal(app.store.listTasks().length, 1);

  // Send inbound slash quick action while chatQueue is stalled on LLM:
  // Must execute immediately via standalone QuickActionEngine, create ZERO new tasks, ZERO LLM calls, ZERO selector calls!
  const qaStart = Date.now();
  await gateway.receive({
    messageId: 'msg-qa-1',
    chatId: '15550001111@s.whatsapp.net',
    senderJid: '15550001111@s.whatsapp.net',
    text: '/bot-greet target=Sam',
    timestamp: Math.floor(Date.now() / 1000),
    meta: { pushName: 'Owner' }
  });
  const qaElapsed = Date.now() - qaStart;

  assert.ok(qaElapsed < 500, `Expected standalone quick action to run immediately without queuing behind stalled agent task, took ${qaElapsed}ms`);
  assert.equal(gateway.sent.some(m => m.text === 'Yo Sam!'), true);
  // Still only the 1 original stalled task — quick action created ZERO agent tasks!
  assert.equal(app.store.listTasks().length, 1);
  assert.equal(llmCalls, 1);
  assert.equal(selectorCalls, 1);

  // Linked visibility: assistant message & event recorded cleanly for the agent to inspect later
  const transcript = app.store.listConversationMessages('15550001111@s.whatsapp.net', { limit: 20 });
  assert.equal(
    transcript.some(m => m.role === 'assistant' && m.content === 'Yo Sam!' && m.metadata?.standalone === true && m.metadata?.source === 'quick_action'),
    true
  );

  const automationDiag = await runDiagnostics({ scope: 'automation' }, {
    store: app.store,
    gateway,
    workspace: app.agentRoot,
    repoRoot: process.cwd()
  });
  assert.equal(automationDiag.waModules.executionMode, 'programmable_esm_runtime');
  assert.equal(automationDiag.quickActions.executionMode, 'standalone');
  assert.equal(automationDiag.quickActions.recentExecutions.some(e => e.event === 'quick_action.executed' && e.subject === 'bot-greet'), true);

  const qaDiag = await runDiagnostics({ scope: 'quick_actions' }, {
    store: app.store,
    gateway,
    workspace: app.agentRoot,
    repoRoot: process.cwd()
  });
  assert.equal(qaDiag.executionMode, 'standalone');
  assert.equal(qaDiag.recentRuns.some(r => r.slug === 'bot-greet' && r.status === 'succeeded'), true);

  // Agent can inspect and edit quick action / trigger when asked
  const editedQa = await executeTool('quick_action', {
    action: 'edit',
    target: 'bot-greet',
    description: 'Updated standalone greeting'
  }, ownerCtx);
  assert.equal(editedQa.definition.description, 'Updated standalone greeting');

  releaseSlowLlm();
  await slowChatPromise;
});

test('QuickActionEngine executes cleanly offline without AgentRuntime instance at all', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-qa-engine-only-'));
  const workspace = join(home, 'workspace');
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  const hardware = createHardwareCoordinator();
  t.after(async () => {
    hardware.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  await saveQuickAction({
    slug: 'status-ping',
    command: '/status-ping',
    title: 'Status Ping',
    description: 'Saves memory and reports result.',
    steps: [
      {
        alias: 'mem',
        tool: 'save_memory',
        arguments: { key: 'bot.ping', content: 'alive', scope: 'actor', kind: 'fact' }
      }
    ]
  }, { workspace });

  const replies = [];
  const engine = createQuickActionEngine({
    store,
    workspace,
    hardware,
    sendReply: async (chatId, text) => {
      replies.push({ chatId, text });
      return { ok: true, messageId: `qa-reply-${replies.length}`, text };
    }
  });
  t.after(() => engine.close());

  const res = await engine.run({
    message: {
      messageId: 'offline-qa-1',
      chatId: '15551234567@s.whatsapp.net',
      senderJid: '15551234567@s.whatsapp.net',
      text: '/status-ping'
    },
    auth: { allowed: true, role: 'owner', isOwner: true },
    senderNumber: '15551234567',
    senderName: 'Owner'
  });

  assert.equal(res.ok, true);
  assert.equal(res.standalone, true);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /\/status-ping completed/);
  assert.equal(store.searchMemory('whatsapp:15551234567', 'alive').length, 1);
  assert.equal(store.listTasks().length, 0);
});

test('Standalone triggers and quick actions strictly enforce chatting policies, tag rules, custom policies, role permissions, and destination boundaries', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-standalone-policies-'));
  const gateway = new TriggerGatewayFixture();

  let llmCalls = 0;
  const app = await createApp({
    home,
    adapter: gateway,
    agentProvider: {
      async complete() {
        llmCalls += 1;
        return { type: 'final', text: 'Should not reach LLM' };
      }
    },
    reviewResponses: false
  });
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });

  const owner = '15550001111';
  const participant = '15550002222';
  const blockedUser = '15550003333';
  const thirdUser = '15550004444';
  const allowedGroup = '120363111000111000@g.us';
  const mutedGroup = '120363222000222000@g.us';
  const unlistedGroup = '120363333000333000@g.us';

  app.store.setSetting('whatsapp.allowedNumbers', [owner]);
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'all',
    groupPolicy: 'allowlist',
    groupJids: [allowedGroup, mutedGroup],
    blockedGroupJids: [],
    blockedNumbers: [blockedUser],
    groupReadMode: 'tagged_only',
    groupTagging: { mode: 'owners_only', numbers: [] },
    nonOwnerTools: 'chat',
    customPolicies: {
      global: '',
      chats: {
        [mutedGroup]: 'No welcome messages'
      }
    }
  });
  app.store.setChatPriority(mutedGroup, { priority: 'muted', reason: 'Do not disturb' });

  await saveQuickAction({
    slug: 'say-hi',
    command: '/say-hi',
    title: 'Say Hi',
    description: 'Sends a greeting via whatsapp_operation.',
    parameters: [
      { name: 'target', required: false, default: 'current', description: 'Destination chat' },
      { name: 'note', required: false, default: 'Hello!', description: 'Greeting text' }
    ],
    steps: [
      {
        alias: 'send',
        tool: 'whatsapp_operation',
        arguments: { operation: 'send_text', jid: '{{target}}', text: '{{note|Hello!}}' }
      }
    ]
  }, { workspace: app.agentRoot });

  await saveQuickAction({
    slug: 'save-note',
    command: '/save-note',
    title: 'Save Note',
    description: 'Saves a note to actor memory.',
    parameters: [{ name: 'note', required: false, default: 'ok', description: 'Note content' }],
    steps: [
      {
        alias: 'mem',
        tool: 'save_memory',
        arguments: { key: 'qa.note', content: '{{note|ok}}', scope: 'actor', kind: 'fact' }
      }
    ]
  }, { workspace: app.agentRoot });

  await app.waEventRuntime.create({
    id: 'global-auto-pong',
    name: 'Global auto-pong',
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (!ev.text.includes('!ping')) return;
        const p = ctx.policy.evaluateInbound(ev);
        if (!p.allowed || p.filtered) return;
        await ctx.sendText(ev.chatId, 'pong');
        return { bypassAgent: true };
      }
    `
  });

  await app.waEventRuntime.create({
    id: 'global-join-welcome',
    name: 'Global join-welcome',
    code: `
      export const events = ['group-participants.update'];
      export async function handle(ev, ctx) {
        if (ev.event?.action !== 'add') return;
        const p = ctx.policy.evaluateInbound(ev);
        if (!p.allowed || p.filtered) return;
        await ctx.sendText(ev.chatId, 'Welcome ' + (ev.actorName || 'friend') + '!');
        return { bypassAgent: true };
      }
    `
  });

  await app.waEventRuntime.create({
    id: 'cross-chat-forwarder',
    name: 'Cross-chat forwarder',
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (ev.text !== '!forward-muted') return;
        const dest = ctx.policy.checkDestination(${JSON.stringify(mutedGroup)}, ev.chatId, ev.actorJid);
        if (!dest.allowed) return { bypassAgent: true, blocked: true };
        await ctx.sendText(${JSON.stringify(mutedGroup)}, 'Should be blocked by muted destination policy');
        return { bypassAgent: true };
      }
    `
  });

  const beforeSentCount = gateway.sent.length;

  // 1. Blocked number cannot run triggers or /commands in DM
  await gateway.receive({
    messageId: 'pol-blocked-1',
    chatId: `${blockedUser}@s.whatsapp.net`,
    senderJid: `${blockedUser}@s.whatsapp.net`,
    text: '!ping'
  });
  await gateway.receive({
    messageId: 'pol-blocked-2',
    chatId: `${blockedUser}@s.whatsapp.net`,
    senderJid: `${blockedUser}@s.whatsapp.net`,
    text: '/save-note hacked'
  });
  assert.equal(gateway.sent.length, beforeSentCount);

  // 2. Muted group ignores both message triggers, /commands, and join event triggers
  await gateway.receive({
    messageId: 'pol-muted-1',
    chatId: mutedGroup,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '!ping',
    meta: { mentionedSelf: true }
  });
  await gateway.receive({
    messageId: 'pol-muted-2',
    chatId: mutedGroup,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '/say-hi',
    meta: { mentionedSelf: true }
  });
  await app.store.setChatPriority(mutedGroup, { priority: 'normal' });
  await gateway.onEvent?.({
    eventId: 'pol-muted-evt-1',
    event: 'group-participants.update',
    socketEvent: 'group-participants.update',
    action: 'add',
    chatId: mutedGroup,
    actorJid: `${owner}@s.whatsapp.net`,
    actorNumber: owner,
    actorName: 'Sam',
    summary: 'Sam joined',
    actionable: true
  });
  assert.equal(gateway.sent.length, beforeSentCount, 'Muted priority and "No welcome messages" custom policy must block replies');
  app.store.setChatPriority(mutedGroup, { priority: 'muted' });

  // 3. Unlisted group is blocked by groupPolicy=allowlist
  await gateway.receive({
    messageId: 'pol-unlisted-1',
    chatId: unlistedGroup,
    senderJid: `${participant}@s.whatsapp.net`,
    text: '!ping',
    meta: { mentionedSelf: true }
  });
  assert.equal(gateway.sent.length, beforeSentCount);

  // 4. Allowed group is tagged_only + owners_only tagging:
  //    a) Untagged trigger & untagged /command -> ignored
  await gateway.receive({
    messageId: 'pol-tag-1',
    chatId: allowedGroup,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '!ping'
  });
  await gateway.receive({
    messageId: 'pol-tag-2',
    chatId: allowedGroup,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '/say-hi note=untagged'
  });
  assert.equal(gateway.sent.length, beforeSentCount);

  //    b) Non-owner tagging EMMA when groupTagging=owners_only -> still filtered
  await gateway.receive({
    messageId: 'pol-tag-3',
    chatId: allowedGroup,
    senderJid: `${participant}@s.whatsapp.net`,
    text: '/say-hi note=unauthorized-tag',
    meta: { mentionedSelf: true }
  });
  assert.equal(gateway.sent.length, beforeSentCount);

  //    c) Owner tagging EMMA -> allowed & executes standalone!
  await gateway.receive({
    messageId: 'pol-tag-4',
    chatId: allowedGroup,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '/say-hi note=owner-tagged',
    meta: { mentionedSelf: true }
  });
  assert.equal(gateway.sent.some(m => m.chatId === allowedGroup && m.text === 'owner-tagged'), true);

  // 5. Custom policy ignoreLinks blocks triggers & /commands containing links
  app.store.setSetting('whatsapp.chatAccess', {
    ...app.store.getSetting('whatsapp.chatAccess'),
    customPolicies: {
      global: 'ignore links',
      chats: { [mutedGroup]: 'No welcome messages' }
    }
  });
  const countBeforeLink = gateway.sent.length;
  await gateway.receive({
    messageId: 'pol-link-1',
    chatId: `${owner}@s.whatsapp.net`,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '!ping https://example.com'
  });
  await gateway.receive({
    messageId: 'pol-link-2',
    chatId: `${owner}@s.whatsapp.net`,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '/say-hi note=https://example.com'
  });
  assert.equal(gateway.sent.length, countBeforeLink);

  // 6. Trigger destination policy blocks sending into a muted destination even from an allowed DM
  await gateway.receive({
    messageId: 'pol-dest-1',
    chatId: `${owner}@s.whatsapp.net`,
    senderJid: `${owner}@s.whatsapp.net`,
    text: '!forward-muted'
  });
  assert.equal(gateway.sent.some(m => m.chatId === mutedGroup), false);

  // 7. Non-owner cross-chat blocking & nonOwnerTools='chat' restriction
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'all',
    groupPolicy: 'allowlist',
    groupJids: [allowedGroup],
    blockedGroupJids: [],
    blockedNumbers: [blockedUser],
    groupReadMode: 'adaptive',
    groupTagging: { mode: 'anyone', numbers: [] },
    nonOwnerTools: 'chat',
    customPolicies: { global: '', chats: {} }
  });

  //    a) With nonOwnerTools='chat', participant cannot run /say-hi (quick_action is owner-only and whatsapp_operation is denied)
  const countBeforeNonOwnerChat = gateway.sent.length;
  await gateway.receive({
    messageId: 'pol-role-1',
    chatId: `${participant}@s.whatsapp.net`,
    senderJid: `${participant}@s.whatsapp.net`,
    text: '/say-hi'
  });
  assert.equal(
    gateway.sent.slice(countBeforeNonOwnerChat).some(m => /Could not run \/say-hi:.*(quick actions are not enabled|not allowed)/i.test(m.text)),
    true
  );

  //    b) Even if legacy nonOwnerTools='full' is stored in SQLite, participant gets zero tools and cannot send cross-chat messages
  app.store.setSetting('whatsapp.chatAccess', {
    ...app.store.getSetting('whatsapp.chatAccess'),
    nonOwnerTools: 'full'
  });
  const countBeforeLegacyFull = gateway.sent.length;
  await gateway.receive({
    messageId: 'pol-cross-1',
    chatId: `${participant}@s.whatsapp.net`,
    senderJid: `${participant}@s.whatsapp.net`,
    text: `/say-hi target=${thirdUser}@s.whatsapp.net note=cross-chat-hi`
  });
  assert.equal(gateway.sent.some(m => m.chatId === `${thirdUser}@s.whatsapp.net`), false);
  assert.equal(
    gateway.sent.slice(countBeforeLegacyFull).some(m => m.chatId === `${participant}@s.whatsapp.net` && /Could not run \/say-hi:.*(quick actions are not enabled|not allowed)/i.test(m.text)),
    true
  );

  assert.equal(llmCalls, 0);
  assert.equal(app.store.listTasks().length, 0);
});

test('Standalone triggers with bypassReadMode=true run outside agent reasoning even in tagged_only groups while respecting hard access and mute rules', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-bypass-readmode-'));
  const gateway = new TriggerGatewayFixture();

  let llmCalls = 0;
  const app = await createApp({
    home,
    adapter: gateway,
    agentProvider: {
      async complete() {
        llmCalls += 1;
        return { type: 'final', text: 'Should never call LLM' };
      }
    },
    reviewResponses: false
  });
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });

  const owner = '15550001111';
  const participant = '15550002222';
  const blockedUser = '15550003333';
  const allowedGroup = '120363444000444000@g.us';
  const mutedGroup = '120363555000555000@g.us';
  const unlistedGroup = '120363666000666000@g.us';

  app.store.setSetting('whatsapp.allowedNumbers', [owner]);
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'all',
    groupPolicy: 'allowlist',
    groupJids: [allowedGroup, mutedGroup],
    blockedGroupJids: [],
    blockedNumbers: [blockedUser],
    groupReadMode: 'tagged_only',
    groupTagging: { mode: 'owners_only', numbers: [] },
    nonOwnerTools: 'chat',
    customPolicies: { global: '', chats: {} }
  });
  app.store.setChatPriority(mutedGroup, { priority: 'muted', reason: 'Silenced' });

  // Normal module (bypassReadMode=false)
  await app.waEventRuntime.create({
    id: 'normal-ping',
    name: 'normal-ping',
    bypassReadMode: false,
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (!ev.text.includes('!ping')) return;
        const p = ctx.policy.evaluateInbound(ev);
        if (!p.allowed || p.filtered) return;
        await ctx.sendText(ev.chatId, 'pong');
        return { bypassAgent: true };
      }
    `
  });

  // Antilink-style standalone module (bypassReadMode=true)
  await app.waEventRuntime.create({
    id: 'antilink-guard',
    name: 'antilink-guard',
    bypassReadMode: true,
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (!/https?:\\/\\/\\S+/i.test(ev.text)) return;
        await ctx.sendText(ev.chatId, 'Links blocked.');
        return { bypassAgent: true };
      }
    `
  });

  // Event module with bypassReadMode=true
  await app.waEventRuntime.create({
    id: 'join-guard',
    name: 'join-guard',
    bypassReadMode: true,
    code: `
      export const events = ['group-participants.update'];
      export async function handle(ev, ctx) {
        if (ev.event?.action !== 'add') return;
        await ctx.sendText(ev.chatId, 'Welcome ' + (ev.actorName || 'friend') + '!');
        return { bypassAgent: true };
      }
    `
  });

  // 1. Untagged !ping (bypassReadMode=false) stays filtered under tagged_only
  await gateway.receive({
    messageId: 'brm-1',
    chatId: allowedGroup,
    senderJid: `${participant}@s.whatsapp.net`,
    text: '!ping'
  });
  assert.equal(gateway.sent.length, 0);

  // 2. Untagged link (bypassReadMode=true) FIRES in tagged_only allowed group without agent loop
  await gateway.receive({
    messageId: 'brm-2',
    chatId: allowedGroup,
    senderJid: `${participant}@s.whatsapp.net`,
    text: 'join https://spam.example now'
  });
  assert.equal(gateway.sent.length, 1);
  assert.equal(gateway.sent[0].chatId, allowedGroup);
  assert.equal(gateway.sent[0].text, 'Links blocked.');

  // 3. Join event trigger (bypassReadMode=true) FIRES in tagged_only allowed group
  await gateway.onEvent?.({
    eventId: 'brm-evt-1',
    event: 'group-participants.update',
    socketEvent: 'group-participants.update',
    action: 'add',
    chatId: allowedGroup,
    actorJid: `${participant}@s.whatsapp.net`,
    actorNumber: participant,
    actorName: 'Alex',
    summary: 'Alex joined',
    actionable: true
  });
  assert.equal(gateway.sent.length, 2);
  assert.equal(gateway.sent[1].text, 'Welcome Alex!');

  // 4. Hard access boundaries and muted chats still block bypassReadMode=true triggers
  await gateway.receive({
    messageId: 'brm-muted',
    chatId: mutedGroup,
    senderJid: `${participant}@s.whatsapp.net`,
    text: 'https://spam.example in muted group'
  });
  await gateway.receive({
    messageId: 'brm-unlisted',
    chatId: unlistedGroup,
    senderJid: `${participant}@s.whatsapp.net`,
    text: 'https://spam.example in unlisted group'
  });
  await gateway.receive({
    messageId: 'brm-blocked',
    chatId: `${blockedUser}@s.whatsapp.net`,
    senderJid: `${blockedUser}@s.whatsapp.net`,
    text: 'https://spam.example from blocked user'
  });
  assert.equal(gateway.sent.length, 2);
  assert.equal(llmCalls, 0);
  assert.equal(app.store.listTasks().length, 0);
});

