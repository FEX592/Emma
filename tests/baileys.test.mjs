import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaileysAdapter, typingDelayMs } from '../apps/gateway/baileys.mjs';
import { evaluateChatAccess, phoneNumberFromJid } from '../apps/agent/chat-selector.mjs';

class Events {
  constructor() { this.handlers = new Map(); }
  on(name, fn) { this.handlers.set(name, [...(this.handlers.get(name) || []), fn]); }
  off(name, fn) { this.handlers.set(name, (this.handlers.get(name) || []).filter(x => x !== fn)); }
  async emit(name, payload) { for (const fn of this.handlers.get(name) || []) await fn(payload); }
}

async function setup({ registered = false, onMessage = null, browser = undefined, browserProfile = undefined, mediaDownloader = undefined, appLogger = null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-'));
  const events = new Events(); let socket; let saved = 0;
  const adapter = new BaileysAdapter({
    home,
    onMessage,
    browser,
    browserProfile,
    appLogger,
    mediaDownloader,
    authStateLoader: async () => ({ state: { creds: { registered }, keys: {} }, saveCreds: async () => { saved += 1; } }),
    socketFactory: config => {
      socket = { ev: events, presence: [], sent: [], requestPairingCode: async () => '1234-5678', sendPresenceUpdate: async (state, jid) => { socket.presence.push({ state, jid }); }, sendMessage: async (jid, content) => { socket.sent.push({ jid, content }); return { key: { id: 'outbound-1', remoteJid: jid }, content }; }, groupMetadata: async jid => ({ id: jid, subject: 'Test group' }), groupFetchAllParticipating: async () => ({ 'group@g.us': { id: 'group@g.us', subject: 'Test group', participants: [{ id: '123@s.whatsapp.net', admin: 'admin' }] } }), onWhatsApp: async (...numbers) => numbers.map(jid => ({ jid, exists: true })), profilePictureUrl: async jid => `https://example.test/${jid}.jpg`, groupParticipantsUpdate: async (jid, participants, action) => ({ jid, participants, action }), logout: async () => {}, end() { this.ended = true; } };
      socket.config = config;
      queueMicrotask(() => events.emit('connection.update', { qr: 'redacted-qr' }));
      return socket;
    }
  });
  return { adapter, home, events, get socket() { return socket; }, get saved() { return saved; } };
}

test('live adapter uses Android companion browser by default and supports explicit Desktop/Ubuntu profile', async t => {
  const android = await setup();
  const desktop = await setup({ browserProfile: 'desktop' });
  t.after(() => Promise.all([
    rm(desktop.home, { recursive: true, force: true }),
    rm(android.home, { recursive: true, force: true })
  ]));
  await android.adapter.connect();
  await desktop.adapter.connect();
  assert.deepEqual(android.socket.config.browser, ['13', 'Android', '']);
  assert.deepEqual(desktop.socket.config.browser, ['Ubuntu', 'Chrome', '22.04.4']);
});

test('live adapter requests pairing code without exposing raw QR state', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  const pairing = await fixture.adapter.startFreshPairing({ phoneNumber: '15551234567' });
  assert.deepEqual(pairing, { code: '1234-5678', expiresAt: pairing.expiresAt, mode: 'baileys', method: 'code', deviceProfile: 'android' });
  assert.equal(fixture.adapter.pendingPairingState().phoneNumber, undefined);
  assert.equal(fixture.adapter.pendingPairingState().qr, undefined);
});

test('live adapter renders QR pairing locally without returning raw QR payload or requiring a phone number', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  const pairing = await fixture.adapter.startFreshPairing({ method: 'qr', deviceProfile: 'desktop' });
  assert.match(pairing.qrDataUrl, /^data:image\/png;base64,/);
  assert.equal(pairing.code, undefined);
  assert.equal(pairing.method, 'qr');
  assert.equal(fixture.adapter.pendingPairingState().qr, undefined);
  assert.equal(fixture.adapter.pendingPairingState().phoneNumber, undefined);
  assert.equal(fixture.adapter.pendingPairingState().qrDataUrl, pairing.qrDataUrl);
  assert.deepEqual(fixture.socket.config.browser, ['Ubuntu', 'Chrome', '22.04.4']);
});

test('live adapter supports Android companion pairing via both code and QR', async t => {
  const codeFix = await setup();
  const qrFix = await setup();
  t.after(() => Promise.all([
    rm(codeFix.home, { recursive: true, force: true }),
    rm(qrFix.home, { recursive: true, force: true })
  ]));
  await codeFix.adapter.initialize();
  await qrFix.adapter.initialize();

  const codePairing = await codeFix.adapter.startFreshPairing({ phoneNumber: '15551234567', method: 'code', deviceProfile: 'android' });
  assert.equal(codePairing.deviceProfile, 'android');
  assert.equal(codePairing.method, 'code');
  assert.equal(codePairing.code, '1234-5678');
  assert.deepEqual(codeFix.socket.config.browser, ['13', 'Android', '']);

  const qrPairing = await qrFix.adapter.startFreshPairing({ method: 'qr', deviceProfile: 'android' });
  assert.equal(qrPairing.deviceProfile, 'android');
  assert.equal(qrPairing.method, 'qr');
  assert.match(qrPairing.qrDataUrl, /^data:image\/png;base64,/);
  assert.deepEqual(qrFix.socket.config.browser, ['13', 'Android', '']);
});

test('pairing failure logs stream:error code and selected pairing profile', async t => {
  const logs = [];
  const fixture = await setup({ appLogger: { warn: (...args) => logs.push(args) } });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.startFreshPairing({ phoneNumber: '15551234567', method: 'code', deviceProfile: 'android' });

  await fixture.events.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 516 }, data: { tag: 'stream:error', attrs: { code: 516 } } } }
  });

  const failure = logs.find(([, title]) => title === 'WhatsApp pairing closed before completion');
  assert.ok(failure);
  assert.deepEqual(failure[2], {
    state: 'failed',
    code: 'BAILEYS_516',
    statusCode: 516,
    serverReason: 516,
    serverErrorTag: 'stream:error',
    pairingMethod: 'code',
    deviceProfile: 'android'
  });
});

test('live reconnect does not report connected until the socket confirms open', async t => {
  const fixture = await setup({ registered: true }); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  const initialSocket = fixture.socket;
  const reconnect = fixture.adapter.reconnect();
  while (fixture.socket === initialSocket || !fixture.socket) await new Promise(resolve => setTimeout(resolve, 5));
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

test('live adapter unwraps delivered view-once media and retains the inbound file without auto-deleting it', async t => {
  const received = [];
  const fixture = await setup({
    onMessage: message => received.push(message),
    mediaDownloader: async () => Buffer.from('view-once-image')
  });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: '15551234567@s.whatsapp.net', id: 'view-once-image', isViewOnce: true },
    message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', mediaKey: 'present', fileLength: 16 } } } }
  }] });
  assert.equal(received[0].meta.isViewOnce, true);
  assert.equal(received[0].meta.mediaKind, 'image');
  assert.equal(received[0].meta.attachments[0].isViewOnce, true);
  assert.equal(received[0].meta.attachments[0].downloaded, true);
  assert.equal(received[0].meta.attachments[0].path.startsWith(fixture.home), true);
});

test('live adapter reports unavailable view-once stubs cleanly without injecting pairing instructions', async t => {
  const received = [];
  const events = [];
  const fixture = await setup({
    onMessage: message => received.push(message),
    onEvent: event => events.push(event)
  });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: '15551234567@s.whatsapp.net', id: 'view-once-stub', isViewOnce: true }
  }] });
  const ev = await fixture.adapter.normalizeSocketEvent('messages.upsert', {
    type: 'notify',
    messages: [{ key: { remoteJid: '15551234567@s.whatsapp.net', id: 'view-once-stub', isViewOnce: true } }]
  });
  assert.match(received[0].text, /view-once message.*withheld by whatsapp/i);
  assert.doesNotMatch(received[0].text, /android companion/i);
  assert.equal(received[0].meta.isViewOnce, true);
  assert.equal(received[0].meta.viewOnceUnavailable, true);
  assert.equal(received[0].meta.waMessageType, 'unavailableViewOnce');
  assert.equal(ev.protocolType, 'unavailableViewOnce');
  assert.equal(ev.data.viewOnceUnavailable, true);
});

test('live adapter forwards Baileys interactive, event, location, future-content, and alternate media variants', async t => {
  const received = [];
  const downloadedTypes = [];
  const fixture = await setup({
    onMessage: message => received.push(message),
    mediaDownloader: async message => {
      downloadedTypes.push(Object.keys(message.message || {}));
      return Buffer.from('media-bytes');
    }
  });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();

  await fixture.adapter.handleMessages({ type: 'notify', messages: [
    {
      key: { remoteJid: '15551234567@s.whatsapp.net', id: 'native-flow' },
      message: { interactiveResponseMessage: { nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: '{"display_text":"Approve request","selected_option":"yes"}' } } }
    },
    {
      key: { remoteJid: '15551234567@s.whatsapp.net', id: 'event-message' },
      message: { eventMessage: { name: 'Release planning', description: 'Bring the checklist', startTime: 1234, location: 'Room 2' } }
    },
    {
      key: { remoteJid: '15551234567@s.whatsapp.net', id: 'live-location' },
      message: { liveLocationMessage: { degreesLatitude: 6.5, degreesLongitude: 3.4, caption: 'At the entrance' } }
    },
    {
      key: { remoteJid: '15551234567@s.whatsapp.net', id: 'future-content' },
      message: { futureApprovalMessage: { title: 'Approve transfer', description: 'A new Baileys content variant' } }
    },
    {
      key: { remoteJid: '15551234567@s.whatsapp.net', id: 'video-note' },
      message: { ptvMessage: { mimetype: 'video/mp4', mediaKey: 'video-key', fileLength: 11 } }
    },
    {
      key: { remoteJid: '15551234567@s.whatsapp.net', id: 'future-image' },
      message: { instantImageMessage: { mimetype: 'image/jpeg', mediaKey: 'image-key', fileLength: 11 } }
    }
  ] });

  assert.equal(received.length, 6);
  assert.match(received[0].text, /Approve request/);
  assert.match(received[0].text, /yes/);
  assert.match(received[1].text, /Release planning/);
  assert.match(received[1].text, /Bring the checklist/);
  assert.match(received[2].text, /6\.5, 3\.4/);
  assert.match(received[2].text, /At the entrance/);
  assert.equal(received[3].meta.waMessageType, 'futureApprovalMessage');
  assert.match(received[3].text, /Approve transfer/);
  assert.match(received[3].text, /new Baileys content variant/);
  assert.equal(received[4].meta.mediaKind, 'video');
  assert.equal(received[4].meta.attachments[0].downloaded, true);
  assert.equal(received[5].meta.mediaKind, 'image');
  assert.equal(received[5].meta.attachments[0].downloaded, true);
  assert.ok(downloadedTypes.some(types => types.includes('videoMessage')));
  assert.ok(downloadedTypes.some(types => types.includes('imageMessage')));
});

test('phone resolver extracts phone JIDs and mapped LIDs but never treats opaque LID digits as a phone', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  fixture.adapter.rememberLidPhoneMapping('987654321@lid', '15551234567@s.whatsapp.net');
  assert.equal(await fixture.adapter.resolvePhoneNumber('15551234567@s.whatsapp.net'), '15551234567');
  assert.equal(await fixture.adapter.resolvePhoneNumber('987654321@lid'), '15551234567');
  assert.equal(await fixture.adapter.resolvePhoneNumber('123456789@lid'), null);
  assert.equal(await fixture.adapter.resolvePhoneNumber('123456789'), '123456789');
});

