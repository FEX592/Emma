import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatSelector, evaluateInboundChatPolicy } from '../apps/agent/chat-selector.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';
import { Store } from '../apps/server/lib/store.mjs';

const OWNER = '15551110001';
const APPROVED_DM = '15552220002';
const APPROVED_TAGGER = '15553330003';
const BLOCKED_USER = '15554440004';
const STRANGER = '15555550005';

const GROUP_ALLOWED = '120363025246125486@g.us';
const GROUP_UPPER = '120363025246125486@G.US';
const GROUP_OTHER = '120363025246125999@g.us';
const GROUP_MUTED = '120363025246125777@g.us';

test('1000+ chat and custom chat policy possibilities filter deterministically before reaching the model', async t => {
  let modelScreeningCalls = 0;
  let missingModelCallbacks = 0;
  let totalPossibilities = 0;

  const spyAgent = {
    async screenInboundMessage(payload) {
      modelScreeningCalls += 1;
      return { shouldReply: Boolean(payload.text?.trim()), decision: 'engage', reply: 'Model saw message.' };
    }
  };

  // Fixed random roll >= 0.25 so 'random' ambient mode skips deterministically while tagged still goes through
  const selector = new ChatSelector({ random: () => 0.9, ambientSampleRate: 0.25, minAmbientIntervalMs: 0 });

  // ---------------------------------------------------------------------------
  // PART 1: Combinatorial Standard Chat Access, ReadMode, Tagging & Mute Matrix
  // ---------------------------------------------------------------------------
  const chatTargets = [
    { id: 'dm', chatId: `${STRANGER}@s.whatsapp.net`, isGroup: false, mutedGroup: false, allowedGroup: false },
    { id: 'dm_cus', chatId: `${APPROVED_DM}@c.us`, isGroup: false, mutedGroup: false, allowedGroup: false },
    { id: 'grp_allowed', chatId: GROUP_ALLOWED, isGroup: true, mutedGroup: false, allowedGroup: true },
    { id: 'grp_upper', chatId: GROUP_UPPER, isGroup: true, mutedGroup: false, allowedGroup: true },
    { id: 'grp_other', chatId: GROUP_OTHER, isGroup: true, mutedGroup: false, allowedGroup: false },
    { id: 'grp_muted', chatId: GROUP_MUTED, isGroup: true, mutedGroup: true, allowedGroup: false }
  ];
  const senders = [
    { id: 'owner', number: OWNER, isOwner: true },
    { id: 'approved_dm', number: APPROVED_DM, isOwner: false },
    { id: 'approved_tagger', number: APPROVED_TAGGER, isOwner: false },
    { id: 'blocked', number: BLOCKED_USER, isOwner: false },
    { id: 'stranger', number: STRANGER, isOwner: false }
  ];
  const policyProfiles = [
    { id: 'open_adaptive', dmPolicy: 'all', groupPolicy: 'all', groupReadMode: 'adaptive', groupTagging: { mode: 'anyone', numbers: [] } },
    { id: 'allowlist_tagged_owners', dmPolicy: 'allowlist', groupPolicy: 'allowlist', groupReadMode: 'tagged_only', groupTagging: { mode: 'owners_only', numbers: [] } },
    { id: 'owners_only_dm_allowlist_tagger', dmPolicy: 'owners_only', groupPolicy: 'all', groupReadMode: 'tagged_only', groupTagging: { mode: 'allowlist', numbers: [APPROVED_TAGGER] } },
    { id: 'groups_disabled_random', dmPolicy: 'all', groupPolicy: 'disabled', groupReadMode: 'random', groupTagging: { mode: 'anyone', numbers: [] } }
  ];
  const messageVariants = [
    { id: 'plain', text: 'Regular update for everyone.', tagged: false, policyReq: false },
    { id: 'tagged', text: '@EMMA can you check this?', tagged: true, policyReq: false },
    { id: 'policy_cmd', text: 'From now on, mute this group for everyone.', tagged: false, policyReq: true }
  ];
  const priorities = ['normal', 'muted'];

  const basePolicyExtras = {
    directNumbers: [APPROVED_DM],
    blockedNumbers: [BLOCKED_USER],
    groupJids: [GROUP_ALLOWED],
    blockedGroupJids: [GROUP_MUTED]
  };

  let seq = 0;
  for (const chat of chatTargets) {
    // Only route DMs whose JID matches the sender or test group messages cleanly (matching WhatsApp server routing)
    for (const sender of senders) {
      if (!chat.isGroup && chat.chatId.split('@')[0] !== sender.number) continue;
      for (const profile of policyProfiles) {
        for (const msg of messageVariants) {
          for (const chatPriorityState of priorities) {
            seq += 1;
            totalPossibilities += 1;
            const fullPolicy = { ...DEFAULT_CHAT_ACCESS, ...basePolicyExtras, ...profile };
            const store = {
              getChatPriority: () => ({ chatId: chat.chatId, priority: chatPriorityState }),
              setChatPriority() {}
            };

            // Compute expected decision from authoritative rules
            let expectAllowed = true;
            let expectModelCall = true;
            if (sender.isOwner) {
              if (chat.mutedGroup && !msg.policyReq) {
                expectAllowed = false;
                expectModelCall = false;
              }
            } else {
              if (sender.number === BLOCKED_USER) {
                expectAllowed = false;
                expectModelCall = false;
              } else if (chat.isGroup) {
                if (chat.mutedGroup || profile.groupPolicy === 'disabled' || (profile.groupPolicy === 'allowlist' && !chat.allowedGroup)) {
                  expectAllowed = false;
                  expectModelCall = false;
                }
              } else {
                if (profile.dmPolicy === 'owners_only' || (profile.dmPolicy === 'allowlist' && sender.number !== APPROVED_DM)) {
                  expectAllowed = false;
                  expectModelCall = false;
                }
              }
            }

            if (expectAllowed) {
              const ownerPolicyEscape = sender.isOwner && msg.policyReq;
              if (chatPriorityState === 'muted' && !ownerPolicyEscape) {
                expectModelCall = false;
              } else if (chat.isGroup && !ownerPolicyEscape) {
                const canTriggerTag = sender.isOwner
                  || profile.groupTagging.mode === 'anyone'
                  || (profile.groupTagging.mode === 'allowlist' && sender.number === APPROVED_TAGGER);
                const effectivelyTagged = msg.tagged && canTriggerTag;
                if (profile.groupReadMode === 'tagged_only' && !effectivelyTagged) {
                  expectModelCall = false;
                } else if (profile.groupReadMode === 'random' && !effectivelyTagged) {
                  expectModelCall = false; // fixed roll 0.9 >= 0.25
                }
              }
            }

            const beforeCalls = modelScreeningCalls;
            const res = await selector.select({
              message: {
                messageId: `p1-${seq}`,
                chatId: chat.chatId,
                senderJid: `${sender.number}@s.whatsapp.net`,
                text: msg.text,
                meta: msg.tagged ? { mentionedSelf: true } : {}
              },
              transcriptContent: msg.text,
              senderNumber: sender.number,
              senderName: sender.id,
              ownerNumbers: [OWNER],
              policy: fullPolicy,
              agent: spyAgent,
              store
            });

            assert.equal(res.allowed, expectAllowed, `p1-${seq} allowed mismatch (${chat.id}/${sender.id}/${profile.id}/${msg.id}/${chatPriorityState})`);
            assert.equal(modelScreeningCalls - beforeCalls, expectModelCall ? 1 : 0, `p1-${seq} model call mismatch (${chat.id}/${sender.id}/${profile.id}/${msg.id}/${chatPriorityState}, got reason=${res.reason})`);
          }
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // PART 2: Custom Chat Policy Combinatorial Matrix (NL + KV + JSON + Overrides)
  // ---------------------------------------------------------------------------
  const customRuleSuites = [
    // Style-only (must NEVER filter)
    { id: 'style_concise', global: 'Keep replies concise.', chat: '', fn: () => true },
    { id: 'style_warm', global: '', chat: 'Use a warmer tone here.', fn: () => true },
    { id: 'style_no_filler_imgs', global: 'Use no filler when describing images.', chat: '', fn: () => true },
    { id: 'style_voice_pref', global: 'Prefer voice notes for friendly banter.', chat: '', fn: () => true },

    // Muting & channel disable + per-chat override
    { id: 'nl_mute', global: 'Mute this chat.', chat: '', fn: ctx => ctx.ownerPolicyEscape },
    { id: 'kv_mute', global: 'muted: true', chat: '', fn: ctx => ctx.ownerPolicyEscape },
    { id: 'json_mute', global: '{"muted":true}', chat: '', fn: ctx => ctx.ownerPolicyEscape },
    { id: 'mute_override_unmute', global: 'Mute this chat.', chat: 'unmute', fn: () => true },
    { id: 'nl_groups_disabled', global: 'Disable groups.', chat: '', fn: ctx => ctx.ownerPolicyEscape || !ctx.isGroup },
    { id: 'nl_dms_disabled', global: 'No DMs.', chat: '', fn: ctx => ctx.ownerPolicyEscape || ctx.isGroup },
    { id: 'groups_disabled_override', global: 'Disable groups.', chat: 'Allow groups.', fn: () => true },

    // Owners only
    { id: 'nl_owners_only', global: 'Only reply to owners.', chat: '', fn: ctx => ctx.isOwner },
    { id: 'kv_owners_only', global: 'owners_only = true', chat: '', fn: ctx => ctx.isOwner },
    { id: 'json_owners_only', global: '{"ownersOnly":true}', chat: '', fn: ctx => ctx.isOwner },
    { id: 'owners_only_override', global: 'Owners only.', chat: 'Allow everyone.', fn: () => true },

    // Tagged only & owner-tagger
    { id: 'nl_tagged_only', global: '', chat: 'Only reply when tagged.', fn: ctx => ctx.ownerPolicyEscape || !ctx.isGroup || ctx.isTagged },
    { id: 'nl_respond_only_tagged', global: '', chat: 'Respond only when tagged.', fn: ctx => ctx.ownerPolicyEscape || !ctx.isGroup || ctx.isTagged },
    { id: 'nl_unless_emma_tagged', global: '', chat: 'Never reply unless EMMA is tagged.', fn: ctx => ctx.ownerPolicyEscape || !ctx.isGroup || ctx.isTagged },
    { id: 'nl_owner_tag_only', global: '', chat: 'Only reply when the owner tags you.', fn: ctx => ctx.ownerPolicyEscape || !ctx.isGroup || (ctx.isTagged && ctx.isOwner) },
    { id: 'kv_tagged_only', global: '', chat: 'mode: tagged_only', fn: ctx => ctx.ownerPolicyEscape || !ctx.isGroup || ctx.isTagged },
    { id: 'tagged_override_continuous', global: 'mode: tagged_only', chat: 'mode: continuous', fn: () => true },

    // Questions only
    { id: 'nl_questions_only', global: '', chat: 'Answer only direct questions.', fn: ctx => ctx.ownerPolicyEscape || ctx.isQuestion },
    { id: 'nl_reply_only_questions', global: '', chat: 'Reply only to questions.', fn: ctx => ctx.ownerPolicyEscape || ctx.isQuestion },
    { id: 'kv_questions_only', global: '', chat: 'questions_only: yes', fn: ctx => ctx.ownerPolicyEscape || ctx.isQuestion },
    { id: 'json_questions_only', global: '', chat: '{"questionsOnly":true}', fn: ctx => ctx.ownerPolicyEscape || ctx.isQuestion },

    // Media & text-only filters
    { id: 'nl_text_only', global: 'Text only.', chat: '', fn: ctx => ctx.ownerPolicyEscape || !ctx.isMediaOnly },
    { id: 'nl_no_media', global: 'Ignore all media.', chat: '', fn: ctx => ctx.ownerPolicyEscape || (!ctx.isMediaOnly && !ctx.mediaKind) },
    { id: 'nl_no_voice_sticker', global: 'Ignore voice notes and stickers.', chat: '', fn: ctx => ctx.ownerPolicyEscape || !['audio', 'sticker'].includes(ctx.mediaKind) },
    { id: 'kv_block_img_vid', global: 'block_media: image, video', chat: '', fn: ctx => ctx.ownerPolicyEscape || !['image', 'video'].includes(ctx.mediaKind) },
    { id: 'json_block_doc', global: '{"blockMedia":["document"]}', chat: '', fn: ctx => ctx.ownerPolicyEscape || ctx.mediaKind !== 'document' },

    // Links filters & conflicting override
    { id: 'nl_ignore_links', global: 'Ignore links.', chat: '', fn: ctx => ctx.ownerPolicyEscape || !ctx.hasLink },
    { id: 'nl_require_links', global: 'Only reply to messages with links.', chat: '', fn: ctx => ctx.ownerPolicyEscape || ctx.hasLink },
    { id: 'links_conflict_override', global: 'require_links: true', chat: 'ignore_links: true', fn: ctx => ctx.ownerPolicyEscape || !ctx.hasLink },

    // Prefix, keywords, length & regex
    { id: 'nl_prefix_bang', global: '', chat: 'Only reply to commands starting with !', fn: ctx => ctx.ownerPolicyEscape || ctx.body.startsWith('!') },
    { id: 'nl_req_kw', global: '', chat: 'Only reply to messages containing urgent, outage.', fn: ctx => ctx.ownerPolicyEscape || /urgent|outage/i.test(ctx.body) },
    { id: 'nl_blk_kw', global: '', chat: 'Ignore messages containing spam, promo.', fn: ctx => ctx.ownerPolicyEscape || !/spam|promo/i.test(ctx.body) },
    { id: 'kv_len_bounds', global: '', chat: 'min_length: 10; max_length: 45', fn: ctx => ctx.ownerPolicyEscape || (ctx.body.length >= 10 && ctx.body.length <= 45) },
    { id: 'json_regex', global: '', chat: '{"matchRegex":"/^ticket-#\\\\d+/i","ignoreRegex":"/test/i"}', fn: ctx => ctx.ownerPolicyEscape || (/^ticket-#\d+/i.test(ctx.body) && !/test/i.test(ctx.body)) },

    // Sender numbers inside custom policy
    { id: 'nl_block_formatted_num', global: `Do not reply to +1 ${STRANGER.slice(1, 4)}-${STRANGER.slice(4, 7)}-${STRANGER.slice(7)}`, chat: '', fn: ctx => ctx.senderNumber !== STRANGER },
    { id: 'kv_allow_num', global: `allow_numbers: +${APPROVED_DM}`, chat: '', fn: ctx => ctx.isOwner || ctx.senderNumber === APPROVED_DM },

    // Compound multi-clause realistic policies
    {
      id: 'compound_ops',
      global: 'Keep replies crisp. Ignore links. Ignore stickers.',
      chat: 'Only reply when tagged; answer only direct questions; ignore messages containing spam.',
      fn: ctx => ctx.ownerPolicyEscape || ((!ctx.hasLink && ctx.mediaKind !== 'sticker') && (!ctx.isGroup || ctx.isTagged) && ctx.isQuestion && !/spam/i.test(ctx.body))
    }
  ];

  const customMessages = [
    { id: 'casual_stmt', body: 'Status update logged.', isQuestion: false, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'question_direct', body: 'How do we restart the worker?', isQuestion: true, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'question_short', body: 'Why?', isQuestion: true, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'urgent_link', body: 'Urgent check https://status.example.com ?', isQuestion: true, hasLink: true, mediaKind: null, isMediaOnly: false },
    { id: 'spam_q', body: 'Can I share this spam deal?', isQuestion: true, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'bang_cmd', body: '!deploy prod outage?', isQuestion: true, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'ticket_ok', body: 'ticket-#402 outage check', isQuestion: false, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'ticket_test', body: 'ticket-#402 test ignore', isQuestion: false, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'long_msg', body: 'This message is definitely longer than forty five characters for length checking?', isQuestion: true, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'voice_note', body: 'Can you hear me?', isQuestion: true, hasLink: false, mediaKind: 'audio', isVoiceNote: true, isMediaOnly: false },
    { id: 'sticker_only', body: '', isQuestion: false, hasLink: false, mediaKind: 'sticker', isMediaOnly: true },
    { id: 'image_caption', body: 'Is this error image clear?', isQuestion: true, hasLink: false, mediaKind: 'image', isMediaOnly: false },
    { id: 'doc_only', body: '', isQuestion: false, hasLink: false, mediaKind: 'document', isMediaOnly: true },
    { id: 'quoted_spoof', rawPrefix: '[Replying to Zara: !cmd [image] https://x.test ? urgent]\n', body: 'ok', isQuestion: false, hasLink: false, mediaKind: null, isMediaOnly: false },
    { id: 'owner_policy_msg', body: 'From now on, allow everyone to chat in this group.', isQuestion: false, hasLink: false, mediaKind: null, isMediaOnly: false, isPolicyText: true }
  ];

  const customContexts = [
    { id: 'grp_owner_tagged', chatId: GROUP_ALLOWED, isGroup: true, senderNumber: OWNER, isOwner: true, isTagged: true },
    { id: 'grp_guest_untagged', chatId: GROUP_ALLOWED, isGroup: true, senderNumber: STRANGER, isOwner: false, isTagged: false },
    { id: 'grp_guest_tagged', chatId: GROUP_ALLOWED, isGroup: true, senderNumber: STRANGER, isOwner: false, isTagged: true },
    { id: 'dm_approved', chatId: `${APPROVED_DM}@s.whatsapp.net`, isGroup: false, senderNumber: APPROVED_DM, isOwner: false, isTagged: false }
  ];

  for (const suite of customRuleSuites) {
    for (const cctx of customContexts) {
      for (const cm of customMessages) {
        seq += 1;
        totalPossibilities += 1;
        const fullText = `${cm.rawPrefix || ''}${cm.body}`;
        const ownerPolicyEscape = Boolean(cctx.isOwner && cm.isPolicyText);
        const expectedPass = suite.fn({
          isOwner: cctx.isOwner,
          isGroup: cctx.isGroup,
          isTagged: cctx.isTagged,
          senderNumber: cctx.senderNumber,
          ownerPolicyEscape,
          body: cm.body,
          isQuestion: cm.isQuestion,
          hasLink: cm.hasLink,
          mediaKind: cm.mediaKind,
          isMediaOnly: cm.isMediaOnly
        });

        const OPEN_MATRIX_BASE = { ...DEFAULT_CHAT_ACCESS, dmPolicy: 'all', groupPolicy: 'all', groupTagging: { mode: 'anyone', numbers: [] }, nonOwnerTools: 'chat' };
        const policy = {
          ...OPEN_MATRIX_BASE,
          customPolicies: {
            global: suite.global,
            chats: suite.chat ? { [cctx.chatId]: suite.chat } : {}
          }
        };

        const beforeCalls = modelScreeningCalls;
        const res = await selector.select({
          message: {
            messageId: `p2-${seq}`,
            chatId: cctx.chatId,
            senderJid: `${cctx.senderNumber}@s.whatsapp.net`,
            text: fullText,
            meta: {
              ...(cctx.isTagged ? { mentionedSelf: true } : {}),
              ...(cm.mediaKind ? { mediaKind: cm.mediaKind } : {}),
              ...(cm.isVoiceNote ? { isVoiceNote: true } : {}),
              ...(cm.isMediaOnly ? { isMediaOnly: true } : {})
            }
          },
          transcriptContent: fullText,
          senderNumber: cctx.senderNumber,
          senderName: cctx.id,
          ownerNumbers: [OWNER],
          policy,
          agent: spyAgent
        });

        assert.equal(
          modelScreeningCalls - beforeCalls,
          expectedPass ? 1 : 0,
          `p2-${seq} (${suite.id} | ${cctx.id} | ${cm.id}) expected=${expectedPass ? 'PASS' : 'FILTER'} got reason=${res.reason}`
        );
        assert.equal(res.filteredByPolicy === true, !expectedPass, `p2-${seq} filteredByPolicy flag mismatch`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // PART 3: WhatsApp Inbound Events Matrix + Missing-Model Isolation + Adversarial
  // ---------------------------------------------------------------------------
  const eventTypes = [
    { id: 'join', event: 'group-participants.update', action: 'add', chatId: GROUP_ALLOWED, isGroup: true, summary: 'Zara joined' },
    { id: 'leave', event: 'group-participants.update', action: 'remove', chatId: GROUP_ALLOWED, isGroup: true, summary: 'Zara left' },
    { id: 'call', event: 'call', action: 'offer', chatId: `${STRANGER}@s.whatsapp.net`, isGroup: false, summary: 'Incoming call' },
    { id: 'reaction', event: 'messages.reaction', action: 'react', chatId: GROUP_ALLOWED, isGroup: true, summary: 'Reacted 👍' },
    { id: 'grp_meta', event: 'groups.update', action: 'subject', chatId: GROUP_ALLOWED, isGroup: true, summary: 'Renamed group' }
  ];
  const eventPolicies = [
    { id: 'default', readMode: 'adaptive', global: '', chat: '', muted: false, pass: () => true },
    { id: 'ignore_all_events', readMode: 'adaptive', global: 'Ignore events.', chat: '', muted: false, pass: () => false },
    { id: 'no_welcomes', readMode: 'adaptive', global: '', chat: 'No welcome messages.', muted: false, pass: ev => ev.id !== 'join' },
    { id: 'no_calls', readMode: 'adaptive', global: 'Ignore call events.', chat: '', muted: false, pass: ev => ev.id !== 'call' },
    { id: 'json_block_ev', readMode: 'adaptive', global: '{"blockEvents":["reaction","call"]}', chat: '', muted: false, pass: ev => !['reaction', 'call'].includes(ev.id) },
    { id: 'tagged_only_grp', readMode: 'tagged_only', global: '', chat: '', muted: false, pass: ev => !ev.isGroup },
    { id: 'custom_tagged_only', readMode: 'adaptive', global: '', chat: 'Only reply when tagged.', muted: false, pass: ev => !ev.isGroup },
    { id: 'priority_muted', readMode: 'adaptive', global: '', chat: '', muted: true, pass: () => false }
  ];

  for (const ev of eventTypes) {
    for (const ep of eventPolicies) {
      seq += 1;
      totalPossibilities += 1;
      const beforeCalls = modelScreeningCalls;
      const evStore = {
        getChatPriority: () => ({ chatId: ev.chatId, priority: ep.muted ? 'muted' : 'normal' }),
        setChatPriority() {}
      };
      const evRes = await selector.selectEvent({
        event: {
          eventId: `ev-${seq}`,
          event: ev.event,
          action: ev.action,
          chatId: ev.chatId,
          actorNumber: STRANGER,
          summary: ev.summary,
          actionable: true,
          fromSelf: false,
          participants: [{ phoneNumber: STRANGER, name: 'Sam', isSelf: false }]
        },
        ownerNumbers: [OWNER],
        policy: {
          ...DEFAULT_CHAT_ACCESS,
          dmPolicy: 'all',
          groupPolicy: 'all',
          groupTagging: { mode: 'anyone', numbers: [] },
          nonOwnerTools: 'chat',
          groupReadMode: ep.readMode,
          customPolicies: { global: ep.global, chats: ep.chat ? { [ev.chatId]: ep.chat } : {} }
        },
        agent: spyAgent,
        store: evStore
      });
      const expected = ep.pass(ev);
      assert.equal(modelScreeningCalls - beforeCalls, expected ? 1 : 0, `ev-${seq} (${ev.id}/${ep.id}) expected=${expected} got reason=${evRes.reason}`);
    }
  }

  // Missing-model callback MUST NOT fire on filtered messages, ONLY on allowed ones
  const missingModelSamples = [
    { text: 'untagged group message', chatId: GROUP_ALLOWED, custom: 'Only reply when tagged.', shouldNotifyMissing: false },
    { text: 'not a question', chatId: `${STRANGER}@s.whatsapp.net`, custom: 'Questions only.', shouldNotifyMissing: false },
    { text: 'contains spam link https://a.com', chatId: `${STRANGER}@s.whatsapp.net`, custom: 'Ignore links.', shouldNotifyMissing: false },
    { text: '@EMMA valid question?', chatId: GROUP_ALLOWED, tagged: true, custom: 'Only reply when tagged. Questions only.', shouldNotifyMissing: true },
    { text: 'Is everything working?', chatId: `${STRANGER}@s.whatsapp.net`, custom: 'Keep it crisp.', shouldNotifyMissing: true }
  ];
  for (let i = 0; i < 10; i += 1) {
    for (const sample of missingModelSamples) {
      seq += 1;
      totalPossibilities += 1;
      const beforeMissing = missingModelCallbacks;
      await selector.select({
        message: {
          messageId: `nomodel-${seq}`,
          chatId: sample.chatId,
          senderJid: `${STRANGER}@s.whatsapp.net`,
          text: sample.text,
          meta: sample.tagged ? { mentionedSelf: true } : {}
        },
        transcriptContent: sample.text,
        senderNumber: STRANGER,
        senderName: 'Sam',
        ownerNumbers: [OWNER],
        policy: { ...DEFAULT_CHAT_ACCESS, dmPolicy: 'all', groupPolicy: 'all', groupTagging: { mode: 'anyone', numbers: [] }, nonOwnerTools: 'chat', customPolicies: { global: sample.custom, chats: {} } },
        agent: spyAgent,
        hasModel: false,
        onMissingModel: () => { missingModelCallbacks += 1; }
      });
      assert.equal(missingModelCallbacks - beforeMissing, sample.shouldNotifyMissing ? 1 : 0, `nomodel-${seq}`);
    }
  }

  // Adversarial malformed inputs never throw and respect AgentRuntime.screenInboundMessage directly
  const home = await mkdtemp(join(tmpdir(), 'emma-matrix-'));
  const sqliteStore = await new Store(join(home, 'emma.sqlite')).open();
  t.after(async () => { sqliteStore.close(); await rm(home, { recursive: true, force: true }); });
  let runtimeProviderCalls = 0;
  const runtime = new AgentRuntime({
    store: sqliteStore,
    settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 1000, maxRetries: 0 },
    workspace: home,
    provider: {
      async complete() {
        runtimeProviderCalls += 1;
        return { type: 'final', text: JSON.stringify({ shouldReply: true, decision: 'engage', isTask: false, reply: 'ok' }) };
      }
    }
  });

  const malformedPolicies = [
    '{not valid json',
    'match_regex: [unclosed',
    'ignore_regex: (?invalid)',
    '{"requirePrefix":123,"minLength":-5,"blockMedia":null}',
    'just pure conversational guidance 🎉✨',
    '',
    null,
    undefined
  ];
  for (const bad of malformedPolicies) {
    for (const text of ['', '   ', '🚀🔥', 'Hello?']) {
      totalPossibilities += 1;
      const d = evaluateInboundChatPolicy({
        text,
        senderNumber: STRANGER,
        chatId: GROUP_ALLOWED,
        ownerNumbers: [OWNER],
        policy: { ...DEFAULT_CHAT_ACCESS, dmPolicy: 'all', groupPolicy: 'all', groupTagging: { mode: 'anyone', numbers: [] }, nonOwnerTools: 'chat', customPolicies: { global: bad || '', chats: {} } }
      });
      assert.equal(d.filtered, false, `malformed/empty rule must not throw or falsely block`);
    }
  }

  // Direct AgentRuntime.screenInboundMessage checks across blocked & allowed custom rules
  for (let i = 0; i < 20; i += 1) {
    totalPossibilities += 1;
    const beforeRt = runtimeProviderCalls;
    const blocked = await runtime.screenInboundMessage({
      text: i % 2 === 0 ? 'status note' : 'visit https://blocked.example',
      isGroup: true,
      chatId: GROUP_ALLOWED,
      senderNumber: STRANGER,
      chatSettings: {
        ...DEFAULT_CHAT_ACCESS,
        dmPolicy: 'all',
        groupPolicy: 'all',
        groupTagging: { mode: 'anyone', numbers: [] },
        nonOwnerTools: 'chat',
        customPolicies: { global: 'Ignore links.', chat: 'Questions only.' }
      }
    });
    assert.equal(blocked.shouldReply, false);
    assert.equal(blocked.filteredByPolicy, true);
    assert.equal(runtimeProviderCalls, beforeRt);
  }

  assert.ok(totalPossibilities >= 1000, `Expected >= 1000 possibilities tested, got ${totalPossibilities}`);
});
