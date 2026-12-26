import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OpenAIProvider, toolsFor, validateProposal } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { executeStandaloneBotTool } from '../apps/server/lib/standalone-tools.mjs';

test('group_participants and group_update normalize action aliases, participant shapes, and socketArgs', () => {
  const ownerTools = toolsFor('owner');
  const groupJid = '120363025246125486@g.us';

  const viaActionKick = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    arguments: {
      operation: 'group_participants',
      groupJid,
      action: 'kick',
      participant: '15551234567'
    }
  }, 't1', 's1', ownerTools);
  assert.equal(viaActionKick.arguments.operation, 'group_participants');
  assert.equal(viaActionKick.arguments.jid, groupJid);
  assert.equal(viaActionKick.arguments.participantAction, 'remove');
  assert.deepEqual(viaActionKick.arguments.participants, ['15551234567']);

  const viaSubActionPromote = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    arguments: {
      operation: 'group_participants',
      jid: groupJid,
      subAction: 'make_admin',
      members: [{ jid: '15551230001@s.whatsapp.net' }, '15551230002']
    }
  }, 't1', 's2', ownerTools);
  assert.equal(viaSubActionPromote.arguments.participantAction, 'promote');
  assert.deepEqual(viaSubActionPromote.arguments.participants, ['15551230001@s.whatsapp.net', '15551230002']);

  const viaSocketArgs = validateProposal({
    type: 'tool_call',
    tool: 'groupParticipantsUpdate',
    arguments: {
      socketArgs: [groupJid, ['15559998888@s.whatsapp.net'], 'add']
    }
  }, 't1', 's3', ownerTools);
  assert.equal(viaSocketArgs.tool, 'whatsapp_operation');
  assert.equal(viaSocketArgs.arguments.operation, 'group_participants');
  assert.equal(viaSocketArgs.arguments.jid, groupJid);
  assert.equal(viaSocketArgs.arguments.participantAction, 'add');
  assert.deepEqual(viaSocketArgs.arguments.participants, ['15559998888@s.whatsapp.net']);

  const viaDirectAlias = validateProposal({
    type: 'tool_call',
    tool: 'add_participants',
    arguments: {
      jid: groupJid,
      user: '15557776666@s.whatsapp.net'
    }
  }, 't1', 's4', ownerTools);
  assert.equal(viaDirectAlias.tool, 'whatsapp_operation');
  assert.equal(viaDirectAlias.arguments.operation, 'group_participants');
  assert.equal(viaDirectAlias.arguments.participantAction, 'add');
  assert.deepEqual(viaDirectAlias.arguments.participants, ['15557776666@s.whatsapp.net']);

  const viaDemoteDirect = validateProposal({
    type: 'tool_call',
    tool: 'demote_participant',
    arguments: { jid: groupJid, numbers: ['15554443333'] }
  }, 't1', 's5', ownerTools);
  assert.equal(viaDemoteDirect.arguments.participantAction, 'demote');

  const inferredGroupSetting = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    arguments: {
      operation: 'group_update',
      jid: groupJid,
      setting: 'announce'
    }
  }, 't1', 's6', ownerTools);
  assert.equal(inferredGroupSetting.arguments.groupAction, 'setting');
  assert.equal(inferredGroupSetting.arguments.setting, 'announcement');

  const subjectSocketArgs = validateProposal({
    type: 'tool_call',
    tool: 'groupUpdateSubject',
    arguments: {
      socketArgs: [groupJid, 'Project Launch']
    }
  }, 't1', 's7', ownerTools);
  assert.equal(subjectSocketArgs.arguments.operation, 'group_update');
  assert.equal(subjectSocketArgs.arguments.groupAction, 'subject');
  assert.equal(subjectSocketArgs.arguments.subject, 'Project Launch');

  assert.throws(
    () => validateProposal({
      type: 'tool_call',
      tool: 'whatsapp_operation',
      arguments: { operation: 'group_participants', jid: groupJid, participantAction: 'bogus_action', numbers: ['1555'] }
    }, 't1', 's8', ownerTools),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
});

