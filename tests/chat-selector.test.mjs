import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ChatSelector,
  evaluateChatAccess,
  evaluateInboundChatPolicy,
  isAccessPolicyRequest,
  isDirectGroupTag,
  isOwnerChatPolicyInstruction,
  parseCustomChatPolicies
} from '../apps/agent/chat-selector.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';

const OPEN_TEST_ACCESS = Object.freeze({
  ...DEFAULT_CHAT_ACCESS,
  dmPolicy: 'all',
  groupPolicy: 'all',
  groupTagging: { mode: 'anyone', numbers: [] },
  nonOwnerTools: 'chat'
});

test('registered slash commands dispatch before model screening and parse parameters', async () => {
  const selector = new ChatSelector();
  const agent = {
    workspace: new URL('..', import.meta.url).pathname.replace(/\/$/, ''),
    async screenInboundMessage() { throw new Error('Model screening must not be called for a registered command.'); }
  };
  const selection = await selector.select({
    message: { chatId: '15551234567@s.whatsapp.net', messageId: 'direct-qa-1', text: '/pull-media target=quoted kind=image' },
    transcriptContent: '/pull-media target=quoted kind=image',
    senderNumber: '15551234567',
    ownerNumbers: ['15551234567'],
    policy: DEFAULT_CHAT_ACCESS,
    agent,
    hasModel: false
  });
  assert.equal(selection.engage, true);
  assert.deepEqual(selection.directQuickAction, { command: '/pull-media', params: { target: 'quoted', kind: 'image' } });
  assert.equal(selection.reason, 'configured_quick_action_command');

  const participantSelection = await selector.select({
    message: { chatId: '15557654321@s.whatsapp.net', messageId: 'direct-qa-2', text: '/pull-media target=latest' },
    transcriptContent: '/pull-media target=latest',
    senderNumber: '15557654321',
    ownerNumbers: ['15551234567'],
    policy: OPEN_TEST_ACCESS,
    agent,
    hasModel: false
  });
  assert.equal(participantSelection.auth.role, 'participant');
  assert.deepEqual(participantSelection.directQuickAction, { command: '/pull-media', params: { target: 'latest' } });
});

test('evaluateChatAccess enforces owner-only defaults, owner allowlist, muted groups, and DM/group policies first', () => {
  const group = '120363025246125486@g.us';
  assert.equal(evaluateChatAccess({ senderNumber: '15551234567', chatId: '15551234567@s.whatsapp.net', ownerNumbers: [], policy: DEFAULT_CHAT_ACCESS }).allowed, false);
  assert.equal(evaluateChatAccess({ senderNumber: '15551234567', chatId: group, ownerNumbers: ['15551234567'], policy: DEFAULT_CHAT_ACCESS }).role, 'owner');
  assert.equal(evaluateChatAccess({ senderNumber: '15551234567', chatId: '15551234567@s.whatsapp.net', ownerNumbers: ['15551234567'], policy: DEFAULT_CHAT_ACCESS }).role, 'owner');
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: '15557654321@s.whatsapp.net', ownerNumbers: ['15551234567'], policy: DEFAULT_CHAT_ACCESS }).reason, 'owners_only');
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: group, ownerNumbers: ['15551234567'], policy: DEFAULT_CHAT_ACCESS }).reason, 'groups_disabled');
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: group, ownerNumbers: ['15551234567'], policy: { ...OPEN_TEST_ACCESS, blockedGroupJids: [group] } }).reason, 'group_muted');
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: '15557654321@s.whatsapp.net', ownerNumbers: ['15551234567'], policy: { ...OPEN_TEST_ACCESS, dmPolicy: 'owners_only' } }).reason, 'owners_only');
});

test('group policy comparisons canonicalize group-domain casing', () => {
  const group = '120363025246125486@g.us';
  const policy = { ...OPEN_TEST_ACCESS, groupPolicy: 'allowlist', groupJids: ['120363025246125486@G.US'] };
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: '120363025246125486@G.US', ownerNumbers: ['15551234567'], policy }).allowed, true);
  assert.equal(evaluateChatAccess({ senderNumber: '15557654321', chatId: group, ownerNumbers: ['15551234567'], policy: { ...OPEN_TEST_ACCESS, blockedGroupJids: ['120363025246125486@G.US'] } }).reason, 'group_muted');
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
  const policy = { ...OPEN_TEST_ACCESS, groupReadMode: 'random' };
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
    ownerNumbers, policy: OPEN_TEST_ACCESS, agent, store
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
    ownerNumbers, policy: OPEN_TEST_ACCESS, agent, store
  });
  assert.equal(screenCalls, 1);
  assert.equal(ownerMessage.engage, true);
  assert.equal(ownerMessage.screening.isTask, true);
  assert.equal(ownerMessage.screening.reason, 'owner_chat_policy_instruction');
  assert.equal(ownerMessage.actionIntent.needsAction, true);
});

