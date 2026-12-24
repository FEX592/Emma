export const DEFAULT_SETTINGS = Object.freeze({
  provider: 'openai',
  model: 'gpt-4o-mini',
  endpoint: '',
  requestTimeoutMs: 30_000,
  maxRetries: 2,
  voiceEnabled: true,
  ttsProvider: 'openai-compatible',
  ttsModel: 'tts-1',
  ttsEndpoint: '',
  ttsVoice: 'alloy',
  ttsLanguage: 'en-US',
  ttsEncoding: 'LINEAR_PCM',
  ttsSampleRateHz: 44_100
});

export const DEFAULT_PAIRING_SETTINGS = Object.freeze({ method: 'code', deviceProfile: 'android' });

export function validatePairingSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Pairing settings must be a JSON object.');
  for (const key of Object.keys(input)) if (!['method', 'deviceProfile'].includes(key)) throw new TypeError(`Unsupported pairing setting: ${key}`);
  const result = { ...DEFAULT_PAIRING_SETTINGS, ...input };
  if (!['code', 'qr'].includes(result.method)) throw new TypeError('Pairing method must be code or qr.');
  if (!['android', 'desktop'].includes(result.deviceProfile)) throw new TypeError('Device profile must be android or desktop.');
  return result;
}

const IMPLEMENTED_PROVIDERS = new Set(['openai', 'anthropic', 'custom']);
const IMPLEMENTED_TTS_PROVIDERS = new Set(['openai-compatible', 'nvidia-nim']);
const IMPLEMENTED_TTS_ENCODINGS = new Set(['LINEAR_PCM', 'OGG_OPUS', 'ALAW', 'MULAW']);

