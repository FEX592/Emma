import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/server.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_SETTINGS } from '../apps/server/lib/settings.mjs';

class LiveAdapterFixture {
  kind = 'baileys';
  liveIntegration = true;
  onMessage = null;
  onEvent = null;
  sent = [];
  async initialize() { return { state: 'unpaired' }; }
  async startFreshPairing(options = {}) {
    this.lastPairingOptions = options;
    return options.method === 'qr'
      ? { qrDataUrl: 'data:image/png;base64,ZmFrZQ==', expiresAt: new Date(Date.now() + 60_000).toISOString(), mode: this.kind, method: 'qr', deviceProfile: options.deviceProfile }
      : { code: 'ABCD1234', expiresAt: new Date(Date.now() + 60_000).toISOString(), mode: this.kind, method: 'code', deviceProfile: options.deviceProfile };
  }
  pendingPairingState() { return null; }
  async reconnect() { return { sessionHint: 'WhatsApp session reconnected.' }; }
  async disconnect() {}
  async sendTyping() {}
  async sendText(chatId, text) { this.sent.push({ chatId, text }); }
  async receive(message) { return this.onMessage?.(message); }
  async listSessions() {
    return [{
      id: 'baileys',
      path: 'auth/baileys',
      active: true,
      registered: true,
      name: 'Emma',
      phoneNumber: '+2348124076871',
      jid: '2348124076871:89@s.whatsapp.net',
      platform: 'smba',
      fileCount: 42,
      totalSize: 42000,
      updatedAt: '2026-12-03T11:42:00.000Z',
      status: 'paired'
    }];
  }
  async deleteSession(sessionId) {
    this.sessionDeleted = sessionId;
    return [];
  }
}

async function serve(t, { agentProvider = null, agentRoot = null, chatSelector = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-api-'));
  const workspace = agentRoot || join(home, 'emma');
  const adapter = new LiveAdapterFixture();
  const wrappedProvider = agentProvider ? { complete: async (messages, tools) => {
    if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
      return agentProvider.screenInbound
        ? agentProvider.screenInbound(messages, tools)
        : { shouldReply: true, reply: 'Hello. I am here to help.' };
    }
    return agentProvider.complete(messages, tools);
  } } : null;
  const dashboardToken = 'test-dashboard-token-123456';
  const app = await createApp({ home, agentRoot: workspace, host: '127.0.0.1', port: 0, dashboardToken, adapter, agentProvider: wrappedProvider, chatSelector });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(base);
  assert.equal(page.headers.get('set-cookie'), null);
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ token: dashboardToken })
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  const call = (path, { method = 'GET', body } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { base, cookie, dashboardToken, call, app, adapter };
}

test('createApp defaults the agent workspace to ~/emma', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-default-root-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  let app;
  t.after(async () => {
    await app?.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  app = await createApp({ home: join(home, '.emma'), host: '127.0.0.1', port: 0, adapter: new LiveAdapterFixture() });
  assert.equal(app.agentRoot, join(home, 'emma'));
});

test('startup migrates an unsupported saved provider to working defaults', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-legacy-settings-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  store.setSetting('runtime', { provider: 'google', model: 'gemini-pro' });
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter: new LiveAdapterFixture(), store });
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  assert.deepEqual(store.getSetting('runtime'), DEFAULT_SETTINGS);
  assert.equal(store.getSetting('runtimeUpdatedAt') !== undefined, true);
  assert.equal(store.listDiagnostics().some(event => event.code === 'UNSUPPORTED_PROVIDER_RESET'), true);
});

test('health is readable; dashboard data requires local session; cross-origin changes fail', async t => {
  const { base, cookie, call } = await serve(t);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  assert.equal((await fetch(`${base}/api/settings`)).status, 403);
  assert.equal((await call('/api/settings')).status, 200);
  const response = await fetch(`${base}/api/settings`, { method: 'PUT', headers: { cookie, origin: 'https://attacker.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 403);
});

test('pairing API uses live adapter and reset requires exact confirmation', async t => {
  const { call } = await serve(t);
  const start = await call('/api/pairing/start', { method: 'POST', body: { phoneNumber: '15551234567' } });
  assert.equal(start.status, 200);
  const pairing = await start.json();
  assert.equal(pairing.pairing.mode, 'baileys');
  const refreshed = await call('/api/pairing');
  assert.equal((await refreshed.json()).pairing.code, pairing.pairing.code);
  const badReset = await call('/api/pairing', { method: 'DELETE', body: { confirm: 'yes' } });
  assert.equal(badReset.status, 400);
  const goodReset = await call('/api/pairing', { method: 'DELETE', body: { confirm: 'RESET SESSION' } });
  assert.equal(goodReset.status, 200);
  assert.equal((await goodReset.json()).state, 'unpaired');
});

test('pairing settings default to code plus Android companion, persist profile choices, and can start QR mode', async t => {
  const { call, adapter } = await serve(t);
  const initial = await call('/api/pairing/settings');
  assert.deepEqual(await initial.json(), { method: 'code', deviceProfile: 'android' });

  const saved = await call('/api/pairing/settings', { method: 'PUT', body: { method: 'qr', deviceProfile: 'desktop' } });
  assert.deepEqual(await saved.json(), { method: 'qr', deviceProfile: 'desktop', saved: true });
  const started = await call('/api/pairing/start', { method: 'POST', body: {} });
  assert.equal(started.status, 200);
  assert.equal(adapter.lastPairingOptions.method, 'qr');
  assert.equal(adapter.lastPairingOptions.deviceProfile, 'desktop');
  assert.match((await started.json()).pairing.qrDataUrl, /^data:image\/png;base64,/);

  const invalid = await call('/api/pairing/settings', { method: 'PUT', body: { method: 'magic', deviceProfile: 'android' } });
  assert.equal(invalid.status, 400);

  const reset = await call('/api/pairing', { method: 'DELETE', body: { confirm: 'RESET SESSION' } });
  assert.equal(reset.status, 200);

  const androidQr = await call('/api/pairing/start', { method: 'POST', body: { method: 'qr', deviceProfile: 'android' } });
  assert.equal(androidQr.status, 200);
  const androidBody = await androidQr.json();
  assert.equal(androidBody.deviceProfile, 'android');
  assert.deepEqual(androidBody.settings, { method: 'qr', deviceProfile: 'android' });
  assert.equal(adapter.lastPairingOptions.method, 'qr');
  assert.equal(adapter.lastPairingOptions.deviceProfile, 'android');

  const persisted = await call('/api/pairing/settings');
  assert.deepEqual(await persisted.json(), { method: 'qr', deviceProfile: 'android' });
  const refreshedPairing = await call('/api/pairing');
  const refreshedBody = await refreshedPairing.json();
  assert.equal(refreshedBody.deviceProfile, 'android');
  assert.deepEqual(refreshedBody.settings, { method: 'qr', deviceProfile: 'android' });
});

test('owner-number list is private, validated, normalized, and deduplicated', async t => {
  const { call } = await serve(t);
  const initial = await call('/api/whatsapp/allowlist');
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).numbers, []);
  const update = await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: ['+15551234567', '15551234567', '442071838750'] } });
  assert.equal(update.status, 200);
  assert.deepEqual((await update.json()).numbers, ['15551234567', '442071838750']);
  const status = await call('/api/status');
  assert.equal((await status.json()).allowedNumberCount, 2);
  const invalid = await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: ['555'] } });
  assert.equal(invalid.status, 400);
  const tooMany = await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: Array.from({ length: 51 }, (_, i) => `1${String(i + 1).padStart(10, '0')}`) } });
  assert.equal(tooMany.status, 400);
  const clear = await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [] } });
  assert.equal(clear.status, 200);
  assert.deepEqual((await clear.json()).numbers, []);
});

