import { DEFAULT_CHAT_ACCESS, normalizeGroupJid, policyForConversation, validateChatAccess } from '../server/lib/settings.mjs';

export function phoneNumberFromJid(jid) {
  if (typeof jid !== 'string') return null;
  const [user, domain, ...rest] = jid.split('@');
  if (rest.length || !['s.whatsapp.net', 'c.us'].includes(domain)) return null;
  const number = user.split(':')[0];
  return /^[1-9]\d{7,14}$/.test(number) ? number : null;
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && /^[^@\s]+@g\.us$/i.test(jid);
}

export function isAccessPolicyRequest(text) {
  const value = String(text || '');
  return /\b(?:private|allow|enable|add|remove|block|disable|grant|revoke|restrict|authorize|authorized|permission|permitted|access|manage|let|talk|text|chat|reply|respond|join|mute|unmute|tag|tagged|tagging|trigger|triggers|turn\s+on|switch\s+to|set\s+up)\b/i.test(value)
    && /\b(?:group|groups|gc|number|contact|people|person|dm|dms|privacy|private|tools|everyone)\b/i.test(value);
}

export function isOwnerChatPolicyInstruction(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 2000) return false;
  const interaction = String.raw`(?:chat|talk|message|reply|respond|contact|dm|join|tag|tagged|trigger|triggers)`;
  const target = String.raw`(?:group|groups|group\s+chat|groupchat|gc|chat|chats|dm|dms|contact|contacts|person|people|number|everyone|anyone|here|there|this|that|@[\w.-]+|\+?\d{8,15})`;
  const givesDirection = new RegExp(String.raw`\b(?:from\s+now\s+on|going\s+forward|please|i\s+want\s+you\s+to|you\s+can|you\s+may|you\s+should|you\s+must|only|exclusively|never|don't|do\s+not|stop|avoid)\b[\s\S]{0,120}\b${interaction}\b`, 'i');
  const changesAccess = new RegExp(String.raw`\b(?:allow|permit|whitelist|block|ban|unblock|mute|unmute|restrict|limit|enable|disable|grant|revoke|authorize|permission|permitted)\b[\s\S]{0,100}\b${target}\b`, 'i');
  const changesNamedContact = /\b(?:allow|permit|whitelist|block|ban|unblock|mute|unmute|restrict|limit|grant|revoke|authorize)\s+(?:(?:this|that|the)\s+)?[A-Z][\w'-]{1,}/i;
  const directsInteraction = new RegExp(String.raw`\b${interaction}\b[\s\S]{0,80}\b(?:only|exclusively|never|don't|do\s+not|stop|avoid|to|with|in)\b`, 'i');
  return givesDirection.test(value) || changesAccess.test(value) || changesNamedContact.test(value) || directsInteraction.test(value);
}

export function evaluateChatAccess({ senderNumber, chatId, text = '', ownerNumbers, policy }) {
  if (!Array.isArray(ownerNumbers) || ownerNumbers.length === 0) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'no_owners_configured' };
  }
  const normalizedPolicy = validateChatAccess(policy || DEFAULT_CHAT_ACCESS);
  const isOwner = Boolean(senderNumber && ownerNumbers.includes(senderNumber));
  const isGroup = isGroupJid(chatId);
  const policyChatId = normalizeGroupJid(chatId) || chatId;
  if (isOwner) {
    if (isGroup && normalizedPolicy.blockedGroupJids.includes(policyChatId) && !isAccessPolicyRequest(text)) {
      return { allowed: false, isOwner: true, role: 'owner', reason: 'group_muted' };
    }
    return { allowed: true, isOwner: true, role: 'owner', reason: 'owner' };
  }
  if (senderNumber && normalizedPolicy.blockedNumbers.includes(senderNumber)) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'blocked_number' };
  }
  if (isGroup) {
    if (normalizedPolicy.blockedGroupJids.includes(policyChatId)) return { allowed: false, isOwner: false, role: 'none', reason: 'group_muted' };
    if (normalizedPolicy.groupPolicy === 'disabled') return { allowed: false, isOwner: false, role: 'none', reason: 'groups_disabled' };
    if (normalizedPolicy.groupPolicy === 'allowlist' && !normalizedPolicy.groupJids.includes(policyChatId)) {
      return { allowed: false, isOwner: false, role: 'none', reason: 'group_not_allowed' };
    }
    return { allowed: true, isOwner: false, role: 'participant', reason: 'group_allowed' };
  }
  if (normalizedPolicy.dmPolicy === 'owners_only') return { allowed: false, isOwner: false, role: 'none', reason: 'owners_only' };
  if (normalizedPolicy.dmPolicy === 'allowlist' && (!senderNumber || !normalizedPolicy.directNumbers.includes(senderNumber))) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'dm_not_allowed' };
  }
  return { allowed: true, isOwner: false, role: 'participant', reason: 'dm_allowed' };
}