export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Settings must be a JSON object.');
  const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new TypeError(`Unsupported setting: ${key}`);
  const result = { ...DEFAULT_SETTINGS, ...input };
  if (!IMPLEMENTED_PROVIDERS.has(result.provider)) throw new TypeError('Choose an implemented provider: OpenAI, Anthropic, or custom OpenAI-compatible.');
  if (typeof result.model !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(result.model)) throw new TypeError('Model ID must be 1–128 safe characters.');
  if (typeof result.endpoint !== 'string' || result.endpoint.length > 512) throw new TypeError('Endpoint must be at most 512 characters.');
  if (result.endpoint) {
    let url;
    try { url = new URL(result.endpoint); } catch { throw new TypeError('Endpoint must be a valid URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('Endpoint must use HTTP(S) and contain no credentials.');
  }
  if (typeof result.voiceEnabled !== 'boolean') throw new TypeError('voiceEnabled must be true or false.');
  if (!IMPLEMENTED_TTS_PROVIDERS.has(result.ttsProvider)) throw new TypeError('Choose OpenAI-compatible TTS or NVIDIA NIM TTS.');
  if (typeof result.ttsLanguage !== 'string' || !result.ttsLanguage.trim() || result.ttsLanguage.length > 128 || /[\r\n\0]/.test(result.ttsLanguage)) {
    throw new TypeError('ttsLanguage must be a non-empty value up to 128 characters.');
  }
  result.ttsLanguage = result.ttsLanguage.trim();

  if (typeof result.ttsModel !== 'string' || result.ttsModel.length > 128 || /[\r\n\0]/.test(result.ttsModel)) {
    throw new TypeError('ttsModel must be at most 128 characters.');
  }
  result.ttsModel = result.ttsModel.trim() || 'tts-1';

  if (typeof result.ttsVoice !== 'string' || result.ttsVoice.length > 128 || /[\r\n\0]/.test(result.ttsVoice)) {
    throw new TypeError('ttsVoice must be at most 128 characters.');
  }
  result.ttsVoice = result.ttsVoice.trim();
  if (result.ttsProvider === 'nvidia-nim' && (input.ttsVoice === undefined || result.ttsVoice === 'alloy')) {
    result.ttsVoice = '';
  }
  if (result.ttsProvider !== 'nvidia-nim' && !result.ttsVoice) {
    throw new TypeError('ttsVoice must be a non-empty value up to 128 characters.');
  }

  if (typeof result.ttsEncoding !== 'string' || !IMPLEMENTED_TTS_ENCODINGS.has(result.ttsEncoding.trim())) {
    throw new TypeError('ttsEncoding must be LINEAR_PCM, OGG_OPUS, ALAW, or MULAW.');
  }
  result.ttsEncoding = result.ttsEncoding.trim();

  if (!Number.isInteger(result.ttsSampleRateHz) || result.ttsSampleRateHz < 8_000 || result.ttsSampleRateHz > 48_000) {
    throw new TypeError('TTS sample rate must be an integer between 8,000 and 48,000 Hz.');
  }

  if (typeof result.ttsEndpoint !== 'string' || result.ttsEndpoint.length > 512) throw new TypeError('TTS endpoint must be at most 512 characters.');
  if (result.ttsEndpoint) {
    let url;
    try { url = new URL(result.ttsEndpoint); } catch { throw new TypeError('TTS endpoint must be a valid URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('TTS endpoint must use HTTP(S) and contain no credentials.');
  }
  if (!Number.isInteger(result.requestTimeoutMs) || result.requestTimeoutMs < 1000 || result.requestTimeoutMs > 120_000) throw new TypeError('Request timeout must be between 1,000 and 120,000 ms.');
  if (!Number.isInteger(result.maxRetries) || result.maxRetries < 0 || result.maxRetries > 5) throw new TypeError('Retry count must be between 0 and 5.');
  return result;
}

export function recoverStoredSettings(input) {
  if (input && typeof input === 'object' && !Array.isArray(input) && typeof input.provider === 'string' && !IMPLEMENTED_PROVIDERS.has(input.provider)) {
    return { settings: { ...DEFAULT_SETTINGS }, recovered: true };
  }
  return { settings: input ? validateSettings(input) : { ...DEFAULT_SETTINGS }, recovered: false };
}

export const DEFAULT_CHAT_ACCESS = Object.freeze({
  dmPolicy: 'owners_only',
  groupPolicy: 'disabled',
  channelPolicy: 'disabled',
  groupReadMode: 'adaptive',
  groupTagging: { mode: 'owners_only', numbers: [] },
  directNumbers: [],
  blockedNumbers: [],
  groupJids: [],
  blockedGroupJids: [],
  channelJids: [],
  blockedChannelJids: [],
  nonOwnerTools: 'owners_only',
  chatOverrides: {},
  customPolicies: { global: '', chats: {} }
});

const DM_POLICIES = new Set(['all', 'allowlist', 'owners_only']);
const GROUP_POLICIES = new Set(['all', 'allowlist', 'disabled']);
const CHANNEL_POLICIES = new Set(['all', 'allowlist', 'disabled']);
const GROUP_READ_MODES = new Set(['adaptive', 'random', 'tagged_only', 'continuous']);
const GROUP_TAGGER_MODES = new Set(['anyone', 'owners_only', 'allowlist']);
const NON_OWNER_TOOLS = new Set(['owners_only', 'chat']);

function normalizePhoneList(input, fieldName) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 200) throw new TypeError(`${fieldName} must contain at most 200 phone numbers.`);
  const out = [];
  for (const raw of input) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) continue;
    if (!/^\+?[1-9]\d{7,14}$/.test(value)) throw new TypeError(`Invalid phone number in ${fieldName}: include country code and 8–15 digits.`);
    out.push(value.replace(/^\+/, ''));
  }
  return [...new Set(out)];
}

function normalizeGroupList(input, fieldName) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 200) throw new TypeError(`${fieldName} must contain at most 200 group IDs.`);
  const out = [];
  for (const raw of input) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) continue;
    if (!/^[^@\s]+@g\.us$/i.test(value)) throw new TypeError(`Invalid group JID in ${fieldName}.`);
    out.push(normalizeGroupJid(value));
  }
  return [...new Set(out)];
}