test('validateProposal supports flat top-level tool calls, payload wrappers, and userUpdate on keyed calls while keeping strict rejections', () => {
  const ownerTools = toolsFor('owner');
  const participantTools = toolsFor('participant', { nonOwnerTools: 'chat' });

  const flatRead = validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    path: 'README.md'
  }, 't2', 's1', ownerTools);
  assert.equal(flatRead.tool, 'read_file');
  assert.deepEqual(flatRead.arguments, { path: 'README.md' });

  const flatAccess = validateProposal({
    type: 'tool_call',
    tool: 'manage_chat_access',
    action: 'set_chat_policy',
    chatJid: '120363025246125486@g.us',
    dmPolicy: 'owners_only'
  }, 't2', 's2', ownerTools);
  assert.equal(flatAccess.tool, 'manage_chat_access');
  assert.equal(flatAccess.arguments.action, 'set_chat_policy');
  assert.equal(flatAccess.arguments.chatJid, '120363025246125486@g.us');

  const flatWa = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    operation: 'group_participants',
    jid: '120363025246125486@g.us',
    action: 'add',
    participant: '15551234567@s.whatsapp.net'
  }, 't2', 's3', ownerTools);
  assert.equal(flatWa.tool, 'whatsapp_operation');
  assert.equal(flatWa.arguments.participantAction, 'add');
  assert.deepEqual(flatWa.arguments.participants, ['15551234567@s.whatsapp.net']);

  const payloadWrap = validateProposal({
    type: 'tool_call',
    tool: 'manage_sandbox',
    payload: { id: 'sb-1', action: 'exec', cmd: 'pwd' }
  }, 't2', 's4', ownerTools);
  assert.equal(payloadWrap.tool, 'manage_sandbox');
  assert.equal(payloadWrap.arguments.envId, 'sb-1');
  assert.equal(payloadWrap.arguments.action, 'exec');
  assert.equal(payloadWrap.arguments.command, 'pwd');

  const keyedWithUserUpdate = validateProposal({
    read_file: { path: 'README.md' },
    userUpdate: 'Checking README first.'
  }, 't2', 's5', ownerTools);
  assert.equal(keyedWithUserUpdate.tool, 'read_file');
  assert.equal(keyedWithUserUpdate.arguments.path, 'README.md');
  assert.equal(keyedWithUserUpdate.userUpdate, 'Checking README first.');

  // Existing guardrails must remain enforced
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'shell', arguments: {} }, 't2', 's6', ownerTools),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'read_file', path: 'README.md' }, 't2', 's7', participantTools),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
});

test('live Baileys capabilities resolve 0-arg raw methods directly and preserve pairing blocks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-live-wa-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const sockCalls = [];
  const gateway = new BaileysAdapter({
    home: dir,
    logger: { info() {}, warn() {}, error() {} }
  });
  gateway.status = 'paired';
  gateway.sock = {
    user: { id: '15550000000:1@s.whatsapp.net' },
    async fetchBlocklist() {
      sockCalls.push(['fetchBlocklist']);
      return ['15559990001@s.whatsapp.net'];
    },
    async customLiveZeroArg() {
      sockCalls.push(['customLiveZeroArg']);
      return { ok: true, mode: 'live' };
    },
    async groupParticipantsUpdate(jid, participants, action) {
      sockCalls.push(['groupParticipantsUpdate', jid, participants, action]);
      return participants.map(p => ({ jid: `${p}@s.whatsapp.net`, status: '200' }));
    },
    async logout() {}
  };

  const liveCaps = new Set(gateway.capabilities());
  const ownerTools = toolsFor('owner');

  const directLive = validateProposal(
    { type: 'tool_call', tool: 'customLiveZeroArg', arguments: {} },
    't3',
    's1',
    ownerTools,
    { liveWhatsappCapabilities: liveCaps }
  );
  assert.equal(directLive.tool, 'whatsapp_operation');
  assert.equal(directLive.arguments.operation, 'customLiveZeroArg');

  const prefixedLive = validateProposal(
    { type: 'tool_call', tool: 'baileys.fetchBlocklist', arguments: {} },
    't3',
    's2',
    ownerTools,
    { liveWhatsappCapabilities: liveCaps }
  );
  assert.equal(prefixedLive.tool, 'whatsapp_operation');
  assert.equal(prefixedLive.arguments.operation, 'fetchBlocklist');

  const liveRes = await gateway.executeOperation({ operation: 'customLiveZeroArg' });
  assert.deepEqual(liveRes, { ok: true, mode: 'live' });
  assert.deepEqual(sockCalls.at(-1), ['customLiveZeroArg']);

  const gpRes = await gateway.executeOperation({
    operation: 'group_participants',
    groupJid: '120363025246125486@g.us',
    participant: '15551234567',
    participantAction: 'remove'
  });
  assert.equal(gpRes[0].status, '200');
  assert.deepEqual(sockCalls.at(-1), ['groupParticipantsUpdate', '120363025246125486@g.us', ['15551234567'], 'remove']);

  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'logout', arguments: {} }, 't3', 's3', ownerTools, { liveWhatsappCapabilities: liveCaps }),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'inventedOp', arguments: {} }, 't3', 's4', ownerTools, { liveWhatsappCapabilities: liveCaps }),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
});

