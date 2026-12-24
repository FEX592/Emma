import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { Store } from '../apps/server/lib/store.mjs';

function makeEvents() {
  const handlers = new Map();
  return {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
    off(name, fn) { handlers.set(name, (handlers.get(name) || []).filter(x => x !== fn)); },
    async emit(name, payload) { for (const fn of handlers.get(name) || []) await fn(payload); }
  };
}

async function setupGateway(extraSock = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-outbound-audit-'));
  const events = makeEvents();
  const calls = [];
  const botJid = '15550000001@s.whatsapp.net';
  const sock = {
    ev: events,
    user: { id: botJid, name: 'EMMA' },
    sendMessage: async (jid, content, opts) => {
      calls.push({ m: 'sendMessage', jid, content, opts });
      return { key: { id: `MSG-${calls.length}`, remoteJid: jid, fromMe: true }, message: content };
    },
    sendImagePoll: async (jid, poll, opts) => {
      calls.push({ m: 'sendImagePoll', jid, poll, opts });
      return { key: { id: `IMGPOLL-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    replyButton: async (jid, buttons, quotedOrOptions, maybeOptions) => {
      calls.push({ m: 'replyButton', jid, buttons, quotedOrOptions, maybeOptions });
      return { key: { id: `BTN-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendCarousel: async (jid, cards, quotedOrOptions, maybeOptions) => {
      calls.push({ m: 'sendCarousel', jid, cards, quotedOrOptions, maybeOptions });
      return { key: { id: `CAR-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendRichButtonGrid: async (jid, grid, opts) => {
      calls.push({ m: 'sendRichButtonGrid', jid, grid, opts });
      return { key: { id: `GRID-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendAlbumMessage: async (jid, medias, opts) => {
      calls.push({ m: 'sendAlbumMessage', jid, medias, opts });
      return { key: { id: `ALBUM-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    chatModify: async (mod, jid) => {
      calls.push({ m: 'chatModify', mod, jid });
    },
    newsletterUpdatePicture: async (jid, content, dims) => {
      calls.push({ m: 'newsletterUpdatePicture', jid, content, dims });
    },
    removeCoverPhoto: async id => {
      calls.push({ m: 'removeCoverPhoto', id });
      return { ok: true };
    },
    removeQuickReply: async timestamp => {
      calls.push({ m: 'removeQuickReply', timestamp });
      return { ok: true };
    },
    onWhatsApp: async (...nums) => {
      calls.push({ m: 'onWhatsApp', nums });
      return nums.map(n => ({ jid: `${n}@s.whatsapp.net`, exists: true }));
    },
    setReachabilitySettings: async (users, enabled) => {
      calls.push({ m: 'setReachabilitySettings', users, enabled });
      return { ok: true };
    },
    getChatBlockingStatus: async (...args) => {
      calls.push({ m: 'getChatBlockingStatus', args });
      return 'unblocked';
    },
    updateChatBlockingStatus: async (...args) => {
      calls.push({ m: 'updateChatBlockingStatus', args });
      return 'blocked';
    },
    groupCall: async (jid, participants, isVideo) => {
      calls.push({ m: 'groupCall', jid, participants, isVideo });
      return { id: 'CALL-1', to: jid };
    },
    sendPresenceUpdate: async () => {},
    logout: async () => {},
    end: () => {},
    ...extraSock
  };
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: botJid } }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => sock,
    versionFetcher: async () => ({ version: [2, 3000, 1030000000] })
  });
  await adapter.connect();
  await events.emit('connection.update', { connection: 'open' });
  return { home, adapter, calls, sock, botJid };
}

test('outbound wrappers match real gitplog/Baileys method signatures', async t => {
  const fix = await setupGateway();
  t.after(async () => { await fix.adapter.disconnect(); await rm(fix.home, { recursive: true, force: true }); });

  const dmJid = '15551112222@s.whatsapp.net';
  const groupJid = '120363000000000111@g.us';
  const chJid = '120363000000009999@newsletter';
  const imgPath = join(fix.home, 'pic.png');
  const vidPath = join(fix.home, 'clip.mp4');
  await writeFile(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await writeFile(vidPath, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));

  // Seed full quoted message record so hasFullQuoted path is exercised
  const qKey = { id: 'QUOTE-1', remoteJid: dmJid, fromMe: false };
  fix.adapter.rememberMessageKey(qKey, { key: qKey, message: { conversation: 'Hi' } }, dmJid);

  // 1. sendImagePoll uses (jid, pollObj, sendOptions)
  await fix.adapter.executeOperation({
    operation: 'send_poll',
    jid: groupJid,
    question: 'Pick one',
    options: [{ name: 'A', image: imgPath }, { name: 'B', image: imgPath }],
    selectableCount: 2,
    hideVoter: true
  });
  const imgPollCall = fix.calls.find(c => c.m === 'sendImagePoll');
  assert.ok(imgPollCall);
  assert.equal(imgPollCall.poll.name, 'Pick one');
  assert.equal(imgPollCall.poll.values.length, 2);
  assert.equal(imgPollCall.poll.selectableCount, 2);
  assert.equal(imgPollCall.poll.hideVoter, true);

  // 2. replyButton receives buttons array + quotedObj + options
  await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    text: 'Ready?',
    footer: 'EMMA',
    quotedMessageId: 'QUOTE-1',
    buttons: [{ text: 'Go', id: 'go' }]
  });
  const btnCall = fix.calls.find(c => c.m === 'replyButton');
  assert.ok(Array.isArray(btnCall.buttons));
  assert.equal(btnCall.quotedOrOptions?.key?.id, 'QUOTE-1');
  assert.equal(btnCall.maybeOptions?.text, 'Ready?');
  assert.equal(btnCall.maybeOptions?.footer, 'EMMA');

  // 3. sendCarousel receives (jid, cardsArray, options)
  await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    title: 'Showcase',
    footer: 'Swipe',
    cards: [{ title: 'C1', body: 'Body 1', image: imgPath, buttons: [{ text: 'Pick', id: 'c1' }] }]
  });
  const carCall = fix.calls.find(c => c.m === 'sendCarousel');
  assert.ok(Array.isArray(carCall.cards));
  assert.equal(carCall.quotedOrOptions?.text, 'Showcase');
  assert.equal(carCall.quotedOrOptions?.footer, 'Swipe');

  // 4. sendRichButtonGrid only used when grid: true and receives (jid, { text, footer, cards }, opts)
  await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    grid: true,
    title: 'Grid',
    footer: 'Tap',
    cards: [{ title: 'G1', body: 'Option 1', buttons: [{ text: 'Open', id: 'g1' }] }]
  });
  const gridCall = fix.calls.find(c => c.m === 'sendRichButtonGrid');
  assert.equal(gridCall.grid.text, 'Grid');
  assert.ok(Array.isArray(gridCall.grid.cards));

  // 5. Single-item album & local video buffer fall back cleanly to sendMessage instead of crashing sendAlbumMessage
  const singleAlbum = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    album: [{ path: imgPath, mediaType: 'image', caption: 'Solo' }]
  });
  assert.equal(singleAlbum.usedNativeAlbum, false);
  const vidAlbum = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    album: [{ path: vidPath, mediaType: 'video' }, { path: vidPath, mediaType: 'video' }]
  });
  assert.equal(vidAlbum.usedNativeAlbum, false);
  assert.equal(fix.calls.filter(c => c.m === 'sendAlbumMessage').length, 0);

  // 6. chat_modify mute sets absolute future Unix ms timestamp
  const before = Date.now();
  await fix.adapter.executeOperation({
    operation: 'chat_modify',
    jid: dmJid,
    action: 'mute',
    duration: '1h'
  });
  const muteCall = fix.calls.find(c => c.m === 'chatModify' && 'mute' in c.mod);
  assert.ok(muteCall.mod.mute >= before + 3500_000, `Expected absolute future ms, got ${muteCall.mod.mute}`);

  // 7. group_status fallback uses groupStatus: true and rejects non-group JID
  await assert.rejects(
    () => fix.adapter.executeOperation({ operation: 'group_status', jid: dmJid, text: 'nope' }),
    /group JID/i
  );
  await fix.adapter.executeOperation({ operation: 'group_status', jid: groupJid, text: 'Group vibe' });
  const gsCall = fix.calls.find(c => c.m === 'sendMessage' && c.content?.groupStatus === true);
  assert.ok(gsCall);
  assert.equal(gsCall.content.text, 'Group vibe');

  // 8. newsletter_action update_picture forwards hd dimensions
  await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'update_picture', jid: chJid, path: imgPath, hd: true });
  const nupCall = fix.calls.find(c => c.m === 'newsletterUpdatePicture');
  assert.deepEqual(nupCall.dims, { hd: true });

  // 9. business_action cover_remove passes id; quick_reply_remove passes timestamp
  await fix.adapter.executeOperation({ operation: 'business_action', action: 'cover_remove', id: 'cover-123' });
  assert.equal(fix.calls.find(c => c.m === 'removeCoverPhoto').id, 'cover-123');
  await fix.adapter.executeOperation({ operation: 'business_action', action: 'quick_reply_remove', timestamp: '1735000000' });
  assert.equal(fix.calls.find(c => c.m === 'removeQuickReply').timestamp, '1735000000');

  // 10. account_action check_number falls back to onWhatsApp
  const chk = await fix.adapter.executeOperation({ operation: 'account_action', action: 'check_number', phoneNumber: '+15551234567' });
  assert.equal(chk.phoneNumber, '15551234567');
  assert.deepEqual(fix.calls.find(c => c.m === 'onWhatsApp').nums, ['15551234567']);

  // 11. account_action reachability_set uses (usersArray, 'true'|'false')
  await fix.adapter.executeOperation({
    operation: 'account_action',
    action: 'reachability_set',
    users: [{ externalId: 'ext-1', integratorId: 7 }],
    enabled: false
  });
  const reachCall = fix.calls.find(c => c.m === 'setReachabilitySettings');
  assert.deepEqual(reachCall.users, [{ externalId: 'ext-1', integratorId: 7 }]);
  assert.equal(reachCall.enabled, 'false');

  // 12. chat_blocking_get takes 0 args; chat_blocking_set takes 'block'|'unblock'
  await fix.adapter.executeOperation({ operation: 'account_action', action: 'chat_blocking_get' });
  assert.deepEqual(fix.calls.find(c => c.m === 'getChatBlockingStatus').args, []);
  await fix.adapter.executeOperation({ operation: 'account_action', action: 'chat_blocking_set', value: 'block' });
  assert.deepEqual(fix.calls.find(c => c.m === 'updateChatBlockingStatus').args, ['block']);

  // 13. group_call passes boolean isVideo (NOT { video: false } object!)
  await fix.adapter.executeOperation({ operation: 'account_action', action: 'group_call', jid: groupJid, jids: [dmJid], mediaType: 'audio' });
  const gcCall = fix.calls.find(c => c.m === 'groupCall');
  assert.strictEqual(gcCall.isVideo, false);
});

test('composeSystemNotification routes all system notices through the model and respects its decisions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-sysnotif-'));
  const store = new Store(join(home, 'emma.sqlite'));
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });

  let nextResponse = null;
  const runtime = new AgentRuntime({
    store,
    settings: {},
    workspace: home,
    provider: {
      complete: async () => nextResponse
    }
  });

  // Model suppresses noisy notification
  nextResponse = { type: 'final', text: JSON.stringify({ shouldSend: false, delivery: 'silent', reason: 'too noisy' }) };
  const suppressed = await runtime.composeSystemNotification({
    kind: 'task_progress',
    chatId: '15551112222@s.whatsapp.net',
    allowSuppress: true,
    event: { step: 4, toolName: 'run_command' }
  });
  assert.equal(suppressed.shouldSend, false);
  assert.equal(suppressed.delivery, 'silent');
  assert.equal(suppressed.modelDecided, true);

  // Model rewrites notification as natural text with quote=false
  nextResponse = {
    shouldSend: true,
    delivery: 'text',
    quote: false,
    text: 'All updated and back online—smooth restart!',
    reason: 'owner requested update restart'
  };
  const restart = await runtime.composeSystemNotification({
    kind: 'update_restart_complete',
    chatId: '15551112222@s.whatsapp.net',
    quoteMessageId: 'M-1',
    allowSuppress: true,
    event: { updated: true, previousCommit: 'abc1234', targetCommit: 'def5678' }
  });
  assert.equal(restart.shouldSend, true);
  assert.equal(restart.delivery, 'text');
  assert.equal(restart.quote, false);
  assert.equal(restart.text, 'All updated and back online—smooth restart!');

  // Model chooses reaction delivery when allowed and quote exists
  nextResponse = {
    shouldSend: true,
    delivery: 'react',
    reactionEmoji: '✅',
    reason: 'quick confirmation'
  };
  const reacted = await runtime.composeSystemNotification({
    kind: 'background_task_completed',
    chatId: '120363000000000111@g.us',
    quoteMessageId: 'M-2',
    allowReaction: true,
    event: { goal: 'Clean temp files' }
  });
  assert.equal(reacted.shouldSend, true);
  assert.equal(reacted.delivery, 'react');
  assert.equal(reacted.reactionEmoji, '✅');

  // Voice downgraded to text on @newsletter channels
  nextResponse = {
    shouldSend: true,
    delivery: 'voice',
    text: 'Back up and running.',
    speechText: 'Back up and running.',
    reason: 'status'
  };
  const chVoice = await runtime.composeSystemNotification({
    kind: 'restart_complete',
    chatId: '120363000000009999@newsletter',
    allowVoice: true,
    event: { updated: false }
  });
  assert.equal(chVoice.delivery, 'text');

  // Provider unavailable: suppress when allowSuppress=true, guarded fallback when allowSuppress=false
  const offlineRuntime = new AgentRuntime({ store, settings: {}, workspace: home, provider: null });
  const offProgress = await offlineRuntime.composeSystemNotification({
    kind: 'task_progress',
    chatId: '15551112222@s.whatsapp.net',
    allowSuppress: true,
    fallbackText: 'Raw progress'
  });
  assert.equal(offProgress.shouldSend, false);
  const offCritical = await offlineRuntime.composeSystemNotification({
    kind: 'task_failure',
    chatId: '15551112222@s.whatsapp.net',
    allowSuppress: false,
    fallbackText: 'Hit a snag finishing that.'
  });
  assert.equal(offCritical.shouldSend, true);
  assert.equal(offCritical.text, 'Hit a snag finishing that.');

  // Sanity check: server.mjs routes restart/background notices through deliverModelSystemNotification, not raw templates
  const serverSrc = await readFile(join(process.cwd(), 'apps/server/server.mjs'), 'utf8');
  assert.equal(serverSrc.includes('Background task completed: ${goal}'), false);
  assert.equal(serverSrc.includes('I pulled the latest updates (${shortBefore} -> ${shortAfter}), shut down cleanly'), false);
  assert.ok(serverSrc.includes('deliverModelSystemNotification('));
});
