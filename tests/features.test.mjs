import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { formatPrettyLog, createLogger, installSignalLogFilter } from '../apps/server/lib/logger.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';
import { ChatSelector, isAccessPolicyRequest, isOwnerChatPolicyInstruction } from '../apps/agent/chat-selector.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { AgentRuntime, OpenAIProvider, validateProposal, executeTool } from '../apps/agent/engine.mjs';
import { createApp } from '../apps/server/server.mjs';
import { triggerMatches, normalizeTriggerEvent } from '../apps/server/lib/whatsapp-triggers.mjs';

test('WhatsApp triggers match text, media, exact events, and remain durable/idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-trigger-features-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await new Store(join(dir, 'emma.sqlite')).open();
  t.after(() => store.close());
  const trigger = store.createWhatsAppTrigger({ ownerActorId: 'whatsapp:15550001111', conversationId: '120@g.us', name: 'links', eventType: 'messages.upsert', conditions: [{ path: 'text', regex: 'https?://' }, { path: 'mediaKind', equals: 'text' }], actions: [{ type: 'operation', operation: 'delete_message', messageId: '{{messageId}}' }] });
  const event = normalizeTriggerEvent({ message: { messageId: 'm1', chatId: '120@g.us', senderJid: '15550002222@s.whatsapp.net', text: 'see https://example.com', meta: { mediaKind: 'text' } } });
  assert.equal(event.chatType, 'group');
  assert.equal(event.isGroup, true);
  assert.equal(event.isDm, false);
  assert.equal(event.actorNumber, '15550002222');
  assert.equal(triggerMatches(trigger, event), true);
  assert.equal(triggerMatches(trigger, { ...event, text: 'hello' }), false);
  assert.equal(store.claimWhatsAppTriggerEvent(trigger.id, 'm1'), true);
  assert.equal(store.claimWhatsAppTriggerEvent(trigger.id, 'm1'), false);
  assert.equal(store.getWhatsAppTrigger(trigger.id).scope, 'chat');
  assert.equal(store.getWhatsAppTrigger(trigger.id).actions[0].operation, 'delete_message');

  // Global triggers + negation predicates + manage_whatsapp_triggers scopes
  const dmEvent = normalizeTriggerEvent({ message: { messageId: 'm2', chatId: '15550002222@s.whatsapp.net', senderJid: '15550002222@s.whatsapp.net', text: 'check https://good.org', meta: { mediaKind: 'text' } } });
  assert.equal(dmEvent.chatType, 'dm');
  assert.equal(dmEvent.isDm, true);

  const globalRule = store.createWhatsAppTrigger({
    ownerActorId: 'local-owner',
    scope: 'global',
    name: 'group-antilink',
    eventType: 'messages.upsert',
    conditions: [
      { path: 'isGroup', equals: true },
      { path: 'chatId', notIn: ['999@g.us'] },
      { path: 'text', notContains: 'allowed.example' }
    ],
    actions: [{ type: 'operation', operation: 'delete_message', messageId: '{{messageId}}' }]
  });
  assert.equal(globalRule.scope, 'global');
  assert.equal(globalRule.conversationId, '*');
  assert.equal(triggerMatches(globalRule, event), true);
  assert.equal(triggerMatches(globalRule, dmEvent), false);
  assert.equal(triggerMatches(globalRule, { ...event, chatId: '999@g.us' }), false);
  assert.equal(triggerMatches(globalRule, { ...event, text: 'see https://allowed.example/docs' }), false);

  assert.equal(store.listWhatsAppTriggers({ conversationId: '120@g.us' }).length, 1);
  assert.equal(store.listWhatsAppTriggers({ conversationId: '120@g.us', includeGlobal: true }).length, 2);
  assert.equal(store.listWhatsAppTriggers({ conversationId: '456@g.us', includeGlobal: true }).length, 1);

  const dashboardCtx = { workspace: dir, store, actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' };
  const createdGlobal = await executeTool('manage_whatsapp_triggers', {
    action: 'create',
    name: 'global-links',
    preset: 'antilink',
    conditions: [{ path: 'isGroup', equals: true }]
  }, dashboardCtx);
  assert.equal(createdGlobal.scope, 'global');
  assert.equal(createdGlobal.conversationId, '*');
  assert.equal(createdGlobal.conditions.length, 2);

  const groupCtx = { workspace: dir, store, actorId: 'whatsapp:15550001111', actorRole: 'owner', conversationId: '777@g.us' };
  const createdChat = await executeTool('manage_whatsapp_triggers', {
    action: 'create',
    name: 'global-links',
    eventType: 'messages.upsert',
    actions: [{ type: 'send_text', text: 'Local hi' }]
  }, groupCtx);
  assert.equal(createdChat.scope, 'chat');
  assert.equal(createdChat.conversationId, '777@g.us');

  const combinedList = await executeTool('manage_whatsapp_triggers', { action: 'list' }, groupCtx);
  assert.equal(combinedList.triggers.some(t => t.scope === 'chat' && t.conversationId === '777@g.us'), true);
  assert.equal(combinedList.triggers.some(t => t.scope === 'global' && t.name === 'global-links'), true);

  const globalOnly = await executeTool('manage_whatsapp_triggers', { action: 'list', scope: 'global' }, groupCtx);
  assert.equal(globalOnly.triggers.every(t => t.scope === 'global'), true);

  await assert.rejects(
    executeTool('manage_whatsapp_triggers', { action: 'create', scope: 'global', name: 'unauth', actions: [] }, { ...groupCtx, actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );

  const disabled = await executeTool('manage_whatsapp_triggers', { action: 'disable', scope: 'global', name: 'global-links' }, groupCtx);
  assert.equal(disabled.enabled, false);
  const deleted = await executeTool('manage_whatsapp_triggers', { action: 'delete', scope: 'global', name: 'global-links' }, dashboardCtx);
  assert.equal(deleted.deleted, true);
});

test('owner-defined group tagger allowlists are recognized as access-policy changes', () => {
  const instruction = 'Only owners and +15557770000 can trigger EMMA by tag in this group.';
  assert.equal(isOwnerChatPolicyInstruction(instruction), true);
  assert.equal(isAccessPolicyRequest(instruction), true);
});

test('pretty logger formats colored ASCII tree, redacts secrets, and suppresses raw SessionEntry noise', () => {
  const formatted = formatPrettyLog({
    level: 'info',
    tag: 'WA_IN',
    title: 'Inbound WhatsApp message',
    fields: { chat: 'Design Team', secret: 'Bearer sk-proj-supersecretvalue1234567890' },
    body: 'api_key=sk-ant-secretvalue123456',
    color: true,
    timestamp: new Date('2026-12-03T12:00:00.123Z')
  });
  assert.match(formatted, /\x1b\[/);
  assert.match(formatted, /\[WA IN\s+\]/);
  assert.match(formatted, /├─/);
  assert.match(formatted, /└─/);
  assert.doesNotMatch(formatted, /supersecretvalue|secretvalue123456/);

  const stream = new PassThrough();
  let output = '';
  stream.on('data', chunk => { output += chunk.toString('utf8'); });
  const logger = createLogger({ level: 'debug', stream, colors: false });
  const baileysLog = logger.asBaileysLogger();
  baileysLog.debug({ SessionEntry: { _chains: {} } }, 'Closing session: SessionEntry ephemeralKeyPair');
  baileysLog.warn({ statusCode: 408 }, 'Temporary socket timeout');
  assert.doesNotMatch(output, /ephemeralKeyPair/);
  assert.match(output, /\[GATEWAY\] Temporary socket timeout/);

  // Console SessionEntry noise is suppressed without crashing
  installSignalLogFilter(logger);
  const before = output.length;
  console.info('Closing session:', { _chains: {}, currentRatchet: {} });
  assert.equal(output.length >= before, true);
  assert.match(output, /\[SIGNAL \]/);
});

test('store manages controlled memory pruning, reading priorities, unread counts, and message IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-store-features-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(() => store.close());

  store.saveMemory('local-owner', 'rule.tone', 'Always stay sharp and sassy.', { kind: 'rule', importance: 5, pinned: true });
  store.saveMemory('local-owner', 'pref.lang', 'Prefer TypeScript over plain JS.', { kind: 'preference', importance: 4, pinned: false });
  store.saveMemory('local-owner', 'fact.critical', 'Production runs on port 3000.', { kind: 'fact', importance: 5, pinned: false });
  for (let i = 0; i < 30; i += 1) {
    store.saveMemory('local-owner', `noise.${i}`, `Temporary chatter note #${i} that is low priority`, { kind: 'fact', importance: 2, pinned: false });
  }
  const pruned = store.pruneMemories('local-owner', { maxUnpinned: 20 });
  assert.equal(pruned, 10);
  const remaining = store.memoryRows('local-owner');
  assert.equal(remaining.some(m => m.key === 'rule.tone'), true);
  assert.equal(remaining.some(m => m.key === 'pref.lang'), true);
  assert.equal(remaining.some(m => m.key === 'fact.critical'), true);
  assert.equal(remaining.length, 23);

  store.setChatPriority('120363025246125486@g.us', { priority: 'high', reason: 'Active sprint alerts', incrementUnread: true });
  store.setChatPriority('120363025246125486@g.us', { incrementUnread: true });
  let prio = store.getChatPriority('120363025246125486@g.us');
  assert.equal(prio.priority, 'high');
  assert.equal(prio.unreadCount, 2);
  store.setChatPriority('120363025246125486@g.us', { markRead: true });
  prio = store.getChatPriority('120363025246125486@g.us');
  assert.equal(prio.unreadCount, 0);
  assert.equal(store.listChatPriorities(10).length, 1);

  store.addConversationMessage({
    conversationId: '120363025246125486@g.us',
    senderId: '15557654321@s.whatsapp.net',
    senderName: 'Sam',
    content: 'Build 99 failed',
    messageId: 'MSG-QUOTE-99'
  });
  const history = store.listConversationMessages('120363025246125486@g.us');
  assert.equal(history[0].messageId, 'MSG-QUOTE-99');
});

test('ChatSelector defaults to adaptive screening and model triage cannot rewrite persisted chat priorities', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-selector-adaptive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(() => store.close());

  assert.equal(DEFAULT_CHAT_ACCESS.groupReadMode, 'adaptive');
  const screened = [];
  const agent = {
    async screenInboundMessage(payload) {
      screened.push(payload);
      if (payload.mediaKind === 'image') {
        return {
          shouldReply: false,
          decision: 'note_memory',
          memoryNote: { key: 'group.deploy_chart', content: 'Sam posted the Q4 latency screenshot', scope: 'chat', kind: 'fact', importance: 3 },
          readingPriority: { priority: 'high', reason: 'Tracking deploy metrics' }
        };
      }
      return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Ugh, hold on, checking it now~' };
    }
  };
  const selector = new ChatSelector({ store });
  const group = '120363025246125486@g.us';

  const mediaMsg = { messageId: 'm-img-1', chatId: group, senderJid: '15557654321@s.whatsapp.net', text: '' };
  Object.defineProperty(mediaMsg, 'meta', {
    value: { isMediaOnly: true, mediaKind: 'image', attachments: [{ kind: 'image', fileName: 'latency.png', mimetype: 'image/png', bytes: 42 }] },
    enumerable: false
  });
  const res1 = await selector.select({
    message: mediaMsg,
    transcriptContent: '[image]',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers: ['15551234567'],
    policy: {
      ...DEFAULT_CHAT_ACCESS,
      dmPolicy: 'all',
      groupPolicy: 'all',
      groupReadMode: 'tagged_only',
      chatOverrides: { [group]: { groupReadMode: 'continuous' } },
      customPolicies: { global: 'Keep it concise.', chats: { [group]: 'Use a warmer tone here.', '120363025246125487@g.us': 'Do not leak this other chat rule.' } }
    },
    agent,
    store
  });
  assert.equal(res1.engage, false);
  assert.equal(res1.reason, 'model_declined');
  assert.equal(res1.screening.decision, 'note_memory');
  assert.equal(screened.length, 1);
  assert.equal(screened[0].priority, 'ambient_adaptive');
  assert.equal(screened[0].attachments.length, 1);
  assert.equal(store.getChatPriority(group)?.priority, 'normal', 'a model suggestion cannot persistently change the owner-controlled reading priority');
  assert.equal(screened[0].chatSettings.groupReadMode, 'continuous');
  assert.deepEqual(screened[0].chatSettings.customPolicies, { global: 'Keep it concise.', chat: 'Use a warmer tone here.' });
  assert.equal(store.searchMemory('15557654321', 'latency', { conversationId: group, scope: 'chat' }).length, 1);

  const tagSelector = new ChatSelector({ store });
  const tagPolicy = {
    ...DEFAULT_CHAT_ACCESS,
    dmPolicy: 'all',
    groupPolicy: 'all',
    groupReadMode: 'tagged_only',
    groupTagging: { mode: 'allowlist', numbers: ['15557654321'] }
  };
  const taggedMessage = (id, number) => ({
    messageId: id,
    chatId: group,
    senderJid: `${number}@s.whatsapp.net`,
    text: '@EMMA help',
    meta: { mentionedSelf: true }
  });
  const excludedTag = await tagSelector.select({
    message: taggedMessage('unauthorized-tag', '15559999999'),
    transcriptContent: '@EMMA help', senderNumber: '15559999999', senderName: 'Other',
    ownerNumbers: ['15551234567'], policy: tagPolicy, agent, store
  });
  assert.equal(excludedTag.engage, false);
  assert.equal(excludedTag.reason, 'ambient_tagged_only');
  assert.equal(screened.length, 1, 'an unauthorized tag must not reach model screening in tagged_only mode');

  const allowedTag = await tagSelector.select({
    message: taggedMessage('allowed-tag', '15557654321'),
    transcriptContent: '@EMMA help', senderNumber: '15557654321', senderName: 'Sam',
    ownerNumbers: ['15551234567'], policy: tagPolicy, agent, store
  });
  assert.equal(allowedTag.isTagged, true);
  assert.equal(allowedTag.priority, 'tagged_group');

  const ownerTag = await tagSelector.select({
    message: taggedMessage('owner-tag', '15551234567'),
    transcriptContent: '@EMMA help', senderNumber: '15551234567', senderName: 'Owner',
    ownerNumbers: ['15551234567'], policy: { ...tagPolicy, groupTagging: { mode: 'owners_only', numbers: [] } }, agent, store
  });
  assert.equal(ownerTag.isTagged, true, 'configured owners always remain allowed even when not in the custom list');
});

test('BaileysAdapter downloads inbound attachments to EMMA_HOME and supports quoted replies with explicit @mentions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-baileys-media-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sock = Object.assign(new EventEmitter(), {
    ev: new EventEmitter(),
    user: { id: '15550000001:1@s.whatsapp.net' },
    sent: [],
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid, content, options = {}) => {
      sock.sent.push({ jid, content, options });
      return { key: { id: 'SENT-1', remoteJid: jid } };
    }
  });

  const inbound = [];
  const adapter = new BaileysAdapter({
    home: dir,
    socketFactory: () => sock,
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: '15550000001:1@s.whatsapp.net' } } }, saveCreds: async () => {} }),
    mediaDownloader: async (raw) => raw.key.id === 'MSG-IMG'
      ? Buffer.from([0x89, 0x50, 0x4e, 0x47])
      : Buffer.from('console.log("hello")\n', 'utf8'),
    onMessage: msg => inbound.push(msg)
  });

  await adapter.connect();
  sock.ev.emit('connection.update', { connection: 'open' });
  sock.ev.emit('groups.upsert', [{
    id: '120363025246125486@g.us',
    subject: 'Devs',
    participants: [{ id: '15557654321@s.whatsapp.net', admin: null }]
  }]);

  await adapter.handleMessages({
    type: 'notify',
    messages: [
      {
        key: { id: 'MSG-IMG', remoteJid: '120363025246125486@g.us', participant: '15557654321@s.whatsapp.net', fromMe: false },
        pushName: 'Sam',
        message: {
          imageMessage: { caption: 'Check this screenshot', mimetype: 'image/png', mediaKey: Buffer.from('k'), fileLength: 4 },
          extendedTextMessage: undefined
        }
      },
      {
        key: { id: 'MSG-DOC', remoteJid: '120363025246125486@g.us', participant: '15557654321@s.whatsapp.net', fromMe: false },
        pushName: 'Sam',
        message: {
          documentMessage: { fileName: 'snippet.js', mimetype: 'text/javascript', mediaKey: Buffer.from('k'), fileLength: 21 }
        }
      }
    ]
  });

  assert.equal(inbound.length, 2);
  assert.deepEqual(Object.keys(inbound[0]), ['messageId', 'chatId', 'senderJid', 'text', 'timestamp', 'rawType']);
  assert.equal(inbound[0].meta.attachments[0].downloaded, true);
  assert.equal(inbound[0].meta.attachments[0].base64, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'));
  assert.equal((await stat(inbound[0].meta.attachments[0].path)).mode & 0o777, 0o600);
  assert.equal(inbound[1].meta.attachments[0].textPreview, 'console.log("hello")\n');

  await adapter.sendText('120363025246125486@g.us', 'Fix your bug already~', {
    mentions: ['Sam'],
    quotedMessageId: 'MSG-IMG'
  });
  assert.equal(sock.sent.length, 1);
  assert.equal(sock.sent[0].content.text, '@15557654321 Fix your bug already~');
  assert.deepEqual(sock.sent[0].content.mentions, ['15557654321@s.whatsapp.net']);
  assert.equal(sock.sent[0].options.quoted.key.id, 'MSG-IMG');
});