test('phone resolver maps participant @tags and only unambiguous group names', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  const groupJid = '120363025246125486@g.us';
  fixture.adapter.rememberGroupMetadata({ id: groupJid, participants: [
    { id: '987654321@lid', lid: '987654321@lid', pn: '15551234567@s.whatsapp.net', notify: 'Alice' },
    { id: '123456789@lid', lid: '123456789@lid', pn: '15557654321@s.whatsapp.net', notify: 'Bob' },
    { id: '456456456@lid', lid: '456456456@lid', pn: '15550001111@s.whatsapp.net', notify: 'Alice' }
  ] });
  assert.equal(await fixture.adapter.resolvePhoneNumber('@987654321', { groupJid }), '15551234567');
  assert.equal(await fixture.adapter.resolvePhoneNumber('@15557654321', { groupJid }), '15557654321');
  assert.equal(await fixture.adapter.resolvePhoneNumber('Bob', { groupJid }), '15557654321');
  assert.equal(await fixture.adapter.resolvePhoneNumber('Alice', { groupJid }), null);
  assert.equal(fixture.adapter.getChatParticipants(groupJid).find(p => p.name === 'Bob').phoneNumber, '15557654321');
});

test('contact display names remain available through linked PN and LID identifiers', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  fixture.adapter.rememberContacts([{ id: '15551234567@s.whatsapp.net', lid: '987654321@lid', notify: 'Kaito' }]);
  assert.equal(fixture.adapter.getContactName('987654321@lid'), 'Kaito');
  assert.equal(fixture.adapter.getContactName('15551234567@s.whatsapp.net'), 'Kaito');
});

test('live adapter resolves a group LID through participantAlt so the configured owner stays owner', async t => {
  const received = []; const fixture = await setup({ onMessage: message => received.push(message) }); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: '120363025246125486@g.us', participant: '987654321@lid', participantAlt: '15551234567@s.whatsapp.net', id: 'group-owner-lid' },
    message: { conversation: 'Owner message' }
  }] });

  assert.equal(received[0].senderJid, '15551234567@s.whatsapp.net');
  const senderNumber = phoneNumberFromJid(received[0].senderJid);
  const access = evaluateChatAccess({ senderNumber, chatId: received[0].chatId, ownerNumbers: ['15551234567'], policy: null });
  assert.equal(access.role, 'owner');
  assert.equal(access.isOwner, true);
});

test('live adapter resolves inbound group LID from group metadata when participant alternates are absent', async t => {
  const received = [];
  const fixture = await setup({ onMessage: message => received.push(message) });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  const groupJid = '120363025246125486@g.us';
  fixture.socket.groupMetadata = async jid => ({
    id: jid,
    participants: [{ id: '15551234567@s.whatsapp.net', lid: '987654321@lid', pn: '15551234567@s.whatsapp.net' }]
  });
  fixture.socket.findUserId = async lid => ({ lid, phoneNumber: undefined });

  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: groupJid, participant: '987654321@lid', id: 'lid-from-metadata' },
    message: { conversation: 'Owner request' }
  }] });

  assert.equal(received[0].senderJid, '15551234567@s.whatsapp.net');
  assert.equal(fixture.adapter.lidToPhone.get('987654321@lid'), '15551234567@s.whatsapp.net');
});

test('live adapter matches participant aliases when id is missing and consumes sender PN/LID fields', async t => {
  const received = [];
  const fixture = await setup({ onMessage: message => received.push(message) });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  const groupJid = '120363025246125486@g.us';
  const lid = '987654321@lid';
  const phone = '15551234567@s.whatsapp.net';
  fixture.socket.groupMetadata = async jid => ({
    id: jid,
    participants: [{ jid: lid, phoneNumber: phone, notify: 'Nami' }]
  });
  fixture.adapter.rememberGroupMetadata(await fixture.socket.groupMetadata(groupJid));

  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: groupJid, participant: lid, senderLid: lid, senderPn: phone, id: 'sender-alias-fields' },
    message: { conversation: 'Hello from a mapped participant' }
  }] });

  assert.equal(received[0].senderJid, phone);
  assert.equal(fixture.adapter.lidToPhone.get(lid), phone);
  assert.equal(await fixture.adapter.resolvePhoneNumber('@987654321', { groupJid }), '15551234567');
  assert.equal(await fixture.adapter.resolvePhoneNumber('Nami', { groupJid }), '15551234567');
  assert.deepEqual(fixture.adapter.getChatParticipants(groupJid).map(({ name, phoneNumber }) => ({ name, phoneNumber })), [
    { name: 'Nami', phoneNumber: '15551234567' }
  ]);
});

test('live adapter falls back to Plogme findUserId for unresolved direct-chat and group-sender LIDs', async t => {
  const received = [];
  const fixture = await setup({ onMessage: message => received.push(message) });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  const mappings = new Map([
    ['987654321@lid', '15551234567@s.whatsapp.net'],
    ['123456789@lid', '15557654321@s.whatsapp.net']
  ]);
  const lookups = [];
  fixture.socket.findUserId = async lid => {
    lookups.push(lid);
    return { lid, phoneNumber: mappings.get(lid) };
  };

  await fixture.adapter.handleMessages({ type: 'notify', messages: [
    { key: { remoteJid: '987654321@lid', id: 'lid-dm' }, message: { conversation: 'Hi' } },
    { key: { remoteJid: '120363025246125486@g.us', participant: '123456789@lid', id: 'lid-group' }, message: { conversation: 'Hello group' } }
  ] });

  assert.equal(received[0].chatId, '15551234567@s.whatsapp.net');
  assert.equal(received[0].senderJid, '15551234567@s.whatsapp.net');
  assert.equal(received[1].chatId, '120363025246125486@g.us');
  assert.equal(received[1].senderJid, '15557654321@s.whatsapp.net');
  assert.deepEqual(lookups, ['987654321@lid', '123456789@lid']);
  assert.equal(fixture.adapter.lidToPhone.get('123456789@lid'), '15557654321@s.whatsapp.net');
});

test('live adapter links phone-only history contacts to inbound LIDs before sender authorization', async t => {
  const received = [];
  const fixture = await setup({ onMessage: message => received.push(message) });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  const phoneJid = '15551234567@s.whatsapp.net';
  const lid = '987654321@lid';
  fixture.socket.findUserId = async query => query === phoneJid
    ? { lid, phoneNumber: phoneJid }
    : { lid: query, phoneNumber: undefined };

  await fixture.events.emit('messaging-history.set', { contacts: [{ id: phoneJid, name: 'FEX' }] });
  const groupJid = '120363025246125486@g.us';
  fixture.adapter.rememberGroupMetadata({ id: groupJid, participants: [{ id: lid }] });
  await fixture.adapter.handleMessages({ type: 'notify', messages: [{
    key: { remoteJid: groupJid, participant: lid, id: 'contact-cache-lid' },
    message: { conversation: 'Owner request' }
  }] });

  assert.equal(fixture.adapter.lidToPhone.get(lid), phoneJid);
  assert.equal(fixture.adapter.getChatParticipants(groupJid)[0].name, 'FEX');
  assert.equal(received[0].senderJid, phoneJid);
});

test('live adapter leaves unknown LIDs unresolved rather than inventing a phone number', async t => {
  const received = [];
  const fixture = await setup({ onMessage: message => received.push(message) });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.connect();
  fixture.socket.findUserId = async lid => ({ lid, phoneNumber: undefined });

  await fixture.adapter.handleMessages({ type: 'notify', messages: [
    { key: { remoteJid: '987654321@lid', id: 'unknown-lid' }, message: { conversation: 'Hi' } }
  ] });

  assert.equal(received[0].chatId, '987654321@lid');
  assert.equal(received[0].senderJid, '987654321@lid');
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

test('send_media materializes profile_picture URLs into a local media file for /getpp', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    arrayBuffer: async () => Uint8Array.from([255, 216, 255, 217]).buffer
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  fixture.socket.profilePictureUrl = async () => 'https://pps.whatsapp.net/profile-picture-token';
  const profilePic = await fixture.adapter.executeOperation({
    operation: 'profile_picture',
    jid: '123@s.whatsapp.net',
    download: true
  });
  assert.equal(profilePic.path.startsWith(fixture.home), true);

  const sent = await fixture.adapter.executeOperation({
    operation: 'send_media',
    jid: '123@s.whatsapp.net',
    path: profilePic.path,
    mediaType: 'image',
    caption: 'Profile picture'
  });

  assert.deepEqual(sent, { messageId: 'outbound-1', accepted: true, mediaType: 'image' });
  const outbound = fixture.socket.sent.at(-1);
  assert.equal(Buffer.from(outbound.content.image).equals(Buffer.from([255, 216, 255, 217])), true);
  assert.equal(outbound.content.caption, 'Profile picture');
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


test('gateway advertises and dispatches supported media, contact and group operations without exposing socket', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize(); await fixture.adapter.connect(); fixture.adapter.status = 'paired';
  const capabilities = await fixture.adapter.executeOperation({ operation:'discover' });
  for (const method of ['sendMessage','groupMetadata','groupFetchAllParticipating','onWhatsApp','profilePictureUrl','groupParticipantsUpdate','send_media']) assert.equal(capabilities.includes(method), true, `missing ${method}`);
	assert.deepEqual(await fixture.adapter.executeOperation({ operation:'send_text', jid:'1234567890@s.whatsapp.net', text:'Hi' }), { messageId:'outbound-1', accepted:true });
  const media = join(fixture.home,'picture.png'); const { writeFile } = await import('node:fs/promises'); await writeFile(media, Buffer.from([1,2,3]));
	assert.deepEqual(await fixture.adapter.executeOperation({ operation:'send_media', jid:'1234567890@s.whatsapp.net', mediaType:'image', path:media, caption:'Look' }), { messageId:'outbound-1', accepted:true, mediaType:'image' });
  assert.deepEqual(Buffer.from(fixture.socket.sent.at(-1).content.image), Buffer.from([1,2,3]));
  assert.equal(fixture.socket.sent.at(-1).content.caption, 'Look');
	assert.deepEqual(await fixture.adapter.executeOperation({ operation:'sendMessage', socketArgs:['1234567890@s.whatsapp.net', { text:'via generic socket method' }] }), { key:{ id:'outbound-1', remoteJid:'1234567890@s.whatsapp.net' }, content:{ text:'via generic socket method' } });
  assert.deepEqual(await fixture.adapter.executeOperation({ operation:'group_metadata', jid:'group@g.us' }), { id:'group@g.us', subject:'Test group', description:null, owner:null, size:0, announceOnly:false, participants:[], participantsTruncated:false });
  const listed = await fixture.adapter.executeOperation({ operation:'list_groups' });
  assert.deepEqual(listed.groups, [{ id:'group@g.us', subject:'Test group', size:1 }]);
  assert.equal(listed.total, 1);
  assert.equal(JSON.stringify(listed).includes('123@s.whatsapp.net'), false, 'list_groups must not dump participant ids');
  assert.deepEqual(await fixture.adapter.executeOperation({ operation:'contact_lookup', numbers:['12345678'] }), [{ jid:'12345678', exists:true }]);
  assert.deepEqual(await fixture.adapter.executeOperation({ operation:'profile_picture', jid:'123@s.whatsapp.net' }), { url:'https://example.test/123@s.whatsapp.net.jpg' });
  assert.deepEqual(await fixture.adapter.executeOperation({ operation:'group_participants', jid:'group@g.us', numbers:['12345678'], participantAction:'add' }), { jid:'group@g.us', participants:['12345678'], action:'add' });
  await assert.rejects(fixture.adapter.executeOperation({ operation:'not-exposed' }), { code:'WHATSAPP_OPERATION_UNSUPPORTED' });
});

test('live adapter schedules reconnect on close code 0 and maps LIDs from contact updates', async t => {
  const received = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-reconnect-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let connections = 0;
  let events;
  const adapter = new BaileysAdapter({
    home,
    onMessage: message => received.push(message),
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: '15550001111:1@s.whatsapp.net', lid: '999999@lid' } }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => {
      connections += 1;
      events = new Events();
      return { ev: events, end() { this.ended = true; } };
    }
  });
  await adapter.initialize();
  assert.equal(connections, 1);

  await events.emit('contacts.upsert', [{ id: '15551234567@s.whatsapp.net', lid: '555666@lid' }]);
  await adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: '120363025246125486@g.us', participant: '555666@lid', id: 'm1' },
      pushName: 'Sam',
      message: { extendedTextMessage: { text: '@emma check this', contextInfo: { mentionedJid: ['15550001111@s.whatsapp.net'], stanzaId: 'q1', participant: '999999@lid' } } }
    }]
  });
  assert.equal(received[0].senderJid, '15551234567@s.whatsapp.net');
  assert.equal(received[0].meta.pushName, 'Sam');
  assert.equal(received[0].meta.mentionedSelf, true);
  assert.equal(received[0].meta.repliedToSelf, true);

  await events.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 0 } } } });
  assert.equal(adapter.state().state, 'reconnecting');
  await adapter.shutdown();
});

