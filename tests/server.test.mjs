import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/server.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_SETTINGS } from '../apps/server/lib/settings.mjs';

class LiveAdapterFixture {
  kind='baileys'; liveIntegration=true;
  async initialize() { return {state:'unpaired'}; }
  async startFreshPairing() { return {code:'ABCD1234',expiresAt:new Date(Date.now()+60_000).toISOString(),mode:this.kind}; }
  pendingPairingState() { return null; }
  async reconnect() { return {sessionHint:'WhatsApp session reconnected.'}; }
  async disconnect() {}
}

async function serve(t) {
  const home=await mkdtemp(join(tmpdir(),'emma-api-'));
  const app=await createApp({home,host:'127.0.0.1',port:0,adapter:new LiveAdapterFixture()});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const port=app.server.address().port; const base=`http://127.0.0.1:${port}`;
  const page=await fetch(base); const cookie=page.headers.get('set-cookie').split(';')[0];
  t.after(async()=>{await new Promise(resolve=>app.server.close(resolve));app.store.close();await rm(home,{recursive:true,force:true});});
  const call=(path,{method='GET',body}={})=>fetch(`${base}${path}`,{method,headers:{cookie,origin:base,...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
  return {base,cookie,call};
}

test('startup migrates an unsupported saved provider to working defaults', async t=>{
  const home=await mkdtemp(join(tmpdir(),'emma-legacy-settings-'));
  const store=await new Store(join(home,'data','emma.sqlite')).open();
  store.setSetting('runtime',{provider:'google',model:'gemini-pro'});
  const app=await createApp({home,host:'127.0.0.1',port:0,adapter:new LiveAdapterFixture(),store});
  t.after(async()=>{store.close();await rm(home,{recursive:true,force:true});});
  assert.deepEqual(store.getSetting('runtime'),DEFAULT_SETTINGS);
  assert.equal(store.getSetting('runtimeUpdatedAt') !== undefined,true);
  assert.equal(store.listDiagnostics().some(event=>event.code==='UNSUPPORTED_PROVIDER_RESET'),true);
});

test('health is readable; dashboard data requires local session; cross-origin changes fail',async t=>{
  const {base,cookie,call}=await serve(t);
  assert.equal((await fetch(`${base}/api/health`)).status,200);
  assert.equal((await fetch(`${base}/api/settings`)).status,403);
  assert.equal((await call('/api/settings')).status,200);
  const response=await fetch(`${base}/api/settings`,{method:'PUT',headers:{cookie,origin:'https://attacker.example','content-type':'application/json'},body:'{}'});
  assert.equal(response.status,403);
});

test('pairing API uses live adapter and reset requires exact confirmation',async t=>{
  const {call}=await serve(t);
  const start=await call('/api/pairing/start',{method:'POST',body:{phoneNumber:'15551234567'}}); assert.equal(start.status,200);
  const pairing=await start.json(); assert.equal(pairing.pairing.mode,'baileys');
  const refreshed=await call('/api/pairing');
  assert.equal((await refreshed.json()).pairing.code,pairing.pairing.code);
  const badReset=await call('/api/pairing',{method:'DELETE',body:{confirm:'yes'}}); assert.equal(badReset.status,400);
  const goodReset=await call('/api/pairing',{method:'DELETE',body:{confirm:'RESET SESSION'}}); assert.equal(goodReset.status,200);
  assert.equal((await goodReset.json()).state,'unpaired');
});

test('provider key can be saved and removed without returning its value',async t=>{
  const {call}=await serve(t);
  const testValue='integration-secret-value-123456';
  const response=await call('/api/env/OPENAI_API_KEY',{method:'PUT',body:{value:testValue}});
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.configured,true);
  assert.equal(result.value,'[REDACTED]');
  const environment=await call('/api/env');
  const body=await environment.text();
  assert.doesNotMatch(body,new RegExp(testValue));
  const removal=await call('/api/env/OPENAI_API_KEY',{method:'DELETE'});
  assert.equal(removal.status,200);
  assert.deepEqual(await removal.json(),{name:'OPENAI_API_KEY',configured:false,removed:true});
  const afterRemoval=await call('/api/env');
  const statuses=(await afterRemoval.json()).secrets;
  assert.equal(statuses.find(x=>x.name==='OPENAI_API_KEY').configured,false);
});
