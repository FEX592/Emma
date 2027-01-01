import { DEFAULT_CHAT_ACCESS, normalizeActiveDays, normalizeChannelJid, normalizeGroupJid, normalizeTimeWindow, policyForConversation, resolveChatScenarioPreset, validateChatAccess } from '../server/lib/settings.mjs';
import { parseBotLaunchCommand } from './quick-actions.mjs';
import { validateMemoryWrite } from './security/execution-guard.mjs';
import { analyzePromptInjection } from './security/injection-detector.mjs';
import { INPUT_CHANNELS, defaultTrustForChannel } from './security/trust-boundary.mjs';

export function phoneNumberFromJid(jid) {
  if (typeof jid !== 'string') return null;
  const [user, domain, ...rest] = jid.trim().split('@');
  if (rest.length || !domain || !['s.whatsapp.net', 'c.us', 'hosted'].includes(domain.toLowerCase())) return null;
  const number = user.split(':')[0];
  return /^[1-9]\d{7,14}$/.test(number) ? number : null;
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && /^[^@\s]+@g\.us$/i.test(jid);
}

export function isChannelJid(jid) {
  return typeof jid === 'string' && /^[^@\s]+@newsletter$/i.test(jid);
}

export function isBroadcastJid(jid) {
  return typeof jid === 'string' && /^[^@\s]+@broadcast$/i.test(jid);
}

export function isAccessPolicyRequest(text) {
  const value = String(text || '');
  const hasActionAndDomain = /\b(?:private|allow|enable|add|remove|block|disable|grant|revoke|restrict|authorize|authorized|permission|permitted|access|manage|let|talk|text|chat|reply|respond|join|mute|unmute|tag|tags|tagged|tagging|trigger|triggers|turn\s+on|switch\s+to|set\s+up)\b/i.test(value)
    && /\b(?:group|groups|gc|channel|channels|number|contact|people|person|dm|dms|privacy|private|tools|everyone)\b/i.test(value);
  const changesPriorityOrPolicy = /\b(?:set|change|switch|update|reset|clear)\b[\s\S]{0,60}\b(?:(?:chat|chats|group|groups|channel|channels|dm|dms|reading)?\s*priorit(?:y|ies)|read\s*mode|polic(?:y|ies)|access|tagging|taggers?|non[- ]?owner\s+tools)\b/i.test(value);
  const mentionsTagOnlyRule = /\b(?:owners?[\s_-]*(?:tags?|mentions?)[\s_-]*only|only[\s_-]*owners?[\s_-]*(?:can\s+|may\s+)?(?:tag|mention)|tagged[\s_-]*only|owners?[\s_-]*only)\b/i.test(value)
    && /\b(?:chat|chats|group|groups|gc|channel|channels|dm|dms|priorit(?:y|ies)|polic(?:y|ies)|mode|tag|tags|tagged|mention|mentions|reply|respond|set|switch|change)\b/i.test(value);
  return hasActionAndDomain || changesPriorityOrPolicy || mentionsTagOnlyRule;
}

export function isOwnerChatPolicyInstruction(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 2000) return false;
  const interaction = String.raw`(?:chat|talk|message|reply|respond|contact|dm|join|tag|tags|tagged|mention|mentions|mentioned|trigger|triggers)`;
  const target = String.raw`(?:group|groups|group\s+chat|groupchat|gc|channel|channels|chat|chats|dm|dms|contact|contacts|person|people|number|everyone|anyone|here|there|this|that|@[\w.-]+|\+?\d{8,15})`;
  const givesDirection = new RegExp(String.raw`\b(?:from\s+now\s+on|going\s+forward|please|i\s+want\s+you\s+to|you\s+can|you\s+may|you\s+should|you\s+must|only|exclusively|never|don't|do\s+not|stop|avoid)\b[\s\S]{0,120}\b${interaction}\b`, 'i');
  const changesAccess = new RegExp(String.raw`\b(?:allow|permit|whitelist|block|ban|unblock|mute|unmute|restrict|limit|enable|disable|grant|revoke|authorize|permission|permitted)\b[\s\S]{0,100}\b${target}\b`, 'i');
  const changesNamedContact = /\b(?:allow|permit|whitelist|block|ban|unblock|mute|unmute|restrict|limit|grant|revoke|authorize)\s+(?:(?:this|that|the)\s+)?[A-Z][\w'-]{1,}/i;
  const directsInteraction = new RegExp(String.raw`\b${interaction}\b[\s\S]{0,80}\b(?:only|exclusively|never|don't|do\s+not|stop|avoid|to|with|in)\b`, 'i');
  const setsPolicyOrPriority = /\b(?:set|change|switch|update|reset|clear|make|keep)\b[\s\S]{0,80}\b(?:(?:chat|chats|group|groups|channel|channels|dm|dms|reading)?\s*priorit(?:y|ies)|read\s*mode|polic(?:y|ies)|access|tagging|taggers?|non[- ]?owner\s+tools|owners?[\s_-]*only|tagged[\s_-]*only|owner\s+(?:tags?|mentions?)\s+only)\b/i;
  return givesDirection.test(value)
    || changesAccess.test(value)
    || changesNamedContact.test(value)
    || directsInteraction.test(value)
    || setsPolicyOrPriority.test(value);
}

