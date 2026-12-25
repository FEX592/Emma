import test from 'node:test';
import assert from 'node:assert/strict';
import { generateWAMessageContent } from 'gitplog';
import {
  MENTION_ALL_MEMBER_LIMIT,
  MENTION_OUTCOMES,
  decideMentions,
  evaluateMentionAllEligibility,
  parseExplicitMentionInstruction,
  probeNativeMentionAllSupport,
  resolveParticipantCandidates
} from '../apps/agent/mentions.mjs';
import { stripRedundantQuotedMention } from '../apps/agent/outbound-guard.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function makeMembers(count, { selfAdmin = null, includeDuplicates = false } = {}) {
  const members = [
    { id: '2348000000001@s.whatsapp.net', lid: '100000000001@lid', notify: 'EMMA', admin: selfAdmin }
  ];
  for (let i = 2; i <= count; i += 1) {
    const pn = `234800000${String(i).padStart(4, '0')}@s.whatsapp.net`;
    const lid = `10000000${String(i).padStart(4, '0')}@lid`;
    let notify = `Member${i}`;
    if (i === 2) notify = 'Alice';
    if (i === 3) notify = 'Bob';
    if (i === 4) notify = 'Charlie';
    if (includeDuplicates && i === 5) notify = 'Alice';
    members.push({ id: lid, lid, pn, phoneNumber: pn, notify, admin: i === 2 ? 'admin' : null });
  }
  return members;
}

const GROUP_JID = '120363000000000001@g.us';
const SELF_JIDS = ['2348000000001@s.whatsapp.net', '100000000001@lid'];

test('installed gitplog library natively supports mentionAll via contextInfo.nonJidMentions = 1', async () => {
  const probe = await probeNativeMentionAllSupport();
  assert.equal(probe.supported, true);
  assert.equal(probe.mechanism, 'mentionAll');
  const wire = await generateWAMessageContent({ text: '@all Meeting moved to 3pm.', mentionAll: true }, {});
  assert.equal(wire.extendedTextMessage?.contextInfo?.nonJidMentions, 1);
  assert.equal(wire.extendedTextMessage?.contextInfo?.mentionedJid, undefined);
});

test('normal group messages, greetings, jokes, and soft references produce NONE', () => {
  const participants = makeMembers(10);
  for (const scenario of [
    { intent: 'greeting', text: 'Good morning everyone!' },
    { intent: 'joke', text: 'Haha that bug fooled Alice yesterday too.' },
    { intent: 'routine', text: 'Build is green.', userInstruction: 'tell everyone the build is green' },
    { intent: 'casual', text: 'Let everyone know I appreciate the update.', userInstruction: 'share with the group' }
  ]) {
    const decision = decideMentions({
      chatId: GROUP_JID,
      participants,
      selfJids: SELF_JIDS,
      ...scenario
    });
    assert.equal(decision.outcome, MENTION_OUTCOMES.NONE, `Expected NONE for ${scenario.intent}`);
    assert.equal(decision.mentionAll, false);
    assert.deepEqual(decision.mentions, []);
  }
});

test('individual and multiple participant mentions never escalate to @all', () => {
  const participants = makeMembers(12);
  const single = decideMentions({
    chatId: GROUP_JID,
    text: 'Please review the PR.',
    requestedMentions: ['Alice'],
    participants,
    selfJids: SELF_JIDS
  });
  assert.equal(single.outcome, MENTION_OUTCOMES.INDIVIDUAL);
  assert.equal(single.mentionAll, false);
  assert.equal(single.mentions.length, 1);
  assert.equal(single.mentions[0], '100000000002@lid');

  const multi = decideMentions({
    chatId: GROUP_JID,
    text: 'Can you three check the staging logs?',
    requestedMentions: ['Alice', 'Bob', 'Charlie'],
    participants,
    selfJids: SELF_JIDS
  });
  assert.equal(multi.outcome, MENTION_OUTCOMES.MULTIPLE);
  assert.equal(multi.mentionAll, false);
  assert.equal(multi.mentions.length, 3);
});

