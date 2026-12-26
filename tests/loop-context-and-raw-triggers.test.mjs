import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { resolveWhatsappTargetJid } from '../apps/agent/outbound-guard.mjs';
import { isBlockedPairingOp } from '../apps/agent/fast-dispatch.mjs';
import { createWhatsAppEventRuntime } from '../apps/server/lib/wa-event-runtime.mjs';
import { deterministicStandaloneToolCheck } from '../apps/server/lib/standalone-tools.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-loop-ctx-raw-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

test('resolveWhatsappTargetJid and isBlockedPairingOp unify raw Baileys target resolution and pairing restrictions', () => {
  assert.equal(resolveWhatsappTargetJid('sendMessage', { socketArgs: ['120363000000000001@g.us', { text: 'hi' }] }), '120363000000000001@g.us');
  assert.equal(resolveWhatsappTargetJid('relayMessage', { socketArgs: ['15551234567@s.whatsapp.net', {}] }), '15551234567@s.whatsapp.net');
  assert.equal(resolveWhatsappTargetJid('raw_send', { target: '15551234567@s.whatsapp.net', content: { text: 'yo' } }), '15551234567@s.whatsapp.net');
  assert.equal(resolveWhatsappTargetJid('raw_relay', { targetJid: '120363000000000002@g.us', message: {} }), '120363000000000002@g.us');
  assert.equal(resolveWhatsappTargetJid('forward_message', { target: '15550009999@s.whatsapp.net' }), '15550009999@s.whatsapp.net');

  // Pairing/auth methods strictly blocked in triggers too
  assert.equal(isBlockedPairingOp('logout'), true);
  assert.equal(isBlockedPairingOp('requestPairingCode'), true);
  assert.equal(isBlockedPairingOp('makeWASocket'), true);
  assert.equal(isBlockedPairingOp('creds'), true);
  assert.equal(isBlockedPairingOp('authState'), true);
  // Raw Baileys ops remain allowed
  assert.equal(isBlockedPairingOp('raw_send'), false);
  assert.equal(isBlockedPairingOp('raw_relay'), false);
  assert.equal(isBlockedPairingOp('raw_query'), false);
  assert.equal(isBlockedPairingOp('raw_node'), false);
  assert.equal(isBlockedPairingOp('baileys_exec'), false);
});

test('baileys_exec routes cleanly to raw_send, raw_query, raw_node, and blocks pairing methods', async () => {
  const calls = [];
  const adapter = Object.create(BaileysAdapter.prototype);
  adapter.status = 'paired';
  adapter.sock = {
    async sendMessage(jid, content) {
      calls.push(['sendMessage', jid, content]);
      return { key: { id: 'RAW-1', remoteJid: jid } };
    },
    async query(node) {
      calls.push(['query', node]);
      return { tag: 'iq', attrs: { type: 'result' } };
    },
    async sendNode(node) {
      calls.push(['sendNode', node]);
      return true;
    }
  };
  adapter.antiBan = { schedule: async (_meta, fn) => fn() };
  adapter.rememberMessageKey = () => {};
  adapter.emitOutboundEvent = () => {};
  adapter.sendTyping = async () => {};
  adapter.socketInfo = () => ({ connected: true, methodCount: 3 });

  const sendRes = await adapter.executeOperation({
    operation: 'baileys_exec',
    target: '15551234567@s.whatsapp.net',
    content: { text: 'hello from raw' }
  });
  assert.equal(sendRes.accepted, true);
  assert.equal(calls[0][0], 'sendMessage');

  const queryRes = await adapter.executeOperation({
    operation: 'baileys_exec',
    node: { tag: 'iq', attrs: { type: 'get' } }
  });
  assert.equal(queryRes.raw, true);
  assert.equal(calls[1][0], 'query');

  const nodeRes = await adapter.executeOperation({
    operation: 'baileys_exec',
    node: { tag: 'presence', attrs: { type: 'available' } },
    expectResponse: false
  });
  assert.equal(nodeRes.raw, true);
  assert.equal(calls[2][0], 'sendNode');

  await assert.rejects(
    () => adapter.executeOperation({ operation: 'baileys_exec', action: 'logout' }),
    /blocked/i
  );
});