test('OpenAIProvider formats multimodal attachments cleanly and falls back to text summary on HTTP 400', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const originalKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-key';
  t.after(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  });

  const bodies = [];
  let attempt = 0;
  globalThis.fetch = async (_url, init) => {
    attempt += 1;
    bodies.push(JSON.parse(init.body));
    if (attempt === 1) {
      return new Response(JSON.stringify({ error: { message: 'This model does not support image_url parts' } }), { status: 400 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"type":"final","text":"Got it, baka~"}' } }] }), { status: 200 });
  };

  const provider = new OpenAIProvider({ settings: { provider: 'openai', model: 'gpt-4o-mini', maxRetries: 0, requestTimeoutMs: 5000 } });
  const result = await provider.complete([
    { role: 'system', content: 'System' },
    {
      role: 'user',
      content: 'Look at this file',
      attachments: [
        { kind: 'image', fileName: 'pic.png', mimetype: 'image/png', bytes: 4, base64: 'AQID' },
        { kind: 'document', fileName: 'log.txt', mimetype: 'text/plain', bytes: 12, textPreview: 'ERROR line 9' }
      ]
    }
  ], []);

  assert.equal(result.type, 'final');
  assert.equal(Array.isArray(bodies[0].messages[1].content), true);
  assert.equal(bodies[0].messages[1].content[1].type, 'image_url');
  assert.equal(typeof bodies[1].messages[1].content, 'string');
  assert.match(bodies[1].messages[1].content, /Inbound attachment #1.*pic\.png/);
  assert.match(bodies[1].messages[1].content, /ERROR line 9/);
});

test('AgentRuntime supports quoted proposals, immediate task acks, progress updates, and whatsapp reading-priority tools', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-engine-features-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(() => store.close());

  const proposal = validateProposal({
    type: 'final',
    text: 'Look @Sam, here is the fix~',
    mentions: ['Sam'],
    quotedMessageId: 'QUOTE-42'
  }, 't1', 's1');
  assert.equal(proposal.quotedMessageId, 'QUOTE-42');
  assert.deepEqual(proposal.mentions, ['Sam']);

  store.addConversationMessage({
    conversationId: '120363025246125486@g.us',
    senderId: '15557654321@s.whatsapp.net',
    senderName: 'Sam',
    content: 'Need priority help',
    messageId: 'MSG-77'
  });
  const setPrioRes = await executeTool('whatsapp_operation', {
    operation: 'set_reading_priority',
    priority: 'high',
    reason: 'VIP bug report'
  }, { workspace: dir, store, taskId: 't1', actorId: 'local-owner', actorRole: 'owner', conversationId: '120363025246125486@g.us' });
  assert.equal(setPrioRes.chatPriority.priority, 'high');

  const histRes = await executeTool('whatsapp_operation', {
    operation: 'read_chat_history',
    limit: 5
  }, { workspace: dir, store, taskId: 't1', actorId: 'local-owner', actorRole: 'owner', conversationId: '120363025246125486@g.us' });
  assert.equal(histRes.messages[0].messageId, 'MSG-77');

  const priosRes = await executeTool('whatsapp_operation', {
    operation: 'get_reading_priorities'
  }, { workspace: dir, store, taskId: 't1', actorId: 'local-owner', actorRole: 'owner', conversationId: '120363025246125486@g.us' });
  assert.equal(priosRes.priorities.length, 1);

  const events = [];
  let step = 0;
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    provider: {
      complete: async (messages) => {
        // Task ack generation vs task loop
        if (messages[0].content.includes('ONE very short natural line saying')) {
          return { type: 'final', text: 'Ugh, fine—starting on that right now, twerp~' };
        }
        assert.match(messages[1].content, /feminine autonomous agent/i);
        assert.match(messages[1].content, /English-dub anime heroine voice/i);
        step += 1;
        if (step === 1) return { type: 'tool_call', tool: 'list_files', arguments: {} };
        if (step === 2) return { type: 'progress', text: 'Checking your messy files right now~' };
        return { type: 'final', text: 'All done, try not to break it again~', mentions: ['Sam'], quotedMessageId: 'MSG-77' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Check the folder',
    conversationId: '120363025246125486@g.us',
    triggerMessageId: 'MSG-77',
    autoTaskAck: true,
    onAck: async text => { events.push({ kind: 'ack', text }); },
    onProgress: async text => { events.push({ kind: 'progress', text }); }
  });
  await runtime.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(events[0].kind, 'ack');
  assert.match(events[0].text, /starting on that/);
  assert.equal(events[1].kind, 'progress');
  assert.deepEqual(runtime.getTaskReplyOptions(task.id), { mentions: ['Sam'], quotedMessageId: 'MSG-77' });
});

test('server delivers immediate task ack, quoted final reply with @mentions, and passes media-only group messages to model in adaptive mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-server-features-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sent = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    initialize: async () => {},
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    getChatParticipants: () => [{ id: '15557654321@s.whatsapp.net', user: '15557654321', name: 'Sam' }],
    sendTyping: async () => {},
    sendText: async (jid, text, options = {}) => { sent.push({ jid, text, options }); },
    receive: msg => adapter.onMessage(msg)
  };
  const screenedPayloads = [];
  const agentProvider = {
    complete: async (messages) => {
      if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
        const payload = JSON.parse(messages[1].content);
        screenedPayloads.push(payload);
        if (payload.mediaKind === 'image') {
          return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Hold on~ I see your image, checking it now!' };
        }
        return { shouldReply: false };
      }
      return {
        type: 'final',
        text: 'Okay @Sam, analyzed that screenshot—looks chaotic as expected~',
        mentions: ['Sam'],
        quotedMessageId: 'IMG-88'
      };
    }
  };
  const app = await createApp({ home: dir, agentRoot: dir, adapter, agentProvider, host: '127.0.0.1', port: 0 });
  await new Promise(resolveListen => app.server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => app.close());

  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const htmlRes = await fetch(baseUrl);
  const cookie = htmlRes.headers.get('set-cookie').split(';')[0];
  const allowRes = await fetch(`${baseUrl}/api/whatsapp/allowlist`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
    body: JSON.stringify({ numbers: ['15551234567'] })
  });
  assert.equal(allowRes.status, 200);

  const imgMsg = {
    messageId: 'IMG-88',
    senderJid: '15557654321@s.whatsapp.net',
    chatId: '120363025246125486@g.us',
    text: ''
  };
  Object.defineProperty(imgMsg, 'meta', {
    value: {
      pushName: 'Sam',
      isMediaOnly: true,
      mediaKind: 'image',
      attachments: [{ kind: 'image', fileName: 'chart.png', mimetype: 'image/png', bytes: 120, base64: 'AQID', downloaded: true }]
    },
    enumerable: false
  });
  await adapter.receive(imgMsg);

  assert.equal(screenedPayloads.length, 1);
  assert.equal(screenedPayloads[0].attachments.length, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, 'Hold on~ I see your image, checking it now!');
  assert.equal(sent[0].options.quotedMessageId, 'IMG-88');
  assert.match(sent[1].text, /\bSam\b/);
  assert.doesNotMatch(sent[1].text, /@Sam/);
  assert.deepEqual(sent[1].options.mentions || [], []);
  assert.equal(sent[1].options.quotedMessageId, 'IMG-88');
});