test('direct quoted reply to the same sender avoids redundant mention while multi-target keeps it', () => {
  const participants = makeMembers(8);
  const quotedOnly = decideMentions({
    chatId: GROUP_JID,
    text: 'Got it, done!',
    requestedMentions: ['Alice'],
    quotedMessageId: 'msg-1',
    quotedSenderName: 'Alice',
    quotedSenderId: '100000000002@lid',
    participants,
    selfJids: SELF_JIDS
  });
  assert.equal(quotedOnly.outcome, MENTION_OUTCOMES.NONE);
  assert.deepEqual(quotedOnly.mentions, []);

  const stripped = stripRedundantQuotedMention({
    text: '@Alice got it, done!',
    mentions: ['100000000002@lid'],
    quotedSenderName: 'Alice',
    quotedSenderId: '100000000002@lid'
  });
  assert.equal(stripped.stripped, true);
  assert.deepEqual(stripped.mentions, []);
});

test('ambiguous duplicate names return CLARIFY instead of guessing', () => {
  const participants = makeMembers(8, { includeDuplicates: true });
  const decision = decideMentions({
    chatId: GROUP_JID,
    text: 'Alice can you send the file?',
    requestedMentions: ['Alice'],
    participants,
    selfJids: SELF_JIDS
  });
  assert.equal(decision.outcome, MENTION_OUTCOMES.CLARIFY);
  assert.equal(decision.ambiguous.length, 1);
  assert.equal(decision.ambiguous[0].matches.length, 2);
  assert.deepEqual(decision.wireMentions, []);
});

test('LID and phone-number JIDs resolve strictly via verified mappings and exclude self and non-members', () => {
  const participants = makeMembers(6);
  const res = resolveParticipantCandidates(
    ['2348000000002@s.whatsapp.net', '100000000003@lid', '2348000000001@s.whatsapp.net', '2349999999999@s.whatsapp.net'],
    participants,
    { strictGroupOnly: true, selfJids: SELF_JIDS }
  );
  assert.deepEqual(res.resolved.map(r => r.primaryJid), ['100000000002@lid', '100000000003@lid']);
  assert.equal(res.excludedSelf.length, 1);
  assert.deepEqual(res.excludedNonMembers, ['2349999999999@s.whatsapp.net']);
});

test('native @all enforces the 32-member threshold and admin permissions without silent mass fallback', () => {
  assert.equal(MENTION_ALL_MEMBER_LIMIT, 32);

  // 32 members, non-admin -> ALLOWED
  const small = evaluateMentionAllEligibility({
    chatId: GROUP_JID,
    participants: makeMembers(32, { selfAdmin: null }),
    selfJids: SELF_JIDS,
    nativeMentionAllSupported: true
  });
  assert.equal(small.allowed, true);
  assert.equal(small.groupSize, 32);

  // 33 members, non-admin -> UNSUPPORTED (no silent fallback)
  const largeNonAdmin = decideMentions({
    chatId: GROUP_JID,
    text: 'Urgent deadline moved to 5pm!',
    userInstruction: 'tag everyone about the deadline',
    intent: 'deadline',
    urgency: 'urgent',
    audience: 'all',
    participants: makeMembers(33, { selfAdmin: null }),
    selfJids: SELF_JIDS,
    nativeMentionAllSupported: true
  });
  assert.equal(largeNonAdmin.outcome, MENTION_OUTCOMES.UNSUPPORTED);
  assert.equal(largeNonAdmin.mentionAll, false);
  assert.deepEqual(largeNonAdmin.mentions, []);
  assert.equal(largeNonAdmin.fallbackBlocked, true);
  assert.equal(largeNonAdmin.eligibility.code, 'ADMIN_REQUIRED_OVER_32');

  // 33 members, admin -> ALLOWED
  const largeAdmin = decideMentions({
    chatId: GROUP_JID,
    text: 'Urgent deadline moved to 5pm!',
    intent: 'deadline',
    urgency: 'urgent',
    audience: 'all',
    participants: makeMembers(33, { selfAdmin: 'admin' }),
    selfJids: SELF_JIDS,
    nativeMentionAllSupported: true
  });
  assert.equal(largeAdmin.outcome, MENTION_OUTCOMES.ALL);
  assert.equal(largeAdmin.mentionAll, true);
  assert.deepEqual(largeAdmin.wireMentions, []);
  assert.match(largeAdmin.text, /^@all /);
});

