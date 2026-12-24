import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/server.mjs';
import { createLogger } from '../apps/server/lib/logger.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';
import { ChatSelector, evaluateInboundChatPolicy } from '../apps/agent/chat-selector.mjs';

const OWNER = '15551234567';
const OWNER_DM = `${OWNER}@s.whatsapp.net`;
const GROUP_JID = '120363431035040465@g.us';

function makeAdapter(sent = []) {
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    state: () => ({ state: 'paired', adapter: 'baileys', liveIntegration: true }),
    async initialize() { return { state: 'paired' }; },
    async shutdown() {},
    selfIdentity: () => ({ botJid: '15559990001@s.whatsapp.net', botNumber: '15559990001', botLid: null, botName: 'EMMA' }),
    isSelfMessage: () => false,
    getChatParticipants: () => [{ id: OWNER_DM, phoneNumber: OWNER, name: '✨ 𝒻𝑒𝓍 ✨' }],
    async sendTyping() {},
    async sendText(chatId, text, opts = {}) {
      const entry = { chatId, text, opts, messageId: `BOT-${sent.length + 1}` };
      sent.push(entry);
      return { ok: true, messageId: entry.messageId };
    }
  };
  return adapter;
}

function makeCaptureLogger() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    }
  });
  const logger = createLogger({ level: 'debug', stream, colors: false });
  return { logger, text: () => lines.join('') };
}

test('evaluateInboundChatPolicy falls back to message.text when text argument is omitted', () => {
  const policy = { ...DEFAULT_CHAT_ACCESS, groupPolicy: 'all', groupReadMode: 'tagged_only' };
  const res = evaluateInboundChatPolicy({
    message: { chatId: GROUP_JID, text: 'Emma arise' },
    chatId: GROUP_JID,
    senderNumber: OWNER,
    isOwner: true,
    ownerNumbers: [OWNER],
    policy
  });
  assert.equal(res.allowed, true);
  assert.equal(res.filtered, false);
  assert.equal(res.isTagged, true);
  assert.equal(res.priority, 'tagged_group');
});

test('owner group message "Emma arise" logs screening start, triage decision, and sends reply cleanly', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-arise-reg-'));
  const sent = [];
  const cap = makeCaptureLogger();
  const adapter = makeAdapter(sent);
  const provider = {
    async complete(messages) {
      if (String(messages?.[0]?.content || '').includes('Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'I am awake!' };
      }
      return { type: 'final', text: 'I am awake!' };
    }
  };
  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: provider,
    chatSelector: new ChatSelector(),
    logger: cap.logger
  });
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  app.store.setSetting('whatsapp.chatAccess', {
    ...DEFAULT_CHAT_ACCESS,
    groupPolicy: 'all',
    groupReadMode: 'tagged_only'
  });

  await adapter.onMessage({
    messageId: 'ACEAB060282CF32D7DB74F80236911C0',
    senderJid: OWNER_DM,
    chatId: GROUP_JID,
    text: 'Emma arise',
    meta: { pushName: '✨ 𝒻𝑒𝓍 ✨' }
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'I am awake!');
  assert.match(cap.text(), /Screening inbound message/);
  assert.match(cap.text(), /Inbound triage decision/);
});

test('untagged group message in tagged_only mode logs read-mode filter instead of vanishing silently', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-readmode-log-'));
  const sent = [];
  const cap = makeCaptureLogger();
  const adapter = makeAdapter(sent);
  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: { async complete() { return { shouldReply: false, decision: 'watch' }; } },
    chatSelector: new ChatSelector(),
    logger: cap.logger
  });
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  app.store.setSetting('whatsapp.chatAccess', {
    ...DEFAULT_CHAT_ACCESS,
    groupPolicy: 'all',
    groupReadMode: 'tagged_only'
  });

  await adapter.onMessage({
    messageId: 'UNTAGGED-1',
    senderJid: OWNER_DM,
    chatId: GROUP_JID,
    text: 'just chatting without calling anyone',
    meta: { pushName: '✨ 𝒻𝑒𝓍 ✨' }
  });

  assert.equal(sent.length, 0);
  assert.match(cap.text(), /Inbound filtered by read mode before screening/);
});

test('second message arriving while first message is still screening runs concurrently in the same group', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-queue-log-'));
  const sent = [];
  const cap = makeCaptureLogger();
  const adapter = makeAdapter(sent);
  let releaseFirst;
  let markFirstStarted;
  let markSecondReplied;
  const firstStarted = new Promise(r => { markFirstStarted = r; });
  const firstGate = new Promise(r => { releaseFirst = r; });
  const secondReplied = new Promise(r => { markSecondReplied = r; });
  const origSendText = adapter.sendText.bind(adapter);
  adapter.sendText = async (target, text, opts) => {
    const res = await origSendText(target, text, opts);
    if (String(text).includes('Second done')) markSecondReplied();
    return res;
  };
  const provider = {
    async complete(messages) {
      const user = String(messages?.[1]?.content || '');
      let msgId = null;
      try { msgId = JSON.parse(user)?.messageId || null; } catch {}
      if (msgId === 'Q-1') {
        markFirstStarted();
        await firstGate;
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'First done' };
      }
      return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Second done' };
    }
  };
  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: provider,
    chatSelector: new ChatSelector(),
    logger: cap.logger
  });
  t.after(async () => {
    releaseFirst?.();
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  app.store.setSetting('whatsapp.chatAccess', {
    ...DEFAULT_CHAT_ACCESS,
    groupPolicy: 'all',
    groupReadMode: 'adaptive'
  });

  const p1 = adapter.onMessage({ messageId: 'Q-1', senderJid: OWNER_DM, chatId: GROUP_JID, text: 'Emma first-slow' });
  await firstStarted;
  const p2 = adapter.onMessage({ messageId: 'Q-2', senderJid: OWNER_DM, chatId: GROUP_JID, text: 'Emma arise' });
  await Promise.race([
    secondReplied,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Second message blocked behind first screening!')), 2000))
  ]);
  assert.equal(sent.length, 1, 'Second message replied while first was still screening');
  releaseFirst();
  await Promise.all([p1, p2]);

  assert.equal(sent.length, 2);
});