test('gateway resolves inbound/outbound group @mentions cleanly and records media-only activity', async t => {
  const received = [];
  const fixture = await setup({ onMessage: message => received.push(message) });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';

  const groupJid = '120363025246125486@g.us';
  await fixture.events.emit('contacts.upsert', [
    { id: '15551112222@s.whatsapp.net', lid: '120495928283239@lid', notify: 'crysnova' }
  ]);
  fixture.adapter.rememberGroupMetadata({
    id: groupJid,
    subject: 'Mention Test Group',
    size: 2,
    participants: [
      { id: '120495928283239@lid', lid: '120495928283239@lid', phoneNumber: '15551112222@s.whatsapp.net', notify: 'crysnova' },
      { id: '15553334444@s.whatsapp.net', notify: 'Lily' }
    ]
  });
  await fixture.adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: groupJid, participant: '15553334444@s.whatsapp.net', id: 'm-mention' },
      pushName: 'Lily',
      message: { extendedTextMessage: { text: '@120495928283239 help me ooo', contextInfo: { mentionedJid: ['120495928283239@lid'] } } }
    }]
  });
  assert.equal(received[0].text, '@crysnova help me ooo');
  assert.equal(received[0].meta.mentionedOther, true);
  assert.equal(received[0].meta.mentionedSelf, false);

  await fixture.adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: groupJid, participant: '15553334444@s.whatsapp.net', id: 'm-sticker' },
      pushName: 'Lily',
      message: { stickerMessage: { url: 'https://example.test/sticker.webp' } }
    }]
  });
  assert.equal(received[1].meta.mediaKind, 'sticker');
  assert.equal(received[1].meta.isMediaOnly, true);

  await fixture.adapter.sendText(groupJid, 'Hey @crysnova check with @Lily please');
  const lastSent = fixture.socket.sent.at(-1);
  assert.equal(lastSent.jid, groupJid);
  assert.deepEqual(lastSent.content.mentions.sort(), ['120495928283239@lid', '15553334444@s.whatsapp.net'].sort());
  assert.match(lastSent.content.text, /@120495928283239/);
  assert.match(lastSent.content.text, /@15553334444/);
});

test('gateway sends any file type (pdf, zip, sticker, audio, voice audio, document) with automatic mimetype and filename detection', async t => {
  const fixture = await setup();
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';
  const { writeFile } = await import('node:fs/promises');

  const pdfPath = join(fixture.home, 'report.pdf');
  const zipPath = join(fixture.home, 'bundle.zip');
  const voicePath = join(fixture.home, 'note.ogg');
  const stickerPath = join(fixture.home, 'reaction.webp');
  await writeFile(pdfPath, Buffer.from('%PDF-1.4'));
  await writeFile(zipPath, Buffer.from('PK\x03\x04'));
  await writeFile(voicePath, Buffer.from('OggS'));
  await writeFile(stickerPath, Buffer.from('RIFF-webp-sticker'));

  const pdfRes = await fixture.adapter.executeOperation({ operation: 'send_media', jid: '123@s.whatsapp.net', path: pdfPath, caption: 'Here is the report' });
  assert.equal(pdfRes.mediaType, 'document');
  assert.equal(fixture.socket.sent.at(-1).content.fileName, 'report.pdf');
  assert.equal(fixture.socket.sent.at(-1).content.mimetype, 'application/pdf');

  const zipRes = await fixture.adapter.executeOperation({ operation: 'send_file', jid: '123@s.whatsapp.net', path: zipPath });
  assert.equal(zipRes.mediaType, 'document');
  assert.equal(fixture.socket.sent.at(-1).content.fileName, 'bundle.zip');
  assert.equal(fixture.socket.sent.at(-1).content.mimetype, 'application/zip');

  const voiceRes = await fixture.adapter.executeOperation({ operation: 'send_media', jid: '123@s.whatsapp.net', path: voicePath, ptt: true });
  assert.equal(voiceRes.mediaType, 'audio');
  assert.equal(fixture.socket.sent.at(-1).content.ptt, true);
  assert.equal(fixture.socket.sent.at(-1).content.mimetype, 'audio/ogg; codecs=opus');

  const stickerRes = await fixture.adapter.executeOperation({ operation: 'send_media', jid: '123@s.whatsapp.net', path: stickerPath, mediaType: 'sticker' });
  assert.equal(stickerRes.mediaType, 'sticker');
  assert.equal(Buffer.isBuffer(fixture.socket.sent.at(-1).content.sticker), true);
  assert.equal(fixture.socket.sent.at(-1).content.mimetype, 'image/webp');

  const audioStickerRes = await fixture.adapter.executeOperation({ operation: 'send_media', jid: '123@s.whatsapp.net', path: voicePath, mediaType: 'audio', ptt: false });
  assert.equal(audioStickerRes.mediaType, 'audio');
  assert.equal(fixture.socket.sent.at(-1).content.audio.equals(Buffer.from('OggS')), true);
  assert.equal(fixture.socket.sent.at(-1).content.ptt, false);
});

test('baileys adapter inspects existing session credentials on disk and deletes them cleanly', async t => {
  const fixture = await setup({ registered: true });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();

  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(fixture.adapter.authDir, { recursive: true });
  await writeFile(join(fixture.adapter.authDir, 'creds.json'), JSON.stringify({
    registered: true,
    me: { id: '2348124076871:89@s.whatsapp.net', name: 'Emma' },
    platform: 'smba'
  }));

  const sessions = await fixture.adapter.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'baileys');
  assert.equal(sessions[0].phoneNumber, '+2348124076871');
  assert.equal(sessions[0].name, 'Emma');
  assert.equal(sessions[0].registered, true);
  assert.equal(sessions[0].platform, 'smba');
  assert.equal(sessions[0].fileCount >= 1, true);

  const remaining = await fixture.adapter.deleteSession('baileys');
  assert.equal(remaining.length, 1);
  assert.equal(fixture.adapter.state().state, 'unpaired');
  assert.equal(fixture.adapter.state().registered, false);
});

test('baileys adapter reloads authState on startFreshPairing after deleteSession or disconnect', async t => {
  const seenAuth = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-reload-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds: { registered: false }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: config => {
      seenAuth.push(config.auth);
      const events = new Events();
      const sock = { ev: events, requestPairingCode: async () => '9999-1111', logout: async () => {}, end() {} };
      queueMicrotask(() => events.emit('connection.update', { qr: 'qr-token' }));
      return sock;
    }
  });

  await adapter.initialize();
  await adapter.deleteSession('baileys');
  const first = await adapter.startFreshPairing({ phoneNumber: '15551234567' });
  assert.equal(first.code, '9999-1111');
  assert.ok(seenAuth[0]?.creds);

  await adapter.disconnect();
  const second = await adapter.startFreshPairing({ phoneNumber: '15551234567' });
  assert.equal(second.code, '9999-1111');
  assert.ok(seenAuth[1]?.creds);
});

test('baileys adapter wipes stale unregistered creds.me before retrying pairing and handles ws errors safely', async t => {
  const { EventEmitter } = await import('node:events');
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-stale-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  let loadCount = 0;
  let activeWs = null;
  let activeEvents = null;
  const seenMe = [];
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => {
      loadCount += 1;
      return {
        state: { creds: { registered: false, ...(loadCount === 1 ? { me: { id: '15550000000@s.whatsapp.net', name: '~' } } : {}) }, keys: {} },
        saveCreds: async () => {}
      };
    },
    socketFactory: config => {
      seenMe.push(config.auth?.creds?.me || null);
      activeEvents = new Events();
      activeWs = new EventEmitter();
      const sock = {
        ev: activeEvents,
        ws: activeWs,
        requestPairingCode: async () => 'ABCD-EFGH',
        end() {}
      };
      queueMicrotask(() => activeEvents.emit('connection.update', { qr: 'qr-fresh' }));
      return sock;
    }
  });

  await adapter.initialize();
  const pairing = await adapter.startFreshPairing({ phoneNumber: '15551234567' });
  assert.equal(pairing.code, 'ABCD-EFGH');
  assert.equal(seenMe[0], null, 'stale unregistered creds.me must be cleared before connecting');

  const aggErr = new AggregateError([Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })], 'ETIMEDOUT');
  aggErr.code = 'ETIMEDOUT';
  activeWs.emit('error', aggErr);
  assert.equal(adapter.lastErrorCode, 'ETIMEDOUT');
  assert.equal(adapter.preferIPv4, true);
  await adapter.shutdown();
});

test('baileys adapter handles post-pairing 515 restartRequired without error and transitions to paired', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-515-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sockets = [];
  const creds = { registered: false };
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => {
      const events = new Events();
      const sock = {
        ev: events,
        requestPairingCode: async () => 'PAIR-5150',
        end() { this.ended = true; }
      };
      sockets.push({ sock, events });
      if (sockets.length === 1) {
        queueMicrotask(() => events.emit('connection.update', { qr: 'qr-1' }));
      }
      return sock;
    }
  });

  await adapter.initialize();
  const pairing = await adapter.startFreshPairing({ phoneNumber: '15551234567' });
  assert.equal(pairing.code, 'PAIR-5150');

  creds.registered = true;
  await sockets[0].events.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 515 } } } });
  assert.equal(adapter.state().state, 'reconnecting');
  assert.equal(adapter.state().lastErrorCode, null);

  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(sockets.length, 2);
  await sockets[1].events.emit('connection.update', { connection: 'open' });
  assert.equal(adapter.state().state, 'paired');
  assert.equal(adapter.pendingPairingState(), null);
  await adapter.shutdown();
});

