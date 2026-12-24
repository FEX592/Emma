import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_WHATSAPP_INBOUND_EVENTS,
  BaileysAdapter,
  encryptPollVotePayload,
  extractPollCreationData
} from '../apps/gateway/baileys.mjs';

function sha256Buf(text) {
  return createHash('sha256').update(text).digest();
}

async function setupAdapter(extraSock = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-polls-inbound-'));
  const emitted = [];
  const calls = [];
  const botJid = '15550000001@s.whatsapp.net';
  const botLid = '99900000001@lid';
  const sock = {
    user: { id: botJid, lid: botLid, name: 'EMMA' },
    sendMessage: async (jid, content, opts) => {
      calls.push({ m: 'sendMessage', jid, content, opts });
      return { key: { id: `MSG-${calls.length}`, remoteJid: jid, fromMe: true }, message: content };
    },
    updateBioPrivacy: async value => {
      calls.push({ m: 'updateBioPrivacy', value });
      return { ok: true };
    },
    deleteGroupStatus: async (jid, key) => {
      calls.push({ m: 'deleteGroupStatus', jid, key });
      return { ok: true };
    },
    setContactBirthday: async (jid, birthday, contact) => {
      calls.push({ m: 'setContactBirthday', jid, birthday, contact });
      return { ok: true };
    },
    addLabel: async (jid, label) => {
      calls.push({ m: 'addLabel', jid, label });
      return { ok: true };
    },
    ...extraSock
  };
  const events = {
    handlers: new Map(),
    on(name, fn) { this.handlers.set(name, [...(this.handlers.get(name) || []), fn]); },
    off(name, fn) { this.handlers.set(name, (this.handlers.get(name) || []).filter(x => x !== fn)); },
    async emit(name, payload) { for (const fn of this.handlers.get(name) || []) await fn(payload); }
  };
  const sockWithEv = {
    ev: events,
    sendPresenceUpdate: async () => {},
    logout: async () => {},
    end: () => {},
    ...sock
  };
  const adapter = new BaileysAdapter({
    home,
    onEvent: evt => emitted.push(evt),
    authStateLoader: async () => ({ state: { creds: { registered: true, me: { id: botJid, lid: botLid } }, keys: {} }, saveCreds: async () => {} }),
    socketFactory: () => sockWithEv,
    versionFetcher: async () => ({ version: [2, 3000, 1030000000] })
  });
  await adapter.connect();
  await events.emit('connection.update', { connection: 'open' });
  adapter.antiBan.schedule = async (_meta, fn) => fn();
  return { adapter, calls, emitted, botJid, botLid, cleanup: async () => { await adapter.disconnect(); await rm(home, { recursive: true, force: true }); } };
}

test('extractPollCreationData supports V6, quiz V5, image poll metadata, and root messageSecret', () => {
  const secret = randomBytes(32);
  const v6 = extractPollCreationData({
    messageContextInfo: { messageSecret: secret },
    message: {
      pollCreationMessageV6: {
        name: 'V6 Question?',
        selectableOptionsCount: 2,
        options: [{ optionName: 'Alpha' }, { optionName: 'Beta' }],
        hideParticipantName: true,
        allowAddOption: true
      }
    }
  });
  assert.equal(v6.version, 6);
  assert.equal(v6.question, 'V6 Question?');
  assert.equal(v6.pollType, 'standard');
  assert.equal(v6.hideVoter, true);
  assert.equal(v6.canAddOption, true);
  assert.equal(v6.encKey.length, 32);

  const quiz = extractPollCreationData({
    message: {
      pollCreationMessageV5: {
        name: '2+2?',
        pollType: 1,
        selectableOptionsCount: 1,
        options: [{ optionName: '3' }, { optionName: '4' }],
        correctAnswer: { optionName: '4' }
      }
    }
  });
  assert.equal(quiz.pollType, 'quiz');
  assert.equal(quiz.correctAnswer, '4');

  const imgPoll = extractPollCreationData({
    message: {
      pollCreationMessageV3: {
        name: 'Pick photo',
        pollContentType: 1,
        options: [{ optionName: 'Cat' }, { optionName: 'Dog' }]
      }
    }
  });
  assert.equal(imgPoll.isImagePoll, true);
});

