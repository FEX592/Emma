import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { PairingCoordinator, withTransientRetry } from '../apps/gateway/pairing.mjs';

class LiveAdapterFixture {
  kind = 'baileys';
  liveIntegration = true;
  async startFreshPairing() { return { code: 'ABCD1234', expiresAt: new Date(Date.now() + 60_000).toISOString(), mode: this.kind }; }
  async reconnect() { return { sessionHint: 'WhatsApp session reconnected.' }; }
  async disconnect() {}
}

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'emma-pair-'));
  const store = await new Store(join(home,'data','emma.sqlite')).open();
  const adapter = new LiveAdapterFixture();
  return { home, store, adapter, pairing: new PairingCoordinator({store, adapter}) };
}

test('live pairing starts through the configured adapter and has no synthetic completion path', async t => {
  const { home, store, pairing } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  assert.equal(pairing.state().state,'unpaired');
  const started = await pairing.startFresh({ phoneNumber:'15551234567' });
  assert.equal(started.state,'pairing');
  assert.equal(started.pairing.code,'ABCD1234');
  assert.equal(started.pairing.mode,'baileys');
  await assert.rejects(pairing.startFresh(), { code:'PAIRING_STATE_CONFLICT' });
  store.setPairing({state:'paired',mode:'baileys',sessionHint:'WhatsApp confirmed the connection.',lastErrorCode:null});
  assert.equal((await pairing.reconnect()).state,'paired');
  assert.equal((await pairing.reset()).state,'unpaired');
});

test('startup recovery marks interrupted live operations for operator review', async t => {
  const { home, store, adapter } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  store.setPairing({state:'pairing',mode:'baileys',sessionHint:'stale pairing code',lastErrorCode:null});
  const recovered = new PairingCoordinator({store,adapter});
  assert.equal(recovered.state().state,'failed');
  assert.equal(recovered.state().lastErrorCode,'INTERRUPTED_OPERATION');
});

test('coordinator refuses to start without a live WhatsApp adapter', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  assert.throws(() => new PairingCoordinator({store,adapter:{kind:'missing',liveIntegration:false}}), /live WhatsApp adapter is required/);
});

test('illegal state transitions are rejected', async t => {
  const { home, store, pairing } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  await assert.rejects(pairing.reconnect(), { code:'SESSION_NOT_PAIRED' });
});

test('transient reconnect errors use bounded exponential backoff and non-transient errors are not retried', async () => {
  let attempts = 0; const delays = [];
  const result = await withTransientRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error('temporary'), { code:'NETWORK_TIMEOUT' });
    return 'connected';
  }, { maxAttempts:3, baseDelayMs:100, maxDelayMs:500, jitter:()=>1, sleep:async ms=>delays.push(ms) });
  assert.equal(result,'connected');
  assert.equal(attempts,3);
  assert.deepEqual(delays,[100,200]);
  let authAttempts=0;
  await assert.rejects(withTransientRetry(async()=>{authAttempts+=1;throw Object.assign(new Error('bad credentials'),{code:'AUTH_FAILED'});},{sleep:async()=>{}}),{code:'AUTH_FAILED'});
  assert.equal(authAttempts,1);
});

test('coordinator reconnects from reconnecting and failed states when session is registered', async t => {
  const { home, store, pairing } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  store.setPairing({ state: 'reconnecting', mode: 'baileys', sessionHint: 'reconnecting', lastErrorCode: null });
  assert.equal((await pairing.reconnect()).state, 'paired');

  store.setPairing({ state: 'failed', mode: 'baileys', sessionHint: 'network drop', lastErrorCode: 'NETWORK_TIMEOUT' });
  assert.equal((await pairing.reconnect()).state, 'paired');
});

test('coordinator preserves adapter pairing error even if store already transitioned to failed', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-pair-err-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    async startFreshPairing() {
      store.setPairing({ state: 'failed', mode: 'baileys', sessionHint: null, lastErrorCode: 'ETIMEDOUT' });
      throw Object.assign(new Error('WhatsApp timed out'), { code: 'ETIMEDOUT' });
    }
  };
  const pairing = new PairingCoordinator({ store, adapter });
  await assert.rejects(pairing.startFresh({ phoneNumber: '15551234567' }), { code: 'ETIMEDOUT' });
  assert.equal(pairing.state().state, 'failed');
});