export function normalizeGroupJid(value) {
  const text = String(value || '').trim();
  return /^[^@\s]+@g\.us$/i.test(text) ? `${text.slice(0, text.indexOf('@'))}@g.us` : null;
}

export function normalizeChannelJid(value) {
  const text = String(value || '').trim();
  return /^[^@\s]+@newsletter$/i.test(text) ? `${text.slice(0, text.indexOf('@'))}@newsletter` : null;
}

function normalizeChannelList(input, fieldName) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 200) throw new TypeError(`${fieldName} must contain at most 200 channel IDs.`);
  const out = [];
  for (const raw of input) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) continue;
    if (!/^[^@\s]+@newsletter$/i.test(value)) throw new TypeError(`Invalid channel JID in ${fieldName}.`);
    out.push(normalizeChannelJid(value));
  }
  return [...new Set(out)];
}

function normalizePolicyChatId(value) {
  const text = String(value || '').trim();
  if (/^[^@\s]+@g\.us$/i.test(text)) return normalizeGroupJid(text);
  if (/^[^@\s]+@newsletter$/i.test(text)) return normalizeChannelJid(text);
  if (/^[1-9]\d{7,14}@(s\.whatsapp\.net|c\.us)$/i.test(text)) return text.replace(/@c\.us$/i, '@s.whatsapp.net');
  if (/^[^@\s]+@lid$/i.test(text)) return `${text.slice(0, text.indexOf('@'))}@lid`;
  if (/^[^@\s]+@broadcast$/i.test(text)) return `${text.slice(0, text.indexOf('@'))}@broadcast`;
  return null;
}

function normalizePolicyText(value, fieldName) {
  if (typeof value !== 'string') throw new TypeError(`${fieldName} must be text.`);
  if (value.length > 3000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) {
    throw new TypeError(`${fieldName} must be at most 3,000 characters and contain no control characters.`);
  }
  return value.trim();
}

function validateChatOverrides(input) {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 200) {
    throw new TypeError('chatOverrides must be an object with at most 200 chat entries.');
  }
  const out = {};
  for (const [rawJid, rawOverride] of Object.entries(input)) {
    const jid = normalizePolicyChatId(rawJid);
    if (!jid || !jid.endsWith('@g.us')) throw new TypeError('Per-chat setting keys must be WhatsApp group JIDs.');
    if (!rawOverride || typeof rawOverride !== 'object' || Array.isArray(rawOverride)) throw new TypeError(`Invalid per-chat settings for ${jid}.`);
    for (const key of Object.keys(rawOverride)) if (!['groupReadMode', 'groupTagging'].includes(key)) throw new TypeError(`Unsupported per-chat setting: ${key}`);
    const groupReadMode = rawOverride.groupReadMode;
    if (groupReadMode !== undefined && !GROUP_READ_MODES.has(groupReadMode)) throw new TypeError('Per-chat groupReadMode must be adaptive, random, tagged_only, or continuous.');
    const groupTagging = rawOverride.groupTagging === undefined ? undefined : validateGroupTagging(rawOverride.groupTagging, 'Per-chat groupTagging');
    if (groupReadMode || groupTagging) out[jid] = { ...(groupReadMode ? { groupReadMode } : {}), ...(groupTagging ? { groupTagging } : {}) };
  }
  return out;
}

function validateGroupTagging(input, label = 'groupTagging') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError(`${label} must be an object.`);
  const mode = input.mode ?? DEFAULT_CHAT_ACCESS.groupTagging.mode;
  if (!GROUP_TAGGER_MODES.has(mode)) throw new TypeError(`${label}.mode must be anyone, owners_only, or allowlist.`);
  return { mode, numbers: normalizePhoneList(input.numbers, `${label}.numbers`) };
}

