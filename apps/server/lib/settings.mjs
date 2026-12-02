export const DEFAULT_SETTINGS = Object.freeze({
  provider: 'openai',
  model: 'gpt-4o-mini',
  endpoint: '',
  requestTimeoutMs: 30_000,
  maxRetries: 2,
  voiceEnabled: false
});

export function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Settings must be a JSON object.');
  const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new TypeError(`Unsupported setting: ${key}`);
  const result = { ...DEFAULT_SETTINGS, ...input };
  if (!['openai', 'anthropic', 'google', 'nvidia', 'custom'].includes(result.provider)) throw new TypeError('Choose a supported provider.');
  if (typeof result.model !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(result.model)) throw new TypeError('Model ID must be 1–128 safe characters.');
  if (typeof result.endpoint !== 'string' || result.endpoint.length > 512) throw new TypeError('Endpoint must be at most 512 characters.');
  if (result.endpoint) {
    let url;
    try { url = new URL(result.endpoint); } catch { throw new TypeError('Endpoint must be a valid URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new TypeError('Endpoint must use HTTP(S) and contain no credentials.');
  }
  if (!Number.isInteger(result.requestTimeoutMs) || result.requestTimeoutMs < 1000 || result.requestTimeoutMs > 120_000) throw new TypeError('Request timeout must be between 1,000 and 120,000 ms.');
  if (!Number.isInteger(result.maxRetries) || result.maxRetries < 0 || result.maxRetries > 5) throw new TypeError('Retry count must be between 0 and 5.');
  if (typeof result.voiceEnabled !== 'boolean') throw new TypeError('Voice setting must be boolean.');
  return result;
}