test('gateway supports reactions, edits, deletes, read receipts, polls, locations, presence, group updates, quoted replies, and blocks leaked tool output', async t => {
  const received = [];
  const sentOps = [];
  const presenceOps = [];
  const readOps = [];
  const blockOps = [];
  const groupOps = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-protocol-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = new Events();
  const adapter = new BaileysAdapter({
    home,
    onMessage: m => received.push(m),
    authStateLoader: async () => ({ state: { creds: { registered: true }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => ({
      ev: events,
      sendPresenceUpdate: async (state, jid) => { presenceOps.push({ state, jid }); },
      readMessages: async keys => { readOps.push(keys); },
      updateBlockStatus: async (jid, status) => { blockOps.push({ jid, status }); },
      groupUpdateSubject: async (jid, subject) => { groupOps.push({ op: 'subject', jid, subject }); },
      groupUpdateDescription: async (jid, desc) => { groupOps.push({ op: 'description', jid, desc }); },
      groupSettingUpdate: async (jid, setting) => { groupOps.push({ op: 'setting', jid, setting }); },
      groupInviteCode: async jid => `invite-${jid}`,
      sendMessage: async (jid, content, options) => {
        sentOps.push({ jid, content, options });
        return { key: { id: `out-${sentOps.length}`, remoteJid: jid, fromMe: true }, message: content };
      },
      end() {}
    })
  });

  await adapter.initialize();
  adapter.status = 'paired';

  const groupJid = '120363025246125486@g.us';
  const inboundMsg = {
    key: { remoteJid: groupJid, participant: '15551112222@s.whatsapp.net', id: 'in-99', fromMe: false },
    message: { conversation: 'Hi EMMA' }
  };
  await adapter.handleMessages({ type: 'notify', messages: [inboundMsg] });
  assert.equal(received.length, 1);

  // Quoted reply uses cached WAMessage
  await adapter.executeOperation({ operation: 'send_text', jid: groupJid, text: 'Replying directly', quotedMessageId: 'in-99' });
  assert.equal(sentOps.at(-1).options.quoted.key.id, 'in-99');

  // React, edit, delete, mark_read
  await adapter.executeOperation({ operation: 'react', jid: groupJid, messageId: 'in-99', emoji: '🔥' });
  assert.deepEqual(sentOps.at(-1).content.react.text, '🔥');
  assert.equal(sentOps.at(-1).content.react.key.id, 'in-99');

  await adapter.executeOperation({ operation: 'edit_message', jid: groupJid, messageId: 'out-1', text: 'Edited reply' });
  assert.equal(sentOps.at(-1).content.text, 'Edited reply');
  assert.equal(sentOps.at(-1).content.edit.id, 'out-1');

  await adapter.executeOperation({ operation: 'delete_message', jid: groupJid, messageId: 'out-1' });
  assert.equal(sentOps.at(-1).content.delete.id, 'out-1');

  await adapter.executeOperation({ operation: 'mark_read', jid: groupJid, messageIds: ['in-99'] });
  assert.equal(readOps[0][0].id, 'in-99');

  // Poll, location, presence
  await adapter.executeOperation({ operation: 'send_poll', jid: groupJid, question: 'Deploy tonight?', options: ['Yes', 'No'] });
  assert.deepEqual(sentOps.at(-1).content.poll, { name: 'Deploy tonight?', values: ['Yes', 'No'], selectableCount: 1 });

  await adapter.executeOperation({ operation: 'send_location', jid: groupJid, latitude: 6.5244, longitude: 3.3792, name: 'Lagos' });
  assert.equal(sentOps.at(-1).content.location.degreesLatitude, 6.5244);

  await adapter.executeOperation({ operation: 'send_presence', jid: groupJid, state: 'recording' });
  assert.deepEqual(presenceOps.at(-1), { state: 'recording', jid: groupJid });

  // Group update + block/unblock + JSON socketArgs
  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'subject', subject: 'Build Crew' });
  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'setting', setting: 'announcement' });
  const inv = await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'invite_code' });
  assert.equal(inv.code, `invite-${groupJid}`);
  assert.equal(groupOps.length, 2);

  await adapter.executeOperation({ operation: 'block_contact', jid: '15559990000@s.whatsapp.net' });
  await adapter.executeOperation({ operation: 'unblock_contact', jid: '15559990000@s.whatsapp.net' });
  assert.deepEqual(blockOps, [
    { jid: '15559990000@s.whatsapp.net', status: 'block' },
    { jid: '15559990000@s.whatsapp.net', status: 'unblock' }
  ]);

  await adapter.executeOperation({ operation: 'sendMessage', socketArgs: [groupJid, JSON.stringify({ text: 'JSON string parsed' })] });
  assert.equal(sentOps.at(-1).content.text, 'JSON string parsed');

  // Outbound leak firewall rejects raw tool JSON and thinking tags at the socket boundary
  await assert.rejects(
    adapter.sendText(groupJid, JSON.stringify({ write_file: { path: '/index.html', content: '<h1>hi</h1>' } })),
    { code: 'OUTBOUND_LEAK_BLOCKED' }
  );
  await assert.rejects(
    adapter.executeOperation({ operation: 'sendMessage', socketArgs: [groupJid, JSON.stringify({ text: '<tool_call>{"name":"list_files"}</tool_call>' })] }),
    { code: 'OUTBOUND_LEAK_BLOCKED' }
  );
  await assert.rejects(
    adapter.sendText(groupJid, '<think>Internal planning only</think>'),
    { code: 'OUTBOUND_LEAK_BLOCKED' }
  );

  await adapter.shutdown();
});

test('live adapter captures all WhatsApp inbound socket events, populates joiner mentions, deduplicates stubs, and redacts secrets/QR', async t => {
  const capturedEvents = [];
  const receivedMessages = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-all-events-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = new Events();
  const sentOps = [];
  const adapter = new BaileysAdapter({
    home,
    onMessage: m => receivedMessages.push(m),
    onEvent: e => capturedEvents.push(e),
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550000000:1@s.whatsapp.net', lid: '111111@lid' } }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: () => ({
      ev: events,
      user: { id: '15550000000:1@s.whatsapp.net', lid: '111111@lid' },
      groupMetadata: async jid => ({ id: jid, subject: 'Build Crew', participants: [] }),
      sendMessage: async (jid, content, options) => {
        sentOps.push({ jid, content, options });
        return { key: { id: `out-${sentOps.length}`, remoteJid: jid, fromMe: true }, message: content };
      },
      end() {}
    })
  });

  await adapter.initialize();
  adapter.status = 'paired';
  await events.emit('connection.update', { connection: 'open' });

  const { ALL_WHATSAPP_INBOUND_EVENTS } = await import('../apps/gateway/baileys.mjs');
  for (const eventName of ALL_WHATSAPP_INBOUND_EVENTS) {
    assert.equal((events.handlers.get(eventName) || []).length >= 1, true, `missing socket listener for ${eventName}`);
  }

  // 1. Secret material and QR codes are redacted in normalized events
  await events.emit('creds.update', { noiseKey: { private: 'secret' }, registrationId: 42 });
  const credsEvent = capturedEvents.find(e => e.event === 'creds.update');
  assert.equal(credsEvent.actionable, false);
  assert.equal(JSON.stringify(credsEvent).includes('noiseKey'), false);

  await events.emit('connection.update', { qr: 'raw-qr-secret-token' });
  const qrEvent = capturedEvents.find(e => e.event === 'connection.update' && e.action === 'qr');
  assert.equal(qrEvent.data.qr, '[REDACTED]');

  // 2. Group join event with object-shaped participant + LID/PN + display name populates caches and @mentions
  const groupJid = '120363025246125486@g.us';
  await events.emit('group-participants.update', {
    id: groupJid,
    author: '15551234567@s.whatsapp.net',
    action: 'add',
    participants: [{ id: '9988776655@lid', lid: '9988776655@lid', phoneNumber: '15559876543@s.whatsapp.net', notify: 'Zara' }]
  });
  const joinEvent = capturedEvents.find(e => e.event === 'group-participants.update' && e.action === 'add');
  assert.ok(joinEvent);
  assert.equal(joinEvent.actionable, true);
  assert.equal(joinEvent.fromSelf, false);
  assert.equal(joinEvent.subject, 'Build Crew');
  assert.equal(joinEvent.participants[0].name, 'Zara');
  assert.equal(joinEvent.participants[0].phoneNumber, '15559876543');
  assert.match(joinEvent.summary, /Zara joined Build Crew/);

  // Sending a welcome immediately resolves @Zara to native mention
  await adapter.sendText(groupJid, 'Welcome @Zara!');
  assert.deepEqual(sentOps.at(-1).content.mentions, ['9988776655@lid']);

  // Duplicate stub emitted right after group-participants.update is deduplicated as non-actionable
  await events.emit('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { remoteJid: groupJid, id: 'stub-join-1', fromMe: false },
      messageStubType: 27, // GROUP_PARTICIPANT_ADD
      messageStubParameters: ['15559876543@s.whatsapp.net']
    }]
  });
  const dupStubEvent = capturedEvents.find(e => e.eventId === `stub:${groupJid}:stub-join-1`);
  assert.equal(dupStubEvent.action, 'GROUP_PARTICIPANT_ADD');
  assert.equal(dupStubEvent.actionable, false);
  assert.equal(dupStubEvent.data.duplicateOfGroupEvent, true);

  // 3. Join requests, group updates, calls, reactions, poll votes, presence, and append history are all captured
  await events.emit('group.join-request', { id: groupJid, participant: '15553339999@s.whatsapp.net', action: 'created', method: 'invite_link' });
  await events.emit('groups.update', [{ id: groupJid, subject: 'Build Crew v2' }]);
  await events.emit('call', [{ id: 'call-1', from: '15552223333@s.whatsapp.net', status: 'offer', isVideo: false, isGroup: false }]);
  await events.emit('messages.reaction', [{ key: { remoteJid: groupJid, id: 'm1' }, reaction: { key: { participant: '15551234567@s.whatsapp.net', fromMe: false }, text: '🚀' } }]);
  await events.emit('poll.vote', [{ pollCreationMessageKey: { remoteJid: groupJid, id: 'p1' }, voter: '15551234567@s.whatsapp.net', selectedOptions: [new Uint8Array([1])] }]);
  await events.emit('presence.update', { id: groupJid, presences: { '15551234567@s.whatsapp.net': { lastKnownPresence: 'composing' } } });
  await events.emit('messages.upsert', { type: 'append', messages: [{ key: { remoteJid: groupJid, id: 'hist-1' }, message: { conversation: 'synced' } }] });

  assert.equal(capturedEvents.some(e => e.event === 'group.join-request' && e.actionable === true), true);
  assert.equal(capturedEvents.some(e => e.event === 'groups.update' && e.subject === 'Build Crew v2' && e.actionable === true), true);
  assert.equal(capturedEvents.some(e => e.event === 'call' && e.action === 'offer' && e.actionable === true), true);
  assert.equal(capturedEvents.some(e => e.event === 'messages.reaction' && e.action === 'react' && e.actionable === true), true);
  assert.equal(capturedEvents.some(e => e.event === 'poll.vote' && e.actionable === true), true);
  assert.equal(capturedEvents.some(e => e.event === 'presence.update' && e.actionable === false), true);
  assert.equal(capturedEvents.some(e => e.event === 'messages.upsert' && e.action === 'append:conversation' && e.actionable === false), true);
  // Existing onMessage contract must still ignore type: 'append'
  assert.equal(receivedMessages.some(m => m.messageId === 'hist-1'), false);

  await adapter.shutdown();
});