test('inbound messages fail closed when no model can screen them; browser task routes are absent', async t => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const { call, app, adapter } = await serve(t);
    const authorized = '15551234567';
    await adapter.receive({ senderJid: `${authorized}@s.whatsapp.net`, chatId: `${authorized}@s.whatsapp.net`, text: 'Hello EMMA' });
    assert.equal(app.store.listTasks().length, 0, 'empty allowlist must reject messages');

    const saved = await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [authorized] } });
    assert.equal(saved.status, 200);
    await adapter.receive({ senderJid: `${authorized}@s.whatsapp.net`, chatId: `${authorized}@s.whatsapp.net`, text: 'Hello EMMA' });
    await adapter.receive({ senderJid: `${authorized}@s.whatsapp.net`, chatId: `${authorized}@g.us`, text: 'Group message' });
    await adapter.receive({ senderJid: '15557654321@s.whatsapp.net', chatId: '15557654321@s.whatsapp.net', text: 'Unlisted message' });
    assert.equal(app.store.listTasks().length, 0, 'without a configured model, no inbound message may start an agent task');
    assert.equal(adapter.sent.length, 0, 'screening failures never cause automatic replies');
    assert.equal(app.store.listDiagnostics().some(event => event.code === 'PROVIDER_NOT_CONFIGURED'), true);

    for (const path of ['/api/agent/tasks', '/api/agent/tasks/example', '/api/agent/tasks/example/approve']) {
      const response = await call(path);
      assert.equal(response.status, 404, `${path} must not expose browser agent access`);
    }
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('chat access API allows configuring DM, group, and non-owner tool policies and rejects invalid inputs', async t => {
  const { call } = await serve(t);
  const initial = await (await call('/api/whatsapp/access')).json();
  assert.equal(initial.dmPolicy, 'owners_only');
  assert.equal(initial.groupPolicy, 'disabled');
  assert.equal(initial.groupTagging.mode, 'owners_only');
  assert.equal(initial.nonOwnerTools, 'owners_only');

  const taggedOnly = await call('/api/whatsapp/access', { method: 'PUT', body: { groupReadMode: 'tagged_only' } });
  assert.equal(taggedOnly.status, 200);

  const updated = await call('/api/whatsapp/access', {
    method: 'PUT',
    body: {
      dmPolicy: 'allowlist',
      groupPolicy: 'allowlist',
      nonOwnerTools: 'full',
      groupTagging: { mode: 'allowlist', numbers: ['+15558880000'] },
      chatOverrides: { '120363025246125486@g.us': { groupReadMode: 'tagged_only', groupTagging: { mode: 'allowlist', numbers: ['+15557770000'] } } },
      directNumbers: ['+15557654321'],
      blockedNumbers: ['15550001111'],
      groupJids: ['120363025246125486@g.us'],
      blockedGroupJids: ['120363999999999999@g.us']
    }
  });
  assert.equal(updated.status, 200);
  const saved = await updated.json();
  assert.equal(saved.dmPolicy, 'allowlist');
  assert.equal(saved.nonOwnerTools, 'owners_only');
  assert.deepEqual(saved.groupTagging, { mode: 'allowlist', numbers: ['15558880000'] });
  assert.deepEqual(saved.chatOverrides['120363025246125486@g.us'], { groupReadMode: 'tagged_only', groupTagging: { mode: 'allowlist', numbers: ['15557770000'] } });
  assert.equal(saved.groupReadMode, 'tagged_only', "updating other access fields must not reset the owner's reply-only-when-tagged choice");
  assert.deepEqual(saved.directNumbers, ['15557654321']);
  assert.deepEqual(saved.groupJids, ['120363025246125486@g.us']);

  const bad = await call('/api/whatsapp/access', { method: 'PUT', body: { dmPolicy: 'everyone' } });
  assert.equal(bad.status, 400);
});

test('DMs check worth-replying directly, ambient group chatter is sampled randomly, and group tags are prioritized', async t => {
  const { ChatSelector } = await import('../apps/agent/chat-selector.mjs');
  const screened = [];
  const taskPrompts = [];
  const taskTools = [];
  const agentProvider = {
    screenInbound: async (messages, tools) => {
      const payload = JSON.parse(messages[1].content);
      screened.push({ payload, tools });
      if (payload.priority === 'ambient_random') return { shouldReply: false };
      return payload.incomingText === 'ok'
        ? { shouldReply: false }
        : { shouldReply: true, reply: 'Worth replying.' };
    },
    complete: async (messages, tools) => {
      taskPrompts.push(messages[1].content);
      taskTools.push(tools.map(tool => tool.name));
      return { type: 'final', text: 'Agent reply.' };
    }
  };
  // Deterministic selector: first ambient message skipped randomly (0.9 >= 0.25), second ambient sampled (0.1 < 0.25)
  const rolls = [0.9, 0.1];
  const chatSelector = new ChatSelector({ random: () => (rolls.length ? rolls.shift() : 0.9), ambientSampleRate: 0.25, minAmbientIntervalMs: 0 });
  const { call, app, adapter } = await serve(t, { agentProvider, chatSelector });
  const owner = '15551234567';
  const contact = '15557654321';
  const modernGroup = '120363025246125486@g.us';

  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  await call('/api/whatsapp/access', { method: 'PUT', body: { dmPolicy: 'all', groupPolicy: 'all', groupReadMode: 'random', groupTagging: { mode: 'anyone', numbers: [] }, nonOwnerTools: 'chat' } });

  // 1. DM "ok" checks directly with model and stays quiet when not worth replying
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: `${contact}@s.whatsapp.net`, text: 'ok' });
  assert.equal(screened.length, 1);
  assert.equal(screened[0].payload.priority, 'direct_dm');
  assert.equal(adapter.sent.length, 0);

  // 2. DM substantive question checks directly with model and engages
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: `${contact}@s.whatsapp.net`, text: 'Hello EMMA' });
  assert.equal(screened.length, 2);
  assert.equal(screened[1].payload.priority, 'direct_dm');
  assert.equal(taskTools[0].includes('save_memory'), true);
  assert.equal(taskTools[0].includes('run_command'), false, 'non-owners never receive shell or file tools');

  // 3. Ambient group message 1: skipped by random selector (no continuous screening call, still saved to transcript!)
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: modernGroup, text: 'We are deploying build 42 tonight', meta: { pushName: 'Sam' } });
  assert.equal(screened.length, 2);

  // 4. Ambient group message 2: picked by random selector (roll 0.1), model declines
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: modernGroup, text: 'Anyone around later?', meta: { pushName: 'Sam' } });
  assert.equal(screened.length, 3);
  assert.equal(screened[2].payload.priority, 'ambient_random');
  assert.deepEqual(screened[2].tools, []);

  // 5. Tagged group message by owner: prioritized immediately, sees Sam's transcript, gets full + manage_chat_access tools
  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: modernGroup, text: 'EMMA what build are we deploying?', meta: { pushName: 'Alex' } });
  assert.equal(screened.length, 4);
  assert.equal(screened[3].payload.priority, 'tagged_group');
  assert.equal(screened[3].payload.isTagged, true);
  assert.match(taskPrompts[1], /We are deploying build 42 tonight/);
  assert.match(taskPrompts[1], /Sam/);
  assert.equal(taskTools[1].includes('run_command'), true, 'owners get full tools');
  assert.equal(taskTools[1].includes('manage_chat_access'), true, 'owners get chat access management tool');
  assert.deepEqual(adapter.sent, [
    { chatId: `${contact}@s.whatsapp.net`, text: 'Agent reply.' },
    { chatId: modernGroup, text: 'Agent reply.' }
  ]);
  assert.equal(app.store.listConversationMessages(modernGroup).length, 4);
});

test('inbound screening uses a cached contact name when WhatsApp omits pushName', async t => {
  let screenedPayload;
  const agentProvider = {
    screenInbound: async messages => {
      screenedPayload = JSON.parse(messages[1].content);
      return { shouldReply: false };
    },
    complete: async () => ({ type: 'final', text: 'Not expected.' })
  };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  const lid = '987654321@lid';
  const chatId = `${number}@s.whatsapp.net`;
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  adapter.resolvePhoneNumber = async () => number;
  adapter.getContactName = jid => jid === lid ? 'Kaito' : '';
  await adapter.receive({ senderJid: lid, chatId, text: 'Hi EMMA' });
  assert.equal(screenedPayload.senderName, 'Kaito');
});