test('raw Baileys socket access is unrestricted except for pairing and connection-lifecycle methods across discovery, proposal, execution, and gateway boundaries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-raw-socket-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(() => store.close());

  const outboundEvents = [];
  const wsEmitter = Object.assign(new EventEmitter(), { close: () => { throw new Error('ws.close should never be called'); } });
  const sock = Object.assign(new EventEmitter(), {
    ev: new EventEmitter(),
    ws: wsEmitter,
    authState: { creds: { me: { id: '15550000001@s.whatsapp.net' } } },
    saveCreds: async () => { throw new Error('saveCreds should never be called'); },
    sent: [],
    logout: async () => { throw new Error('logout should never be called'); },
    end: () => { throw new Error('end should never be called'); },
    connect: async () => { throw new Error('connect should never be called'); },
    reconnect: async () => { throw new Error('reconnect should never be called'); },
    disconnect: async () => { throw new Error('disconnect should never be called'); },
    shutdown: async () => { throw new Error('shutdown should never be called'); },
    requestPairingCode: async () => '9999-9999',
    fetchQRCode: async () => 'qr-secret',
    requestRegistrationCode: async () => ({ code: '123456' }),
    register: async () => ({ ok: false }),
    sendNode: async node => ({ ack: true, tag: node?.tag || 'none', isBuffer: Buffer.isBuffer(node?.payload) }),
    query: async (stanza, timeoutMs) => ({ tag: 'result', stanza, timeoutMs: timeoutMs ?? null }),
    sendRawMessage: async (jid, bytes, useAck) => ({ jid, byteLength: bytes.length, useAck }),
    assertSessions: async (jids, force) => ({ asserted: jids, force }),
    uploadPreKeys: async count => ({ uploaded: count ?? 30 }),
    C2582: async arg => ({ ok: true, arg }),
    signalRepository: {
      encryptMessage: async ({ jid, data }) => ({ jid, encryptedBytes: Buffer.isBuffer(data) ? data.length : 0 })
    },
    sendMessage: async (jid, content) => ({ key: { id: 'SAFE-1', remoteJid: jid }, content }),
    chatModify: async (mod, jid) => ({ ok: true, mod, jid }),
    groupCreate: async (subject, participants) => ({ id: 'newgroup@g.us', subject, participants }),
    newsletterMetadata: async (type, key) => ({ id: key, type })
  });
  const adapter = new BaileysAdapter({
    home: dir,
    socketFactory: () => sock,
    onEvent: event => {
      if (event?.direction === 'outbound') outboundEvents.push(event);
    },
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: '15550000001@s.whatsapp.net' } }, keys: {} }, saveCreds: async () => {} })
  });
  await adapter.connect();
  adapter.status = 'paired';

  const caps = adapter.capabilities();
  const pairingAndLifecycleBlocked = [
    'logout',
    'end',
    'connect',
    'reconnect',
    'disconnect',
    'shutdown',
    'requestPairingCode',
    'fetchQRCode',
    'requestRegistrationCode',
    'register',
    'ws',
    'ev',
    'authState',
    'saveCreds'
  ];
  for (const blocked of pairingAndLifecycleBlocked) {
    assert.equal(caps.includes(blocked), false, `pairing/connection item ${blocked} must not be advertised`);
    await assert.rejects(
      adapter.executeOperation({ operation: blocked, socketArgs: [] }),
      { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
    );
  }
  for (const nestedOrCaseBlocked of ['RequestPairingCode', 'LOGOUT', 'ws.close', 'authState.creds', '__proto__', 'constructor']) {
    await assert.rejects(
      adapter.executeOperation({ operation: nestedOrCaseBlocked, socketArgs: [] }),
      { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
    );
  }

  for (const allowed of [
    'sendMessage',
    'chatModify',
    'groupCreate',
    'newsletterMetadata',
    'sendNode',
    'query',
    'sendRawMessage',
    'assertSessions',
    'uploadPreKeys',
    'C2582',
    'signalRepository.encryptMessage',
    'read_chat_history',
    'set_reading_priority',
    'get_reading_priorities',
    'send_text',
    'discover'
  ]) {
    assert.equal(caps.includes(allowed), true, `raw/convenience method ${allowed} must be advertised`);
  }

  // Raw Baileys methods (including custom, nested, Buffer, and boolean args) execute end-to-end
  const createdGroup = await adapter.executeOperation({ operation: 'groupCreate', socketArgs: ['My Team', ['15551234567@s.whatsapp.net']] });
  assert.equal(createdGroup.id, 'newgroup@g.us');

  const nodeRes = await adapter.executeOperation({
    operation: 'sendNode',
    socketArgs: [JSON.stringify({ tag: 'iq', payload: { type: 'Buffer', data: [1, 2, 3, 4] } })]
  });
  assert.deepEqual(nodeRes, { ack: true, tag: 'iq', isBuffer: true });
  assert.equal(outboundEvents.some(event => event.event === 'outbound.socket_call' && event.socketEvent === 'sendNode'), true);

  const queryRes = await adapter.executeOperation({
    operation: 'query',
    socketArgs: [JSON.stringify({ tag: 'iq', attrs: { type: 'get' } }), '5000']
  });
  assert.equal(queryRes.tag, 'result');
  assert.equal(queryRes.timeoutMs, '5000');

  const rawMsgRes = await adapter.executeOperation({
    operation: 'sendRawMessage',
    socketArgs: ['15551234567@s.whatsapp.net', JSON.stringify({ type: 'Buffer', data: [9, 8, 7] }), 'true']
  });
  assert.deepEqual(rawMsgRes, { jid: '15551234567@s.whatsapp.net', byteLength: 3, useAck: true });

  const signalRes = await adapter.executeOperation({
    operation: 'signalRepository.encryptMessage',
    socketArgs: [JSON.stringify({ jid: '15551234567@s.whatsapp.net', data: { type: 'Buffer', data: [65, 66] } })]
  });
  assert.deepEqual(signalRes, { jid: '15551234567@s.whatsapp.net', encryptedBytes: 2 });

  const customRes = await adapter.executeOperation({ operation: 'C2582', socketArgs: ['ping'] });
  assert.deepEqual(customRes, { ok: true, arg: 'ping' });

  const liveCapsSet = new Set(caps);
  // validateProposal allows raw socket methods while still rejecting invented unavailable ops, pairing/connection ops, and invalid enums
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'ban_user', jid: '123@s.whatsapp.net' } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet }),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'logout' } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet }),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'requestPairingCode', socketArgs: ['15551234567'] } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet }),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'ws.close' } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet }),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'communityCreate', socketArgs: ['X', 'Y'] } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet }),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'diagnose', arguments: { scope: 'invented_scope' } }, 't', 's'),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'repair', arguments: { action: 'wipe_db' } }, 't', 's'),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
  );

  // Valid operations, raw socket methods, dotted paths, and aliases normalize strictly
  const validGroupUpdate = validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'group_update', jid: 'g@g.us', groupAction: 'settings', setting: 'announcement' } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet });
  assert.equal(validGroupUpdate.arguments.groupAction, 'setting');
  const validRawNode = validateProposal({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'sendNode', socketArgs: ['{"tag":"iq"}'] } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet });
  assert.equal(validRawNode.arguments.operation, 'sendNode');
  const validPrefixedRaw = validateProposal({ type: 'tool_call', tool: 'whatsapp_operation.signalRepository.encryptMessage', arguments: { socketArgs: ['{"jid":"1@s.whatsapp.net"}'] } }, 't', 's', undefined, { liveWhatsappCapabilities: liveCapsSet });
  assert.equal(validPrefixedRaw.tool, 'whatsapp_operation');
  assert.equal(validPrefixedRaw.arguments.operation, 'signalRepository.encryptMessage');

  // Non-owners have autonomy inside EMMA's workspace, while WhatsApp remains restricted.
  await writeFile(join(dir, 'README.md'), 'inside workspace');
  assert.deepEqual(
    await executeTool('read_file', { path: 'README.md' }, { workspace: dir, store, taskId: 't-role', actorId: 'whatsapp:15559990000', actorRole: 'participant', conversationId: '15559990000@s.whatsapp.net' }),
    { path: 'README.md', content: 'inside workspace' }
  );
  assert.deepEqual(
    await executeTool('write_file', { path: 'README.md', content: 'updated by EMMA' }, { workspace: dir, store, taskId: 't-write-role', actorId: 'whatsapp:15559990000', actorRole: 'participant', conversationId: '15559990000@s.whatsapp.net' }),
    { path: 'README.md', bytes: 15, written: true }
  );
  await assert.rejects(
    executeTool('whatsapp_operation', { operation: 'logout' }, { workspace: dir, store, taskId: 't-op', actorId: 'local-owner', actorRole: 'owner', gateway: adapter }),
    { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
  );
  await assert.rejects(
    executeTool('whatsapp_operation', { operation: 'requestPairingCode', socketArgs: ['15551234567'] }, { workspace: dir, store, taskId: 't-pair', actorId: 'local-owner', actorRole: 'owner', gateway: adapter }),
    { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
  );

  // AgentRuntime allows raw Baileys socket calls end-to-end and fails cleanly when model keeps retrying a pairing/connection blocked op
  const rawRuntime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    gateway: adapter,
    reviewResponses: false,
    provider: {
      complete: (() => {
        let step = 0;
        return async () => {
          step += 1;
          if (step === 1) {
            return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'sendNode', socketArgs: [JSON.stringify({ tag: 'ping' })] } };
          }
          return { type: 'final', text: 'Sent raw node cleanly.' };
        };
      })()
    }
  });
  const okRawTask = await rawRuntime.createTask({ goal: 'Send a raw iq node', actorId: 'local-owner', actorRole: 'owner' });
  await rawRuntime.running.get(okRawTask.id);
  assert.equal(store.getTask(okRawTask.id).status, 'completed');

  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    gateway: adapter,
    reviewResponses: false,
    provider: {
      complete: async () => ({ type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'requestPairingCode', socketArgs: ['15551234567'] } })
    }
  });
  const badTask = await runtime.createTask({ goal: 'Try blocked pairing socket method', actorId: 'local-owner', actorRole: 'owner' });
  await assert.rejects(runtime.running.get(badTask.id), { code: 'CAPABILITY_UNSUPPORTED' });
});