test('live adapter identifies exact inbound message/socket protocol types and emits outbound events for sends and mutations', async t => {
  const { writeFile } = await import('node:fs/promises');
  const capturedEvents = [];
  const receivedMessages = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-exact-events-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = new Events();
  const groupJid = '120363025246125486@g.us';
  const dmJid = '15551234567@s.whatsapp.net';
  let sendSeq = 0;

  const adapter = new BaileysAdapter({
    home,
    onMessage: m => receivedMessages.push(m),
    onEvent: e => capturedEvents.push(e),
    mediaDownloader: async () => Buffer.from('ogg-voice-or-img'),
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550000000:1@s.whatsapp.net', lid: '111111@lid' } }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: () => ({
      ev: events,
      user: { id: '15550000000:1@s.whatsapp.net', lid: '111111@lid' },
      groupMetadata: async jid => ({ id: jid, subject: 'Build Crew', participants: [] }),
      sendMessage: async (jid, content) => {
        sendSeq += 1;
        return { key: { id: `out-exact-${sendSeq}`, remoteJid: jid, fromMe: true }, message: content };
      },
      readMessages: async () => {},
      sendPresenceUpdate: async () => {},
      groupParticipantsUpdate: async (jid, participants, action) => ({ jid, participants, action }),
      groupUpdateSubject: async () => {},
      updateBlockStatus: async () => {},
      end() {}
    })
  });

  await adapter.initialize();
  adapter.status = 'paired';
  await events.emit('connection.update', { connection: 'open' });

  // Inbound text, voice note (ptt), and view-once image retain exact socket/protocol types without breaking enumerable keys
  await events.emit('messages.upsert', {
    type: 'notify',
    messages: [{ key: { remoteJid: dmJid, id: 'in-txt-1', fromMe: false }, message: { conversation: 'hi emma' }, messageTimestamp: 100 }]
  });
  await events.emit('messages.upsert', {
    type: 'notify',
    messages: [{ key: { remoteJid: dmJid, id: 'in-ptt-1', fromMe: false }, message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, mediaKey: 'k' } }, messageTimestamp: 101 }]
  });
  await events.emit('messages.upsert', {
    type: 'notify',
    messages: [{ key: { remoteJid: dmJid, id: 'in-vo-1', fromMe: false, isViewOnce: true }, message: { viewOnceMessageV2: { message: { imageMessage: { mimetype: 'image/jpeg', mediaKey: 'k2' } } } }, messageTimestamp: 102 }]
  });

  assert.deepEqual(Object.keys(receivedMessages[0]), ['messageId', 'chatId', 'senderJid', 'text', 'timestamp', 'rawType']);
  assert.equal(receivedMessages[0].meta.waMessageType, 'conversation');
  assert.equal(receivedMessages[1].meta.waMessageType, 'audioMessage');
  assert.equal(receivedMessages[1].meta.isVoiceNote, true);
  assert.equal(receivedMessages[2].meta.waMessageType, 'imageMessage');
  assert.deepEqual(receivedMessages[2].meta.wrapperTypes, ['viewOnceMessageV2']);

  await new Promise(resolveWait => setTimeout(resolveWait, 10));
  const inboundTxtEv = capturedEvents.find(e => e.direction === 'inbound' && e.messageId === 'in-txt-1');
  const inboundPttEv = capturedEvents.find(e => e.direction === 'inbound' && e.messageId === 'in-ptt-1');
  const inboundVoEv = capturedEvents.find(e => e.direction === 'inbound' && e.messageId === 'in-vo-1');
  assert.equal(inboundTxtEv?.socketEvent, 'messages.upsert');
  assert.equal(inboundTxtEv?.protocolType, 'conversation');
  assert.equal(inboundPttEv?.protocolType, 'audioMessage');
  assert.equal(inboundPttEv?.data?.isVoiceNote, true);
  assert.equal(inboundVoEv?.protocolType, 'imageMessage');
  assert.equal(inboundVoEv?.data?.isViewOnce, true);

  // Inbound messages.update, messages.delete, message-receipt.update, presence.update
  await events.emit('messages.update', [{ key: { remoteJid: dmJid, id: 'in-txt-1', fromMe: false }, update: { message: { editedMessage: { message: { conversation: 'edited hi' } } } } }]);
  await events.emit('messages.delete', { keys: [{ remoteJid: dmJid, id: 'in-txt-1', fromMe: false }] });
  await events.emit('message-receipt.update', [{ key: { remoteJid: dmJid, id: 'out-1', fromMe: true }, receipt: { userJid: dmJid, readTimestamp: 12345 } }]);
  await events.emit('presence.update', { id: dmJid, presences: { [dmJid]: { lastKnownPresence: 'composing' } } });

  assert.equal(capturedEvents.some(e => e.socketEvent === 'messages.update' && e.protocolType === 'protocolMessage.MESSAGE_EDIT' && e.action === 'message_edit'), true);
  assert.equal(capturedEvents.some(e => e.socketEvent === 'messages.delete' && e.protocolType === 'protocolMessage.REVOKE' && e.action === 'delete'), true);
  assert.equal(capturedEvents.some(e => e.socketEvent === 'message-receipt.update' && e.protocolType === 'receipt.read' && e.action === 'read'), true);
  assert.equal(capturedEvents.some(e => e.socketEvent === 'presence.update' && e.protocolType === 'presence.composing' && e.action === 'composing'), true);

  // Outbound operations keep exact return contracts while emitting exact outbound events
  const sendRes = await adapter.sendText(groupJid, 'Hey crew');
  assert.deepEqual(sendRes, { messageId: 'out-exact-1', accepted: true });

  const voiceFile = join(home, 'reply.ogg');
  await writeFile(voiceFile, Buffer.from('OggS'));
  const voiceRes = await adapter.executeOperation({ operation: 'send_media', jid: groupJid, mediaType: 'audio', ptt: true, path: voiceFile });
  assert.deepEqual(voiceRes, { messageId: 'out-exact-2', accepted: true, mediaType: 'audio' });

  await adapter.executeOperation({ operation: 'react', jid: groupJid, messageId: 'in-txt-1', emoji: '🔥' });
  await adapter.executeOperation({ operation: 'edit_message', jid: groupJid, messageId: 'out-exact-1', text: 'Hey crew (edited)' });
  await adapter.executeOperation({ operation: 'delete_message', jid: groupJid, messageId: 'out-exact-1' });
  await adapter.executeOperation({ operation: 'mark_read', jid: groupJid, messageIds: ['in-txt-1'] });
  await adapter.executeOperation({ operation: 'send_poll', jid: groupJid, question: 'Ship?', options: ['Yes', 'No'] });
  await adapter.executeOperation({ operation: 'send_presence', jid: groupJid, state: 'recording' });
  await adapter.executeOperation({ operation: 'group_participants', jid: groupJid, numbers: ['15559876543'], participantAction: 'add' });
  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'subject', subject: 'Renamed Crew' });
  await adapter.executeOperation({ operation: 'block_contact', jid: '15559990000@s.whatsapp.net' });

  await new Promise(resolveWait => setTimeout(resolveWait, 10));
  const outbound = capturedEvents.filter(e => e.direction === 'outbound');
  assert.equal(outbound.some(e => e.event === 'outbound.message' && e.socketEvent === 'messages.upsert' && e.protocolType === 'conversation' && e.messageId === 'out-exact-1'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.voice_note' && e.socketEvent === 'messages.upsert' && e.protocolType === 'audioMessage (ptt)' && e.operation === 'send_media'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.reaction' && e.socketEvent === 'messages.reaction' && e.protocolType === 'reactionMessage' && e.action === 'react'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.edit' && e.socketEvent === 'messages.update' && e.protocolType === 'protocolMessage.MESSAGE_EDIT'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.delete' && e.socketEvent === 'messages.delete' && e.protocolType === 'protocolMessage.REVOKE'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.read_receipt' && e.socketEvent === 'message-receipt.update' && e.protocolType === 'receipt.read'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.poll' && e.socketEvent === 'messages.upsert' && e.protocolType === 'pollCreationMessage'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.presence' && e.socketEvent === 'presence.update' && e.protocolType === 'presence.recording'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.group_participants' && e.socketEvent === 'group-participants.update' && e.protocolType === 'group-participants.add'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.group_update' && e.socketEvent === 'groups.update' && e.protocolType === 'groups.update.subject'), true);
  assert.equal(outbound.some(e => e.event === 'outbound.blocklist' && e.socketEvent === 'blocklist.update' && e.protocolType === 'blocklist.block'), true);

  await adapter.shutdown();
});

