export const MENTION_ALL_MEMBER_LIMIT = 32;

export const MENTION_OUTCOMES = Object.freeze({
  NONE: 'NONE',
  INDIVIDUAL: 'INDIVIDUAL',
  MULTIPLE: 'MULTIPLE',
  ALL: 'ALL',
  CLARIFY: 'CLARIFY',
  UNSUPPORTED: 'UNSUPPORTED'
});

const ALL_SENTINELS = new Set(['@all', 'all', '@everyone', 'everyone', '@here']);

function normalizeText(value = '') {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function jidUserPart(jid = '') {
  const raw = String(jid || '').trim();
  if (!raw) return '';
  return raw.split('@')[0].split(':')[0];
}

export function isGroupJid(jid = '') {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

export function isMentionAllSentinel(value = '') {
  return ALL_SENTINELS.has(String(value || '').trim().toLowerCase());
}

export function isAdminRole(admin = null) {
  const role = String(admin || '').trim().toLowerCase();
  return role === 'admin' || role === 'superadmin';
}

export function isGroupAdminParticipant(participant) {
  return Boolean(participant && isAdminRole(participant.admin));
}

/**
 * Inspect whether a given Baileys / gitplog generateWAMessageContent function
 * actually emits `contextInfo.nonJidMentions = 1` when passed `mentionAll: true`.
 */
export async function probeNativeMentionAllSupport({ generateWAMessageContentFn = null } = {}) {
  try {
    let fn = generateWAMessageContentFn;
    if (!fn) {
      const mod = await import('gitplog');
      fn = mod.generateWAMessageContent;
    }
    if (typeof fn !== 'function') {
      return { supported: false, mechanism: null, wireField: null, reason: 'generateWAMessageContent unavailable in installed WhatsApp library.' };
    }
    const sample = await fn({ text: '@all check', mentionAll: true }, {});
    const nonJidMentions = sample?.extendedTextMessage?.contextInfo?.nonJidMentions;
    if (nonJidMentions === 1) {
      return { supported: true, mechanism: 'mentionAll', wireField: 'extendedTextMessage.contextInfo.nonJidMentions' };
    }
    return { supported: false, mechanism: null, wireField: null, reason: 'Installed WhatsApp library did not encode native mentionAll metadata.' };
  } catch (error) {
    return { supported: false, mechanism: null, wireField: null, reason: String(error?.message || 'Unable to verify native mentionAll support.') };
  }
}

function collectParticipantJids(participant = {}) {
  const jids = new Set();
  const candidates = [
    participant.id,
    participant.jid,
    participant.lid,
    participant.pn,
    participant.phoneNumber,
    ...(Array.isArray(participant.aliases) ? participant.aliases : [])
  ];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.includes('@')) {
      jids.add(trimmed.replace(/:\d+(?=@)/, ''));
    }
  }
  return [...jids];
}

function collectParticipantNames(participant = {}, aliasesMap = null) {
  const names = new Set();
  const direct = [
    participant.name,
    participant.notify,
    participant.verifiedName,
    participant.pushName,
    participant.displayName,
    ...(Array.isArray(participant.contactAliases) ? participant.contactAliases : [])
  ];
  for (const n of direct) {
    if (typeof n === 'string' && n.trim()) names.add(n.trim());
  }
  const jids = collectParticipantJids(participant);
  if (aliasesMap instanceof Map) {
    for (const j of jids) {
      const mapped = aliasesMap.get(j);
      if (typeof mapped === 'string' && mapped.trim()) names.add(mapped.trim());
      else if (Array.isArray(mapped)) {
        for (const item of mapped) {
          if (typeof item === 'string' && item.trim()) names.add(item.trim());
        }
      }
    }
  } else if (aliasesMap && typeof aliasesMap === 'object') {
    for (const j of jids) {
      const mapped = aliasesMap[j];
      if (typeof mapped === 'string' && mapped.trim()) names.add(mapped.trim());
      else if (Array.isArray(mapped)) {
        for (const item of mapped) {
          if (typeof item === 'string' && item.trim()) names.add(item.trim());
        }
      }
    }
  }
  return [...names];
}