test('proposal-envelope pseudo-tool calls ("final", "no_reply") unwrap cleanly instead of failing as missing tools', async () => {
  // 1. Direct validateProposal with tool: "final" or tool: "no_reply"
  const unwrappedFinal = validateProposal({
    type: 'tool_call',
    tool: 'final',
    arguments: { text: 'Took you long enough to ask~', mentions: ['Sam'], quotedMessageId: 'M-1' }
  }, 't1', 's1');
  assert.equal(unwrappedFinal.type, 'final');
  assert.equal(unwrappedFinal.text, 'Took you long enough to ask~');
  assert.deepEqual(unwrappedFinal.mentions, ['Sam']);
  assert.equal(unwrappedFinal.quotedMessageId, 'M-1');

  const unwrappedSilent = validateProposal({
    type: 'tool_call',
    tool: 'no_reply',
    arguments: { reason: 'just banter' }
  }, 't1', 's1');
  assert.equal(unwrappedSilent.type, 'no_reply');
  assert.equal(unwrappedSilent.intent, 'just banter');

  // 2. OpenAI native tool_calls calling function.name = "final" (both with JSON text arg and empty args + inline content)
  const openaiProvider = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-4o-mini', maxRetries: 0, requestTimeoutMs: 5000 },
    env: { OPENAI_API_KEY: 'sk-test' },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const marker = body.messages.at(-1).content;
      if (marker.includes('inline-fallback')) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Here is the real inline answer~',
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'final', arguments: '{}' } }]
            }
          }]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'final', arguments: JSON.stringify({ text: 'Done already!', mentions: ['Alex'] }) } }]
          }
        }]
      }), { status: 200 });
    }
  });
  const res1 = validateProposal(await openaiProvider.complete([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], []), 't1', 's1');
  assert.equal(res1.type, 'final');
  assert.equal(res1.text, 'Done already!');
  assert.deepEqual(res1.mentions, ['Alex']);

  const res2 = validateProposal(await openaiProvider.complete([{ role: 'system', content: 'sys' }, { role: 'user', content: 'inline-fallback' }], []), 't1', 's1');
  assert.equal(res2.type, 'final');
  assert.equal(res2.text, 'Here is the real inline answer~');

  // 3. Anthropic tool_use block calling name = "final"
  const anthropicProvider = new OpenAIProvider({
    settings: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', maxRetries: 0, requestTimeoutMs: 5000 },
    env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    fetchImpl: async () => new Response(JSON.stringify({
      content: [{ type: 'tool_use', id: 'tu1', name: 'final', input: { text: 'Handled via Claude~' } }]
    }), { status: 200 })
  });
  const res3 = validateProposal(await anthropicProvider.complete([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], []), 't1', 's1');
  assert.equal(res3.type, 'final');
  assert.equal(res3.text, 'Handled via Claude~');
});

