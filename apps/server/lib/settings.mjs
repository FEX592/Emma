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
const REPLY_MODES = new Set(['normal', 'react_only', 'quiet', 'muted']);
const VOICE_MODES = new Set(['auto', 'text', 'voice', 'prefer_voice']);
const QUOTE_MODES = new Set(['auto', 'always', 'never']);
const JAPANESE_LEVELS = new Set(['auto', 'none', 'subtle', 'natural', 'heavy']);
const MAX_REPLY_LENGTHS = new Set(['short', 'normal', 'detailed']);
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_ALIASES = new Map([
  ['0', 'sun'], ['sun', 'sun'], ['sunday', 'sun'],
  ['1', 'mon'], ['mon', 'mon'], ['monday', 'mon'],
  ['2', 'tue'], ['tue', 'tue'], ['tues', 'tue'], ['tuesday', 'tue'],
  ['3', 'wed'], ['wed', 'wed'], ['wednesday', 'wed'],
  ['4', 'thu'], ['thu', 'thu'], ['thur', 'thu'], ['thurs', 'thu'], ['thursday', 'thu'],
  ['5', 'fri'], ['fri', 'fri'], ['friday', 'fri'],
  ['6', 'sat'], ['sat', 'sat'], ['saturday', 'sat'],
  ['7', 'sun']
]);

const ALLOWED_CHAT_OVERRIDE_KEYS = new Set([
  'groupReadMode',
  'groupTagging',
  'replyMode',
  'voiceMode',
  'quoteMode',
  'ambientSampleRate',
  'minAmbientIntervalMs',
  'cooldownMs',
  'maxRepliesPerHour',
  'quietHours',
  'activeHours',
  'activeDays',
  'scenario',
  'tone',
  'style',
  'japaneseLevel',
  'maxReplyLength',
  'emotionHint',
  'instructions'
]);