test('OpenAIProvider supports Gemini parallel/SSE functionCalls and paired progress tool_calls without loosening malformed checks', async () => {
  const geminiParallel = new OpenAIProvider({
    settings: { provider: 'custom', model: 'gemini-2.5-flash', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test-key' },
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{
        content: {
          role: 'model',
          parts: [
            { functionCall: { name: 'list_files', args: { path: '.' } } },
            { functionCall: { name: 'read_file', args: { path: 'README.md' } } }
          ]
        }
      }]
    }), { status: 200 })
  });
  const gemOut = await geminiParallel.complete([{ role: 'user', content: 'inspect' }], []);
  assert.equal(gemOut.type, 'tool_calls');
  assert.equal(gemOut.calls.length, 2);
  assert.equal(gemOut.calls[0].tool, 'list_files');
  assert.equal(gemOut.calls[1].tool, 'read_file');

  const geminiSse = new OpenAIProvider({
    settings: { provider: 'custom', model: 'gemini-2.5-flash', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test-key' },
    fetchImpl: async () => new Response(
      'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"read_file","args":{"path":"package.json"}}}]}}]}\n\n' +
      'data: {"candidates":[{"finishReason":"STOP"}]}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
  });
  const gemSseOut = await geminiSse.complete([{ role: 'user', content: 'read pkg' }], [], { stream: true });
  assert.equal(gemSseOut.type, 'tool_call');
  assert.equal(gemSseOut.tool, 'read_file');
  assert.deepEqual(gemSseOut.arguments, { path: 'package.json' });

  const pairedProgressProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'paired-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test-key' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{
        message: {
          tool_calls: [
            { function: { name: 'progress', arguments: '{"text":"Checking README now."}' } },
            { function: { name: 'read_file', arguments: '{"path":"README.md"}' } }
          ]
        }
      }]
    }), { status: 200 })
  });
  const pairedOut = await pairedProgressProvider.complete([{ role: 'user', content: 'check' }], []);
  assert.equal(pairedOut.type, 'tool_call');
  assert.equal(pairedOut.tool, 'read_file');
  assert.equal(pairedOut.userUpdate, 'Checking README now.');
});

test('executeStandaloneBotTool resolves tool/WhatsApp aliases while preserving role and trigger limits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'emma-standalone-audit-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(join(home, 'data'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'note.txt'), 'hello-standalone');
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'all', channelPolicy: 'all', nonOwnerTools: 'owners_only' });
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const gpCalls = [];
  const gateway = {
    async executeOperation(opArgs) {
      gpCalls.push(opArgs);
      return [{ status: '200' }];
    }
  };
  const ownerCtx = { workspace, store, taskId: 'st-1', actorId: 'local-owner', actorRole: 'owner', gateway };

  const readAlias = await executeStandaloneBotTool('read', { file_path: 'note.txt' }, ownerCtx);
  assert.match(readAlias.content, /hello-standalone/);

  await executeStandaloneBotTool('kick_participant', {
    jid: '120363025246125486@g.us',
    participant: '15551112222'
  }, ownerCtx);
  assert.equal(gpCalls.length, 1);
  assert.equal(gpCalls[0].operation, 'group_participants');
  assert.equal(gpCalls[0].participantAction, 'remove');
  assert.deepEqual(gpCalls[0].participants, ['15551112222']);

  await assert.rejects(
    executeStandaloneBotTool('read', { path: 'note.txt' }, { ...ownerCtx, actorRole: 'participant' }),
    err => err.code === 'ACCESS_DENIED'
  );
  await assert.rejects(
    executeStandaloneBotTool('bash', { command: 'echo no' }, { ...ownerCtx, triggerMode: true }),
    err => err.code === 'CAPABILITY_UNSUPPORTED'
  );
});