export function isDirectGroupTag({ message, text = '', isOwner = false } = {}) {
  const value = String(text || '');
  return Boolean(
    message?.meta?.mentionedSelf
    || message?.meta?.repliedToSelf
    || /^\s*@?emma\b/i.test(value)
    || (/\bemma\b/i.test(value) && !message?.meta?.mentionedOther)
    || (isOwner && isAccessPolicyRequest(value))
  );
}

function compactWhatsAppEvents(store, chatId, limit = 6) {
  if (!store?.listWhatsAppEvents || !chatId) return [];
  try {
    return store.listWhatsAppEvents({ conversationId: chatId, limit }).map(item => ({
      direction: item.direction || (String(item.event || '').startsWith('outbound.') ? 'outbound' : 'inbound'),
      event: item.event,
      socketEvent: item.socketEvent || item.event,
      ...(item.protocolType ? { protocolType: item.protocolType } : {}),
      ...(item.operation ? { operation: item.operation } : {}),
      ...(item.action ? { action: item.action } : {}),
      ...(item.actorName ? { actorName: item.actorName } : {}),
      ...(item.subject ? { subject: item.subject } : {}),
      ...(item.messageId ? { messageId: item.messageId } : {}),
      summary: item.summary,
      createdAt: item.createdAt
    }));
  } catch {
    return [];
  }
}

export function describeInboundMessageEvent(message, isGroup) {
  const meta = message?.meta || {};
  return {
    direction: 'inbound',
    event: 'messages.upsert',
    socketEvent: meta.socketEvent || 'messages.upsert',
    protocolType: meta.waMessageType || (meta.mediaKind ? `${meta.mediaKind}Message` : 'text'),
    rawType: message?.rawType || 'notify',
    wrapperTypes: Array.isArray(meta.wrapperTypes) ? meta.wrapperTypes : [],
    mediaKind: meta.mediaKind || null,
    isVoiceNote: Boolean(meta.isVoiceNote),
    isViewOnce: Boolean(meta.isViewOnce),
    quotedMessageId: meta.quotedMessageId || null,
    mentionedSelf: Boolean(meta.mentionedSelf),
    chatType: isGroup ? 'group' : 'dm',
    messageId: message?.messageId || null
  };
}

export class ChatSelector {
  constructor({
    random = Math.random,
    now = () => Date.now(),
    ambientSampleRate = 0.25,
    minAmbientIntervalMs = 45_000,
    appLogger = null,
    store = null
  } = {}) {
    this.random = random;
    this.now = now;
    this.ambientSampleRate = Math.max(0, Math.min(1, Number(ambientSampleRate)));
    this.minAmbientIntervalMs = Math.max(0, Number(minAmbientIntervalMs) || 0);
    this.appLogger = appLogger;
    this.store = store;
    this.groupActivity = new Map();
    this.processedMessageIds = new Map();
  }

  noteReplySent(chatId) {
    if (!chatId) return;
    const prev = this.groupActivity.get(chatId) || { lastAmbientCheckAt: 0, skippedSinceCheck: 0 };
    this.groupActivity.set(chatId, { ...prev, lastAmbientCheckAt: this.now(), skippedSinceCheck: 0 });
  }

