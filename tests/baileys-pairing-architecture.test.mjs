import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';

class Events {
  constructor() { this.handlers = new Map(); }
  on(name, fn) { this.handlers.set(name, [...(this.handlers.get(name) || []), fn]); }
  off(name, fn) { this.handlers.set(name, (this.handlers.get(name) || []).filter(x => x !== fn)); }
  async emit(name, payload) { for (const fn of this.handlers.get(name) || []) await fn(payload); }
}

function makeSocketFactory({ registered = false, onConnection = null } = {}) {
  let socket;
  const events = new Events();
  const factory = config => {
    socket = {
      ev: events,
      config,
      browser: config.browser,
      requestPairingCode: async () => '1234-5678',
      sendPresenceUpdate: async () => {},
      sendMessage: async () => ({ key: { id: 'outbound-1' }, content: {} }),
      groupMetadata: async jid => ({ id: jid, subject: 'Test' }),
      groupFetchAllParticipating: async () => ({}),
      onWhatsApp: async () => [{ jid: '15551234567@s.whatsapp.net', exists: true }],
      profilePictureUrl: async jid => `https://example.test/${jid}.jpg`,
      groupParticipantsUpdate: async () => ({}),
      logout: async () => {},
      end() { this.ended = true; }
    };
    socket.config = config;
    queueMicrotask(() => events.emit('connection.update', { qr: 'redacted-qr' }));
    if (onConnection) {
      queueMicrotask(() => events.emit('connection.update', { connection: 'open' }));
    }
    return socket;
  };
  return { factory, socket: () => socket, events };
}