export const CHAT_SCENARIO_PRESETS = Object.freeze({
  owner_private: Object.freeze({
    description: 'Private owner companion mode: warm, expressive, adaptive, voice-friendly.',
    settings: Object.freeze({
      replyMode: 'normal',
      voiceMode: 'auto',
      quoteMode: 'auto',
      tone: 'warm, sharp, playfully expressive',
      japaneseLevel: 'natural',
      maxReplyLength: 'normal'
    })
  }),
  friends_banter: Object.freeze({
    description: 'Lively friends chat: playful teasing, natural Japanese flair, reads ambient banter.',
    settings: Object.freeze({
      groupReadMode: 'adaptive',
      groupTagging: Object.freeze({ mode: 'anyone', numbers: [] }),
      replyMode: 'normal',
      voiceMode: 'auto',
      ambientSampleRate: 0.45,
      minAmbientIntervalMs: 25_000,
      tone: 'playful, witty, high-energy teasing (soften if someone is serious)',
      japaneseLevel: 'natural',
      maxReplyLength: 'short'
    })
  }),
  group_tagged_only: Object.freeze({
    description: 'Quiet group assistant: only responds when directly tagged or mentioned.',
    settings: Object.freeze({
      groupReadMode: 'tagged_only',
      replyMode: 'normal',
      voiceMode: 'auto',
      quoteMode: 'always',
      maxReplyLength: 'short'
    })
  }),
  group_quiet_watch: Object.freeze({
    description: 'Low-noise ambient group watcher: occasional selective replies, text-only, gentle cooldown.',
    settings: Object.freeze({
      groupReadMode: 'random',
      replyMode: 'quiet',
      voiceMode: 'text',
      ambientSampleRate: 0.15,
      minAmbientIntervalMs: 90_000,
      cooldownMs: 30_000,
      maxRepliesPerHour: 12,
      maxReplyLength: 'short'
    })
  }),
  group_react_only: Object.freeze({
    description: 'Lurk and react mode: reacts naturally with emojis without flooding chat with text.',
    settings: Object.freeze({
      groupReadMode: 'adaptive',
      replyMode: 'react_only',
      voiceMode: 'text',
      cooldownMs: 15_000,
      maxReplyLength: 'short'
    })
  }),
  study_work_focus: Object.freeze({
    description: 'Focused study or work chat: concise, calm, accurate, tagged-only, minimal banter.',
    settings: Object.freeze({
      groupReadMode: 'tagged_only',
      replyMode: 'normal',
      voiceMode: 'text',
      tone: 'calm, supportive, crisp and focused',
      japaneseLevel: 'subtle',
      maxReplyLength: 'normal'
    })
  }),
  night_quiet: Object.freeze({
    description: 'Quiet overnight schedule (23:00–07:00): tagged-only outside active hours, calm text replies.',
    settings: Object.freeze({
      groupReadMode: 'tagged_only',
      replyMode: 'normal',
      voiceMode: 'text',
      quietHours: Object.freeze({ start: '23:00', end: '07:00', timezone: 'UTC' }),
      tone: 'calm, gentle, low-energy',
      japaneseLevel: 'subtle',
      maxReplyLength: 'short'
    })
  }),
  voice_companion: Object.freeze({
    description: 'Voice-first expressive conversation: leans toward voice notes for natural chat.',
    settings: Object.freeze({
      groupReadMode: 'adaptive',
      replyMode: 'normal',
      voiceMode: 'prefer_voice',
      tone: 'warm, expressive, lively anime-dub voice',
      japaneseLevel: 'natural',
      maxReplyLength: 'short'
    })
  }),
  open_community: Object.freeze({
    description: 'Open community chat: welcomes everyone on tags with anti-spam rate limiting.',
    settings: Object.freeze({
      groupReadMode: 'tagged_only',
      groupTagging: Object.freeze({ mode: 'anyone', numbers: [] }),
      replyMode: 'normal',
      voiceMode: 'text',
      cooldownMs: 10_000,
      maxRepliesPerHour: 30,
      tone: 'friendly, upbeat, clear, zero harsh teasing',
      japaneseLevel: 'subtle',
      maxReplyLength: 'short'
    })
  })
});

export function listChatScenarioPresets() {
  return Object.entries(CHAT_SCENARIO_PRESETS).map(([name, entry]) => ({
    name,
    description: entry.description,
    settings: { ...entry.settings }
  }));
}

export function resolveChatScenarioPreset(name) {
  const key = String(name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key || !Object.hasOwn(CHAT_SCENARIO_PRESETS, key)) return null;
  return { name: key, ...CHAT_SCENARIO_PRESETS[key] };
}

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

export function normalizePolicyChatId(value) {
  const text = String(value || '').trim();
  if (/^[^@\s]+@g\.us$/i.test(text)) return normalizeGroupJid(text);
  if (/^[^@\s]+@newsletter$/i.test(text)) return normalizeChannelJid(text);
  if (/^[1-9]\d{7,14}@(s\.whatsapp\.net|c\.us)$/i.test(text)) return text.replace(/@c\.us$/i, '@s.whatsapp.net');
  if (/^[^@\s]+@lid$/i.test(text)) return `${text.slice(0, text.indexOf('@'))}@lid`;
  if (/^[^@\s]+@broadcast$/i.test(text)) return `${text.slice(0, text.indexOf('@'))}@broadcast`;
  return null;
}

function normalizePolicyText(value, fieldName, maxLen = 3000) {
  if (typeof value !== 'string') throw new TypeError(`${fieldName} must be text.`);
  if (value.length > maxLen || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) {
    throw new TypeError(`${fieldName} must be at most ${maxLen.toLocaleString('en-US')} characters and contain no control characters.`);
  }
  return value.trim();
}