test('custom chat policies filter non-matching messages and events before reaching the model while preserving style-only rules', async () => {
  const group = '120363025246125486@g.us';
  const dm = '15557654321@s.whatsapp.net';
  const owner = '15551234567';
  const other = '15557654321';
  const screened = [];
  const agent = {
    async screenInboundMessage(payload) {
      screened.push(payload);
      return { shouldReply: true, decision: 'engage', reply: 'Passed filter!' };
    }
  };
  const selector = new ChatSelector();

  // 1. Style-only custom rules never block normal messages
  const styleOnly = parseCustomChatPolicies({
    globalPolicy: 'Keep replies concise.',
    chatPolicy: 'Use a warmer tone and use no filler when describing images.'
  });
  assert.equal(styleOnly.hasGatingRules, false);
  assert.equal(styleOnly.blockedMedia.size, 0);

  const styleResult = await selector.select({
    message: { messageId: 'style-1', chatId: group, senderJid: `${other}@s.whatsapp.net`, text: 'Hey everyone, lunch time!' },
    transcriptContent: 'Hey everyone, lunch time!',
    senderNumber: other,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: {
      ...OPEN_TEST_ACCESS,
      customPolicies: { global: 'Keep replies concise.', chats: { [group]: 'Use a warmer tone here.' } }
    },
    agent
  });
  assert.equal(styleResult.engage, true);
  assert.equal(screened.length, 1);

  // 2. Natural-language custom policy filters untagged, links, voice notes, stickers, and non-questions BEFORE the model
  const nlPolicy = {
    ...OPEN_TEST_ACCESS,
    customPolicies: {
      global: 'Ignore links. Ignore voice notes and stickers.',
      chats: {
        [group]: 'Only reply when tagged. Answer only direct questions. Ignore messages containing spam, promo.'
      }
    }
  };
  for (const [id, msg] of [
    ['nl-untagged', { chatId: group, senderJid: `${other}@s.whatsapp.net`, text: 'What is the ETA?' }],
    ['nl-non-question', { chatId: group, senderJid: `${other}@s.whatsapp.net`, text: '@EMMA just letting you know.', meta: { mentionedSelf: true } }],
    ['nl-blocked-kw', { chatId: group, senderJid: `${other}@s.whatsapp.net`, text: '@EMMA is this promo live?', meta: { mentionedSelf: true } }],
    ['nl-link', { chatId: group, senderJid: `${other}@s.whatsapp.net`, text: '@EMMA check https://example.com ?', meta: { mentionedSelf: true } }],
    ['nl-voice', { chatId: group, senderJid: `${other}@s.whatsapp.net`, text: '@EMMA listen?', meta: { mentionedSelf: true, mediaKind: 'audio', isVoiceNote: true } }],
    ['nl-sticker', { chatId: group, senderJid: `${other}@s.whatsapp.net`, text: '@EMMA ?', meta: { mentionedSelf: true, mediaKind: 'sticker' } }]
  ]) {
    const res = await selector.select({
      message: { messageId: id, ...msg },
      transcriptContent: msg.text,
      senderNumber: other,
      senderName: 'Sam',
      ownerNumbers: [owner],
      policy: nlPolicy,
      agent
    });
    assert.equal(res.engage, false, `${id} should be filtered`);
    assert.equal(res.filteredByPolicy, true, `${id} should mark filteredByPolicy`);
  }
  assert.equal(screened.length, 1, 'none of the filtered messages may reach the model');

  // Matching question + tag passes through to model
  const matching = await selector.select({
    message: { messageId: 'nl-pass', chatId: group, senderJid: `${other}@s.whatsapp.net`, text: '@EMMA can you help with deploy?', meta: { mentionedSelf: true } },
    transcriptContent: '@EMMA can you help with deploy?',
    senderNumber: other,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: nlPolicy,
    agent
  });
  assert.equal(matching.engage, true);
  assert.equal(screened.length, 2);

  // 3. Per-chat custom policy overrides global mute + supports key:value & JSON directives
  const overridePolicy = {
    ...OPEN_TEST_ACCESS,
    customPolicies: {
      global: 'Mute this chat. require_prefix: !',
      chats: {
        [dm]: 'unmute; {"ignoreRegex":"/test/i","minLength":5}'
      }
    }
  };
  const blockedPrefix = await selector.select({
    message: { messageId: 'kv-1', chatId: dm, senderJid: `${other}@s.whatsapp.net`, text: 'hello there' },
    transcriptContent: 'hello there',
    senderNumber: other,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: overridePolicy,
    agent
  });
  assert.equal(blockedPrefix.engage, false);
  assert.equal(blockedPrefix.reason, 'custom_policy_prefix_mismatch');

  const blockedShort = await selector.select({
    message: { messageId: 'kv-2', chatId: dm, senderJid: `${other}@s.whatsapp.net`, text: '!hi' },
    transcriptContent: '!hi',
    senderNumber: other,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: overridePolicy,
    agent
  });
  assert.equal(blockedShort.engage, false);
  assert.equal(blockedShort.reason, 'custom_policy_length_filtered');

  const allowedKv = await selector.select({
    message: { messageId: 'kv-3', chatId: dm, senderJid: `${other}@s.whatsapp.net`, text: '!status check' },
    transcriptContent: '!status check',
    senderNumber: other,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: overridePolicy,
    agent
  });
  assert.equal(allowedKv.engage, true);
  assert.equal(screened.length, 3);

  // 4. Custom & tagged_only policies also filter WhatsApp events before screening
  const ignoredEvent = await selector.selectEvent({
    event: {
      eventId: 'ev-join-1',
      event: 'group-participants.update',
      action: 'add',
      chatId: group,
      summary: 'Zara joined',
      actionable: true,
      fromSelf: false,
      participants: [{ phoneNumber: '15559998888', name: 'Zara', isSelf: false }]
    },
    ownerNumbers: [owner],
    policy: { ...OPEN_TEST_ACCESS, customPolicies: { global: '', chats: { [group]: 'No welcome messages' } } },
    agent
  });
  assert.equal(ignoredEvent.engage, false);
  assert.equal(ignoredEvent.filteredByPolicy, true);
  assert.equal(ignoredEvent.reason, 'custom_policy_event_filtered');
  assert.equal(screened.length, 3);

  // 5. Formatted phone number blocklist & owners-only custom rule
  const formattedCheck = evaluateInboundChatPolicy({
    text: 'Hello',
    senderNumber: '15557654321',
    chatId: dm,
    ownerNumbers: [owner],
    policy: { ...OPEN_TEST_ACCESS, customPolicies: { global: 'Do not reply to +1 555-765-4321', chats: {} } }
  });
  assert.equal(formattedCheck.filtered, true);
  assert.equal(formattedCheck.reason, 'custom_policy_sender_blocked');

  // 6. Owner policy instruction bypasses restrictive custom rules so owners can update them
  const ownerOverride = await selector.select({
    message: { messageId: 'owner-unlock', chatId: group, senderJid: `${owner}@s.whatsapp.net`, text: 'Unmute this chat and allow everyone here.' },
    transcriptContent: 'Unmute this chat and allow everyone here.',
    senderNumber: owner,
    senderName: 'Owner',
    ownerNumbers: [owner],
    policy: { ...OPEN_TEST_ACCESS, customPolicies: { global: 'Mute this chat.', chats: {} } },
    agent
  });
  assert.equal(ownerOverride.engage, true);
  assert.equal(screened.length, 4);
});