  noteProcessedMessage(messageId) {
    if (!messageId) return;
    const nowMs = this.now();
    this.processedMessageIds.set(messageId, nowMs);
    const cutoff = nowMs - 30 * 60_000;
    for (const [id, ts] of this.processedMessageIds.entries()) {
      if (ts < cutoff) this.processedMessageIds.delete(id);
    }
    while (this.processedMessageIds.size > 5000) {
      const oldest = this.processedMessageIds.keys().next().value;
      if (oldest === undefined) break;
      this.processedMessageIds.delete(oldest);
    }
  }

  isProcessedMessage(messageId) {
    if (!messageId) return false;
    const ts = this.processedMessageIds.get(messageId);
    if (!ts) return false;
    if (this.now() - ts > 30 * 60_000) {
      this.processedMessageIds.delete(messageId);
      return false;
    }
    return true;
  }

  tryClaimMessage(messageId) {
    if (!messageId) return true;
    if (this.isProcessedMessage(messageId)) return false;
    this.noteProcessedMessage(messageId);
    return true;
  }

  shouldSampleAmbientGroup(chatId, { isMediaOnly = false, mentionedOther = false, groupReadMode = 'adaptive' } = {}) {
    if (groupReadMode === 'adaptive' || groupReadMode === 'continuous') {
      return { shouldCheck: true, reason: groupReadMode === 'adaptive' ? 'ambient_adaptive' : 'ambient_continuous' };
    }
    if (isMediaOnly) return { shouldCheck: false, reason: 'ambient_media_only' };
    if (mentionedOther) return { shouldCheck: false, reason: 'ambient_mentioned_other' };
    if (groupReadMode === 'tagged_only') return { shouldCheck: false, reason: 'ambient_tagged_only' };

    const currentTime = this.now();
    const prev = this.groupActivity.get(chatId) || { lastAmbientCheckAt: 0, skippedSinceCheck: 0 };
    if (prev.lastAmbientCheckAt > 0 && currentTime - prev.lastAmbientCheckAt < this.minAmbientIntervalMs) {
      this.groupActivity.set(chatId, { ...prev, skippedSinceCheck: prev.skippedSinceCheck + 1 });
      return { shouldCheck: false, reason: 'ambient_cooldown' };
    }

    const roll = this.random();
    if (roll >= this.ambientSampleRate) {
      this.groupActivity.set(chatId, { ...prev, skippedSinceCheck: prev.skippedSinceCheck + 1 });
      return { shouldCheck: false, reason: 'ambient_random_skip' };
    }

    this.groupActivity.set(chatId, { lastAmbientCheckAt: currentTime, skippedSinceCheck: 0 });
    return { shouldCheck: true, reason: 'ambient_random_sample' };
  }

