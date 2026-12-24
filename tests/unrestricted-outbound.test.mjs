import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { WHATSAPP_OPERATION_ALIASES, GATEWAY_CONVENIENCE_OPERATIONS } from '../apps/agent/outbound-guard.mjs';
import {
  normalizeStandaloneJid,
  describeStandaloneOutboundEvent,
  deterministicStandaloneToolCheck
} from '../apps/server/lib/standalone-tools.mjs';

function makeEvents() {
  const handlers = new Map();
  return {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
    off(name, fn) { handlers.set(name, (handlers.get(name) || []).filter(x => x !== fn)); },
    async emit(name, payload) { for (const fn of handlers.get(name) || []) await fn(payload); }
  };
}

async function setupAdapter() {
  const home = await mkdtemp(join(tmpdir(), 'emma-raw-outbound-'));
  const events = makeEvents();
  const calls = [];
  const botJid = '15550000001@s.whatsapp.net';
  const sock = {
    ev: events,
    user: { id: botJid, name: 'EMMA' },
    sendMessage: async (jid, content, opts) => {
      calls.push({ m: 'sendMessage', jid, content, opts });
      return { key: { id: `RAW-${calls.length}`, remoteJid: jid, fromMe: true }, message: content };
    },
    relayMessage: async (jid, message, opts) => {
      calls.push({ m: 'relayMessage', jid, message, opts });
      return `RELAY-${calls.length}`;
    },
    query: async (node, timeoutMs) => {
      calls.push({ m: 'query', node, timeoutMs });
      return { tag: 'iq', attrs: { type: 'result' }, content: [] };
    },
    sendNode: async (node) => {
      calls.push({ m: 'sendNode', node });
      return { ack: true };
    },
    sendPresenceUpdate: async () => {},
    deep: {
      level2: {
        undocumentedFeature: async (arg) => ({ ok: true, arg })
      }
    },
    logout: async () => {},
    end: () => {}
  };
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: botJid } }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => sock,
    versionFetcher: async () => ({ version: [2, 3000, 1030000000] })
  });
  await adapter.connect();
  await events.emit('connection.update', { connection: 'open' });
  return { home, adapter, events, calls, botJid };
}