test('send_poll quiz sends numeric pollType 1 and rejects quiz without correctAnswer', async () => {
  const { adapter, calls, cleanup } = await setupAdapter();
  try {
    await assert.rejects(
      () => adapter.executeOperation({
        operation: 'send_poll',
        jid: '12345@g.us',
        question: 'Capital of France?',
        options: ['Paris', 'Rome'],
        pollType: 'quiz'
      }),
      /correctAnswer/i
    );

    const res = await adapter.executeOperation({
      operation: 'send_poll',
      jid: '12345@g.us',
      question: 'Capital of France?',
      options: ['Paris', 'Rome'],
      pollType: 'quiz',
      correctAnswer: '1'
    });
    assert.equal(res.pollType, 'quiz');
    const sent = calls.find(c => c.m === 'sendMessage');
    assert.equal(sent.content.poll.pollType, 1);
    assert.equal(sent.content.poll.correctAnswer, 'Paris');
  } finally {
    await cleanup();
  }
});

test('poll_results publishes votes[{ name, voteCount }] and pollType matching gitplog', async () => {
  const { adapter, calls, cleanup } = await setupAdapter();
  try {
    const jid = '12345@g.us';
    const pollId = 'POLL-SNAP-1';
    adapter.rememberMessageKey(
      { id: pollId, remoteJid: jid, fromMe: true },
      { message: { pollCreationMessageV5: { name: 'Best lang?', pollType: 1, options: [{ optionName: 'JS' }, { optionName: 'Rust' }] } } },
      jid
    );
    adapter.recordPollCreation({
      messageId: pollId,
      jid,
      question: 'Best lang?',
      options: ['JS', 'Rust'],
      pollType: 'quiz',
      correctAnswer: 'JS',
      creatorJid: '15550000001@s.whatsapp.net'
    });
    adapter.recordPollVote({ messageId: pollId, voterJid: '15550000002@s.whatsapp.net', selectedOptions: ['JS'] });
    adapter.recordPollVote({ messageId: pollId, voterJid: '15550000003@s.whatsapp.net', selectedOptions: ['Rust'] });
    adapter.recordPollVote({ messageId: pollId, voterJid: '15550000004@s.whatsapp.net', selectedOptions: ['JS'] });

    const res = await adapter.executeOperation({ operation: 'poll_results', jid, messageId: pollId, publish: true });
    assert.equal(res.published, true);
    const sent = calls.find(c => c.m === 'sendMessage');
    assert.deepEqual(sent.content.pollResult, {
      name: 'Best lang?',
      pollType: 1,
      votes: [
        { name: 'JS', voteCount: 2 },
        { name: 'Rust', voteCount: 1 }
      ]
    });
  } finally {
    await cleanup();
  }
});

test('poll_add_option uses PollAddOptionMessage proto shape', async () => {
  const { adapter, calls, cleanup } = await setupAdapter();
  try {
    const jid = '12345@g.us';
    const pollId = 'POLL-ADD-1';
    adapter.rememberMessageKey({ id: pollId, remoteJid: jid, fromMe: true }, { message: {} }, jid);
    adapter.recordPollCreation({ messageId: pollId, jid, question: 'Lunch?', options: ['Pizza', 'Sushi'] });
    await adapter.executeOperation({
      operation: 'interact_message',
      action: 'poll_add_option',
      jid,
      messageId: pollId,
      option: 'Tacos'
    });
    const sent = calls.find(c => c.m === 'sendMessage');
    assert.deepEqual(sent.content.pollAddOption.pollCreationMessageKey.id, pollId);
    assert.deepEqual(sent.content.pollAddOption.addOption, { optionName: 'Tacos' });
  } finally {
    await cleanup();
  }
});

test('inbound poll.vote decodes raw gitplog vote hashes (avoiding Unknown) and updates tally', async () => {
  const { adapter, emitted, cleanup } = await setupAdapter();
  try {
    const jid = '12345@g.us';
    const pollId = 'POLL-LIVE-1';
    adapter.recordPollCreation({
      messageId: pollId,
      jid,
      question: 'Dinner?',
      options: ['Pasta', 'Salad'],
      creatorJid: '15550000001@s.whatsapp.net'
    });

    // Simulate gitplog poll.vote where selectedOptions got 'Unknown' because getMessage returns inner proto.Message
    const normalized = await adapter.handleInboundSocketEvent('poll.vote', {
      pollCreationMessageKey: { id: pollId, remoteJid: jid, fromMe: true },
      pollUpdateMessageKey: { id: 'VOTE-1', remoteJid: jid, participant: '15550000099@s.whatsapp.net', fromMe: false },
      voterJid: '15550000099@s.whatsapp.net',
      selectedOptions: ['Unknown'],
      selectedOptionHashes: [sha256Buf('Pasta').toString('utf8')],
      vote: { selectedOptions: [sha256Buf('Pasta')] }
    });

    assert.equal(emitted.filter(e => e.event === 'poll.vote').length, 1);
    assert.equal(normalized.actorJid, '15550000099@s.whatsapp.net');
    assert.deepEqual(normalized.data.selectedOptions, ['Pasta']);
    assert.equal(normalized.data.tally.totalVotes, 1);
    assert.equal(normalized.data.tally.options.find(o => o.name === 'Pasta').count, 1);
    assert.match(normalized.summary, /Pasta/);
  } finally {
    await cleanup();
  }
});

