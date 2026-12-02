import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { PairingCoordinator, PairingError, withTransientRetry } from '../apps/gateway/pairing.mjs';

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'emma-pair-'));
  const store = await new Store(join(home,'data','emma.sqlite')).open();
  return { home, store, pairing: new PairingCoordinator({store}) };
}

test('fresh pairing completes only through explicit simulator completion', async t => {
  const { home, store, pairing } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  assert.equal(pairing.state().state,'unpaired');
  const started = await pairing.startFresh();
  assert.equal(started.state,'pairing');
  assert.match(started.pairing.code,/^DEMO-/);
  assert.equal(started.pairing.mode,'simulator');
  await assert.rejects(pairing.startFresh(), { code:'PAIRING_STATE_CONFLICT' });
  const paired = await pairing.completeDemo(started.pairing.code);
  assert.equal(paired.state,'paired');
  assert.match(paired.sessionHint,/no WhatsApp account is connected/i);
});

test('paired demo session reconnects and can explicitly logout/reset', async t => {
  const { home, store, pairing } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  const started = await pairing.startFresh();
  await pairing.completeDemo(started.pairing.code);
  assert.equal((await pairing.reconnect()).state,'paired');
  assert.equal((await pairing.simulateDisconnect('logout')).state,'logged_out');
  assert.equal((await pairing.reset()).state,'unpaired');
});

test('startup recovery marks interrupted pairing for operator review', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  store.setPairing({state:'pairing',mode:'simulator',sessionHint:'stale QR',lastErrorCode:null});
  const recovered = new PairingCoordinator({store});
  assert.equal(recovered.state().state,'failed');
  assert.equal(recovered.state().lastErrorCode,'INTERRUPTED_OPERATION');
});

test('expired/incorrect code fails without changing to paired', async t => {
  const { home, store, pairing } = await setup(); t.after(async () => { store.close(); await rm(home,{recursive:true,force:true}); });
  await pairing.startFresh();
  await assert.rejects(pairing.completeDemo('NOT-THE-CODE'), PairingError);
  pairing.demoPairing.expiresAt=new Date(Date.now()-1000).toISOString();
  await assert.rejects(pairing.completeDemo('NOT-THE-CODE'), { code:'PAIRING_EXPIRED' });
  assert.equal(pairing.state().state,'pairing');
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
