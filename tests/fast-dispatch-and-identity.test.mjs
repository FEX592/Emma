import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, executeTool } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { ScheduledTaskService } from '../apps/server/lib/scheduler.mjs';
import { saveQuickAction } from '../apps/agent/quick-actions.mjs';
import { createApp } from '../apps/server/server.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { inferScheduleExecution } from '../apps/agent/fast-dispatch.mjs';

const settings = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'http://127.0.0.1:1',
  requestTimeoutMs: 1000,
  maxRetries: 0
};

async function makeTempEnv(t, prefix = 'emma-fast-') {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  return { home, store };
}

test('WhatsApp identity strictly separates EMMA paired second number from owner first number across adapter, prompts, and diagnostics', async t => {
  const { home, store } = await makeTempEnv(t, 'emma-wa-identity-');
  const botNumber = '15559990002';
  const ownerNumber = '15551110001';
  store.setSetting('whatsapp.allowedNumbers', [ownerNumber]);

  const adapter = new BaileysAdapter({
    home,
    antiBan: { delay: async () => {}, minTypingMs: 0, maxTypingMs: 0 },
    authStateLoader: async () => ({
      state: {
        creds: {
          registered: true,
          me: { id: `${botNumber}:7@s.whatsapp.net`, lid: '9988776655:7@lid', name: 'EMMA Second' }
        },
        keys: {}
      },
      saveCreds: async () => {}
    }),
    socketFactory: () => ({
      ev: { on() {}, off() {} },
      user: { id: `${botNumber}:7@s.whatsapp.net`, lid: '9988776655:7@lid', name: 'EMMA Second' },
      sendPresenceUpdate: async () => {},
      sendMessage: async () => ({ key: { id: 'OUT-1' } }),
      end() {}
    })
  });
  await adapter.initialize();
  await adapter.connect();
  adapter.status = 'paired';

  const identity = adapter.selfIdentity();
  assert.equal(identity.botNumber, botNumber);
  assert.equal(identity.botJid, `${botNumber}@s.whatsapp.net`);
  assert.equal(identity.botLid, '9988776655@lid');
  assert.equal(identity.botName, 'EMMA Second');

  // Public state() must not leak raw phone numbers / JIDs
  const safeState = adapter.state();
  assert.equal(safeState.state, 'paired');
  assert.equal(safeState.botNumber, undefined);
  assert.equal(safeState.botJid, undefined);

  const diag = await runDiagnostics({ scope: 'whatsapp' }, { store, gateway: adapter });
  assert.equal(diag.gateway.state, 'paired');
  assert.equal(diag.selfIdentity.botNumber, botNumber);
  assert.deepEqual(diag.ownerNumbers, [`+${ownerNumber}`]);

  let capturedScreenPrompt = '';
  let capturedTaskPrompts = [];
  const provider = {
    async complete(messages) {
      const systemContent = String(messages[0]?.content || '');
      if (systemContent.includes('Inbound WhatsApp message screening')) {
        capturedScreenPrompt = `${systemContent}\n${messages[1]?.content || ''}`;
        return { shouldReply: false, reason: 'checked' };
      }
      capturedTaskPrompts = messages.map(m => m.content);
      return { type: 'final', text: 'I know which number is mine and which is yours.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace: home, provider, gateway: adapter });

  const connPrompt = agent.gatewayConnectionPrompt();
  assert.match(connPrompt, new RegExp(botNumber));
  assert.match(connPrompt, new RegExp(ownerNumber));
  assert.match(connPrompt, /NEVER mistake the owner's WhatsApp number.*or any sender's phone number for YOUR OWN WhatsApp number/);

  await agent.screenInboundMessage({
    chatId: `${ownerNumber}@s.whatsapp.net`,
    text: 'What number are you on vs me?',
    senderName: 'Owner First',
    senderNumber: ownerNumber,
    isOwner: true,
    policy: { dmPolicy: 'all', groupPolicy: 'all', groupReadMode: 'adaptive' },
    transcript: [],
    participants: [
      { phoneNumber: botNumber, name: 'EMMA Second' },
      { phoneNumber: ownerNumber, name: 'Owner First' }
    ]
  });
  assert.match(capturedScreenPrompt, new RegExp(`This is YOUR OWN WhatsApp account \\(\\+${botNumber}\\)`));
  assert.match(capturedScreenPrompt, new RegExp(`NEVER confuse your owner's phone number\\(s\\) \\(\\+${ownerNumber}\\)`));
  assert.match(capturedScreenPrompt, new RegExp(`"emmaOwnNumber":"\\+${botNumber}"`));
  assert.match(capturedScreenPrompt, new RegExp(`"ownerNumbers":\\["\\+${ownerNumber}"\\]`));
  assert.match(capturedScreenPrompt, /"currentSpeakerIsOwner":true/);
  assert.match(capturedScreenPrompt, /"isSelf":true/);
  assert.match(capturedScreenPrompt, /"isOwner":true/);

  const task = await agent.createTask({
    goal: 'Confirm who owns which WhatsApp number.',
    actorId: `whatsapp:${ownerNumber}`,
    actorRole: 'owner',
    conversationId: `${ownerNumber}@s.whatsapp.net`,
    participants: [
      { phoneNumber: botNumber, name: 'EMMA Second' },
      { phoneNumber: ownerNumber, name: 'Owner First' }
    ]
  });
  const running = agent.running.get(task.id);
  if (running) await running;
  const joinedTaskPrompt = capturedTaskPrompts.join('\n');
  assert.match(joinedTaskPrompt, new RegExp(`"emmaOwnNumber":"\\+${botNumber}"`));
  assert.match(joinedTaskPrompt, new RegExp(`"ownerNumbers":\\["\\+${ownerNumber}"\\]`));
  assert.match(joinedTaskPrompt, /"isOwnerPhone":true,"isEmmaSelfPhone":false/);
  assert.match(joinedTaskPrompt, /"name":"EMMA Second","admin":null,"isSelf":true/);
  assert.match(joinedTaskPrompt, /"name":"Owner First","admin":null,"isOwner":true/);
});

test('direct slash quick action tasks execute via fast-dispatch without calling _run() or any LLM provider', async t => {
  const { home, store } = await makeTempEnv(t, 'emma-fast-qa-');
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await saveQuickAction({
    name: 'note-fast',
    title: 'Save Fast Note',
    description: 'Save a quick preference note directly',
    parameters: [{ name: 'value', required: true }],
    steps: [
      {
        alias: 'saved',
        tool: 'save_memory',
        arguments: {
          key: 'fast.note',
          content: '{{value}}',
          scope: 'actor',
          kind: 'fact'
        }
      }
    ]
  }, workspace);

  let llmCalls = 0;
  let runLoopCalled = false;
  const provider = {
    async complete() {
      llmCalls += 1;
      return { type: 'final', text: 'Should never reach LLM.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const originalRun = agent._run.bind(agent);
  agent._run = async (...args) => {
    runLoopCalled = true;
    return originalRun(...args);
  };

  const task = await agent.createTask({
    goal: '/note-fast value="lightning speed"',
    actorId: 'whatsapp:15551110001',
    actorRole: 'owner',
    conversationId: '15551110001@s.whatsapp.net',
    screeningContext: {
      directQuickAction: {
        command: '/note-fast value="lightning speed"',
        name: 'note-fast',
        params: { value: 'lightning speed' }
      },
      acceptedInbound: true
    }
  });
  const running = agent.running.get(task.id);
  if (running) await running;

  const completed = store.getTask(task.id);
  assert.equal(completed.status, 'completed');
  assert.match(completed.result, /Done — \/note-fast/);
  assert.equal(llmCalls, 0);
  assert.equal(runLoopCalled, false);
  assert.equal(
    store.listTaskTraces(task.id).some(trace => trace.event === 'fast_dispatch.quick_action'),
    true
  );
  const mem = store.memoryRows('whatsapp:15551110001').find(m => m.key === 'fast.note');
  assert.equal(mem?.content, 'lightning speed');
});

test('fast WhatsApp triggers run direct quick_action, send_media, tool, and bypassAgent without touching selector or LLM', async t => {
  const { home } = await makeTempEnv(t, 'emma-fast-trigger-');
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const welcomeImg = join(workspace, 'welcome.png');
  await writeFile(welcomeImg, Buffer.from([137, 80, 78, 71]));

  await saveQuickAction({
    name: 'greet-fast',
    title: 'Fast Group Welcome',
    description: 'React fast without AI loop',
    parameters: [{ name: 'emoji', default: '👋' }],
    steps: [
      {
        alias: 'react',
        tool: 'whatsapp_operation',
        arguments: { operation: 'send_text', jid: '{{chatId}}', text: 'Welcome {{actorNumber}} {{emoji}}' }
      }
    ]
  }, workspace);

  const ops = [];
  let selectorCalls = 0;
  let llmCalls = 0;
  class FastTriggerAdapter {
    kind = 'baileys';
    liveIntegration = true;
    status = 'paired';
    onMessage = null;
    onEvent = null;
    onState = null;
    async initialize() { return { state: 'paired' }; }
    state() { return { state: 'paired', adapter: 'baileys', liveIntegration: true }; }
    selfIdentity() { return { botJid: '15559990002@s.whatsapp.net', botNumber: '15559990002', botLid: null, botName: 'EMMA' }; }
    async sendTyping() {}
    async sendText(chatId, text) { ops.push({ operation: 'send_text', jid: chatId, text }); return { ok: true, messageId: `txt-${ops.length}` }; }
    async executeOperation(payload) { ops.push(payload); return { ok: true, operation: payload.operation, messageId: `op-${ops.length}` }; }
    getRuntimeHandle() {
      return {
        sock: new Proxy({}, {
          get: (_target, prop) => {
            if (prop === 'logout') {
              throw Object.assign(new Error('logout is blocked for pairing safety'), { code: 'PAIRING_LIFECYCLE_BLOCKED' });
            }
            if (prop === 'sendMessage') {
              return async (jid, content) => {
                ops.push({ operation: 'send_text', jid, text: content?.text || '' });
                return { key: { id: `sock-${ops.length}`, remoteJid: jid, fromMe: true } };
              };
            }
            return undefined;
          }
        }),
        isConnected: () => true,
        state: () => ({ state: 'paired' }),
        getOwnJid: () => '15559990002@s.whatsapp.net',
        getOwnNumber: () => '15559990002',
        normalizeJid: (jid, fb = null) => jid || fb || null,
        executeOperation: payload => this.executeOperation(payload),
        availableEvents: () => ['messages.upsert', 'group-participants.update']
      };
    }
    isSelfMessage(msg) { return msg?.senderJid?.startsWith('15559990002'); }
    getChatParticipants() { return []; }
  }
  const adapter = new FastTriggerAdapter();
  const provider = {
    async complete() {
      llmCalls += 1;
      return { type: 'final', text: 'Unexpected AI call' };
    }
  };
  const customSelector = {
    noteReplySent() {},
    noteProcessedMessage() {},
    async select() { selectorCalls += 1; return { engage: true }; },
    async selectEvent() { selectorCalls += 1; return { engage: true }; }
  };

  const app = await createApp({
    home,
    agentRoot: workspace,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: provider,
    chatSelector: customSelector
  });
  t.after(() => app.close());

  const ownerNumber = '15551110001';
  const groupJid = '1203630999888777@g.us';
  app.store.setSetting('whatsapp.allowedNumbers', [ownerNumber]);
  app.store.setSetting('whatsapp.chatAccess', { groupPolicy: 'allowlist', groupJids: [groupJid] });

  const ctx = {
    workspace,
    store: app.store,
    waEventRuntime: app.waEventRuntime,
    actorId: `whatsapp:${ownerNumber}`,
    actorRole: 'owner',
    conversationId: groupJid
  };

  // Validate safety rejections: pairing lifecycle logout is blocked, participant access is denied
  await executeTool('manage_whatsapp_modules', {
    action: 'create',
    name: 'bad-op',
    code: 'export const events = ["messages.upsert"]; export async function handle(_ev, ctx) { return ctx.sock.logout(); }'
  }, ctx);
  const badOpTest = await app.waEventRuntime.test({ id: 'bad-op', eventName: 'messages.upsert', payload: { text: 'hi' } });
  assert.equal(badOpTest.ok, false);
  assert.match(badOpTest.outcomes[0]?.error || '', /blocked/i);
  await executeTool('manage_whatsapp_modules', { action: 'delete', id: 'bad-op' }, ctx);

  await assert.rejects(
    executeTool('manage_whatsapp_modules', {
      action: 'create',
      name: 'unauth-mod',
      code: 'export default () => {};'
    }, { ...ctx, actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );

  // 1. Antilink module with bypassReadMode=true deletes + warns without waking selector or agent loop
  const antilink = await executeTool('manage_whatsapp_modules', {
    action: 'create',
    name: 'group-antilink',
    bypassReadMode: true,
    code: `
      export const events = ['messages.upsert'];
      export async function handle(ev, ctx) {
        if (!ev.isGroup || !/https?:\\/\\//i.test(ev.text)) return;
        await ctx.baileys.executeOperation({ operation: 'delete_message', jid: ev.chatId, messageId: ev.id });
        await ctx.sendText(ev.chatId, 'Links are not allowed here.');
        return { bypassAgent: true };
      }
    `
  }, ctx);
  assert.equal(antilink.bypassReadMode, true);
  assert.equal(antilink.running, true);

  await adapter.onMessage({
    messageId: 'MSG-LINK-1',
    chatId: groupJid,
    senderJid: '15553334444@s.whatsapp.net',
    text: 'Check https://spam.example right now',
    meta: { mediaKind: 'text', botNumber: '15559990002' }
  });
  assert.equal(ops.some(o => o.operation === 'delete_message' && o.messageId === 'MSG-LINK-1'), true);
  assert.equal(ops.some(o => o.operation === 'send_text' && /not allowed/i.test(o.text)), true);
  assert.equal(selectorCalls, 0);
  assert.equal(llmCalls, 0);
  assert.equal(app.store.listTasks().length, 0);

  // 2. Programmable group-participants.update welcome module using send_text + send_media + kv persistence
  await executeTool('manage_whatsapp_modules', {
    action: 'create',
    name: 'welcome-member',
    code: `
      export const events = ['group-participants.update'];
      export async function handle(ev, ctx) {
        if (ev.event?.action !== 'add') return;
        await ctx.sendText(ev.chatId, 'Welcome ' + ev.actorNumber + ' 🔥');
        await ctx.baileys.executeOperation({ operation: 'send_media', jid: ev.chatId, mediaType: 'image', path: ${JSON.stringify(welcomeImg)}, caption: 'Welcome banner' });
        ctx.kv.set('last.joiner', ev.actorNumber);
        return { bypassAgent: true };
      }
    `
  }, ctx);

  await adapter.onEvent({
    eventId: 'EVT-JOIN-1',
    event: 'group-participants.update',
    socketEvent: 'group-participants.update',
    action: 'add',
    chatId: groupJid,
    actorJid: '15554445555@s.whatsapp.net',
    actorNumber: '15554445555',
    summary: '+15554445555 joined',
    actionable: true,
    participants: [{ jid: '15554445555@s.whatsapp.net', phoneNumber: '15554445555' }]
  });

  assert.equal(ops.some(o => o.operation === 'send_text' && /^╭─ ℹ️ \*INFO\*/m.test(o.text) && /┃ Welcome 15554445555 🔥/.test(o.text) && /╰─ _welcome-member_$/.test(o.text)), true);
  assert.equal(ops.some(o => o.operation === 'send_media' && o.path === welcomeImg && o.caption === 'Welcome banner'), true);
  assert.equal(app.store.getWaModuleState('welcome-member', 'last.joiner'), '15554445555');
  assert.equal(selectorCalls, 0);
  assert.equal(llmCalls, 0);
  assert.equal(app.store.listTasks().length, 0);
});

test('ScheduledTaskService runs send_text, quick_action, /command auto, operation, and tool directly without agent loop while preserving agent mode', async t => {
  const { home, store } = await makeTempEnv(t, 'emma-fast-sched-');
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await saveQuickAction({
    name: 'ping-fast',
    title: 'Fast Ping',
    description: 'Instant scheduled action without LLM',
    parameters: [{ name: 'tag', default: 'ok' }],
    steps: [
      {
        alias: 'mem',
        tool: 'save_memory',
        arguments: { key: 'sched.ping', content: '{{tag}}', scope: 'actor', kind: 'fact' }
      }
    ]
  }, workspace);

  const owner = 'whatsapp:15551110001';
  const chat = '15551110001@s.whatsapp.net';
  store.setSetting('whatsapp.allowedNumbers', ['15551110001']);

  const inferredCmd = inferScheduleExecution({ goal: '/ping-fast tag=cron', actionType: 'auto', workspace });
  assert.equal(inferredCmd.actionType, 'quick_action');
  const inferredNatural = inferScheduleExecution({ goal: 'Summarize unread tasks and suggest priorities.', actionType: 'auto', workspace });
  assert.equal(inferredNatural.actionType, 'agent');

  const deliveries = [];
  const ops = [];
  let agentCreateCount = 0;
  let llmCalls = 0;

  const adapter = {
    status: 'paired',
    state() { return { state: 'paired', adapter: 'baileys' }; },
    selfIdentity() { return { botJid: '15559990002@s.whatsapp.net', botNumber: '15559990002', botLid: null, botName: 'EMMA' }; },
    async executeOperation(payload) { ops.push(payload); return { ok: true, operation: payload.operation }; }
  };
  const provider = {
    async complete() {
      llmCalls += 1;
      return { type: 'final', text: 'Agent reasoned response.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace, provider, gateway: adapter });
  const origCreateTask = agent.createTask.bind(agent);
  agent.createTask = async (...args) => {
    agentCreateCount += 1;
    return origCreateTask(...args);
  };

  const scheduler = new ScheduledTaskService({
    store,
    agent,
    gateway: adapter,
    workspace,
    home,
    settings,
    executeTool,
    deterministicToolCheck: (toolName, toolArgs, ctx) => agent.deterministicToolCheck(toolName, toolArgs, {
      ...ctx,
      screeningContext: { fastDirectOwnerAction: true }
    }),
    sendReply: async (target, text, options) => {
      deliveries.push({ target, text, options });
      return { ok: true, messageId: `sched-${deliveries.length}` };
    }
  });
  agent.scheduler = scheduler;

  const pastIso = () => new Date(Date.now() - 1000).toISOString();
  const futureIso = () => new Date(Date.now() + 60_000).toISOString();

  // 1. send_text schedule
  const sText = scheduler.create({
    ownerActorId: owner,
    conversationId: chat,
    goal: 'Daily standup ping',
    actionType: 'send_text',
    actionPayload: { text: 'Standup starts in 5 minutes!' },
    runAt: futureIso()
  });
  store.updateScheduledTask(sText.id, owner, { nextRunAt: pastIso() });

  // 2. /command under auto -> fast quick_action
  const sAutoCmd = scheduler.create({
    ownerActorId: owner,
    conversationId: chat,
    goal: '/ping-fast tag=cron-fast',
    runAt: futureIso()
  });
  assert.equal(sAutoCmd.actionType, 'quick_action');
  store.updateScheduledTask(sAutoCmd.id, owner, { nextRunAt: pastIso() });

  // 3. direct operation schedule
  const sOp = scheduler.create({
    ownerActorId: owner,
    conversationId: chat,
    goal: 'Send quick presence',
    actionType: 'operation',
    actionPayload: { operation: 'send_presence', state: 'available' },
    runAt: futureIso()
  });
  store.updateScheduledTask(sOp.id, owner, { nextRunAt: pastIso() });

  // 4. direct tool schedule
  const sTool = scheduler.create({
    ownerActorId: owner,
    conversationId: chat,
    goal: 'Persist direct tool checkpoint',
    actionType: 'tool',
    actionPayload: { tool: 'save_memory', arguments: { key: 'sched.tool', content: 'ran-direct', scope: 'actor', kind: 'fact' } },
    runAt: futureIso()
  });
  store.updateScheduledTask(sTool.id, owner, { nextRunAt: pastIso() });

  await scheduler.tick();
  assert.equal(agentCreateCount, 0);
  assert.equal(llmCalls, 0);
  assert.equal(deliveries.some(d => d.text === 'Standup starts in 5 minutes!'), true);
  assert.equal(deliveries.some(d => /Done — \/ping-fast/.test(d.text)), true);
  assert.equal(ops.some(o => o.operation === 'send_presence'), true);
  assert.equal(store.getScheduledTask(sText.id, owner).status, 'completed');
  assert.equal(store.getScheduledTask(sAutoCmd.id, owner).status, 'completed');
  assert.equal(store.getScheduledTask(sOp.id, owner).status, 'completed');
  assert.equal(store.getScheduledTask(sTool.id, owner).status, 'completed');
  assert.equal(store.memoryRows(owner).find(m => m.key === 'sched.ping')?.content, 'cron-fast');
  assert.equal(store.memoryRows(owner).find(m => m.key === 'sched.tool')?.content, 'ran-direct');

  // 5. natural-language agent schedule still goes through full agent loop
  const sAgent = scheduler.create({
    ownerActorId: owner,
    conversationId: chat,
    goal: 'Think carefully about today goals and summarize.',
    runAt: futureIso()
  });
  assert.equal(sAgent.actionType, 'agent');
  store.updateScheduledTask(sAgent.id, owner, { nextRunAt: pastIso() });
  await scheduler.tick();
  assert.equal(agentCreateCount, 1);
  assert.equal(llmCalls, 1);
  assert.equal(deliveries.some(d => d.text === 'Agent reasoned response.'), true);

  await scheduler.close();
});