test('screenInboundMessage recovers from eager tool_call, re-checks tagged_group tasks, and supports natural delay and reactionEmoji', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-screening-adaptive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(() => store.close());

  // 1. Eager tool_call during triage must coerce to engage + isTask rather than dropping to defer/watching.
  const eagerRuntime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    provider: {
      complete: async () => ({ type: 'tool_call', tool: 'write_file', arguments: { path: 'index.html', content: '<html/>' } })
    }
  });
  const eagerRes = await eagerRuntime.screenInboundMessage({
    text: 'Build a landing page in .html',
    isGroup: true,
    isOwner: true,
    isTagged: true,
    priority: 'tagged_group',
    senderName: 'FEX'
  });
  assert.equal(eagerRes.shouldReply, true);
  assert.equal(eagerRes.decision, 'engage');
  assert.equal(eagerRes.isTask, true);

  // 2. Tagged group actionable request initially returning watch triggers verification re-check and engages.
  let recheckCalls = 0;
  const recheckRuntime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    provider: {
      complete: async (messages) => {
        recheckCalls += 1;
        if (messages.some(m => String(m.content).includes('Independent relevance recheck:'))) {
          return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Ugh, fine—building your page now~' };
        }
        return { shouldReply: false, decision: 'watch', reason: 'watching' };
      }
    }
  });
  const recheckRes = await recheckRuntime.screenInboundMessage({
    text: 'Hmmmm try building a simple landing page in .html and send it over to this group',
    isGroup: true,
    isOwner: true,
    isTagged: true,
    priority: 'tagged_group',
    senderName: 'FEX'
  });
  assert.equal(recheckCalls, 2);
  assert.equal(recheckRes.shouldReply, true);
  assert.equal(recheckRes.decision, 'engage');
  assert.equal(recheckRes.isTask, true);

  // 3. Natural delay + reactionEmoji work cleanly in ChatSelector.
  const reacted = [];
  const gateway = {
    executeOperation: async args => { reacted.push(args); return { ok: true }; }
  };
  const group = '120363025246125486@g.us';
  const selector = new ChatSelector({ store });

  const quietReactAgent = {
    gateway,
    screenInboundMessage: async () => ({
      shouldReply: false,
      decision: 'watch',
      reason: 'funny banter',
      reactionEmoji: '😂'
    })
  };
  const quietMsg = { messageId: 'MSG-BANTER', chatId: group, senderJid: '15557654321@s.whatsapp.net', text: 'She snubbed me 😂💔' };
  const reactOutcome = await selector.select({
    message: quietMsg,
    transcriptContent: quietMsg.text,
    senderNumber: '15557654321',
    senderName: 'FEX',
    ownerNumbers: ['15551234567'],
    policy: { ...DEFAULT_CHAT_ACCESS, groupPolicy: 'all' },
    agent: quietReactAgent,
    store
  });
  assert.equal(reactOutcome.engage, false);
  assert.equal(reacted.length, 1);
  assert.deepEqual(reacted[0], { operation: 'react', jid: group, messageId: 'MSG-BANTER', emoji: '😂' });

  const delayAgent = {
    gateway,
    screenInboundMessage: async () => ({
      shouldReply: true,
      decision: 'delay',
      delayMs: 220,
      isTask: false,
      reply: 'Wait a sec—okay yeah, I got you~'
    })
  };
  const started = Date.now();
  const delayOutcome = await selector.select({
    message: { messageId: 'MSG-DELAY', chatId: group, senderJid: '15551234567@s.whatsapp.net', text: 'Yo EMMA' },
    transcriptContent: 'Yo EMMA',
    senderNumber: '15551234567',
    senderName: 'FEX',
    ownerNumbers: ['15551234567'],
    policy: DEFAULT_CHAT_ACCESS,
    agent: delayAgent,
    store
  });
  assert.equal(delayOutcome.engage, true);
  assert.equal(delayOutcome.delayed, true);
  assert.equal(Date.now() - started >= 180, true);
});