test('inbound messages.update handles both already-decrypted votes and encrypted LID/PN votes', async () => {
  const { adapter, botLid, cleanup } = await setupAdapter();
  try {
    const jid = '12345@g.us';
    const pollId = 'POLL-ENC-1';
    const encKey = randomBytes(32);
    const voterPhone = '15550000077@s.whatsapp.net';
    const voterLid = '88800000077@lid';
    adapter.rememberLidPhoneMapping(voterLid, voterPhone);
    adapter.recordPollCreation({
      messageId: pollId,
      jid,
      question: 'Time?',
      options: ['Morning', 'Evening'],
      encKey,
      creatorJid: botLid
    });

    // 1. Encrypted vote using LID creator + PN voter
    const encVote = encryptPollVotePayload({
      creationKey: { id: pollId, remoteJid: jid, fromMe: true },
      selectedOptions: ['Evening'],
      voterJid: voterPhone,
      meJid: botLid,
      encKey
    });
    const normEnc = await adapter.handleInboundSocketEvent('messages.update', [{
      key: { id: pollId, remoteJid: jid, fromMe: true },
      update: {
        pollUpdates: [{
          pollUpdateMessageKey: { id: 'V-ENC', remoteJid: jid, participant: voterLid, fromMe: false },
          vote: encVote
        }]
      }
    }]);
    assert.equal(normEnc.action, 'poll_update');
    assert.equal(adapter.computePollTally(adapter.pollVotes.get(pollId)).options.find(o => o.name === 'Evening').count, 1);

    // 2. Already-decrypted vote from gitplog
    const normDec = await adapter.handleInboundSocketEvent('messages.update', [{
      key: { id: pollId, remoteJid: jid, fromMe: true },
      update: {
        pollUpdates: [{
          pollUpdateMessageKey: { id: 'V-DEC', remoteJid: jid, participant: '15550000088@s.whatsapp.net', fromMe: false },
          voterJid: '15550000088@s.whatsapp.net',
          selectedOptions: ['Morning']
        }]
      }
    }]);
    assert.deepEqual(normDec.data.selectedOptions, ['Morning']);
    const tally = adapter.computePollTally(adapter.pollVotes.get(pollId));
    assert.equal(tally.totalVotes, 2);
  } finally {
    await cleanup();
  }
});

test('handleMessages auto-records inbound and fromMe poll creation messages', async () => {
  const { adapter, botLid, cleanup } = await setupAdapter();
  try {
    await adapter.handleMessages({
      type: 'notify',
      messages: [
        {
          key: { id: 'POLL-FROM-ME', remoteJid: '12345@g.us', fromMe: true },
          message: {
            pollCreationMessageV3: {
              name: 'My phone poll',
              options: [{ optionName: 'Yes' }, { optionName: 'No' }]
            },
            messageContextInfo: { messageSecret: randomBytes(32) }
          }
        },
        {
          key: { id: 'POLL-FROM-USER', remoteJid: '12345@g.us', participant: '15550000055@s.whatsapp.net', fromMe: false },
          message: {
            pollCreationMessageV6: {
              name: 'User poll',
              options: [{ optionName: 'One' }, { optionName: 'Two' }]
            },
            messageContextInfo: { messageSecret: randomBytes(32) }
          }
        }
      ]
    });
    assert.equal(adapter.pollVotes.get('POLL-FROM-ME')?.creatorJid, botLid);
    assert.equal(adapter.pollVotes.get('POLL-FROM-USER')?.question, 'User poll');
  } finally {
    await cleanup();
  }
});