test('owner priority/tag-only commands pass muted_chat/tagged_only filters and owner-tag-only custom rules parse cleanly', async () => {
  const group = '120363025246125486@g.us';
  const owner = '15551234567';
  const member = '15557654321';
  const parsed = parseCustomChatPolicies({ globalPolicy: 'Set chats priority to owner tag only' });
  assert.equal(parsed.readMode, 'tagged_only');
  assert.equal(parsed.taggerMode, 'owners_only');
  assert.equal(parsed.ownersOnly, false);

  for (const phrase of ['set chats priority to owner tag only', 'set chat priority to normal', 'switch group to owner tags only']) {
    assert.equal(isOwnerChatPolicyInstruction(phrase), true, `expected policy instruction for: ${phrase}`);
    assert.equal(isAccessPolicyRequest(phrase), true, `expected access policy request for: ${phrase}`);
    assert.equal(isDirectGroupTag({ text: phrase, isOwner: true }), true, `expected owner policy tag bypass for: ${phrase}`);
  }
  assert.equal(isDirectGroupTag({ message: { meta: { mentionedOther: true } }, text: 'Hey @EMMA look at this' }), true);
  assert.equal(isDirectGroupTag({ message: {}, text: 'email foo@emma.com' }), false);

  let screenCalls = 0;
  const store = { getChatPriority: () => ({ chatId: group, priority: 'muted', unreadCount: 1 }) };
  const agent = {
    async screenInboundMessage() {
      screenCalls += 1;
      return { shouldReply: true, decision: 'engage', reply: 'ok' };
    }
  };
  const selector = new ChatSelector({ store });

  const ownerPriorityCmd = await selector.select({
    message: { messageId: 'owner-prio-1', chatId: group, senderJid: `${owner}@s.whatsapp.net`, text: 'set chat priority to normal' },
    transcriptContent: 'set chat priority to normal',
    senderNumber: owner,
    senderName: 'Owner',
    ownerNumbers: [owner],
    policy: { ...DEFAULT_CHAT_ACCESS, groupReadMode: 'tagged_only' },
    agent,
    store
  });
  assert.equal(ownerPriorityCmd.engage, true);
  assert.equal(ownerPriorityCmd.screening.isTask, true);

  const openGroupOwnerTagPolicy = { ...OPEN_TEST_ACCESS, customPolicies: { global: 'owner tag only', chats: {} } };
  const normalSelector = new ChatSelector({});
  const memberTagged = await normalSelector.select({
    message: { messageId: 'mem-tag-1', chatId: group, senderJid: `${member}@s.whatsapp.net`, text: '@EMMA hello', meta: { mentionedSelf: true } },
    transcriptContent: '@EMMA hello',
    senderNumber: member,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: openGroupOwnerTagPolicy,
    agent
  });
  assert.equal(memberTagged.engage, false);
  assert.equal(memberTagged.reason, 'custom_policy_tagged_only');

  const ownerTagged = await normalSelector.select({
    message: { messageId: 'own-tag-1', chatId: group, senderJid: `${owner}@s.whatsapp.net`, text: '@EMMA hello', meta: { mentionedSelf: true } },
    transcriptContent: '@EMMA hello',
    senderNumber: owner,
    senderName: 'Owner',
    ownerNumbers: [owner],
    policy: openGroupOwnerTagPolicy,
    agent
  });
  assert.equal(ownerTagged.engage, true);
  assert.equal(screenCalls, 2);
});