test('reviewResponse allows the model to stay quiet after weighing an ack, tool action, and direct tag', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-review-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(() => store.close());

  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    provider: {
      complete: async () => ({ action: 'silent', reason: 'better_to_watch' })
    }
  });

  const decision = await runtime.reviewResponse({
    task: { goal: 'Build landing.html', actorRole: 'owner', conversationId: '120363025246125486@g.us' },
    context: {
      isTagged: true,
      ackSent: true,
      triggerMessageId: 'MSG-TASK',
      participants: [{ name: 'FEX' }],
      toolResults: [{ step: 1, tool: 'write_file', args: { path: 'landing.html' }, result: { ok: true } }],
      memories: [],
      transcript: []
    },
    proposal: { type: 'final', text: 'Here you go @FEX, landing page is ready~', mentions: ['FEX'], quotedMessageId: 'MSG-TASK' },
    sentToCurrentChat: [{ kind: 'ack', text: 'Hold on, building it now~', messageId: 'ACK-1' }]
  });
  assert.equal(decision.action, 'silent');
  assert.equal(decision.reason, 'better_to_watch');

  // However, if already_sent explicitly signals content was already delivered via send_file/send_text, silent is allowed.
  const dupRuntime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    provider: {
      complete: async () => ({ action: 'silent', reason: 'already_sent' })
    }
  });
  const dupDecision = await dupRuntime.reviewResponse({
    task: { goal: 'Send file', actorRole: 'owner', conversationId: '120363025246125486@g.us' },
    context: { isTagged: true, ackSent: false, participants: [], toolResults: [], memories: [], transcript: [] },
    proposal: { type: 'final', text: 'Sent it.' },
    sentToCurrentChat: [{ kind: 'send_file', text: 'landing.html', messageId: 'FILE-1' }]
  });
  assert.equal(dupDecision.action, 'silent');
  assert.equal(dupDecision.reason, 'already_sent');
});