test('newsletter.live-update updates channel poll tallies using newsletter + optionHash', async () => {
  const { adapter, cleanup } = await setupAdapter();
  try {
    const chJid = '120363000000000001@newsletter';
    const pollId = 'CH-POLL-1';
    adapter.recordPollCreation({
      messageId: pollId,
      jid: chJid,
      question: 'Feature?',
      options: ['Dark mode', 'Speed'],
      serverId: 42
    });

    const norm = await adapter.handleInboundSocketEvent('newsletter.live-update', {
      newsletter: chJid,
      messages: [{
        serverId: 42,
        votes: [
          { optionHash: sha256Buf('Dark mode').toString('hex'), count: 14 },
          { optionHash: sha256Buf('Speed').toString('hex'), count: 9 }
        ],
        reactions: [{ code: '👍', count: 5 }]
      }]
    });
    assert.equal(norm.isChannel, true);
    assert.equal(norm.chatType, 'newsletter');
    assert.equal(norm.chatId, chJid);
    const tally = adapter.computePollTally(adapter.pollVotes.get(pollId));
    assert.equal(tally.options.find(o => o.name === 'Dark mode').count, 14);
    assert.equal(tally.options.find(o => o.name === 'Speed').count, 9);
  } finally {
    await cleanup();
  }
});

test('all missing inbound events normalize accurately including fake-chat and all 6 newsletter events', async () => {
  const { adapter, cleanup } = await setupAdapter();
  try {
    assert.ok(ALL_WHATSAPP_INBOUND_EVENTS.includes('fake-chat'));

    const chJid = '120363000000000002@newsletter';
    const chEvents = [
      ['newsletter.live-update', { newsletter: chJid, messages: [{ serverId: 1 }] }],
      ['newsletter.reaction', { id: chJid, server_id: '2', reaction: { code: '🔥', count: 1 } }],
      ['newsletter.view', { id: chJid, server_id: '3', count: 25 }],
      ['newsletter-participants.update', { id: chJid, author: '15551112222@s.whatsapp.net', user: '15553334444@s.whatsapp.net', action: 'promote', new_role: 'ADMIN' }],
      ['newsletter-settings.update', { id: chJid, update: { name: 'EMMA News' } }],
      ['newsletter.status', { id: chJid, messageId: 'ST-1', serverId: 4, isSender: false, viewsCount: 10 }]
    ];
    for (const [evtName, payload] of chEvents) {
      const n = await adapter.normalizeSocketEvent(evtName, payload);
      assert.equal(n.isChannel, true, `${evtName} should have isChannel=true`);
      assert.equal(n.chatType, 'newsletter', `${evtName} should have chatType=newsletter`);
      assert.equal(n.chatId, chJid, `${evtName} should set chatId=${chJid}`);
      assert.equal(n.eventCategory, 'newsletter', `${evtName} should set eventCategory=newsletter`);
    }

    const joinReq = await adapter.normalizeSocketEvent('group.join-request', {
      id: '12345@g.us',
      participant: '15559998888@s.whatsapp.net',
      action: 'created',
      method: 'invite_link'
    });
    assert.equal(joinReq.actionable, true);
    assert.equal(joinReq.eventCategory, 'group_join_request');

    const mtag = await adapter.normalizeSocketEvent('group.member-tag.update', {
      groupId: '12345@g.us',
      participant: '15559998888@s.whatsapp.net',
      label: 'Mod'
    });
    assert.equal(mtag.eventCategory, 'group_member_tag');
    assert.equal(mtag.data.label, 'Mod');

    const callEvt = await adapter.normalizeSocketEvent('call', [{
      id: 'CALL-1',
      from: '15559998888@s.whatsapp.net',
      status: 'offer',
      isVideo: true,
      isGroup: false
    }]);
    assert.equal(callEvt.eventCategory, 'call');
    assert.equal(callEvt.data.status, 'offer');
    assert.equal(callEvt.data.isVideo, true);

    const blockEvt = await adapter.normalizeSocketEvent('blocklist.update', { blocklist: ['15559998888@s.whatsapp.net'], type: 'add' });
    assert.equal(blockEvt.eventCategory, 'blocklist');
    assert.equal(blockEvt.action, 'add');

    const lblEvt = await adapter.normalizeSocketEvent('labels.edit', { id: '7', name: 'VIP', deleted: false });
    assert.equal(lblEvt.eventCategory, 'labels');
    assert.equal(lblEvt.action, 'edit');

    const setEvt = await adapter.normalizeSocketEvent('settings.update', { setting: 'locale', value: 'en_US' });
    assert.equal(setEvt.eventCategory, 'settings');
    assert.equal(setEvt.action, 'locale');

    const histEvt = await adapter.normalizeSocketEvent('messaging-history.status', { syncType: 3, status: 'complete', explicit: true });
    assert.equal(histEvt.eventCategory, 'history');
    assert.equal(histEvt.action, 'complete');

    const fakeEvt = await adapter.normalizeSocketEvent('fake-chat', { jid: '15559998888@s.whatsapp.net', ids: ['BAD-1'], type: 'read' });
    assert.equal(fakeEvt.eventCategory, 'security');
    assert.equal(fakeEvt.messageId, 'BAD-1');
  } finally {
    await cleanup();
  }
});