  async select({
    message,
    transcriptContent,
    senderNumber,
    senderName,
    ownerNumbers,
    policy,
    participants = [],
    transcript = [],
    agent,
    store = this.store,
    hasModel = true,
    onMissingModel = null,
    inboundMessageEvent = null
  } = {}) {
    const chatId = message?.chatId;
    const msgId = message?.messageId;
    if (msgId && !this.tryClaimMessage(msgId)) {
      this.appLogger?.route?.('Skipped duplicate inbound message (reply loop guard)', { chat: chatId, messageId: msgId });
      return { engage: false, allowed: true, isGroup: isGroupJid(chatId), reason: 'duplicate_message_guard' };
    }
    const isGroup = isGroupJid(chatId);
    const isMediaOnly = Boolean(message?.meta?.isMediaOnly && message?.meta?.mediaKind);
    const chatSettings = policyForConversation(policy || DEFAULT_CHAT_ACCESS, chatId);
    const readMode = chatSettings.groupReadMode || 'adaptive';
    const auth = evaluateChatAccess({
      senderNumber,
      chatId,
      text: message?.text || '',
      ownerNumbers,
      policy
    });
    if (!auth.allowed) {
      this.appLogger?.route?.('Inbound blocked by access policy', { chat: chatId, sender: senderName || senderNumber, reason: auth.reason });
      return { engage: false, allowed: false, isGroup, auth, reason: auth.reason };
    }

    const chatPriorityRecord = store?.getChatPriority?.(chatId) || null;
    const ownerPolicyInstruction = Boolean(auth.isOwner && isOwnerChatPolicyInstruction(message?.text || ''));
    if (chatPriorityRecord?.priority === 'muted' && !ownerPolicyInstruction) {
      this.appLogger?.route?.('Inbound skipped because chat is muted', { chat: chatId, sender: senderName || senderNumber });
      return { engage: false, allowed: true, isGroup, auth, priority: 'muted_chat', reason: 'muted_chat' };
    }

    if (!hasModel) {
      onMissingModel?.();
      this.appLogger?.warn?.('ROUTE', 'Model missing — skipped inbound screening', { chat: chatId });
      return { engage: false, allowed: true, isGroup, auth, reason: 'provider_not_configured' };
    }

    const rawIsTagged = isGroup && isDirectGroupTag({ message, text: message?.text || '', isOwner: auth.isOwner });
    const taggerPolicy = chatSettings.groupTagging || { mode: 'anyone', numbers: [] };
    const canTriggerByTag = auth.isOwner
      || taggerPolicy.mode === 'anyone'
      || (taggerPolicy.mode === 'allowlist' && taggerPolicy.numbers.includes(senderNumber));
    const isTagged = rawIsTagged && canTriggerByTag;
    const priority = !isGroup
      ? 'direct_dm'
      : isTagged
        ? 'tagged_group'
        : chatPriorityRecord?.priority === 'muted'
          ? 'muted_chat'
          : (readMode === 'random' ? 'ambient_random' : 'ambient_adaptive');

    // Explicit 'random' and 'tagged_only' modes skip ambient messages; 'adaptive' and 'continuous' send every authorized message to the model.
    if (priority === 'ambient_random' || (isGroup && !isTagged && readMode === 'tagged_only')) {
      const sample = this.shouldSampleAmbientGroup(chatId, {
        isMediaOnly,
        mentionedOther: Boolean(message?.meta?.mentionedOther),
        groupReadMode: readMode
      });
      if (!sample.shouldCheck) {
        this.appLogger?.route?.('Group message buffered unread by mode rule', { chat: chatId, mode: readMode, reason: sample.reason });
        return { engage: false, allowed: true, isGroup, isTagged: false, priority, auth, reason: sample.reason };
      }
    }

    const priorEntries = Array.isArray(transcript)
      ? transcript.filter(entry => !msgId || entry?.messageId !== msgId)
      : [];
    const lastPrior = priorEntries.length ? priorEntries[priorEntries.length - 1] : null;
    const lastMessageWasSelf = Boolean(lastPrior && (lastPrior.role === 'assistant' || lastPrior.senderId === 'emma'));
    const repliedToSelf = Boolean(message?.meta?.repliedToSelf);

    const resolvedInboundMessageEvent = inboundMessageEvent || describeInboundMessageEvent(message, isGroup);
    const recentWhatsAppEvents = compactWhatsAppEvents(store, chatId, 6);

    let screening = await agent.screenInboundMessage({
      text: transcriptContent,
      isGroup,
      senderName,
      isOwner: auth.isOwner,
      chatSettings,
      mentionedOther: Boolean(message?.meta?.mentionedOther),
      mediaKind: message?.meta?.mediaKind || null,
      attachments: message?.meta?.attachments || [],
      quotedMessageId: message?.meta?.quotedMessageId || '',
      quotedText: message?.meta?.quotedText || '',
      quotedSenderName: repliedToSelf ? 'EMMA' : (message?.meta?.quotedSenderName || ''),
      repliedToSelf,
      lastMessageWasSelf,
      messageId: message?.messageId || '',
      participants,
      transcript,
      chatPriority: chatPriorityRecord,
      mayStartAgentTask: true,
      isTagged,
      priority,
      inboundMessageEvent: resolvedInboundMessageEvent,
      recentWhatsAppEvents
    });

    // A clear owner policy instruction must reach the tool loop even if the triage model
    // mistakenly treats it as ordinary conversation or chooses to watch silently.
    if (ownerPolicyInstruction) {
      screening = {
        ...(screening || {}),
        shouldReply: true,
        decision: 'engage',
        isTask: true,
        quietAction: false,
        reason: 'owner_chat_policy_instruction'
      };
    }

    // Model suggestions cannot mutate persisted reading rules; only explicit owner tool actions may do that.

    // Model may react naturally with an emoji on WhatsApp (even when staying quiet in chat).
    if (screening?.reactionEmoji && message?.messageId && agent?.gateway?.executeOperation && chatId) {
      try {
        await agent.gateway.executeOperation({
          operation: 'react',
          jid: chatId,
          messageId: message.messageId,
          emoji: screening.reactionEmoji
        });
        this.appLogger?.route?.('Model reacted naturally to inbound message', {
          chat: chatId,
          emoji: screening.reactionEmoji,
          messageId: message.messageId
        });
      } catch {}
    }

    // Model may silently store an important observation from ambient chatter even when not replying.
    if (screening?.memoryNote?.key && screening?.memoryNote?.content && store?.saveMemory) {
      try {
        const noteKind = ['preference', 'rule', 'fact', 'person', 'project', 'lesson'].includes(screening.memoryNote.kind)
          ? screening.memoryNote.kind
          : 'fact';
        const noteContent = String(screening.memoryNote.content).trim().slice(0, 800);
        const trustedDurableNote = auth.isOwner && noteKind !== 'rule' && noteKind !== 'preference';
        const noteScope = screening.memoryNote.scope === 'global' && !auth.isOwner
          ? 'chat'
          : (screening.memoryNote.scope || (isGroup ? 'chat' : 'actor'));
        const actorId = `whatsapp:${senderNumber || message?.senderJid || 'unknown'}`;
        if (!noteContent) return { engage: false, allowed: true, isGroup, isTagged, priority, auth, screening, reason: 'empty_memory_note' };
        store.saveMemory(actorId, String(screening.memoryNote.key).slice(0, 80), noteContent, {
          scope: noteScope,
          conversationId: chatId,
          kind: trustedDurableNote ? noteKind : 'fact',
          importance: trustedDurableNote && Number.isInteger(screening.memoryNote.importance) ? screening.memoryNote.importance : 1,
          pinned: false,
          source: 'screening_untrusted'
        });
        this.appLogger?.memory?.('Saved ambient observation from model screening', {
          key: screening.memoryNote.key,
          scope: noteScope,
          chat: chatId
        });
      } catch {}
    }

    const wantsAutonomousAction = Boolean(
      screening?.needsAction
      || screening?.decision === 'act'
    );
    const shouldEngage = Boolean(screening?.shouldReply || wantsAutonomousAction);

    if (!shouldEngage) {
      const decisionLabel = screening?.invalid
        ? 'invalid_parse'
        : (screening?.decision || (screening?.memoryNote ? 'note_memory' : 'watch'));
      this.appLogger?.route?.(`Model chose not to reply (${decisionLabel})`, {
        chat: chatId,
        sender: senderName || senderNumber,
        priority,
        reason: screening?.reason || (screening?.invalid ? 'invalid_screening_output' : 'watching')
      });
      return {
        engage: false,
        allowed: true,
        isGroup,
        isTagged,
        priority,
        auth,
        screening,
        reason: screening?.decision === 'ignore' ? 'model_ignored' : 'model_declined'
      };
    }

    const quietAction = Boolean(
      wantsAutonomousAction && (screening?.quietAction === true || screening?.shouldReply === false)
    );
    const actionIntent = {
      decision: screening?.decision || (wantsAutonomousAction ? 'act' : 'engage'),
      needsAction: Boolean(screening?.isTask || wantsAutonomousAction),
      quietAction,
      suggestedAction: typeof screening?.suggestedAction === 'string' ? screening.suggestedAction : '',
      reason: typeof screening?.reason === 'string' ? screening.reason : '',
      ...(repliedToSelf ? { inboundQuotedSelf: true, quotedSelfText: String(message?.meta?.quotedText || '').slice(0, 300) } : {})
    };

    let delayed = false;
    if (screening?.decision === 'delay' && Number(screening?.delayMs) > 0) {
      const waitMs = Math.max(200, Math.min(15_000, Math.round(Number(screening.delayMs))));
      this.appLogger?.route?.('Model chose to delay reply briefly', {
        chat: chatId,
        sender: senderName || senderNumber,
        delayMs: waitMs,
        reason: screening?.reason || 'natural_pause'
      });
      await new Promise(resolveWait => setTimeout(resolveWait, waitMs));
      delayed = true;
    }

    if (!quietAction && store?.setChatPriority && chatId) {
      store.setChatPriority(chatId, { markRead: true });
    }

    this.appLogger?.route?.('Model engaged — starting agent task', {
      chat: chatId,
      sender: senderName || senderNumber,
      priority,
      delayed: delayed || undefined,
      isTask: Boolean(screening?.isTask || wantsAutonomousAction),
      autonomousAction: wantsAutonomousAction || undefined,
      quietAction: quietAction || undefined,
      hasAck: Boolean(screening?.ack)
    });

    return {
      engage: true,
      allowed: true,
      isGroup,
      isTagged,
      priority,
      delayed,
      auth,
      screening,
      actionIntent,
      reason: wantsAutonomousAction
        ? 'model_autonomous_action'
        : (priority === 'ambient_random' ? 'model_selected_random' : 'model_selected_priority')
    };
  }