test('sendText includes richPreview when sending messages with links, and document attachments support diverse document types', async t => {
  const fixture = await setup(); t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();
  await fixture.adapter.connect();
  fixture.adapter.status = 'paired';

  let sentContent = null;
  fixture.socket.sendMessage = async (jid, content, options) => {
    sentContent = content;
    return { key: { id: 'out-link-1' } };
  };

  await fixture.adapter.sendText('15551234567@s.whatsapp.net', 'Check out https://example.com/docs');
  assert.equal(sentContent.richPreview, true);
  assert.equal(sentContent.text, 'Check out https://example.com/docs');

  // Test document extraction & mimetype inference for diverse types (.xlsx, .docx, .epub, .zip)
  const docMsg = {
    key: { remoteJid: '15551234567@s.whatsapp.net', id: 'in-doc-1' },
    message: {
      documentMessage: {
        mimetype: 'application/octet-stream',
        fileName: 'report.xlsx',
        fileLength: 1024,
        mediaKey: Buffer.from('key'),
        directPath: '/path'
      }
    }
  };

  let downloadedMessage = null;
  fixture.adapter.mediaDownloader = async (msg) => {
    downloadedMessage = msg;
    return Buffer.from('PK...xlsx');
  };

  const attachment = await fixture.adapter.extractInboundAttachment(docMsg, docMsg.message, 'document', { mediaMessageKey: 'documentMessage' });
  assert.equal(attachment.mimetype, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(attachment.fileName, 'report.xlsx');
  assert.equal(attachment.downloaded, true);

  await fixture.adapter.shutdown();
});

test('gateway executes CODY internal WhatsApp operations cleanly (tags, profile/group pics, pins, chatModify, requests, privacy, JID/LID, statuses, channels, communities, call links)', async t => {
  const calls = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-cody-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = new Events();
  const groupJid = '120363025246125486@g.us';
  const adminJid = '15551112222@s.whatsapp.net';
  const memberJid = '15553334444@s.whatsapp.net';
  const botJid = '15550000001@s.whatsapp.net';

  const mockSock = {
    user: { id: botJid },
    ev: { on: (name, fn) => events.on(name, fn), removeAllListeners: () => {} },
    end: () => {},
    sendPresenceUpdate: async () => {},
    sendMessage: async (jid, content, opts) => {
      calls.push({ m: 'sendMessage', jid, content, opts });
      return { key: { id: `SENT-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    groupMetadata: async jid => ({
      id: jid,
      subject: 'CODY Lab',
      owner: adminJid,
      participants: [
        { id: botJid, admin: 'admin' },
        { id: adminJid, admin: 'superadmin' },
        { id: memberJid, admin: null }
      ]
    }),
    groupCreate: async (subject, members) => { calls.push({ m: 'groupCreate', subject, members }); return { id: '99999@g.us', subject, participants: [] }; },
    groupAcceptInvite: async code => { calls.push({ m: 'groupAcceptInvite', code }); return groupJid; },
    groupGetInviteInfo: async code => { calls.push({ m: 'groupGetInviteInfo', code }); return { id: groupJid, subject: 'CODY Lab', size: 3 }; },
    groupInviteCode: async () => 'INVITE999',
    groupRequestParticipantsList: async () => [{ jid: '15556667777@s.whatsapp.net' }],
    groupRequestParticipantsUpdate: async (jid, list, act) => { calls.push({ m: 'groupRequestParticipantsUpdate', jid, list, act }); return [{ status: '200' }]; },
    groupJoinApprovalMode: async (jid, mode) => { calls.push({ m: 'groupJoinApprovalMode', jid, mode }); },
    groupMemberAddMode: async (jid, mode) => { calls.push({ m: 'groupMemberAddMode', jid, mode }); },
    toggleGroupHistory: async (jid, enabled) => { calls.push({ m: 'toggleGroupHistory', jid, enabled }); },
    updateMemberLabel: async (jid, label) => { calls.push({ m: 'updateMemberLabel', jid, label }); },
    updateProfilePicture: async (jid, buf, dims) => { calls.push({ m: 'updateProfilePicture', jid, size: buf.length, dims }); },
    removeProfilePicture: async jid => { calls.push({ m: 'removeProfilePicture', jid }); },
    updateProfileName: async name => { calls.push({ m: 'updateProfileName', name }); },
    updateProfileStatus: async status => { calls.push({ m: 'updateProfileStatus', status }); },
    findUserId: async q => ({ lid: '777888999@lid', phoneNumber: '15553334444@s.whatsapp.net', q }),
    onWhatsApp: async num => [{ exists: true, jid: `${num}@s.whatsapp.net` }],
    fetchStatus: async (...targets) => targets.map(jid => ({ jid, status: 'Active bio' })),
    fetchPrivacySettings: async () => ({ last: 'contacts', online: 'match_last_seen' }),
    updateLastSeenPrivacy: async val => { calls.push({ m: 'updateLastSeenPrivacy', val }); },
    fetchBlocklist: async () => ['15559998888@s.whatsapp.net'],
    addToFavorites: async jids => { calls.push({ m: 'addToFavorites', jids }); return { ok: true }; },
    removeFromFavorites: async jids => { calls.push({ m: 'removeFromFavorites', jids }); return { ok: true }; },
    star: async (jid, keys, star) => { calls.push({ m: 'star', jid, keys, star }); },
    chatModify: async (mod, jid) => { calls.push({ m: 'chatModify', mod, jid }); },
    sendGroupStatus: async (jid, content) => { calls.push({ m: 'sendGroupStatus', jid, content }); return { key: { id: 'GST-1' } }; },
    sendStatus: async (content, opts) => { calls.push({ m: 'sendStatus', content, opts }); return { key: { id: 'ST-1' } }; },
    likeStatus: async (target, emoji) => { calls.push({ m: 'likeStatus', target, emoji }); return { ok: true }; },
    createCallLink: async media => { calls.push({ m: 'createCallLink', media }); return 'CALLTOK123'; },
    newsletterSubscribed: async () => [{ id: '120363999@newsletter', name: 'Updates' }],
    newsletterCreate: async (name, desc) => ({ id: '120363888@newsletter', name, desc }),
    communityFetchAllParticipating: async () => ({ '123@g.us': { id: '123@g.us', subject: 'Builders' } }),
    communityMetadata: async jid => ({ id: jid, subject: 'Builders' }),
    reportUser: async (jid, reason) => { calls.push({ m: 'reportUser', jid, reason }); return { ok: true }; }
  };

  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: botJid } }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => mockSock,
    versionFetcher: async () => ({ version: [2, 3000, 1030000000] })
  });
  await adapter.initialize();
  await adapter.connect();
  adapter.status = 'paired';

  // Populate recent message cache so 'quoted'/'latest' lookups work
  adapter.rememberMessageKey({ remoteJid: groupJid, id: 'MSG-LATEST-1', fromMe: false }, { key: { remoteJid: groupJid, id: 'MSG-LATEST-1', fromMe: false }, message: { conversation: 'hi' }, messageTimestamp: 1700000000 }, groupJid);

  // @all visible + @all hidetag (native mentionAll, no mass enumeration) + @admins
  await adapter.executeOperation({ operation: 'send_text', jid: groupJid, text: 'Standup', mentions: ['@all'], hidetag: 'false' });
  const visAll = calls.at(-1);
  assert.equal(visAll.content.mentionAll, true);
  assert.equal(visAll.content.mentions, undefined);
  assert.equal(visAll.content.text, '@all Standup');

  await adapter.executeOperation({ operation: 'send_text', jid: groupJid, text: 'Silent ping', mentions: ['@all'], hidetag: true });
  const silentAll = calls.at(-1);
  assert.equal(silentAll.content.text, 'Silent ping');
  assert.equal(silentAll.content.mentionAll, true);
  assert.equal(silentAll.content.mentions, undefined);

  await adapter.executeOperation({ operation: 'send_text', jid: groupJid, text: 'Admins check', mentions: ['@admins'] });
  assert.deepEqual(calls.at(-1).content.mentions, [adminJid]);

  // Image file for profile pic + viewOnce media
  const imgFile = join(home, 'avatar.jpg');
  await writeFile(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  const hdSet = await adapter.executeOperation({ operation: 'set_profile_picture', jid: groupJid, path: imgFile, hd: 'true' });
  assert.equal(hdSet.hd, true);
  assert.deepEqual(calls.at(-1), { m: 'updateProfilePicture', jid: groupJid, size: 4, dims: { hd: true } });

  const stdSet = await adapter.executeOperation({ operation: 'set_profile_picture', path: imgFile, hd: 'false' });
  assert.equal(stdSet.jid, botJid);
  assert.equal(stdSet.hd, false);
  assert.equal(calls.at(-1).dims, undefined);

  await adapter.executeOperation({ operation: 'remove_profile_picture', jid: 'self' });
  assert.deepEqual(calls.at(-1), { m: 'removeProfilePicture', jid: botJid });

  await adapter.executeOperation({ operation: 'send_media', jid: groupJid, path: imgFile, viewOnce: 'true', caption: 'Secret' });
  assert.equal(calls.at(-1).content.viewOnce, true);

  await adapter.executeOperation({ operation: 'send_poll', jid: groupJid, question: 'Lunch?', options: 'Tacos|Pizza|Sushi', selectableCount: '2' });
  assert.deepEqual(calls.at(-1).content.poll, { name: 'Lunch?', values: ['Tacos', 'Pizza', 'Sushi'], selectableCount: 2 });

  // Group lifecycle, extended settings, requests, JID resolver, privacy, pins, stars, chatModify
  await adapter.executeOperation({ operation: 'group_create', subject: 'New Squad', numbers: '15551112222,15553334444' });
  assert.equal(calls.at(-1).members.length, 2);

  const joined = await adapter.executeOperation({ operation: 'group_join', inviteCode: 'https://chat.whatsapp.com/ABC123XYZ' });
  assert.equal(joined.code, 'ABC123XYZ');

  const invInfo = await adapter.executeOperation({ operation: 'group_invite_info', inviteCode: 'https://chat.whatsapp.com/ABC123XYZ' });
  assert.equal(invInfo.subject, 'CODY Lab');

  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'approval_mode', setting: 'on' });
  assert.deepEqual(calls.at(-1), { m: 'groupJoinApprovalMode', jid: groupJid, mode: 'on' });

  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'member_add_mode', setting: 'all_member_add' });
  assert.deepEqual(calls.at(-1), { m: 'groupMemberAddMode', jid: groupJid, mode: 'all_member_add' });

  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'history', enabled: 'false' });
  assert.deepEqual(calls.at(-1), { m: 'toggleGroupHistory', jid: groupJid, enabled: false });

  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'member_label', label: 'Core Dev' });
  assert.deepEqual(calls.at(-1), { m: 'updateMemberLabel', jid: groupJid, label: 'Core Dev' });

  const reqList = await adapter.executeOperation({ operation: 'group_requests', jid: groupJid, action: 'list' });
  assert.equal(reqList.count, 1);
  await adapter.executeOperation({ operation: 'group_requests', jid: groupJid, action: 'approve' });
  assert.deepEqual(calls.at(-1).list, ['15556667777@s.whatsapp.net']);

  await adapter.executeOperation({ operation: 'update_profile', name: 'EMMA Pro', status: 'Online' });
  assert.equal(calls.some(c => c.m === 'updateProfileName' && c.name === 'EMMA Pro'), true);
  assert.equal(calls.some(c => c.m === 'updateProfileStatus' && c.status === 'Online'), true);

  const resolved = await adapter.executeOperation({ operation: 'resolve_jid', query: 'https://wa.me/15553334444' });
  assert.equal(resolved.phoneNumber, '15553334444');
  assert.equal(resolved.lid, '777888999@lid');

  const privGet = await adapter.executeOperation({ operation: 'privacy_settings' });
  assert.equal(privGet.settings.last, 'contacts');
  await adapter.executeOperation({ operation: 'privacy_settings', feature: 'last_seen', value: 'none' });
  assert.deepEqual(calls.at(-1), { m: 'updateLastSeenPrivacy', val: 'none' });

  const blk = await adapter.executeOperation({ operation: 'blocklist' });
  assert.equal(blk.count, 1);
  await adapter.executeOperation({ operation: 'favorites', action: 'add', numbers: '15553334444' });
  assert.deepEqual(calls.at(-1).jids, ['15553334444@s.whatsapp.net']);

  adapter.rememberMessageKey({ remoteJid: groupJid, id: 'MSG-LATEST-1', fromMe: false }, { key: { remoteJid: groupJid, id: 'MSG-LATEST-1', fromMe: false }, message: { conversation: 'hi' }, messageTimestamp: 1700000000 }, groupJid);
  await adapter.executeOperation({ operation: 'pin_message', jid: groupJid, messageId: 'latest', duration: '24h' });
  assert.deepEqual(calls.at(-1).content, { pin: { remoteJid: groupJid, id: 'MSG-LATEST-1', fromMe: false }, type: 1, time: 86400 });

  await adapter.executeOperation({ operation: 'star_message', jid: groupJid, messageId: 'quoted', action: 'star' });
  assert.deepEqual(calls.at(-1), { m: 'star', jid: groupJid, keys: [{ id: 'MSG-LATEST-1', fromMe: false }], star: true });

  await adapter.executeOperation({ operation: 'chat_modify', jid: groupJid, chatAction: 'clear' });
  assert.equal(calls.at(-1).mod.clear, true);
  await adapter.executeOperation({ operation: 'chat_modify', jid: groupJid, chatAction: 'mute', duration: 'off' });
  assert.deepEqual(calls.at(-1).mod, { mute: null });

  await adapter.executeOperation({ operation: 'group_status', jid: groupJid, text: 'Release live!' });
  assert.equal(calls.at(-1).content.text, 'Release live!');
  await adapter.executeOperation({ operation: 'status_post', text: 'Morning!', backgroundColor: '#112233' });
  assert.equal(calls.at(-1).opts.backgroundColor, '#112233');
  await adapter.executeOperation({ operation: 'status_action', jid: groupJid, messageId: 'latest', action: 'like', emoji: '🔥' });
  assert.equal(calls.at(-1).emoji, '🔥');

  const callLink = await adapter.executeOperation({ operation: 'call_link', mediaType: 'audio' });
  assert.equal(callLink.url, 'https://call.whatsapp.com/voice/CALLTOK123');

  const channels = await adapter.executeOperation({ operation: 'newsletter_action', action: 'subscribed' });
  assert.equal(channels.channels.length, 1);
  const communities = await adapter.executeOperation({ operation: 'community_action', action: 'list' });
  assert.equal(Boolean(communities.communities['123@g.us']), true);
  await adapter.executeOperation({ operation: 'report_whatsapp', jid: memberJid, reason: 'spam' });
  assert.deepEqual(calls.at(-1), { m: 'reportUser', jid: memberJid, reason: 'spam' });

  await adapter.shutdown();
});

test('gateway executes expanded 500-command CODY/gitplog operations (forwarding, device, online, vcard, events, themes, sticker react, AI, business, account)', async t => {
  const calls = [];
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-cody2-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const events = new Events();
  const groupJid = '120363025246125486@g.us';
  const dmJid = '15553334444@s.whatsapp.net';
  const adminJid = '15551112222@s.whatsapp.net';
  const botJid = '15550000001@s.whatsapp.net';
  const chJid = '120363999@newsletter';

  const mockSock = {
    user: { id: botJid },
    ev: { on: (name, fn) => events.on(name, fn), removeAllListeners: () => {} },
    end: () => {},
    sendPresenceUpdate: async () => {},
    presenceSubscribe: async jid => { calls.push({ m: 'presenceSubscribe', jid }); },
    sendMessage: async (jid, content, opts) => {
      calls.push({ m: 'sendMessage', jid, content, opts });
      return { key: { id: `SENT-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    relayMessage: async (jid, payload, opts) => {
      calls.push({ m: 'relayMessage', jid, payload, opts });
      return `RELAY-${calls.length}`;
    },
    groupMetadata: async jid => ({
      id: jid,
      subject: 'CODY Lab',
      owner: adminJid,
      participants: [
        { id: adminJid, admin: 'superadmin', notify: 'Admin' },
        { id: dmJid, admin: null, notify: 'Sam' }
      ]
    }),
    groupSettingUpdate: async (jid, setting) => { calls.push({ m: 'groupSettingUpdate', jid, setting }); },
    groupRevokeInvite: async jid => { calls.push({ m: 'groupRevokeInvite', jid }); return 'REVOKED123'; },
    groupGetInviteInfo: async code => ({ id: groupJid, subject: 'CODY Lab', size: 2, code }),
    sendGroupStatus: async (jid, content) => { calls.push({ m: 'sendGroupStatus', jid, content }); return { key: { id: 'GST-LINK-1' } }; },
    newsletterMetadata: async (type, key) => ({ id: chJid, type, key, name: 'CODY Feed' }),
    sendNewsletterStatus: async (jid, content) => { calls.push({ m: 'sendNewsletterStatus', jid, content }); return { key: { id: 'CHST-1' } }; },
    newsletterUpdatePicture: async (jid, buf) => { calls.push({ m: 'newsletterUpdatePicture', jid, size: buf.length }); },
    newsletterRemovePicture: async jid => { calls.push({ m: 'newsletterRemovePicture', jid }); },
    newsletterFetchMessages: async (jid, count) => [{ key: { id: 'NL-1' }, jid, count }],
    newsletterSubscribers: async jid => ({ jid, subscribers: 42 }),
    newsletterLeave: async jid => { calls.push({ m: 'newsletterLeave', jid }); },
    setGroupColorScheme: async (jid, id, opts) => { calls.push({ m: 'setGroupColorScheme', jid, id, opts }); return { ok: true }; },
    setDirectChatColorScheme: async (jid, id, opts) => { calls.push({ m: 'setDirectChatColorScheme', jid, id, opts }); return { ok: true }; },
    setGroupWallpaper: async (jid, img, opts) => { calls.push({ m: 'setGroupWallpaper', jid, img, opts }); return { ok: true }; },
    resetGroupWallpaper: async (jid, opts) => { calls.push({ m: 'resetGroupWallpaper', jid, opts }); return { ok: true }; },
    setDirectChatWallpaper: async (jid, img, opts) => { calls.push({ m: 'setDirectChatWallpaper', jid, img, opts }); return { ok: true }; },
    resetDirectChatWallpaper: async (jid, opts) => { calls.push({ m: 'resetDirectChatWallpaper', jid, opts }); return { ok: true }; },
    addOrEditContact: async (jid, payload) => { calls.push({ m: 'addOrEditContact', jid, payload }); return { ok: true }; },
    removeContact: async jid => { calls.push({ m: 'removeContact', jid }); return { ok: true }; },
    fetchDisappearingDuration: async jid => ({ jid, duration: 604800 }),
    getBotListV2: async () => [{ jid: '867051314767696@bot', name: 'Meta AI' }],
    getBotProfile: async id => ({ id, name: 'Meta AI' }),
    aiGroupCreate: async (subject, bots) => ({ id: 'ai-grp-1@g.us', subject, bots }),
    aiGroupMetadata: async jid => ({ id: jid, subject: 'AI Squad' }),
    aiGroupAddBot: async (jid, bot) => ({ jid, bot, added: true }),
    aiPrompt: async (jid, prompt) => ({ jid, prompt, replied: true }),
    aiGroupLeave: async jid => { calls.push({ m: 'aiGroupLeave', jid }); },
    getBusinessProfile: async jid => ({ jid, description: 'EMMA Biz' }),
    updateBusinessProfile: async p => { calls.push({ m: 'updateBusinessProfile', p }); return { ok: true }; },
    updateCoverPhoto: async buf => { calls.push({ m: 'updateCoverPhoto', size: buf.length }); return { ok: true }; },
    removeCoverPhoto: async () => { calls.push({ m: 'removeCoverPhoto' }); return { ok: true }; },
    getCatalog: async q => ({ data: [{ id: 'PROD-1', name: 'Widget' }], query: q }),
    getCollections: async (jid, limit) => ({ collections: [{ id: 'COL-1', limit, jid }] }),
    productCreate: async p => ({ id: 'PROD-NEW', ...p }),
    addChatLabel: async (jid, labelId) => { calls.push({ m: 'addChatLabel', jid, labelId }); return { ok: true }; },
    addOrEditQuickReply: async qr => { calls.push({ m: 'addOrEditQuickReply', qr }); return qr; },
    getMyUsername: async () => ({ username: 'emma_bot' }),
    checkUsername: async u => ({ username: u, available: true }),
    setUsername: async u => ({ username: u, updated: true }),
    checkStatusWA: async p => ({ phone: p, status: 'active' }),
    checkNumberAvailable: async p => ({ phone: p, available: true }),
    resyncAppState: async (cols, init) => { calls.push({ m: 'resyncAppState', cols, init }); },
    fetchMessageHistory: async (count, oldest) => ({ count, oldest, synced: true }),
    getReachabilitySettings: async () => ({ allowNonContacts: true }),
    getStatusPrivacy: async () => ({ setting: 'contacts' }),
    groupCall: async (jid, list, opts) => ({ jid, list, opts, started: true })
  };

  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: botJid } }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => mockSock,
    versionFetcher: async () => ({ version: [2, 3000, 1030000000] })
  });
  await adapter.initialize();
  await adapter.connect();
  adapter.status = 'paired';

  // Img file fixture
  const imgFile = join(home, 'wall.jpg');
  await writeFile(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

  // Cache messages including a Lottie sticker message
  adapter.rememberMessageKey(
    { remoteJid: groupJid, id: '3EB0123456ABCDEF', fromMe: false },
    { key: { remoteJid: groupJid, id: '3EB0123456ABCDEF', fromMe: false }, message: { conversation: 'Forward me' } },
    groupJid
  );
  adapter.rememberMessageKey(
    { remoteJid: groupJid, id: '3A9988776655', fromMe: false },
    { key: { remoteJid: groupJid, id: '3A9988776655', fromMe: false }, message: { lottieStickerMessage: { url: 'https://mmg.whatsapp.net/s.webp', mimetype: 'application/was', fileSha256: Buffer.from([1, 2, 3]), isLottie: true } } },
    groupJid
  );

  // 1. forward_message
  const fwd = await adapter.executeOperation({ operation: 'forward_message', jid: groupJid, target: '15559990000', messageId: '3EB0123456ABCDEF' });
  assert.equal(fwd.targetJid, '15559990000@s.whatsapp.net');
  assert.equal(calls.at(-1).content.force, true);

  // 2. detect_device across all platforms
  assert.equal((await adapter.executeOperation({ operation: 'detect_device', jid: groupJid, messageId: '3EB0123456ABCDEF' })).device, 'web');
  assert.equal((await adapter.executeOperation({ operation: 'detect_device', jid: groupJid, messageId: '3A9988776655' })).device, 'ios');
  assert.equal((await adapter.executeOperation({ operation: 'detect_device', messageId: 'BAE51234567890' })).device, 'desktop');
  assert.equal((await adapter.executeOperation({ operation: 'detect_device', messageId: 'A1B2C3D4E5F67890A1B2' })).device, 'android');

  // 3. group_online with presence.update normalization
  await adapter.normalizeSocketEvent('presence.update', { id: groupJid, presences: { [adminJid]: { lastKnownPresence: 'available' }, [dmJid]: { lastKnownPresence: 'unavailable' } } });
  const onlineRes = await adapter.executeOperation({ operation: 'group_online', jid: groupJid });
  assert.equal(onlineRes.onlineCount, 1);
  assert.equal(onlineRes.awayCount, 1);
  assert.equal(onlineRes.online[0].jid, adminJid);

  // 4. send_vcard (contact card + exportGroup)
  const vc = await adapter.executeOperation({ operation: 'send_vcard', jid: dmJid, name: 'Ada Lovelace', phoneNumber: '+15557776666', org: 'Engine' });
  assert.equal(vc.displayName, 'Ada Lovelace');
  assert.match(calls.at(-1).content.contacts.contacts[0].vcard, /ORG:Engine/);
  const vcGroup = await adapter.executeOperation({ operation: 'send_vcard', jid: groupJid, exportGroup: true });
  assert.equal(vcGroup.action, 'export_group');
  assert.equal(vcGroup.count, 2);

  // 5. send_event (native + .ics)
  const evNative = await adapter.executeOperation({ operation: 'send_event', jid: groupJid, name: 'Deploy Sync', duration: '2h', address: 'HQ', callType: 'video' });
  assert.equal(evNative.format, 'native');
  assert.equal(calls.at(-1).content.event.call, 'video');
  const evIcs = await adapter.executeOperation({ operation: 'send_event', jid: groupJid, asIcs: true, name: 'Standup', duration: '30m' });
  assert.equal(evIcs.format, 'ics');
  assert.equal(calls.at(-1).content.mimetype, 'text/calendar');

  // 6. send_link_preview & send_call_button
  const lp = await adapter.executeOperation({ operation: 'send_link_preview', jid: groupJid, url: 'https://emma.example/docs', title: 'Docs', path: imgFile });
  assert.equal(lp.title, 'Docs');
  assert.equal(Buffer.isBuffer(calls.at(-1).content.linkPreview.jpegThumbnail), true);
  const cb = await adapter.executeOperation({ operation: 'send_call_button', jid: dmJid, phoneNumber: '15554443333', label: 'Ring Support' });
  assert.equal(cb.label, 'Ring Support');
  assert.equal(calls.at(-1).content.nativeFlow[0].call, '15554443333');

  // 7. chat_customize (list, theme, bubble, wallpaper, wallpaper_reset)
  const themeList = await adapter.executeOperation({ operation: 'chat_customize', theme: 'list' });
  assert.equal(themeList.themes.includes('emerald'), true);
  await adapter.executeOperation({ operation: 'chat_customize', jid: groupJid, action: 'theme', theme: 'emerald' });
  assert.equal(calls.at(-1).id, 'Emerald@Minimal');
  await adapter.executeOperation({ operation: 'chat_customize', jid: dmJid, action: 'bubble', bubble: '#1A73E8' });
  assert.equal(calls.at(-1).content.chatTheme.solidColor, '0xFF1A73E8');
  await adapter.executeOperation({ operation: 'chat_customize', jid: groupJid, action: 'wallpaper', path: imgFile, dimLevel: 40 });
  assert.equal(calls.at(-1).m, 'setGroupWallpaper');
  await adapter.executeOperation({ operation: 'chat_customize', jid: dmJid, action: 'wallpaper', url: 'reset' });
  assert.equal(calls.at(-1).m, 'resetDirectChatWallpaper');

  // 8. sticker_react (metadata + relay)
  const sMeta = await adapter.executeOperation({ operation: 'sticker_react', jid: groupJid, messageId: '3A9988776655', action: 'metadata' });
  assert.equal(sMeta.found, true);
  assert.equal(sMeta.isLottie, true);
  const sSent = await adapter.executeOperation({ operation: 'sticker_react', jid: groupJid, messageId: '3A9988776655', action: 'send', count: 2 });
  assert.equal(sSent.count, 2);
  assert.equal(calls.at(-1).payload.messageContextInfo.messageAssociation.associationType, 11);

  // 9. group_update lock_all/unlock_all/revoke + send_poll extended + group_status link + newsletter link
  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'lock_all' });
  assert.equal(calls.some(c => c.m === 'groupSettingUpdate' && c.setting === 'announcement'), true);
  assert.equal(calls.some(c => c.m === 'groupSettingUpdate' && c.setting === 'locked'), true);
  await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'unlock_all' });
  assert.equal(calls.at(-1).setting, 'unlocked');
  const rev = await adapter.executeOperation({ operation: 'group_update', jid: groupJid, groupAction: 'revoke' });
  assert.equal(rev.code, 'REVOKED123');
  await adapter.executeOperation({ operation: 'send_poll', jid: groupJid, question: 'Quiz?', options: 'One|Two', pollType: 'quiz', correctAnswer: '2', hideVoter: true, canAddOption: true, duration: '1h' });
  assert.equal(calls.at(-1).content.poll.correctAnswer, 'Two');
  assert.equal(calls.at(-1).content.poll.hideVoter, true);
  const gstLink = await adapter.executeOperation({ operation: 'group_status', link: 'https://chat.whatsapp.com/ABC999', text: 'Via link!' });
  assert.equal(gstLink.jid, groupJid);
  await adapter.executeOperation({ operation: 'newsletter_action', action: 'status', link: 'https://whatsapp.com/channel/CH123', text: 'Channel blast!' });
  assert.equal(calls.at(-1).m, 'sendNewsletterStatus');
  assert.equal((await adapter.executeOperation({ operation: 'newsletter_action', action: 'subscribers', link: 'https://whatsapp.com/channel/CH123' })).subscribers, 42);

  // 10. contact_action, ai_group, business_action, account_action
  await adapter.executeOperation({ operation: 'contact_action', action: 'add', jid: dmJid, name: 'Sam' });
  assert.equal(calls.at(-1).m, 'addOrEditContact');
  assert.equal((await adapter.executeOperation({ operation: 'contact_action', action: 'disappearing', jid: dmJid })).duration.duration, 604800);
  assert.equal((await adapter.executeOperation({ operation: 'ai_group', action: 'bots_list' })).bots.length, 1);
  assert.equal((await adapter.executeOperation({ operation: 'ai_group', action: 'prompt', jid: groupJid, text: 'Summarize' })).replied, true);
  await adapter.executeOperation({ operation: 'business_action', action: 'cover_set', url: imgFile });
  assert.equal(calls.at(-1).m, 'updateCoverPhoto');
  assert.equal((await adapter.executeOperation({ operation: 'business_action', action: 'catalog' })).data[0].id, 'PROD-1');
  await adapter.executeOperation({ operation: 'business_action', action: 'chat_label_add', jid: dmJid, labelId: 'VIP' });
  assert.equal(calls.at(-1).labelId, 'VIP');
  assert.equal((await adapter.executeOperation({ operation: 'account_action', action: 'username_get' })).username, 'emma_bot');
  assert.equal((await adapter.executeOperation({ operation: 'account_action', action: 'ban_check', phoneNumber: '+15558887777' })).result.status, 'active');
  await adapter.executeOperation({ operation: 'account_action', action: 'resync' });
  assert.equal(calls.at(-1).m, 'resyncAppState');

  await adapter.shutdown();
});