test('doc-backed convenience wrappers: updateBioPrivacy, deleteGroupStatus, setContactBirthday, addLabel', async () => {
  const { adapter, calls, cleanup } = await setupAdapter();
  try {
    await adapter.executeOperation({ operation: 'privacy_settings', action: 'set', feature: 'bio', value: 'contacts' });
    assert.deepEqual(calls.at(-1), { m: 'updateBioPrivacy', value: 'contacts' });

    const gJid = '12345@g.us';
    adapter.rememberMessageKey({ id: 'GS-1', remoteJid: gJid, fromMe: true }, { message: { conversation: 'Hi' } }, gJid);
    await adapter.executeOperation({ operation: 'group_status', action: 'delete', jid: gJid, messageId: 'GS-1' });
    assert.equal(calls.at(-1).m, 'deleteGroupStatus');
    assert.equal(calls.at(-1).key.id, 'GS-1');

    await adapter.executeOperation({ operation: 'contact_action', action: 'birthday', jid: '15559998888@s.whatsapp.net', birthday: '1995-04-12', name: 'Alex' });
    assert.equal(calls.at(-1).m, 'setContactBirthday');
    assert.equal(calls.at(-1).birthday, '1995-04-12');

    await adapter.executeOperation({ operation: 'business_action', action: 'label_add', labelId: '9', name: 'Priority', color: 2 });
    assert.equal(calls.at(-1).m, 'addLabel');
    assert.deepEqual(calls.at(-1).label, { id: '9', name: 'Priority', color: 2 });
  } finally {
    await cleanup();
  }
});