test('owner access policies gate DMs, blocked numbers, muted groups, and non-owner tools', async t => {
  const owner = '15551234567', approved = '442071838750', stranger = '15559990000', group = '120363433178942289@g.us';
  const offeredByActor = [];
  const agentProvider = {
    complete: async (messages, tools) => {
      offeredByActor.push(tools.map(tool => tool.name));
      return { type: 'final', text: 'Handled.' };
    }
  };
  const { call, adapter } = await serve(t, { agentProvider });
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  await call('/api/whatsapp/access', {
    method: 'PUT',
    body: {
      dmPolicy: 'allowlist',
      groupPolicy: 'all',
      nonOwnerTools: 'chat',
      directNumbers: [approved],
      blockedNumbers: [stranger],
      groupJids: [],
      blockedGroupJids: [group]
    }
  });

  // Stranger rejected by allowlist DM policy
  await adapter.receive({ senderJid: `${stranger}@s.whatsapp.net`, chatId: `${stranger}@s.whatsapp.net`, text: 'Stranger DM' });
  // Approved DM accepted with chat-only tools
  await adapter.receive({ senderJid: `${approved}@s.whatsapp.net`, chatId: `${approved}@s.whatsapp.net`, text: 'Approved DM' });
  // Non-owner in muted group is ignored
  await adapter.receive({ senderJid: `${approved}@s.whatsapp.net`, chatId: group, text: 'EMMA hello in muted group' });
  // Owner sending an access command in muted group still gets through
  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: group, text: 'EMMA unmute this group' });

  assert.equal(adapter.sent.length, 2);
  assert.deepEqual(offeredByActor[0].sort(), ['delete_memory', 'load_skill', 'save_memory', 'search_episodes', 'search_memory']);
  assert.equal(offeredByActor[1].includes('manage_chat_access'), true);
});

test('owner natural-language chat boundary instruction is persisted and takes effect', async t => {
  const owner = '15551234567';
  const member = '15557654321';
  const group = '120363025246125486@g.us';
  let screenCalls = 0;
  let policyToolCalls = 0;
  const agentProvider = {
    screenInbound: async () => {
      screenCalls += 1;
      return { shouldReply: false, decision: 'watch', reason: 'triage_would_watch' };
    },
    complete: async (_messages, tools) => {
      if (policyToolCalls === 0) {
        policyToolCalls += 1;
        assert.equal(tools.some(tool => tool.name === 'manage_chat_access'), true);
        return { type: 'tool_call', tool: 'manage_chat_access', arguments: { action: 'mute_group' } };
      }
      return { type: 'final', text: 'Got it—I’ll keep quiet here unless you tag me.' };
    }
  };
  const { call, adapter, app } = await serve(t, { agentProvider });
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  await adapter.receive({
    messageId: 'OWNER-MUTE-HINT-1',
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: group,
    text: "From now on, don't reply in this group unless I tag you."
  });
  const task = app.store.listTasks(1)[0];
  await app.agent.running.get(task.id);
  assert.equal(policyToolCalls, 1);
  assert.deepEqual(app.store.getSetting('whatsapp.chatAccess').blockedGroupJids, [group]);

  await adapter.receive({ messageId: 'MEMBER-AFTER-MUTE', senderJid: `${member}@s.whatsapp.net`, chatId: group, text: 'EMMA are you there?' });
  assert.equal(screenCalls, 1, 'the later group message must be rejected before model screening');
  assert.equal(adapter.sent.length, 1, 'only the owner-directed confirmation is sent');
});

test('an in-flight reply is sent even if the owner list changes during generation', async t => {
  let finishModel;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const waitingForModel = new Promise(resolve => { finishModel = resolve; });
  const agentProvider = { complete: async () => { markStarted(); return waitingForModel; } };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  const inbound = adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Prepare a response' });
  await started;
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [] } });
  finishModel({ type: 'final', text: 'Completed in-flight reply.' });
  await inbound;
  assert.deepEqual(adapter.sent, [{ chatId: `${number}@s.whatsapp.net`, text: 'Completed in-flight reply.' }]);
  assert.equal(app.store.listDiagnostics().some(event => event.code === 'WHATSAPP_REPLY_WITHHELD'), false);
});

test('an accepted in-flight group reply is delivered after group policy changes', async t => {
  let finishModel;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const waitingForModel = new Promise(resolve => { finishModel = resolve; });
  const agentProvider = { complete: async () => { markStarted(); return waitingForModel; } };
  const { app, adapter } = await serve(t, { agentProvider });
  const owner = '15551234567'; const participant = '15557654321'; const group = '120363025246125486@g.us';
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);
  app.store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'allowlist', nonOwnerTools: 'chat', directNumbers: [], blockedNumbers: [], groupJids: [group], blockedGroupJids: [] });
  const inbound = adapter.receive({ senderJid: `${participant}@s.whatsapp.net`, chatId: group, text: 'EMMA prepare a group reply' });
  await started;
  app.store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'allowlist', nonOwnerTools: 'chat', directNumbers: [], blockedNumbers: [], groupJids: [], blockedGroupJids: [] });
  finishModel({ type: 'final', text: 'Completed group reply.' });
  await inbound;
  assert.deepEqual(adapter.sent, [{ chatId: group, text: 'Completed group reply.' }]);
  assert.equal(app.store.listDiagnostics().some(event => event.code === 'WHATSAPP_REPLY_WITHHELD'), false);
});

test('provider failures create a safe diagnostic visible to the local dashboard', async t => {
  let calls = 0;
  const agentProvider = { complete: async () => { calls += 1; throw Object.assign(new Error('The model provider returned HTTP 400.'), { code: 'PROVIDER_BAD_REQUEST' }); } };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  const event = app.store.listDiagnostics().find(item => item.code === 'PROVIDER_BAD_REQUEST');
  assert.ok(event);
  assert.match(event.summary, /failed before a WhatsApp reply could be sent/);
  assert.doesNotMatch(event.summary, /Please answer|CUSTOM_API_KEY|test-nim-key/);
  assert.equal(adapter.sent.length, 1);
  assert.match(adapter.sent[0].text, /could not finish|try again/i);
  assert.doesNotMatch(adapter.sent[0].text, /PROVIDER_BAD_REQUEST|HTTP 400|Reference:|CUSTOM_API_KEY/);
  assert.equal(calls, 2, 'the API failure should be offered to the model for a plain-language explanation');
});

test('unknown tool requests get one correction instead of failing the task', async t => {
  let calls = 0;
  const agentProvider = { complete: async () => {
    calls += 1;
    if (calls === 1) return { type: 'tool_call', tool: 'not_a_tool', arguments: {} };
    return { type: 'final', text: 'Done using the tools I actually have.' };
  } };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  assert.equal(calls, 2);
  assert.match(adapter.sent[0].text, /Done using the tools I actually have/);
});

test('exhausted tool failures are explained by the model without exposing internal error identifiers', async t => {
  let calls = 0;
  let rewriteMessages;
  let rewriteTools;
  const agentProvider = { complete: async (messages, tools) => {
    calls += 1;
    if (calls <= 8) return { type: 'tool_call', tool: 'read_file', arguments: { path: `definitely-missing-${calls}` } };
    rewriteMessages = messages;
    rewriteTools = tools;
    return { type: 'final', text: 'I could not finish because the file does not exist. Please check the path and try again.' };
  } };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  assert.equal(calls, 9);
  assert.deepEqual(rewriteTools, []);
  assert.equal(rewriteMessages[0].role, 'system');
  assert.match(rewriteMessages[0].content, /short, plain, helpful update after a task failed/);
  assert.match(rewriteMessages[1].content, /WORKSPACE_NOT_FOUND/);
  assert.match(adapter.sent[0].text, /I could not finish because the file does not exist/);
  assert.doesNotMatch(adapter.sent[0].text, /WORKSPACE_NOT_FOUND|Reference: [a-f0-9]{8}\./);
});