test('unsupported Baileys version returns UNSUPPORTED and blocks silent mass mentions', () => {
  const res = decideMentions({
    chatId: GROUP_JID,
    text: 'Emergency maintenance now.',
    mentionAllRequested: true,
    participants: makeMembers(10, { selfAdmin: 'admin' }),
    selfJids: SELF_JIDS,
    nativeMentionAllSupported: false
  });
  assert.equal(res.outcome, MENTION_OUTCOMES.UNSUPPORTED);
  assert.equal(res.mentionAll, false);
  assert.deepEqual(res.mentions, []);
  assert.equal(res.fallbackBlocked, true);
  assert.equal(res.eligibility.code, 'BAILEYS_UNSUPPORTED');
});

test('explicit no-mention instruction overrides automatic tagging and critical @all detection', () => {
  const parsed = parseExplicitMentionInstruction("Tell everyone the server is down, don't tag anyone");
  assert.equal(parsed.forbid, true);
  assert.equal(parsed.requestAll, false);

  const decision = decideMentions({
    chatId: GROUP_JID,
    text: 'Server is down, investigating.',
    userInstruction: "don't mention anyone",
    intent: 'emergency',
    urgency: 'urgent',
    audience: 'all',
    mentionAllRequested: true,
    requestedMentions: ['Alice'],
    participants: makeMembers(10, { selfAdmin: 'admin' }),
    selfJids: SELF_JIDS
  });
  assert.equal(decision.outcome, MENTION_OUTCOMES.NONE);
  assert.equal(decision.mentionAll, false);
  assert.deepEqual(decision.mentions, []);
});