test('server preserves saved tagged_only mode across startup and relates tagged multi-text replies using quote chaining', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-legacy-multitext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Pre-seed a database with the owner's explicit groupReadMode: "tagged_only".
  await mkdir(join(dir, 'data'), { recursive: true });
  const preStore = new Store(join(dir, 'data', 'emma.sqlite'));
  await preStore.open();
  preStore.setSetting('whatsapp.allowedNumbers', ['15551234567']);
  preStore.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'all', groupReadMode: 'tagged_only', nonOwnerTools: 'chat', blockedNumbers: [], allowedGroups: [], mutedGroups: [] });
  preStore.close();

  const sent = [];
  let seq = 0;
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    initialize: async () => {},
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    getChatParticipants: () => [{ id: '15551234567@s.whatsapp.net', user: '15551234567', name: 'FEX' }],
    sendTyping: async () => {},
    sendText: async (jid, text, options = {}) => {
      seq += 1;
      const messageId = `BOT-MSG-${seq}`;
      sent.push({ jid, text, options, messageId });
      return { ok: true, messageId };
    },
    receive: msg => adapter.onMessage(msg)
  };

  let capturedTaskPrompt = '';
  let screeningCalls = 0;
  const agentProvider = {
    complete: async (messages) => {
      if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
        screeningCalls += 1;
        return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Ugh fine FEX, on it right now~' };
      }
      capturedTaskPrompt = String(messages[1]?.content || '');
      return {
        type: 'final',
        text: 'Built your landing page already~',
        quotedMessageId: 'TRIGGER-99',
        messages: [
          { text: 'Check the hero layout I added right after that~', mentions: ['FEX'], quotedMessageId: 'previous' }
        ]
      };
    }
  };

  const app = await createApp({ home: dir, agentRoot: dir, adapter, agentProvider, host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  // Startup must preserve the saved owner choice; it must not silently switch back to adaptive.
  assert.equal(app.store.getSetting('whatsapp.chatAccess').groupReadMode, 'tagged_only');
  assert.equal(app.store.getSetting('whatsapp.chatAccess.adaptiveDefaultApplied'), undefined);
  assert.equal(app.store.listDiagnostics(10).some(d => d.code === 'LEGACY_READ_MODE_MIGRATED'), false);

  // An untagged group message stays unread and never reaches model triage.
  const ambientMsg = {
    messageId: 'AMBIENT-1',
    senderJid: '15551234567@s.whatsapp.net',
    chatId: '120363025246125486@g.us',
    text: 'Try building a simple landing page'
  };
  Object.defineProperty(ambientMsg, 'meta', { value: { pushName: 'FEX' }, enumerable: false });
  await adapter.receive(ambientMsg);
  assert.equal(screeningCalls, 0);
  assert.equal(sent.length, 0);

  // A direct @EMMA tag passes through the persisted tagged-only filter as usual.
  const inboundMsg = {
    messageId: 'TRIGGER-99',
    senderJid: '15551234567@s.whatsapp.net',
    chatId: '120363025246125486@g.us',
    text: '@EMMA Try building a simple landing page'
  };
  Object.defineProperty(inboundMsg, 'meta', {
    value: { pushName: 'FEX' },
    enumerable: false
  });
  await adapter.receive(inboundMsg);
  assert.equal(screeningCalls, 1);
  assert.equal(app.store.getSetting('whatsapp.chatAccess').groupReadMode, 'tagged_only');

  // Model sees screening ack in sentToCurrentChat and sends connected follow-up quoting EMMA's prior message (fromMe: true).
  assert.match(capturedTaskPrompt, /Already sent by EMMA to this chat for THIS inbound message/);
  assert.match(capturedTaskPrompt, /Ugh fine FEX, on it right now~/);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].text, 'Ugh fine FEX, on it right now~');
  assert.equal(sent[0].options.quotedMessageId, 'TRIGGER-99');
  assert.equal(sent[1].text, 'Built your landing page already~');
  assert.equal(sent[1].options.quotedMessageId, 'TRIGGER-99');
  assert.equal(sent[2].text, 'Check the hero layout I added right after that~');
  assert.equal(sent[2].options.quotedMessageId, 'BOT-MSG-2');
  assert.equal(sent[2].options.fromMe, true);
});

