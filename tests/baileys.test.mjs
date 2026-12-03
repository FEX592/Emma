import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaileysAdapter, typingDelayMs } from '../apps/gateway/baileys.mjs';

class Events {
  constructor() { this.handlers = new Map(); }
  on(name, fn) { this.handlers.set(name, [...(this.handlers.get(name) || []), fn]); }
  off(name, fn) { this.handlers.set(name, (this.handlers.get(name) || []).filter(x => x !== fn)); }
  async emit(name, payload) { for (const fn of this.handlers.get(name) || []) await fn(payload); }
}

async function setup({ registered = false, onMessage = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-'));
  const events = new Events(); let socket; let saved = 0;
  const adapter = new BaileysAdapter({
    home,
    onMessage,
    authStateLoader: async () => ({ state: { creds: { registered }, keys: {} }, saveCreds: async () => { saved += 1; } }),
    socketFactory: () => {
      socket = { ev: events, presence: [], requestPairingCode: async () => '1234-5678', sendPresenceUpdate: async (state, jid) => { socket.presence.push({ state, jid }); }, sendMessage: async (jid, content) => ({ key: { id: 'outbound-1', remoteJid: jid }, content }), logout: async () => {}, end() { this.ended = true; } };
      queueMicrotask(() => events.emit('connection.update', { qr: 'redacted-qr' }));
      return socket;
    }
  });
  return { adapter, home, events, get socket() { return socket; }, get saved() { return saved; } };
}

test('live adapter requests pairing code without exposing raw QR state', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  const pairing = await fixture.adapter.startFreshPairing({ phoneNumber: '15551234567' });
  assert.deepEqual(pairing, { code: '1234-5678', expiresAt: pairing.expiresAt, mode: 'baileys' });
  assert.equal(fixture.adapter.pendingPairingState().phoneNumber, undefined);
  assert.equal(fixture.adapter.pendingPairingState().qr, undefined);
});

test('live reconnect does not report connected until the socket confirms open', async t => {
  const fixture = await setup({ registered: true }); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  const reconnect = fixture.adapter.reconnect();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fixture.adapter.state().state, 'reconnecting');
  await fixture.events.emit('connection.update', { connection: 'open' });
  assert.equal((await reconnect).sessionHint, 'WhatsApp session reconnected.');
  assert.equal(fixture.adapter.state().state, 'paired');
});

test('graceful shutdown closes the socket without logging out or removing credentials', async t => {
  const fixture = await setup({ registered: true }); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.shutdown();
  assert.equal(fixture.socket.ended, true);
  assert.equal(fixture.adapter.state().registered, true);
  assert.equal(fixture.adapter.state().state, 'reconnecting');
});

test('live adapter persists creds updates and normalizes notify messages', async t => {
  const received = []; const fixture = await setup({ onMessage: message => received.push(message) }); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.startFreshPairing({ phoneNumber: '15551234567' });
  await fixture.events.emit('creds.update', { noise: 'not persisted in test' });
  await fixture.adapter.handleMessages({ type: 'append', messages: [{ key: { remoteJid: 'chat', id: 'history' }, message: { conversation: 'ignore' } }] });
  await fixture.adapter.handleMessages({ type: 'notify', messages: [{ key: { remoteJid: 'chat', id: 'in-1', fromMe: false }, message: { conversation: 'hello EMMA' }, messageTimestamp: 123 }] });
  assert.equal(fixture.saved, 1);
  assert.deepEqual(received, [{ messageId: 'in-1', chatId: 'chat', senderJid: 'chat', text: 'hello EMMA', timestamp: 123, rawType: 'notify' }]);
});

test('live adapter unwraps ephemeral messages and uses phone JIDs when WhatsApp supplies LIDs', async t => {
  const received = []; const fixture = await setup({ onMessage: message => received.push(message) }); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: '987654321@lid', remoteJidAlt: '15551234567@s.whatsapp.net', participant: '987654321@lid', participantPn: '15551234567@s.whatsapp.net', id: 'in-lid' },
    message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'hello through a wrapper' } } } }
  }] });
  assert.deepEqual(received, [{ messageId: 'in-lid', chatId: '15551234567@s.whatsapp.net', senderJid: '15551234567@s.whatsapp.net', text: 'hello through a wrapper', timestamp: received[0].timestamp, rawType: 'notify' }]);
});

test('live adapter sends only through validated text dispatch', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';
  assert.deepEqual(await fixture.adapter.sendText('chat', 'safe response'), { messageId: 'outbound-1', accepted: true });
  await fixture.adapter.disconnect();
  await assert.rejects(fixture.adapter.sendText('chat', 'too late'), { code: 'SESSION_NOT_PAIRED' });
});

test('live adapter shows typing and pauses for a length-based duration before sending', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';
  assert.equal(typingDelayMs('short') < typingDelayMs('a'.repeat(100)), true);
  await fixture.adapter.sendTextWithTyping('chat', 'safe response');
  assert.deepEqual(fixture.socket.presence, [{ state: 'composing', jid: 'chat' }, { state: 'paused', jid: 'chat' }]);
});

test('live adapter still sends text when WhatsApp presence updates fail', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';
  fixture.socket.sendPresenceUpdate = async () => { throw Object.assign(new Error('presence unavailable'), { code: 'PRESENCE_UNAVAILABLE' }); };
  assert.deepEqual(await fixture.adapter.sendTextWithTyping('chat', 'reply despite presence failure'), { messageId: 'outbound-1', accepted: true });
});