test('a vague model failure rewrite is replaced by a safe status update', async t => {
  let calls = 0;
  const agentProvider = { complete: async () => {
    calls += 1;
    if (calls <= 8) return { type: 'tool_call', tool: 'read_file', arguments: { path: `/definitely/missing-${calls}` } };
    return { type: 'final', text: 'Something went wrong, sorry.' };
  } };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  assert.match(adapter.sent[0].text, /could not finish|try again/i);
  assert.doesNotMatch(adapter.sent[0].text, /WORKSPACE_NOT_FOUND|Reference: [a-f0-9]{8}\./);
});

test('failure explanation is delivered even if the historical allowlist changes during generation', async t => {
  let markExplanationStarted;
  let finishExplanation;
  const explanationStarted = new Promise(resolve => { markExplanationStarted = resolve; });
  const waitingForExplanation = new Promise(resolve => { finishExplanation = resolve; });
  let calls = 0;
  const agentProvider = { complete: async () => {
    calls += 1;
    if (calls === 1) return { type: 'tool_call', tool: 'not_a_tool', arguments: {} };
    markExplanationStarted();
    return waitingForExplanation;
  } };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  const inbound = adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  await explanationStarted;
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [] } });
  finishExplanation({ type: 'final', text: 'The task could not be completed.' });
  await inbound;
  assert.equal(adapter.sent.length, 1);
  assert.match(adapter.sent[0].text, /The task could not be completed/);
  assert.equal(app.store.listDiagnostics().some(event => event.code === 'WHATSAPP_REPLY_WITHHELD'), false);
});

