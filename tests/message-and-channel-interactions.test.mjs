import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptPollVote, jidNormalizedUser } from 'gitplog';
import { BaileysAdapter, extractPollCreationData, encryptPollVotePayload } from '../apps/gateway/baileys.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, validateProposal } from '../apps/agent/engine.mjs';
import { evaluateTaskConfirmation } from '../apps/agent/task-review.mjs';
import { WHATSAPP_OPERATION_ALIASES, isInteractMessageReadOnly, resolveEffectiveInteractAction } from '../apps/agent/outbound-guard.mjs';
import { deterministicStandaloneToolCheck, describeStandaloneOutboundEvent } from '../apps/server/lib/standalone-tools.mjs';

function makeEvents() {
  const handlers = new Map();
  return {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) || []), fn]); },
    off(name, fn) { handlers.set(name, (handlers.get(name) || []).filter(x => x !== fn)); },
    async emit(name, payload) { for (const fn of handlers.get(name) || []) await fn(payload); }
  };
}

async function setupGateway(extraSock = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-msg-channel-'));
  const events = makeEvents();
  const calls = [];
  const botJid = '15550000001@s.whatsapp.net';
  const chJid = '120363000000009999@newsletter';
  const sock = {
    ev: events,
    user: { id: botJid, name: 'EMMA' },
    sendMessage: async (jid, content, opts) => {
      calls.push({ m: 'sendMessage', jid, content, opts });
      return { key: { id: `SENT-${calls.length}`, remoteJid: jid, fromMe: true }, message: content };
    },
    sendPoll: async (jid, question, options, opts) => {
      calls.push({ m: 'sendPoll', jid, question, options, opts });
      return { key: { id: `POLL-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendImagePoll: async (jid, poll, opts) => {
      assert.equal(typeof poll, 'object');
      assert.ok(Array.isArray(poll?.values) && poll.values.length >= 2);
      calls.push({ m: 'sendImagePoll', jid, poll, opts });
      return { key: { id: `IMG-POLL-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    replyButton: async (jid, buttons, quotedOrOptions, maybeOptions) => {
      assert.ok(Array.isArray(buttons) && buttons.length >= 1);
      calls.push({ m: 'replyButton', jid, buttons, quotedOrOptions, maybeOptions });
      return { key: { id: `BTN-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendRichButtonGrid: async (jid, grid, opts) => {
      assert.equal(typeof grid, 'object');
      assert.ok(Array.isArray(grid?.cards) && grid.cards.length >= 1);
      calls.push({ m: 'sendRichButtonGrid', jid, grid, opts });
      return { key: { id: `GRID-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendCarousel: async (jid, cards, quotedOrOptions, maybeOptions) => {
      assert.ok(Array.isArray(cards) && cards.length >= 1);
      calls.push({ m: 'sendCarousel', jid, cards, quotedOrOptions, maybeOptions });
      return { key: { id: `CAROUSEL-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    sendAlbumMessage: async (jid, media, opts) => {
      assert.ok(Array.isArray(media) && media.length >= 2);
      calls.push({ m: 'sendAlbumMessage', jid, media, opts });
      return { key: { id: `ALBUM-${calls.length}`, remoteJid: jid, fromMe: true } };
    },
    readMessages: async keys => { calls.push({ m: 'readMessages', keys }); },
    star: async (jid, keys, star) => { calls.push({ m: 'star', jid, keys, star }); },
    chatModify: async (mod, jid) => { calls.push({ m: 'chatModify', mod, jid }); },
    onWhatsApp: async (...numbers) => numbers.map(n => ({ jid: `${String(n).replace(/^\+/, '')}@s.whatsapp.net`, exists: true })),
    newsletterMetadata: async (type, key) => {
      calls.push({ m: 'newsletterMetadata', type, key });
      return { id: chJid, name: 'EMMA Channel', subscriber_count: 100 };
    },
    newsletterFetchMessages: async (type, key, count, after, before) => {
      calls.push({ m: 'newsletterFetchMessages', type, key, count, after, before });
      return [
        {
          key: { id: 'CH-POST-1', server_id: '777', remoteJid: chJid },
          message: { conversation: 'Channel announcement #1' },
          messageTimestamp: 1735000000
        }
      ];
    },
    newsletterReactMessage: async (jid, serverId, emoji) => {
      calls.push({ m: 'newsletterReactMessage', jid, serverId, emoji });
    },
    newsletterAdminCount: async jid => { calls.push({ m: 'newsletterAdminCount', jid }); return 2; },
    newsletterAdminCapabilities: async jid => { calls.push({ m: 'newsletterAdminCapabilities', jid }); return { canPost: true, canEdit: true }; },
    newsletterCanPostStatus: async jid => { calls.push({ m: 'newsletterCanPostStatus', jid }); return { allowed: true }; },
    newsletterChangeOwner: async (jid, newOwner) => { calls.push({ m: 'newsletterChangeOwner', jid, newOwner }); },
    newsletterDemote: async (jid, user) => { calls.push({ m: 'newsletterDemote', jid, user }); },
    subscribeNewsletterUpdates: async jid => { calls.push({ m: 'subscribeNewsletterUpdates', jid }); return { duration: '3600' }; },
    newsletterDelete: async jid => { calls.push({ m: 'newsletterDelete', jid }); },
    newsletterUpdate: async (jid, updates) => { calls.push({ m: 'newsletterUpdate', jid, updates }); },
    addMessageLabel: async (jid, msgId, labelId) => { calls.push({ m: 'addMessageLabel', jid, msgId, labelId }); },
    requestPlaceholderResend: async key => { calls.push({ m: 'requestPlaceholderResend', key }); return 'PDO-REQ-1'; },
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
  return { home, adapter, events, calls, sock, botJid, chJid };
}

test('encryptPollVotePayload produces valid AES-GCM vote decryptable by gitplog decryptPollVote', async () => {
  const pollMsgId = 'POLL-ENC-TEST-1';
  const pollCreatorJid = '15550000001@s.whatsapp.net';
  const voterJid = '15551112222@s.whatsapp.net';
  const encKey = randomBytes(32);

  const pollCreationMsg = {
    pollCreationMessage: {
      name: 'Launch day?',
      selectableOptionsCount: 1,
      options: [{ optionName: 'Monday' }, { optionName: 'Tuesday' }],
      encKey
    }
  };
  const extracted = extractPollCreationData(pollCreationMsg);
  assert.equal(extracted.question, 'Launch day?');
  assert.deepEqual(extracted.options.map(o => o.name), ['Monday', 'Tuesday']);

  const selectedHashes = [extracted.options[1].hash];
  const encrypted = encryptPollVotePayload({
    creationKey: { id: pollMsgId, remoteJid: pollCreatorJid, fromMe: true },
    creationMessage: pollCreationMsg,
    selectedOptions: ['Tuesday'],
    voterJid,
    meJid: pollCreatorJid,
    encKey
  });

  const decrypted = decryptPollVote(
    { encPayload: encrypted.encPayload, encIv: encrypted.encIv },
    { pollCreatorJid: jidNormalizedUser(pollCreatorJid), pollMsgId, pollEncKey: encKey, voterJid: jidNormalizedUser(voterJid) }
  );
  assert.equal(decrypted.selectedOptions.length, 1);
  assert.equal(Buffer.from(decrypted.selectedOptions[0]).toString('hex'), selectedHashes[0]);
});

test('polls: send_poll (standard, quiz, image poll), vote_poll, tally tracking, poll_results & snapshot', async t => {
  const fix = await setupGateway();
  t.after(async () => { await fix.adapter.disconnect(); await rm(fix.home, { recursive: true, force: true }); });
  const groupJid = '120363000000000111@g.us';

  const imgPath = join(fix.home, 'opt.png');
  await writeFile(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  // 1. Standard poll via gateway executeOperation
  const created = await fix.adapter.executeOperation({
    operation: 'send_poll',
    jid: groupJid,
    question: 'Best language?',
    options: ['JavaScript', 'Python', 'Rust'],
    selectableCount: 1,
    hideVoter: true,
    canAddOption: true
  });
  assert.equal(created.accepted, true);
  assert.equal(created.pollType, 'standard');
  assert.ok(fix.adapter.pollVotes.has(created.messageId));

  // 2. Vote on that poll by option name & index
  const voted = await fix.adapter.executeOperation({
    operation: 'vote_poll',
    jid: groupJid,
    messageId: created.messageId,
    selectedOptions: ['Python']
  });
  assert.equal(voted.accepted, true);
  assert.deepEqual(voted.selectedOptions, ['Python']);

  // Verify outbound poll vote used encrypted payload
  const sentVoteCall = fix.calls.find(c => c.m === 'sendMessage' && c.content?.pollUpdate);
  assert.ok(sentVoteCall);
  assert.equal(sentVoteCall.content.pollUpdate.key.id, created.messageId);

  // 3. Simulate external encrypted vote arriving in messages.update and tally via poll_results
  const pollRec = fix.adapter.pollVotes.get(created.messageId);
  const voter2 = '15559998888@s.whatsapp.net';
  const extEnc = encryptPollVotePayload({
    creationKey: { id: created.messageId, remoteJid: groupJid, fromMe: true },
    encKey: pollRec.encKey,
    voterJid: voter2,
    meJid: fix.botJid,
    selectedOptions: [createHash('sha256').update('Python').digest().toString('hex')]
  });
  await fix.events.emit('messages.update', [{
    key: { id: created.messageId, remoteJid: groupJid, fromMe: true },
    update: {
      pollUpdates: [{
        pollUpdateMessageKey: { id: 'VOTE-EXT-1', participant: voter2, fromMe: false, remoteJid: groupJid },
        vote: extEnc,
        senderTimestampMs: Date.now()
      }]
    }
  }]);

  const results = await fix.adapter.executeOperation({
    operation: 'poll_results',
    jid: groupJid,
    messageId: created.messageId
  });
  assert.equal(results.totalVotes, 2);
  assert.equal(results.options.find(o => o.name === 'Python').count, 2);

  // 4. Publish poll snapshot
  const snapshot = await fix.adapter.executeOperation({
    operation: 'poll_results',
    jid: groupJid,
    messageId: created.messageId,
    publish: true
  });
  assert.equal(snapshot.published, true);
  assert.ok(fix.calls.some(c => c.m === 'sendMessage' && c.content?.pollResult?.name === 'Best language?'));

  // 5. Image poll routes cleanly via sendImagePoll
  const imgPoll = await fix.adapter.executeOperation({
    operation: 'send_poll',
    jid: groupJid,
    question: 'Pick a cover',
    options: [
      { name: 'Sunrise', image: imgPath },
      { name: 'Sunset', image: imgPath }
    ]
  });
  assert.equal(imgPoll.isImagePoll, true);
  assert.ok(fix.calls.some(c => c.m === 'sendImagePoll'));

  // 6. Quiz poll
  const quiz = await fix.adapter.executeOperation({
    operation: 'send_poll',
    jid: groupJid,
    question: '2+2=?',
    options: ['3', '4'],
    pollType: 'quiz',
    correctAnswer: '4'
  });
  assert.equal(quiz.pollType, 'quiz');
});

test('send_interactive covers quick buttons, nativeFlow CTA, list sections, carousel cards, and media album', async t => {
  const fix = await setupGateway();
  t.after(async () => { await fix.adapter.disconnect(); await rm(fix.home, { recursive: true, force: true }); });
  const dmJid = '15551112222@s.whatsapp.net';

  const imgPath = join(fix.home, 'slide.png');
  await writeFile(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const btnRes = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    text: 'Confirm slot?',
    footer: 'EMMA Booking',
    buttons: [{ text: 'Yes', id: 'confirm_yes' }, { text: 'No', id: 'confirm_no' }]
  });
  assert.equal(btnRes.mode, 'buttons');

  const ctaRes = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    text: 'Quick links',
    nativeFlow: [{ type: 'url', text: 'Open Docs', url: 'https://example.com' }]
  });
  assert.equal(ctaRes.mode, 'nativeFlow');

  const listRes = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    title: 'Menu',
    text: 'Choose an item',
    buttonText: 'Browse',
    sections: [{ title: 'Starters', rows: [{ title: 'Soup', id: 'soup', description: 'Warm tomato' }] }]
  });
  assert.equal(listRes.mode, 'list');

  const carouselRes = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    title: 'Featured',
    cards: [
      { title: 'Plan A', body: 'Starter tier', image: imgPath, buttons: [{ text: 'Select A', id: 'plan_a' }] },
      { title: 'Plan B', body: 'Pro tier', image: imgPath }
    ]
  });
  assert.equal(carouselRes.mode, 'carousel');

  const albumRes = await fix.adapter.executeOperation({
    operation: 'send_interactive',
    jid: dmJid,
    album: [
      { path: imgPath, mediaType: 'image', caption: 'Photo 1' },
      { path: imgPath, mediaType: 'image', caption: 'Photo 2' }
    ]
  });
  assert.equal(albumRes.mode, 'album');
  assert.equal(albumRes.count, 2);
});

test('inspect_message & unified interact_message handle all message types cleanly', async t => {
  const fix = await setupGateway();
  t.after(async () => { await fix.adapter.disconnect(); await rm(fix.home, { recursive: true, force: true }); });
  const dmJid = '15551112222@s.whatsapp.net';

  // Seed an inbound message wrapped in viewOnce + poll or text
  const inboundKey = { id: '3EB0ABC123DEF456', remoteJid: dmJid, fromMe: false };
  const inboundMsg = {
    key: inboundKey,
    pushName: 'Alice',
    messageTimestamp: 1735000100,
    message: {
      viewOnceMessage: {
        message: {
          extendedTextMessage: {
            text: 'Check this secret note',
            contextInfo: { stanzaId: 'PARENT-1', participant: dmJid }
          }
        }
      }
    }
  };
  fix.adapter.rememberMessageKey(inboundKey, inboundMsg, dmJid);

  const inspected = await fix.adapter.executeOperation({
    operation: 'inspect_message',
    jid: dmJid,
    messageId: 'latest'
  });
  assert.equal(inspected.messageId, '3EB0ABC123DEF456');
  assert.equal(inspected.unwrappedType, 'extendedTextMessage');
  assert.deepEqual(inspected.wrappers, ['viewOnceMessage']);
  assert.equal(inspected.quoted?.messageId, 'PARENT-1');
  assert.equal(inspected.capabilities.canReact, true);
  assert.equal(inspected.capabilities.canForward, true);

  // Unified interact_message dispatch checks
  const reactRes = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'react',
    jid: dmJid,
    messageId: 'latest',
    emoji: '👍'
  });
  assert.equal(reactRes.emoji, '👍');

  const replyRes = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'reply',
    jid: dmJid,
    messageId: 'latest',
    text: 'Got it!'
  });
  assert.equal(replyRes.accepted, true);

  const pinRes = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'pin',
    jid: dmJid,
    messageId: 'latest'
  });
  assert.equal(pinRes.unpinned, false);

  const starRes = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'star',
    jid: dmJid,
    messageId: 'latest'
  });
  assert.equal(starRes.starred, true);

  const forwardRes = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'forward',
    jid: dmJid,
    messageId: 'latest',
    target: '15553334444@s.whatsapp.net'
  });
  assert.equal(forwardRes.forwarded, true);

  // Poll add option via interact_message
  const poll = await fix.adapter.executeOperation({
    operation: 'send_poll',
    jid: dmJid,
    question: 'Snacks?',
    options: ['Chips', 'Fruit'],
    canAddOption: true
  });
  const addOpt = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'poll_add_option',
    jid: dmJid,
    messageId: poll.messageId,
    option: 'Nuts'
  });
  assert.equal(addOpt.option, 'Nuts');
  assert.ok(fix.calls.some(c => c.m === 'sendMessage' && c.content?.pollAddOption?.addOption?.optionName === 'Nuts'));
});

test('WhatsApp channels (@newsletter): resolve, fetch_messages caching server_id, react routing, admin/post/poll actions & events', async t => {
  const fix = await setupGateway();
  t.after(async () => { await fix.adapter.disconnect(); await rm(fix.home, { recursive: true, force: true }); });
  const chJid = fix.chJid;

  // 1. resolve_jid supports @newsletter & whatsapp.com/channel/ link
  const resolvedLink = await fix.adapter.executeOperation({
    operation: 'resolve_jid',
    query: 'https://whatsapp.com/channel/0029VaTESTCODE'
  });
  assert.equal(resolvedLink.jid, chJid);
  assert.equal(resolvedLink.kind, 'newsletter');

  // 2. fetch_messages invokes newsletterFetchMessages('jid', chJid, cap, after, before) and caches server_id
  const fetched = await fix.adapter.executeOperation({
    operation: 'newsletter_action',
    action: 'fetch_messages',
    jid: chJid,
    limit: 5,
    after: 1734990000
  });
  assert.equal(fetched.count, 1);
  const fetchCall = fix.calls.find(c => c.m === 'newsletterFetchMessages');
  assert.equal(fetchCall.type, 'jid');
  assert.equal(fetchCall.key, chJid);
  assert.equal(fetchCall.count, 5);
  assert.equal(fetchCall.after, 1734990000);

  // 3. Direct react & interact_message on @newsletter post automatically route to newsletterReactMessage using cached server_id
  const reacted = await fix.adapter.executeOperation({
    operation: 'interact_message',
    action: 'react',
    jid: chJid,
    messageId: 'CH-POST-1',
    emoji: '🔥'
  });
  assert.equal(reacted.serverId, '777');
  assert.equal(reacted.emoji, '🔥');
  assert.ok(fix.calls.some(c => c.m === 'newsletterReactMessage' && c.jid === chJid && c.serverId === '777' && c.emoji === '🔥'));

  // 4. Channel post & poll
  const postRes = await fix.adapter.executeOperation({
    operation: 'newsletter_action',
    action: 'post',
    jid: chJid,
    text: 'Weekly update #2'
  });
  assert.equal(postRes.action, 'post');

  const chPoll = await fix.adapter.executeOperation({
    operation: 'newsletter_action',
    action: 'send_poll',
    jid: chJid,
    question: 'Favorite feature?',
    options: ['Polls', 'Channels']
  });
  assert.equal(chPoll.jid, chJid);

  // 5. Channel admin & lifecycle actions
  const caps = await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'admin_capabilities', jid: chJid });
  assert.equal(caps.capabilities.canPost, true);
  const adminCount = await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'admin_count', jid: chJid });
  assert.equal(adminCount.count, 2);
  const canStatus = await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'can_post_status', jid: chJid });
  assert.equal(canStatus.allowed, true);
  await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'subscribe_updates', jid: chJid });
  await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'update', jid: chJid, updates: { description: 'Updated bio' } });
  await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'change_owner', jid: chJid, newOwnerJid: '15551234567@s.whatsapp.net' });
  await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'demote', jid: chJid, userJid: '15557654321@s.whatsapp.net' });
  await fix.adapter.executeOperation({ operation: 'newsletter_action', action: 'delete', jid: chJid });
  assert.ok(fix.calls.some(c => c.m === 'newsletterUpdate' && c.updates.description === 'Updated bio'));
  assert.ok(fix.calls.some(c => c.m === 'newsletterDelete' && c.jid === chJid));

  // 6. Channel live-update vote & reaction normalization
  const receivedEvents = [];
  fix.adapter.onEvent = evt => receivedEvents.push(evt);
  const chPollRec = fix.adapter.pollVotes.get(chPoll.messageId);
  assert.ok(chPollRec);
  await fix.events.emit('newsletter.live-update', {
    id: chJid,
    messages: [{
      server_id: '888',
      votes: [{ name: 'Channels', senderCount: 3 }]
    }]
  });
  const rxNorm = await fix.adapter.normalizeSocketEvent('newsletter.reaction', {
    id: chJid,
    server_id: '777',
    reaction: { code: '❤️', count: 5 }
  });
  assert.equal(rxNorm.chatType, 'newsletter');
  assert.equal(rxNorm.chatId, chJid);
});

test('aliases, outbound-guard helpers, task-review, AgentRuntime & standalone policy checks', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-policy-test-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });

  // 1. Aliases
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('interact'), 'interact_message');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('reply_message'), 'interact_message');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('inspect'), 'inspect_message');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('vote'), 'vote_poll');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('poll_tally'), 'poll_results');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('carousel'), 'send_interactive');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('album'), 'send_interactive');
  assert.equal(WHATSAPP_OPERATION_ALIASES.get('channel'), 'newsletter_action');

  // 2. Read-only vs mutating helper
  assert.equal(isInteractMessageReadOnly({ action: 'inspect' }), true);
  assert.equal(isInteractMessageReadOnly({ action: 'poll_results' }), true);
  assert.equal(isInteractMessageReadOnly({ action: 'poll_results', publish: true }), false);
  assert.equal(isInteractMessageReadOnly({ action: 'poll_snapshot' }), false);
  assert.equal(resolveEffectiveInteractAction({ emoji: '🎉' }), 'react');
  assert.equal(resolveEffectiveInteractAction({ selectedOptions: ['A'] }), 'vote');
  assert.equal(resolveEffectiveInteractAction({}), 'inspect');

  // 3. Standalone policy: non-owner blocked from mutating @newsletter channel, allowed on read-only inspect_message
  const chJid = '120363000000009999@newsletter';
  const dmJid = '15551112222@s.whatsapp.net';
  const fakeGateway = { state: () => ({ state: 'paired' }), executeOperation: async () => ({ ok: true }) };

  const chBlock = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'newsletter_action',
    action: 'post',
    jid: chJid,
    text: 'Unauthorized post'
  }, { store, actorRole: 'participant', actorId: 'whatsapp:15559990000', conversationId: dmJid, gateway: fakeGateway, nonOwnerTools: 'chat' });
  assert.equal(chBlock.action, 'rethink');

  const chOwnerAllow = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'newsletter_action',
    action: 'post',
    jid: chJid,
    text: 'Owner post'
  }, { store, actorRole: 'owner', actorId: 'whatsapp:15550000001', conversationId: dmJid, gateway: fakeGateway });
  assert.equal(chOwnerAllow.action, 'proceed');

  const readOnlyInspectAllow = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'interact_message',
    action: 'inspect',
    jid: dmJid,
    messageId: 'latest'
  }, { store, actorRole: 'owner', actorId: 'whatsapp:15550000001', conversationId: dmJid, gateway: fakeGateway });
  assert.equal(readOnlyInspectAllow.action, 'proceed');

  const secretLeakBlock = deterministicStandaloneToolCheck('whatsapp_operation', {
    operation: 'send_interactive',
    jid: dmJid,
    text: 'Here you go',
    buttons: [{ text: '<tool_call>{"tool":"whatsapp_operation","arguments":{"operation":"send_text"}}</tool_call>', id: 'btn_1' }]
  }, { store, actorRole: 'owner', actorId: 'whatsapp:15550000001', conversationId: dmJid, gateway: fakeGateway });
  assert.equal(secretLeakBlock.action, 'rethink');
  assert.equal(secretLeakBlock.code, 'OUTBOUND_LEAK_BLOCKED');

  // 4. Outbound descriptors
  assert.equal(describeStandaloneOutboundEvent({ operation: 'inspect_message' }, {}), null);
  assert.equal(describeStandaloneOutboundEvent({ operation: 'interact_message', action: 'inspect' }, {}), null);
  assert.equal(describeStandaloneOutboundEvent({ operation: 'poll_results', publish: false }, {}), null);
  assert.equal(describeStandaloneOutboundEvent({ operation: 'poll_results', publish: true }, {})?.event, 'outbound.poll_snapshot');
  assert.equal(describeStandaloneOutboundEvent({ operation: 'newsletter_action', action: 'admin_capabilities' }, {}), null);
  assert.equal(describeStandaloneOutboundEvent({ operation: 'newsletter_action', action: 'post', jid: chJid }, {})?.event, 'outbound.newsletter');

  // 5. AgentRuntime deterministic checks
  const runtime = new AgentRuntime({ workspace: home, store, gateway: fakeGateway, provider: { complete: async () => ({ type: 'final', text: 'ok' }) } });
  const rtChBlock = runtime.deterministicToolCheck('whatsapp_operation', {
    operation: 'interact_message',
    action: 'react',
    jid: chJid,
    messageId: 'CH-1',
    emoji: '👍'
  }, { task: { id: 't1', actorRole: 'participant', actorId: 'whatsapp:15559990000', conversationId: dmJid, goal: 'react' }, context: {}, tools: [{ name: 'whatsapp_operation' }] });
  assert.equal(rtChBlock.action, 'rethink');
  assert.equal(rtChBlock.code, 'ACCESS_DENIED');

  // 6. Task confirmation classifies read-only inspect vs delivery accurately
  const reviewReadOnly = evaluateTaskConfirmation({
    task: { goal: 'Inspect the latest message' },
    context: {
      toolResults: [{ tool: 'whatsapp_operation', args: { operation: 'interact_message', action: 'inspect' }, result: { messageId: 'M1', unwrappedType: 'conversation' } }]
    },
    proposal: { type: 'final', text: 'It is a plain text message.' }
  });
  assert.equal(reviewReadOnly.confirmed, true);
  assert.equal(reviewReadOnly.status, 'confirmed');

  // 7. Proposal normalization supports reply_message alias
  const parsedProp = validateProposal({ type: 'tool_call', tool: 'reply_message', arguments: { messageId: 'quoted', text: 'Sure!' } }, 't2', 's1');
  assert.equal(parsedProp.tool, 'whatsapp_operation');
  assert.equal(parsedProp.arguments.operation, 'interact_message');
  assert.equal(parsedProp.arguments.action, 'reply');
});