function validateCustomPolicies(input) {
  if (input === undefined) return { global: '', chats: {} };
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('customPolicies must be an object.');
  const global = normalizePolicyText(input.global ?? '', 'Global custom policy');
  const chatsInput = input.chats ?? {};
  if (!chatsInput || typeof chatsInput !== 'object' || Array.isArray(chatsInput) || Object.keys(chatsInput).length > 200) {
    throw new TypeError('Per-chat custom policies must be an object with at most 200 chat entries.');
  }
  const chats = {};
  for (const [rawJid, rawText] of Object.entries(chatsInput)) {
    const jid = normalizePolicyChatId(rawJid);
    if (!jid) throw new TypeError('Per-chat custom policy keys must be valid WhatsApp JIDs (phone, LID, group, channel, or broadcast).');
    const text = normalizePolicyText(rawText, `Custom policy for ${jid}`);
    if (text) chats[jid] = text;
  }
  return { global, chats };
}

export function policyForConversation(input, conversationId) {
  const policy = validateChatAccess(input || DEFAULT_CHAT_ACCESS);
  const jid = normalizePolicyChatId(conversationId);
  return {
    ...policy,
    groupReadMode: (jid && policy.chatOverrides[jid]?.groupReadMode) || policy.groupReadMode,
    groupTagging: (jid && policy.chatOverrides[jid]?.groupTagging) || policy.groupTagging,
    chatOverrides: {},
    customPolicies: {
      global: policy.customPolicies.global,
      chat: jid ? (policy.customPolicies.chats[jid] || '') : ''
    }
  };
}

export function validateChatAccess(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Chat access settings must be an object.');
  const dmPolicy = input.dmPolicy ?? DEFAULT_CHAT_ACCESS.dmPolicy;
  const groupPolicy = input.groupPolicy ?? DEFAULT_CHAT_ACCESS.groupPolicy;
  const channelPolicy = input.channelPolicy ?? DEFAULT_CHAT_ACCESS.channelPolicy;
  const groupReadMode = input.groupReadMode ?? DEFAULT_CHAT_ACCESS.groupReadMode;
  const groupTagging = validateGroupTagging(input.groupTagging ?? DEFAULT_CHAT_ACCESS.groupTagging);
  const rawNonOwnerTools = input.nonOwnerTools ?? DEFAULT_CHAT_ACCESS.nonOwnerTools;
  const nonOwnerTools = rawNonOwnerTools === 'full' || rawNonOwnerTools === 'none'
    ? 'owners_only'
    : rawNonOwnerTools;
  if (!DM_POLICIES.has(dmPolicy)) throw new TypeError('dmPolicy must be all, allowlist, or owners_only.');
  if (!GROUP_POLICIES.has(groupPolicy)) throw new TypeError('groupPolicy must be all, allowlist, or disabled.');
  if (!CHANNEL_POLICIES.has(channelPolicy)) throw new TypeError('channelPolicy must be all, allowlist, or disabled.');
  if (!GROUP_READ_MODES.has(groupReadMode)) throw new TypeError('groupReadMode must be adaptive, random, tagged_only, or continuous.');
  if (!NON_OWNER_TOOLS.has(nonOwnerTools)) throw new TypeError('nonOwnerTools must be owners_only or chat.');
  return {
    dmPolicy,
    groupPolicy,
    channelPolicy,
    groupReadMode,
    groupTagging,
    directNumbers: normalizePhoneList(input.directNumbers, 'directNumbers'),
    blockedNumbers: normalizePhoneList(input.blockedNumbers, 'blockedNumbers'),
    groupJids: normalizeGroupList(input.groupJids, 'groupJids'),
    blockedGroupJids: normalizeGroupList(input.blockedGroupJids, 'blockedGroupJids'),
    channelJids: normalizeChannelList(input.channelJids, 'channelJids'),
    blockedChannelJids: normalizeChannelList(input.blockedChannelJids, 'blockedChannelJids'),
    nonOwnerTools,
    chatOverrides: validateChatOverrides(input.chatOverrides),
    customPolicies: validateCustomPolicies(input.customPolicies)
  };
}