test('BaileysAdapter rejects stale isLatest:false versions and applies live WA Web version', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-wa-ver-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const defaultAdapter = new BaileysAdapter({ home });
  const { fetchLatestWaWebVersion } = await import('gitplog');
  assert.equal(defaultAdapter.versionFetcher, fetchLatestWaWebVersion);

  let mode = 'stale';
  const adapter = new BaileysAdapter({
    home,
    versionFetcher: async () => (mode === 'stale'
      ? { version: [2, 3000, 1040735178], isLatest: false, error: new Error('Could not parse version from Defaults/index.ts') }
      : { version: [2, 3000, 1059846767], isLatest: true })
  });

  // Stale fallback must NOT override bundled compatibility default
  await adapter.refreshWaVersion({ force: true });
  assert.equal(adapter.waVersion, null);

  // Verified live WA Web version must be accepted
  mode = 'fresh';
  await adapter.refreshWaVersion({ force: true });
  assert.deepEqual(adapter.waVersion, [2, 3000, 1059846767]);
});

test('BaileysAdapter wires cacheable Signal key store, persistent msgRetryCounterCache, and tracks CIPHERTEXT/NO_SESSION stubs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-wa-signal-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  let capturedConfig = null;
  const rawKeys = {
    getCalled: 0,
    async get(type, ids) {
      rawKeys.getCalled += 1;
      return Object.fromEntries(ids.map(id => [id, { type, id }]));
    },
    async set() {}
  };
  const fakeSock = {
    ev: { on() {}, removeAllListeners() {} },
    ws: { on() {} },
    end() {}
  };
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550009999@s.whatsapp.net' } }, keys: rawKeys },
      saveCreds: async () => {}
    }),
    socketFactory: cfg => {
      capturedConfig = cfg;
      return fakeSock;
    }
  });

  await adapter.initialize();
  assert.ok(capturedConfig, 'socketConfig should be passed to socketFactory');
  assert.notEqual(capturedConfig.auth.keys, rawKeys, 'auth.keys should be wrapped with makeCacheableSignalKeyStore');
  assert.equal(capturedConfig.msgRetryCounterCache, adapter.msgRetryCounterCache);

  // Verify msgRetryCounterCache persists across get/set/del
  adapter.msgRetryCounterCache.set('msg-1:part-1', 2);
  assert.equal(adapter.msgRetryCounterCache.get('msg-1:part-1'), 2);
  adapter.msgRetryCounterCache.del('msg-1:part-1');
  assert.equal(adapter.msgRetryCounterCache.get('msg-1:part-1'), undefined);
  adapter.msgRetryCounterCache.set('msg-2:part-1', 1);

  // Verify CIPHERTEXT / NO_SESSION stub tracking in diagnosticSnapshot
  const { WAMessageStubType } = await import('gitplog');
  await adapter.normalizeSocketEvent('messages.upsert', {
    type: 'notify',
    messages: [{
      key: { remoteJid: '120363000000000000@g.us', id: 'CIPH-1', participant: '15551112222@s.whatsapp.net' },
      messageStubType: WAMessageStubType.CIPHERTEXT,
      messageStubParameters: ['No matching sessions found for message']
    }]
  });

  const snap = adapter.diagnosticSnapshot();
  assert.equal(snap.decryptFailures.count, 1);
  assert.equal(snap.decryptFailures.noSessionCount, 1);
  assert.equal(snap.decryptFailures.lastMessageId, 'CIPH-1');
  assert.match(snap.decryptFailures.lastReason, /No matching sessions/i);
  assert.equal(snap.caches.msgRetryCounterCache, 1);

  await adapter.shutdown();
});