export function evaluateChatAccess({ senderNumber, chatId, text = '', ownerNumbers, policy }) {
  if (!Array.isArray(ownerNumbers) || ownerNumbers.length === 0) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'no_owners_configured' };
  }
  const normalizedPolicy = validateChatAccess(policy || DEFAULT_CHAT_ACCESS);
  const isOwner = Boolean(senderNumber && ownerNumbers.includes(senderNumber));
  const isGroup = isGroupJid(chatId);
  const isChannel = isChannelJid(chatId);
  const isBroadcast = isBroadcastJid(chatId);
  const policyChatId = normalizeGroupJid(chatId) || normalizeChannelJid(chatId) || chatId;
  if (isOwner) {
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
  if (isChannel) {
    if (normalizedPolicy.blockedChannelJids.includes(policyChatId)) return { allowed: false, isOwner: false, role: 'none', reason: 'channel_muted' };
    if (normalizedPolicy.channelPolicy === 'disabled') return { allowed: false, isOwner: false, role: 'none', reason: 'channels_disabled' };
    if (normalizedPolicy.channelPolicy === 'allowlist' && !normalizedPolicy.channelJids.includes(policyChatId)) {
      return { allowed: false, isOwner: false, role: 'none', reason: 'channel_not_allowed' };
    }
    return { allowed: true, isOwner: false, role: 'participant', reason: 'channel_allowed' };
  }
  if (isBroadcast) {
    return { allowed: false, isOwner: false, role: 'none', reason: 'broadcast_owners_only' };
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
    || /(?:^|[\s(,;:"'\[])@emma\b/i.test(value)
    || (/(?<![@\w.])\bemma\b(?!\.[a-z]{2,})/i.test(value) && !message?.meta?.mentionedOther)
    || (isOwner && (isAccessPolicyRequest(value) || isOwnerChatPolicyInstruction(value)))
  );
}

function stripQuotedPrefix(text = '') {
  const value = String(text || '');
  const multiLineMatch = value.match(/^\[Replying to [\s\S]{1,450}?\](?:\r?\n)+/i);
  if (multiLineMatch) return value.slice(multiLineMatch[0].length).trim();
  return value.replace(/^\[Replying to [^\]]+\]\s*/i, '').trim();
}

function splitCustomPolicyClauses(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const clauses = [];
  for (const line of lines) {
    if (line.startsWith('{') && line.endsWith('}')) {
      clauses.push(line);
      continue;
    }
    const semiParts = line.split(/\s*;\s*/).map(p => p.trim()).filter(Boolean);
    for (const part of semiParts) {
      if (part.startsWith('{') && part.endsWith('}')) {
        clauses.push(part);
        continue;
      }
      const sentences = part
        .split(/(?<!\d)(?<!\.(?:s|g|whatsapp|net|us|com|org|io|js|mjs|ts|py|md|txt|json))\.(?:\s+|$)(?=(?:[^"'`]*["'`][^"'`]*["'`])*[^"'`]*$)/i)
        .map(s => s.trim())
        .filter(Boolean);
      clauses.push(...sentences);
    }
  }
  return clauses;
}

function parseQuotedOrDelimitedList(raw = '') {
  const value = String(raw || '').trim().replace(/[.!?]+$/, '').trim();
  if (!value) return [];
  const quoted = [...value.matchAll(/["'`]([^"'`]{1,120})["'`]/g)].map(m => m[1].trim()).filter(Boolean);
  if (quoted.length > 0) return [...new Set(quoted)];
  return [...new Set(
    value
      .split(/\s*(?:,|\bor\b|\band\b)\s*/i)
      .map(item => item.trim().replace(/^["'`]|["'`]$/g, '').trim())
      .filter(item => item.length > 0 && item.length <= 120)
  )];
}

function extractPhoneDigitsList(raw = '') {
  const matches = String(raw || '').match(/\+?[1-9](?:[\d\s()-]{6,18}\d)/g) || [];
  const out = [];
  for (const rawMatch of matches) {
    const digits = rawMatch.replace(/\D/g, '');
    if (/^[1-9]\d{7,14}$/.test(digits)) out.push(digits);
  }
  return [...new Set(out)];
}

function compileSafeRegex(patternRaw) {
  if (!patternRaw) return null;
  const text = String(patternRaw).trim();
  if (!text || text.length > 200) return null;
  const slashMatch = text.match(/^\/(.+)\/([dgimsuvy]*)$/);
  try {
    if (slashMatch) {
      const safeFlags = slashMatch[2].replace(/[gy]/g, '');
      return new RegExp(slashMatch[1], safeFlags || 'i');
    }
    return new RegExp(text, 'i');
  } catch {
    return null;
  }
}

function normalizeMediaFilterList(input) {
  const rawList = Array.isArray(input) ? input : parseQuotedOrDelimitedList(String(input || ''));
  const out = new Set();
  for (const item of rawList) {
    const lower = String(item || '').trim().toLowerCase();
    if (!lower) continue;
    if (['voice', 'voice_note', 'voice note', 'voicenote', 'audio', 'ptt'].includes(lower)) out.add('audio');
    else if (['image', 'images', 'photo', 'photos', 'pic', 'pics', 'picture', 'pictures'].includes(lower)) out.add('image');
    else if (['video', 'videos', 'clip', 'clips'].includes(lower)) out.add('video');
    else if (['sticker', 'stickers'].includes(lower)) out.add('sticker');
    else if (['document', 'documents', 'doc', 'docs', 'pdf', 'pdfs', 'file', 'files'].includes(lower)) out.add('document');
    else if (['all', 'any', 'media'].includes(lower)) out.add('all');
  }
  return out;
}

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function getZonedClockParts(nowMs = Date.now(), timezone = 'UTC') {
  const safeTz = (() => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: timezone || 'UTC' });
      return timezone || 'UTC';
    } catch {
      return 'UTC';
    }
  })();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const weekdayRaw = String(map.weekday || '').toLowerCase().slice(0, 3);
  const hour = Number(map.hour) === 24 ? 0 : Number(map.hour || 0);
  const minute = Number(map.minute || 0);
  return {
    day: DAY_KEYS.includes(weekdayRaw) ? weekdayRaw : DAY_KEYS[new Date(nowMs).getUTCDay()],
    minutes: hour * 60 + minute
  };
}

function parseHHMMToMinutes(hhmm) {
  const m = String(hhmm || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinTimeWindow(windowSpec, nowMs = Date.now()) {
  if (!windowSpec || typeof windowSpec !== 'object') return false;
  const startMin = parseHHMMToMinutes(windowSpec.start);
  const endMin = parseHHMMToMinutes(windowSpec.end);
  if (startMin === null || endMin === null) return false;
  if (startMin === endMin) return true;
  const { minutes } = getZonedClockParts(nowMs, windowSpec.timezone || 'UTC');
  if (startMin < endMin) return minutes >= startMin && minutes < endMin;
  return minutes >= startMin || minutes < endMin;
}

export function isWithinActiveDays(days, nowMs = Date.now(), timezone = 'UTC') {
  if (!Array.isArray(days) || days.length === 0) return true;
  const { day } = getZonedClockParts(nowMs, timezone || 'UTC');
  return days.includes(day);
}

function safeNormalizeTimeWindow(input, fallbackTz = null) {
  try {
    const parsed = normalizeTimeWindow(input, 'timeWindow');
    if (!parsed) return null;
    if (fallbackTz && (!parsed.timezone || parsed.timezone === 'UTC') && (typeof input === 'string' || !input?.timezone)) {
      try {
        Intl.DateTimeFormat(undefined, { timeZone: fallbackTz });
        return { ...parsed, timezone: fallbackTz };
      } catch {}
    }
    return parsed;
  } catch {
    return null;
  }
}

function safeNormalizeActiveDays(input) {
  try {
    return normalizeActiveDays(input, 'activeDays') || null;
  } catch {
    return null;
  }
}

function parseSampleRateValue(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const pct = text.match(/^(\d+(?:\.\d+)?)\s*%$/);
  if (pct) {
    const n = Number(pct[1]);
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n / 100 : null;
  }
  const num = Number(text);
  if (!Number.isFinite(num) || num < 0) return null;
  if (num <= 1) return num;
  if (num <= 100) return num / 100;
  return null;
}

function parseDurationMsValue(raw, defaultUnit = 'ms') {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return defaultUnit === 's' ? Math.round(raw * 1000) : Math.round(raw);
  }
  const text = String(raw ?? '').trim().toLowerCase();
  const match = text.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?$/);
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2] || defaultUnit;
  if (!Number.isFinite(n) || n < 0) return null;
  if (unit === 'ms') return Math.round(n);
  if (unit.startsWith('s')) return Math.round(n * 1000);
  if (unit.startsWith('m')) return Math.round(n * 60_000);
  if (unit.startsWith('h')) return Math.round(n * 3_600_000);
  return null;
}

const VALID_REPLY_MODES = new Set(['normal', 'react_only', 'quiet', 'muted']);
const VALID_VOICE_MODES = new Set(['auto', 'text', 'voice', 'prefer_voice']);
const VALID_QUOTE_MODES = new Set(['auto', 'always', 'never']);
const VALID_JP_LEVELS = new Set(['auto', 'none', 'subtle', 'natural', 'heavy']);
const VALID_MAX_REPLY_LENGTHS = new Set(['short', 'normal', 'detailed']);

function normalizeVoiceModeValue(raw) {
  const low = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (VALID_VOICE_MODES.has(low)) return low;
  if (['voice_only', 'always_voice', 'audio', 'ptt'].includes(low)) return 'voice';
  if (['text_only', 'no_voice', 'never_voice'].includes(low)) return 'text';
  if (['voice_first', 'mostly_voice', 'prefer_audio'].includes(low)) return 'prefer_voice';
  return null;
}

function normalizeReplyModeValue(raw) {
  const low = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (VALID_REPLY_MODES.has(low)) return low;
  if (['react', 'emoji_only', 'reactions_only'].includes(low)) return 'react_only';
  if (['silent', 'mute', 'off', 'disabled'].includes(low)) return 'muted';
  if (['low_noise', 'minimal'].includes(low)) return 'quiet';
  return null;
}

function parseSingleCustomPolicyText(text = '') {
  const state = {
    muted: null,
    groupsDisabled: null,
    dmsDisabled: null,
    ownersOnly: null,
    readMode: null,
    taggerMode: null,
    replyMode: null,
    voiceMode: null,
    quoteMode: null,
    ambientSampleRate: null,
    minAmbientIntervalMs: null,
    cooldownMs: null,
    maxRepliesPerHour: null,
    quietHours: null,
    activeHours: null,
    activeDays: null,
    timezone: null,
    scenario: null,
    tone: null,
    style: null,
    emotionHint: null,
    japaneseLevel: null,
    maxReplyLength: null,
    ignoreForwarded: null,
    ignoreRepliesToOthers: null,
    questionsOnly: null,
    blockMediaOnly: null,
    blockedMedia: new Set(),
    ignoreLinks: null,
    requireLinks: null,
    ignoreEvents: null,
    blockedEventTypes: new Set(),
    requirePrefixes: [],
    requiredKeywords: [],
    blockedKeywords: [],
    allowedNumbers: [],
    blockedNumbers: [],
    minLength: null,
    maxLength: null,
    matchRegexes: [],
    ignoreRegexes: [],
    instructions: [],
    matchedClauses: []
  };
  const clauses = splitCustomPolicyClauses(text);
  for (const clause of clauses) {
    if (clause.startsWith('{') && clause.endsWith('}')) {
      try {
        const obj = JSON.parse(clause);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          if (typeof (obj.muted ?? obj.silence ?? obj.silent) === 'boolean') state.muted = Boolean(obj.muted ?? obj.silence ?? obj.silent);
          if (typeof (obj.groupsDisabled ?? obj.disableGroups ?? obj.no_groups) === 'boolean') state.groupsDisabled = Boolean(obj.groupsDisabled ?? obj.disableGroups ?? obj.no_groups);
          if (typeof (obj.dmsDisabled ?? obj.disableDms ?? obj.no_dms) === 'boolean') state.dmsDisabled = Boolean(obj.dmsDisabled ?? obj.disableDms ?? obj.no_dms);
          if (typeof (obj.ownersOnly ?? obj.owners_only) === 'boolean') state.ownersOnly = Boolean(obj.ownersOnly ?? obj.owners_only);
          if (typeof (obj.questionsOnly ?? obj.questions_only) === 'boolean') state.questionsOnly = Boolean(obj.questionsOnly ?? obj.questions_only);
          if (typeof (obj.blockMediaOnly ?? obj.textOnly ?? obj.text_only ?? obj.ignore_media_only) === 'boolean') {
            state.blockMediaOnly = Boolean(obj.blockMediaOnly ?? obj.textOnly ?? obj.text_only ?? obj.ignore_media_only);
          }
          if (typeof (obj.ignoreLinks ?? obj.ignore_links ?? obj.no_links) === 'boolean') state.ignoreLinks = Boolean(obj.ignoreLinks ?? obj.ignore_links ?? obj.no_links);
          if (typeof (obj.requireLinks ?? obj.require_links) === 'boolean') state.requireLinks = Boolean(obj.requireLinks ?? obj.require_links);
          if (typeof (obj.ignoreEvents ?? obj.ignore_events) === 'boolean') state.ignoreEvents = Boolean(obj.ignoreEvents ?? obj.ignore_events);
          const rm = String(obj.mode ?? obj.groupReadMode ?? obj.readMode ?? '').trim().toLowerCase();
          if (['tagged_only', 'adaptive', 'continuous', 'random'].includes(rm)) state.readMode = rm;
          const tm = String(obj.taggerMode ?? obj.groupTaggerMode ?? '').trim().toLowerCase();
          if (['anyone', 'owners_only', 'allowlist'].includes(tm)) state.taggerMode = tm;
          for (const m of normalizeMediaFilterList(obj.blockMedia ?? obj.ignoreMedia ?? obj.ignore_media ?? obj.block_media)) state.blockedMedia.add(m);
          const prefixes = obj.requirePrefix ?? obj.require_prefix ?? obj.prefix;
          if (typeof prefixes === 'string' && prefixes.trim()) state.requirePrefixes.push(prefixes.trim());
          else if (Array.isArray(prefixes)) state.requirePrefixes.push(...prefixes.map(p => String(p || '').trim()).filter(Boolean));
          const reqKw = obj.requireKeywords ?? obj.require_keywords ?? obj.allowKeywords;
          if (reqKw) state.requiredKeywords.push(...(Array.isArray(reqKw) ? reqKw.map(String) : parseQuotedOrDelimitedList(String(reqKw))));
          const blkKw = obj.blockKeywords ?? obj.block_keywords ?? obj.ignoreKeywords;
          if (blkKw) state.blockedKeywords.push(...(Array.isArray(blkKw) ? blkKw.map(String) : parseQuotedOrDelimitedList(String(blkKw))));
          const allowNums = obj.allowNumbers ?? obj.allow_numbers ?? obj.allowSenders;
          if (allowNums) state.allowedNumbers.push(...extractPhoneDigitsList(Array.isArray(allowNums) ? allowNums.join(',') : String(allowNums)));
          const blkNums = obj.blockNumbers ?? obj.block_numbers ?? obj.ignoreNumbers ?? obj.blockSenders;
          if (blkNums) state.blockedNumbers.push(...extractPhoneDigitsList(Array.isArray(blkNums) ? blkNums.join(',') : String(blkNums)));
          const minL = Number(obj.minLength ?? obj.min_length);
          if (Number.isInteger(minL) && minL > 0) state.minLength = minL;
          const maxL = Number(obj.maxLength ?? obj.max_length);
          if (Number.isInteger(maxL) && maxL > 0) state.maxLength = maxL;
          const mr = compileSafeRegex(obj.matchRegex ?? obj.match_regex);
          if (mr) state.matchRegexes.push(mr);
          const ir = compileSafeRegex(obj.ignoreRegex ?? obj.ignore_regex);
          if (ir) state.ignoreRegexes.push(ir);
          const blkEv = obj.blockEvents ?? obj.ignoreEventTypes ?? obj.block_events;
          if (blkEv) {
            for (const ev of (Array.isArray(blkEv) ? blkEv : parseQuotedOrDelimitedList(String(blkEv)))) {
              if (String(ev || '').trim()) state.blockedEventTypes.add(String(ev).trim().toLowerCase());
            }
          }
          if (typeof obj.timezone === 'string' && obj.timezone.trim()) state.timezone = obj.timezone.trim();
          const qh = safeNormalizeTimeWindow(obj.quietHours ?? obj.quiet_hours, state.timezone);
          if (qh) state.quietHours = qh;
          const ah = safeNormalizeTimeWindow(obj.activeHours ?? obj.active_hours, state.timezone);
          if (ah) state.activeHours = ah;
          const ad = safeNormalizeActiveDays(obj.activeDays ?? obj.active_days);
          if (ad) state.activeDays = ad;
          const cdMs = obj.cooldownMs ?? obj.cooldown_ms;
          if (cdMs !== undefined) { const d = parseDurationMsValue(cdMs, 'ms'); if (d !== null) state.cooldownMs = d; }
          const cdSec = obj.cooldownSeconds ?? obj.cooldown_sec ?? obj.cooldown_seconds;
          if (cdSec !== undefined) { const d = parseDurationMsValue(cdSec, 's'); if (d !== null) state.cooldownMs = d; }
          const mrph = Number(obj.maxRepliesPerHour ?? obj.max_replies_per_hour);
          if (Number.isInteger(mrph) && mrph >= 1 && mrph <= 500) state.maxRepliesPerHour = mrph;
          const sr = obj.ambientSampleRate ?? obj.sampleRate ?? obj.sample_rate;
          if (sr !== undefined) { const parsedSr = parseSampleRateValue(sr); if (parsedSr !== null) state.ambientSampleRate = parsedSr; }
          const minInt = obj.minAmbientIntervalMs ?? obj.min_ambient_interval_ms ?? obj.minIntervalMs;
          if (minInt !== undefined) { const d = parseDurationMsValue(minInt, 'ms'); if (d !== null) state.minAmbientIntervalMs = d; }
          const rmMode = normalizeReplyModeValue(obj.replyMode ?? obj.reply_mode);
          if (rmMode) state.replyMode = rmMode;
          const vMode = normalizeVoiceModeValue(obj.voiceMode ?? obj.voice_mode ?? obj.voice ?? obj.delivery);
          if (vMode) state.voiceMode = vMode;
          const qMode = String(obj.quoteMode ?? obj.quote_mode ?? '').trim().toLowerCase();
          if (VALID_QUOTE_MODES.has(qMode)) state.quoteMode = qMode;
          const jpLvl = String(obj.japaneseLevel ?? obj.japanese_level ?? obj.japanese ?? '').trim().toLowerCase();
          if (VALID_JP_LEVELS.has(jpLvl)) state.japaneseLevel = jpLvl;
          const mLen = String(obj.maxReplyLength ?? obj.max_reply_length ?? '').trim().toLowerCase();
          if (VALID_MAX_REPLY_LENGTHS.has(mLen)) state.maxReplyLength = mLen;
          if (typeof obj.scenario === 'string' && obj.scenario.trim()) state.scenario = obj.scenario.trim().toLowerCase().replace(/[\s-]+/g, '_');
          if (typeof obj.tone === 'string' && obj.tone.trim()) state.tone = obj.tone.trim().slice(0, 160);
          if (typeof obj.style === 'string' && obj.style.trim()) state.style = obj.style.trim().slice(0, 160);
          if (typeof (obj.emotionHint ?? obj.emotion_hint ?? obj.emotion) === 'string' && String(obj.emotionHint ?? obj.emotion_hint ?? obj.emotion).trim()) {
            state.emotionHint = String(obj.emotionHint ?? obj.emotion_hint ?? obj.emotion).trim().slice(0, 120);
          }
          if (typeof (obj.ignoreForwarded ?? obj.ignore_forwarded) === 'boolean') state.ignoreForwarded = Boolean(obj.ignoreForwarded ?? obj.ignore_forwarded);
          if (typeof (obj.ignoreRepliesToOthers ?? obj.ignore_replies_to_others) === 'boolean') state.ignoreRepliesToOthers = Boolean(obj.ignoreRepliesToOthers ?? obj.ignore_replies_to_others);
          if (typeof obj.instructions === 'string' && obj.instructions.trim()) state.instructions.push(obj.instructions.trim().slice(0, 600));
          state.matchedClauses.push(clause);
          continue;
        }
      } catch {}
    }

    const kv = clause.match(/^([a-z_][a-z0-9_]{1,40})\s*[:=]\s*(.+)$/i);
    if (kv) {
      const k = kv[1].trim().toLowerCase();
      const v = kv[2].trim();
      const lowerV = v.toLowerCase();
      if (['mode', 'read_mode', 'group_read_mode', 'groupreadmode'].includes(k) && ['tagged_only', 'adaptive', 'continuous', 'random'].includes(lowerV)) {
        state.readMode = lowerV; state.matchedClauses.push(clause); continue;
      }
      if (['tagger_mode', 'grouptaggermode', 'taggers'].includes(k) && ['anyone', 'owners_only', 'allowlist'].includes(lowerV)) {
        state.taggerMode = lowerV; state.matchedClauses.push(clause); continue;
      }
      if (['muted', 'silence', 'silent'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.muted = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['owners_only', 'ownersonly'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.ownersOnly = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['questions_only', 'questionsonly'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.questionsOnly = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['text_only', 'textonly', 'ignore_media_only'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.blockMediaOnly = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['ignore_links', 'nolinks', 'no_links'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.ignoreLinks = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['require_links', 'requirelinks'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.requireLinks = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['ignore_events', 'ignoreevents', 'no_events'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.ignoreEvents = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['prefix', 'require_prefix', 'requireprefix'].includes(k)) {
        const cleanP = v.replace(/^["'`]|["'`]$/g, '').trim();
        if (cleanP) { state.requirePrefixes.push(cleanP); state.matchedClauses.push(clause); continue; }
      }
      if (['require_keywords', 'requirekeywords', 'allow_keywords'].includes(k)) {
        state.requiredKeywords.push(...parseQuotedOrDelimitedList(v)); state.matchedClauses.push(clause); continue;
      }
      if (['block_keywords', 'blockkeywords', 'ignore_keywords'].includes(k)) {
        state.blockedKeywords.push(...parseQuotedOrDelimitedList(v)); state.matchedClauses.push(clause); continue;
      }
      if (['block_media', 'ignore_media', 'ignoremedia'].includes(k)) {
        for (const m of normalizeMediaFilterList(v)) state.blockedMedia.add(m);
        state.matchedClauses.push(clause); continue;
      }
      if (['allow_numbers', 'allow_senders'].includes(k)) {
        state.allowedNumbers.push(...extractPhoneDigitsList(v)); state.matchedClauses.push(clause); continue;
      }
      if (['block_numbers', 'ignore_numbers', 'block_senders'].includes(k)) {
        state.blockedNumbers.push(...extractPhoneDigitsList(v)); state.matchedClauses.push(clause); continue;
      }
      if (['min_length', 'minlength'].includes(k) && /^\d+$/.test(v)) {
        state.minLength = Number(v); state.matchedClauses.push(clause); continue;
      }
      if (['max_length', 'maxlength'].includes(k) && /^\d+$/.test(v)) {
        state.maxLength = Number(v); state.matchedClauses.push(clause); continue;
      }
      if (['match_regex', 'matchregex'].includes(k)) {
        const mr = compileSafeRegex(v);
        if (mr) { state.matchRegexes.push(mr); state.matchedClauses.push(clause); continue; }
      }
      if (['ignore_regex', 'ignoreregex'].includes(k)) {
        const ir = compileSafeRegex(v);
        if (ir) { state.ignoreRegexes.push(ir); state.matchedClauses.push(clause); continue; }
      }
      if (['timezone', 'tz'].includes(k)) {
        try {
          Intl.DateTimeFormat(undefined, { timeZone: v });
          state.timezone = v;
          state.matchedClauses.push(clause);
          continue;
        } catch {}
      }
      if (['quiet_hours', 'quiethours'].includes(k)) {
        const qh = safeNormalizeTimeWindow(v, state.timezone);
        if (qh) { state.quietHours = qh; state.matchedClauses.push(clause); continue; }
      }
      if (['active_hours', 'activehours'].includes(k)) {
        const ah = safeNormalizeTimeWindow(v, state.timezone);
        if (ah) { state.activeHours = ah; state.matchedClauses.push(clause); continue; }
      }
      if (['active_days', 'activedays', 'days'].includes(k)) {
        const ad = safeNormalizeActiveDays(v);
        if (ad) { state.activeDays = ad; state.matchedClauses.push(clause); continue; }
      }
      if (['cooldown_ms', 'cooldownms'].includes(k)) {
        const d = parseDurationMsValue(v, 'ms');
        if (d !== null) { state.cooldownMs = d; state.matchedClauses.push(clause); continue; }
      }
      if (['cooldown', 'cooldown_sec', 'cooldown_seconds'].includes(k)) {
        const d = parseDurationMsValue(v, 's');
        if (d !== null) { state.cooldownMs = d; state.matchedClauses.push(clause); continue; }
      }
      if (['max_replies_per_hour', 'maxrepliesperhour', 'rate_limit'].includes(k) && /^\d+$/.test(v)) {
        const n = Number(v);
        if (n >= 1 && n <= 500) { state.maxRepliesPerHour = n; state.matchedClauses.push(clause); continue; }
      }
      if (['sample_rate', 'samplerate', 'ambient_sample_rate'].includes(k)) {
        const sr = parseSampleRateValue(v);
        if (sr !== null) { state.ambientSampleRate = sr; state.matchedClauses.push(clause); continue; }
      }
      if (['min_interval_sec', 'min_interval_seconds'].includes(k)) {
        const d = parseDurationMsValue(v, 's');
        if (d !== null) { state.minAmbientIntervalMs = d; state.matchedClauses.push(clause); continue; }
      }
      if (['min_interval_ms', 'min_ambient_interval_ms'].includes(k)) {
        const d = parseDurationMsValue(v, 'ms');
        if (d !== null) { state.minAmbientIntervalMs = d; state.matchedClauses.push(clause); continue; }
      }
      if (['reply_mode', 'replymode'].includes(k)) {
        const rmMode = normalizeReplyModeValue(v);
        if (rmMode) { state.replyMode = rmMode; state.matchedClauses.push(clause); continue; }
      }
      if (['voice_mode', 'voicemode', 'voice', 'delivery'].includes(k)) {
        const vMode = normalizeVoiceModeValue(v);
        if (vMode) { state.voiceMode = vMode; state.matchedClauses.push(clause); continue; }
      }
      if (['quote_mode', 'quotemode'].includes(k) && VALID_QUOTE_MODES.has(lowerV)) {
        state.quoteMode = lowerV; state.matchedClauses.push(clause); continue;
      }
      if (['japanese', 'japanese_level', 'japaneselevel', 'jp_level'].includes(k) && VALID_JP_LEVELS.has(lowerV)) {
        state.japaneseLevel = lowerV; state.matchedClauses.push(clause); continue;
      }
      if (['max_reply_length', 'maxreplylength', 'reply_length'].includes(k) && VALID_MAX_REPLY_LENGTHS.has(lowerV)) {
        state.maxReplyLength = lowerV; state.matchedClauses.push(clause); continue;
      }
      if (['scenario', 'preset'].includes(k)) {
        state.scenario = lowerV.replace(/[\s-]+/g, '_'); state.matchedClauses.push(clause); continue;
      }
      if (['tone'].includes(k) && v) {
        state.tone = v.replace(/^["'`]|["'`]$/g, '').slice(0, 160); state.matchedClauses.push(clause); continue;
      }
      if (['style'].includes(k) && v) {
        state.style = v.replace(/^["'`]|["'`]$/g, '').slice(0, 160); state.matchedClauses.push(clause); continue;
      }
      if (['emotion', 'emotion_hint', 'emotionhint'].includes(k) && v) {
        state.emotionHint = v.replace(/^["'`]|["'`]$/g, '').slice(0, 120); state.matchedClauses.push(clause); continue;
      }
      if (['ignore_forwarded', 'ignoreforwarded', 'no_forwarded'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.ignoreForwarded = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
      if (['ignore_replies_to_others', 'ignorerepliestoothers'].includes(k) && ['true', 'false', 'yes', 'no'].includes(lowerV)) {
        state.ignoreRepliesToOthers = ['true', 'yes'].includes(lowerV); state.matchedClauses.push(clause); continue;
      }
    }

    let matched = false;
    const hasConditionalException = /\b(?:unless|until|except)\b/i.test(clause);
    if (!hasConditionalException && /\b(?:mute\s+(?:this\s+)?(?:chat|group|dm|channel)|silence\s+(?:this\s+)?(?:chat|group|dm)|(?:never|do\s+not|don't)\s+reply(?:\s+(?:here|in\s+this\s+(?:chat|group|dm)))?(?:\s+to\s+(?:anyone|everyone|messages))?(?:\s+at\s+all)?(?=\s*$|\s*[,;.]|\s+(?:and|so)\b)|ignore\s+all\s+messages(?:\s+(?:here|in\s+this\s+(?:chat|group|dm)))?|disable\s+(?:all\s+)?replies)\b/i.test(clause)) {
      state.muted = true; matched = true;
    } else if (/\b(?:unmute|enable\s+replies|allow\s+replies)\b/i.test(clause)) {
      state.muted = false; matched = true;
    }

    if (!hasConditionalException && /\b(?:no\s+groups?|never\s+reply\s+in\s+groups?|(?:do\s+not|don't)\s+reply\s+in\s+groups?|ignore\s+(?:all\s+)?group\s+messages|disable\s+groups?)\b/i.test(clause)) {
      state.groupsDisabled = true; matched = true;
    } else if (/\b(?:allow\s+groups?|enable\s+groups?|reply\s+in\s+groups?)\b/i.test(clause)) {
      state.groupsDisabled = false; matched = true;
    }

    if (!hasConditionalException && /\b(?:no\s+dms?|never\s+reply\s+(?:in|to)\s+dms?|(?:do\s+not|don't)\s+reply\s+(?:in|to)\s+dms?|ignore\s+(?:all\s+)?dms?|disable\s+dms?)\b/i.test(clause)) {
      state.dmsDisabled = true; matched = true;
    } else if (/\b(?:allow\s+dms?|enable\s+dms?)\b/i.test(clause)) {
      state.dmsDisabled = false; matched = true;
    }

    if (/\b(?:owners?[\s_-]*only|only\s+(?:reply|respond|answer)\s+to\s+(?:the\s+)?owners?|ignore\s+non[- ]?owners?|never\s+reply\s+to\s+non[- ]?owners?|(?:do\s+not|don't)\s+reply\s+to\s+(?:non[- ]?owners?|guests?|strangers?)|only\s+allow\s+owners?)\b/i.test(clause)) {
      state.ownersOnly = true; matched = true;
    } else if (/\b(?:allow\s+(?:everyone|all\s+members|non[- ]?owners?)|reply\s+to\s+everyone)\b/i.test(clause)) {
      state.ownersOnly = false; matched = true;
    }

    if (/\b(?:tagged[\s_-]*only|(?:only\s+(?:reply|respond|answer)|(?:reply|respond|answer)\s+only)\s+(?:when|if)\s+(?:(?:the|an)\s+owners?\s+|i\s+|you\s+are\s+|you're\s+|emma\s+is\s+|someone\s+)?(?:tag|tags|tagged|mention|mentions|mentioned)|only\s+(?:when|if)\s+(?:tagged|mentioned)|(?:do\s+not|don't|never)\s+(?:reply|respond)\s+unless\s+(?:(?:you|emma|i|someone|(?:the|an)\s+owners?)\s+(?:am|are|is)?\s*)?(?:tag|tags|tagged|mention|mentions|mentioned)|must\s+(?:tag|mention)\s+(?:me|emma|you)|ignore\s+untagged(?:\s+messages)?|only\s+(?:the\s+)?owners?\s+(?:can\s+|may\s+)?(?:tags?|mentions?)|(?:the\s+|an\s+)?owners?\s+(?:tags?|mentions?)\s+only|(?:tags?|mentions?)\s+(?:by|from)\s+(?:the\s+)?owners?\s+only)\b/i.test(clause)) {
      state.readMode = 'tagged_only';
      if (/\b(?:(?:only\s+(?:(?:reply|respond|answer)\s+)?|(?:reply|respond|answer)\s+only\s+)(?:when|if)\s+(?:(?:the|an)\s+)?owners?\s+(?:tags?|mentions?)|only\s+(?:the\s+)?owners?\s+(?:can\s+|may\s+)?(?:tags?|mentions?)|(?:the\s+|an\s+)?owners?\s+(?:tags?|mentions?)\s+only|(?:tags?|mentions?)\s+(?:by|from)\s+(?:the\s+)?owners?\s+only|unless\s+(?:the|an)?\s*owners?\s+(?:tags?|mentions?))\b/i.test(clause)) {
        state.taggerMode = 'owners_only';
      }
      matched = true;
    } else if (/\b(?:reply\s+without\s+tags?|(?:don't|do\s+not)\s+require\s+tags?|mode\s+continuous|mode\s+adaptive|respond\s+to\s+all\s+messages)\b/i.test(clause)) {
      state.readMode = /\bcontinuous\b/i.test(clause) ? 'continuous' : 'adaptive';
      matched = true;
    }

    if (/\b(?:(?:only\s+(?:reply|respond|answer)|(?:reply|respond|answer)\s+only)\s+(?:to\s+)?(?:direct\s+)?questions?|questions?\s+only|ignore\s+non[- ]?questions?)\b/i.test(clause)) {
      state.questionsOnly = true; matched = true;
    }

    if (/\b(?:ignore\s+media[- ]?only|no\s+media[- ]?only|only\s+(?:reply|respond)\s+to\s+text|text\s+only|no\s+media|ignore\s+(?:all\s+)?media)\b/i.test(clause)) {
      state.blockMediaOnly = true;
      if (/\b(?:no\s+media\b(?!-)|ignore\s+(?:all\s+)?media\b(?!-))/i.test(clause)) state.blockedMedia.add('all');
      matched = true;
    }
    if (/\b(?:(?:ignore|block|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,60}|\bno\s+)(?:voice\s*notes?|audio|ptt)\b/i.test(clause)) {
      state.blockedMedia.add('audio'); matched = true;
    }
    if (/\b(?:(?:ignore|block|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,60}|\bno\s+)(?:stickers?)\b/i.test(clause)) {
      state.blockedMedia.add('sticker'); matched = true;
    }
    if (/\b(?:(?:ignore|block|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,60}|\bno\s+)(?:images?|pics?|pictures?|photos?)\b/i.test(clause)) {
      state.blockedMedia.add('image'); matched = true;
    }
    if (/\b(?:(?:ignore|block|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,60}|\bno\s+)(?:videos?|clips?)\b/i.test(clause)) {
      state.blockedMedia.add('video'); matched = true;
    }
    if (/\b(?:(?:ignore|block|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,60}|\bno\s+)(?:documents?|docs?|pdfs?|files?)\b/i.test(clause)) {
      state.blockedMedia.add('document'); matched = true;
    }

    if (/\b(?:(?:ignore|block|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,45}|\bno\s+)(?:links?|urls?|websites?)\b/i.test(clause)) {
      state.ignoreLinks = true; matched = true;
    } else if (/\bonly\s+(?:reply|respond)\s+(?:to\s+)?(?:messages?\s+(?:with|containing)\s+)?(?:links?|urls?)\b/i.test(clause)) {
      state.requireLinks = true; matched = true;
    }

    if (/\b(?:(?:ignore|disable|mute|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,45}|\bno\s+)(?:(?:whatsapp|group)\s+)?events?\b/i.test(clause)) {
      if (/\bjoin\s+events?\b/i.test(clause)) state.blockedEventTypes.add('join');
      else if (/\bcall\s+events?\b/i.test(clause)) state.blockedEventTypes.add('call');
      else if (/\breaction\s+events?\b/i.test(clause)) state.blockedEventTypes.add('reaction');
      else state.ignoreEvents = true;
      matched = true;
    }
    if (/\b(?:(?:don't|do\s+not|never)\s+welcome|no\s+welcome\s+messages?|ignore\s+group\s+joins?)\b/i.test(clause)) {
      state.blockedEventTypes.add('join'); matched = true;
    }
    if (/\b(?:(?:ignore|skip|(?:don't|do\s+not|never)\s+(?:reply|respond)(?:\s+to)?)\b[^.!;\n]{0,35}|\bno\s+)(?:calls?|call\s+events?)\b/i.test(clause)) {
      state.blockedEventTypes.add('call'); matched = true;
    }

    const prefixMatch = clause.match(/\b(?:only\s+(?:reply|respond)\s+(?:to\s+)?(?:messages?|commands?)\s+starting\s+with|must\s+start\s+with|require\s+prefix)\s+["'`]?([^\s"'`,;.]+)["'`]?/i);
    if (prefixMatch?.[1]) {
      state.requirePrefixes.push(prefixMatch[1].trim());
      matched = true;
    }

    const blkNumMatch = clause.match(/\b(?:ignore|block|(?:do\s+not|don't|never)\s+(?:reply|respond)\s+to)\b[^.!;\n]*\+?([1-9][\d\s()-]{6,18}\d)/i);
    if (blkNumMatch && extractPhoneDigitsList(clause).length > 0) {
      state.blockedNumbers.push(...extractPhoneDigitsList(clause));
      matched = true;
    }
    const allowNumMatch = clause.match(/\bonly\s+(?:reply|respond|allow)\b[^.!;\n]*\+?([1-9][\d\s()-]{6,18}\d)/i);
    if (allowNumMatch && !blkNumMatch && extractPhoneDigitsList(clause).length > 0) {
      state.allowedNumbers.push(...extractPhoneDigitsList(clause));
      matched = true;
    }

    const nonKeywordNoun = /^(?:links?|urls?|websites?|media|text|voice\s*notes?|audio|ptt|stickers?|images?|pics?|pictures?|photos?|videos?|clips?|documents?|docs?|pdfs?|files?|events?)$/i;
    const reqKwMatch = clause.match(/\b(?:only\s+(?:reply|respond|answer)\s+(?:when|if)\s+(?:a\s+|the\s+)?messages?\s+(?:contain|contains|include|includes|mention|mentions|match|matches)|only\s+(?:reply|respond)\s+to\s+messages?\s+(?:containing|including|with|about|mentioning))\s+(.+)$/i);
    if (reqKwMatch?.[1]) {
      const kws = parseQuotedOrDelimitedList(reqKwMatch[1]).filter(k => !nonKeywordNoun.test(k));
      if (kws.length > 0) {
        state.requiredKeywords.push(...kws);
        matched = true;
      }
    }

    const blkKwMatch = clause.match(/\b(?:ignore|skip|block|(?:do\s+not|don't|never)\s+(?:reply|respond)(?:\s+to)?)\s+(?:any\s+)?messages?\s+(?:containing|including|with|about|matching)\s+(.+)$/i);
    if (blkKwMatch?.[1]) {
      const kws = parseQuotedOrDelimitedList(blkKwMatch[1]).filter(k => !nonKeywordNoun.test(k));
      if (kws.length > 0) {
        state.blockedKeywords.push(...kws);
        matched = true;
      }
    }

    const minLenMatch = clause.match(/\b(?:ignore\s+messages?\s+(?:under|shorter\s+than)|min(?:imum)?\s+length(?:\s+is)?)\s+(\d+)/i);
    if (minLenMatch) {
      state.minLength = Number(minLenMatch[1]);
      matched = true;
    }
    const maxLenMatch = clause.match(/\b(?:ignore\s+messages?\s+(?:over|longer\s+than)|max(?:imum)?\s+length(?:\s+is)?)\s+(\d+)/i);
    if (maxLenMatch) {
      state.maxLength = Number(maxLenMatch[1]);
      matched = true;
    }

    const quietFromMatch = clause.match(/\bquiet(?:\s+hours)?\s+(?:from\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:to|-|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+([A-Za-z_/+:-]{2,64}))?/i);
    if (quietFromMatch) {
      const qh = safeNormalizeTimeWindow({ start: quietFromMatch[1], end: quietFromMatch[2], timezone: quietFromMatch[3] || state.timezone || 'UTC' }, state.timezone);
      if (qh) { state.quietHours = qh; matched = true; }
    }
    const activeFromMatch = clause.match(/\bonly\s+(?:reply|respond|active|chat)\s+(?:between|from)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:and|to|-|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+([A-Za-z_/+:-]{2,64}))?/i);
    if (activeFromMatch) {
      const ah = safeNormalizeTimeWindow({ start: activeFromMatch[1], end: activeFromMatch[2], timezone: activeFromMatch[3] || state.timezone || 'UTC' }, state.timezone);
      if (ah) { state.activeHours = ah; matched = true; }
    }
    if (/\bweekdays?\s+only\b/i.test(clause)) { state.activeDays = ['mon', 'tue', 'wed', 'thu', 'fri']; matched = true; }
    else if (/\bweekends?\s+only\b/i.test(clause)) { state.activeDays = ['sat', 'sun']; matched = true; }

    if (/\b(?:always\s+reply\s+(?:in|with)\s+voice|voice\s+only|always\s+use\s+voice\s+notes?)\b/i.test(clause)) {
      state.voiceMode = 'voice'; matched = true;
    } else if (/\b(?:prefer\s+voice(?:\s+notes?)?|voice\s+first|mostly\s+voice)\b/i.test(clause)) {
      state.voiceMode = 'prefer_voice'; matched = true;
    } else if (/\b(?:no\s+voice\s+(?:notes?|replies)|never\s+(?:send|reply\s+(?:in|with))\s+voice(?:\s+notes?)?|text\s+replies?\s+only)\b/i.test(clause)) {
      state.voiceMode = 'text'; matched = true;
    }

    if (/\b(?:react(?:ions?)?\s+only|only\s+react(?:\s+with\s+emojis?)?|emoji\s+reactions?\s+only)\b/i.test(clause)) {
      state.replyMode = 'react_only'; matched = true;
    }

    if (/\b(?:ignore|skip|block|(?:do\s+not|don't|never)\s+(?:reply|respond)(?:\s+to)?)\s+forwarded(?:\s+messages?)?\b/i.test(clause)) {
      state.ignoreForwarded = true; matched = true;
    }
    if (/\b(?:ignore|skip|block|(?:do\s+not|don't|never)\s+(?:reply|respond)(?:\s+to)?)\s+replies\s+to\s+others\b/i.test(clause)) {
      state.ignoreRepliesToOthers = true; matched = true;
    }

    if (matched) state.matchedClauses.push(clause);
    else if (clause) state.instructions.push(clause);
  }
  return state;
}

export function buildEffectiveChatConfig({ chatSettings = null, customRules = null } = {}) {
  const override = chatSettings?.activeChatOverride && typeof chatSettings.activeChatOverride === 'object'
    ? chatSettings.activeChatOverride
    : {};
  const preset = customRules?.scenario ? resolveChatScenarioPreset(customRules.scenario)?.settings || {} : {};
  const base = { ...preset, ...override };
  const pick = (ruleVal, baseVal, fallback = null) => (ruleVal !== null && ruleVal !== undefined ? ruleVal : (baseVal !== undefined ? baseVal : fallback));
  const replyMode = pick(customRules?.replyMode, base.replyMode, 'normal');
  const voiceMode = pick(customRules?.voiceMode, base.voiceMode, 'auto');
  const quoteMode = pick(customRules?.quoteMode, base.quoteMode, 'auto');
  const timezone = customRules?.timezone || base.quietHours?.timezone || base.activeHours?.timezone || 'UTC';
  const rawQuiet = pick(customRules?.quietHours, base.quietHours, null);
  const rawActive = pick(customRules?.activeHours, base.activeHours, null);
  const quietHours = rawQuiet ? { ...rawQuiet, timezone: rawQuiet.timezone || timezone } : null;
  const activeHours = rawActive ? { ...rawActive, timezone: rawActive.timezone || timezone } : null;
  const activeDays = pick(customRules?.activeDays, base.activeDays, null);
  const instructions = [
    ...(typeof base.instructions === 'string' && base.instructions.trim() ? [base.instructions.trim()] : []),
    ...(Array.isArray(customRules?.instructions) ? customRules.instructions : [])
  ];
  return {
    scenario: pick(customRules?.scenario, base.scenario, null),
    replyMode,
    reactOnly: replyMode === 'react_only',
    voiceMode,
    quoteMode,
    ambientSampleRate: pick(customRules?.ambientSampleRate, base.ambientSampleRate, null),
    minAmbientIntervalMs: pick(customRules?.minAmbientIntervalMs, base.minAmbientIntervalMs, null),
    cooldownMs: pick(customRules?.cooldownMs, base.cooldownMs, null),
    maxRepliesPerHour: pick(customRules?.maxRepliesPerHour, base.maxRepliesPerHour, null),
    quietHours,
    activeHours,
    activeDays,
    timezone,
    tone: pick(customRules?.tone, base.tone, null),
    style: pick(customRules?.style, base.style, null),
    emotionHint: pick(customRules?.emotionHint, base.emotionHint, null),
    japaneseLevel: pick(customRules?.japaneseLevel, base.japaneseLevel, 'auto'),
    maxReplyLength: pick(customRules?.maxReplyLength, base.maxReplyLength, 'normal'),
    instructions: [...new Set(instructions)].slice(0, 12)
  };
}

export function parseCustomChatPolicies({ globalPolicy = '', chatPolicy = '' } = {}) {
  const globalState = parseSingleCustomPolicyText(globalPolicy);
  const chatState = parseSingleCustomPolicyText(chatPolicy);
  const pick = (g, c) => (c !== null && c !== undefined ? c : g);
  const blockedMedia = new Set([...globalState.blockedMedia, ...chatState.blockedMedia]);
  const blockedEventTypes = new Set([...globalState.blockedEventTypes, ...chatState.blockedEventTypes]);
  const ignoreLinks = pick(globalState.ignoreLinks, chatState.ignoreLinks) === true;
  let requireLinks = pick(globalState.requireLinks, chatState.requireLinks) === true;
  if (chatState.ignoreLinks === true && chatState.requireLinks !== true) requireLinks = false;
  let effectiveIgnoreLinks = ignoreLinks;
  if (chatState.requireLinks === true && chatState.ignoreLinks !== true) effectiveIgnoreLinks = false;
  const timezone = pick(globalState.timezone, chatState.timezone);
  const rawQuiet = pick(globalState.quietHours, chatState.quietHours);
  const rawActive = pick(globalState.activeHours, chatState.activeHours);
  const quietHours = rawQuiet ? { ...rawQuiet, timezone: rawQuiet.timezone && rawQuiet.timezone !== 'UTC' ? rawQuiet.timezone : (timezone || rawQuiet.timezone || 'UTC') } : null;
  const activeHours = rawActive ? { ...rawActive, timezone: rawActive.timezone && rawActive.timezone !== 'UTC' ? rawActive.timezone : (timezone || rawActive.timezone || 'UTC') } : null;
  return {
    muted: pick(globalState.muted, chatState.muted) === true,
    groupsDisabled: pick(globalState.groupsDisabled, chatState.groupsDisabled) === true,
    dmsDisabled: pick(globalState.dmsDisabled, chatState.dmsDisabled) === true,
    ownersOnly: pick(globalState.ownersOnly, chatState.ownersOnly) === true,
    readMode: pick(globalState.readMode, chatState.readMode),
    taggerMode: pick(globalState.taggerMode, chatState.taggerMode),
    replyMode: pick(globalState.replyMode, chatState.replyMode),
    voiceMode: pick(globalState.voiceMode, chatState.voiceMode),
    quoteMode: pick(globalState.quoteMode, chatState.quoteMode),
    ambientSampleRate: pick(globalState.ambientSampleRate, chatState.ambientSampleRate),
    minAmbientIntervalMs: pick(globalState.minAmbientIntervalMs, chatState.minAmbientIntervalMs),
    cooldownMs: pick(globalState.cooldownMs, chatState.cooldownMs),
    maxRepliesPerHour: pick(globalState.maxRepliesPerHour, chatState.maxRepliesPerHour),
    quietHours,
    activeHours,
    activeDays: pick(globalState.activeDays, chatState.activeDays),
    timezone,
    scenario: pick(globalState.scenario, chatState.scenario),
    tone: pick(globalState.tone, chatState.tone),
    style: pick(globalState.style, chatState.style),
    emotionHint: pick(globalState.emotionHint, chatState.emotionHint),
    japaneseLevel: pick(globalState.japaneseLevel, chatState.japaneseLevel),
    maxReplyLength: pick(globalState.maxReplyLength, chatState.maxReplyLength),
    ignoreForwarded: pick(globalState.ignoreForwarded, chatState.ignoreForwarded) === true,
    ignoreRepliesToOthers: pick(globalState.ignoreRepliesToOthers, chatState.ignoreRepliesToOthers) === true,
    questionsOnly: pick(globalState.questionsOnly, chatState.questionsOnly) === true,
    blockMediaOnly: pick(globalState.blockMediaOnly, chatState.blockMediaOnly) === true,
    blockedMedia,
    ignoreLinks: effectiveIgnoreLinks,
    requireLinks,
    ignoreEvents: pick(globalState.ignoreEvents, chatState.ignoreEvents) === true,
    blockedEventTypes,
    requirePrefixes: [...new Set([...globalState.requirePrefixes, ...chatState.requirePrefixes])],
    requiredKeywords: [...new Set([...globalState.requiredKeywords, ...chatState.requiredKeywords])],
    blockedKeywords: [...new Set([...globalState.blockedKeywords, ...chatState.blockedKeywords])],
    allowedNumbers: [...new Set([...globalState.allowedNumbers, ...chatState.allowedNumbers])],
    blockedNumbers: [...new Set([...globalState.blockedNumbers, ...chatState.blockedNumbers])],
    minLength: pick(globalState.minLength, chatState.minLength),
    maxLength: pick(globalState.maxLength, chatState.maxLength),
    matchRegexes: [...globalState.matchRegexes, ...chatState.matchRegexes],
    ignoreRegexes: [...globalState.ignoreRegexes, ...chatState.ignoreRegexes],
    instructions: [...new Set([...globalState.instructions, ...chatState.instructions])],
    hasGatingRules: globalState.matchedClauses.length > 0 || chatState.matchedClauses.length > 0
  };
}

function isLikelyQuestion(text = '') {
  const clean = stripQuotedPrefix(text).replace(/@[A-Za-z0-9_.-]+/g, '').trim();
  if (!clean) return false;
  if (clean.includes('?')) return true;
  return /^(?:who|what|when|where|why|how|which|whose|whom|can|could|would|will|shall|should|may|might|do|does|did|is|are|am|was|were|have|has|had|pls|please|help|explain|tell\s+me)\b/i.test(clean);
}

export function evaluateInboundChatPolicy({
  message = null,
  event = null,
  text = null,
  senderNumber = null,
  chatId = '',
  ownerNumbers = null,
  policy = null,
  chatSettings: preResolvedChatSettings = null,
  chatPriority = null,
  isTagged: explicitIsTagged = null,
  isOwner: explicitIsOwner = null,
  mediaKind = null,
  isVoiceNote = null,
  isMediaOnly = null,
  mentionedOther = null,
  isGroup: explicitIsGroup = null,
  nowMs = Date.now()
} = {}) {
  const isGroup = explicitIsGroup !== null ? Boolean(explicitIsGroup) : isGroupJid(chatId);
  const isChannel = isChannelJid(chatId);
  const isBroadcast = isBroadcastJid(chatId);
  const rawText = String(text ?? message?.text ?? event?.summary ?? event?.event ?? '');
  const cleanBody = stripQuotedPrefix(rawText);
  const hasOwnerConfig = Array.isArray(ownerNumbers);
  const chatSettings = preResolvedChatSettings || policyForConversation(policy || DEFAULT_CHAT_ACCESS, chatId);

  let auth;
  if (hasOwnerConfig) {
    auth = evaluateChatAccess({
      senderNumber,
      chatId,
      text: rawText,
      ownerNumbers,
      policy
    });
    if (!auth.allowed) {
      return {
        allowed: false,
        filtered: true,
        source: 'access',
        reason: auth.reason,
        isOwner: auth.isOwner,
        isGroup,
        isChannel,
        isBroadcast,
        isTagged: false,
        priority: isGroup ? 'ambient_adaptive' : (isChannel ? 'channel' : 'direct_dm'),
        chatSettings,
        auth
      };
    }
  } else {
    const isOwner = Boolean(explicitIsOwner);
    auth = { allowed: true, isOwner, role: isOwner ? 'owner' : 'participant', reason: isOwner ? 'owner' : 'assumed_allowed' };
  }

  const isOwner = Boolean(auth.isOwner);
  const ownerPolicyInstruction = Boolean(isOwner && !event && isOwnerChatPolicyInstruction(rawText));

  if (chatPriority?.priority === 'muted' && !ownerPolicyInstruction) {
    return {
      allowed: true,
      filtered: true,
      source: 'chat_priority',
      reason: 'muted_chat',
      isOwner,
      isGroup,
      isChannel,
      isBroadcast,
      isTagged: false,
      priority: 'muted_chat',
      chatSettings,
      auth
    };
  }

  const customRules = parseCustomChatPolicies({
    globalPolicy: chatSettings?.customPolicies?.global || '',
    chatPolicy: chatSettings?.customPolicies?.chat || ''
  });
  const effectiveChatConfig = buildEffectiveChatConfig({ chatSettings, customRules });

  const taggerPolicy = customRules.taggerMode
    ? { mode: customRules.taggerMode, numbers: chatSettings?.groupTagging?.numbers || [] }
    : (chatSettings?.groupTagging || { mode: 'anyone', numbers: [] });
  const rawIsTagged = explicitIsTagged !== null
    ? Boolean(explicitIsTagged)
    : (isGroup && isDirectGroupTag({ message, text: rawText, isOwner }));
  const canTriggerByTag = isOwner
    || taggerPolicy.mode === 'anyone'
    || (taggerPolicy.mode === 'allowlist' && Boolean(senderNumber) && taggerPolicy.numbers.includes(senderNumber));
  const isTagged = rawIsTagged && canTriggerByTag;

  const baseReadMode = chatSettings?.groupReadMode || 'adaptive';
  const effectiveReadMode = customRules.readMode || baseReadMode;
  const priority = event
    ? 'whatsapp_event'
    : (isChannel
        ? 'channel'
        : (!isGroup
            ? 'direct_dm'
            : isTagged
              ? 'tagged_group'
              : chatPriority?.priority === 'muted'
                ? 'muted_chat'
                : (effectiveReadMode === 'random' ? 'ambient_random' : 'ambient_adaptive')));

  if (ownerPolicyInstruction) {
    return {
      allowed: true,
      filtered: false,
      source: 'policy_ok',
      reason: 'owner_policy_instruction',
      isOwner,
      isGroup,
      isChannel,
      isBroadcast,
      isTagged,
      priority,
      chatSettings,
      customRules,
      effectiveChatConfig,
      auth,
      ownerPolicyInstruction: true
    };
  }

  // Deterministic custom policy gating (global + per-chat + scenario overrides)
  if (customRules.muted || effectiveChatConfig.replyMode === 'muted') {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_muted', isOwner, isGroup, isChannel, isBroadcast, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (effectiveChatConfig.activeDays && !isWithinActiveDays(effectiveChatConfig.activeDays, nowMs, effectiveChatConfig.timezone)) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_inactive_day', isOwner, isGroup, isChannel, isBroadcast, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (effectiveChatConfig.activeHours && !isWithinTimeWindow(effectiveChatConfig.activeHours, nowMs)) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_outside_active_hours', isOwner, isGroup, isChannel, isBroadcast, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (effectiveChatConfig.quietHours && isWithinTimeWindow(effectiveChatConfig.quietHours, nowMs)) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_quiet_hours', isOwner, isGroup, isChannel, isBroadcast, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (isGroup && customRules.groupsDisabled) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_groups_disabled', isOwner, isGroup, isChannel, isBroadcast, isTagged, priority, chatSettings, customRules, auth };
  }
  if (!isGroup && !isChannel && !isBroadcast && customRules.dmsDisabled) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_dms_disabled', isOwner, isGroup, isChannel, isBroadcast, isTagged, priority, chatSettings, customRules, auth };
  }
  if (customRules.ownersOnly && !isOwner) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_owners_only', isOwner, isGroup, isTagged, priority, chatSettings, customRules, auth };
  }
  if (senderNumber && customRules.blockedNumbers.includes(senderNumber)) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_sender_blocked', isOwner, isGroup, isTagged, priority, chatSettings, customRules, auth };
  }
  if (customRules.allowedNumbers.length > 0 && !isOwner && (!senderNumber || !customRules.allowedNumbers.includes(senderNumber))) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_sender_not_allowed', isOwner, isGroup, isTagged, priority, chatSettings, customRules, auth };
  }

  // Event-specific custom & read-mode filtering
  if (event) {
    if (customRules.ignoreEvents) {
      return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_events_ignored', isOwner, isGroup, isTagged: false, priority, chatSettings, customRules, auth };
    }
    const evName = String(event.event || '').toLowerCase();
    const evAction = String(event.action || '').toLowerCase();
    const isJoinEvent = evName === 'group-participants.update' && evAction === 'add';
    const isCallEvent = evName === 'call';
    const isReactionEvent = evName === 'messages.reaction';
    if (
      (customRules.blockedEventTypes.has('join') && isJoinEvent)
      || (customRules.blockedEventTypes.has('call') && isCallEvent)
      || (customRules.blockedEventTypes.has('reaction') && isReactionEvent)
      || customRules.blockedEventTypes.has(evName)
    ) {
      return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_event_filtered', isOwner, isGroup, isTagged: false, priority, chatSettings, customRules, auth };
    }
    if (isGroup && effectiveReadMode === 'tagged_only') {
      const taggedReason = customRules.readMode === 'tagged_only' && baseReadMode !== 'tagged_only'
        ? 'custom_policy_tagged_only'
        : 'event_tagged_only';
      return { allowed: true, filtered: true, source: customRules.readMode === 'tagged_only' ? 'custom_policy' : 'read_mode', reason: taggedReason, isOwner, isGroup, isTagged: false, priority, chatSettings, customRules, auth };
    }
    return { allowed: true, filtered: false, source: 'policy_ok', reason: 'policy_ok', isOwner, isGroup, isTagged: false, priority, chatSettings, customRules, auth, ownerPolicyInstruction: false };
  }

  // Standard or custom tagged_only read mode for group messages
  if (isGroup && !isTagged && effectiveReadMode === 'tagged_only') {
    const fromCustom = customRules.readMode === 'tagged_only' && baseReadMode !== 'tagged_only';
    return {
      allowed: true,
      filtered: true,
      source: fromCustom ? 'custom_policy' : 'read_mode',
      reason: fromCustom ? 'custom_policy_tagged_only' : 'ambient_tagged_only',
      isOwner,
      isGroup,
      isTagged: false,
      priority,
      chatSettings,
      customRules,
      auth
    };
  }

  // Media, link, prefix, keyword, regex, length, and question filtering from custom policies
  const resolvedMediaKind = mediaKind ?? message?.meta?.mediaKind ?? null;
  const resolvedVoice = Boolean(isVoiceNote ?? message?.meta?.isVoiceNote);
  const resolvedMediaOnly = Boolean(isMediaOnly ?? ((message?.meta?.isMediaOnly || !cleanBody) && resolvedMediaKind));
  const resolvedMentionedOther = Boolean(mentionedOther ?? message?.meta?.mentionedOther);
  const resolvedIsForwarded = Boolean(message?.meta?.isForwarded || message?.meta?.forwardingScore > 0);
  const resolvedRepliedToOther = Boolean(message?.meta?.quotedMessageId && !message?.meta?.repliedToSelf);

  if (customRules.ignoreForwarded && resolvedIsForwarded) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_forwarded_blocked', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (customRules.ignoreRepliesToOthers && resolvedRepliedToOther) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_reply_to_other_blocked', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }

  if (customRules.blockMediaOnly && resolvedMediaOnly) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_media_only_blocked', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (customRules.blockedMedia.size > 0 && resolvedMediaKind) {
    const normalizedKind = String(resolvedMediaKind).toLowerCase();
    if (customRules.blockedMedia.has('all') || customRules.blockedMedia.has(normalizedKind) || (resolvedVoice && customRules.blockedMedia.has('audio'))) {
      return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_media_filtered', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
    }
  }

  const hasUrl = /\b(?:https?:\/\/|www\.)\S+/i.test(cleanBody);
  if (customRules.ignoreLinks && hasUrl) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_links_blocked', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (customRules.requireLinks && !hasUrl) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_links_required', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }

  if (customRules.minLength !== null && cleanBody.length < customRules.minLength) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_length_filtered', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if (customRules.maxLength !== null && cleanBody.length > customRules.maxLength) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_length_filtered', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }

  if (customRules.requirePrefixes.length > 0 && !customRules.requirePrefixes.some(p => cleanBody.startsWith(p))) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_prefix_mismatch', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }

  const lowerBody = cleanBody.toLowerCase();
  if (customRules.blockedKeywords.some(kw => lowerBody.includes(kw.toLowerCase())) || customRules.ignoreRegexes.some(rx => rx.test(cleanBody))) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_keyword_blocked', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }
  if ((customRules.requiredKeywords.length > 0 && !customRules.requiredKeywords.some(kw => lowerBody.includes(kw.toLowerCase())))
    || (customRules.matchRegexes.length > 0 && !customRules.matchRegexes.some(rx => rx.test(cleanBody)))) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_keyword_missing', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }

  if (customRules.questionsOnly && !isLikelyQuestion(cleanBody)) {
    return { allowed: true, filtered: true, source: 'custom_policy', reason: 'custom_policy_questions_only', isOwner, isGroup, isTagged, priority, chatSettings, customRules, effectiveChatConfig, auth };
  }

  return {
    allowed: true,
    filtered: false,
    source: 'policy_ok',
    reason: 'policy_ok',
    isOwner,
    isGroup,
    isChannel,
    isBroadcast,
    isTagged,
    effectiveReadMode,
    resolvedMediaOnly,
    resolvedMentionedOther,
    priority,
    chatSettings,
    customRules,
    effectiveChatConfig,
    auth,
    ownerPolicyInstruction: false
  };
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
  const rawContacts = Array.isArray(meta.mentionedContacts) ? meta.mentionedContacts.slice(0, 20) : [];
  const mentionedContacts = rawContacts
    .filter(c => c && typeof c === 'object')
    .map(c => ({
      name: typeof c.name === 'string' ? c.name.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '',
      jid: c.originalJid || c.jid || null,
      pnJid: c.pnJid || null,
      lidJid: c.lidJid || null,
      phoneNumber: c.phoneNumber || null,
      idType: c.idType || null,
      status: c.status || (c.phoneNumber ? 'resolved' : 'unresolved'),
      isHosted: Boolean(c.isHosted),
      isDeviceSpecific: Boolean(c.isDeviceSpecific)
    }));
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
    viewOnceUnavailable: Boolean(meta.viewOnceUnavailable),
    quotedMessageId: meta.quotedMessageId || null,
    mentionedSelf: Boolean(meta.mentionedSelf),
    mentionedOther: Boolean(meta.mentionedOther),
    mentionedAll: Boolean(meta.mentionedAll),
    mentionedJids: Array.isArray(meta.mentionedJids) ? meta.mentionedJids.slice(0, 30) : [],
    mentionedContacts,
    rawRemoteJid: meta.rawRemoteJid || null,
    rawParticipant: meta.rawParticipant || null,
    senderIdentity: meta.senderIdentity || null,
    chatIdentity: meta.chatIdentity || null,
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
    this.replyHistoryByChat = new Map();
  }

  noteReplySent(chatId) {
    if (!chatId) return;
    const nowMs = this.now();
    const prev = this.groupActivity.get(chatId) || { lastAmbientCheckAt: 0, skippedSinceCheck: 0 };
    this.groupActivity.set(chatId, { ...prev, lastAmbientCheckAt: nowMs, skippedSinceCheck: 0 });
    const cutoff = nowMs - 3_600_000;
    const list = (this.replyHistoryByChat.get(chatId) || []).filter(ts => ts >= cutoff);
    list.push(nowMs);
    this.replyHistoryByChat.set(chatId, list);
  }

  checkRateLimits(chatId, effectiveChatConfig = null) {
    if (!chatId || !effectiveChatConfig) return { limited: false, reason: null };
    const nowMs = this.now();
    const cutoff = nowMs - 3_600_000;
    const history = (this.replyHistoryByChat.get(chatId) || []).filter(ts => ts >= cutoff);
    if (history.length !== (this.replyHistoryByChat.get(chatId) || []).length) {
      this.replyHistoryByChat.set(chatId, history);
    }
    if (effectiveChatConfig.cooldownMs !== null && effectiveChatConfig.cooldownMs !== undefined && effectiveChatConfig.cooldownMs > 0 && history.length > 0) {
      const lastTs = history[history.length - 1];
      if (nowMs - lastTs < effectiveChatConfig.cooldownMs) {
        return { limited: true, reason: 'custom_policy_cooldown' };
      }
    }
    if (effectiveChatConfig.maxRepliesPerHour !== null && effectiveChatConfig.maxRepliesPerHour !== undefined && effectiveChatConfig.maxRepliesPerHour > 0) {
      if (history.length >= effectiveChatConfig.maxRepliesPerHour) {
        return { limited: true, reason: 'custom_policy_rate_limit' };
      }
    }
    return { limited: false, reason: null };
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

  shouldSampleAmbientGroup(chatId, { isMediaOnly = false, mentionedOther = false, groupReadMode = 'adaptive', ambientSampleRate = null, minAmbientIntervalMs = null } = {}) {
    if (groupReadMode === 'adaptive' || groupReadMode === 'continuous') {
      return { shouldCheck: true, reason: groupReadMode === 'adaptive' ? 'ambient_adaptive' : 'ambient_continuous' };
    }
    if (isMediaOnly) return { shouldCheck: false, reason: 'ambient_media_only' };
    if (mentionedOther) return { shouldCheck: false, reason: 'ambient_mentioned_other' };
    if (groupReadMode === 'tagged_only') return { shouldCheck: false, reason: 'ambient_tagged_only' };

    const effectiveSampleRate = (ambientSampleRate !== null && ambientSampleRate !== undefined && Number.isFinite(Number(ambientSampleRate)))
      ? Math.max(0, Math.min(1, Number(ambientSampleRate)))
      : this.ambientSampleRate;
    const effectiveMinIntervalMs = (minAmbientIntervalMs !== null && minAmbientIntervalMs !== undefined && Number.isFinite(Number(minAmbientIntervalMs)))
      ? Math.max(0, Number(minAmbientIntervalMs))
      : this.minAmbientIntervalMs;

    const currentTime = this.now();
    const prev = this.groupActivity.get(chatId) || { lastAmbientCheckAt: 0, skippedSinceCheck: 0 };
    if (prev.lastAmbientCheckAt > 0 && currentTime - prev.lastAmbientCheckAt < effectiveMinIntervalMs) {
      this.groupActivity.set(chatId, { ...prev, skippedSinceCheck: prev.skippedSinceCheck + 1 });
      return { shouldCheck: false, reason: 'ambient_cooldown' };
    }

    const roll = this.random();
    if (roll >= effectiveSampleRate) {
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
    const chatPriorityRecord = store?.getChatPriority?.(chatId) || null;
    const policyDecision = evaluateInboundChatPolicy({
      message,
      text: message?.text || '',
      senderNumber,
      chatId,
      ownerNumbers,
      policy,
      chatPriority: chatPriorityRecord,
      nowMs: this.now()
    });

    if (!policyDecision.allowed) {
      this.appLogger?.route?.('Inbound blocked by access policy', { chat: chatId, sender: senderName || senderNumber, reason: policyDecision.reason });
      return { engage: false, allowed: false, filteredByPolicy: true, policySource: policyDecision.source, isGroup: policyDecision.isGroup, auth: policyDecision.auth, reason: policyDecision.reason };
    }

    if (policyDecision.filtered) {
      this.appLogger?.route?.('Inbound filtered by chat policy before reaching model', {
        chat: chatId,
        sender: senderName || senderNumber,
        source: policyDecision.source,
        reason: policyDecision.reason
      });
      return {
        engage: false,
        allowed: true,
        filteredByPolicy: true,
        policySource: policyDecision.source,
        isGroup: policyDecision.isGroup,
        isTagged: policyDecision.isTagged,
        priority: policyDecision.priority,
        auth: policyDecision.auth,
        reason: policyDecision.reason
      };
    }

    const launch = parseBotLaunchCommand(message?.text || '', agent?.workspace || null);
    if (launch?.matched) {
      const { isGroup, isTagged, priority, auth } = policyDecision;
      this.appLogger?.route?.('Dispatching configured quick action without model screening', { chat: chatId, command: launch.command, actorRole: auth.role });
      return {
        engage: true,
        allowed: true,
        isGroup,
        isTagged,
        priority,
        auth,
        directQuickAction: { command: launch.command, params: launch.params },
        screening: { shouldReply: false, isTask: true, ack: '', decision: 'direct_quick_action' },
        actionIntent: { decision: 'direct_quick_action', needsAction: true, quietAction: false, reason: 'configured_quick_action_command' },
        reason: 'configured_quick_action_command'
      };
    }

    const { isGroup, isTagged, priority, chatSettings, effectiveChatConfig, auth, effectiveReadMode, ownerPolicyInstruction } = policyDecision;
    const isMediaOnly = policyDecision.resolvedMediaOnly;

    if (!ownerPolicyInstruction) {
      const rateLimit = this.checkRateLimits(chatId, effectiveChatConfig);
      if (rateLimit.limited) {
        this.appLogger?.route?.('Inbound throttled by per-chat rate limit before reaching model', {
          chat: chatId,
          sender: senderName || senderNumber,
          reason: rateLimit.reason
        });
        return {
          engage: false,
          allowed: true,
          filteredByPolicy: true,
          policySource: 'custom_policy',
          isGroup,
          isTagged,
          priority,
          auth,
          effectiveChatConfig,
          reason: rateLimit.reason
        };
      }
    }

    if (isGroup && message?.meta?.viewOnceUnavailable) {
      this.appLogger?.route?.('Skipped unavailable view-once group stub before screening', { chat: chatId, sender: senderName || senderNumber });
      return { engage: false, allowed: true, isGroup, isTagged: false, priority, auth, reason: 'view_once_unavailable' };
    }

    // Random ambient group sampling also runs BEFORE touching the model or missing-model diagnostic.
    if (priority === 'ambient_random') {
      const sample = this.shouldSampleAmbientGroup(chatId, {
        isMediaOnly,
        mentionedOther: policyDecision.resolvedMentionedOther,
        groupReadMode: effectiveReadMode,
        ambientSampleRate: effectiveChatConfig?.ambientSampleRate,
        minAmbientIntervalMs: effectiveChatConfig?.minAmbientIntervalMs
      });
      if (!sample.shouldCheck) {
        this.appLogger?.route?.('Group message buffered unread by mode rule', { chat: chatId, mode: effectiveReadMode, reason: sample.reason });
        return { engage: false, allowed: true, filteredByPolicy: true, policySource: 'read_mode', isGroup, isTagged: false, priority, auth, reason: sample.reason };
      }
    }

    if (!hasModel) {
      onMissingModel?.();
      this.appLogger?.warn?.('ROUTE', 'Model missing — skipped inbound screening', { chat: chatId });
      return { engage: false, allowed: true, missingModel: true, isGroup, isTagged, priority, auth, reason: 'provider_not_configured' };
    }

    const priorEntries = Array.isArray(transcript)
      ? transcript.filter(entry => !msgId || entry?.messageId !== msgId)
      : [];
    const lastPrior = priorEntries.length ? priorEntries[priorEntries.length - 1] : null;
    const lastMessageWasSelf = Boolean(lastPrior && (lastPrior.role === 'assistant' || lastPrior.senderId === 'emma'));
    const repliedToSelf = Boolean(message?.meta?.repliedToSelf);

    const resolvedInboundMessageEvent = inboundMessageEvent || describeInboundMessageEvent(message, isGroup);
    const recentWhatsAppEvents = compactWhatsAppEvents(store, chatId, 6);

    const inboundChannel = isGroup ? INPUT_CHANNELS.WHATSAPP_GROUP : INPUT_CHANNELS.WHATSAPP_DM;
    const inboundTextForScan = [
      String(transcriptContent || ''),
      message?.meta?.quotedText ? `\n[quoted]: ${message.meta.quotedText}` : ''
    ].join('');
    const inboundInjection = analyzePromptInjection(inboundTextForScan, {
      channel: inboundChannel,
      trustLevel: defaultTrustForChannel(inboundChannel, {
        actorRole: auth.isOwner ? 'owner' : 'external',
        isOwner: auth.isOwner,
        isQuoted: Boolean(message?.meta?.quotedMessageId)
      }),
      source: `whatsapp:${chatId}`,
      isDirectUserTurn: true
    });
    if (inboundInjection.severity === 'high' || inboundInjection.severity === 'critical') {
      this.appLogger?.warn?.('High-risk prompt injection signal detected in inbound message', {
        chat: chatId,
        severity: inboundInjection.severity,
        categories: inboundInjection.categories
      });
    }
    const screeningActorId = `whatsapp:${senderNumber || message?.senderJid || chatId}`;
    let screeningStructuredMemory = null;
    try {
      if (typeof store?.structuredMemoryContext === 'function') {
        screeningStructuredMemory = store.structuredMemoryContext({
          actorId: screeningActorId,
          conversationId: chatId,
          goal: message?.text || '',
          maxChars: 3200,
          episodeLimit: 4,
          adaptiveLessonLimit: 4,
          fallbackRecentEpisodes: true
        });
      } else if (typeof store?.memoryContext === 'function') {
        screeningStructuredMemory = {
          memories: store.memoryContext({ actorId: screeningActorId, conversationId: chatId, goal: message?.text || '', maxChars: 3200 }) || [],
          episodes: typeof store?.searchEpisodes === 'function' ? (store.searchEpisodes(screeningActorId, message?.text || '', 4) || []) : [],
          linkedPeople: typeof store?.listMemoryPersonLinks === 'function' ? store.listMemoryPersonLinks(screeningActorId, chatId).map(l => l.label).filter(Boolean) : []
        };
      }
    } catch {}
    let screening = typeof agent?.screenInboundMessage === 'function'
      ? await agent.screenInboundMessage({
          actorId: screeningActorId,
          text: message?.text || '',
          transcriptContent,
          chatId,
          isGroup,
          senderName,
          senderNumber,
          isOwner: auth.isOwner,
          chatSettings,
          effectiveChatConfig,
          messageId: msgId || '',
          participants,
          transcript,
          chatPriority: chatPriorityRecord,
          mayStartAgentTask: true,
          isTagged,
          priority,
          quotedMessageId: message?.meta?.quotedMessageId || null,
          quotedText: message?.meta?.quotedText || '',
          repliedToSelf,
          lastMessageWasSelf,
          inboundEvent: resolvedInboundMessageEvent,
          recentWhatsAppEvents,
          injectionDetection: inboundInjection,
          ...(screeningStructuredMemory ? {
            memories: screeningStructuredMemory.memories,
            episodes: screeningStructuredMemory.episodes,
            linkedPeople: screeningStructuredMemory.linkedPeople,
            structuredMemory: screeningStructuredMemory
          } : {}),
          rawRemoteJid: message?.meta?.rawRemoteJid || null,
          rawParticipant: message?.meta?.rawParticipant || null,
          senderIdentity: message?.meta?.senderIdentity || null,
          chatIdentity: message?.meta?.chatIdentity || null,
          mentionedSelf: Boolean(message?.meta?.mentionedSelf),
          mentionedOther: Boolean(message?.meta?.mentionedOther),
          mentionedAll: Boolean(message?.meta?.mentionedAll),
          mentionedJids: Array.isArray(message?.meta?.mentionedJids) ? message.meta.mentionedJids.slice(0, 30) : [],
          mentionedContacts: resolvedInboundMessageEvent?.mentionedContacts || []
        })
      : {
          shouldReply: true,
          decision: 'engage',
          reason: 'direct_processing',
          isTask: false,
          reply: '',
          injectionDetection: inboundInjection
        };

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
        const noteCheck = validateMemoryWrite({
          key: String(screening.memoryNote.key).slice(0, 80),
          content: noteContent,
          kind: trustedDurableNote ? noteKind : 'fact',
          scope: noteScope,
          importance: trustedDurableNote && Number.isInteger(screening.memoryNote.importance) ? screening.memoryNote.importance : 1,
          pinned: false,
          actorRole: auth.isOwner ? 'owner' : 'external',
          source: 'screening_untrusted',
          store,
          actorId
        });
        if (noteCheck.allowed) {
          store.saveMemory(actorId, String(screening.memoryNote.key).slice(0, 80), noteContent, {
            scope: noteCheck.scope,
            conversationId: chatId,
            kind: noteCheck.kind,
            importance: noteCheck.importance,
            pinned: false,
            source: 'screening_untrusted',
            trustLevel: noteCheck.trustLevel,
            memoryClass: noteCheck.memoryClass
          });
          this.appLogger?.memory?.('Saved ambient observation from model screening', {
            key: screening.memoryNote.key,
            scope: noteCheck.scope,
            chat: chatId
          });
        }
      } catch {}
    }

    const wantsAutonomousAction = Boolean(
      screening?.needsAction
      || screening?.decision === 'act'
    );
    const isReactOnlyMode = !ownerPolicyInstruction && effectiveChatConfig?.replyMode === 'react_only';
    const shouldEngage = isReactOnlyMode ? false : Boolean(screening?.shouldReply || wantsAutonomousAction);

    if (!shouldEngage) {
      const decisionLabel = isReactOnlyMode
        ? 'react_only'
        : (screening?.invalid
          ? (screening?.reason === 'screening_error' ? 'screening_error' : 'invalid_parse')
          : (screening?.decision || (screening?.memoryNote ? 'note_memory' : 'watch')));
      this.appLogger?.route?.(`Model chose not to reply (${decisionLabel})`, {
        chat: chatId,
        sender: senderName || senderNumber,
        priority,
        reason: isReactOnlyMode ? 'custom_policy_react_only' : (screening?.reason || (screening?.invalid ? 'invalid_screening_output' : 'watching')),
        ...(screening?.errorCode ? { errorCode: screening.errorCode } : {}),
        ...(screening?.errorMessage ? { error: screening.errorMessage } : {}),
        ...(screening?.finishReason ? { finishReason: screening.finishReason } : {}),
        ...(screening?.hasReasoning ? { hasReasoning: true } : {}),
        ...(screening?.refusal ? { refusal: screening.refusal } : {}),
        ...(screening?.rawPreview ? { rawPreview: screening.rawPreview } : {})
      });
      return {
        engage: false,
        allowed: true,
        isGroup,
        isTagged,
        priority,
        auth,
        effectiveChatConfig,
        screening,
        reason: isReactOnlyMode
          ? 'custom_policy_react_only'
          : (screening?.decision === 'ignore' ? 'model_ignored' : 'model_declined')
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
      ...(typeof screening?.thought === 'string' && screening.thought.trim() ? { thought: screening.thought.trim().slice(0, 320) } : {}),
      ...(screening?.injectionDetection ? { injectionDetection: screening.injectionDetection } : {}),
      ...(effectiveChatConfig ? { chatConfig: effectiveChatConfig } : {}),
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

    const senderNumber = event.actorNumber || event.participants?.[0]?.phoneNumber || null;
    const senderName = event.actorName || event.participants?.[0]?.name || (senderNumber ? `+${senderNumber}` : 'WhatsApp');
    const chatPriorityRecord = store?.getChatPriority?.(chatId) || null;
    const policyDecision = evaluateInboundChatPolicy({
      event,
      text: event.summary || event.event || '',
      senderNumber,
      chatId,
      ownerNumbers,
      policy,
      chatPriority: chatPriorityRecord,
      nowMs: this.now()
    });

    if (!policyDecision.allowed) {
      this.appLogger?.route?.('Inbound WhatsApp event blocked by access policy', { chat: chatId, event: event.event, reason: policyDecision.reason });
      return { engage: false, allowed: false, filteredByPolicy: true, policySource: policyDecision.source, isGroup: policyDecision.isGroup, auth: policyDecision.auth, reason: policyDecision.reason };
    }

    if (policyDecision.filtered) {
      this.appLogger?.route?.('Inbound WhatsApp event filtered by chat policy before reaching model', {
        chat: chatId,
        event: event.event,
        source: policyDecision.source,
        reason: policyDecision.reason
      });
      return {
        engage: false,
        allowed: true,
        filteredByPolicy: true,
        policySource: policyDecision.source,
        isGroup: policyDecision.isGroup,
        auth: policyDecision.auth,
        priority: policyDecision.priority,
        reason: policyDecision.reason
      };
    }

    if (!hasModel) {
      onMissingModel?.();
      this.appLogger?.warn?.('ROUTE', 'Model missing — skipped inbound event screening', { chat: chatId, event: event.event });
      return { engage: false, allowed: true, missingModel: true, isGroup: policyDecision.isGroup, auth: policyDecision.auth, reason: 'provider_not_configured' };
    }

    const { isGroup, chatSettings, effectiveChatConfig, auth } = policyDecision;
    const recentWhatsAppEvents = compactWhatsAppEvents(store, chatId, 6);

    const eventActorId = `whatsapp:${senderNumber || event?.senderJid || chatId}`;
    let eventStructuredMemory = null;
    try {
      if (typeof store?.structuredMemoryContext === 'function') {
        eventStructuredMemory = store.structuredMemoryContext({
          actorId: eventActorId,
          conversationId: chatId,
          goal: event.summary || event.event || '',
          maxChars: 2400,
          episodeLimit: 3,
          adaptiveLessonLimit: 3,
          fallbackRecentEpisodes: false
        });
      }
    } catch {}
    const screening = await agent.screenInboundMessage({
      actorId: eventActorId,
      text: event.summary || `${event.event}${event.action ? ` (${event.action})` : ''}`,
      chatId,
      isGroup,
      senderName,
      senderNumber,
      isOwner: auth.isOwner,
      chatSettings,
      effectiveChatConfig,
      messageId: eventId || '',
      participants,
      transcript,
      chatPriority: chatPriorityRecord,
      mayStartAgentTask: true,
      isTagged: false,
      priority: 'whatsapp_event',
      inboundEvent: event,
      recentWhatsAppEvents,
      ...(eventStructuredMemory ? {
        memories: eventStructuredMemory.memories,
        episodes: eventStructuredMemory.episodes,
        linkedPeople: eventStructuredMemory.linkedPeople,
        structuredMemory: eventStructuredMemory
      } : {})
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
        const actorId = `whatsapp:${senderNumber || chatId}`;
        if (noteContent) {
          const noteCheck = validateMemoryWrite({
            key: String(screening.memoryNote.key).slice(0, 80),
            content: noteContent,
            kind: auth.isOwner && noteKind !== 'rule' && noteKind !== 'preference' ? noteKind : 'fact',
            scope: isGroup ? 'chat' : 'actor',
            importance: 1,
            pinned: false,
            actorRole: auth.isOwner ? 'owner' : 'external',
            source: 'screening_untrusted',
            store,
            actorId
          });
          if (noteCheck.allowed) {
            store.saveMemory(actorId, String(screening.memoryNote.key).slice(0, 80), noteContent, {
              scope: noteCheck.scope,
              conversationId: chatId,
              kind: noteCheck.kind,
              importance: noteCheck.importance,
              pinned: false,
              source: 'screening_untrusted',
              trustLevel: noteCheck.trustLevel,
              memoryClass: noteCheck.memoryClass
            });
          }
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