test('raw_send, raw_relay, raw_query, raw_node pass arbitrary undocumented Baileys payloads intact', async t => {
  const fix = await setupAdapter();
  t.after(async () => { await fix.adapter.disconnect(); await rm(fix.home, { recursive: true, force: true }); });

  // 1. raw_send with undocumented content, base64 Buffer revival, Uint8Array revival, additionalNodes & status@broadcast
  const b64 = Buffer.from('hello-proto').toString('base64');
  const sendRes = await fix.adapter.executeOperation({
    operation: 'raw_send',
    jid: 'status@broadcast',
    bypassAntiBan: true,
    content: {
      statusMentionMessage: {
        message: {
          customField: { __bufferBase64: b64 },
          rawBytes: { type: 'Uint8Array', data: [1, 2, 3, 4] }
        }
      }
    },
    options: {
      additionalNodes: [{ tag: 'meta', attrs: { undocumented: '1' } }],
      statusJidList: ['15551112222@s.whatsapp.net']
    }
  });
  assert.equal(sendRes.accepted, true);
  assert.equal(sendRes.raw, true);
  assert.equal(sendRes.jid, 'status@broadcast');
  const sentCall = fix.calls.find(c => c.m === 'sendMessage');
  assert.ok(Buffer.isBuffer(sentCall.content.statusMentionMessage.message.customField));
  assert.equal(sentCall.content.statusMentionMessage.message.customField.toString(), 'hello-proto');
  assert.ok(sentCall.content.statusMentionMessage.message.rawBytes instanceof Uint8Array);
  assert.equal(sentCall.opts.additionalNodes[0].attrs.undocumented, '1');

  // 2. raw_send to @hosted and @bot JIDs
  for (const jid of ['15551234567@hosted', '13135550002@bot', '120363000000009999@newsletter']) {
    const r = await fix.adapter.executeOperation({
      operation: 'raw_send',
      jid,
      bypassAntiBan: true,
      content: { customUndocumentedNode: { enabled: true } }
    });
    assert.equal(r.accepted, true);
    assert.equal(r.jid, jid);
  }

  // 3. raw_send default guards leaked text, bypassGuard=true passes raw text unrestricted
  await assert.rejects(
    () => fix.adapter.executeOperation({
      operation: 'raw_send',
      jid: '15551112222@s.whatsapp.net',
      bypassAntiBan: true,
      content: { text: '<tool_call>{"tool":"run_command"}</tool_call>' }
    }),
    { code: 'OUTBOUND_LEAK_BLOCKED' }
  );
  const unguarded = await fix.adapter.executeOperation({
    operation: 'raw_send',
    jid: '15551112222@s.whatsapp.net',
    bypassAntiBan: true,
    bypassGuard: true,
    content: { text: '<tool_call>{"literal":true}</tool_call>' }
  });
  assert.equal(unguarded.accepted, true);

  // 4. raw_relay passes WAMessage & options straight to sock.relayMessage
  const relayRes = await fix.adapter.executeOperation({
    operation: 'raw_relay',
    jid: '15551112222@s.whatsapp.net',
    bypassAntiBan: true,
    message: { newsletterAdminInviteMessage: { newsletterName: 'VIP' } },
    options: { additionalNodes: [{ tag: 'biz', attrs: { native_flow_name: 'order_details' } }] }
  });
  assert.equal(relayRes.accepted, true);
  assert.equal(relayRes.raw, true);
  const relayCall = fix.calls.find(c => c.m === 'relayMessage');
  assert.equal(relayCall.message.newsletterAdminInviteMessage.newsletterName, 'VIP');
  assert.equal(relayCall.opts.additionalNodes[0].tag, 'biz');

  // 5. raw_query & raw_node pass binary nodes intact
  const queryRes = await fix.adapter.executeOperation({
    operation: 'raw_query',
    bypassAntiBan: true,
    node: { tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:mex' }, content: [{ tag: 'query', attrs: { query_id: '123' } }] },
    timeoutMs: 5000
  });
  assert.equal(queryRes.accepted, true);
  assert.equal(fix.calls.find(c => c.m === 'query').timeoutMs, 5000);

  const nodeRes = await fix.adapter.executeOperation({
    operation: 'raw_node',
    bypassAntiBan: true,
    node: { tag: 'presence', attrs: { type: 'available' }, content: { __bufferBase64: b64 } }
  });
  assert.equal(nodeRes.accepted, true);
  assert.ok(Buffer.isBuffer(fix.calls.find(c => c.m === 'sendNode').node.content));

  // 6. capabilities() discovers depth-3 undocumented helper & invokes it cleanly
  const caps = fix.adapter.capabilities();
  assert.ok(caps.includes('deep.level2.undocumentedFeature'));
  const deepRes = await fix.adapter.executeOperation({
    operation: 'deep.level2.undocumentedFeature',
    socketArgs: ['hello-deep']
  });
  assert.deepEqual(deepRes, { ok: true, arg: 'hello-deep' });

  // 7. Pairing/connection lifecycle remains strictly blocked
  await assert.rejects(
    () => fix.adapter.executeOperation({ operation: 'requestPairingCode', socketArgs: ['15551234567'] }),
    { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
  );
  await assert.rejects(
    () => fix.adapter.executeOperation({ operation: 'logout' }),
    { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
  );

  // 8. Direct sendMessage socket fallback now accepts status@broadcast and @hosted JIDs
  const statusFallback = await fix.adapter.executeOperation({
    operation: 'sendMessage',
    bypassAntiBan: true,
    socketArgs: ['status@broadcast', { customStatusKey: true }]
  });
  assert.ok(statusFallback.key?.id);
});

test('outbound-guard & standalone-tools support unrestricted raw ops and all Baileys JID domains', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-raw-policy-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });

  for (const op of ['raw_send', 'raw_relay', 'raw_query', 'raw_node']) {
    assert.ok(GATEWAY_CONVENIENCE_OPERATIONS.has(op));
  }
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('send_raw'), 'raw_send');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('iq_query'), 'raw_query');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('raw_stanza'), 'raw_node');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('relay_raw'), 'raw_relay');

  assert.equal(normalizeStandaloneJid('status@broadcast'), 'status@broadcast');
  assert.equal(normalizeStandaloneJid('15551234567@hosted'), '15551234567@hosted');
  assert.equal(normalizeStandaloneJid('13135550002@bot'), '13135550002@bot');
  assert.equal(normalizeStandaloneJid('Family group'), null);

  assert.equal(describeStandaloneOutboundEvent({ operation: 'raw_send', jid: 'status@broadcast' }, {})?.event, 'outbound.raw_send');
  assert.equal(describeStandaloneOutboundEvent({ operation: 'raw_relay', jid: '15551112222@s.whatsapp.net' }, {})?.event, 'outbound.raw_relay');
  assert.equal(describeStandaloneOutboundEvent({ operation: 'raw_query' }, {})?.event, 'outbound.raw_query');
  assert.equal(describeStandaloneOutboundEvent({ operation: 'raw_node' }, {})?.event, 'outbound.raw_node');

  const fakeGateway = { state: () => ({ state: 'paired' }), executeOperation: async () => ({ ok: true }) };
  const ownerCheck = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'raw_send',
    jid: 'status@broadcast',
    content: { customKey: 1 }
  }, { store, actorRole: 'owner', actorId: 'whatsapp:15550000001', conversationId: '15550000001@s.whatsapp.net', gateway: fakeGateway });
  assert.equal(ownerCheck.action, 'proceed');

  const nonOwnerCheck = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'raw_send',
    jid: 'status@broadcast',
    content: { customKey: 1 }
  }, { store, actorRole: 'participant', actorId: 'whatsapp:15559990000', conversationId: '15559990000@s.whatsapp.net', gateway: fakeGateway, nonOwnerTools: 'chat' });
  assert.equal(nonOwnerCheck.action, 'rethink');
});