/**
 * Determine whether a raw participant matches any JID in a self-identity set,
 * without fabricating LID<->PN conversions.
 */
export function isSelfParticipant(participant, selfJids = []) {
  const selfSet = new Set(
    (Array.isArray(selfJids) ? selfJids : [...(selfJids || [])])
      .filter(v => typeof v === 'string' && v.trim())
      .map(v => v.trim().replace(/:\d+(?=@)/, ''))
  );
  if (selfSet.size === 0) return false;
  const selfUsers = new Set([...selfSet].map(j => j.includes('@') ? jidUserPart(j) : j).filter(Boolean));
  const pJids = typeof participant === 'string'
    ? [participant.trim().replace(/:\d+(?=@)/, '')]
    : collectParticipantJids(participant);
  for (const pj of pJids) {
    if (selfSet.has(pj)) return true;
    const u = jidUserPart(pj);
    if (u && selfUsers.has(u) && (selfSet.has(u) || pj.endsWith('@s.whatsapp.net') || selfSet.has(pj))) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve requested targets strictly against current group participants (when in a group),
 * preserving Baileys-supplied JIDs (phone-number or LID) without guessing on duplicate names.
 */
export function resolveParticipantCandidates(rawTargets = [], participants = [], {
  strictGroupOnly = true,
  selfJids = [],
  aliasesMap = null,
  includeSelf = false
} = {}) {
  const list = Array.isArray(participants) ? participants : [];
  const indexed = list.map(raw => {
    const obj = typeof raw === 'string' ? { id: raw } : (raw || {});
    const jids = collectParticipantJids(obj);
    const primaryJid = jids.find(j => j === String(obj.id || '').replace(/:\d+(?=@)/, ''))
      || jids.find(j => j === String(obj.jid || '').replace(/:\d+(?=@)/, ''))
      || jids[0]
      || '';
    const lid = jids.find(j => j.endsWith('@lid')) || null;
    const pn = jids.find(j => j.endsWith('@s.whatsapp.net')) || null;
    const names = collectParticipantNames(obj, aliasesMap);
    const normalizedNames = [...new Set(names.map(normalizeText).filter(Boolean))];
    const self = isSelfParticipant(obj, selfJids);
    return {
      raw: obj,
      primaryJid,
      jids,
      lid,
      pn,
      user: jidUserPart(primaryJid),
      names,
      normalizedNames,
      admin: obj.admin || null,
      isSelf: self
    };
  }).filter(entry => Boolean(entry.primaryJid));

  const resolved = [];
  const seenPrimary = new Set();
  const ambiguous = [];
  const unresolved = [];
  const excludedNonMembers = [];
  const excludedSelf = [];

  for (const rawTarget of Array.isArray(rawTargets) ? rawTargets : []) {
    const raw = String(rawTarget || '').trim();
    if (!raw || isMentionAllSentinel(raw)) continue;
    const needle = raw.replace(/^@+/, '').trim();
    if (!needle) continue;

    // 1. Direct JID match (exact or via verified participant alias list: id/lid/pn)
    if (needle.includes('@')) {
      const cleanJid = needle.replace(/:\d+(?=@)/, '');
      const matches = indexed.filter(p => p.jids.includes(cleanJid));
      if (matches.length === 1) {
        const hit = matches[0];
        if (hit.isSelf && !includeSelf) {
          excludedSelf.push({ query: raw, jid: hit.primaryJid });
        } else if (!seenPrimary.has(hit.primaryJid)) {
          seenPrimary.add(hit.primaryJid);
          resolved.push(hit);
        }
      } else if (matches.length === 0) {
        if (strictGroupOnly) excludedNonMembers.push(raw);
        else unresolved.push(raw);
      } else {
        ambiguous.push({ query: raw, matches: matches.map(m => ({ jid: m.primaryJid, name: m.names[0] || m.user, lid: m.lid, pn: m.pn })) });
      }
      continue;
    }

    // 2. Numeric handle (exact user ID or exact verified PN digits — never substring-guessing)
    const digitsOnly = needle.replace(/^\+/, '');
    if (/^\d{6,20}$/.test(digitsOnly)) {
      const matches = indexed.filter(p =>
        p.jids.some(j => jidUserPart(j) === digitsOnly)
      );
      if (matches.length === 1) {
        const hit = matches[0];
        if (hit.isSelf && !includeSelf) excludedSelf.push({ query: raw, jid: hit.primaryJid });
        else if (!seenPrimary.has(hit.primaryJid)) {
          seenPrimary.add(hit.primaryJid);
          resolved.push(hit);
        }
      } else if (matches.length > 1) {
        ambiguous.push({ query: raw, matches: matches.map(m => ({ jid: m.primaryJid, name: m.names[0] || m.user, lid: m.lid, pn: m.pn })) });
      } else {
        if (strictGroupOnly) excludedNonMembers.push(raw);
        else unresolved.push(raw);
      }
      continue;
    }

    // 3. Name / alias match (exact normalized match first, no guessing on duplicates)
    const normNeedle = normalizeText(needle);
    if (!normNeedle) {
      unresolved.push(raw);
      continue;
    }
    const exactMatches = indexed.filter(p => p.normalizedNames.includes(normNeedle));
    const candidatePool = exactMatches.length > 0
      ? exactMatches
      : indexed.filter(p => p.normalizedNames.some(n => n.split(' ').includes(normNeedle) && normNeedle.length >= 2));

    const eligibleMatches = includeSelf ? candidatePool : candidatePool.filter(p => !p.isSelf);
    if (eligibleMatches.length === 1) {
      const hit = eligibleMatches[0];
      if (!seenPrimary.has(hit.primaryJid)) {
        seenPrimary.add(hit.primaryJid);
        resolved.push(hit);
      }
    } else if (eligibleMatches.length > 1) {
      ambiguous.push({
        query: raw,
        matches: eligibleMatches.map(m => ({ jid: m.primaryJid, name: m.names[0] || m.user, lid: m.lid, pn: m.pn }))
      });
    } else if (candidatePool.length > 0 && candidatePool.every(p => p.isSelf)) {
      excludedSelf.push({ query: raw, jid: candidatePool[0].primaryJid });
    } else {
      unresolved.push(raw);
    }
  }

  return { resolved, ambiguous, unresolved, excludedNonMembers, excludedSelf };
}

/**
 * Evaluate explicit user instruction regarding mentions without turning
 * ordinary phrasing ("tell everyone", "the group") into automatic @all.
 */
export function parseExplicitMentionInstruction(instruction = '') {
  const raw = String(instruction || '').trim();
  if (!raw) return { forbid: false, requestAll: false, requestUncertainAll: false, reason: 'none' };

  const forbid = /\b(?:do\s*not|don'?t|never|no|without)\s+(?:tag|tags|tagging|mention|mentions|mentioning|ping|pinging|notify|notifying)\b/i.test(raw)
    || /\bno\s+@?(?:all|everyone|here)\b/i.test(raw)
    || /\bwithout\s+@?(?:all|everyone|mentions?|tags?)\b/i.test(raw);
  if (forbid) {
    return { forbid: true, requestAll: false, requestUncertainAll: false, reason: 'explicit_no_mention' };
  }

  const explicitTagAll = /(?:^|\s)@(?:all|everyone)\b/i.test(raw)
    || /\b(?:tag|mention|ping|alert|wake)\s+(?:everyone|everybody|all\s+(?:the\s+)?members|the\s+(?:entire|whole)\s+group|every\s+member)\b/i.test(raw)
    || /\buse\s+@?(?:all|everyone)\b/i.test(raw)
    || /\bnotify\s+(?:everyone|everybody|all\s+(?:the\s+)?members|the\s+(?:entire|whole)\s+group)\s*(?:now|urgently|immediately|with\s+a\s+mention|with\s+@all|directly)?\b/i.test(raw);
  if (explicitTagAll) {
    return { forbid: false, requestAll: true, requestUncertainAll: false, reason: 'explicit_mention_all' };
  }

  // Soft references to "everyone"/"the group" ("tell everyone hi", "share with the group")
  // should NOT auto-trigger @all!
  const softGroupReference = /\b(?:tell|ask|message|say\s+to|greet|update|share\s+with|let)\s+(?:everyone|everybody|the\s+group|all\s+members)\b/i.test(raw);
  return { forbid: false, requestAll: false, requestUncertainAll: false, softGroupReference, reason: softGroupReference ? 'soft_group_reference' : 'none' };
}

/**
 * Enforce WhatsApp's documented native @all eligibility rules:
 * - Only supported in group chats (@g.us)
 * - Installed Baileys/gitplog must support native `mentionAll`
 * - Groups with <= 32 members: any participant can use @all
 * - Groups with > 32 members: only admins can use @all
 */
export function evaluateMentionAllEligibility({
  chatId = '',
  isGroup = isGroupJid(chatId),
  participants = [],
  groupSize = null,
  selfIsAdmin = null,
  selfJids = [],
  nativeMentionAllSupported = true
} = {}) {
  if (!isGroup) {
    return {
      allowed: false,
      code: 'NOT_A_GROUP',
      groupSize: 0,
      threshold: MENTION_ALL_MEMBER_LIMIT,
      selfIsAdmin: false,
      nativeMentionAllSupported: Boolean(nativeMentionAllSupported),
      reason: 'Native @all is only available in WhatsApp group chats.'
    };
  }
  if (!nativeMentionAllSupported) {
    return {
      allowed: false,
      code: 'BAILEYS_UNSUPPORTED',
      groupSize: Number.isFinite(Number(groupSize)) ? Number(groupSize) : (Array.isArray(participants) ? participants.length : 0),
      threshold: MENTION_ALL_MEMBER_LIMIT,
      selfIsAdmin: Boolean(selfIsAdmin),
      nativeMentionAllSupported: false,
      reason: 'The installed WhatsApp library does not support native mentionAll metadata.'
    };
  }
  const list = Array.isArray(participants) ? participants : [];
  const effectiveSize = Math.max(
    Number.isFinite(Number(groupSize)) && Number(groupSize) > 0 ? Number(groupSize) : 0,
    list.length
  );
  if (effectiveSize === 0) {
    return {
      allowed: false,
      code: 'GROUP_METADATA_MISSING',
      groupSize: 0,
      threshold: MENTION_ALL_MEMBER_LIMIT,
      selfIsAdmin: Boolean(selfIsAdmin),
      nativeMentionAllSupported: true,
      reason: 'Group metadata is unavailable, so @all size and admin eligibility cannot be verified.'
    };
  }
  let resolvedAdmin = typeof selfIsAdmin === 'boolean' ? selfIsAdmin : null;
  if (resolvedAdmin === null && list.length > 0 && selfJids.length > 0) {
    const me = list.find(p => isSelfParticipant(p, selfJids));
    if (me) resolvedAdmin = isGroupAdminParticipant(me);
  }
  if (effectiveSize > MENTION_ALL_MEMBER_LIMIT && resolvedAdmin !== true) {
    return {
      allowed: false,
      code: resolvedAdmin === false ? 'ADMIN_REQUIRED_OVER_32' : 'ADMIN_STATUS_UNKNOWN_OVER_32',
      groupSize: effectiveSize,
      threshold: MENTION_ALL_MEMBER_LIMIT,
      selfIsAdmin: resolvedAdmin,
      nativeMentionAllSupported: true,
      reason: resolvedAdmin === false
        ? `This group has ${effectiveSize} members (over ${MENTION_ALL_MEMBER_LIMIT}); only group admins can use native @all.`
        : `This group has ${effectiveSize} members (over ${MENTION_ALL_MEMBER_LIMIT}) and EMMA's admin status could not be confirmed.`
    };
  }
  return {
    allowed: true,
    code: 'ALLOWED',
    groupSize: effectiveSize,
    threshold: MENTION_ALL_MEMBER_LIMIT,
    selfIsAdmin: resolvedAdmin,
    nativeMentionAllSupported: true,
    reason: effectiveSize <= MENTION_ALL_MEMBER_LIMIT
      ? `Native @all allowed (group size ${effectiveSize} <= ${MENTION_ALL_MEMBER_LIMIT}).`
      : `Native @all allowed (group size ${effectiveSize} > ${MENTION_ALL_MEMBER_LIMIT} and EMMA is admin).`
  };
}

const LOW_STAKES_INTENTS = new Set(['greeting', 'casual', 'banter', 'joke', 'entertainment', 'routine', 'normal', 'chatter', 'thanks', 'ack']);
const GROUP_ALERT_INTENTS = new Set(['announcement', 'urgent_announcement', 'deadline', 'schedule_change', 'emergency', 'group_alert', 'collective_instruction']);

/**
 * Dedicated Contextual Mention Decision Engine.
 * Returns one of: NONE, INDIVIDUAL, MULTIPLE, ALL, CLARIFY, UNSUPPORTED.
 * Never silently substitutes mass individual mentions when native @all is unavailable.
 */
export function decideMentions({
  chatId = '',
  isGroup = isGroupJid(chatId),
  text = '',
  userInstruction = '',
  intent = '',
  urgency = 'normal',
  importance = 'normal',
  audience = 'general',
  requestedMentions = [],
  mentionAllRequested = false,
  noMention = false,
  quotedMessageId = null,
  quotedSenderId = '',
  quotedSenderName = '',
  repliedToSelf = false,
  participants = [],
  groupSize = null,
  selfIsAdmin = null,
  selfJids = [],
  aliasesMap = null,
  nativeMentionAllSupported = true,
  allowMassIndividualFallback = false
} = {}) {
  const cleanText = String(text || '');
  const instructionInfo = parseExplicitMentionInstruction(userInstruction);
  const explicitList = (Array.isArray(requestedMentions) ? requestedMentions : (requestedMentions ? [requestedMentions] : []))
    .map(v => String(v || '').trim())
    .filter(Boolean);
  const hasAllSentinel = explicitList.some(isMentionAllSentinel) || Boolean(mentionAllRequested);
  const specificTargets = explicitList.filter(v => !isMentionAllSentinel(v));
  const normIntent = String(intent || '').trim().toLowerCase();
  const normAudience = String(audience || '').trim().toLowerCase();
  const normUrgency = String(urgency || '').trim().toLowerCase();
  const normImportance = String(importance || '').trim().toLowerCase();

  // 1. Direct messages never use group @all or participant tagging decisions.
  if (!isGroup) {
    return {
      outcome: hasAllSentinel ? MENTION_OUTCOMES.UNSUPPORTED : MENTION_OUTCOMES.NONE,
      mentions: [],
      mentionAll: false,
      wireMentions: [],
      text: cleanText,
      ambiguous: [],
      unresolved: [],
      excludedNonMembers: [],
      fallbackBlocked: hasAllSentinel,
      reason: hasAllSentinel ? 'Native @all is only available in group chats.' : 'direct_message'
    };
  }

  // 2. Explicit user "no mention" instruction always wins over automatic tagging.
  if (noMention || instructionInfo.forbid) {
    return {
      outcome: MENTION_OUTCOMES.NONE,
      mentions: [],
      mentionAll: false,
      wireMentions: [],
      text: cleanText,
      ambiguous: [],
      unresolved: [],
      excludedNonMembers: [],
      fallbackBlocked: false,
      reason: 'explicit_no_mention'
    };
  }

  // 3. Explicit or contextually warranted @all request
  const isCriticalGroupBroadcast = (
    GROUP_ALERT_INTENTS.has(normIntent)
    && normAudience === 'all'
    && (normUrgency === 'high' || normUrgency === 'urgent' || normImportance === 'high' || normImportance === 'critical')
  );
  const isLowStakes = LOW_STAKES_INTENTS.has(normIntent) && normUrgency !== 'urgent' && normUrgency !== 'high';

  const wantsAll = hasAllSentinel || instructionInfo.requestAll || (isCriticalGroupBroadcast && !isLowStakes);
  if (wantsAll && specificTargets.length === 0) {
    const eligibility = evaluateMentionAllEligibility({
      chatId,
      isGroup,
      participants,
      groupSize,
      selfIsAdmin,
      selfJids,
      nativeMentionAllSupported
    });
    if (!eligibility.allowed) {
      if (allowMassIndividualFallback && participants.length > 0) {
        const everyone = resolveParticipantCandidates(
          participants.filter(p => !isSelfParticipant(p, selfJids)).map(p => p.id || p.jid).filter(Boolean),
          participants,
          { strictGroupOnly: true, selfJids, aliasesMap }
        );
        return {
          outcome: everyone.resolved.length > 1 ? MENTION_OUTCOMES.MULTIPLE : (everyone.resolved.length === 1 ? MENTION_OUTCOMES.INDIVIDUAL : MENTION_OUTCOMES.NONE),
          mentions: everyone.resolved.map(r => r.primaryJid),
          mentionAll: false,
          wireMentions: everyone.resolved.map(r => r.primaryJid),
          text: cleanText,
          eligibility,
          ambiguous: [],
          unresolved: [],
          excludedNonMembers: [],
          fallbackBlocked: false,
          reason: 'authorized_mass_individual_fallback'
        };
      }
      return {
        outcome: MENTION_OUTCOMES.UNSUPPORTED,
        mentions: [],
        mentionAll: false,
        wireMentions: [],
        text: cleanText,
        eligibility,
        ambiguous: [],
        unresolved: [],
        excludedNonMembers: [],
        fallbackBlocked: true,
        reason: eligibility.reason
      };
    }
    // Uncertain relevance guard: only auto-@all when explicitly requested OR genuinely critical group-wide announcement.
    if (!hasAllSentinel && !instructionInfo.requestAll && !isCriticalGroupBroadcast) {
      return {
        outcome: MENTION_OUTCOMES.NONE,
        mentions: [],
        mentionAll: false,
        wireMentions: [],
        text: cleanText,
        eligibility,
        ambiguous: [],
        unresolved: [],
        excludedNonMembers: [],
        fallbackBlocked: false,
        reason: 'ordinary_group_message'
      };
    }
    const wireText = /(?:^|\s)@all\b/i.test(cleanText) ? cleanText : (cleanText.trim() ? `@all ${cleanText.trim()}` : '@all');
    return {
      outcome: MENTION_OUTCOMES.ALL,
      mentions: [],
      mentionAll: true,
      wireMentions: [],
      text: wireText,
      eligibility,
      ambiguous: [],
      unresolved: [],
      excludedNonMembers: [],
      fallbackBlocked: false,
      reason: (hasAllSentinel || instructionInfo.requestAll) ? 'explicit_mention_all' : 'critical_group_announcement'
    };
  }

  // 4. Ambiguous/uncertain @all relevance without explicit request (e.g. "announcement" with unclear audience)
  if (!wantsAll && GROUP_ALERT_INTENTS.has(normIntent) && normAudience === 'uncertain') {
    return {
      outcome: MENTION_OUTCOMES.CLARIFY,
      mentions: [],
      mentionAll: false,
      wireMentions: [],
      text: cleanText,
      ambiguous: [],
      unresolved: [],
      excludedNonMembers: [],
      fallbackBlocked: false,
      clarificationQuestion: 'Should I notify the whole group with @all, or send this as a regular message?',
      reason: 'uncertain_all_relevance'
    };
  }

  // 5. Specific participant targets (1 = INDIVIDUAL, 2+ = MULTIPLE — never escalates to @all)
  if (specificTargets.length > 0) {
    const resolvedInfo = resolveParticipantCandidates(specificTargets, participants, {
      strictGroupOnly: true,
      selfJids,
      aliasesMap
    });
    if (resolvedInfo.ambiguous.length > 0) {
      const names = resolvedInfo.ambiguous.map(a => `"${a.query}" (${a.matches.length} matches)`).join(', ');
      return {
        outcome: MENTION_OUTCOMES.CLARIFY,
        mentions: resolvedInfo.resolved.map(r => r.primaryJid),
        mentionAll: false,
        wireMentions: [],
        text: cleanText,
        ambiguous: resolvedInfo.ambiguous,
        unresolved: resolvedInfo.unresolved,
        excludedNonMembers: resolvedInfo.excludedNonMembers,
        fallbackBlocked: false,
        clarificationQuestion: `Multiple group members match ${names}. Which exact person should I mention?`,
        reason: 'ambiguous_participant_name'
      };
    }
    if (resolvedInfo.resolved.length === 0 && (resolvedInfo.unresolved.length > 0 || resolvedInfo.excludedNonMembers.length > 0)) {
      return {
        outcome: MENTION_OUTCOMES.CLARIFY,
        mentions: [],
        mentionAll: false,
        wireMentions: [],
        text: cleanText,
        ambiguous: [],
        unresolved: resolvedInfo.unresolved,
        excludedNonMembers: resolvedInfo.excludedNonMembers,
        fallbackBlocked: false,
        clarificationQuestion: resolvedInfo.excludedNonMembers.length > 0
          ? 'That person does not appear to be in this group right now. Should I send without tagging them?'
          : `I couldn't uniquely identify "${resolvedInfo.unresolved[0]}" in this group. Should I send without a mention?`,
        reason: resolvedInfo.excludedNonMembers.length > 0 ? 'target_not_in_group' : 'unresolved_participant'
      };
    }

    // If replying directly to a single quoted sender (and not mentioning anyone else), a quote is enough.
    const isSingleQuotedSender = Boolean(
      quotedMessageId
      && !repliedToSelf
      && resolvedInfo.resolved.length === 1
      && (
        (quotedSenderId && resolvedInfo.resolved[0].jids.some(j => jidUserPart(j) === jidUserPart(quotedSenderId)))
        || (quotedSenderName && resolvedInfo.resolved[0].normalizedNames.includes(normalizeText(quotedSenderName)))
      )
    );
    if (isSingleQuotedSender) {
      return {
        outcome: MENTION_OUTCOMES.NONE,
        mentions: [],
        mentionAll: false,
        wireMentions: [],
        text: cleanText,
        ambiguous: [],
        unresolved: resolvedInfo.unresolved,
        excludedNonMembers: resolvedInfo.excludedNonMembers,
        fallbackBlocked: false,
        reason: 'direct_quoted_reply_sufficient'
      };
    }

    const wireMentions = resolvedInfo.resolved.map(r => r.primaryJid);
    return {
      outcome: wireMentions.length > 1 ? MENTION_OUTCOMES.MULTIPLE : (wireMentions.length === 1 ? MENTION_OUTCOMES.INDIVIDUAL : MENTION_OUTCOMES.NONE),
      mentions: wireMentions,
      mentionAll: false,
      wireMentions,
      text: cleanText,
      ambiguous: [],
      unresolved: resolvedInfo.unresolved,
      excludedNonMembers: resolvedInfo.excludedNonMembers,
      fallbackBlocked: false,
      reason: wireMentions.length > 1 ? 'selected_multiple_participants' : (wireMentions.length === 1 ? 'directed_to_participant' : 'no_valid_targets')
    };
  }

  // 6. Default: normal group message without mentions (even if names appear in prose or soft group phrasing was used).
  return {
    outcome: MENTION_OUTCOMES.NONE,
    mentions: [],
    mentionAll: false,
    wireMentions: [],
    text: cleanText,
    ambiguous: [],
    unresolved: [],
    excludedNonMembers: [],
    fallbackBlocked: false,
    reason: isLowStakes ? 'low_stakes_normal_message' : (instructionInfo.softGroupReference ? 'inform_without_pinging' : 'no_mention_needed')
  };
}
