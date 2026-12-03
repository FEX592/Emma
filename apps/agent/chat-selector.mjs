import { DEFAULT_CHAT_ACCESS, validateChatAccess } from '../server/lib/settings.mjs';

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
  return /\b(?:private|allow|enable|add|remove|block|disable|grant|revoke|restrict|authorize|authorized|access|manage|let|talk|chat|reply|respond|join|mute|unmute|turn\s+on|switch\s+to|set\s+up)\b/i.test(value)
    && /\b(?:group|groups|number|contact|people|person|chat|chats|dm|dms|privacy|private|tools|everyone)\b/i.test(value);
}

export function evaluateChatAccess({ senderNumber, chatId, text = '', ownerNumbers, policy }) {
  if (!Array.isArray(ownerNumbers) || ownerNumbers.length === 0) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'no_owners_configured' };
  }
  const normalizedPolicy = validateChatAccess(policy || DEFAULT_CHAT_ACCESS);
  const isOwner = Boolean(senderNumber && ownerNumbers.includes(senderNumber));
  const isGroup = isGroupJid(chatId);
  if (isOwner) {
    if (isGroup && normalizedPolicy.blockedGroupJids.includes(chatId) && !isAccessPolicyRequest(text)) {
      return { allowed: false, isOwner: true, role: 'owner', reason: 'group_muted' };
    }
    return { allowed: true, isOwner: true, role: 'owner', reason: 'owner' };
  }
  if (senderNumber && normalizedPolicy.blockedNumbers.includes(senderNumber)) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'blocked_number' };
  }
  if (isGroup) {
    if (normalizedPolicy.blockedGroupJids.includes(chatId)) return { allowed: false, isOwner: false, role: 'none', reason: 'group_muted' };
    if (normalizedPolicy.groupPolicy === 'disabled') return { allowed: false, isOwner: false, role: 'none', reason: 'groups_disabled' };
    if (normalizedPolicy.groupPolicy === 'allowlist' && !normalizedPolicy.groupJids.includes(chatId)) {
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

export class ChatSelector {
  constructor({
    random = Math.random,
    now = () => Date.now(),
    ambientSampleRate = 0.25,
    minAmbientIntervalMs = 45_000
  } = {}) {
    this.random = random;
    this.now = now;
    this.ambientSampleRate = Math.max(0, Math.min(1, Number(ambientSampleRate)));
    this.minAmbientIntervalMs = Math.max(0, Number(minAmbientIntervalMs) || 0);
    this.groupActivity = new Map();
  }

  noteReplySent(chatId) {
    if (!chatId) return;
    const prev = this.groupActivity.get(chatId) || { lastAmbientCheckAt: 0, skippedSinceCheck: 0 };
    this.groupActivity.set(chatId, { ...prev, lastAmbientCheckAt: this.now(), skippedSinceCheck: 0 });
  }

  shouldSampleAmbientGroup(chatId, { isMediaOnly = false, mentionedOther = false, groupReadMode = 'random' } = {}) {
    if (isMediaOnly) return { shouldCheck: false, reason: 'ambient_media_only' };
    if (mentionedOther) return { shouldCheck: false, reason: 'ambient_mentioned_other' };
    if (groupReadMode === 'tagged_only') return { shouldCheck: false, reason: 'ambient_tagged_only' };
    if (groupReadMode === 'continuous') return { shouldCheck: true, reason: 'ambient_continuous' };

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
    hasModel = true,
    onMissingModel = null
  } = {}) {
    const chatId = message?.chatId;
    const isGroup = isGroupJid(chatId);
    const isMediaOnly = Boolean(message?.meta?.isMediaOnly && message?.meta?.mediaKind);
    const auth = evaluateChatAccess({
      senderNumber,
      chatId,
      text: message?.text || '',
      ownerNumbers,
      policy
    });
    if (!auth.allowed) {
      return { engage: false, allowed: false, isGroup, auth, reason: auth.reason };
    }

    if (!hasModel) {
      onMissingModel?.();
      return { engage: false, allowed: true, isGroup, auth, reason: 'provider_not_configured' };
    }

    const isTagged = isGroup
      ? isDirectGroupTag({ message, text: message?.text || '', isOwner: auth.isOwner })
      : false;
    const priority = !isGroup ? 'direct_dm' : isTagged ? 'tagged_group' : 'ambient_random';

    if (priority === 'ambient_random') {
      const sample = this.shouldSampleAmbientGroup(chatId, {
        isMediaOnly,
        mentionedOther: Boolean(message?.meta?.mentionedOther),
        groupReadMode: policy?.groupReadMode || 'random'
      });
      if (!sample.shouldCheck) {
        return { engage: false, allowed: true, isGroup, isTagged: false, priority, auth, reason: sample.reason };
      }
    }

    const screening = await agent.screenInboundMessage({
      text: transcriptContent,
      isGroup,
      senderName,
      isOwner: auth.isOwner,
      mentionedOther: Boolean(message?.meta?.mentionedOther),
      mediaKind: message?.meta?.mediaKind || null,
      quotedText: message?.meta?.quotedText || '',
      quotedSenderName: message?.meta?.quotedSenderName || '',
      participants,
      transcript,
      mayStartAgentTask: true,
      isTagged,
      priority
    });

    if (!screening?.shouldReply) {
      return {
        engage: false,
        allowed: true,
        isGroup,
        isTagged,
        priority,
        auth,
        screening,
        reason: 'model_declined'
      };
    }

    return {
      engage: true,
      allowed: true,
      isGroup,
      isTagged,
      priority,
      auth,
      screening,
      reason: priority === 'ambient_random' ? 'model_selected_random' : 'model_selected_priority'
    };
  }
}
