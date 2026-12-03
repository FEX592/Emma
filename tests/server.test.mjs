import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/server.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_SETTINGS } from '../apps/server/lib/settings.mjs';

class LiveAdapterFixture {
  kind = 'baileys';
  liveIntegration = true;
  onMessage = null;
  sent = [];
  async initialize() { return { state: 'unpaired' }; }
  async startFreshPairing() { return { code: 'ABCD1234', expiresAt: new Date(Date.now() + 60_000).toISOString(), mode: this.kind }; }
  pendingPairingState() { return null; }
  async reconnect() { return { sessionHint: 'WhatsApp session reconnected.' }; }
  async disconnect() {}
  async sendTyping() {}
  async sendText(chatId, text) { this.sent.push({ chatId, text }); }
  async receive(message) { return this.onMessage?.(message); }
}

async function serve(t, { agentProvider = null, agentRoot = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-api-'));
  const adapter = new LiveAdapterFixture();
  const wrappedProvider = agentProvider ? { complete: async (messages, tools) => {
    if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
      return agentProvider.screenInbound
        ? agentProvider.screenInbound(messages, tools)
        : { shouldReply: true, reply: 'Hello. I am here to help.' };
    }
    return agentProvider.complete(messages, tools);
  } } : null;
  const app = await createApp({ home, agentRoot, host: '127.0.0.1', port: 0, adapter, agentProvider: wrappedProvider });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(base);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  const call = (path, { method = 'GET', body } = {}) => fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { base, cookie, call, app, adapter };
}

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

