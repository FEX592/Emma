import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../apps/server/lib/store.mjs';
import { createWhatsAppEventRuntime, MAX_EVENT_DEPTH } from '../apps/server/lib/wa-event-runtime.mjs';
import { executeStandaloneBotTool } from '../apps/server/lib/standalone-tools.mjs';
import { executeTool, validateProposal } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { createApp } from '../apps/server/server.mjs';
import {
  formatModuleOutput,
  ensureModuleOutput,
  isFormattedModuleOutput,
  stripLegacyTerminalBox,
  inferModuleStatus,
  normalizeModuleStatus
} from '../apps/agent/module-output.mjs';

async function withTempEnv(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'emma-wa-rt-'));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  try {
    return await fn({ dir, store, modulesDir: join(dir, 'whatsapp-modules') });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function makeFakeGateway() {
  const rawListeners = new Set();
  const sent = [];
  let sockGen = 1;
  const makeSock = gen => ({
    gen,
    user: { id: '15559990000@s.whatsapp.net' },
    ws: { close: () => { throw new Error('ws must not be exposed'); } },
    ev: new EventEmitter(),
    authState: { creds: { noiseKey: 'secret' } },
    logout: async () => { throw new Error('logout must be blocked'); },
    end: async () => { throw new Error('end must be blocked'); },
    requestPairingCode: async () => { throw new Error('pairing must be blocked'); },
    sendMessage: async (jid, content, opts) => {
      sent.push({ gen, jid, content, opts });
      return { key: { id: `m-${sent.length}`, remoteJid: jid, fromMe: true } };
    },
    groupMetadata: async jid => ({ id: jid, subject: `Group ${gen}`, participants: [] }),
    customFutureMethod: async arg => ({ ok: true, gen, arg })
  });

  const adapter = {
    liveIntegration: true,
    sock: makeSock(sockGen),
    sent,
    reconnectFake() {
      sockGen += 1;
      adapter.sock = makeSock(sockGen);
    },
    addRawEventListener(fn) {
      rawListeners.add(fn);
      return () => rawListeners.delete(fn);
    },
    emitRaw(eventName, payload, extraArgs = []) {
      if (eventName === 'creds.update') return;
      for (const fn of rawListeners) fn({ eventName, payload, extraArgs, raw: true, at: new Date().toISOString() });
    },
    state() {
      return { state: 'connected', paired: true, ownJid: '15559990000@s.whatsapp.net' };
    },
    getOwnJid() { return '15559990000@s.whatsapp.net'; },
    getOwnNumber() { return '15559990000'; },
    normalizeJid(j) { return String(j || '').trim(); },
    sendText: async (jid, text) => {
      sent.push({ kind: 'sendText', jid, text });
      return { ok: true, messageId: `t-${sent.length}`, text };
    },
    getRuntimeHandle() {
      const adapterRef = adapter;
      const BLOCKED = new Set(['ws', 'ev', 'authState', 'auth', 'creds', 'keys', 'logout', 'end', 'requestPairingCode', 'fetchQRCode', 'connect', 'reconnect', 'disconnect', 'shutdown']);
      const sockProxy = new Proxy({}, {
        get(_target, prop) {
          if (typeof prop === 'symbol') return undefined;
          if (BLOCKED.has(prop)) {
            throw Object.assign(new Error(`Blocked socket property "${prop}"`), { code: 'PAIRING_METHOD_BLOCKED' });
          }
          const s = adapterRef.sock;
          const v = s?.[prop];
          return typeof v === 'function' ? v.bind(s) : v;
        },
        set(_target, prop) {
          throw Object.assign(new Error(`Cannot mutate socket property "${String(prop)}"`), { code: 'SOCKET_MUTATION_BLOCKED' });
        }
      });
      return {
        sock: sockProxy,
        isConnected: () => Boolean(adapterRef.sock),
        state: () => adapterRef.state(),
        getOwnJid: () => adapterRef.getOwnJid(),
        getOwnNumber: () => adapterRef.getOwnNumber(),
        normalizeJid: j => adapterRef.normalizeJid(j),
        getCachedGroupMetadata: () => null,
        getStoredMessageContent: () => null,
        executeOperation: async (op, args) => ({ op, args }),
        discover: () => ({ operations: ['sendMessage', 'groupMetadata'] }),
        socketInfo: () => ({ connected: true }),
        availableEvents: () => ['messages.upsert', 'group-participants.update']
      };
    }
  };
  return adapter;
}

test('BaileysAdapter wraps sock.ev.emit universally, forwards unknown events, and excludes creds.update', () => {
  const adapter = new BaileysAdapter({ home: '/tmp/emma-nonexistent-auth-test', logger: null });
  const received = [];
  const off = adapter.addRawEventListener(env => received.push(env));

  const ev = new EventEmitter();
  const originalEmit = ev.emit.bind(ev);
  ev.emit = (eventName, ...args) => {
    const res = originalEmit(eventName, ...args);
    adapter.emitRawSocketEvent(eventName, args[0], args.slice(1));
    return res;
  };
  adapter.sock = { ev, user: { id: '15559990000@s.whatsapp.net' } };

  ev.emit('totally.future.event', { hello: 'world' }, 'extra-1');
  ev.emit('creds.update', { secret: 'should-never-leak' });

  assert.equal(received.length, 1);
  assert.equal(received[0].eventName, 'totally.future.event');
  assert.deepEqual(received[0].payload, { hello: 'world' });
  assert.deepEqual(received[0].extraArgs, ['extra-1']);

  // Runtime handle proxy blocks pairing/auth lifecycle and mutation
  const handle = adapter.getRuntimeHandle();
  assert.throws(() => handle.sock.logout, /blocked/i);
  assert.throws(() => handle.sock.ws, /blocked/i);
  assert.throws(() => { handle.sock.foo = 1; }, /mutate|mutation|blocked/i);

  off();
  ev.emit('after.unsub', { x: 1 });
  assert.equal(received.length, 1);
});

test('EMMA programmable module lifecycle: create multi-file, raw & unknown events, reconnect-safe sock, hot reload cleanup, restart recovery', async () => {
  await withTempEnv(async ({ store, modulesDir }) => {
    const gateway = makeFakeGateway();
    const rt = createWhatsAppEventRuntime({ store, modulesDir, getGateway: () => gateway });
    await rt.startEnabled();

    // 1. Create a real multi-file ESM module using direct ctx.sock, ctx.kv, raw events, and tracked timers
    const created = await executeTool('manage_whatsapp_modules', {
      action: 'create',
      id: 'smart-router',
      name: 'Smart Router',
      bypassReadMode: true,
      files: {
        'helper.mjs': `export function formatTag(name) { return 'TAG:' + String(name || 'anon').toUpperCase(); }\n`
      },
      code: `
import { formatTag } from './helper.mjs';
let ticks = 0;
export async function setup(ctx) {
  const timer = ctx.setInterval(() => { ticks += 1; }, 25);
  ctx.export('version', () => 'v1');
  ctx.export('ticks', () => ticks);
  ctx.on('brand.new.event', async (evt, c) => {
    const tag = formatTag(evt.payload?.who);
    c.kv.set('lastTag', tag);
    await c.sock.customFutureMethod(tag);
    return { handled: true, tag };
  }, { raw: true });
  ctx.on('messages.upsert', async (evt, c) => {
    if (evt.text && /chat\\.whatsapp\\.com/i.test(evt.text) && !c.policy.isOwner(evt.actorJid)) {
      await c.sock.sendMessage(evt.chatId, { text: 'Link blocked by module' });
      return { bypassAgent: true };
    }
  }, { bypassReadMode: true, dedupe: true });
  return () => { ctx.clearTimer(timer); };
}
`
    }, { actorRole: 'owner', actorId: 'local-owner', waEventRuntime: rt });

    assert.equal(created.id, 'smart-router');
    assert.equal(created.running, true);
    assert.ok(await readFile(join(modulesDir, 'smart-router', 'helper.mjs'), 'utf8'));

    // 2. Deliver an unknown raw Baileys event
    gateway.emitRaw('brand.new.event', { who: 'fex' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(store.getWaModuleState('smart-router', 'lastTag'), 'TAG:FEX');

    // 3. Verify sock proxy survives reconnect (gen 1 -> gen 2) and blocks pairing/auth
    gateway.reconnectFake();
    const res1 = await rt.dispatch({
      message: { chatId: '123@g.us', senderJid: '15552223333@s.whatsapp.net', messageId: 'msg-1', text: 'join https://chat.whatsapp.com/ABC' },
      eventName: 'messages.upsert'
    });
    assert.equal(res1.bypassedAgent, true);
    assert.equal(gateway.sent.at(-1).gen, 2);
    const blockedMsg = gateway.sent.at(-1).content.text;
    assert.equal(isFormattedModuleOutput(blockedMsg), true, `expected style box, got:\n${blockedMsg}`);
    assert.match(blockedMsg, /^╭─ ⚠️ \*WARNING\*/m);
    assert.match(blockedMsg, /┃ Link blocked by module/);
    assert.match(blockedMsg, /╰─ _Smart Router_$/);

    // 4. Verify bypassReadMode detection works
    assert.equal(rt.hasReadModeBypassModule({ message: { chatId: '123@g.us', text: 'hello' } }), true);

    // 5. Hot-reload replaces module cleanly with NO duplicate listeners
    let seenCount = 0;
    await rt.update({
      id: 'smart-router',
      code: `
export async function setup(ctx) {
  ctx.export('version', () => 'v2');
  ctx.on('messages.upsert', async (evt, c) => {
    const n = (c.kv.get('seen') || 0) + 1;
    c.kv.set('seen', n);
    return { handled: true, seen: n };
  });
}
`
    });
    await rt.dispatch({ message: { chatId: '123@g.us', senderJid: '15552223333@s.whatsapp.net', messageId: 'msg-2', text: 'hi' }, eventName: 'messages.upsert' });
    seenCount = store.getWaModuleState('smart-router', 'seen');
    assert.equal(seenCount, 1, 'hot reload must not duplicate event listeners');
    assert.equal(store.getWaModuleState('smart-router', 'lastTag'), 'TAG:FEX', 'ctx.kv survives hot reload');

    // 6. Test synthetic dry-run uses mock recording socket (does NOT touch live gateway.sent)
    const sentBefore = gateway.sent.length;
    const testOut = await executeStandaloneBotTool('manage_whatsapp_modules', {
      action: 'test',
      id: 'smart-router',
      eventName: 'messages.upsert',
      message: { chatId: '123@g.us', senderJid: '15552223333@s.whatsapp.net', messageId: 'msg-test', text: 'dry run' }
    }, { actorRole: 'owner', waEventRuntime: rt });
    assert.equal(testOut.ok, true);
    assert.equal(gateway.sent.length, sentBefore);

    // 7. Restart recovery: close runtime, open brand new runtime against same store & modulesDir
    await rt.close();
    const rt2 = createWhatsAppEventRuntime({ store, modulesDir, getGateway: () => gateway });
    const recovered = await rt2.startEnabled();
    assert.equal(recovered.started, 1);
    assert.equal(rt2.get('smart-router').running, true);
    await rt2.dispatch({ message: { chatId: '123@g.us', senderJid: '15552223333@s.whatsapp.net', messageId: 'msg-3', text: 'after restart' }, eventName: 'messages.upsert' });
    assert.equal(store.getWaModuleState('smart-router', 'seen'), 3); // 1 before + 1 test (uses live kv) + 1 after restart

    await rt2.close();
  });
});

test('multi-module cooperation, loop depth cap, failure isolation, auto-stop, and security guards', async () => {
  await withTempEnv(async ({ store, modulesDir }) => {
    const gateway = makeFakeGateway();
    const rt = createWhatsAppEventRuntime({ store, modulesDir, getGateway: () => gateway });
    await rt.startEnabled();

    // Producer + Consumer + Recursive loop module + Crashing module
    await rt.create({
      id: 'helper-mod',
      code: `
export function setup(ctx) {
  ctx.export('shout', s => String(s).toUpperCase() + '!');
}
`
    });
    await rt.create({
      id: 'consumer-mod',
      code: `
export function setup(ctx) {
  ctx.on('custom.ping', async (evt, c) => {
    const out = await c.modules.call('helper-mod', 'shout', evt.payload?.msg || 'ok');
    c.kv.set('heard', out);
    return { handled: true, out };
  }, { raw: true });
}
`
    });
    await rt.create({
      id: 'loop-mod',
      code: `
export function setup(ctx) {
  ctx.on('infinite.boom', async (evt, c) => {
    const n = (c.kv.get('depthHits') || 0) + 1;
    c.kv.set('depthHits', n);
    await c.emit('infinite.boom', { step: n });
  }, { raw: true });
}
`
    });
    await rt.create({
      id: 'crash-mod',
      maxConsecutiveErrors: 3,
      code: `
export function setup(ctx) {
  ctx.on('crash.now', async () => {
    throw new Error('intentional module crash');
  }, { raw: true });
}
`
    });

    // Cooperation
    await rt.dispatch({ eventName: 'custom.ping', payload: { msg: 'hello' }, raw: true });
    assert.equal(store.getWaModuleState('consumer-mod', 'heard'), 'HELLO!');

    // Recursive loop capped at MAX_EVENT_DEPTH
    await rt.dispatch({ eventName: 'infinite.boom', payload: { step: 0 }, raw: true });
    const depthHits = store.getWaModuleState('loop-mod', 'depthHits');
    assert.ok(depthHits <= MAX_EVENT_DEPTH + 1, `expected depthHits <= ${MAX_EVENT_DEPTH + 1}, got ${depthHits}`);

    // Failure isolation & auto-stop after 3 consecutive errors
    await rt.dispatch({ eventName: 'crash.now', payload: {}, raw: true });
    await rt.dispatch({ eventName: 'crash.now', payload: {}, raw: true });
    await rt.dispatch({ eventName: 'crash.now', payload: {}, raw: true });
    assert.equal(rt.get('crash-mod').running, false, 'crash-mod should auto-stop at maxConsecutiveErrors=3');
    assert.equal(rt.get('consumer-mod').running, true, 'unrelated modules must stay running');

    // Non-owner blocked
    await assert.rejects(
      () => executeTool('manage_whatsapp_modules', { action: 'list' }, { actorRole: 'participant', waEventRuntime: rt }),
      err => err.code === 'ACCESS_DENIED'
    );

    // Path traversal blocked
    await assert.rejects(
      () => rt.writeFile({ id: 'consumer-mod', path: '../../escape.mjs', content: 'nope' }),
      /escape|outside/i
    );

    // Attempting blocked socket call inside module throws cleanly
    await rt.create({
      id: 'blocked-sock',
      code: `
export function setup(ctx) {
  ctx.on('try.logout', async (_evt, c) => {
    await c.sock.logout();
  }, { raw: true });
}
`
    });
    const logoutOut = await rt.dispatch({ eventName: 'try.logout', payload: {}, raw: true });
    assert.equal(logoutOut.handled, false);
    const logs = rt.logs({ moduleId: 'blocked-sock', limit: 10 });
    assert.ok(logs.some(l => l.level === 'error' && /blocked/i.test(l.message)));

    await rt.close();
  });
});

test('HTTP /api/whatsapp/modules endpoints manage modules end-to-end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-wa-http-'));
  const app = await createApp({
    home: dir,
    port: 0,
    authRequired: false,
    adapter: makeFakeGateway()
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const createRes = await fetch(`${base}/api/whatsapp/modules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({
        id: 'api-echo',
        name: 'API Echo',
        code: `export function setup(ctx) { ctx.on('ping.api', async (e, c) => { c.kv.set('pong', e.payload?.v); return { handled: true }; }, { raw: true }); }`
      })
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.id, 'api-echo');
    assert.equal(created.running, true);

    const testRes = await fetch(`${base}/api/whatsapp/modules/api-echo/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ eventName: 'ping.api', payload: { v: 42 }, raw: true })
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);

    const delRes = await fetch(`${base}/api/whatsapp/modules/api-echo`, {
      method: 'DELETE',
      headers: { origin: base }
    });
    assert.equal(delRes.status, 200);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('validateProposal preserves id and name on flat manage_whatsapp_modules tool calls and infers id from module paths', () => {
  // Flat tool_call with id
  const withId = validateProposal({
    type: 'tool_call',
    tool: 'manage_whatsapp_modules',
    action: 'read_file',
    id: 'welcome-bot',
    path: 'index.mjs'
  }, 't1', 's1');
  assert.equal(withId.tool, 'manage_whatsapp_modules');
  assert.equal(withId.arguments.action, 'read_file');
  assert.equal(withId.arguments.id, 'welcome-bot');
  assert.equal(withId.arguments.path, 'index.mjs');

  // Flat tool_call with name (tool key is distinct from name)
  const withName = validateProposal({
    type: 'tool_call',
    tool: 'manage_whatsapp_modules',
    action: 'read_file',
    name: 'welcome-bot',
    path: 'lib/helper.mjs'
  }, 't1', 's2');
  assert.equal(withName.arguments.name, 'welcome-bot');
  assert.equal(withName.arguments.path, 'lib/helper.mjs');

  // Alias moduleName and path inference
  const withAlias = validateProposal({
    type: 'tool_call',
    tool: 'manage_whatsapp_modules',
    action: 'read_file',
    moduleName: 'anti-link',
    path: 'index.mjs'
  }, 't1', 's3');
  assert.equal(withAlias.arguments.id, 'anti-link');

  const inferredFromPath = validateProposal({
    type: 'tool_call',
    tool: 'manage_whatsapp_modules',
    action: 'read_file',
    path: 'whatsapp-modules/anti-link/lib/rules.mjs'
  }, 't1', 's4');
  assert.equal(inferredFromPath.arguments.id, 'anti-link');
  assert.equal(inferredFromPath.arguments.path, 'lib/rules.mjs');

  // Provider call ID (call_*) must NOT be mistaken for a module id
  assert.throws(
    () => validateProposal({
      type: 'tool_call',
      tool: 'manage_whatsapp_modules',
      id: 'call_abc123456789',
      action: 'read_file',
      path: 'index.mjs'
    }, 't1', 's5'),
    err => err.code === 'MODEL_PROPOSAL_INVALID' && /top-level "read_file" tool/i.test(err.message)
  );
});

test('module-output formatter wraps cleanly for narrow mobile widths, normalizes statuses, and strips legacy boxes', () => {
  assert.equal(normalizeModuleStatus('ok'), 'SUCCESS');
  assert.equal(normalizeModuleStatus('fatal'), 'ERROR');
  assert.equal(normalizeModuleStatus('warn'), 'WARNING');
  assert.equal(normalizeModuleStatus('note'), 'INFO');

  assert.equal(inferModuleStatus('Database connection failed due to timeout'), 'ERROR');
  assert.equal(inferModuleStatus('Link blocked by anti-spam rule'), 'WARNING');
  assert.equal(inferModuleStatus('Rule updated successfully'), 'SUCCESS');
  assert.equal(inferModuleStatus('Current active rules count is 4'), 'INFO');

  const narrow = formatModuleOutput(
    'Super Long Moderation Module Name',
    'SUCCESS',
    'Blocked spam invite https://chat.whatsapp.com/ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890 cleanly in the group.',
    { action: 'delete', sender: '15552223333' },
    { maxWidth: 32 }
  );
  assert.equal(isFormattedModuleOutput(narrow), true);
  const lines = narrow.split('\n');
  assert.match(lines[0], /^╭─ ✅ \*SUCCESS\*$/);
  assert.match(lines.at(-1), /^╰─ _.*_$/);
  for (const line of lines.slice(1, -1)) {
    assert.ok(line.startsWith('┃'), `body line must start with ┃: ${line}`);
    assert.ok(line.length <= 32, `line exceeds narrow width (${line.length} > 32): ${line}`);
  }
  assert.ok(lines.at(-1).length <= 32, `footer exceeds narrow width: ${lines.at(-1)}`);

  // Legacy closed Unicode box is stripped and re-wrapped into the unified style box
  const legacyUnicode = [
    '┌──────────────────────────────┐',
    '│ ERROR: Rule check crashed    │',
    '└──────────────────────────────┘'
  ].join('\n');
  assert.equal(stripLegacyTerminalBox(legacyUnicode), 'ERROR: Rule check crashed');
  const upgraded = ensureModuleOutput('Legacy Mod', legacyUnicode, { maxWidth: 32 });
  assert.equal(isFormattedModuleOutput(upgraded), true);
  assert.match(upgraded, /^╭─ ❌ \*ERROR\*/m);
  assert.doesNotMatch(upgraded, /[┌┐└┘]/);

  // Legacy ASCII box is stripped cleanly too
  const legacyAscii = [
    '+------------+',
    '| All good!  |',
    '+------------+'
  ].join('\n');
  assert.equal(stripLegacyTerminalBox(legacyAscii), 'All good!');

  // Idempotent: already-formatted style box is never double-boxed
  const once = formatModuleOutput('My Mod', 'INFO', 'Ready');
  const twice = ensureModuleOutput('My Mod', once);
  assert.equal(twice, once);
  assert.equal((twice.match(/╭─/g) || []).length, 1);
});

test('runtime enforces style box across sendText, reply, and text-only sock.sendMessage while leaving non-text calls untouched', async () => {
  await withTempEnv(async ({ store, modulesDir }) => {
    const gateway = makeFakeGateway();
    const rt = createWhatsAppEventRuntime({ store, modulesDir, getGateway: () => gateway });
    await rt.startEnabled();

    await rt.create({
      id: 'style-check',
      name: 'Style Check',
      code: `
export function setup(ctx) {
  ctx.on('style.test', async (evt, c) => {
    const mode = evt.payload?.mode;
    if (mode === 'sendText') {
      await c.sendText('123@g.us', 'Saved filter settings successfully');
    } else if (mode === 'reply') {
      await c.reply({ chatId: '123@g.us', id: 'm1' }, 'Permission denied for that action');
    } else if (mode === 'alreadyFormatted') {
      await c.sendText('123@g.us', c.format.info('Already boxed note', { code: 200 }));
    } else if (mode === 'sockText') {
      await c.sock.sendMessage('123@g.us', { text: '┌──────┐\\n│ Hi!  │\\n└──────┘' });
    } else if (mode === 'sockRaw') {
      await c.sock.sendMessage('123@g.us', { text: 'plain raw text' }, { rawText: true });
    } else if (mode === 'sockDelete') {
      await c.sock.sendMessage('123@g.us', { delete: { id: 'x1', remoteJid: '123@g.us', fromMe: false } });
    } else if (mode === 'sockReact') {
      await c.sock.sendMessage('123@g.us', { react: { text: '👍', key: { id: 'x2', remoteJid: '123@g.us' } } });
    } else if (mode === 'sockImage') {
      await c.sock.sendMessage('123@g.us', { image: Buffer.from('img'), caption: 'photo' });
    } else if (mode === 'baileysExecText') {
      const res = await c.baileys.executeOperation({ operation: 'send_text', jid: '123@g.us', text: 'Warning: cooldown active' });
      c.kv.set('execTextOut', res?.args?.[0]?.text || res?.text || (res?.op?.text ?? ''));
    }
    return { handled: true };
  }, { raw: true });
}
`
    });

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'sendText' }, raw: true });
    const sendTextOut = gateway.sent.at(-1).text;
    assert.equal(isFormattedModuleOutput(sendTextOut), true);
    assert.match(sendTextOut, /^╭─ ✅ \*SUCCESS\*/m);
    assert.match(sendTextOut, /╰─ _Style Check_$/);

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'reply' }, raw: true });
    const replyOut = gateway.sent.at(-1).text;
    assert.equal(isFormattedModuleOutput(replyOut), true);
    assert.match(replyOut, /^╭─ ❌ \*ERROR\*/m);

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'alreadyFormatted' }, raw: true });
    const alreadyOut = gateway.sent.at(-1).text;
    assert.equal(isFormattedModuleOutput(alreadyOut), true);
    assert.equal((alreadyOut.match(/╭─/g) || []).length, 1, 'must never double-box ctx.format output');
    assert.match(alreadyOut, /┃ code: 200/);

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'sockText' }, raw: true });
    const sockTextOut = gateway.sent.at(-1).content.text;
    assert.equal(isFormattedModuleOutput(sockTextOut), true);
    assert.doesNotMatch(sockTextOut, /[┌┐└┘]/);
    assert.match(sockTextOut, /┃ Hi!/);

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'sockRaw' }, raw: true });
    assert.equal(gateway.sent.at(-1).content.text, 'plain raw text');
    assert.equal(gateway.sent.at(-1).opts?.rawText, undefined, 'rawText option must be stripped before calling Baileys');

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'sockDelete' }, raw: true });
    assert.deepEqual(gateway.sent.at(-1).content, { delete: { id: 'x1', remoteJid: '123@g.us', fromMe: false } });

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'sockReact' }, raw: true });
    assert.deepEqual(gateway.sent.at(-1).content, { react: { text: '👍', key: { id: 'x2', remoteJid: '123@g.us' } } });

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'sockImage' }, raw: true });
    assert.equal(Buffer.isBuffer(gateway.sent.at(-1).content.image), true);
    assert.equal(gateway.sent.at(-1).content.caption, 'photo');

    await rt.dispatch({ eventName: 'style.test', payload: { mode: 'baileysExecText' }, raw: true });
    const execTextOut = store.getWaModuleState('style-check', 'execTextOut');
    assert.equal(isFormattedModuleOutput(execTextOut), true);
    assert.match(execTextOut, /^╭─ ⚠️ \*WARNING\*/m);
    assert.match(execTextOut, /┃ Warning: cooldown active/);

    await rt.close();
  });
});


