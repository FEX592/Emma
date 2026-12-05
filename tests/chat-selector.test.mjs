import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatSelector, evaluateChatAccess, isAccessPolicyRequest, isDirectGroupTag, isOwnerChatPolicyInstruction } from '../apps/agent/chat-selector.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';

test('evaluateChatAccess enforces owner allowlist, muted groups, and DM/group policies first', () => {
  const group = '120363025246125486@g.us';
  assert.equal(evaluateChatAccess({ senderNumber: '15551234567', chatId: '15551234567@s.whatsapp.net', ownerNumbers: [], policy: DEFAULT_CHAT_ACCESS }).allowed, false);
  assert.equal(evaluateChatAccess({ senderNumber: '15551234567', chatId: group, ownerNumbers: ['15551234567'], policy: DEFAULT_CHAT_ACCESS }).role, 'owner');
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: group, ownerNumbers: ['15551234567'], policy: { ...DEFAULT_CHAT_ACCESS, blockedGroupJids: [group] } }).reason, 'group_muted');
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: '15557654321@s.whatsapp.net', ownerNumbers: ['15551234567'], policy: { ...DEFAULT_CHAT_ACCESS, dmPolicy: 'owners_only' } }).reason, 'owners_only');
});

test('group policy comparisons canonicalize group-domain casing', () => {
  const group = '120363025246125486@g.us';
  const policy = { ...DEFAULT_CHAT_ACCESS, groupPolicy: 'allowlist', groupJids: ['120363025246125486@G.US'] };
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: '120363025246125486@G.US', ownerNumbers: ['15551234567'], policy }).allowed, true);
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: group, ownerNumbers: ['15551234567'], policy: { ...DEFAULT_CHAT_ACCESS, blockedGroupJids: ['120363025246125486@G.US'] } }).reason, 'group_muted');
});

test('ChatSelector checks DMs and tagged group messages directly while reading ambient groups randomly', async () => {
  let clock = 100_000;
  const rolls = [0.9, 0.1, 0.1, 0.8];
  const screenCalls = [];
  const agent = {
    async screenInboundMessage(payload) {
      screenCalls.push(payload);
      if (payload.text === 'ok') return { shouldReply: false, reply: '' };
      return { shouldReply: true, reply: 'Sure!' };
    }
  };
  const selector = new ChatSelector({
    now: () => clock,
    random: () => (rolls.length ? rolls.shift() : 0.99),
    ambientSampleRate: 0.25,
    minAmbientIntervalMs: 30_000
  });
  const ownerNumbers = ['15551234567'];
  const policy = { ...DEFAULT_CHAT_ACCESS, groupReadMode: 'random' };
  const group = '120363025246125486@g.us';

  // 1. DM casual acknowledgment: directly checked with model, returns not worth replying
  const dmSkip = await selector.select({
    message: { chatId: '15557654321@s.whatsapp.net', senderJid: '15557654321@s.whatsapp.net', text: 'ok' },
    transcriptContent: 'ok',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy,
    agent
  });
  assert.equal(dmSkip.engage, false);
  assert.equal(dmSkip.priority, 'direct_dm');
  assert.equal(screenCalls[0].priority, 'direct_dm');

  // 2. DM substantive request: directly checked with model, engages
  const dmReply = await selector.select({
    message: { chatId: '15557654321@s.whatsapp.net', senderJid: '15557654321@s.whatsapp.net', text: 'Can you help with logs?' },
    transcriptContent: 'Can you help with logs?',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy,
    agent
  });
  assert.equal(dmReply.engage, true);
  assert.equal(dmReply.priority, 'direct_dm');

  // 3. Ambient group roll 0.9 >= 0.25 -> skipped without calling model
  const amb1 = await selector.select({
    message: { chatId: group, senderJid: '15557654321@s.whatsapp.net', text: 'anyone seen the match?' },
    transcriptContent: 'anyone seen the match?',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy,
    agent
  });
  assert.equal(amb1.engage, false);
  assert.equal(amb1.reason, 'ambient_random_skip');
  assert.equal(screenCalls.length, 2);

  // 4. Ambient group roll 0.1 < 0.25 -> randomly picked to read and asks model
  const amb2 = await selector.select({
    message: { chatId: group, senderJid: '15557654321@s.whatsapp.net', text: 'anyone know how cron works?' },
    transcriptContent: 'anyone know how cron works?',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy,
    agent
  });
  assert.equal(amb2.engage, true);
  assert.equal(amb2.priority, 'ambient_random');
  assert.equal(screenCalls.length, 3);
  assert.equal(screenCalls[2].priority, 'ambient_random');

  // 5. Next ambient message 5s later is inside 30s cooldown even though roll is 0.1 -> NOT read continuously
  clock += 5_000;
  const amb3 = await selector.select({
    message: { chatId: group, senderJid: '15557654321@s.whatsapp.net', text: 'still talking here' },
    transcriptContent: 'still talking here',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy,
    agent
  });
  assert.equal(amb3.engage, false);
  assert.equal(amb3.reason, 'ambient_cooldown');
  assert.equal(screenCalls.length, 3);

  // 6. Tagged group message during cooldown STILL prioritizes immediately and checks with model
  const taggedPayload = { chatId: group, senderJid: '15557654321@s.whatsapp.net', text: '@EMMA check this out' };
  Object.defineProperty(taggedPayload, 'meta', { value: { mentionedSelf: true }, enumerable: false });
  assert.equal(isDirectGroupTag({ message: taggedPayload, text: taggedPayload.text }), true);
  const tagged = await selector.select({
    message: taggedPayload,
    transcriptContent: '@EMMA check this out',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy,
    agent
  });
  assert.equal(tagged.engage, true);
  assert.equal(tagged.priority, 'tagged_group');
  assert.equal(tagged.isTagged, true);
  assert.equal(screenCalls.length, 4);
  assert.equal(screenCalls[3].priority, 'tagged_group');
  assert.equal(screenCalls[3].isTagged, true);

  // 7. tagged_only groupReadMode skips ambient messages even after cooldown
  clock += 60_000;
  const taggedOnly = await selector.select({
    message: { chatId: group, senderJid: '15557654321@s.whatsapp.net', text: 'random chatter' },
    transcriptContent: 'random chatter',
    senderNumber: '15557654321',
    senderName: 'Sam',
    ownerNumbers,
    policy: { ...policy, groupReadMode: 'tagged_only' },
    agent
  });
  assert.equal(taggedOnly.engage, false);
  assert.equal(taggedOnly.reason, 'ambient_tagged_only');
});