test('unavailable view-once stubs skip model screening in groups without suppressing direct DMs', async () => {
  const group = '120363025246125486@g.us';
  const owner = '15551234567';
  const member = '15557654321';
  const screened = [];
  const agent = {
    async screenInboundMessage(payload) {
      screened.push(payload);
      return { shouldReply: true, decision: 'engage', isTask: false };
    }
  };
  const selector = new ChatSelector({});

  const groupStub = await selector.select({
    message: {
      messageId: 'vo-group-1',
      chatId: group,
      senderJid: `${member}@s.whatsapp.net`,
      text: '[View-once message — media withheld by WhatsApp for this linked device]',
      meta: { isViewOnce: true, viewOnceUnavailable: true, waMessageType: 'unavailableViewOnce' }
    },
    transcriptContent: '[View-once message — media withheld by WhatsApp for this linked device]',
    senderNumber: member,
    senderName: 'Sam',
    ownerNumbers: [owner],
    policy: { ...OPEN_TEST_ACCESS, groupReadMode: 'continuous' },
    agent
  });
  assert.equal(groupStub.engage, false);
  assert.equal(groupStub.reason, 'view_once_unavailable');
  assert.equal(screened.length, 0);

  const dmStub = await selector.select({
    message: {
      messageId: 'vo-dm-1',
      chatId: `${owner}@s.whatsapp.net`,
      senderJid: `${owner}@s.whatsapp.net`,
      text: '[View-once message — media withheld by WhatsApp for this linked device]',
      meta: { isViewOnce: true, viewOnceUnavailable: true, waMessageType: 'unavailableViewOnce' }
    },
    transcriptContent: '[View-once message — media withheld by WhatsApp for this linked device]',
    senderNumber: owner,
    senderName: 'Owner',
    ownerNumbers: [owner],
    policy: DEFAULT_CHAT_ACCESS,
    agent
  });
  assert.equal(dmStub.engage, true);
  assert.equal(screened.length, 1);
  assert.equal(screened[0].inboundMessageEvent?.viewOnceUnavailable, true);
});