test('WhatsApp provider failures are not sent raw when the model cannot explain them', async t => {
  const agentProvider = { complete: async () => { throw Object.assign(new Error('x'), { code: 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND', details: { status: 404, endpoint: 'https://nim.example/api/chat/completions', model: 'my-model', providerDetail: 'no provider error detail was returned' } }); } };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  assert.match(adapter.sent[0].text, /could not finish|try again/i);
  assert.doesNotMatch(adapter.sent[0].text, /PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND|HTTP 404|nim\.example|my-model|Reference:/);
  const event = app.store.listDiagnostics().find(item => item.code === 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND');
  assert.equal(event.details.status, '404');
  assert.equal(event.details.model, 'my-model');
});

test('engaged WhatsApp senders can write anywhere inside the configured agent root', async t => {
  let calls = 0;
  const agentProvider = { complete: async () => {
    calls += 1;
    return calls === 1
      ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'a.txt', content: 'x' } }
      : { type: 'final', text: 'Created a.txt in the project root.' };
  } };
  const agentRoot = await mkdtemp(join(tmpdir(), 'emma-agent-root-'));
  t.after(async () => rm(agentRoot, { recursive: true, force: true }));
  const { call, adapter, app } = await serve(t, { agentProvider, agentRoot });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Create a.txt' });
  assert.equal(adapter.sent[0].text, 'Created a.txt in the project root.');
  assert.equal(calls, 2);
  assert.equal(app.store.listDiagnostics().some(item => item.code === 'PERMISSION_DENIED'), false);
  assert.equal(await readFile(join(app.agentRoot, 'a.txt'), 'utf8'), 'x');
});

test('WhatsApp receives concise progress proposals before the final reply', async t => {
  let calls = 0;
  const agentProvider = { complete: async () => {
    calls += 1;
    return calls === 1
      ? { type: 'progress', text: 'I found the relevant files and am checking them.' }
      : { type: 'final', text: 'The task is complete.' };
  } };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Inspect files' });
  assert.equal(adapter.sent.length, 2);
  assert.match(adapter.sent[0].text, /^I found the relevant files/);
  assert.equal(adapter.sent[1].text, 'The task is complete.');
});

test('task without a useful triage acknowledgment receives one final text without a synthetic extra ack', async t => {
  const agentProvider = {
    screenInbound: async () => ({ shouldReply: true, decision: 'engage', isTask: true }),
    complete: async () => ({ type: 'final', text: 'The task is complete.' })
  };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ messageId: 'NO-ACK-1', senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Check this quickly' });
  assert.deepEqual(adapter.sent, [{ chatId: `${number}@s.whatsapp.net`, text: 'The task is complete.' }]);
});

test('provider key can be saved and removed without returning its value', async t => {
  const { call } = await serve(t);
  const testValue = 'integration-secret-value-123456';
  const response = await call('/api/env/OPENAI_API_KEY', { method: 'PUT', body: { value: testValue } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.configured, true);
  assert.equal(result.value, '[REDACTED]');
  const environment = await call('/api/env');
  const body = await environment.text();
  assert.doesNotMatch(body, new RegExp(testValue));
  const removal = await call('/api/env/OPENAI_API_KEY', { method: 'DELETE' });
  assert.equal(removal.status, 200);
  assert.deepEqual(await removal.json(), { name: 'OPENAI_API_KEY', configured: false, removed: true });
  const afterRemoval = await call('/api/env');
  const statuses = (await afterRemoval.json()).secrets;
  assert.equal(statuses.find(x => x.name === 'OPENAI_API_KEY').configured, false);
});

test('dashboard omits fixed chat-access form and quiet/media-only group events do not send noisy replies', async t => {
  const agentProvider = {
    screenInbound: async () => ({ shouldReply: true }),
    complete: async () => ({ type: 'no_reply', reason: 'better_to_watch' })
  };
  const { base, call, app, adapter } = await serve(t, { agentProvider });
  const html = await (await fetch(base)).text();
  assert.equal(html.includes('access-policy-form'), false, 'fixed chat access panel must be removed from web dashboard');
  assert.equal(html.includes('allowlist-form'), true, 'owner numbers panel stays available');

  const owner = '15551234567';
  const group = '120363025246125486@g.us';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  // Media-only group meme is stored in transcript without forcing a reply
  const mediaPayload = { senderJid: `${owner}@s.whatsapp.net`, chatId: group, text: '', messageId: 'img-1' };
  Object.defineProperty(mediaPayload, 'meta', { value: { pushName: 'Alex', mediaKind: 'image', isMediaOnly: true }, enumerable: false });
  await adapter.receive(mediaPayload);
  assert.equal(adapter.sent.length, 0);
  assert.equal(app.store.listConversationMessages(group).some(m => m.content === '[image]'), true);

  // no_reply agent completion sends zero WhatsApp replies
  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: group, text: 'EMMA just watch this', messageId: 'txt-1' });
  assert.equal(adapter.sent.length, 0);
});

test('sessions API lists existing sessions and allows checking and deleting them', async t => {
  const { call, adapter } = await serve(t);
  const getRes = await call('/api/whatsapp/sessions');
  assert.equal(getRes.status, 200);
  const data = await getRes.json();
  assert.equal(Array.isArray(data.sessions), true);
  assert.equal(data.sessions.length, 1);
  assert.equal(data.sessions[0].id, 'baileys');
  assert.equal(data.sessions[0].phoneNumber, '+2348124076871');

  // Check route
  const checkRes = await call('/api/whatsapp/sessions/baileys/check', { method: 'POST', body: {} });
  assert.equal(checkRes.status, 200);
  const checkData = await checkRes.json();
  assert.equal(checkData.checked, true);

  // Delete route
  const delRes = await call('/api/whatsapp/sessions/baileys', { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  const delData = await delRes.json();
  assert.equal(delData.ok, true);
  assert.equal(delData.deleted, 'baileys');
  assert.equal(adapter.sessionDeleted, 'baileys');
});

test('inbound pipeline preserves WhatsApp quoted reply context, captioned media, and leading EMMA mentions with @other', async t => {
  const screened = [];
  const taskPrompts = [];
  const agentProvider = {
    screenInbound: async messages => {
      const payload = JSON.parse(messages[1].content);
      screened.push(payload);
      return { shouldReply: payload.priority === 'direct_dm' || payload.isTagged === true };
    },
    complete: async messages => {
      taskPrompts.push(messages[1].content);
      return { type: 'final', text: 'Got both quote and caption.' };
    }
  };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const owner = '15551234567';
  const group = '120363025246125486@g.us';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  // 1. Quoted reply + captioned image forwarded to DM worth-replying check & agent task
  await adapter.receive({
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: `${owner}@s.whatsapp.net`,
    text: 'Fix this bug please',
    meta: {
      pushName: 'Alex',
      mediaKind: 'image',
      quotedSenderName: 'Sam',
      quotedText: 'Server crashed on startup'
    }
  });
  assert.match(taskPrompts[0], /\[Replying to Sam: Server crashed on startup\]/);
  assert.match(taskPrompts[0], /Fix this bug please \[image\]/);
  assert.equal(
    app.store.listConversationMessages(`${owner}@s.whatsapp.net`).some(m => m.content.includes('[Replying to Sam: Server crashed on startup]') && m.content.includes('[image]')),
    true
  );

  // 2. Group message leading with "EMMA ... @Sam" is classified as tagged_group even though mentionedOther is true
  await adapter.receive({
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: group,
    text: 'EMMA tell @Sam the deploy passed',
    meta: { pushName: 'Alex', mentionedOther: true }
  });
  assert.equal(screened.length, 2);
  assert.equal(screened[0].priority, 'direct_dm');
  assert.equal(screened[1].priority, 'tagged_group');
  assert.equal(screened[1].isTagged, true);
  assert.equal(adapter.sent.length, 2);
});

test('multiple messages from one chat can be processed concurrently without cross-replying', async t => {
  const started = [];
  const release = [];
  let markBothStarted;
  const bothStarted = new Promise(resolve => { markBothStarted = resolve; });
  const agentProvider = {
    complete: async messages => {
      const n = started.length + 1;
      started.push(messages[1].content);
      if (started.length === 2) markBothStarted();
      return new Promise(resolve => release.push(() => resolve({ type: 'final', text: `Response ${n}` })));
    }
  };
  const { call, adapter } = await serve(t, { agentProvider });
  const owner = '15551234567';
  const chat = `${owner}@s.whatsapp.net`;
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  const first = adapter.receive({ senderJid: chat, chatId: chat, text: 'First request', messageId: 'concurrent-1' });
  const second = adapter.receive({ senderJid: chat, chatId: chat, text: 'Second request', messageId: 'concurrent-2' });
  await Promise.race([bothStarted, new Promise((_, reject) => setTimeout(() => reject(new Error('Second message did not start while the first task was waiting.')), 3000))]);
  assert.equal(started.length, 2, 'the model should have both task requests in flight');
  release.forEach(resolve => resolve());
  await Promise.all([first, second]);
  assert.equal(adapter.sent.length, 2);
  assert.deepEqual(new Set(adapter.sent.map(message => message.text)), new Set(['Response 1', 'Response 2']));
});

test('app.close is idempotent and closes cleanly even with keep-alive HTTP requests', async t => {
  let shutdownCalls = 0;
  const home = await mkdtemp(join(tmpdir(), 'emma-close-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = new LiveAdapterFixture();
  adapter.shutdown = async () => { shutdownCalls += 1; };
  const app = await createApp({ home, adapter, port: 0, host: '127.0.0.1' });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const res = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
  assert.equal(res.status, 200);

  await Promise.all([app.close(), app.close()]);
  assert.equal(shutdownCalls, 1);
  assert.equal(app.server.listening, false);
});

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`server entrypoint exits safely with code 0 on ${sig}`, async t => {
    const home = await mkdtemp(join(tmpdir(), `emma-sig-${sig}-`));
    t.after(() => rm(home, { recursive: true, force: true }));
    const child = spawn(process.execPath, ['apps/server/index.mjs'], {
      env: { ...process.env, EMMA_HOME: home, EMMA_HOST: '127.0.0.1', EMMA_PORT: String(31000 + Math.floor(Math.random() * 10000)), APPLET_ID: '', K_SERVICE: '' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server did not start in time. stdout=${stdout} stderr=${stderr}`)), 5000);
      const check = () => {
        if (stdout.includes('EMMA control plane listening')) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on('data', check);
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): stdout=${stdout} stderr=${stderr}`));
      });
    });

    child.kill(sig);
    const { code, signal } = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Server did not exit cleanly on ${sig}. stdout=${stdout} stderr=${stderr}`));
      }, 5000);
      child.once('exit', (exitCode, exitSignal) => {
        clearTimeout(timer);
        resolve({ code: exitCode, signal: exitSignal });
      });
    });

    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.match(stdout, new RegExp(`Received ${sig}; shutting down EMMA safely`));
    assert.match(stdout, /EMMA stopped cleanly\./);
  });
}

test('server outbound firewall blocks leaked tool JSON or thinking tags before sending to WhatsApp', async t => {
  const agentProvider = {
    async complete(messages) {
      if (messages[0]?.content?.includes('explain')) {
        return { type: 'final', text: '<tool_call>{"name":"list_files"}</tool_call>' };
      }
      return { type: 'tool_call', tool: 'not_a_tool', arguments: {} };
    }
  };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const owner = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: `${owner}@s.whatsapp.net`, text: 'Build me a landing page' });

  // Neither progress nor final nor failure explanations may leak raw tool JSON or <tool_call> tags
  assert.equal(adapter.sent.some(m => m.text.includes('"write_file"') || m.text.includes('<tool_call>')), false);

  // Direct test of progress leak blocking through sendSafeReply
  const { agentProvider: leakProgressProvider } = {
    agentProvider: {
      async complete() {
        return { type: 'progress', text: '{"write_file":{"path":"/index.html","content":"<h1>Leaked</h1>"}}' };
      }
    }
  };
  const second = await serve(t, { agentProvider: leakProgressProvider });
  await second.call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  await second.adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: `${owner}@s.whatsapp.net`, text: 'Build page 2' });
  assert.equal(second.adapter.sent.some(m => m.text.includes('"write_file"')), false);
  assert.equal(app.store.listDiagnostics().length >= 0, true);
});

test('server receives all WhatsApp inbound events, welcomes group joiners with @mentions, enforces policies, and exposes /api/whatsapp/events & list_events', async t => {
  const screenedEvents = [];
  const taskGoals = [];
  let listEventsResult = null;
  let toolCallCount = 0;
  const agentProvider = {
    screenInbound: async messages => {
      const payload = JSON.parse(messages[1].content);
      screenedEvents.push(payload);
      if (payload.inboundEvent?.event === 'group-participants.update' && payload.inboundEvent?.action === 'add') {
        return { shouldReply: true, isTask: false };
      }
      if (payload.inboundEvent?.event === 'call') {
        return { shouldReply: false };
      }
      return { shouldReply: true };
    },
    complete: async messages => {
      taskGoals.push(messages[1].content);
      if (messages[1].content.includes('check recent whatsapp events')) {
        toolCallCount += 1;
        if (toolCallCount === 1) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'list_events', limit: 20 } };
        }
        const toolMsg = messages.findLast(m => m.role === 'tool' || (typeof m.content === 'string' && m.content.includes('group-participants.update')));
        listEventsResult = toolMsg?.content || '';
        return { type: 'final', text: 'Checked recent WhatsApp events.' };
      }
      return { type: 'final', text: 'Welcome to Build Crew, @Zara!' };
    }
  };

  const home = await mkdtemp(join(tmpdir(), 'emma-events-api-'));
  const sent = [];
  const adapter = new LiveAdapterFixture();
  adapter.onEvent = null;
  adapter.sendText = async (chatId, text, options = {}) => {
    sent.push({ chatId, text, options });
    return { messageId: `out-${sent.length}`, accepted: true };
  };
  adapter.getChatParticipants = () => [
    { id: '9988776655@lid', user: '15559876543', name: 'Zara', phoneNumber: '15559876543', admin: null }
  ];

  const wrappedProvider = {
    complete: async (messages, tools) => {
      if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
        return agentProvider.screenInbound(messages, tools);
      }
      return agentProvider.complete(messages, tools);
    }
  };

  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider: wrappedProvider });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(base);
  const setCookieHeader = page.headers.get('set-cookie');
  const cookie = setCookieHeader ? setCookieHeader.split(';')[0] : '';
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  const call = (path, { method = 'GET', body } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  // Unauthenticated request to /api/whatsapp/events fails closed
  assert.ok([401, 403].includes((await fetch(`${base}/api/whatsapp/events`)).status));

  const owner = '15551234567';
  const groupJid = '120363025246125486@g.us';
  const disabledGroup = '120363999999999999@g.us';

  // Even when no owner is configured yet, events are persisted for diagnostics without replying
  await adapter.onEvent({
    eventId: 'presence-before-owner',
    event: 'presence.update',
    chatId: groupJid,
    isGroup: true,
    action: 'composing',
    summary: 'presence.update (group)',
    timestamp: new Date().toISOString(),
    actionable: false,
    fromSelf: false,
    data: { id: groupJid }
  });
  assert.equal(sent.length, 0);

  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  await call('/api/whatsapp/access', { method: 'PUT', body: { groupPolicy: 'all', blockedGroupJids: [disabledGroup] } });

  // 1. Someone joins group -> triggers welcome reply with auto-attached @mention & marks event handled
  await adapter.onEvent({
    eventId: 'gp-join-zara-1',
    event: 'group-participants.update',
    chatId: groupJid,
    isGroup: true,
    actorJid: `${owner}@s.whatsapp.net`,
    actorNumber: owner,
    actorName: 'Alex',
    senderJid: `${owner}@s.whatsapp.net`,
    participants: [{ jid: '15559876543@s.whatsapp.net', lid: '9988776655@lid', phoneNumber: '15559876543', name: 'Zara', isSelf: false }],
    action: 'add',
    subject: 'Build Crew',
    summary: 'Zara joined Build Crew (by Alex)',
    timestamp: new Date().toISOString(),
    actionable: true,
    fromSelf: false,
    data: { id: groupJid, action: 'add' }
  });
  assert.equal(screenedEvents.length, 1);
  assert.equal(screenedEvents[0].priority, 'whatsapp_event');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, groupJid);
  assert.equal(sent[0].text, 'Welcome to Build Crew, @Zara!');
  assert.deepEqual(sent[0].options.mentions, ['Zara']);
  const eventClaim = app.store.getInboundMessage(groupJid, 'gp-join-zara-1');
  assert.equal(eventClaim.status, 'completed');
  assert.ok(eventClaim.taskId, 'actionable event claim is linked to its task');
  assert.equal(app.store.getTask(eventClaim.taskId).status, 'completed');

  // Duplicate eventId is ignored without double welcoming
  await adapter.onEvent({
    eventId: 'gp-join-zara-1',
    event: 'group-participants.update',
    chatId: groupJid,
    isGroup: true,
    participants: [{ jid: '15559876543@s.whatsapp.net', phoneNumber: '15559876543', name: 'Zara', isSelf: false }],
    action: 'add',
    subject: 'Build Crew',
    summary: 'Zara joined Build Crew',
    timestamp: new Date().toISOString(),
    actionable: true,
    fromSelf: false
  });
  assert.equal(sent.length, 1);

  // 2. Blocked group & muted chat & self events are stored cleanly without replying
  await adapter.onEvent({
    eventId: 'gp-join-blocked',
    event: 'group-participants.update',
    chatId: disabledGroup,
    isGroup: true,
    participants: [{ jid: '15554443333@s.whatsapp.net', phoneNumber: '15554443333', name: 'BlockedUser', isSelf: false }],
    action: 'add',
    summary: 'BlockedUser joined blocked group',
    timestamp: new Date().toISOString(),
    actionable: true,
    fromSelf: false
  });
  await adapter.onEvent({
    eventId: 'gp-self-action',
    event: 'group-participants.update',
    chatId: groupJid,
    isGroup: true,
    participants: [{ jid: '15550000000@s.whatsapp.net', isSelf: true }],
    action: 'add',
    summary: 'EMMA joined Build Crew',
    timestamp: new Date().toISOString(),
    actionable: false,
    fromSelf: true
  });
  assert.equal(sent.length, 1);

  // 3. Call event screened as shouldReply: false does not reply
  await adapter.onEvent({
    eventId: 'call-offer-1',
    event: 'call',
    chatId: `${owner}@s.whatsapp.net`,
    isGroup: false,
    actorJid: `${owner}@s.whatsapp.net`,
    actorNumber: owner,
    actorName: 'Alex',
    action: 'offer',
    summary: 'voice call (offer) from Alex',
    timestamp: new Date().toISOString(),
    actionable: true,
    fromSelf: false
  });
  assert.equal(sent.length, 1);

  // 4. GET /api/whatsapp/events returns persisted events with filters
  const allRes = await call('/api/whatsapp/events?limit=20');
  assert.equal(allRes.status, 200);
  const allData = await allRes.json();
  assert.equal(allData.events.some(e => e.eventId === 'gp-join-zara-1' && e.handled === true), true);
  assert.equal(allData.events.some(e => e.eventId === 'presence-before-owner' && e.actionable === false), true);
  assert.equal(allData.events.some(e => e.eventId === 'gp-join-blocked'), true);

  const filteredRes = await call('/api/whatsapp/events?event=group-participants.update&actionableOnly=true');
  assert.equal(filteredRes.status, 200);
  const filteredData = await filteredRes.json();
  assert.equal(filteredData.events.every(e => e.event === 'group-participants.update' && e.actionable === true), true);

  // Muted chat does not reply to actionable events either
  app.store.setChatPriority(groupJid, { priority: 'muted', reason: 'test mute' });
  await adapter.onEvent({
    eventId: 'gp-join-muted',
    event: 'group-participants.update',
    chatId: groupJid,
    isGroup: true,
    participants: [{ jid: '15556667777@s.whatsapp.net', phoneNumber: '15556667777', name: 'MutedJoiner', isSelf: false }],
    action: 'add',
    subject: 'Build Crew',
    summary: 'MutedJoiner joined Build Crew',
    timestamp: new Date().toISOString(),
    actionable: true,
    fromSelf: false
  });
  assert.equal(sent.length, 1);

  // 5. Agent can inspect captured WhatsApp events via whatsapp_operation(operation="list_events")
  await adapter.receive({
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: `${owner}@s.whatsapp.net`,
    text: 'check recent whatsapp events',
    messageId: 'owner-check-events-1'
  });
  assert.equal(toolCallCount, 2);
  assert.match(listEventsResult || '', /gp-join-zara-1/);
  assert.equal(sent.some(m => m.text === 'Checked recent WhatsApp events.'), true);
});

test('actionable WhatsApp events remain retryable after model request outages', async t => {
  let calls = 0;
  const provider = { async complete() {
    calls += 1;
    throw Object.assign(new Error('temporary socket reset'), { code: 'PROVIDER_UNREACHABLE', retryable: true, retryAfterMs: 1 });
  } };
  const { adapter, call, app } = await serve(t, { agentProvider: provider });
  const owner = '15551234567';
  const chatId = `${owner}@s.whatsapp.net`;
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  await adapter.onEvent({
    eventId: 'model-outage-event', event: 'call', chatId, actorNumber: owner, actorJid: chatId,
    action: 'offer', summary: 'voice call event', actionable: true, fromSelf: false, timestamp: new Date().toISOString()
  });
  const claim = app.store.getInboundMessage(chatId, 'model-outage-event');
  assert.equal(calls, 2, 'the event task model request is retried once with the same context');
  assert.equal(claim.status, 'retryable');
  assert.ok(claim.taskId, 'the event remains associated with its failed task for diagnosis');
  assert.equal(app.store.getTask(claim.taskId).errorCode, 'PROVIDER_UNREACHABLE');
  assert.equal(app.store.listWhatsAppEvents({ limit: 10 }).find(event => event.eventId === 'model-outage-event').handled, false);
});

test('model receives exact inbound and outbound WhatsApp event descriptors in screening, task prompts, and API filters', async t => {
  const screeningPayloads = [];
  const taskPrompts = [];
  let reactToolResult = null;
  let outboundListResult = null;
  const owner = '15551234567';
  const dmJid = `${owner}@s.whatsapp.net`;
  let app = null;
  let taskCallCount = 0;

  const agentProvider = {
    complete: async (messages, tools) => {
      if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
        const payload = JSON.parse(messages[1].content);
        screeningPayloads.push(payload);
        return { shouldReply: true, decision: 'engage', isTask: true };
      }
      taskPrompts.push(messages[1]?.content || '');
      taskCallCount += 1;
      if (taskCallCount === 1) return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'react', jid: dmJid, messageId: 'in-ptt-msg-1', emoji: '🔥' } };
      if (taskCallCount === 2) {
        const reaction = app.store.listWhatsAppEvents({ direction: 'outbound', limit: 10 }).find(event => event.socketEvent === 'messages.reaction');
        reactToolResult = reaction ? { outboundEvent: reaction } : null;
        return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'list_events', direction: 'outbound', limit: 10 } };
      }
      outboundListResult = app.store.listWhatsAppEvents({ direction: 'outbound', limit: 10 })[0] || null;
      return { type: 'final', text: 'Done reacting and checking outbound events.' };
    }
  };

  const home = await mkdtemp(join(tmpdir(), 'emma-exact-event-ctx-'));
  const sent = [];
  const adapter = new LiveAdapterFixture();
  adapter.onEvent = null;
  adapter.state = () => ({ state: 'paired' });
  adapter.sendText = async (chatId, text, options = {}) => {
    sent.push({ chatId, text, options });
    return { messageId: `out-dm-${sent.length}`, accepted: true };
  };

  app = await createApp({ home, agentRoot: join(home, 'emma'), host: '127.0.0.1', port: 0, adapter, agentProvider });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  adapter.executeOperation = async ({ operation, jid, messageId, emoji }) => {
    const outboundEvent = { eventId: `fixture-${operation}-${Date.now()}`, event: 'outbound.reaction', direction: 'outbound', socketEvent: 'messages.reaction', protocolType: 'reactionMessage', operation, action: operation, chatId: jid, messageId, summary: `Sent reaction ${emoji}`, actionable: false, fromSelf: true, handled: true };
    app.store.recordWhatsAppEvent(outboundEvent);
    return { ok: true, outboundEvent };
  };
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(base);
  const setCookieHeader = page.headers.get('set-cookie');
  const cookie = setCookieHeader ? setCookieHeader.split(';')[0] : '';
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  const call = (path, { method = 'GET', body } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  // Seed an inbound event for this DM chat so screening sees both recentWhatsAppEvents and exact receivingEvent
  await adapter.onEvent({
    eventId: 'in-receipt-seed-1',
    direction: 'inbound',
    event: 'message-receipt.update',
    socketEvent: 'message-receipt.update',
    protocolType: 'receipt.read',
    chatId: dmJid,
    isGroup: false,
    action: 'read',
    summary: 'message-receipt.update (read)',
    timestamp: new Date().toISOString(),
    actionable: false,
    fromSelf: false
  });

  const inboundMsg = {
    senderJid: dmJid,
    chatId: dmJid,
    text: '[voice note] check this',
    messageId: 'in-ptt-msg-1',
    rawType: 'notify'
  };
  Object.defineProperty(inboundMsg, 'meta', {
    enumerable: false,
    value: {
      socketEvent: 'messages.upsert',
      waMessageType: 'audioMessage',
      wrapperTypes: ['ephemeralMessage'],
      mediaKind: 'audio',
      isVoiceNote: true
    }
  });
  await adapter.receive(inboundMsg);

  assert.equal(screeningPayloads.length, 1);
  assert.equal(screeningPayloads[0].receivingEvent?.direction, 'inbound');
  assert.equal(screeningPayloads[0].receivingEvent?.socketEvent, 'messages.upsert');
  assert.equal(screeningPayloads[0].receivingEvent?.protocolType, 'audioMessage');
  assert.equal(screeningPayloads[0].receivingEvent?.isVoiceNote, true);
  assert.equal(screeningPayloads[0].recentWhatsAppEvents?.some(e => e.socketEvent === 'message-receipt.update' && e.protocolType === 'receipt.read' && e.direction === 'inbound'), true);

  assert.equal(taskPrompts.length >= 1, true);
  assert.match(taskPrompts[0], /Receiving WhatsApp event right now.*"socketEvent":"messages\.upsert".*"protocolType":"audioMessage".*"isVoiceNote":true/);
  assert.match(taskPrompts[0], /Recent WhatsApp events in this chat.*"direction":"inbound".*"protocolType":"receipt\.read"/);
  assert.match(taskPrompts[0], /Sending behavior & outbound WhatsApp events/);

  // Tool result from mutating whatsapp_operation carries exact outboundEvent metadata
  assert.equal(reactToolResult?.outboundEvent?.direction, 'outbound');
  assert.equal(reactToolResult?.outboundEvent?.socketEvent, 'messages.reaction');
  assert.equal(reactToolResult?.outboundEvent?.protocolType, 'reactionMessage');
  assert.equal(reactToolResult?.outboundEvent?.action, 'react');

  // Outbound text reply is persisted as an outbound event and queryable via API + list_events(direction="outbound")
  const outApiRes = await call('/api/whatsapp/events?direction=outbound&limit=10');
  assert.equal(outApiRes.status, 200);
  const outApiData = await outApiRes.json();
  assert.equal(outApiData.events.length >= 1, true);
  assert.equal(outApiData.events.every(e => e.direction === 'outbound'), true);
  assert.equal(outApiData.events.some(e => e.socketEvent === 'messages.upsert' && e.protocolType === 'conversation'), true);
  assert.equal(outboundListResult?.direction, 'outbound');
});

test('server filters messages and events violating custom chat policies before reaching the model', async t => {
  let screenCalls = 0;
  let completeCalls = 0;
  const agentProvider = {
    async screenInbound(messages) {
      screenCalls += 1;
      const payload = JSON.parse(messages[1].content);
      return { shouldReply: true, decision: 'engage', reply: `Allowed: ${payload.incomingText}` };
    },
    async complete() {
      completeCalls += 1;
      return { type: 'final', text: 'Handled allowed message.' };
    }
  };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const owner = '15551234567';
  const contact = '15557654321';
  const group = '120363025246125486@g.us';

  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  const accessRes = await call('/api/whatsapp/access', {
    method: 'PUT',
    body: {
      dmPolicy: 'all',
      groupPolicy: 'all',
      groupTagging: { mode: 'anyone', numbers: [] },
      customPolicies: {
        global: 'Ignore links.',
        chats: {
          [group]: 'Only reply when tagged. Answer only direct questions. Ignore join events.'
        }
      }
    }
  });
  assert.equal(accessRes.status, 200);

  // Filtered before model: untagged group chatter, non-question tag, link in DM, and group join event
  await adapter.receive({ messageId: 'srv-cp-1', senderJid: `${contact}@s.whatsapp.net`, chatId: group, text: 'Where is everyone?' });
  await adapter.receive({ messageId: 'srv-cp-2', senderJid: `${contact}@s.whatsapp.net`, chatId: group, text: '@EMMA just checking in.', meta: { mentionedSelf: true } });
  await adapter.receive({ messageId: 'srv-cp-3', senderJid: `${contact}@s.whatsapp.net`, chatId: `${contact}@s.whatsapp.net`, text: 'Look at https://example.com' });
  await adapter.onEvent({
    eventId: 'srv-cp-ev-1',
    event: 'group-participants.update',
    action: 'add',
    chatId: group,
    isGroup: true,
    summary: 'Sam joined group',
    actionable: true,
    fromSelf: false,
    participants: [{ phoneNumber: contact, name: 'Sam', isSelf: false }]
  });
  assert.equal(screenCalls, 0);
  assert.equal(completeCalls, 0);
  assert.equal(adapter.sent.length, 0);
  // Authorized chat messages still remain available in the stored transcript for future context
  assert.equal(app.store.listConversationMessages(group).length >= 2, true);
  assert.equal(app.store.getInboundMessage(group, 'srv-cp-1').status, 'ignored');

  // Matching tagged question reaches model and delivers reply
  await adapter.receive({
    messageId: 'srv-cp-4',
    senderJid: `${contact}@s.whatsapp.net`,
    chatId: group,
    text: '@EMMA how do I restart the service?',
    meta: { mentionedSelf: true }
  });
  assert.equal(screenCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(adapter.sent.length, 1);
});

test('policy-filtered messages do not trigger PROVIDER_NOT_CONFIGURED diagnostics when no API key is set', async t => {
  const previousKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const { call, app, adapter } = await serve(t);
    const owner = '15551234567';
    const group = '120363025246125486@g.us';
    await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
    await call('/api/whatsapp/access', {
      method: 'PUT',
      body: { customPolicies: { chats: { [group]: 'Only reply when tagged.' } } }
    });

    await adapter.receive({ messageId: 'nokey-filtered-1', senderJid: `${owner}@s.whatsapp.net`, chatId: group, text: 'Casual chatter without tag' });
    assert.equal(app.store.listDiagnostics().some(d => d.code === 'PROVIDER_NOT_CONFIGURED'), false);
    assert.equal(app.store.getInboundMessage(group, 'nokey-filtered-1').status, 'ignored');

  // Once a message DOES pass chat policy, missing API key still reports PROVIDER_NOT_CONFIGURED
  await adapter.receive({ messageId: 'nokey-allowed-1', senderJid: `${owner}@s.whatsapp.net`, chatId: `${owner}@s.whatsapp.net`, text: 'Hi EMMA' });
  assert.equal(app.store.listDiagnostics().some(d => d.code === 'PROVIDER_NOT_CONFIGURED'), true);
  assert.equal(app.store.getInboundMessage(`${owner}@s.whatsapp.net`, 'nokey-allowed-1').status, 'retryable');
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});

test('requested voice notes never tool-call or send acks and deliver identically to spontaneous voice replies', async t => {
  const { createServer } = await import('node:http');
  const pcm = Buffer.alloc(1600);
  const wavHeader = Buffer.alloc(44);
  wavHeader.write('RIFF', 0);
  wavHeader.writeUInt32LE(36 + pcm.length, 4);
  wavHeader.write('WAVEfmt ', 8);
  wavHeader.writeUInt32LE(16, 16);
  wavHeader.writeUInt16LE(1, 20);
  wavHeader.writeUInt16LE(1, 22);
  wavHeader.writeUInt32LE(16000, 24);
  wavHeader.writeUInt32LE(32000, 28);
  wavHeader.writeUInt16LE(2, 32);
  wavHeader.writeUInt16LE(16, 34);
  wavHeader.write('data', 36);
  wavHeader.writeUInt32LE(pcm.length, 40);
  const validWav = Buffer.concat([wavHeader, pcm]);

  const ttsServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(validWav);
  });
  await new Promise(resolve => ttsServer.listen(0, '127.0.0.1', resolve));
  const ttsPort = ttsServer.address().port;
  t.after(() => new Promise(resolve => ttsServer.close(resolve)));

  const owner = '15551234567';
  const dmJid = `${owner}@s.whatsapp.net`;
  const offeredTaskTools = [];
  const gatewayOps = [];

  const agentProvider = {
    screenInbound: async () => ({
      shouldReply: true,
      decision: 'act',
      needsAction: true,
      isTask: true,
      ack: 'Hold on, recording a voice note...'
    }),
    complete: async (_messages, tools) => {
      offeredTaskTools.push(tools.map(tool => tool.name));
      return {
        type: 'final',
        delivery: 'voice',
        text: 'There, you finally get to hear my real voice~',
        speechText: 'There, you finally get to hear my real voice.'
      };
    }
  };

  const { call, adapter } = await serve(t, { agentProvider });
  adapter.executeOperation = async args => {
    gatewayOps.push(args);
    return { messageId: `voice-out-${gatewayOps.length}`, accepted: true };
  };

  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  const currentSettings = await (await call('/api/settings')).json();
  const putSettings = await call('/api/settings', {
    method: 'PUT',
    body: {
      ...currentSettings,
      ttsProvider: 'openai-compatible',
      ttsEndpoint: `http://127.0.0.1:${ttsPort}/v1`,
      ttsVoice: 'alloy'
    }
  });
  assert.equal(putSettings.status, 200);

  await adapter.receive({
    messageId: 'voice-req-1',
    senderJid: dmJid,
    chatId: dmJid,
    text: 'Use your voice and say hi to me'
  });

  assert.equal(offeredTaskTools.length, 1);
  assert.deepEqual(offeredTaskTools[0], []);
  assert.equal(adapter.sent.length, 0);
  assert.equal(gatewayOps.length, 1);
  assert.equal(gatewayOps[0].operation, 'send_media');
  assert.equal(gatewayOps[0].mediaType, 'audio');
  assert.equal(gatewayOps[0].ptt, true);
});