test('BaileysAdapter cleans raw numeric @digits mentions inside quotedText', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-quote-cleanup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sock = Object.assign(new EventEmitter(), {
    ev: new EventEmitter(),
    user: { id: '15550000001:1@s.whatsapp.net', lid: '264935745572977@lid' },
    sendPresenceUpdate: async () => {},
    sendMessage: async () => ({ key: { id: 'X' } })
  });
  const inbound = [];
  const adapter = new BaileysAdapter({
    home: dir,
    socketFactory: () => sock,
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: '15550000001:1@s.whatsapp.net', lid: '264935745572977@lid' } } }, saveCreds: async () => {} }),
    onMessage: msg => inbound.push(msg)
  });
  await adapter.connect();
  sock.ev.emit('connection.update', { connection: 'open' });

  await adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { id: 'IN-QUOTE', remoteJid: '120363025246125486@g.us', participant: '15557654321@s.whatsapp.net', fromMe: false },
      pushName: 'FEX',
      message: {
        extendedTextMessage: {
          text: 'Try building a landing page',
          contextInfo: {
            stanzaId: 'PRIOR-BOT-1',
            participant: '264935745572977@lid',
            quotedMessage: {
              extendedTextMessage: {
                text: 'Whatever @264935745572977, keep moving~',
                contextInfo: { mentionedJid: ['264935745572977@lid'] }
              }
            }
          }
        }
      }
    }]
  });

  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].meta.repliedToSelf, true);
  assert.equal(inbound[0].meta.quotedText, 'Whatever @EMMA, keep moving~');
});