function normalizeHHMM(value) {
  const raw = String(value || '').trim().toLowerCase();
  const m24 = raw.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (m24) return `${m24[1].padStart(2, '0')}:${m24[2]}`;
  const m12 = raw.match(/^(\d{1,2})(?::([0-5]\d))?\s*(am|pm)$/);
  if (m12) {
    let hour = Number(m12[1]);
    const min = m12[2] || '00';
    if (hour < 1 || hour > 12) return null;
    if (m12[3] === 'am') hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
    return `${String(hour).padStart(2, '0')}:${min}`;
  }
  return null;
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeWindow(input, fieldName = 'timeWindow') {
  if (input === undefined || input === null || input === '') return undefined;
  let startRaw;
  let endRaw;
  let timezone = 'UTC';
  if (typeof input === 'string') {
    const match = input.trim().match(/^(.+?)\s*(?:-|–|to)\s*(.+?)(?:\s+([A-Za-z_/+:-]{2,64}))?$/i);
    if (!match) throw new TypeError(`${fieldName} must look like "23:00-07:00" or { start, end, timezone }.`);
    startRaw = match[1];
    endRaw = match[2];
    if (match[3] && isValidTimeZone(match[3])) timezone = match[3];
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    startRaw = input.start;
    endRaw = input.end;
    if (input.timezone !== undefined && input.timezone !== null && String(input.timezone).trim()) {
      if (!isValidTimeZone(input.timezone)) throw new TypeError(`${fieldName}.timezone is not a valid IANA timezone.`);
      timezone = String(input.timezone).trim();
    }
  } else {
    throw new TypeError(`${fieldName} must be a "HH:MM-HH:MM" string or { start, end, timezone } object.`);
  }
  const start = normalizeHHMM(startRaw);
  const end = normalizeHHMM(endRaw);
  if (!start || !end) throw new TypeError(`${fieldName} start/end must be valid times (e.g. "09:00", "23:00", "9pm").`);
  return { start, end, timezone };
}

export function normalizeActiveDays(input, fieldName = 'activeDays') {
  if (input === undefined || input === null) return undefined;
  let list = [];
  if (Array.isArray(input)) list = input;
  else if (typeof input === 'string') {
    const low = input.trim().toLowerCase();
    if (low === 'weekdays') return ['mon', 'tue', 'wed', 'thu', 'fri'];
    if (low === 'weekends') return ['sat', 'sun'];
    if (low === 'all' || low === 'everyday' || low === 'daily') return [...DAY_NAMES];
    list = low.split(/[,\s]+/).filter(Boolean);
  } else {
    throw new TypeError(`${fieldName} must be an array of day names (mon–sun) or "weekdays"/"weekends".`);
  }
  const out = [];
  for (const item of list) {
    const key = String(item ?? '').trim().toLowerCase();
    if (!key) continue;
    const mapped = DAY_ALIASES.get(key);
    if (!mapped) throw new TypeError(`Invalid day "${item}" in ${fieldName}; use mon–sun or 0–6.`);
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out.length ? out : undefined;
}

function validateChatOverrides(input) {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 200) {
    throw new TypeError('chatOverrides must be an object with at most 200 chat entries.');
  }
  const out = {};
  for (const [rawJid, rawOverride] of Object.entries(input)) {
    const jid = normalizePolicyChatId(rawJid);
    if (!jid) throw new TypeError('Per-chat setting keys must be valid WhatsApp JIDs (phone, LID, group, channel, or broadcast).');
    if (rawOverride === null) continue;
    if (!rawOverride || typeof rawOverride !== 'object' || Array.isArray(rawOverride)) throw new TypeError(`Invalid per-chat settings for ${jid}.`);
    for (const key of Object.keys(rawOverride)) {
      if (!ALLOWED_CHAT_OVERRIDE_KEYS.has(key)) throw new TypeError(`Unsupported per-chat setting: ${key}`);
    }
    const clean = {};
    if (rawOverride.groupReadMode !== undefined) {
      if (!GROUP_READ_MODES.has(rawOverride.groupReadMode)) throw new TypeError('Per-chat groupReadMode must be adaptive, random, tagged_only, or continuous.');
      clean.groupReadMode = rawOverride.groupReadMode;
    }
    if (rawOverride.groupTagging !== undefined) {
      clean.groupTagging = validateGroupTagging(rawOverride.groupTagging, 'Per-chat groupTagging');
    }
    if (rawOverride.replyMode !== undefined) {
      if (!REPLY_MODES.has(rawOverride.replyMode)) throw new TypeError('Per-chat replyMode must be normal, react_only, quiet, or muted.');
      clean.replyMode = rawOverride.replyMode;
    }
    if (rawOverride.voiceMode !== undefined) {
      if (!VOICE_MODES.has(rawOverride.voiceMode)) throw new TypeError('Per-chat voiceMode must be auto, text, voice, or prefer_voice.');
      clean.voiceMode = rawOverride.voiceMode;
    }
    if (rawOverride.quoteMode !== undefined) {
      if (!QUOTE_MODES.has(rawOverride.quoteMode)) throw new TypeError('Per-chat quoteMode must be auto, always, or never.');
      clean.quoteMode = rawOverride.quoteMode;
    }
    if (rawOverride.ambientSampleRate !== undefined) {
      const rate = Number(rawOverride.ambientSampleRate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new TypeError('Per-chat ambientSampleRate must be a number from 0 to 1.');
      clean.ambientSampleRate = rate;
    }
    if (rawOverride.minAmbientIntervalMs !== undefined) {
      const ms = Number(rawOverride.minAmbientIntervalMs);
      if (!Number.isInteger(ms) || ms < 0 || ms > 86_400_000) throw new TypeError('Per-chat minAmbientIntervalMs must be an integer from 0 to 86400000.');
      clean.minAmbientIntervalMs = ms;
    }
    if (rawOverride.cooldownMs !== undefined) {
      const ms = Number(rawOverride.cooldownMs);
      if (!Number.isInteger(ms) || ms < 0 || ms > 86_400_000) throw new TypeError('Per-chat cooldownMs must be an integer from 0 to 86400000.');
      clean.cooldownMs = ms;
    }
    if (rawOverride.maxRepliesPerHour !== undefined) {
      const cap = Number(rawOverride.maxRepliesPerHour);
      if (!Number.isInteger(cap) || cap < 0 || cap > 1000) throw new TypeError('Per-chat maxRepliesPerHour must be an integer from 0 to 1000.');
      clean.maxRepliesPerHour = cap;
    }
    if (rawOverride.quietHours !== undefined && rawOverride.quietHours !== null) {
      const qh = normalizeTimeWindow(rawOverride.quietHours, 'Per-chat quietHours');
      if (qh) clean.quietHours = qh;
    }
    if (rawOverride.activeHours !== undefined && rawOverride.activeHours !== null) {
      const ah = normalizeTimeWindow(rawOverride.activeHours, 'Per-chat activeHours');
      if (ah) clean.activeHours = ah;
    }
    if (rawOverride.activeDays !== undefined && rawOverride.activeDays !== null) {
      const days = normalizeActiveDays(rawOverride.activeDays, 'Per-chat activeDays');
      if (days) clean.activeDays = days;
    }
    if (rawOverride.scenario !== undefined && rawOverride.scenario !== null) {
      const scen = normalizePolicyText(String(rawOverride.scenario), 'Per-chat scenario', 64);
      if (scen) clean.scenario = scen.toLowerCase().replace(/[\s-]+/g, '_');
    }
    if (rawOverride.tone !== undefined && rawOverride.tone !== null) {
      const t = normalizePolicyText(rawOverride.tone, 'Per-chat tone', 200);
      if (t) clean.tone = t;
    }
    if (rawOverride.style !== undefined && rawOverride.style !== null) {
      const s = normalizePolicyText(rawOverride.style, 'Per-chat style', 200);
      if (s) clean.style = s;
    }
    if (rawOverride.japaneseLevel !== undefined) {
      if (!JAPANESE_LEVELS.has(rawOverride.japaneseLevel)) throw new TypeError('Per-chat japaneseLevel must be auto, none, subtle, natural, or heavy.');
      clean.japaneseLevel = rawOverride.japaneseLevel;
    }
    if (rawOverride.maxReplyLength !== undefined) {
      if (!MAX_REPLY_LENGTHS.has(rawOverride.maxReplyLength)) throw new TypeError('Per-chat maxReplyLength must be short, normal, or detailed.');
      clean.maxReplyLength = rawOverride.maxReplyLength;
    }
    if (rawOverride.emotionHint !== undefined && rawOverride.emotionHint !== null) {
      const e = normalizePolicyText(rawOverride.emotionHint, 'Per-chat emotionHint', 80);
      if (e) clean.emotionHint = e;
    }
    if (rawOverride.instructions !== undefined && rawOverride.instructions !== null) {
      const ins = normalizePolicyText(rawOverride.instructions, 'Per-chat instructions', 1000);
      if (ins) clean.instructions = ins;
    }
    if (Object.keys(clean).length > 0) out[jid] = clean;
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
    if (rawText === null || rawText === '') continue;
    const text = normalizePolicyText(rawText, `Custom policy for ${jid}`);
    if (text) chats[jid] = text;
  }
  return { global, chats };
}

export function policyForConversation(input, conversationId) {
  const policy = validateChatAccess(input || DEFAULT_CHAT_ACCESS);
  const jid = normalizePolicyChatId(conversationId);
  const rawOverride = (jid && policy.chatOverrides[jid]) || null;
  const preset = rawOverride?.scenario ? resolveChatScenarioPreset(rawOverride.scenario) : null;
  const activeChatOverride = rawOverride || preset
    ? { ...(preset?.settings || {}), ...(rawOverride || {}) }
    : null;
  return {
    ...policy,
    groupReadMode: activeChatOverride?.groupReadMode || policy.groupReadMode,
    groupTagging: activeChatOverride?.groupTagging || policy.groupTagging,
    ...(activeChatOverride ? { activeChatOverride } : {}),
    chatOverrides: {},
    customPolicies: {
      global: policy.customPolicies.global,
      chat: jid ? (policy.customPolicies.chats[jid] || '') : ''
    }
  };
}

/**
 * Safely deep-merge a partial chat-access patch onto the current persisted policy
 * without clobbering sibling per-chat overrides or custom policies.
 * Setting a chat's override or custom policy to null/"" removes only that entry.
 */
export function applyChatAccessPatch(currentInput = DEFAULT_CHAT_ACCESS, patchInput = {}) {
  if (!patchInput || typeof patchInput !== 'object' || Array.isArray(patchInput)) {
    throw new TypeError('Chat access patch must be a JSON object.');
  }
  const current = validateChatAccess(currentInput || DEFAULT_CHAT_ACCESS);
  const next = {
    ...current,
    groupTagging: { ...current.groupTagging, numbers: [...current.groupTagging.numbers] },
    directNumbers: [...current.directNumbers],
    blockedNumbers: [...current.blockedNumbers],
    groupJids: [...current.groupJids],
    blockedGroupJids: [...current.blockedGroupJids],
    channelJids: [...current.channelJids],
    blockedChannelJids: [...current.blockedChannelJids],
    chatOverrides: { ...current.chatOverrides },
    customPolicies: {
      global: current.customPolicies.global,
      chats: { ...current.customPolicies.chats }
    }
  };

  // Optional single-chat scenario shortcut: { target, scenario, overrides?, customPolicy? }
  const { target, scenario, overrides, customPolicy, ...rest } = patchInput;
  for (const key of [
    'dmPolicy', 'groupPolicy', 'channelPolicy', 'groupReadMode',
    'directNumbers', 'blockedNumbers', 'groupJids', 'blockedGroupJids',
    'channelJids', 'blockedChannelJids', 'nonOwnerTools'
  ]) {
    if (key in rest) next[key] = rest[key];
  }

  if ('groupTagging' in rest && rest.groupTagging && typeof rest.groupTagging === 'object') {
    next.groupTagging = {
      ...next.groupTagging,
      ...rest.groupTagging
    };
  }

  if ('chatOverrides' in rest) {
    if (!rest.chatOverrides || typeof rest.chatOverrides !== 'object' || Array.isArray(rest.chatOverrides)) {
      throw new TypeError('chatOverrides must be an object.');
    }
    for (const [rawJid, rawVal] of Object.entries(rest.chatOverrides)) {
      const jid = normalizePolicyChatId(rawJid);
      if (!jid) throw new TypeError('Per-chat setting keys must be valid WhatsApp JIDs (phone, LID, group, channel, or broadcast).');
      if (rawVal === null) {
        delete next.chatOverrides[jid];
      } else if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        const merged = { ...(next.chatOverrides[jid] || {}), ...rawVal };
        for (const [k, v] of Object.entries(merged)) {
          if (v === null || v === '') delete merged[k];
        }
        if (Object.keys(merged).length > 0) next.chatOverrides[jid] = merged;
        else delete next.chatOverrides[jid];
      } else {
        throw new TypeError(`Invalid per-chat settings for ${jid}.`);
      }
    }
  }

  if ('customPolicies' in rest) {
    if (!rest.customPolicies || typeof rest.customPolicies !== 'object' || Array.isArray(rest.customPolicies)) {
      throw new TypeError('customPolicies must be an object.');
    }
    if ('global' in rest.customPolicies) {
      next.customPolicies.global = rest.customPolicies.global === null ? '' : rest.customPolicies.global;
    }
    if ('chats' in rest.customPolicies) {
      if (!rest.customPolicies.chats || typeof rest.customPolicies.chats !== 'object' || Array.isArray(rest.customPolicies.chats)) {
        throw new TypeError('customPolicies.chats must be an object.');
      }
      for (const [rawJid, rawText] of Object.entries(rest.customPolicies.chats)) {
        const jid = normalizePolicyChatId(rawJid);
        if (!jid) throw new TypeError('Per-chat custom policy keys must be valid WhatsApp JIDs (phone, LID, group, channel, or broadcast).');
        if (rawText === null || rawText === '') delete next.customPolicies.chats[jid];
        else next.customPolicies.chats[jid] = rawText;
      }
    }
  }

  if (target !== undefined) {
    const jid = normalizePolicyChatId(target);
    if (!jid) throw new TypeError('target must be a valid WhatsApp JID.');
    const preset = scenario ? resolveChatScenarioPreset(scenario) : null;
    if (scenario && !preset) {
      throw new TypeError(`Unknown scenario preset "${scenario}". Available: ${Object.keys(CHAT_SCENARIO_PRESETS).join(', ')}.`);
    }
    if (preset || (overrides && typeof overrides === 'object')) {
      const merged = {
        ...(next.chatOverrides[jid] || {}),
        ...(preset ? { scenario: preset.name, ...preset.settings } : {}),
        ...(overrides && typeof overrides === 'object' ? overrides : {})
      };
      for (const [k, v] of Object.entries(merged)) {
        if (v === null || v === '') delete merged[k];
      }
      if (Object.keys(merged).length > 0) next.chatOverrides[jid] = merged;
      else delete next.chatOverrides[jid];
    }
    if (customPolicy !== undefined) {
      if (customPolicy === null || customPolicy === '') delete next.customPolicies.chats[jid];
      else next.customPolicies.chats[jid] = customPolicy;
    }
  }

  return validateChatAccess(next);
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