test('model screens every new direct text and can stay silent or reply without granting task tools', async t => {
  const screened = [];
  const agentProvider = {
    screenInbound: async (messages, tools) => {
      screened.push({ messages, tools });
      if (screened.length === 1) return { shouldReply: false };
      return { shouldReply: true, reply: screened.length === 2 ? 'Hello. What would you like help with?' : 'I can help with that.' };
    },
    complete: async () => { throw new Error('Unapproved chats must not start tasks.'); }
  };
  const { app, adapter } = await serve(t, { agentProvider });
  await adapter.receive({ senderJid: '442071838750@s.whatsapp.net', chatId: '442071838750@s.whatsapp.net', text: 'A private conversation EMMA should ignore' });
  await adapter.receive({ senderJid: '15557654321@s.whatsapp.net', chatId: '15557654321@s.whatsapp.net', text: 'Hello, EMMA' });
  const group = '123456789-987654321@g.us';
  await adapter.receive({ senderJid: '15557654321@s.whatsapp.net', chatId: group, text: 'EMMA, can you help?' });
  assert.equal(screened.length, 3, 'unapproved direct and group messages reach the model screening step');
  assert.deepEqual(screened[0].tools, []);
  assert.match(screened[0].messages[0].content, /## Preloaded skills and capability references/);
  assert.match(screened[0].messages[0].content, /## Preloaded socket reference/);
  assert.match(screened[0].messages[0].content, /avoid interrupting ordinary conversation/);
  assert.equal(JSON.parse(screened[2].messages[1].content).isGroup, true);
  assert.equal(app.store.listTasks().length, 0);
  assert.deepEqual(adapter.sent, [
    { chatId: '15557654321@s.whatsapp.net', text: 'Hello. What would you like help with?' },
    { chatId: group, text: 'I can help with that.' }
  ]);
});

test('owners control selected direct contacts and exact groups, and can return EMMA to private mode', async t => {
  const owner = '15551234567';
  const contact = '442071838750';
  const group = '123456789-987654321@g.us';
  const callsByGoal = new Map();
  const agentProvider = { complete: async messages => {
    const prompt = messages[1].content;
    const goal = prompt.match(/Task goal: ([^\n]+)/)?.[1] || '';
    const calls = (callsByGoal.get(goal) || 0) + 1;
    callsByGoal.set(goal, calls);
    if (calls === 1 && goal === 'Add direct contact') return { type: 'tool_call', tool: 'manage_whatsapp_access', arguments: { operation: 'add_direct_numbers', numbers: [contact] } };
    if (calls === 1 && goal === 'Enable this group') return { type: 'tool_call', tool: 'manage_whatsapp_access', arguments: { operation: 'allow_current_group' } };
    if (calls === 1 && goal === 'Make EMMA private') return { type: 'tool_call', tool: 'manage_whatsapp_access', arguments: { operation: 'make_private' } };
    return { type: 'final', text: `Handled: ${goal}` };
  } };
  const { call, app, adapter } = await serve(t, { agentProvider });
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [owner] } });
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: `${contact}@s.whatsapp.net`, text: 'Not allowed yet' });
  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: group, text: 'Ordinary group message' });
  assert.equal(app.store.listTasks().length, 0, 'unconfigured contacts and ordinary messages in disabled groups are ignored');

  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: `${owner}@s.whatsapp.net`, text: 'Add direct contact' });
  assert.deepEqual(app.store.getSetting('whatsapp.chatAccess').directNumbers, [contact]);
  assert.equal(app.store.listTasks().find(task => task.actorId === `whatsapp:${owner}`).actorRole, 'owner');
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: `${contact}@s.whatsapp.net`, text: 'Hello as a contact' });
  assert.equal(app.store.listTasks().find(task => task.actorId === `whatsapp:${contact}`).actorRole, 'unknown-user', 'selected contacts do not become owners');
  assert.deepEqual(adapter.sent.slice(-1), [{ chatId: `${contact}@s.whatsapp.net`, text: 'Handled: Hello as a contact' }]);

  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: group, text: 'Enable this group' });
  assert.deepEqual(app.store.getSetting('whatsapp.chatAccess').groupJids, [group]);
  const participant = '15557654321';
  await adapter.receive({ senderJid: `${participant}@s.whatsapp.net`, chatId: group, text: 'Hello from enabled group' });
  assert.deepEqual(adapter.sent.slice(-1), [{ chatId: group, text: 'Handled: Hello from enabled group' }]);

  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: `${owner}@s.whatsapp.net`, text: 'Make EMMA private' });
  assert.deepEqual(app.store.getSetting('whatsapp.chatAccess'), { directNumbers: [], groupJids: [] });
  const priorTaskCount = app.store.listTasks().length;
  await adapter.receive({ senderJid: `${contact}@s.whatsapp.net`, chatId: `${contact}@s.whatsapp.net`, text: 'I should be blocked' });
  await adapter.receive({ senderJid: `${participant}@s.whatsapp.net`, chatId: group, text: 'This group should be blocked' });
  assert.equal(app.store.listTasks().length, priorTaskCount);
  await adapter.receive({ senderJid: `${owner}@s.whatsapp.net`, chatId: `${owner}@s.whatsapp.net`, text: 'Owner remains authorized' });
  assert.equal(app.store.listTasks().length, priorTaskCount + 1);
});

test('an in-flight reply is withheld if its sender is removed from the allowlist', async t => {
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
  finishModel({ type: 'final', text: 'This response must not be sent.' });
  await inbound;
  assert.deepEqual(adapter.sent, []);
  assert.equal(app.store.listDiagnostics().some(event => event.code === 'WHATSAPP_REPLY_WITHHELD'), true);
});

