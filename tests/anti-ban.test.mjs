import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import {
  WhatsAppAntiBanRegulator,
  computeNaturalTypingDurationMs,
  runWithNaturalTyping
} from '../apps/gateway/anti-ban.mjs';
import { createApp } from '../apps/server/server.mjs';

class Events {
  constructor() { this.handlers = new Map(); }
  on(name, fn) { this.handlers.set(name, [...(this.handlers.get(name) || []), fn]); }
  off(name, fn) { this.handlers.set(name, (this.handlers.get(name) || []).filter(x => x !== fn)); }
  async emit(name, payload) { for (const fn of this.handlers.get(name) || []) await fn(payload); }
}

function createFakeClock() {
  let current = 10_000;
  const waits = [];
  return {
    now: () => current,
    sleep: async (ms, signal = null) => {
      if (signal?.aborted) {
        throw Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' });
      }
      const wait = Math.max(0, Math.round(ms));
      waits.push(wait);
      current += wait;
    },
    advance: ms => { current += ms; },
    waits
  };
}

test('natural typing enforces composing -> delay -> paused across sendText, sendTextWithTyping, send_text, and sendMessage', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-antiban-typing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const clock = createFakeClock();
  const events = new Events();
  const timeline = [];

  const adapter = new BaileysAdapter({
    home,
    antiBan: {
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0.5,
      typingMinMs: 650,
      typingMaxMs: 4000,
      typingMsPerChar: 20,
      globalMinMessageGapMs: 500,
      perChatMinMessageGapMs: 800,
      coldContactExtraGapMs: 0
    },
    authStateLoader: async () => ({ state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => ({
      ev: events,
      sendPresenceUpdate: async (state, jid) => {
        timeline.push({ kind: 'presence', state, jid, at: clock.now() });
      },
      sendMessage: async (jid, content) => {
        timeline.push({ kind: 'send', jid, text: content.text, at: clock.now() });
        return { key: { id: `msg-${timeline.length}`, remoteJid: jid }, message: content };
      },
      end() {}
    })
  });

  await adapter.initialize();
  adapter.status = 'paired';

  // 1. Direct sendText
  await adapter.sendText('15551112222@s.whatsapp.net', 'Hello directly');
  // 2. sendTextWithTyping (must NOT emit duplicate composing/paused)
  await adapter.sendTextWithTyping('15551112222@s.whatsapp.net', 'Via sendTextWithTyping');
  // 3. Tool convenience op send_text
  await adapter.executeOperation({ operation: 'send_text', jid: '15551112222@s.whatsapp.net', text: 'Via tool send_text' });
  // 4. Generic safe socket sendMessage with text
  await adapter.executeOperation({ operation: 'sendMessage', socketArgs: ['15551112222@s.whatsapp.net', { text: 'Via socket sendMessage' }] });

  const sends = timeline.filter(e => e.kind === 'send');
  assert.equal(sends.length, 4);

  // Every single text send must be preceded immediately by composing -> paused with >0ms natural delay
  for (let i = 0; i < sends.length; i += 1) {
    const baseIdx = i * 3;
    assert.equal(timeline[baseIdx].kind, 'presence');
    assert.equal(timeline[baseIdx].state, 'composing');
    assert.equal(timeline[baseIdx + 1].kind, 'presence');
    assert.equal(timeline[baseIdx + 1].state, 'paused');
    assert.equal(timeline[baseIdx + 2].kind, 'send');
    assert.equal(timeline[baseIdx + 1].at - timeline[baseIdx].at >= 650, true, `send #${i + 1} must type for >= 650ms`);
  }
});

test('runWithNaturalTyping refreshes composing periodically during long typing delays', async () => {
  const clock = createFakeClock();
  const states = [];
  const res = await runWithNaturalTyping({
    jid: '15551112222@s.whatsapp.net',
    text: 'a'.repeat(500),
    durationMs: 20_000,
    refreshIntervalMs: 8_500,
    sleep: clock.sleep,
    sendPresence: async state => { states.push({ state, at: clock.now() }); }
  });
  assert.equal(res.pulses, 3);
  assert.deepEqual(
    states.map(s => s.state),
    ['composing', 'composing', 'composing', 'paused']
  );
  assert.equal(states.at(-1).at - states[0].at, 20_000);
});

test('anti-ban regulator sends rate-limited bursts into a pending queue and drains all messages without dropping', async () => {
  const clock = createFakeClock();
  const delivered = [];
  const regulator = new WhatsAppAntiBanRegulator({
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0.5,
    typingMinMs: 200,
    typingMsPerChar: 10,
    globalMinMessageGapMs: 300,
    perChatMinMessageGapMs: 500,
    preTypingBreathMinMs: 50,
    preTypingBreathJitterMs: 0,
    coldContactExtraGapMs: 0,
    jitterMaxMs: 0,
    globalWindowMs: 10_000,
    maxGlobalPerWindow: 4,
    perChatWindowMs: 10_000,
    maxPerChatPerWindow: 2
  });

  // Burst 6 concurrent messages to the same chat (3x over perChatPerWindow=2 and over globalWindow=4)
  const chatJid = '15553334444@s.whatsapp.net';
  const promises = Array.from({ length: 6 }, (_, idx) =>
    regulator.schedule(
      {
        chatId: chatJid,
        kind: 'message',
        text: `Message ${idx + 1}`,
        typing: true,
        sendPresence: async () => {}
      },
      async () => {
        delivered.push({ idx: idx + 1, at: clock.now() });
        return { ok: true, idx: idx + 1 };
      }
    )
  );

  // Immediately after synchronous enqueue, all 6 items are tracked in the pending queue
  const snapshot = regulator.status();
  assert.equal(snapshot.queuedTotal, 6);
  assert.equal(snapshot.queuedByChat[chatJid], 6);

  const results = await Promise.all(promises);
  assert.equal(results.length, 6);
  assert.deepEqual(delivered.map(d => d.idx), [1, 2, 3, 4, 5, 6]);
  // Messages 3+ waited for the 10s sliding window to roll forward
  assert.equal(delivered[2].at - delivered[0].at >= 10_000, true);
  assert.equal(delivered[4].at - delivered[2].at >= 10_000, true);
  assert.equal(regulator.status().queuedTotal, 0);
});

test('WhatsApp 429 / rate-overlimit errors queue outbound messages through adaptive cooldown and retry delivery cleanly', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-antiban-retry-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const clock = createFakeClock();
  const events = new Events();
  let sendAttempts = 0;
  const delivered = [];

  const adapter = new BaileysAdapter({
    home,
    antiBan: {
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0.25,
      typingMinMs: 250,
      globalMinMessageGapMs: 200,
      perChatMinMessageGapMs: 300,
      coldContactExtraGapMs: 0,
      baseCooldownMs: 4_000,
      maxCooldownMs: 30_000,
      maxRateLimitRetries: 3
    },
    authStateLoader: async () => ({ state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => ({
      ev: events,
      sendPresenceUpdate: async () => {},
      sendMessage: async (jid, content) => {
        sendAttempts += 1;
        // First 2 attempts fail with WhatsApp 429 rate-overlimit
        if (sendAttempts <= 2) {
          throw Object.assign(new Error('rate-overlimit'), { output: { statusCode: 429 } });
        }
        delivered.push({ jid, text: content.text, at: clock.now() });
        return { key: { id: `ok-${sendAttempts}`, remoteJid: jid }, message: content };
      },
      end() {}
    })
  });

  await adapter.initialize();
  adapter.status = 'paired';

  const firstPromise = adapter.sendText('15559998888@s.whatsapp.net', 'First rate-limited reply');
  const secondPromise = adapter.sendText('15559998888@s.whatsapp.net', 'Queued behind cooldown');

  assert.equal(adapter.antiBanStatus().queuedTotal, 2);

  const [res1, res2] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(res1.accepted, true);
  assert.equal(res2.accepted, true);
  assert.deepEqual(delivered.map(d => d.text), [
    'First rate-limited reply',
    'Queued behind cooldown'
  ]);
  // Verify exponential backoff waited (~4000ms + ~8000ms+) before retry succeeded
  assert.equal(delivered[0].at >= 22_000, true);
  assert.equal(adapter.antiBanStatus().requeuedRetries, 2);
  assert.equal(adapter.antiBanStatus().queuedTotal, 0);
});

test('gateway wires cachedGroupMetadata, getMessage, group-participants.update, and deduplicates mark_read', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-cache-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = new Events();
  let capturedConfig = null;
  let readCalls = 0;

  const adapter = new BaileysAdapter({
    home,
    antiBan: {
      typingMinMs: 10,
      globalMinMessageGapMs: 10,
      perChatMinMessageGapMs: 10,
      preTypingBreathMinMs: 0,
      preTypingBreathJitterMs: 0,
      controlMinGapMs: 5,
      coldContactExtraGapMs: 0,
      jitterMaxMs: 0
    },
    authStateLoader: async () => ({ state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: config => {
      capturedConfig = config;
      return {
        ev: events,
        readMessages: async () => { readCalls += 1; },
        sendPresenceUpdate: async () => {},
        sendMessage: async (jid, content) => ({ key: { id: 'out-1', remoteJid: jid }, message: content }),
        end() {}
      };
    }
  });

  await adapter.initialize();
  adapter.status = 'paired';

  assert.equal(typeof capturedConfig.cachedGroupMetadata, 'function');
  assert.equal(typeof capturedConfig.getMessage, 'function');
  assert.equal(capturedConfig.markOnlineOnConnect, false);
  assert.equal(capturedConfig.syncFullHistory, false);

  const groupJid = '120363025246125486@g.us';
  await events.emit('groups.upsert', [{
    id: groupJid,
    subject: 'Anti-Ban Crew',
    participants: [{ id: '15551110001@s.whatsapp.net', admin: null }]
  }]);
  await events.emit('group-participants.update', {
    id: groupJid,
    participants: ['15551110002@s.whatsapp.net'],
    action: 'add'
  });

  const cachedMeta = await capturedConfig.cachedGroupMetadata(groupJid);
  assert.equal(cachedMeta.subject, 'Anti-Ban Crew');
  assert.equal(cachedMeta.participants.length, 2);

  await adapter.handleMessages({
    type: 'notify',
    messages: [{ key: { remoteJid: groupJid, id: 'in-cache-1', fromMe: false }, message: { conversation: 'ping' } }]
  });
  const storedMsg = await capturedConfig.getMessage({ remoteJid: groupJid, id: 'in-cache-1' });
  assert.deepEqual(storedMsg, { conversation: 'ping' });

  // mark_read deduplicates repeated reads of the same messageId
  const firstRead = await adapter.executeOperation({ operation: 'mark_read', jid: groupJid, messageIds: ['in-cache-1'] });
  const secondRead = await adapter.executeOperation({ operation: 'mark_read', jid: groupJid, messageIds: ['in-cache-1'] });
  assert.equal(firstRead.count, 1);
  assert.equal(secondRead.count, 0);
  assert.equal(secondRead.skippedDuplicates, true);
  assert.equal(readCalls, 1);

  await adapter.shutdown();
});

test('server enforces composing -> natural delay -> paused before every reply even without sendTextWithTyping', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-server-typing-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const timeline = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    initialize: async () => ({ state: 'paired' }),
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    sendTyping: async (jid, state) => { timeline.push({ kind: 'typing', jid, state }); },
    sendText: async (jid, text) => { timeline.push({ kind: 'send', jid, text }); return { messageId: `m-${timeline.length}` }; },
    receive: msg => adapter.onMessage(msg)
  };

  const agentProvider = {
    complete: async messages => {
      if (messages[0]?.content?.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Hold on, checking!' };
      }
      return {
        type: 'final',
        text: 'Main answer ready.',
        messages: [{ text: 'Follow-up note.' }]
      };
    }
  };

  const app = await createApp({
    home,
    agentRoot: home,
    adapter,
    agentProvider,
    host: '127.0.0.1',
    port: 0,
    typingOptions: { minMs: 25, maxMs: 60, msPerChar: 1, jitterRatio: 0 }
  });
  t.after(() => app.close());

  const owner = '15551234567';
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);

  await adapter.receive({
    messageId: 'TRIG-1',
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: `${owner}@s.whatsapp.net`,
    text: 'Check status'
  });

  // 3 replies sent: ack, main answer, follow-up. Each send must be immediately preceded by composing -> paused.
  const sends = timeline.map((entry, idx) => ({ entry, idx })).filter(item => item.entry.kind === 'send');
  assert.equal(sends.length, 3);
  for (const { idx } of sends) {
    assert.deepEqual(timeline[idx - 2], { kind: 'typing', jid: `${owner}@s.whatsapp.net`, state: 'composing' });
    assert.deepEqual(timeline[idx - 1], { kind: 'typing', jid: `${owner}@s.whatsapp.net`, state: 'paused' });
  }
});

test('computeNaturalTypingDurationMs scales with text length and stays bounded', () => {
  const shortMs = computeNaturalTypingDurationMs('hi', { minMs: 650, maxMs: 6500, random: () => 0.5 });
  const longMs = computeNaturalTypingDurationMs('a'.repeat(220), { minMs: 650, maxMs: 6500, random: () => 0.5 });
  assert.equal(shortMs >= 650, true);
  assert.equal(longMs > shortMs, true);
  assert.equal(longMs <= 7000, true);
});