test('standalone deterministic check guards raw Baileys payloads and socketArgs targets', async t => {
  const { store } = await makeTempEnv(t);
  store.setSetting('whatsapp.allowedNumbers', ['15551112222']);
  store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'owners_only',
    groupPolicy: 'all',
    groupTagging: { mode: 'anyone', numbers: [] },
    nonOwnerTools: 'chat',
    blockedGroupJids: ['120363999999999999@g.us'],
    allowedGroupJids: []
  });

  const mockGateway = { state: () => ({ state: 'paired' }), executeOperation: async () => ({ ok: true }) };
  const leakCheck = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'sendMessage',
    socketArgs: ['15551112222@s.whatsapp.net', { text: '{"type":"tool_call","tool":"run_command"}' }]
  }, {
    store,
    gateway: mockGateway,
    actorId: 'whatsapp:15551112222',
    actorRole: 'owner',
    conversationId: '15551112222@s.whatsapp.net'
  });
  assert.equal(leakCheck.action, 'rethink');
  assert.equal(leakCheck.code, 'OUTBOUND_LEAK_BLOCKED');

  const blockedDest = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'raw_send',
    target: '120363999999999999@g.us',
    content: { text: 'should be blocked' }
  }, {
    store,
    gateway: mockGateway,
    actorId: 'whatsapp:15551112222',
    actorRole: 'owner',
    conversationId: '15551112222@s.whatsapp.net'
  });
  assert.equal(blockedDest.action, 'rethink');
});

test('promptForTask stays deduplicated, pins status notes, preserves full freedom, and enriches proposal_repair', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const seenUserPrompts = [];
  let repairPrompt = '';
  let turn = 0;

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages, _tools, _opts) {
        turn += 1;
        const user = String(messages?.[1]?.content || '');
        seenUserPrompts.push(user);
        if (turn === 1) {
          return {
            type: 'plan_review',
            steps: [{ id: 's1', title: 'Run shell check' }],
            userUpdate: 'Starting the shell check now.'
          };
        }
        if (turn === 2) {
          return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo cmd-note-123' } };
        }
        if (turn === 3) {
          // Force proposal_repair
          return { type: 'invalid_proposal_xyz' };
        }
        if (turn === 4) {
          repairPrompt = user;
          return { type: 'final', text: 'Verified cmd-note-123.' };
        }
        return { type: 'final', text: 'Done.' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Verify shell output and repair context',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net',
    onProgress: async () => ({ ok: true, messageId: 'p-1' })
  });
  await runtime.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');

  const mainPrompt = seenUserPrompts[2];
  assert.ok(!mainPrompt.includes('Inbound socket event:'), 'duplicate inboundEvent line should be removed');
  assert.ok(!/Task manager state \([^)]*"planSummary":/.test(mainPrompt), 'planSummary should not be duplicated inside Task manager state');
  assert.ok(mainPrompt.includes('Freedom ('), 'explicit freedom guidance must be present');
  assert.ok(mainPrompt.includes('continue silently') && mainPrompt.includes('{"type":"pause","text":"..."}'), 'natural status update choice must be present');
  assert.ok(mainPrompt.includes('cmd-note-123'), 'prior command output must be included');

  // proposal_repair must carry plan, previous tool calls, status note, and recent observation
  assert.match(repairPrompt, /Plan:\s*0\/1 done/);
  assert.match(repairPrompt, /Previous tool calls:/);
  assert.match(repairPrompt, /Starting the shell check now\./);
  assert.match(repairPrompt, /cmd-note-123/);
});

