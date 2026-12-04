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
  dmPolicy: 'all',
  groupPolicy: 'all',
  groupReadMode: 'adaptive',
  directNumbers: [],
  blockedNumbers: [],
  groupJids: [],
  blockedGroupJids: [],
  nonOwnerTools: 'chat'
});

const DM_POLICIES = new Set(['all', 'allowlist', 'owners_only']);
const GROUP_POLICIES = new Set(['all', 'allowlist', 'disabled']);
const GROUP_READ_MODES = new Set(['adaptive', 'random', 'tagged_only', 'continuous']);
const NON_OWNER_TOOLS = new Set(['chat', 'full']);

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

export function validateChatAccess(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Chat access settings must be an object.');
  const dmPolicy = input.dmPolicy ?? DEFAULT_CHAT_ACCESS.dmPolicy;
  const groupPolicy = input.groupPolicy ?? DEFAULT_CHAT_ACCESS.groupPolicy;
  const groupReadMode = input.groupReadMode ?? DEFAULT_CHAT_ACCESS.groupReadMode;
  const nonOwnerTools = input.nonOwnerTools ?? DEFAULT_CHAT_ACCESS.nonOwnerTools;
  if (!DM_POLICIES.has(dmPolicy)) throw new TypeError('dmPolicy must be all, allowlist, or owners_only.');
  if (!GROUP_POLICIES.has(groupPolicy)) throw new TypeError('groupPolicy must be all, allowlist, or disabled.');
  if (!GROUP_READ_MODES.has(groupReadMode)) throw new TypeError('groupReadMode must be adaptive, random, tagged_only, or continuous.');
  if (!NON_OWNER_TOOLS.has(nonOwnerTools)) throw new TypeError('nonOwnerTools must be chat or full.');
  return {
    dmPolicy,
    groupPolicy,
    groupReadMode,
    directNumbers: normalizePhoneList(input.directNumbers, 'directNumbers'),
    blockedNumbers: normalizePhoneList(input.blockedNumbers, 'blockedNumbers'),
    groupJids: normalizeGroupList(input.groupJids, 'groupJids'),
    blockedGroupJids: normalizeGroupList(input.blockedGroupJids, 'blockedGroupJids'),
    nonOwnerTools
  };
}