test('muted chats skip screening, but clear owner chat-policy instructions still become tasks', async () => {
  const group = '120363025246125486@g.us';
  let screenCalls = 0;
  const store = {
    getChatPriority: () => ({ chatId: group, priority: 'muted', unreadCount: 2 }),
    setChatPriority() {}
  };
  const agent = {
    async screenInboundMessage() {
      screenCalls += 1;
      return { shouldReply: false, decision: 'watch', reason: 'triage_would_ignore' };
    }
  };
  const selector = new ChatSelector({ store });
  const ownerNumbers = ['15551234567'];

  const ordinaryMessage = await selector.select({
    message: { chatId: group, senderJid: '15557654321@s.whatsapp.net', text: '@EMMA are you there?', meta: { mentionedSelf: true } },
    transcriptContent: '@EMMA are you there?', senderNumber: '15557654321', senderName: 'Sam',
    ownerNumbers, policy: DEFAULT_CHAT_ACCESS, agent, store
  });
  assert.equal(ordinaryMessage.engage, false);
  assert.equal(ordinaryMessage.reason, 'muted_chat');
  assert.equal(screenCalls, 0, 'muted chats must not reach model screening, even when tagged');

  const instruction = 'From now on, do not reply in this group unless I tag you.';
  assert.equal(isOwnerChatPolicyInstruction(instruction), true);
  assert.equal(isOwnerChatPolicyInstruction('I gave you permission to text in this GC.'), true);
  assert.equal(isAccessPolicyRequest('I gave you permission to text in this GC.'), true);
  assert.equal(isOwnerChatPolicyInstruction('Block Sarah from messaging me.'), true);
  assert.equal(isOwnerChatPolicyInstruction('I do not like group chats.'), false);
  assert.equal(isOwnerChatPolicyInstruction('We were talking about the group earlier.'), false);
  assert.equal(isAccessPolicyRequest('Just chat and have fun'), false);
  assert.equal(isDirectGroupTag({ text: 'Just chat and have fun', isOwner: true }), false);
  assert.equal(isAccessPolicyRequest('I gave you permission to text in this GC.'), true);
  const ownerMessage = await selector.select({
    message: { chatId: group, senderJid: `${ownerNumbers[0]}@s.whatsapp.net`, text: instruction },
    transcriptContent: instruction, senderNumber: ownerNumbers[0], senderName: 'Owner',
    ownerNumbers, policy: DEFAULT_CHAT_ACCESS, agent, store
  });
  assert.equal(screenCalls, 1);
  assert.equal(ownerMessage.engage, true);
  assert.equal(ownerMessage.screening.isTask, true);
  assert.equal(ownerMessage.screening.reason, 'owner_chat_policy_instruction');
  assert.equal(ownerMessage.actionIntent.needsAction, true);
});
