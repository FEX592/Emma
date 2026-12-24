import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_CHAT_ACCESS, validateChatAccess, policyForConversation } from '../apps/server/lib/settings.mjs';
import {
  evaluateChatAccess,
  evaluateInboundChatPolicy,
  isAccessPolicyRequest,
  isBroadcastJid,
  isChannelJid,
  isOwnerChatPolicyInstruction
} from '../apps/agent/chat-selector.mjs';
import { executeTool } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { WhatsAppAntiBanRegulator } from '../apps/gateway/anti-ban.mjs';

const OWNER = '15551110001';
const CHANNEL_A = '120363000000001111@newsletter';
const CHANNEL_B = '120363000000002222@newsletter';
const LID_CHAT = '987654321012@lid';
const BROADCAST = 'status@broadcast';

test('settings validate channelPolicy, channelJids, blockedChannelJids, and per-chat rules for all WhatsApp JID types', () => {
  const validated = validateChatAccess({
    ...DEFAULT_CHAT_ACCESS,
    channelPolicy: 'allowlist',
    channelJids: [CHANNEL_A.toUpperCase()],
    blockedChannelJids: [CHANNEL_B],
    customPolicies: {
      global: '',
      chats: {
        [CHANNEL_A]: 'Keep channel updates concise.',
        [LID_CHAT]: 'Be friendly.',
        [BROADCAST]: 'Status announcements only.'
      }
    }
  });
  assert.equal(validated.channelPolicy, 'allowlist');
  assert.deepEqual(validated.channelJids, [CHANNEL_A]);
  assert.deepEqual(validated.blockedChannelJids, [CHANNEL_B]);
  assert.equal(policyForConversation(validated, CHANNEL_A).customPolicies.chat, 'Keep channel updates concise.');
  assert.equal(policyForConversation(validated, LID_CHAT).customPolicies.chat, 'Be friendly.');
  assert.equal(policyForConversation(validated, BROADCAST).customPolicies.chat, 'Status announcements only.');
});

test('chat-selector handles channels, broadcasts, and LIDs distinctly without misclassifying channels as DMs', () => {
  assert.equal(isChannelJid(CHANNEL_A), true);
  assert.equal(isBroadcastJid(BROADCAST), true);
  assert.equal(isAccessPolicyRequest('Allow channel updates'), true);
  assert.equal(isOwnerChatPolicyInstruction('You can chat in channels now'), true);

  // Default closed: non-owner channel blocked with channels_disabled (not owners_only DM error)
  const disabledDecision = evaluateChatAccess({
    senderNumber: null,
    chatId: CHANNEL_A,
    ownerNumbers: [OWNER],
    policy: DEFAULT_CHAT_ACCESS
  });
  assert.equal(disabledDecision.allowed, false);
  assert.equal(disabledDecision.reason, 'channels_disabled');

  // Allowlist: CHANNEL_A allowed with no phone senderNumber, CHANNEL_B denied
  const allowlistPolicy = {
    ...DEFAULT_CHAT_ACCESS,
    dmPolicy: 'owners_only',
    channelPolicy: 'allowlist',
    channelJids: [CHANNEL_A],
    blockedChannelJids: [],
    customPolicies: { global: 'No DMs.', chats: {} }
  };
  const chA = evaluateInboundChatPolicy({
    chatId: CHANNEL_A,
    senderNumber: null,
    text: 'New post in channel',
    ownerNumbers: [OWNER],
    policy: allowlistPolicy
  });
  assert.equal(chA.allowed, true);
  assert.equal(chA.filtered, false);
  assert.equal(chA.isChannel, true);
  assert.equal(chA.priority, 'channel');

  const chB = evaluateChatAccess({
    senderNumber: null,
    chatId: CHANNEL_B,
    ownerNumbers: [OWNER],
    policy: allowlistPolicy
  });
  assert.equal(chB.allowed, false);
  assert.equal(chB.reason, 'channel_not_allowed');

  // Broadcast: owner allowed, non-owner denied
  assert.equal(evaluateChatAccess({ senderNumber: OWNER, chatId: BROADCAST, ownerNumbers: [OWNER], policy: DEFAULT_CHAT_ACCESS }).allowed, true);
  assert.equal(evaluateChatAccess({ senderNumber: '15559998888', chatId: BROADCAST, ownerNumbers: [OWNER], policy: DEFAULT_CHAT_ACCESS }).reason, 'broadcast_owners_only');
});