test('BaileysAdapter detects LID @EMMA mentions via group metadata and signalRepository fallback even when sock.user.lid is unset', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-wa-lid-mention-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const received = [];
  const groupJid = '120363025246125486@g.us';
  const ownerPhoneJid = '15551234567@s.whatsapp.net';
  const botPhoneJid = '15550001111@s.whatsapp.net';
  const botLid = '9988776655@lid';
  const signalLid = '7766554433@lid';

  const events = new Events();
  const fakeSock = {
    user: { id: '15550001111:2@s.whatsapp.net' },
    ev: events,
    ws: { on() {} },
    signalRepository: {
      lidMapping: {
        async getPNForLID(lid) {
          return lid === signalLid ? ownerPhoneJid : null;
        }
      }
    },
    async groupMetadata(jid) {
      return jid === groupJid
        ? {
            id: groupJid,
            subject: 'Owners Group',
            participants: [
              { id: botLid, lid: botLid, pn: botPhoneJid },
              { id: '15551234567@s.whatsapp.net', pn: ownerPhoneJid }
            ]
          }
        : null;
    },
    end() {}
  };

  const adapter = new BaileysAdapter({
    home,
    onMessage: message => received.push(message),
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550001111:2@s.whatsapp.net' } }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: () => fakeSock
  });

  await adapter.initialize();
  await events.emit('connection.update', { connection: 'open' });
  assert.equal(await adapter.resolvePhoneJid(signalLid), ownerPhoneJid);

  await adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: groupJid, id: 'lid-tag-1', participant: ownerPhoneJid, fromMe: false },
      message: {
        extendedTextMessage: {
          text: '@9988776655 hello',
          contextInfo: { mentionedJid: [botLid] }
        }
      }
    }]
  });

  assert.equal(received.length, 1);
  assert.equal(received[0].meta.mentionedSelf, true);
  assert.equal(received[0].meta.mentionedOther, false);
  assert.equal(received[0].text, '@EMMA hello');

  await adapter.shutdown();
});

test('BaileysAdapter unwraps audioStickerMessage wrappers and direct audioStickerMessage payloads into stickerMessage for downloadMediaMessage', async t => {
  const { extractMessageContent, assertMediaContent, downloadMediaMessage } = await import('gitplog');
  const downloadedMessages = [];
  const received = [];
  const fixture = await setup({
    registered: true,
    onMessage: message => received.push(message),
    mediaDownloader: async msg => {
      downloadedMessages.push(msg);
      extractMessageContent(msg.message);
      assertMediaContent(msg.message);
      return Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ');
    }
  });
  t.after(() => rm(fixture.home, { recursive: true, force: true }));
  await fixture.adapter.initialize();

  const chatJid = '15551234567@s.whatsapp.net';
  const wrappedStickerMsg = {
    key: { remoteJid: chatJid, id: 'audio-sticker-wrapped-1', fromMe: false },
    message: {
      audioStickerMessage: {
        message: {
          stickerMessage: {
            url: 'https://mmg.whatsapp.net/o1/v/t62.15575-24/wrapped-sticker',
            directPath: '/o1/v/t62.15575-24/wrapped-sticker',
            mediaKey: Buffer.alloc(32, 7),
            mimetype: 'image/webp',
            fileLength: 16
          }
        }
      }
    }
  };

  // Confirm upstream gitplog downloadMediaMessage fails if raw wrapped audioStickerMessage is passed unmodified
  await assert.rejects(
    () => downloadMediaMessage(wrappedStickerMsg, 'buffer', {}),
    /"audioStickerMessage" message is not a media message/
  );

  await fixture.adapter.handleMessages({
    type: 'notify',
    messages: [wrappedStickerMsg]
  });

  await fixture.adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: chatJid, id: 'audio-sticker-direct-1', fromMe: false },
      message: {
        audioStickerMessage: {
          url: 'https://mmg.whatsapp.net/o1/v/t62.15575-24/direct-sticker',
          directPath: '/o1/v/t62.15575-24/direct-sticker',
          mediaKey: Buffer.alloc(32, 9),
          mimetype: 'image/webp',
          fileLength: 16
        }
      }
    }]
  });

  assert.equal(received.length, 2);
  assert.equal(downloadedMessages.length, 2);
  for (const dm of downloadedMessages) {
    assert.equal(Boolean(dm.message?.stickerMessage), true);
    assert.equal(Boolean(dm.message?.audioStickerMessage), false);
    assert.ok(assertMediaContent(dm.message));
  }

  assert.deepEqual(received[0].meta.wrapperTypes, ['audioStickerMessage']);
  assert.equal(received[0].meta.mediaKind, 'sticker');
  assert.equal(received[0].meta.attachments[0].kind, 'sticker');
  assert.equal(received[0].meta.attachments[0].fileName, 'sticker.webp');
  assert.equal(received[0].meta.attachments[0].downloaded, true);

  assert.equal(received[1].meta.mediaKind, 'sticker');
  assert.equal(received[1].meta.attachments[0].kind, 'sticker');
  assert.equal(received[1].meta.attachments[0].fileName, 'sticker.webp');
  assert.equal(received[1].meta.attachments[0].downloaded, true);

  await fixture.adapter.shutdown();
});