  async selectEvent({
    event,
    ownerNumbers,
    policy,
    participants = [],
    transcript = [],
    agent,
    store = this.store,
    hasModel = true,
    onMissingModel = null
  } = {}) {
    const chatId = event?.chatId;
    const eventId = event?.eventId;
    if (!event?.actionable || event?.fromSelf || !chatId) {
      return { engage: false, allowed: true, isGroup: isGroupJid(chatId), reason: event?.fromSelf ? 'self_event' : 'non_actionable_event' };
    }
    if (eventId && !this.tryClaimMessage(eventId)) {
      this.appLogger?.route?.('Skipped duplicate inbound WhatsApp event', { chat: chatId, event: event.event, eventId });
      return { engage: false, allowed: true, isGroup: isGroupJid(chatId), reason: 'duplicate_event_guard' };
    }
    const isGroup = isGroupJid(chatId);
    const chatSettings = policyForConversation(policy || DEFAULT_CHAT_ACCESS, chatId);
    const senderNumber = event.actorNumber || event.participants?.[0]?.phoneNumber || null;
    const senderName = event.actorName || event.participants?.[0]?.name || (senderNumber ? `+${senderNumber}` : 'WhatsApp');
    const auth = evaluateChatAccess({
      senderNumber,
      chatId,
      text: event.summary || event.event || '',
      ownerNumbers,
      policy
    });
    if (!auth.allowed) {
      this.appLogger?.route?.('Inbound WhatsApp event blocked by access policy', { chat: chatId, event: event.event, reason: auth.reason });
      return { engage: false, allowed: false, isGroup, auth, reason: auth.reason };
    }

    const chatPriorityRecord = store?.getChatPriority?.(chatId) || null;
    if (chatPriorityRecord?.priority === 'muted') {
      this.appLogger?.route?.('Inbound WhatsApp event skipped because chat is muted', { chat: chatId, event: event.event });
      return { engage: false, allowed: true, isGroup, auth, priority: 'muted_chat', reason: 'muted_chat' };
    }

    if (!hasModel) {
      onMissingModel?.();
      this.appLogger?.warn?.('ROUTE', 'Model missing — skipped inbound event screening', { chat: chatId, event: event.event });
      return { engage: false, allowed: true, isGroup, auth, reason: 'provider_not_configured' };
    }

    const recentWhatsAppEvents = compactWhatsAppEvents(store, chatId, 6);

    const screening = await agent.screenInboundMessage({
      text: event.summary || `${event.event}${event.action ? ` (${event.action})` : ''}`,
      isGroup,
      senderName,
      isOwner: auth.isOwner,
      chatSettings,
      messageId: eventId || '',
      participants,
      transcript,
      chatPriority: chatPriorityRecord,
      mayStartAgentTask: true,
      isTagged: false,
      priority: 'whatsapp_event',
      inboundEvent: event,
      recentWhatsAppEvents
    });

    if (screening?.reactionEmoji && event?.data?.messageId && agent?.gateway?.executeOperation && chatId) {
      try {
        await agent.gateway.executeOperation({
          operation: 'react',
          jid: chatId,
          messageId: event.data.messageId,
          emoji: screening.reactionEmoji
        });
      } catch {}
    }

    if (screening?.memoryNote?.key && screening?.memoryNote?.content && store?.saveMemory) {
      try {
        const noteKind = ['preference', 'rule', 'fact', 'person', 'project', 'lesson'].includes(screening.memoryNote.kind)
          ? screening.memoryNote.kind
          : 'fact';
        const noteContent = String(screening.memoryNote.content).trim().slice(0, 800);
        if (noteContent) {
          store.saveMemory(`whatsapp:${senderNumber || chatId}`, String(screening.memoryNote.key).slice(0, 80), noteContent, {
            scope: isGroup ? 'chat' : 'actor',
            conversationId: chatId,
            kind: auth.isOwner && noteKind !== 'rule' && noteKind !== 'preference' ? noteKind : 'fact',
            importance: 1,
            pinned: false,
            source: 'screening_event'
          });
        }
      } catch {}
    }

    const wantsAutonomousAction = Boolean(screening?.needsAction || screening?.decision === 'act');
    const shouldEngage = Boolean(screening?.shouldReply || wantsAutonomousAction);
    if (!shouldEngage) {
      this.appLogger?.route?.('Model chose not to respond to WhatsApp event', {
        chat: chatId,
        event: event.event,
        action: event.action,
        reason: screening?.reason || 'watching'
      });
      return {
        engage: false,
        allowed: true,
        isGroup,
        isTagged: false,
        priority: 'whatsapp_event',
        auth,
        screening,
        reason: screening?.decision === 'ignore' ? 'model_ignored' : 'model_declined'
      };
    }

    const quietAction = Boolean(wantsAutonomousAction && (screening?.quietAction === true || screening?.shouldReply === false));
    const actionIntent = {
      decision: screening?.decision || (wantsAutonomousAction ? 'act' : 'engage'),
      needsAction: Boolean(screening?.isTask || wantsAutonomousAction),
      quietAction,
      suggestedAction: typeof screening?.suggestedAction === 'string' ? screening.suggestedAction : '',
      reason: typeof screening?.reason === 'string' ? screening.reason : ''
    };

    let delayed = false;
    if (screening?.decision === 'delay' && Number(screening?.delayMs) > 0) {
      const waitMs = Math.max(200, Math.min(15_000, Math.round(Number(screening.delayMs))));
      await new Promise(resolveWait => setTimeout(resolveWait, waitMs));
      delayed = true;
    }

    if (!quietAction && store?.setChatPriority && chatId) {
      store.setChatPriority(chatId, { markRead: true });
    }

    return {
      engage: true,
      allowed: true,
      isGroup,
      isTagged: false,
      priority: 'whatsapp_event',
      delayed,
      auth,
      screening,
      actionIntent,
      reason: wantsAutonomousAction ? 'model_autonomous_event_action' : 'model_selected_event'
    };
  }
}