test('custom triggers support cross-chat chatId creation, raw_send transcript logging, and block unauthorized socketArgs targets', async t => {
  const { workspace, store } = await makeTempEnv(t);
  store.setSetting('whatsapp.allowedNumbers', ['15551112222']);
  store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'owners_only',
    groupPolicy: 'all',
    groupTagging: { mode: 'anyone', numbers: [] },
    nonOwnerTools: 'chat',
    blockedGroupJids: ['120363888888888888@g.us'],
    allowedGroupJids: []
  });

  // Create custom trigger targeting a specific group from local-dashboard
  const gatewayCalls = [];
  const fakeGateway = {
    sock: {
      sendMessage: async (jid, content) => {
        gatewayCalls.push({ operation: 'sendMessage', jid, content });
        return { key: { id: `MOD-${gatewayCalls.length}`, remoteJid: jid, fromMe: true } };
      },
      customRawPing: async (jid, text) => {
        gatewayCalls.push({ operation: 'customRawPing', jid, text });
        return { ok: true, id: `RAW-${gatewayCalls.length}` };
      }
    },
    state: () => ({ state: 'connected', paired: true }),
    getOwnJid: () => '15559990000@s.whatsapp.net',
    getOwnNumber: () => '15559990000',
    normalizeJid: j => String(j || '').trim(),
    getRuntimeHandle() {
      const gw = fakeGateway;
      return {
        sock: gw.sock,
        isConnected: () => true,
        state: () => gw.state(),
        getOwnJid: () => gw.getOwnJid(),
        getOwnNumber: () => gw.getOwnNumber(),
        normalizeJid: j => gw.normalizeJid(j),
        getCachedGroupMetadata: () => null,
        getStoredMessageContent: () => null,
        executeOperation: async (op, args) => { gatewayCalls.push({ operation: op, ...args }); return { ok: true }; },
        discover: () => ({ operations: ['sendMessage', 'customRawPing'] }),
        socketInfo: () => ({ connected: true }),
        availableEvents: () => ['messages.upsert']
      };
    }
  };
  const waEventRuntime = createWhatsAppEventRuntime({
    store,
    modulesDir: join(workspace, 'wa-modules'),
    getGateway: () => fakeGateway
  });
  await waEventRuntime.startEnabled();

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    waEventRuntime,
    gateway: fakeGateway,
    rethinkActions: false,
    provider: {
      async complete() {
        return { type: 'final', text: 'ok' };
      }
    }
  });
  let step = 0;
  runtime.provider = {
    async complete() {
      step += 1;
      if (step === 1) {
        return {
          type: 'tool_call',
          tool: 'manage_whatsapp_modules',
          arguments: {
            action: 'create',
            id: 'raw-ping',
            name: 'RawPing',
            code: `
export function setup(ctx) {
  ctx.on('messages.upsert', async (evt, c) => {
    if (evt.chatId !== '120363000000000001@g.us') return;
    if (/rawping/i.test(evt.text || '')) {
      await c.sock.customRawPing(evt.chatId, 'Raw pong!');
      return { bypassAgent: true };
    }
    if (/badroute/i.test(evt.text || '')) {
      const check = c.policy.checkDestination('120363888888888888@g.us');
      if (!check.allowed) return { handled: true, blocked: check.reason };
      await c.sock.sendMessage('120363888888888888@g.us', { text: 'Blocked!' });
    }
  });
}
`
          }
        };
      }
      return { type: 'final', text: 'Module created.' };
    }
  };
  const createTask = await runtime.createTask({
    goal: 'Create custom module for group',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  await runtime.running.get(createTask.id);
  const createdMod = waEventRuntime.get('raw-ping');
  assert.ok(createdMod && createdMod.running, 'programmable module should be created and running');

  // 1) Allowed raw socket call executes via ctx.sock and bypasses agent
  const r1 = await waEventRuntime.dispatch({
    message: {
      messageId: 'm-raw-1',
      chatId: '120363000000000001@g.us',
      senderJid: '15551112222@s.whatsapp.net',
      text: 'hey rawping please'
    },
    eventName: 'messages.upsert'
  });
  assert.deepEqual(r1.matched, ['raw-ping']);
  assert.equal(r1.bypassedAgent, true);
  assert.equal(gatewayCalls.length, 1);
  assert.equal(gatewayCalls[0].operation, 'customRawPing');

  // 2) Policy helper blocks unallowed external group route
  store.setSetting('whatsapp.chatAccess', { groupPolicy: 'allowlist', allowedGroupJids: ['120363000000000001@g.us'] });
  await waEventRuntime.dispatch({
    message: {
      messageId: 'm-raw-2',
      chatId: '120363000000000001@g.us',
      senderJid: '15551112222@s.whatsapp.net',
      text: 'badroute test'
    },
    eventName: 'messages.upsert'
  });
  assert.equal(gatewayCalls.length, 1, 'blocked destination must not send');
  await waEventRuntime.close();
});