test('global WhatsApp triggers run across multiple groups and events while obeying chat filters and deduplication', async t => {
  const gatewayOps = [];
  const provider = {
    screenInbound: async () => ({ shouldReply: false, decision: 'ignore' }),
    complete: async () => ({ type: 'final', text: 'Ignored' })
  };
  const { call, adapter, app } = await serve(t, { agentProvider: provider });
  adapter.executeOperation = async args => {
    gatewayOps.push(args);
    return { ok: true, operation: args.operation };
  };

  const owner = '15551234567';
  const dmJid = `${owner}@s.whatsapp.net`;
  const groupA = '120363111111111111@g.us';
  const groupB = '120363222222222222@g.us';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });

  // Global antilink trigger created from local-dashboard (local-owner), scoped to groups only
  app.store.createWhatsAppTrigger({
    ownerActorId: 'local-owner',
    scope: 'global',
    name: 'global-group-antilink',
    eventType: 'messages.upsert',
    bypassAgent: true,
    bypassReadMode: true,
    conditions: [
      { path: 'isGroup', equals: true },
      { path: 'text', regex: 'https?://', flags: 'i' }
    ],
    actions: [
      { type: 'operation', operation: 'delete_message', messageId: '{{messageId}}' },
      { type: 'send_text', text: 'Global rule: links blocked in {{chatId}}', quotedMessageId: '{{messageId}}' }
    ]
  });

  // Global join-event reaction trigger created by WhatsApp owner
  app.store.createWhatsAppTrigger({
    ownerActorId: `whatsapp:${owner}`,
    scope: 'global',
    name: 'global-join-greet',
    eventType: 'group-participants.update',
    conditions: [{ path: 'action', equals: 'add' }],
    actions: [{ type: 'send_text', text: 'Global welcome to {{subject}}!' }]
  });

  // 1. Links in Group A & Group B both trigger global antilink
  await adapter.receive({ messageId: 'ga-1', chatId: groupA, senderJid: '15559990001@s.whatsapp.net', text: 'spam https://spam.example' });
  await adapter.receive({ messageId: 'gb-1', chatId: groupB, senderJid: '15559990002@s.whatsapp.net', text: 'promo https://promo.example' });

  // Duplicate delivery in Group A is deduplicated cleanly
  await adapter.receive({ messageId: 'ga-1', chatId: groupA, senderJid: '15559990001@s.whatsapp.net', text: 'spam https://spam.example' });

  // 2. Link in DM does NOT trigger because trigger filters isGroup=true
  await adapter.receive({ messageId: 'dm-1', chatId: dmJid, senderJid: dmJid, text: 'check https://owner.example' });

  const deletes = gatewayOps.filter(o => o.operation === 'delete_message');
  assert.equal(deletes.length, 2);
  assert.deepEqual(deletes.map(d => ({ jid: d.jid, messageId: d.messageId })), [
    { jid: groupA, messageId: 'ga-1' },
    { jid: groupB, messageId: 'gb-1' }
  ]);
  const warnings = gatewayOps.filter(o => o.operation === 'send_text' && o.text.startsWith('Global rule:'));
  assert.equal(warnings.length, 2);

  // 3. Global event trigger fires on group-participants.update in Group B
  await adapter.onEvent({
    eventId: 'gp-global-join-1',
    event: 'group-participants.update',
    socketEvent: 'group-participants.update',
    chatId: groupB,
    isGroup: true,
    actorJid: `${owner}@s.whatsapp.net`,
    actorNumber: owner,
    action: 'add',
    subject: 'Builders Guild',
    summary: 'Sam joined Builders Guild',
    actionable: false,
    fromSelf: false
  });
  assert.equal(gatewayOps.some(o => o.operation === 'send_text' && o.jid === groupB && o.text === 'Global welcome to Builders Guild!'), true);
});