test('an in-flight group reply is withheld when an owner disables that exact group', async t => {
  let finishModel;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const waitingForModel = new Promise(resolve => { finishModel = resolve; });
  const agentProvider = { complete: async () => { markStarted(); return waitingForModel; } };
  const { app, adapter } = await serve(t, { agentProvider });
  const owner = '15551234567'; const participant = '15557654321'; const group = '123456789-987654321@g.us';
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);
  app.store.setSetting('whatsapp.chatAccess', { directNumbers: [], groupJids: [group] });
  const inbound = adapter.receive({ senderJid: `${participant}@s.whatsapp.net`, chatId: group, text: 'Prepare a group reply' });
  await started;
  app.store.setSetting('whatsapp.chatAccess', { directNumbers: [], groupJids: [] });
  finishModel({ type: 'final', text: 'This group response must not be sent.' });
  await inbound;
  assert.deepEqual(adapter.sent, []);
  assert.equal(app.store.listDiagnostics().some(event => event.code === 'WHATSAPP_REPLY_WITHHELD'), true);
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
  assert.match(adapter.sent[0].text, /The model provider rejected the request/);
  assert.match(adapter.sent[0].text, /Check the selected model and endpoint settings/);
  assert.match(adapter.sent[0].text, /Reference: [a-f0-9]{8}\./);
  assert.equal(calls, 1, 'an unavailable provider must not be called again to explain its own failure');
});

test('recoverable task failures are rewritten by the model with no tools', async t => {
  let calls = 0;
  let rewriteMessages;
  let rewriteTools;
  const agentProvider = { complete: async (messages, tools) => {
    calls += 1;
    if (calls === 1) return { type: 'tool_call', tool: 'not_a_tool', arguments: {} };
    rewriteMessages = messages;
    rewriteTools = tools;
    return { type: 'final', text: 'I could not finish because that capability is unavailable. Please rephrase the request.' };
  } };
  const { call, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  assert.equal(calls, 2);
  assert.deepEqual(rewriteTools, []);
  assert.equal(rewriteMessages[0].role, 'system');
  assert.match(rewriteMessages[0].content, /## Preloaded skills and capability references/);
  assert.match(rewriteMessages[0].content, /## Preloaded socket reference/);
  assert.match(rewriteMessages[1].content, /Reference: [a-f0-9]{8}\./);
  assert.match(adapter.sent[0].text, /I could not finish because that capability is unavailable/);
  assert.match(adapter.sent[0].text, /Reference: [a-f0-9]{8}\./);
  assert.doesNotMatch(adapter.sent[0].text, /The requested tool is not available/);
});

test('failure reply authorization is rechecked after the model explanation finishes', async t => {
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
  assert.deepEqual(adapter.sent, []);
  assert.equal(app.store.listDiagnostics().some(event => event.code === 'WHATSAPP_REPLY_WITHHELD'), true);
});

test('WhatsApp failure reply includes the HTTP status, URL and model so the owner can fix the settings', async t => {
  const agentProvider = { complete: async () => { throw Object.assign(new Error('x'), { code: 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND', details: { status: 404, endpoint: 'https://nim.example/api/chat/completions', model: 'my-model', providerDetail: 'no provider error detail was returned' } }); } };
  const { call, app, adapter } = await serve(t, { agentProvider });
  const number = '15551234567';
  await call('/api/whatsapp/allowlist', { method: 'PUT', body: { numbers: [number] } });
  await adapter.receive({ senderJid: `${number}@s.whatsapp.net`, chatId: `${number}@s.whatsapp.net`, text: 'Please answer' });
  assert.match(adapter.sent[0].text, /Details: HTTP 404 · URL https:\/\/nim\.example\/api\/chat\/completions · model my-model · provider sent no error text\./);
  const event = app.store.listDiagnostics().find(item => item.code === 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND');
  assert.equal(event.details.status, '404');
  assert.equal(event.details.model, 'my-model');
});

test('authorized WhatsApp agents can write anywhere inside the configured project root', async t => {
  let calls = 0;
  const agentProvider = { complete: async () => {
    calls += 1;
    return calls === 1
      ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'a.txt', content: 'x' } }
      : { type: 'final', text: 'Created a.txt in the project root.' };
  } };
  const { call, adapter, app } = await serve(t, { agentProvider });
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
  assert.match(adapter.sent[0].text, /^Update: I found the relevant files/);
  assert.equal(adapter.sent[1].text, 'The task is complete.');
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