test('manage_chat_access persists and verifies channelPolicy, allow_channel, mute_channel, unmute_channel, and channel custom policy', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-channel-access-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  const ctx = { workspace: home, store, taskId: 't-ch', actorId: `whatsapp:${OWNER}`, actorRole: 'owner', conversationId: CHANNEL_A };

  const allowRes = await executeTool('manage_chat_access', { action: 'allow_channel', channelJid: CHANNEL_A }, ctx);
  assert.equal(allowRes.verified, true);
  assert.equal(store.getSetting('whatsapp.chatAccess').channelPolicy, 'allowlist');
  assert.deepEqual(store.getSetting('whatsapp.chatAccess').channelJids, [CHANNEL_A]);

  const ruleRes = await executeTool('manage_chat_access', { action: 'set_custom_policy', scope: 'chat', chatJid: CHANNEL_A, text: 'Keep replies punchy.' }, ctx);
  assert.equal(ruleRes.verified, true);
  assert.equal(store.getSetting('whatsapp.chatAccess').customPolicies.chats[CHANNEL_A], 'Keep replies punchy.');

  const muteRes = await executeTool('manage_chat_access', { action: 'mute_channel', channelJid: CHANNEL_A }, ctx);
  assert.equal(muteRes.verified, true);
  assert.deepEqual(store.getSetting('whatsapp.chatAccess').blockedChannelJids, [CHANNEL_A]);

  const unmuteRes = await executeTool('manage_chat_access', { action: 'unmute_channel', channelJid: CHANNEL_A }, ctx);
  assert.equal(unmuteRes.verified, true);
  assert.deepEqual(store.getSetting('whatsapp.chatAccess').blockedChannelJids, []);

  const allRes = await executeTool('manage_chat_access', { action: 'set_policy', channelPolicy: 'all' }, ctx);
  assert.equal(allRes.verified, true);
  assert.equal(store.getSetting('whatsapp.chatAccess').channelPolicy, 'all');
});

test('BaileysAdapter skips typing presence for @newsletter/@broadcast and anti-ban skips cold-DM delay for channels', async () => {
  const presenceCalls = [];
  const sendCalls = [];
  const adapter = new BaileysAdapter({ home: '/tmp/emma-unused-channel-test', liveIntegration: false });
  adapter.status = 'paired';
  adapter.sock = {
    async sendPresenceUpdate(state, jid) { presenceCalls.push({ state, jid }); },
    async sendMessage(jid, content) { sendCalls.push({ jid, content }); return { key: { id: 'ch-msg-1' } }; }
  };
  await adapter.sendTyping(CHANNEL_A, 'composing');
  await adapter.sendTyping(BROADCAST, 'composing');
  await adapter.sendText(CHANNEL_A, 'Hello channel!');
  assert.equal(presenceCalls.length, 0);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].jid, CHANNEL_A);

  const sleeps = [];
  const regulator = new WhatsAppAntiBanRegulator({
    coldContactExtraGapMs: 5000,
    minInboundDwellMs: 0,
    minGlobalGapMs: 0,
    minChatGapMs: 0,
    jitterMaxMs: 0,
    sleep: async ms => { sleeps.push(ms); }
  });
  await regulator.schedule({ chatId: CHANNEL_A, kind: 'message', text: 'Channel update', typing: false }, async () => 'ok');
  await regulator.schedule({ chatId: BROADCAST, kind: 'message', text: 'Status update', typing: false }, async () => 'ok');
  assert.equal(sleeps.some(ms => ms >= 5000), false);
});