test('BaileysGateway integration: native @all, >32 admin/non-admin, membership changes, ambiguous names, non-members, and failed send', async () => {
  const home = await mkdtemp(join(tmpdir(), 'emma-mentions-gw-'));
  const sent = [];
  let shouldFailSend = false;
  const mockSock = {
    user: { id: '2348000000001@s.whatsapp.net', lid: '100000000001@lid' },
    sendMessage: async (jid, content, options) => {
      if (shouldFailSend) throw new Error('platform rejected mentionAll');
      sent.push({ jid, content, options });
      return { key: { id: `m-${sent.length}`, remoteJid: jid, fromMe: true } };
    },
    sendPresenceUpdate: async () => {},
    groupMetadata: async (jid) => gw.getCachedGroupMetadata(jid)
  };
  const gw = new BaileysAdapter({ home });
  gw.sock = mockSock;
  gw.status = 'paired';
  // Disable anti-ban sleep in unit test
  gw.antiBan.schedule = async (_ctx, fn) => fn();

  try {
    // 1. Seed a 10-member group
    const smallMembers = makeMembers(10, { selfAdmin: null, includeDuplicates: true });
    gw.rememberGroupMetadata({ id: GROUP_JID, subject: 'Control Group', size: smallMembers.length, participants: smallMembers });
    // Add an unrelated contact outside the group
    gw.recordContactName('2349999999999@s.whatsapp.net', 'Outsider');

    // Non-member cannot be mentioned in group
    const outsiderRes = gw.resolveMentions(GROUP_JID, '@Outsider hello', ['Outsider']);
    assert.deepEqual(outsiderRes.mentions, []);

    // Ambiguous duplicate name ("Alice") throws MENTION_AMBIGUOUS instead of guessing
    await assert.rejects(
      gw.sendText(GROUP_JID, 'Hey Alice check this', { mentions: ['Alice'], typing: false }),
      { code: 'MENTION_AMBIGUOUS' }
    );

    // Individual mention succeeds with verified LID
    const indRes = await gw.sendText(GROUP_JID, 'Please check the build.', { mentions: ['Bob'], typing: false });
    assert.equal(indRes.accepted, true);
    assert.equal(indRes.mentionOutcome, 'INDIVIDUAL');
    assert.deepEqual(sent.at(-1).content.mentions, ['100000000003@lid']);
    assert.equal(sent.at(-1).content.mentionAll, undefined);

    // Native @all in <=32 group sends mentionAll: true WITHOUT enumerating mentionedJid
    const allRes = await gw.sendText(GROUP_JID, 'Standup starts in 5 minutes.', { mentionAll: true, typing: false });
    assert.equal(allRes.accepted, true);
    assert.equal(allRes.mentionAllUsed, true);
    assert.equal(allRes.mentionOutcome, 'ALL');
    assert.equal(sent.at(-1).content.mentionAll, true);
    assert.equal(sent.at(-1).content.mentions, undefined);
    assert.match(sent.at(-1).content.text, /^@all /);

    // Removed participant can no longer be mentioned
    gw.applyGroupParticipantsUpdate({ id: GROUP_JID, action: 'remove', participants: ['100000000003@lid'] });
    const afterRemove = gw.resolveMentions(GROUP_JID, 'Hey Bob', ['Bob']);
    assert.deepEqual(afterRemove.mentions, []);

    // >32 group non-admin blocks native @all without mass fallback
    const bigGroup = '120363000000000099@g.us';
    gw.rememberGroupMetadata({ id: bigGroup, subject: 'Big Group', size: 35, participants: makeMembers(35, { selfAdmin: null }) });
    await assert.rejects(
      gw.sendText(bigGroup, 'Important update', { mentionAll: true, typing: false }),
      { code: 'MENTION_ALL_UNSUPPORTED' }
    );

    // Promote EMMA to admin -> >32 group native @all now allowed
    gw.applyGroupParticipantsUpdate({ id: bigGroup, action: 'promote', participants: ['100000000001@lid'] });
    const caps = await gw.getGroupMentionCapabilities(bigGroup);
    assert.equal(caps.selfIsAdmin, true);
    assert.equal(caps.eligibility.allowed, true);
    const bigAll = await gw.sendText(bigGroup, 'Urgent maintenance now.', { mentionAll: true, typing: false });
    assert.equal(bigAll.mentionAllUsed, true);

    // Unsupported Baileys probe -> blocks @all instead of mass tagging
    gw.nativeMentionAllSupported = false;
    await assert.rejects(
      gw.sendText(bigGroup, 'Urgent maintenance now.', { mentionAll: true, typing: false }),
      { code: 'MENTION_ALL_UNSUPPORTED' }
    );
    gw.nativeMentionAllSupported = true;

    // Explicit allowNoMention skips mentions completely
    const noMentionRes = await gw.sendText(GROUP_JID, '@Bob please ignore the tag', { mentions: ['Bob'], mentionAll: true, allowNoMention: true, typing: false });
    assert.equal(noMentionRes.mentionOutcome, 'NONE');
    assert.equal(sent.at(-1).content.mentionAll, undefined);
    assert.equal(sent.at(-1).content.mentions, undefined);

    // Failed platform delivery throws instead of claiming accepted
    shouldFailSend = true;
    await assert.rejects(
      gw.sendText(GROUP_JID, 'Announcement', { mentionAll: true, typing: false }),
      /platform rejected mentionAll/
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