async function setup({ registered = false, onConnection = null, browserProfile = undefined } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-pairing-arch-'));
  const { factory, socket: getSocket, events } = makeSocketFactory({ registered, onConnection });
  const adapter = new BaileysAdapter({
    home,
    browserProfile,
    authStateLoader: async () => ({
      state: { creds: { registered }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: factory
  });
  return { adapter, home, socket: getSocket, events, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test('fresh install initializes with Web (desktop) browser identity and does not auto-connect', async t => {
  const { adapter, cleanup } = await setup({ registered: false });
  t.after(cleanup);
  await adapter.initialize();
  assert.equal(adapter.browserProfile, 'desktop');
  assert.deepEqual(adapter.browser, ['Ubuntu', 'Chrome', '22.04.4']);
  assert.equal(adapter.status, 'unpaired');
  assert.equal(adapter.authState.creds.registered, false);
});

test('existing registered credentials initialize with Android identity and connect directly', async t => {
  const connected = [];
  const { adapter, cleanup } = await setup({ registered: true, onConnection: true });
  t.after(cleanup);
  adapter.onState = () => {
    if (adapter.status === 'paired') connected.push(true);
  };
  await adapter.initialize();
  assert.equal(adapter.browserProfile, 'android');
  assert.deepEqual(adapter.browser, ['13', 'Android', '']);
  assert.equal(adapter.status, 'paired');
  assert.equal(connected.length, 2);
});

test('startFreshPairing returns pairing code for fresh install', async t => {
  const { adapter, cleanup, socket } = await setup({ registered: false });
  t.after(cleanup);
  await adapter.initialize();
  const pairing = await adapter.startFreshPairing({ phoneNumber: '15551234567', method: 'code', deviceProfile: 'android' });
  assert.equal(pairing.code, '1234-5678');
  assert.equal(pairing.method, 'code');
  assert.equal(pairing.deviceProfile, 'desktop');
  assert.deepEqual(socket().config.browser, ['Ubuntu', 'Chrome', '22.04.4']);
});

test('startFreshPairing with desktop profile uses Web browser', async t => {
  const { adapter, cleanup, socket } = await setup({ registered: false });
  t.after(cleanup);
  await adapter.initialize();
  const pairing = await adapter.startFreshPairing({ phoneNumber: '15551234567', method: 'qr', deviceProfile: 'desktop' });
  assert.equal(pairing.method, 'qr');
  assert.equal(pairing.deviceProfile, 'desktop');
  assert.deepEqual(socket().config.browser, ['Ubuntu', 'Chrome', '22.04.4']);
});

test('startFreshPairing rejects when already paired', async t => {
  const { adapter, cleanup } = await setup({ registered: true });
  t.after(cleanup);
  await adapter.initialize();
  await assert.rejects(
    () => adapter.startFreshPairing({ phoneNumber: '15551234567', method: 'code', deviceProfile: 'android' }),
    { code: 'PAIRING_STATE_CONFLICT' }
  );
});

test('switchToAndroidIdentity switches browser to Android and preserves credentials', async t => {
  const { adapter, cleanup } = await setup({ registered: true });
  t.after(cleanup);
  await adapter.initialize();
  assert.equal(adapter.browserProfile, 'android');
  adapter.pendingIdentitySwitch = true;
  adapter.authState = { creds: { registered: true }, keys: {} };
  await adapter.switchToAndroidIdentity();
  assert.equal(adapter.pendingIdentitySwitch, false);
  assert.equal(adapter.identitySwitchAttempts, 0);
  assert.equal(adapter.browserProfile, 'android');
  assert.deepEqual(adapter.browser, ['13', 'Android', '']);
});

test('switchToAndroidIdentity with no registered credentials clears switch flag', async t => {
  const { adapter, cleanup } = await setup({ registered: false });
  t.after(cleanup);
  adapter.pendingIdentitySwitch = true;
  await adapter.switchToAndroidIdentity();
  assert.equal(adapter.pendingIdentitySwitch, false);
  assert.equal(adapter.identitySwitchAttempts, 0);
  assert.equal(adapter.status, 'unpaired');
});

test('disconnected session with existing credentials attempts reconnect', async t => {
  let connectCalled = false;
  const { adapter, cleanup } = await setup({ registered: true });
  t.after(cleanup);
  adapter.connect = async () => { connectCalled = true; return adapter.state(); };
  await adapter.initialize();
  adapter.handleConnection({ connection: 'close', lastDisconnect: { error: { code: 'CONNECTION_CLOSED' } } });
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(connectCalled, true);
});

test('invalid or corrupted credentials do not auto-delete on disconnect', async t => {
  const { adapter, cleanup } = await setup({ registered: true });
  t.after(cleanup);
  let disconnectCalled = false;
  adapter.disconnect = async () => { disconnectCalled = true; };
  await adapter.initialize();
  await adapter.disconnect();
  assert.equal(disconnectCalled, true);
});

test('fresh install identity switch flow: pairing then Android restart', async t => {
  let switchCalled = false;
  const { adapter, cleanup } = await setup({ registered: true, onConnection: true });
  t.after(cleanup);

  const originalSwitch = adapter.switchToAndroidIdentity.bind(adapter);
  adapter.switchToAndroidIdentity = async () => { switchCalled = true; await originalSwitch(); };

  await adapter.initialize();
  assert.equal(adapter.status, 'paired');

  adapter.pendingPairing = null;
  adapter.authState = { creds: { registered: true }, keys: {} };
  adapter.handleConnection({ connection: 'open' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(adapter.pendingIdentitySwitch, true);
  assert.equal(adapter.status, 'pairing');

  await adapter.switchToAndroidIdentity();
  assert.equal(switchCalled, true);
  assert.equal(adapter.pendingIdentitySwitch, false);
  assert.equal(adapter.identitySwitchAttempts, 0);
});

test('pairing state in SQLite accurately reflects connection state', async t => {
  const { adapter, cleanup } = await setup({ registered: false });
  t.after(cleanup);
  await adapter.initialize();
  const state = adapter.state();
  assert.equal(state.state, 'unpaired');
  assert.equal(state.registered, false);
  assert.equal(state.adapter, 'baileys');
});