test('vote_poll matches gitplog LID/PN identity, skips text messages for latest, refuses missing key, and rejects channels', async () => {
  const { decryptPollVote } = await import('gitplog');
  const { adapter, calls, botJid, botLid, cleanup } = await setupAdapter({
    groupMetadata: async jid => ({ id: jid, subject: 'Dev', addressingMode: 'lid', participants: [] })
  });
  try {
    const groupJid = '120363999000@g.us';
    const creatorLid = '77700011122@lid';
    const creatorPn = '15554443333@s.whatsapp.net';
    const encKey = randomBytes(32);

    // 1. Channel poll votes must fail loudly instead of returning accepted: true
    await assert.rejects(
      () => adapter.executeOperation({
        operation: 'vote_poll',
        jid: '120363000000000099@newsletter',
        messageId: 'CH-1',
        selectedOptions: ['Yes']
      }),
      err => err.code === 'WHATSAPP_CHANNEL_POLL_VOTE_UNSUPPORTED'
    );

    // 2. Receive a group poll from a @lid participant, followed by a user text message
    adapter.rememberLidPhoneMapping(creatorLid, creatorPn);
    await adapter.handleMessages({
      type: 'notify',
      messages: [
        {
          key: { id: 'GRP-POLL-1', remoteJid: groupJid, participant: creatorLid, participantAlt: creatorPn, fromMe: false },
          message: {
            pollCreationMessageV3: {
              name: 'Deploy today?',
              options: [{ optionName: 'Yes' }, { optionName: 'No' }]
            },
            messageContextInfo: { messageSecret: encKey }
          }
        },
        {
          key: { id: 'TEXT-AFTER-1', remoteJid: groupJid, participant: creatorLid, participantAlt: creatorPn, fromMe: false },
          message: { conversation: 'Emma vote Yes on that poll' }
        }
      ]
    });

    // 3. 'latest' must vote on GRP-POLL-1 (NOT TEXT-AFTER-1!) and encrypt with meLid + creatorLid matching gitplog group addressingMode='lid'
    const voteRes = await adapter.executeOperation({
      operation: 'vote_poll',
      jid: groupJid,
      selectedOptions: ['Yes']
    });
    assert.equal(voteRes.targetPollId, 'GRP-POLL-1');
    assert.equal(voteRes.voterJid, botLid);
    assert.equal(voteRes.pollCreatorJid, creatorLid);
    assert.equal(voteRes.addressingMode, 'lid');
    const sentVote = calls.find(c => c.m === 'sendMessage' && c.content?.pollUpdate);
    assert.equal(sentVote.content.pollUpdate.key.id, 'GRP-POLL-1');
    const decrypted = decryptPollVote(sentVote.content.pollUpdate.vote, {
      pollCreatorJid: creatorLid,
      pollMsgId: 'GRP-POLL-1',
      pollEncKey: encKey,
      voterJid: botLid
    });
    assert.equal(Buffer.from(decrypted.selectedOptions[0]).toString('hex'), sha256Buf('Yes').toString('hex'));

    // 4. Targeting a non-poll message explicitly must fail loudly
    await assert.rejects(
      () => adapter.executeOperation({
        operation: 'vote_poll',
        jid: groupJid,
        messageId: 'TEXT-AFTER-1',
        selectedOptions: ['Yes']
      }),
      err => err.code === 'WHATSAPP_POLL_NOT_FOUND'
    );

    // 5. Poll missing messageSecret must fail loudly (never fabricate randomBytes(32))
    adapter.rememberMessageKey(
      { id: 'NO-KEY-POLL', remoteJid: groupJid, participant: creatorLid, fromMe: false },
      { message: { pollCreationMessageV3: { name: 'No secret', options: [{ optionName: 'A' }, { optionName: 'B' }] } } },
      groupJid
    );
    await assert.rejects(
      () => adapter.executeOperation({
        operation: 'vote_poll',
        jid: groupJid,
        messageId: 'NO-KEY-POLL',
        selectedOptions: ['A']
      }),
      err => err.code === 'WHATSAPP_POLL_KEY_MISSING'
    );

    // 6. LID DM poll preserves raw @lid remoteJid and encrypts with meLid + creatorLid
    const dmLid = '66600011122@lid';
    const dmPn = '15559990000@s.whatsapp.net';
    const dmKey = randomBytes(32);
    adapter.rememberLidPhoneMapping(dmLid, dmPn);
    await adapter.handleMessages({
      type: 'notify',
      messages: [{
        key: { id: 'DM-LID-POLL', remoteJid: dmLid, remoteJidAlt: dmPn, fromMe: false },
        message: {
          pollCreationMessageV3: { name: 'Tea or coffee?', options: [{ optionName: 'Tea' }, { optionName: 'Coffee' }] },
          messageContextInfo: { messageSecret: dmKey }
        }
      }]
    });
    const dmVoteRes = await adapter.executeOperation({
      operation: 'vote_poll',
      jid: dmPn,
      messageId: 'DM-LID-POLL',
      selectedOptions: ['Coffee']
    });
    assert.equal(dmVoteRes.jid, dmLid);
    assert.equal(dmVoteRes.voterJid, botLid);
    assert.equal(dmVoteRes.pollCreatorJid, dmLid);
    const dmSent = calls.at(-1);
    const dmDecrypted = decryptPollVote(dmSent.content.pollUpdate.vote, {
      pollCreatorJid: dmLid,
      pollMsgId: 'DM-LID-POLL',
      pollEncKey: dmKey,
      voterJid: botLid
    });
    assert.equal(Buffer.from(dmDecrypted.selectedOptions[0]).toString('hex'), sha256Buf('Coffee').toString('hex'));

    // 7. send_poll passes explicit messageSecret so pollVotes stores the real wire key
    const created = await adapter.executeOperation({
      operation: 'send_poll',
      jid: groupJid,
      question: 'Snack?',
      options: ['Chips', 'Fruit']
    });
    const sentCreate = calls.find(c => c.m === 'sendMessage' && c.content?.poll?.name === 'Snack?');
    assert.ok(Buffer.isBuffer(sentCreate.content.poll.messageSecret));
    assert.deepEqual(adapter.pollVotes.get(created.messageId).encKey, sentCreate.content.poll.messageSecret);
    assert.equal(adapter.pollVotes.get(created.messageId).creatorJid, botLid);
    assert.ok(botJid);
  } finally {
    await cleanup();
  }
});
