import { createHash, randomUUID } from 'node:crypto';
import { redact } from './security.mjs';
import {
  CONTEXT_CAPACITY_STATUS,
  MEASUREMENT_CONFIDENCE,
  ModelContextTelemetry,
  USAGE_SOURCE,
  WARNING_CODES,
  estimateContextPayloadTokens,
  listDocumentedModelSpecs,
  normalizeProviderUsage,
  parseContextErrorBoundary
} from './model-context-telemetry.mjs';

export {
  CONTEXT_CAPACITY_STATUS,
  MEASUREMENT_CONFIDENCE,
  USAGE_SOURCE,
  WARNING_CODES,
  listDocumentedModelSpecs,
  normalizeProviderUsage,
  parseContextErrorBoundary
};

/**
 * Provenance tier for every tracked rate-limit metric.
 * Never report estimated or unknown capacity as confirmed provider data.
 */
export const LIMIT_SOURCE = Object.freeze({
  CONFIRMED: 'confirmed',
  LOCAL: 'local',
  ESTIMATED: 'estimated',
  UNKNOWN: 'unknown'
});

/**
 * Priority lanes for shared scheduler admission (lower rank = dispatched earlier).
 * Anti-starvation aging boosts queued entries linearly over time.
 */
export const REQUEST_PRIORITY = Object.freeze({
  critical: 0,
  interactive: 1,
  normal: 2,
  background: 3,
  low: 4
});

export const REGULATION_MODES = Object.freeze({
  PROVIDER_INFORMED: 'provider_informed',
  HYBRID: 'hybrid',
  ADAPTIVE: 'adaptive',
  COOLDOWN: 'cooldown'
});

const DEFAULT_STALE_PROFILE_MS = 24 * 60 * 60 * 1000; // 24h
const DEFAULT_RESERVATION_TTL_MS = 2 * 60 * 1000; // 2m
const DEFAULT_MAX_RETRY_WAIT_MS = 60 * 1000; // 60s ceiling for ESTIMATED backoff only (never truncates provider-confirmed cooldowns)
const DEFAULT_ADAPTIVE_START_CONCURRENCY = 2; // Conservative start for unknown/headerless providers
const DEFAULT_ADAPTIVE_MIN_CONCURRENCY = 1;
const DEFAULT_ADAPTIVE_MAX_CONCURRENCY = 16;
const DEFAULT_DECISION_HISTORY_LIMIT = 40;
const DEFAULT_NOTIFICATION_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_SAFE_DRAIN_TIMER_MS = 60 * 60 * 1000; // 1h max single setTimeout without 5s polling churn
const WINDOW_MINUTE_MS = 60 * 1000;
const WINDOW_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Safely convert Headers / plain objects / Map into a lowercased plain record.
 * Never throws; never mutates the caller's object.
 */
export function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    try {
      headers.forEach((value, key) => {
        if (key != null && value != null) out[String(key).toLowerCase()] = String(value);
      });
      return out;
    } catch {}
  }
  if (typeof headers.entries === 'function') {
    try {
      for (const [key, value] of headers.entries()) {
        if (key != null && value != null) out[String(key).toLowerCase()] = String(value);
      }
      return out;
    } catch {}
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value != null && typeof value !== 'function') {
        out[String(key).toLowerCase()] = String(value);
      }
    }
  }
  return out;
}

function parseFiniteInt(raw) {
  if (raw == null || raw === '') return null;
  const cleaned = String(raw).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : null;
}

/**
 * Parse Retry-After / reset headers across seconds, milliseconds, Go durations (1m2s, 6ms, 2h3m),
 * Unix epoch seconds/ms, and RFC-3339 / HTTP-date timestamps.
 * Returns { waitMs, resetAt } or { waitMs: null, resetAt: null }.
 */
export function parseResetValue(raw, nowMs = Date.now(), { unit = 'auto' } = {}) {
  if (raw == null || raw === '') return { waitMs: null, resetAt: null };
  const s = String(raw).trim();
  if (!s) return { waitMs: null, resetAt: null };

  // Explicit millisecond header (e.g. retry-after-ms)
  if (unit === 'ms' && /^\d+(?:\.\d+)?$/.test(s)) {
    const waitMs = Math.max(0, Math.round(Number(s)));
    return { waitMs, resetAt: nowMs + waitMs };
  }

  // Go/OpenAI/Groq duration syntax: "1m2.5s", "6ms", "2h10m", "14s"
  if (/^(?:\d+(?:\.\d+)?(?:h|ms|m|s))+$/i.test(s)) {
    let totalMs = 0;
    const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
    let match;
    while ((match = re.exec(s)) !== null) {
      const val = Number(match[1]);
      const suffix = match[2].toLowerCase();
      if (suffix === 'ms') totalMs += val;
      else if (suffix === 's') totalMs += val * 1000;
      else if (suffix === 'm') totalMs += val * 60 * 1000;
      else if (suffix === 'h') totalMs += val * 60 * 60 * 1000;
    }
    const waitMs = Math.max(0, Math.round(totalMs));
    return { waitMs, resetAt: nowMs + waitMs };
  }

  // Plain numeric: could be delta seconds (Retry-After) or epoch timestamp
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num) || num < 0) return { waitMs: null, resetAt: null };
    if (unit === 'seconds') {
      const waitMs = Math.max(0, Math.round(num * 1000));
      return { waitMs, resetAt: nowMs + waitMs };
    }
    if (num >= 1e12) {
      const resetAt = Math.round(num);
      return { waitMs: Math.max(0, resetAt - nowMs), resetAt };
    }
    if (num >= 1e9) {
      const resetAt = Math.round(num * 1000);
      return { waitMs: Math.max(0, resetAt - nowMs), resetAt };
    }
    const waitMs = Math.max(0, Math.round(num * 1000));
    return { waitMs, resetAt: nowMs + waitMs };
  }

  // ISO-8601 / HTTP-date
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) {
    return { waitMs: Math.max(0, parsed - nowMs), resetAt: parsed };
  }

  return { waitMs: null, resetAt: null };
}

/**
 * Extract Retry-After waitMs from normalized headers without capping at 5s.
 */
export function parseRetryAfterHeader(headers, nowMs = Date.now()) {
  const h = normalizeHeaders(headers);
  if (h['retry-after-ms']) {
    const parsed = parseResetValue(h['retry-after-ms'], nowMs, { unit: 'ms' });
    if (parsed.waitMs !== null) return parsed;
  }
  if (h['retry-after']) {
    const parsed = parseResetValue(h['retry-after'], nowMs, { unit: 'auto' });
    if (parsed.waitMs !== null) return parsed;
  }
  return { waitMs: null, resetAt: null };
}

/**
 * Estimate prompt tokens from chat messages and tool definitions using a fast heuristic.
 * Used ONLY for pre-admission reservations (source = 'local'/'estimated'); reconciled against
 * provider-reported usage once available.
 */
export function estimateRequestTokens(messages = [], tools = [], { defaultOutputTokens = 512, provider = '', endpoint = '', model = '', effort = 'medium', purpose = 'task' } = {}) {
  const est = estimateContextPayloadTokens({
    provider,
    endpoint,
    model,
    messages,
    tools,
    effort,
    purpose
  });
  const outputTokens = Number.isFinite(defaultOutputTokens) && defaultOutputTokens > 0
    ? Math.max(64, Math.min(16_384, Math.floor(defaultOutputTokens)))
    : est.outputReservation;
  return {
    inputTokens: Math.max(16, est.estimatedInputTokens),
    outputTokens,
    reasoningTokens: est.reasoningReservation,
    totalTokens: Math.max(16, est.estimatedInputTokens) + outputTokens,
    breakdown: est.breakdown
  };
}

function makeDimension({ limit = null, remaining = null, resetAt = null, source = LIMIT_SOURCE.UNKNOWN, windowMs = null } = {}) {
  return {
    limit: Number.isFinite(limit) ? limit : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    resetAt: Number.isFinite(resetAt) ? resetAt : null,
    source,
    ...(windowMs ? { windowMs } : {})
  };
}

function detectProviderFamily({ provider = '', endpoint = '' } = {}) {
  const p = String(provider || '').toLowerCase();
  const e = String(endpoint || '').toLowerCase();
  if (p === 'anthropic' || e.includes('api.anthropic.com')) return 'anthropic';
  if (p === 'openai' || e.includes('api.openai.com')) return 'openai';
  if (p === 'groq' || e.includes('api.groq.com')) return 'groq';
  if (p === 'nvidia' || e.includes('integrate.api.nvidia.com') || e.includes('nvidia.com')) return 'nvidia';
  if (p === 'gemini' || e.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (p === 'together' || e.includes('api.together.xyz')) return 'together';
  if (p === 'fireworks' || e.includes('api.fireworks.ai')) return 'fireworks';
  return p || 'custom';
}

function extractUsageFromPayload(payload, { provider = '', endpoint = '', model = '' } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const normalized = normalizeProviderUsage(payload, { provider, endpoint, model });
  if (!normalized || !(normalized.inputTokens > 0 || normalized.outputTokens > 0 || normalized.totalTokens > 0)) return null;
  return {
    inputTokens: normalized.inputTokens,
    uncachedInputTokens: normalized.uncachedInputTokens,
    cachedInputTokens: normalized.cachedInputTokens,
    outputTokens: normalized.outputTokens,
    reasoningTokens: normalized.reasoningTokens,
    totalTokens: normalized.totalTokens,
    source: normalized.source,
    measurementConfidence: normalized.measurementConfidence,
    providerReported: normalized.providerReported,
    ...(normalized.cachedInputTokens > 0 ? { cacheReadTokens: normalized.cachedInputTokens } : {}),
    ...(normalized.cacheWriteTokens > 0 ? { cacheCreationTokens: normalized.cacheWriteTokens } : {})
  };
}

function extractGenericErrorHints({ status = 0, payload = null, error = null } = {}) {
  const errObj = payload?.error && typeof payload.error === 'object' ? payload.error : null;
  const rawDetail = String(
    errObj?.message
    || payload?.message
    || error?.details?.providerDetail
    || error?.message
    || ''
  );
  const errType = String(errObj?.type || errObj?.code || payload?.type || '').toLowerCase();
  const isRateLimit = status === 429
    || /rate[_ -]?limit|too many requests|quota exceeded|tokens per min|requests per min|rpm|tpm|rpd|tpd/i.test(rawDetail)
    || /rate_limit|resource_exhausted/.test(errType);
  const isOverloaded = status === 529 || status === 503
    || /overloaded|capacity|temporarily unavailable|server busy/i.test(rawDetail)
    || /overloaded/.test(errType);
  const isQuotaExhausted = status === 402
    || /insufficient[_ -]?quota|billing|payment required|credit balance|monthly quota|hard limit reached/i.test(rawDetail)
    || /insufficient_quota|billing_error/.test(errType);
  const isConcurrentLimit = /concurren(?:t|cy)|in[- ]flight|too many parallel|simultaneous requests/i.test(rawDetail);
  const isBurstLimit = /burst|too fast|spike|per second|rps/i.test(rawDetail);
  const scopeHint = /\b(org|organization|account|workspace|project|tier)\b/i.test(rawDetail)
    ? 'account'
    : /\bmodel\b/i.test(rawDetail)
      ? 'model'
      : 'unknown';

  // Extract explicit numeric RPM/TPM/RPD hint if the provider states it in the error message
  const hintedLimits = {};
  const rpmMatch = rawDetail.match(/\b(\d[\d,]*)\s*(?:requests?\s*(?:per|\/)\s*min(?:ute)?|RPM)\b/i);
  if (rpmMatch) hintedLimits.rpm = parseFiniteInt(rpmMatch[1].replace(/,/g, ''));
  const tpmMatch = rawDetail.match(/\b(\d[\d,]*)\s*(?:tokens?\s*(?:per|\/)\s*min(?:ute)?|TPM)\b/i);
  if (tpmMatch) hintedLimits.tpm = parseFiniteInt(tpmMatch[1].replace(/,/g, ''));
  const rpdMatch = rawDetail.match(/\b(\d[\d,]*)\s*(?:requests?\s*(?:per|\/)\s*day|RPD)\b/i);
  if (rpdMatch) hintedLimits.rpd = parseFiniteInt(rpdMatch[1].replace(/,/g, ''));
  const tpdMatch = rawDetail.match(/\b(\d[\d,]*)\s*(?:tokens?\s*(?:per|\/)\s*day|TPD)\b/i);
  if (tpdMatch) hintedLimits.tpd = parseFiniteInt(tpdMatch[1].replace(/,/g, ''));

  const retryHintMatch = rawDetail.match(/try again in\s+(\d+(?:\.\d+)?(?:ms|h|m|s))/i);
  const messageRetryMs = retryHintMatch ? parseResetValue(retryHintMatch[1]).waitMs : null;

  return {
    isRateLimit,
    isOverloaded,
    isQuotaExhausted,
    isConcurrentLimit,
    isBurstLimit,
    scopeHint,
    hintedLimits,
    messageRetryMs,
    detailSnippet: status === 401 || status === 403 ? '' : redact(rawDetail).slice(0, 200)
  };
}

/**
 * Anthropic native rate-limit header extractor.
 */
function extractAnthropicMetadata({ headers, payload, status, error, nowMs }) {
  const h = normalizeHeaders(headers);
  const dimensions = {};

  const reqLimit = parseFiniteInt(h['anthropic-ratelimit-requests-limit']);
  const reqRemaining = parseFiniteInt(h['anthropic-ratelimit-requests-remaining']);
  const reqReset = parseResetValue(h['anthropic-ratelimit-requests-reset'], nowMs);
  if (reqLimit !== null || reqRemaining !== null || reqReset.resetAt !== null) {
    dimensions.rpm = makeDimension({
      limit: reqLimit,
      remaining: reqRemaining,
      resetAt: reqReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_MINUTE_MS
    });
  }

  const tokLimit = parseFiniteInt(h['anthropic-ratelimit-tokens-limit']);
  const tokRemaining = parseFiniteInt(h['anthropic-ratelimit-tokens-remaining']);
  const tokReset = parseResetValue(h['anthropic-ratelimit-tokens-reset'], nowMs);
  if (tokLimit !== null || tokRemaining !== null || tokReset.resetAt !== null) {
    dimensions.tpm = makeDimension({
      limit: tokLimit,
      remaining: tokRemaining,
      resetAt: tokReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_MINUTE_MS
    });
  }

  const inLimit = parseFiniteInt(h['anthropic-ratelimit-input-tokens-limit']);
  const inRemaining = parseFiniteInt(h['anthropic-ratelimit-input-tokens-remaining']);
  const inReset = parseResetValue(h['anthropic-ratelimit-input-tokens-reset'], nowMs);
  if (inLimit !== null || inRemaining !== null || inReset.resetAt !== null) {
    dimensions.inputTpm = makeDimension({
      limit: inLimit,
      remaining: inRemaining,
      resetAt: inReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_MINUTE_MS
    });
  }

  const outLimit = parseFiniteInt(h['anthropic-ratelimit-output-tokens-limit']);
  const outRemaining = parseFiniteInt(h['anthropic-ratelimit-output-tokens-remaining']);
  const outReset = parseResetValue(h['anthropic-ratelimit-output-tokens-reset'], nowMs);
  if (outLimit !== null || outRemaining !== null || outReset.resetAt !== null) {
    dimensions.outputTpm = makeDimension({
      limit: outLimit,
      remaining: outRemaining,
      resetAt: outReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_MINUTE_MS
    });
  }

  const retryAfter = parseRetryAfterHeader(h, nowMs);
  const shouldRetryHeader = h['x-should-retry'] ? h['x-should-retry'].toLowerCase() : null;
  const orgId = h['anthropic-organization-id'] || null;
  const hints = extractGenericErrorHints({ status, payload, error });

  return {
    providerFamily: 'anthropic',
    hasConfirmedHeaders: Object.keys(dimensions).length > 0,
    dimensions,
    retryAfterMs: retryAfter.waitMs ?? hints.messageRetryMs ?? null,
    resetAt: retryAfter.resetAt ?? reqReset.resetAt ?? tokReset.resetAt ?? null,
    shouldRetryHint: shouldRetryHeader === 'true' ? true : (shouldRetryHeader === 'false' ? false : null),
    accountScopeHint: orgId ? `org:${createHash('sha256').update(orgId).digest('hex').slice(0, 10)}` : null,
    usage: extractUsageFromPayload(payload),
    hints
  };
}

/**
 * OpenAI-compatible extractor covering OpenAI, Groq, Together, Fireworks, NVIDIA NIM,
 * Gemini OpenAI-compat, and IETF draft `ratelimit-*` headers.
 */
function extractOpenAICompatibleMetadata({ headers, payload, status, error, provider, endpoint, nowMs }) {
  const h = normalizeHeaders(headers);
  const providerFamily = detectProviderFamily({ provider, endpoint });
  const dimensions = {};

  // RPM / Requests
  const reqLimit = parseFiniteInt(
    h['x-ratelimit-limit-requests']
    ?? h['x-ratelimit-limit-requests-minute']
    ?? h['x-ratelimit-requests-limit']
    ?? h['ratelimit-limit']
  );
  const reqRemaining = parseFiniteInt(
    h['x-ratelimit-remaining-requests']
    ?? h['x-ratelimit-remaining-requests-minute']
    ?? h['x-ratelimit-requests-remaining']
    ?? h['ratelimit-remaining']
  );
  const reqResetRaw = h['x-ratelimit-reset-requests']
    ?? h['x-ratelimit-reset-requests-minute']
    ?? h['x-ratelimit-requests-reset']
    ?? h['ratelimit-reset'];
  const reqReset = parseResetValue(reqResetRaw, nowMs);
  if (reqLimit !== null || reqRemaining !== null || reqReset.resetAt !== null) {
    dimensions.rpm = makeDimension({
      limit: reqLimit,
      remaining: reqRemaining,
      resetAt: reqReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_MINUTE_MS
    });
  }

  // RPD (daily request caps, e.g. Groq / OpenAI free tier / custom)
  const rpdLimit = parseFiniteInt(h['x-ratelimit-limit-requests-day'] ?? h['x-ratelimit-limit-rpd']);
  const rpdRemaining = parseFiniteInt(h['x-ratelimit-remaining-requests-day'] ?? h['x-ratelimit-remaining-rpd']);
  const rpdReset = parseResetValue(h['x-ratelimit-reset-requests-day'] ?? h['x-ratelimit-reset-rpd'], nowMs);
  if (rpdLimit !== null || rpdRemaining !== null || rpdReset.resetAt !== null) {
    dimensions.rpd = makeDimension({
      limit: rpdLimit,
      remaining: rpdRemaining,
      resetAt: rpdReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_DAY_MS
    });
  }

  // TPM / Tokens
  const tokLimit = parseFiniteInt(
    h['x-ratelimit-limit-tokens']
    ?? h['x-ratelimit-limit-tokens-minute']
    ?? h['x-ratelimit-tokens-limit']
  );
  const tokRemaining = parseFiniteInt(
    h['x-ratelimit-remaining-tokens']
    ?? h['x-ratelimit-remaining-tokens-minute']
    ?? h['x-ratelimit-tokens-remaining']
  );
  const tokResetRaw = h['x-ratelimit-reset-tokens']
    ?? h['x-ratelimit-reset-tokens-minute']
    ?? h['x-ratelimit-tokens-reset'];
  const tokReset = parseResetValue(tokResetRaw, nowMs);
  if (tokLimit !== null || tokRemaining !== null || tokReset.resetAt !== null) {
    dimensions.tpm = makeDimension({
      limit: tokLimit,
      remaining: tokRemaining,
      resetAt: tokReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_MINUTE_MS
    });
  }

  // TPD (daily token caps)
  const tpdLimit = parseFiniteInt(h['x-ratelimit-limit-tokens-day'] ?? h['x-ratelimit-limit-tpd']);
  const tpdRemaining = parseFiniteInt(h['x-ratelimit-remaining-tokens-day'] ?? h['x-ratelimit-remaining-tpd']);
  const tpdReset = parseResetValue(h['x-ratelimit-reset-tokens-day'] ?? h['x-ratelimit-reset-tpd'], nowMs);
  if (tpdLimit !== null || tpdRemaining !== null || tpdReset.resetAt !== null) {
    dimensions.tpd = makeDimension({
      limit: tpdLimit,
      remaining: tpdRemaining,
      resetAt: tpdReset.resetAt,
      source: LIMIT_SOURCE.CONFIRMED,
      windowMs: WINDOW_DAY_MS
    });
  }

  // Concurrency header (some gateways/providers emit x-ratelimit-limit-concurrent)
  const concLimit = parseFiniteInt(h['x-ratelimit-limit-concurrent'] ?? h['x-ratelimit-concurrency-limit']);
  const concRemaining = parseFiniteInt(h['x-ratelimit-remaining-concurrent'] ?? h['x-ratelimit-concurrency-remaining']);
  if (concLimit !== null || concRemaining !== null) {
    dimensions.concurrency = makeDimension({
      limit: concLimit,
      remaining: concRemaining,
      source: LIMIT_SOURCE.CONFIRMED
    });
  }

  // Monthly / generic quota header hints
  const monthlyLimit = parseFiniteInt(h['x-ratelimit-limit-monthly'] ?? h['x-quota-limit']);
  const monthlyRemaining = parseFiniteInt(h['x-ratelimit-remaining-monthly'] ?? h['x-quota-remaining']);
  if (monthlyLimit !== null || monthlyRemaining !== null) {
    dimensions.monthlyQuota = makeDimension({
      limit: monthlyLimit,
      remaining: monthlyRemaining,
      source: LIMIT_SOURCE.CONFIRMED
    });
  }

  const retryAfter = parseRetryAfterHeader(h, nowMs);
  const orgId = h['openai-organization'] || h['x-organization-id'] || h['x-project-id'] || null;
  const hints = extractGenericErrorHints({ status, payload, error });

  // Apply explicit numeric limits stated inside 429 error bodies only when header was absent.
  if (hints.isRateLimit) {
    if (!dimensions.rpm && hints.hintedLimits.rpm) {
      dimensions.rpm = makeDimension({ limit: hints.hintedLimits.rpm, remaining: 0, source: LIMIT_SOURCE.CONFIRMED, windowMs: WINDOW_MINUTE_MS });
    }
    if (!dimensions.tpm && hints.hintedLimits.tpm) {
      dimensions.tpm = makeDimension({ limit: hints.hintedLimits.tpm, remaining: 0, source: LIMIT_SOURCE.CONFIRMED, windowMs: WINDOW_MINUTE_MS });
    }
    if (!dimensions.rpd && hints.hintedLimits.rpd) {
      dimensions.rpd = makeDimension({ limit: hints.hintedLimits.rpd, remaining: 0, source: LIMIT_SOURCE.CONFIRMED, windowMs: WINDOW_DAY_MS });
    }
    if (!dimensions.tpd && hints.hintedLimits.tpd) {
      dimensions.tpd = makeDimension({ limit: hints.hintedLimits.tpd, remaining: 0, source: LIMIT_SOURCE.CONFIRMED, windowMs: WINDOW_DAY_MS });
    }
  }

  return {
    providerFamily,
    hasConfirmedHeaders: Object.keys(dimensions).length > 0,
    dimensions,
    retryAfterMs: retryAfter.waitMs ?? hints.messageRetryMs ?? null,
    resetAt: retryAfter.resetAt ?? reqReset.resetAt ?? tokReset.resetAt ?? null,
    shouldRetryHint: null,
    accountScopeHint: orgId ? `org:${createHash('sha256').update(orgId).digest('hex').slice(0, 10)}` : null,
    usage: extractUsageFromPayload(payload),
    hints
  };
}

/**
 * Registry of adapter rate-limit metadata extractors.
 * Adding a new native provider only requires calling registerRateLimitExtractor(name, fn).
 */
const EXTRACTOR_REGISTRY = new Map([
  ['anthropic', extractAnthropicMetadata],
  ['openai', extractOpenAICompatibleMetadata],
  ['groq', extractOpenAICompatibleMetadata],
  ['nvidia', extractOpenAICompatibleMetadata],
  ['gemini', extractOpenAICompatibleMetadata],
  ['together', extractOpenAICompatibleMetadata],
  ['fireworks', extractOpenAICompatibleMetadata],
  ['custom', extractOpenAICompatibleMetadata],
  ['generic', extractOpenAICompatibleMetadata]
]);

export function registerRateLimitExtractor(providerFamily, extractorFn) {
  if (typeof providerFamily !== 'string' || !providerFamily.trim() || typeof extractorFn !== 'function') {
    throw new TypeError('registerRateLimitExtractor requires a non-empty name and a function.');
  }
  EXTRACTOR_REGISTRY.set(providerFamily.trim().toLowerCase(), extractorFn);
}

export function extractProviderRateLimitMetadata(input = {}) {
  const family = detectProviderFamily({ provider: input.provider, endpoint: input.endpoint });
  const extractor = EXTRACTOR_REGISTRY.get(family) || extractOpenAICompatibleMetadata;
  return extractor({ ...input, nowMs: Number.isFinite(input.nowMs) ? input.nowMs : Date.now() });
}

function safeHost(endpoint) {
  if (!endpoint) return 'default';
  try {
    return new URL(endpoint).host.toLowerCase() || 'default';
  } catch {
    return String(endpoint).replace(/[^a-z0-9._:-]/gi, '').slice(0, 60) || 'default';
  }
}

/**
 * Build a deterministic, secret-free pool key.
 * Raw API keys MUST NEVER be stored in pool keys; pass a short non-reversible hash or leave empty.
 */
export function resolvePoolKey({
  provider = 'unknown',
  endpoint = '',
  accountScope = 'default',
  model = '',
  sharePoolAcrossModels = true
} = {}) {
  const family = detectProviderFamily({ provider, endpoint });
  const host = safeHost(endpoint);
  const acct = String(accountScope || 'default').slice(0, 40).replace(/[^a-z0-9_.:-]/gi, '_');
  const modelPart = sharePoolAcrossModels ? '*' : (String(model || '*').toLowerCase().slice(0, 80).replace(/[^a-z0-9_.:/-]/gi, '_'));
  return `${family}:${host}:${acct}:${modelPart}`;
}

function safeEndpointPath(endpoint) {
  if (!endpoint) return '';
  try {
    const p = new URL(endpoint).pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    return p ? p.slice(0, 60).replace(/[^a-z0-9_./-]/gi, '_') : '';
  } catch {
    return '';
  }
}

/**
 * Resolve all applicable hierarchical rate-limit pool keys for a request:
 * - org parent pool (when orgScope is known/learned from provider headers)
 * - account primary pool (preserves shared pool across models by default)
 * - model child pool (when explicitly requested or learned from a model-scoped 429)
 * - endpoint child pool (when endpoint-scoped throttling is requested)
 * Returned in deterministic sorted order for deadlock-free multi-pool locking.
 */
export function resolveHierarchicalPoolKeys({
  provider = 'unknown',
  endpoint = '',
  accountScope = 'default',
  model = '',
  orgScope = null,
  endpointScope = null,
  sharePoolAcrossModels = true,
  enforceModelScope = false,
  enforceEndpointScope = false
} = {}) {
  const family = detectProviderFamily({ provider, endpoint });
  const host = safeHost(endpoint);
  const acct = String(accountScope || 'default').slice(0, 40).replace(/[^a-z0-9_.:-]/gi, '_');
  const entries = new Map();

  // Primary account pool (matches resolvePoolKey format for backward compatibility).
  const primaryKey = resolvePoolKey({ provider, endpoint, accountScope, model, sharePoolAcrossModels });
  entries.set(primaryKey, { poolKey: primaryKey, scopeLevel: sharePoolAcrossModels ? 'account' : 'model' });

  // Organization parent pool when orgScope is known and distinct from accountScope.
  if (orgScope) {
    const safeOrg = String(orgScope).slice(0, 40).replace(/[^a-z0-9_.:-]/gi, '_');
    const orgKey = `${family}:${host}:${safeOrg}:*`;
    if (!entries.has(orgKey)) {
      entries.set(orgKey, { poolKey: orgKey, scopeLevel: 'org' });
    }
  }

  // Model-specific child pool when account pool is shared AND model-scoped constraint applies.
  if (sharePoolAcrossModels && enforceModelScope && model) {
    const safeModel = String(model).toLowerCase().slice(0, 80).replace(/[^a-z0-9_.:/-]/gi, '_');
    const modelKey = `${family}:${host}:${acct}:model:${safeModel}`;
    if (!entries.has(modelKey)) {
      entries.set(modelKey, { poolKey: modelKey, scopeLevel: 'model' });
    }
  }

  // Endpoint-specific child pool when explicitly scoped.
  const ep = endpointScope || (enforceEndpointScope ? safeEndpointPath(endpoint) : '');
  if (ep) {
    const safeEp = String(ep).toLowerCase().slice(0, 60).replace(/[^a-z0-9_./-]/gi, '_');
    const epKey = `${family}:${host}:${acct}:ep:${safeEp}`;
    if (!entries.has(epKey)) {
      entries.set(epKey, { poolKey: epKey, scopeLevel: 'endpoint' });
    }
  }

  return [...entries.values()].sort((a, b) => a.poolKey.localeCompare(b.poolKey));
}

/**
 * Hash an API key fingerprint for safe account-pool separation without ever storing/logging the key.
 */
export function hashAccountFingerprint(secret) {
  if (!secret || typeof secret !== 'string') return 'default';
  return `k_${createHash('sha256').update(secret).digest('hex').slice(0, 12)}`;
}

function createEmptyWindowState() {
  return {
    requests: [], // [{ at, tokens, inputTokens, outputTokens }]
    dayRequests: [], // [{ at, tokens }]
    lastPruneAt: 0
  };
}

function createPoolState(poolKey, { provider = 'unknown', endpoint = '', accountScope = 'default', model = '', sharePoolAcrossModels = true, scopeLevel = 'account', nowMs = Date.now(), config = {} } = {}) {
  const startConc = Number.isInteger(config.adaptiveStartConcurrency) ? config.adaptiveStartConcurrency : DEFAULT_ADAPTIVE_START_CONCURRENCY;
  return {
    poolKey,
    provider: detectProviderFamily({ provider, endpoint }),
    host: safeHost(endpoint),
    accountScope,
    scopeLevel,
    orgScopeHint: null,
    scopedModels: new Set(),
    scopedEndpoints: new Set(),
    modelsSeen: model ? new Set([String(model)]) : new Set(),
    sharePoolAcrossModels,
    mode: REGULATION_MODES.ADAPTIVE,
    dimensions: {
      rpm: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: WINDOW_MINUTE_MS }),
      rpd: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: WINDOW_DAY_MS }),
      tpm: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: WINDOW_MINUTE_MS }),
      tpd: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: WINDOW_DAY_MS }),
      inputTpm: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: WINDOW_MINUTE_MS }),
      outputTpm: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: WINDOW_MINUTE_MS }),
      concurrency: makeDimension({ source: LIMIT_SOURCE.UNKNOWN }),
      burstRps: makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: 1000 }),
      monthlyQuota: makeDimension({ source: LIMIT_SOURCE.UNKNOWN })
    },
    adaptive: {
      concurrencyLimit: startConc,
      minSpacingMs: 0,
      lastDispatchAt: 0,
      consecutiveSuccesses: 0,
      consecutiveThrottles: 0,
      estimatedRpm: null,
      estimatedTpm: null,
      lastRampAt: nowMs,
      lastThrottleAt: 0
    },
    windows: createEmptyWindowState(),
    cooldownUntil: 0,
    cooldownSource: LIMIT_SOURCE.UNKNOWN,
    lastThrottle: null,
    activeCount: 0,
    activeStreamCount: 0,
    reservedInputTokens: 0,
    reservedOutputTokens: 0,
    stats: {
      totalRequests: 0,
      totalSucceeded: 0,
      totalFailed: 0,
      throttleEvents: 0,
      retryCount: 0,
      quotaErrors: 0,
      overloadEvents: 0,
      timeoutCount: 0,
      queuedTotal: 0,
      totalWaitMs: 0,
      maxWaitMs: 0
    },
    health: 'healthy',
    lastObservedAt: 0,
    lastPersistedAt: 0,
    dirty: false,
    queue: [],
    draining: false,
    recentDecisions: []
  };
}

function pruneWindows(pool, nowMs) {
  const minCutoff = nowMs - WINDOW_MINUTE_MS;
  const dayCutoff = nowMs - WINDOW_DAY_MS;
  while (pool.windows.requests.length > 0 && pool.windows.requests[0].at <= minCutoff) {
    pool.windows.requests.shift();
  }
  while (pool.windows.dayRequests.length > 0 && pool.windows.dayRequests[0].at <= dayCutoff) {
    pool.windows.dayRequests.shift();
  }
  pool.windows.lastPruneAt = nowMs;
}

function summarizeWindowUsage(pool, nowMs) {
  pruneWindows(pool, nowMs);
  let rpmUsed = pool.windows.requests.length;
  let tpmUsed = 0;
  let inputTpmUsed = 0;
  let outputTpmUsed = 0;
  let rpsUsed = 0;
  const secCutoff = nowMs - 1000;
  for (const r of pool.windows.requests) {
    tpmUsed += r.tokens || 0;
    inputTpmUsed += r.inputTokens || 0;
    outputTpmUsed += r.outputTokens || 0;
    if (r.at > secCutoff) rpsUsed += 1;
  }
  let rpdUsed = pool.windows.dayRequests.length;
  let tpdUsed = 0;
  for (const r of pool.windows.dayRequests) {
    tpdUsed += r.tokens || 0;
  }
  return {
    rpmUsed,
    tpmUsed,
    inputTpmUsed,
    outputTpmUsed,
    rpsUsed,
    rpdUsed,
    tpdUsed,
    source: LIMIT_SOURCE.LOCAL
  };
}

function isDimensionActive(dim, nowMs) {
  if (!dim || dim.source === LIMIT_SOURCE.UNKNOWN) return false;
  if (dim.limit === null && dim.remaining === null) return false;
  return true;
}

function hasConfirmedLimits(pool) {
  return Object.values(pool.dimensions).some(d => d && d.source === LIMIT_SOURCE.CONFIRMED && (d.limit !== null || d.remaining !== null));
}

function computePoolMode(pool, nowMs) {
  if (pool.cooldownUntil > nowMs) return REGULATION_MODES.COOLDOWN;
  const confirmed = hasConfirmedLimits(pool);
  const hasEstimates = Number.isFinite(pool.adaptive.estimatedRpm) || Number.isFinite(pool.adaptive.estimatedTpm);
  if (confirmed && hasEstimates) return REGULATION_MODES.HYBRID;
  if (confirmed) return REGULATION_MODES.PROVIDER_INFORMED;
  return REGULATION_MODES.ADAPTIVE;
}

function makeAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request cancelled before completion.');
  err.name = 'AbortError';
  err.code = 'REQUEST_ABORTED';
  err.retryable = false;
  return err;
}

function makeDeadlineError(message = 'Task deadline reached before API request could execute.') {
  const err = new Error(message);
  err.name = 'DeadlineExceededError';
  err.code = 'DEADLINE_EXCEEDED';
  err.retryable = false;
  return err;
}

function sleepWithSignal(ms, signal = null) {
  const delay = Math.max(0, Math.round(ms));
  if (delay === 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delay);
    const onAbort = () => {
      cleanup();
      reject(makeAbortError(signal));
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryableFailure(error, metadata, { isStream = false, streamStarted = false, isAmbiguousTimeout = false, retryOnAmbiguousTimeout = false, idempotent = true } = {}) {
  // Never blindly replay a stream once tokens started flowing to the caller.
  if (isStream && streamStarted) return false;
  // Never blindly duplicate an ambiguous timed-out non-idempotent operation.
  if (isAmbiguousTimeout && (!retryOnAmbiguousTimeout || !idempotent)) return false;
  // Respect explicit provider x-should-retry header when present.
  if (metadata?.shouldRetryHint === false) return false;
  if (metadata?.hints?.isQuotaExhausted) return false;

  const status = Number(error?.details?.status || error?.status || 0);
  if ([400, 401, 403, 404, 410, 422, 402].includes(status)) return false;
  if (metadata?.hints?.isRateLimit || status === 429) return true;
  if (metadata?.hints?.isOverloaded || status === 529 || status === 503) return true;
  if (status === 408 || status === 425 || (status >= 500 && status <= 599)) return true;

  const code = String(error?.code || '');
  if (code === 'PROVIDER_AUTH_FAILED' || code === 'PROVIDER_BAD_REQUEST' || code === 'PROVIDER_QUOTA_OR_PAYMENT' || code === 'PROVIDER_MODEL_UNAVAILABLE' || code === 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND' || code === 'PROVIDER_NOT_CONFIGURED' || code === 'PROVIDER_UNSUPPORTED') {
    return false;
  }
  if (code === 'PROVIDER_TRANSIENT' || code === 'PROVIDER_UNREACHABLE') return true;
  if (code === 'PROVIDER_TIMEOUT' && (retryOnAmbiguousTimeout && idempotent)) return true;
  return Boolean(error?.retryable && !isAmbiguousTimeout);
}

/**
 * Centralized, provider-agnostic API Traffic & Rate Regulation Service.
 * Coordinates every LLM request across EMMA's tasks, agents, screening, review,
 * rethink, notifications, and background work.
 */
export class ApiTrafficRegulator {
  constructor({
    store = null,
    logger = null,
    now = () => Date.now(),
    sleep = sleepWithSignal,
    random = () => Math.random(),
    config = {},
    onDiagnosticNotification = null
  } = {}) {
    this.store = store;
    this.logger = logger;
    this.now = now;
    this.sleep = sleep;
    this.random = random;
    this.onDiagnosticNotification = onDiagnosticNotification;
    this._explicitAdaptiveStart = Number.isInteger(config.adaptiveStartConcurrency);
    this.config = {
      enabled: config.enabled !== false,
      sharePoolAcrossModels: config.sharePoolAcrossModels !== false,
      adaptiveStartConcurrency: Number.isInteger(config.adaptiveStartConcurrency) ? Math.max(1, config.adaptiveStartConcurrency) : DEFAULT_ADAPTIVE_START_CONCURRENCY,
      adaptiveMinConcurrency: Number.isInteger(config.adaptiveMinConcurrency) ? Math.max(1, config.adaptiveMinConcurrency) : DEFAULT_ADAPTIVE_MIN_CONCURRENCY,
      adaptiveMaxConcurrency: Number.isInteger(config.adaptiveMaxConcurrency) ? Math.max(1, config.adaptiveMaxConcurrency) : DEFAULT_ADAPTIVE_MAX_CONCURRENCY,
      safetyHeadroomPct: Number.isFinite(config.safetyHeadroomPct) ? Math.max(0, Math.min(0.4, config.safetyHeadroomPct)) : 0.05,
      defaultMaxRetries: Number.isInteger(config.defaultMaxRetries) ? Math.max(0, Math.min(6, config.defaultMaxRetries)) : 3,
      maxRetryWaitMs: Number.isFinite(config.maxRetryWaitMs) ? Math.max(500, config.maxRetryWaitMs) : DEFAULT_MAX_RETRY_WAIT_MS,
      baseBackoffMs: Number.isFinite(config.baseBackoffMs) ? Math.max(25, config.baseBackoffMs) : 500,
      staleProfileMs: Number.isFinite(config.staleProfileMs) ? Math.max(60_000, config.staleProfileMs) : DEFAULT_STALE_PROFILE_MS,
      reservationTtlMs: Number.isFinite(config.reservationTtlMs) ? Math.max(5_000, config.reservationTtlMs) : DEFAULT_RESERVATION_TTL_MS,
      agingMs: Number.isFinite(config.agingMs) ? Math.max(100, config.agingMs) : 5_000,
      notificationCooldownMs: Number.isFinite(config.notificationCooldownMs) ? Math.max(1_000, config.notificationCooldownMs) : DEFAULT_NOTIFICATION_COOLDOWN_MS,
      rampUpSuccessThreshold: Number.isInteger(config.rampUpSuccessThreshold) ? Math.max(2, config.rampUpSuccessThreshold) : 8,
      rampUpMinIntervalMs: Number.isFinite(config.rampUpMinIntervalMs) ? Math.max(500, config.rampUpMinIntervalMs) : 10_000,
      enableCrossProcessCoordination: config.enableCrossProcessCoordination !== false
    };
    this.pools = new Map();
    this.lastNotificationAt = new Map();
    this.globalDecisions = [];
    this.loadedFromStore = false;
    this.wakeTimers = new Map();
    this.pid = process.pid;
    this.instanceId = randomUUID();
    this.closed = false;
    this.contextTelemetry = new ModelContextTelemetry({
      store,
      logger,
      now,
      config: config.context || config,
      onWarning: (warning) => {
        if (warning.severity === 'error' || warning.severity === 'high') {
          this.logger?.warn?.('CONTEXT', warning.message, {
            code: warning.code,
            provider: warning.provider,
            model: warning.model,
            taskId: warning.taskId?.slice?.(0, 8) || null
          });
        }
      }
    });
    this._hydrateFromStore();
  }

  getModelCapacity(opts = {}) {
    return this.contextTelemetry.getModelCapacity(opts);
  }

  evaluateContext(opts = {}) {
    return this.contextTelemetry.evaluateContext(opts);
  }

  estimateContextUsage(opts = {}) {
    return this.contextTelemetry.evaluateContext(opts);
  }

  setModelMetadataOverride(opts = {}) {
    return this.contextTelemetry.setModelMetadataOverride(opts);
  }

  clearModelMetadataOverride(opts = {}) {
    return this.contextTelemetry.clearModelMetadataOverride(opts);
  }

  async discoverModelMetadata(opts = {}) {
    return this.contextTelemetry.discoverModelMetadata(opts);
  }

  async countTokensWithProvider(opts = {}) {
    return this.contextTelemetry.countTokensWithProvider(opts);
  }

  contextDiagnostics() {
    return this.contextTelemetry.diagnostics();
  }

  _hydrateFromStore() {
    if (!this.store || this.loadedFromStore) return;
    this.loadedFromStore = true;
    try {
      this.store.recoverStaleApiReservations?.(this.now());
    } catch {}
    try {
      const profiles = this.store.listApiRateProfiles?.() || [];
      const nowMs = this.now();
      for (const row of profiles) {
        if (!row?.poolKey) continue;
        // Skip deeply stale observations so old failures don't permanently throttle.
        if (row.updatedAtMs && (nowMs - row.updatedAtMs) > this.config.staleProfileMs) continue;
        const pool = createPoolState(row.poolKey, {
          provider: row.provider,
          endpoint: row.endpoint || `https://${row.host || 'default'}`,
          accountScope: row.accountScope || 'default',
          sharePoolAcrossModels: row.sharePoolAcrossModels !== false,
          nowMs,
          config: this.config
        });
        if (row.confirmedLimits && typeof row.confirmedLimits === 'object') {
          for (const [k, v] of Object.entries(row.confirmedLimits)) {
            if (pool.dimensions[k] && v && typeof v === 'object') {
              // Do not trust stale `remaining` counts from before restart; keep confirmed `limit` only if fresh enough.
              const ageMs = nowMs - (row.lastObservedAtMs || row.updatedAtMs || 0);
              const freshWindow = v.resetAt && v.resetAt > nowMs;
              pool.dimensions[k] = makeDimension({
                limit: v.limit,
                remaining: freshWindow ? v.remaining : null,
                resetAt: freshWindow ? v.resetAt : null,
                source: v.source || LIMIT_SOURCE.CONFIRMED,
                windowMs: v.windowMs || pool.dimensions[k].windowMs
              });
              if (ageMs > this.config.staleProfileMs && v.source === LIMIT_SOURCE.ESTIMATED) {
                pool.dimensions[k] = makeDimension({ source: LIMIT_SOURCE.UNKNOWN, windowMs: pool.dimensions[k].windowMs });
              }
            }
          }
        }
        if (row.adaptiveState && typeof row.adaptiveState === 'object') {
          pool.adaptive = {
            ...pool.adaptive,
            ...row.adaptiveState,
            lastDispatchAt: 0,
            consecutiveThrottles: 0
          };
        }
        if (row.cooldownUntilMs && row.cooldownUntilMs > nowMs) {
          pool.cooldownUntil = row.cooldownUntilMs;
          pool.cooldownSource = row.cooldownSource && row.cooldownSource !== LIMIT_SOURCE.UNKNOWN
            ? row.cooldownSource
            : (row.lastThrottle?.source || LIMIT_SOURCE.CONFIRMED);
        }
        if (row.lastThrottle && typeof row.lastThrottle === 'object') {
          pool.lastThrottle = row.lastThrottle;
        }
        if (row.health) pool.health = row.health;
        if (row.lastObservedAtMs) pool.lastObservedAt = row.lastObservedAtMs;
        pool.mode = computePoolMode(pool, nowMs);
        this.pools.set(pool.poolKey, pool);
      }
    } catch (err) {
      this.logger?.warn?.('RATE_LIMIT', 'Failed to hydrate persisted API rate profiles', { error: err?.message });
    }
  }

  _persistPool(pool, { force = false } = {}) {
    if (!this.store?.saveApiRateProfile) return;
    const nowMs = this.now();
    if (!force && !pool.dirty) return;
    if (!force && (nowMs - pool.lastPersistedAt) < 1000) return;
    pool.dirty = false;
    pool.lastPersistedAt = nowMs;
    try {
      const dimsToSave = {};
      for (const [k, v] of Object.entries(pool.dimensions)) {
        if (v && v.source !== LIMIT_SOURCE.UNKNOWN) dimsToSave[k] = v;
      }
      this.store.saveApiRateProfile({
        poolKey: pool.poolKey,
        provider: pool.provider,
        accountScope: pool.accountScope,
        modelScope: pool.sharePoolAcrossModels ? '*' : [...pool.modelsSeen].slice(0, 4).join(','),
        sharePoolAcrossModels: pool.sharePoolAcrossModels,
        mode: computePoolMode(pool, nowMs),
        confirmedLimits: dimsToSave,
        localUsage: summarizeWindowUsage(pool, nowMs),
        adaptiveState: {
          concurrencyLimit: pool.adaptive.concurrencyLimit,
          minSpacingMs: pool.adaptive.minSpacingMs,
          estimatedRpm: pool.adaptive.estimatedRpm,
          estimatedTpm: pool.adaptive.estimatedTpm,
          consecutiveSuccesses: pool.adaptive.consecutiveSuccesses
        },
        cooldownUntilMs: pool.cooldownUntil > nowMs ? pool.cooldownUntil : 0,
        cooldownSource: pool.cooldownUntil > nowMs ? (pool.cooldownSource || LIMIT_SOURCE.UNKNOWN) : LIMIT_SOURCE.UNKNOWN,
        lastThrottle: pool.lastThrottle,
        health: pool.health,
        lastObservedAtMs: pool.lastObservedAt,
        updatedAtMs: nowMs
      });
    } catch {}
  }

  _recordDecision(pool, action, reason, extra = {}) {
    const safeExtra = {};
    for (const [k, v] of Object.entries(extra || {})) {
      safeExtra[k] = typeof v === 'string' ? redact(v).slice(0, 200) : v;
    }
    const entry = {
      at: new Date(this.now()).toISOString(),
      poolKey: pool.poolKey,
      provider: pool.provider,
      scopeLevel: pool.scopeLevel || 'account',
      action,
      reason: redact(String(reason || '')).slice(0, 120),
      ...safeExtra
    };
    pool.recentDecisions.push(entry);
    if (pool.recentDecisions.length > DEFAULT_DECISION_HISTORY_LIMIT) pool.recentDecisions.shift();
    this.globalDecisions.push(entry);
    if (this.globalDecisions.length > DEFAULT_DECISION_HISTORY_LIMIT) this.globalDecisions.shift();
    if (this.store?.recordApiRateEvent && ['throttle', 'cooldown', 'limit_change', 'quota_exhausted', 'retry'].includes(action)) {
      try {
        this.store.recordApiRateEvent(entry);
      } catch {}
    }
  }

  _notify(pool, code, severity, summary, details = {}) {
    const dedupeKey = `${pool.poolKey}:${code}`;
    const nowMs = this.now();
    const lastAt = this.lastNotificationAt.get(dedupeKey) || 0;
    if (nowMs - lastAt < this.config.notificationCooldownMs) return;
    this.lastNotificationAt.set(dedupeKey, nowMs);

    try {
      this.store?.diagnostic?.({
        level: severity,
        code,
        summary,
        details: { poolKey: pool.poolKey, provider: pool.provider, ...details }
      });
    } catch {}
    if (severity === 'error' || severity === 'warn') {
      this.logger?.[severity]?.('RATE_LIMIT', summary, { pool: pool.poolKey, provider: pool.provider, ...details });
    }
    if (typeof this.onDiagnosticNotification === 'function') {
      try {
        this.onDiagnosticNotification({ code, severity, summary, poolKey: pool.poolKey, provider: pool.provider, details });
      } catch {}
    }
  }

  getOrCreatePool({ provider = 'unknown', endpoint = '', accountScope = 'default', model = '', sharePoolAcrossModels = null, scopeLevel = 'account', poolKeyOverride = null } = {}) {
    const share = typeof sharePoolAcrossModels === 'boolean' ? sharePoolAcrossModels : this.config.sharePoolAcrossModels;
    const poolKey = poolKeyOverride || resolvePoolKey({ provider, endpoint, accountScope, model, sharePoolAcrossModels: share });
    let pool = this.pools.get(poolKey);
    if (!pool) {
      pool = createPoolState(poolKey, { provider, endpoint, accountScope, model, sharePoolAcrossModels: share, scopeLevel, nowMs: this.now(), config: this.config });
      this.pools.set(poolKey, pool);
    } else {
      if (model) pool.modelsSeen.add(String(model));
      if (scopeLevel && pool.scopeLevel !== scopeLevel && poolKeyOverride) pool.scopeLevel = scopeLevel;
    }
    return pool;
  }

  /**
   * Resolve all applicable hierarchical pool objects for a request in deterministic order:
   * org parent (if known/learned), primary account pool, model child (if scoped), endpoint child (if scoped).
   */
  resolveApplicablePools({ provider = 'unknown', endpoint = '', accountScope = 'default', model = '', orgScope = null, endpointScope = null, sharePoolAcrossModels = null, enforceModelScope = false, enforceEndpointScope = false } = {}) {
    const share = typeof sharePoolAcrossModels === 'boolean' ? sharePoolAcrossModels : this.config.sharePoolAcrossModels;
    const primary = this.getOrCreatePool({ provider, endpoint, accountScope, model, sharePoolAcrossModels: share, scopeLevel: share ? 'account' : 'model' });
    const effectiveOrgScope = orgScope || primary.orgScopeHint || null;
    const modelLc = model ? String(model).toLowerCase() : '';
    const needModelScope = Boolean(enforceModelScope || (share && modelLc && primary.scopedModels.has(modelLc)));
    const epPath = safeEndpointPath(endpoint);
    const needEndpointScope = Boolean(enforceEndpointScope || endpointScope || (epPath && primary.scopedEndpoints.has(epPath)));

    const keySpecs = resolveHierarchicalPoolKeys({
      provider,
      endpoint,
      accountScope,
      model,
      orgScope: effectiveOrgScope,
      endpointScope: endpointScope || (needEndpointScope ? epPath : null),
      sharePoolAcrossModels: share,
      enforceModelScope: needModelScope,
      enforceEndpointScope: needEndpointScope
    });

    const pools = keySpecs.map(spec => this.getOrCreatePool({
      provider,
      endpoint,
      accountScope: spec.scopeLevel === 'org' && effectiveOrgScope ? effectiveOrgScope : accountScope,
      model,
      sharePoolAcrossModels: spec.scopeLevel === 'model' ? false : share,
      scopeLevel: spec.scopeLevel,
      poolKeyOverride: spec.poolKey
    }));
    return { primary, pools };
  }

  _readCrossProcessActive(pool, nowMs) {
    if (!this.config.enableCrossProcessCoordination || !this.store?.countActiveApiReservations) {
      return { otherActive: 0, otherInputTokens: 0, otherOutputTokens: 0 };
    }
    try {
      const snap = this.store.countActiveApiReservations(pool.poolKey, {
        excludePid: this.pid,
        excludeInstance: this.instanceId,
        nowMs
      });
      return {
        otherActive: Number(snap?.activeCount || 0),
        otherInputTokens: Number(snap?.reservedInputTokens || 0),
        otherOutputTokens: Number(snap?.reservedOutputTokens || 0)
      };
    } catch {
      return { otherActive: 0, otherInputTokens: 0, otherOutputTokens: 0 };
    }
  }

  _effectiveConcurrencyForPool(pool, priorityRank = REQUEST_PRIORITY.normal) {
    const confirmedConc = pool.dimensions.concurrency;
    if (confirmedConc.source === LIMIT_SOURCE.CONFIRMED && confirmedConc.limit !== null) {
      return { limit: Math.max(1, confirmedConc.limit), reason: 'confirmed_concurrency' };
    }
    const base = pool.adaptive.concurrencyLimit;
    const interactiveHeadroom = (
      !this._explicitAdaptiveStart
      && priorityRank <= REQUEST_PRIORITY.interactive
      && pool.stats.throttleEvents === 0
      && pool.stats.overloadEvents === 0
      && pool.cooldownUntil <= this.now()
    ) ? 1 : 0;
    return { limit: base + interactiveHeadroom, reason: 'adaptive_concurrency' };
  }

  /**
   * Decide whether a request can be admitted right now or how long to wait.
   * Returns { allowed: true } or { allowed: false, waitMs, reason }.
   */
  _evaluateAdmission(pool, { estInputTokens = 0, estOutputTokens = 0, priorityRank = REQUEST_PRIORITY.normal } = {}, nowMs = this.now()) {
    const estTotal = estInputTokens + estOutputTokens;

    // 1. Active provider cooldown (429/529 Retry-After or reset timestamp).
    if (pool.cooldownUntil > nowMs) {
      return {
        allowed: false,
        waitMs: pool.cooldownUntil - nowMs,
        reason: 'cooldown',
        source: pool.cooldownSource || LIMIT_SOURCE.CONFIRMED,
        blockedByPoolKey: pool.poolKey,
        scopeLevel: pool.scopeLevel || 'account'
      };
    }

    const cross = this._readCrossProcessActive(pool, nowMs);
    const totalActive = pool.activeCount + cross.otherActive;
    const totalReservedIn = pool.reservedInputTokens + cross.otherInputTokens;
    const totalReservedOut = pool.reservedOutputTokens + cross.otherOutputTokens;
    const totalReserved = totalReservedIn + totalReservedOut;

    // 2. Confirmed concurrency limit or adaptive concurrency limit (+1 interactive headroom only while healthy & unthrottled).
    const conc = this._effectiveConcurrencyForPool(pool, priorityRank);
    if (totalActive >= conc.limit) {
      return {
        allowed: false,
        waitMs: 50,
        reason: conc.reason
      };
    }

    const local = summarizeWindowUsage(pool, nowMs);
    const headroom = this.config.safetyHeadroomPct;

    // 3. Confirmed provider-reported remaining headers (only trust when resetAt hasn't passed).
    const rpm = pool.dimensions.rpm;
    if (rpm.source === LIMIT_SOURCE.CONFIRMED) {
      const resetInFuture = rpm.resetAt && rpm.resetAt > nowMs;
      if (resetInFuture && rpm.remaining !== null && (rpm.remaining - totalActive) <= 0) {
        return { allowed: false, waitMs: Math.max(10, rpm.resetAt - nowMs), reason: 'confirmed_rpm_exhausted' };
      }
      if (rpm.limit !== null && rpm.limit > 0) {
        const cap = Math.max(1, Math.floor(rpm.limit * (1 - headroom)));
        if (local.rpmUsed + totalActive >= cap) {
          const oldest = pool.windows.requests[0];
          const waitMs = oldest ? Math.max(10, (oldest.at + WINDOW_MINUTE_MS) - nowMs) : 1000;
          return { allowed: false, waitMs, reason: 'confirmed_rpm_window' };
        }
      }
    }

    // 4. Confirmed RPD limit.
    const rpd = pool.dimensions.rpd;
    if (rpd.source === LIMIT_SOURCE.CONFIRMED) {
      if (rpd.resetAt && rpd.resetAt > nowMs && rpd.remaining !== null && (rpd.remaining - totalActive) <= 0) {
        return { allowed: false, waitMs: Math.max(50, rpd.resetAt - nowMs), reason: 'confirmed_rpd_exhausted' };
      }
      if (rpd.limit !== null && rpd.limit > 0 && local.rpdUsed + totalActive >= rpd.limit) {
        const oldest = pool.windows.dayRequests[0];
        const waitMs = oldest ? Math.max(50, (oldest.at + WINDOW_DAY_MS) - nowMs) : 60_000;
        return { allowed: false, waitMs, reason: 'confirmed_rpd_window' };
      }
    }

    // 5. Confirmed TPM limit (total tokens).
    const tpm = pool.dimensions.tpm;
    if (tpm.source === LIMIT_SOURCE.CONFIRMED) {
      const resetInFuture = tpm.resetAt && tpm.resetAt > nowMs;
      if (resetInFuture && tpm.remaining !== null && (tpm.remaining - totalReserved) < estTotal) {
        // Still allow if nothing else is in flight and this single request exceeds remaining only slightly? Wait for reset.
        return { allowed: false, waitMs: Math.max(10, tpm.resetAt - nowMs), reason: 'confirmed_tpm_exhausted' };
      }
      if (tpm.limit !== null && tpm.limit > 0 && estTotal > 0) {
        const cap = Math.max(estTotal, Math.floor(tpm.limit * (1 - headroom)));
        // Never deadlock a single huge request when the window is empty.
        if ((local.tpmUsed > 0 || totalReserved > 0) && (local.tpmUsed + totalReserved + estTotal) > cap) {
          const oldest = pool.windows.requests[0];
          const waitMs = oldest ? Math.max(10, (oldest.at + WINDOW_MINUTE_MS) - nowMs) : 1000;
          return { allowed: false, waitMs, reason: 'confirmed_tpm_window' };
        }
      }
    }

    // 6. Confirmed Input / Output TPM (Anthropic native).
    const inTpm = pool.dimensions.inputTpm;
    if (inTpm.source === LIMIT_SOURCE.CONFIRMED && inTpm.resetAt && inTpm.resetAt > nowMs && inTpm.remaining !== null && (inTpm.remaining - totalReservedIn) < estInputTokens) {
      return { allowed: false, waitMs: Math.max(10, inTpm.resetAt - nowMs), reason: 'confirmed_input_tpm_exhausted' };
    }
    const outTpm = pool.dimensions.outputTpm;
    if (outTpm.source === LIMIT_SOURCE.CONFIRMED && outTpm.resetAt && outTpm.resetAt > nowMs && outTpm.remaining !== null && (outTpm.remaining - totalReservedOut) < estOutputTokens) {
      return { allowed: false, waitMs: Math.max(10, outTpm.resetAt - nowMs), reason: 'confirmed_output_tpm_exhausted' };
    }

    // 7. Confirmed TPD limit.
    const tpd = pool.dimensions.tpd;
    if (tpd.source === LIMIT_SOURCE.CONFIRMED) {
      if (tpd.resetAt && tpd.resetAt > nowMs && tpd.remaining !== null && (tpd.remaining - totalReserved) < estTotal) {
        return { allowed: false, waitMs: Math.max(50, tpd.resetAt - nowMs), reason: 'confirmed_tpd_exhausted' };
      }
      if (tpd.limit !== null && tpd.limit > 0 && (local.tpdUsed > 0 || totalReserved > 0) && (local.tpdUsed + totalReserved + estTotal) > tpd.limit) {
        const oldest = pool.windows.dayRequests[0];
        const waitMs = oldest ? Math.max(50, (oldest.at + WINDOW_DAY_MS) - nowMs) : 60_000;
        return { allowed: false, waitMs, reason: 'confirmed_tpd_window' };
      }
    }

    // 8. Adaptive learned RPM/TPM ceiling (NVIDIA / unknown providers without remaining headers).
    if (rpm.source !== LIMIT_SOURCE.CONFIRMED && Number.isFinite(pool.adaptive.estimatedRpm) && pool.adaptive.estimatedRpm > 0) {
      if (local.rpmUsed + totalActive >= Math.max(1, Math.floor(pool.adaptive.estimatedRpm))) {
        const oldest = pool.windows.requests[0];
        const waitMs = oldest ? Math.max(10, (oldest.at + WINDOW_MINUTE_MS) - nowMs) : 1000;
        return { allowed: false, waitMs, reason: 'adaptive_rpm_pacing' };
      }
    }
    if (tpm.source !== LIMIT_SOURCE.CONFIRMED && Number.isFinite(pool.adaptive.estimatedTpm) && pool.adaptive.estimatedTpm > 0) {
      if ((local.tpmUsed > 0 || totalReserved > 0) && (local.tpmUsed + totalReserved + estTotal) > pool.adaptive.estimatedTpm) {
        const oldest = pool.windows.requests[0];
        const waitMs = oldest ? Math.max(10, (oldest.at + WINDOW_MINUTE_MS) - nowMs) : 1000;
        return { allowed: false, waitMs, reason: 'adaptive_tpm_pacing' };
      }
    }

    // 9. Adaptive burst smoothing (only non-zero when provider recently throttled bursts or spacing is learned).
    if (pool.adaptive.minSpacingMs > 0 && pool.adaptive.lastDispatchAt > 0) {
      const elapsed = nowMs - pool.adaptive.lastDispatchAt;
      if (elapsed < pool.adaptive.minSpacingMs) {
        return { allowed: false, waitMs: pool.adaptive.minSpacingMs - elapsed, reason: 'burst_smoothing' };
      }
    }

    return { allowed: true, waitMs: 0, reason: 'capacity_available' };
  }

  _scheduleDrain(pool, delayMs = 25) {
    if (this.closed || this.wakeTimers.has(pool.poolKey)) return;
    // Do not artificially poll every 5s during long provider-confirmed cooldowns.
    const wait = Math.max(5, Math.min(delayMs, MAX_SAFE_DRAIN_TIMER_MS));
    const timer = setTimeout(() => {
      this.wakeTimers.delete(pool.poolKey);
      if (!this.closed) this._drainQueue(pool);
    }, wait);
    this.wakeTimers.set(pool.poolKey, timer);
  }

  _enqueue(pool, entry) {
    pool.stats.queuedTotal += 1;
    pool.queue.push(entry);
    this._drainQueue(pool);
  }

  _drainQueue(pool) {
    if (pool.draining) return;
    pool.draining = true;
    try {
      while (pool.queue.length > 0) {
        const nowMs = this.now();
        // Clean cancelled or deadline-exceeded waiters first.
        for (let i = pool.queue.length - 1; i >= 0; i -= 1) {
          const item = pool.queue[i];
          if (item.signal?.aborted) {
            pool.queue.splice(i, 1);
            item.cleanup?.();
            item.reject(makeAbortError(item.signal));
          } else if (item.deadlineAt && nowMs >= item.deadlineAt) {
            pool.queue.splice(i, 1);
            item.cleanup?.();
            item.reject(makeDeadlineError());
          }
        }
        if (pool.queue.length === 0) break;

        // Sort with priority + anti-starvation aging.
        pool.queue.sort((a, b) => {
          const ageA = Math.floor((nowMs - a.enqueuedAt) / this.config.agingMs);
          const ageB = Math.floor((nowMs - b.enqueuedAt) / this.config.agingMs);
          const effA = a.priorityRank - ageA;
          const effB = b.priorityRank - ageB;
          if (effA !== effB) return effA - effB;
          return a.enqueuedAt - b.enqueuedAt;
        });

        const next = pool.queue[0];
        const poolsForReq = next.pools && next.pools.length > 0 ? next.pools : [pool];
        const decision = this._evaluateHierarchicalAdmission(poolsForReq, {
          estInputTokens: next.estInputTokens,
          estOutputTokens: next.estOutputTokens,
          priorityRank: next.priorityRank
        }, nowMs);

        if (!decision.allowed) {
          if (next.deadlineAt && nowMs + decision.waitMs > next.deadlineAt) {
            pool.queue.shift();
            next.cleanup?.();
            next.reject(makeDeadlineError(`API wait (${decision.waitMs}ms, ${decision.reason}) exceeds task deadline.`));
            continue;
          }
          if (!next.recordedWait) {
            next.recordedWait = true;
            this._recordDecision(pool, 'queue', decision.reason, {
              waitMs: Math.round(decision.waitMs),
              priority: next.priority,
              blockedByPoolKey: decision.blockedByPoolKey || pool.poolKey,
              scopeLevel: decision.scopeLevel || pool.scopeLevel || 'account'
            });
          }
          this._scheduleDrain(pool, decision.waitMs);
          break;
        }

        // Admit! Reserve slot atomically across ALL applicable hierarchical pools (SQLite BEGIN IMMEDIATE when store is present).
        const reservation = this._tryCreateHierarchicalReservation(poolsForReq, next, nowMs);
        if (!reservation.acquired) {
          this._scheduleDrain(pool, reservation.waitMs || 50);
          break;
        }

        pool.queue.shift();
        next.cleanup?.();
        const waitMs = Math.max(0, nowMs - next.enqueuedAt);
        pool.stats.totalWaitMs += waitMs;
        if (waitMs > pool.stats.maxWaitMs) pool.stats.maxWaitMs = waitMs;
        next.resolve(reservation);
      }
    } finally {
      pool.draining = false;
    }
  }

  _evaluateHierarchicalAdmission(pools, { estInputTokens = 0, estOutputTokens = 0, priorityRank = REQUEST_PRIORITY.normal } = {}, nowMs = this.now()) {
    let worstBlock = null;
    for (const p of pools) {
      const dec = this._evaluateAdmission(p, { estInputTokens, estOutputTokens, priorityRank }, nowMs);
      if (!dec.allowed) {
        const enriched = { ...dec, blockedByPoolKey: dec.blockedByPoolKey || p.poolKey, scopeLevel: dec.scopeLevel || p.scopeLevel || 'account' };
        if (!worstBlock || enriched.waitMs > worstBlock.waitMs) worstBlock = enriched;
      }
    }
    return worstBlock || { allowed: true, waitMs: 0, reason: 'capacity_available' };
  }

  _buildAtomicCheckForPool(pool, id, req, nowMs) {
    const conc = this._effectiveConcurrencyForPool(pool, req.priorityRank ?? REQUEST_PRIORITY.normal);
    const rpm = pool.dimensions.rpm;
    const remainingRpm = (rpm.source === LIMIT_SOURCE.CONFIRMED && rpm.resetAt && rpm.resetAt > nowMs && rpm.remaining !== null)
      ? rpm.remaining
      : null;
    const tpm = pool.dimensions.tpm;
    const remainingTpm = (tpm.source === LIMIT_SOURCE.CONFIRMED && tpm.resetAt && tpm.resetAt > nowMs && tpm.remaining !== null)
      ? tpm.remaining
      : null;
    return {
      id,
      poolKey: pool.poolKey,
      estInputTokens: req.estInputTokens,
      estOutputTokens: req.estOutputTokens,
      effectiveConcurrency: conc.limit,
      concurrencyReason: conc.reason,
      remainingRpm,
      rpmWaitMs: remainingRpm !== null && rpm.resetAt ? Math.max(10, rpm.resetAt - nowMs) : 1000,
      remainingTpm,
      tpmWaitMs: remainingTpm !== null && tpm.resetAt ? Math.max(10, tpm.resetAt - nowMs) : 1000
    };
  }

  _tryCreateHierarchicalReservation(pools, req, nowMs) {
    const sortedPools = [...pools].sort((a, b) => a.poolKey.localeCompare(b.poolKey));
    const idPairs = sortedPools.map(p => ({ pool: p, id: randomUUID() }));

    if (this.config.enableCrossProcessCoordination && this.store?.tryAcquireApiReservationsAtomically) {
      try {
        const checks = idPairs.map(({ pool, id }) => this._buildAtomicCheckForPool(pool, id, req, nowMs));
        const res = this.store.tryAcquireApiReservationsAtomically({
          checks,
          ownerPid: this.pid,
          ownerInstance: this.instanceId,
          taskId: req.taskId || null,
          priority: req.priority || 'normal',
          nowMs,
          expiresAtMs: nowMs + this.config.reservationTtlMs
        });
        if (!res?.acquired) {
          return {
            acquired: false,
            blockedByPoolKey: res?.blockedByPoolKey || sortedPools[0]?.poolKey,
            reason: res?.reason || 'cross_process_capacity',
            waitMs: res?.waitMs || 50
          };
        }
      } catch (err) {
        // Fall back only if DB temporarily unavailable; never silently swallow non-SQLite errors.
        this.logger?.warn?.('RATE_LIMIT', 'Atomic reservation check failed; falling back to in-process slot', { error: err?.message });
      }
    } else if (this.store?.createApiReservation) {
      for (const { pool, id } of idPairs) {
        try {
          this.store.createApiReservation({
            id,
            poolKey: pool.poolKey,
            ownerPid: this.pid,
            ownerInstance: this.instanceId,
            taskId: req.taskId || null,
            priority: req.priority || 'normal',
            estInputTokens: req.estInputTokens,
            estOutputTokens: req.estOutputTokens,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + this.config.reservationTtlMs
          });
        } catch {}
      }
    }

    const reservationEntries = idPairs.map(({ pool, id }) => {
      pool.activeCount += 1;
      if (req.isStream) pool.activeStreamCount += 1;
      pool.reservedInputTokens += req.estInputTokens;
      pool.reservedOutputTokens += req.estOutputTokens;
      pool.adaptive.lastDispatchAt = nowMs;
      pool.stats.totalRequests += 1;

      const windowEntry = {
        at: nowMs,
        tokens: req.estInputTokens + req.estOutputTokens,
        inputTokens: req.estInputTokens,
        outputTokens: req.estOutputTokens,
        reconciled: false
      };
      const dayEntry = { at: nowMs, tokens: req.estInputTokens + req.estOutputTokens, reconciled: false };
      pool.windows.requests.push(windowEntry);
      pool.windows.dayRequests.push(dayEntry);
      return { pool, id, windowEntry, dayEntry };
    });

    const primaryPool = req.primaryPool || sortedPools[0];
    const allIds = reservationEntries.map(e => e.id);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (this.store?.releaseApiReservations) {
        try { this.store.releaseApiReservations(allIds); } catch {}
      } else if (this.store?.releaseApiReservation) {
        for (const id of allIds) {
          try { this.store.releaseApiReservation(id); } catch {}
        }
      }
      for (const entry of reservationEntries) {
        entry.pool.activeCount = Math.max(0, entry.pool.activeCount - 1);
        if (req.isStream) entry.pool.activeStreamCount = Math.max(0, entry.pool.activeStreamCount - 1);
        entry.pool.reservedInputTokens = Math.max(0, entry.pool.reservedInputTokens - req.estInputTokens);
        entry.pool.reservedOutputTokens = Math.max(0, entry.pool.reservedOutputTokens - req.estOutputTokens);
        this._drainQueue(entry.pool);
      }
      if (primaryPool && !sortedPools.includes(primaryPool)) this._drainQueue(primaryPool);
    };

    const reconcileUsage = (usage) => {
      if (!usage) return;
      for (const entry of reservationEntries) {
        if (entry.windowEntry.reconciled) continue;
        entry.windowEntry.reconciled = true;
        entry.windowEntry.inputTokens = usage.inputTokens;
        entry.windowEntry.outputTokens = usage.outputTokens;
        entry.windowEntry.tokens = usage.totalTokens;
        entry.dayEntry.reconciled = true;
        entry.dayEntry.tokens = usage.totalTokens;
      }
    };

    return {
      acquired: true,
      id: allIds[0],
      ids: allIds,
      pool: primaryPool,
      pools: sortedPools,
      windowEntry: reservationEntries[0].windowEntry,
      dayEntry: reservationEntries[0].dayEntry,
      reconcileUsage,
      release
    };
  }

  _createReservation(pool, req, nowMs) {
    const res = this._tryCreateHierarchicalReservation([pool], { ...req, primaryPool: pool }, nowMs);
    return res;
  }

  _applyMetadata(pool, metadata, { ok = true, status = 0, nowMs = this.now() } = {}) {
    if (!metadata) return;
    let limitsChanged = false;

    // Update confirmed dimensions from provider headers/body.
    for (const [key, nextDim] of Object.entries(metadata.dimensions || {})) {
      if (!nextDim || !pool.dimensions[key]) continue;
      const prev = pool.dimensions[key];
      if (prev.source === LIMIT_SOURCE.CONFIRMED && nextDim.source === LIMIT_SOURCE.CONFIRMED) {
        if (prev.limit !== null && nextDim.limit !== null && prev.limit !== nextDim.limit) {
          limitsChanged = true;
          this._recordDecision(pool, 'limit_change', `${key}_changed`, { dimension: key, from: prev.limit, to: nextDim.limit });
        }
      }
      pool.dimensions[key] = {
        ...prev,
        ...nextDim,
        // Preserve previously known limit if this single response only sent remaining/reset.
        limit: nextDim.limit !== null ? nextDim.limit : prev.limit
      };
      pool.dirty = true;
    }

    if (metadata.hasConfirmedHeaders || metadata.usage) {
      pool.lastObservedAt = nowMs;
      pool.dirty = true;
    }

    if (ok) {
      pool.stats.totalSucceeded += 1;
      pool.adaptive.consecutiveSuccesses += 1;
      pool.adaptive.consecutiveThrottles = 0;

      // Clear stale cooldown on real success.
      if (pool.cooldownUntil > 0 && pool.cooldownUntil <= nowMs) {
        pool.cooldownUntil = 0;
        pool.cooldownSource = LIMIT_SOURCE.UNKNOWN;
      }

      // Gradually ramp up throughput after sustained clean successes (never exceed max).
      if (
        pool.adaptive.consecutiveSuccesses >= this.config.rampUpSuccessThreshold
        && (nowMs - pool.adaptive.lastRampAt) >= this.config.rampUpMinIntervalMs
      ) {
        pool.adaptive.consecutiveSuccesses = 0;
        pool.adaptive.lastRampAt = nowMs;
        if (pool.adaptive.concurrencyLimit < this.config.adaptiveMaxConcurrency) {
          pool.adaptive.concurrencyLimit += 1;
          pool.dirty = true;
        }
        if (pool.adaptive.minSpacingMs > 0) {
          pool.adaptive.minSpacingMs = pool.adaptive.minSpacingMs <= 50 ? 0 : Math.floor(pool.adaptive.minSpacingMs * 0.7);
          pool.dirty = true;
        }
        // Slowly relax estimated ceilings so temporary throttling doesn't stick forever.
        if (Number.isFinite(pool.adaptive.estimatedRpm)) {
          const grown = Math.ceil(pool.adaptive.estimatedRpm * 1.15);
          pool.adaptive.estimatedRpm = grown > 1000 ? null : grown;
          pool.dirty = true;
        }
      }

      // Healthy status recovery.
      if (pool.cooldownUntil <= nowMs && pool.health !== 'healthy') {
        pool.health = 'healthy';
        pool.dirty = true;
      }
    } else {
      pool.stats.totalFailed += 1;
      const hints = metadata.hints || {};

      if (hints.isQuotaExhausted) {
        pool.stats.quotaErrors += 1;
        pool.health = 'quota_exhausted';
        pool.dirty = true;
        this._recordDecision(pool, 'quota_exhausted', 'provider_quota_or_payment', { status });
        this._notify(pool, 'API_QUOTA_EXHAUSTED', 'error', `Provider ${pool.provider} reported quota or billing exhaustion.`, { status });
      } else if (hints.isRateLimit || status === 429) {
        pool.stats.throttleEvents += 1;
        pool.adaptive.consecutiveSuccesses = 0;
        pool.adaptive.consecutiveThrottles += 1;
        pool.adaptive.lastThrottleAt = nowMs;
        pool.health = 'throttled';
        pool.dirty = true;

        // Multiplicative decrease on adaptive concurrency & gentle burst smoothing.
        pool.adaptive.concurrencyLimit = Math.max(
          this.config.adaptiveMinConcurrency,
          Math.floor(pool.adaptive.concurrencyLimit * 0.6)
        );
        if (hints.isBurstLimit || !metadata.hasConfirmedHeaders) {
          pool.adaptive.minSpacingMs = Math.min(2000, Math.max(120, Math.round((pool.adaptive.minSpacingMs || 100) * 1.6)));
        }

        // Learn rolling RPM/TPM ceiling when provider lacks remaining headers (NVIDIA NIM / unknown providers).
        const local = summarizeWindowUsage(pool, nowMs);
        if (!metadata.dimensions?.rpm?.limit && local.rpmUsed >= 2) {
          const observedRpm = Math.max(1, local.rpmUsed - 1);
          pool.adaptive.estimatedRpm = Number.isFinite(pool.adaptive.estimatedRpm)
            ? Math.min(pool.adaptive.estimatedRpm, observedRpm)
            : observedRpm;
        }
        if (!metadata.dimensions?.tpm?.limit && hints.detailSnippet && /token/i.test(hints.detailSnippet) && local.tpmUsed > 0) {
          pool.adaptive.estimatedTpm = Number.isFinite(pool.adaptive.estimatedTpm)
            ? Math.min(pool.adaptive.estimatedTpm, local.tpmUsed)
            : local.tpmUsed;
        }

        // Compute cooldown from provider-confirmed Retry-After / reset timestamp WITHOUT truncating at maxRetryWaitMs.
        const rawConfirmedRetryMs = Number.isFinite(metadata.retryAfterMs) && metadata.retryAfterMs > 0
          ? Math.round(metadata.retryAfterMs)
          : (metadata.resetAt && metadata.resetAt > nowMs
            ? Math.round(metadata.resetAt - nowMs)
            : 0);
        if (rawConfirmedRetryMs > 0) {
          pool.cooldownUntil = Math.max(pool.cooldownUntil, nowMs + rawConfirmedRetryMs);
          pool.cooldownSource = LIMIT_SOURCE.CONFIRMED;
        }

        pool.lastThrottle = {
          at: new Date(nowMs).toISOString(),
          status,
          retryAfterMs: rawConfirmedRetryMs || null,
          providerRetryAfterMs: rawConfirmedRetryMs || null,
          source: rawConfirmedRetryMs > 0 ? LIMIT_SOURCE.CONFIRMED : LIMIT_SOURCE.ESTIMATED,
          scopeHint: hints.scopeHint || 'unknown',
          reason: redact(hints.detailSnippet || 'rate_limited').slice(0, 200)
        };
        this._recordDecision(pool, 'throttle', 'rate_limit_429', {
          status,
          retryAfterMs: rawConfirmedRetryMs || null,
          cooldownSource: rawConfirmedRetryMs > 0 ? LIMIT_SOURCE.CONFIRMED : LIMIT_SOURCE.ESTIMATED,
          concurrencyLimit: pool.adaptive.concurrencyLimit
        });
        if (pool.adaptive.consecutiveThrottles >= 2 || rawConfirmedRetryMs >= 5000) {
          this._notify(pool, 'API_RATE_LIMITED', 'warn', `Provider ${pool.provider} is throttling requests; pacing traffic automatically.`, { status, retryAfterMs: rawConfirmedRetryMs || null, concurrencyLimit: pool.adaptive.concurrencyLimit });
        }
      } else if (hints.isOverloaded || status === 529 || status === 503) {
        pool.stats.overloadEvents += 1;
        pool.adaptive.consecutiveSuccesses = 0;
        pool.adaptive.concurrencyLimit = Math.max(
          this.config.adaptiveMinConcurrency,
          Math.floor(pool.adaptive.concurrencyLimit * 0.7)
        );
        pool.health = 'degraded';
        pool.dirty = true;
        // Honour provider-confirmed Retry-After on 503/529 in full (never truncate).
        const rawConfirmedRetryMs = Number.isFinite(metadata.retryAfterMs) && metadata.retryAfterMs > 0
          ? Math.round(metadata.retryAfterMs)
          : 0;
        if (rawConfirmedRetryMs > 0) {
          pool.cooldownUntil = Math.max(pool.cooldownUntil, nowMs + rawConfirmedRetryMs);
          pool.cooldownSource = LIMIT_SOURCE.CONFIRMED;
        }
        this._recordDecision(pool, 'cooldown', 'provider_overloaded', {
          status,
          retryAfterMs: rawConfirmedRetryMs || null,
          cooldownSource: rawConfirmedRetryMs > 0 ? LIMIT_SOURCE.CONFIRMED : LIMIT_SOURCE.UNKNOWN
        });
      }
    }

    if (limitsChanged) {
      this._notify(pool, 'API_LIMITS_UPDATED', 'info', `Updated rate-limit profile for ${pool.provider} from fresh provider headers.`, {});
    }

    pool.mode = computePoolMode(pool, nowMs);
    this._persistPool(pool, { force: !ok || limitsChanged });
  }

  _computeRetryDelayMs(pool, metadata, attempt) {
    const info = this._computeRetryWait(pool, metadata, attempt);
    return info.delayMs;
  }

  _computeRetryWait(pool, metadata, attempt) {
    const nowMs = this.now();
    // 1. Honour provider-confirmed Retry-After in full (never shorten a mandated wait).
    if (Number.isFinite(metadata?.retryAfterMs) && metadata.retryAfterMs > 0) {
      const waitMs = Math.round(metadata.retryAfterMs);
      return { delayMs: waitMs, source: LIMIT_SOURCE.CONFIRMED, isConfirmed: true };
    }
    // 2. Honour provider-confirmed reset timestamp in full.
    if (Number.isFinite(metadata?.resetAt) && metadata.resetAt > nowMs) {
      const waitMs = Math.round(metadata.resetAt - nowMs);
      return { delayMs: waitMs, source: LIMIT_SOURCE.CONFIRMED, isConfirmed: true };
    }
    // 3. Respect active pool cooldown with its original provenance.
    if (pool.cooldownUntil > nowMs) {
      const waitMs = Math.round(pool.cooldownUntil - nowMs);
      const isConfirmed = pool.cooldownSource === LIMIT_SOURCE.CONFIRMED;
      return { delayMs: waitMs, source: pool.cooldownSource || LIMIT_SOURCE.ESTIMATED, isConfirmed };
    }
    // 4. Local estimated exponential backoff + jitter (capped at maxRetryWaitMs).
    const exp = this.config.baseBackoffMs * (2 ** Math.max(0, attempt));
    const jitter = Math.round(exp * 0.25 * this.random());
    return {
      delayMs: Math.min(Math.round(exp + jitter), this.config.maxRetryWaitMs),
      source: LIMIT_SOURCE.ESTIMATED,
      isConfirmed: false
    };
  }

  /**
   * Acquire an admission slot (without automatic retry loop). Useful when an adapter
   * manages HTTP compat passes or streaming lifecycles directly.
   */
  async acquire({
    provider = 'unknown',
    endpoint = '',
    accountScope = 'default',
    model = '',
    orgScope = null,
    endpointScope = null,
    sharePoolAcrossModels = null,
    enforceModelScope = false,
    enforceEndpointScope = false,
    priority = 'normal',
    estimatedInputTokens = 256,
    estimatedOutputTokens = 512,
    isStream = false,
    signal = null,
    taskId = null,
    deadlineAt = null
  } = {}) {
    if (this.closed) {
      const err = new Error('API rate regulator is shut down.');
      err.code = 'REGULATOR_CLOSED';
      err.retryable = false;
      throw err;
    }
    if (signal?.aborted) throw makeAbortError(signal);
    const { primary: pool, pools } = this.resolveApplicablePools({
      provider,
      endpoint,
      accountScope,
      model,
      orgScope,
      endpointScope,
      sharePoolAcrossModels,
      enforceModelScope,
      enforceEndpointScope
    });
    const priorityKey = priority in REQUEST_PRIORITY ? priority : 'normal';
    const priorityRank = REQUEST_PRIORITY[priorityKey];
    const req = {
      priority: priorityKey,
      priorityRank,
      estInputTokens: Math.max(0, Math.round(Number(estimatedInputTokens) || 0)),
      estOutputTokens: Math.max(0, Math.round(Number(estimatedOutputTokens) || 0)),
      isStream: Boolean(isStream),
      signal,
      taskId,
      deadlineAt: Number.isFinite(deadlineAt) ? deadlineAt : null,
      enqueuedAt: this.now(),
      recordedWait: false,
      primaryPool: pool,
      pools
    };

    if (!this.config.enabled) {
      return this._tryCreateHierarchicalReservation([pool], req, this.now());
    }

    // Fast path: zero wait when capacity is available across EVERY applicable pool and queue is empty.
    if (pool.queue.length === 0) {
      const immediate = this._evaluateHierarchicalAdmission(pools, req, this.now());
      if (immediate.allowed) {
        const res = this._tryCreateHierarchicalReservation(pools, req, this.now());
        if (res.acquired) return res;
      }
    }

    return new Promise((resolve, reject) => {
      const entry = { ...req, resolve, reject, cleanup: null };
      const onAbort = () => {
        const idx = pool.queue.indexOf(entry);
        if (idx >= 0) pool.queue.splice(idx, 1);
        entry.cleanup?.();
        reject(makeAbortError(signal));
      };
      entry.cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this._enqueue(pool, entry);
    });
  }

  /**
   * Execute an LLM request through the centralized regulator with:
   * - Priority scheduling + anti-starvation
   * - Hierarchical multi-pool enforcement (org / account / model / endpoint)
   * - Atomic SQLite reservation across processes & instances (holding slot until stream completion)
   * - Provider header extraction & provenance tracking
   * - Full untruncated Retry-After / reset cooldown handling
   * - Task cancellation & deadline enforcement
   */
  async execute({
    provider = 'unknown',
    endpoint = '',
    accountScope = 'default',
    model = '',
    orgScope = null,
    endpointScope = null,
    sharePoolAcrossModels = null,
    enforceModelScope = false,
    enforceEndpointScope = false,
    priority = 'normal',
    estimatedInputTokens = 256,
    estimatedOutputTokens = 512,
    reasoningReservation = 0,
    cachedInputTokens = 0,
    messages = null,
    tools = null,
    effort = 'medium',
    conversationId = null,
    checkContextOverflow = false,
    overflowMarginTokens = 0,
    isStream = false,
    signal = null,
    taskId = null,
    purpose = 'llm_request',
    deadlineAt = null,
    failOnWaitExceedingMs = null,
    maxRetries = null,
    idempotent = true,
    retryOnAmbiguousTimeout = false,
    extractMetadata = null,
    run
  } = {}) {
    if (typeof run !== 'function') throw new TypeError('ApiTrafficRegulator.execute requires a run function.');
    const allowedRetries = Number.isInteger(maxRetries) ? Math.max(0, maxRetries) : this.config.defaultMaxRetries;
    let lastError;
    let attempt = 0;

    while (true) {
      if (signal?.aborted) throw makeAbortError(signal);
      if (deadlineAt && this.now() >= deadlineAt) throw makeDeadlineError();

      const telemetryId = randomUUID();
      const ctxRecord = this.contextTelemetry.beginRequest({
        requestId: telemetryId,
        taskId,
        conversationId,
        provider,
        endpoint,
        model,
        messages,
        tools,
        estimatedInputTokens,
        estimatedOutputTokens,
        reasoningReservation,
        cachedInputTokens,
        purpose,
        effort,
        stream: Boolean(isStream),
        checkOverflow: Boolean(checkContextOverflow),
        overflowMarginTokens
      });

      const effectiveEstIn = ctxRecord.estimatedInputTokens || estimatedInputTokens;
      const effectiveEstOut = ctxRecord.outputReservation || estimatedOutputTokens;

      let reservation = null;
      try {
        reservation = await this.acquire({
          provider,
          endpoint,
          accountScope,
          model,
          orgScope,
          endpointScope,
          sharePoolAcrossModels,
          enforceModelScope,
          enforceEndpointScope,
          priority,
          estimatedInputTokens: effectiveEstIn,
          estimatedOutputTokens: effectiveEstOut,
          isStream,
          signal,
          taskId,
          deadlineAt
        });
      } catch (acquireErr) {
        this.contextTelemetry.completeRequest(telemetryId, {
          ok: false,
          status: 0,
          error: acquireErr
        });
        throw acquireErr;
      }

      let heldForStream = false;
      let streamStarted = false;
      const context = {
        attempt,
        telemetryId,
        contextTelemetry: ctxRecord,
        reservationId: reservation.id,
        reservationIds: reservation.ids || [reservation.id],
        poolKey: reservation.pool.poolKey,
        poolKeys: (reservation.pools || [reservation.pool]).map(p => p.poolKey),
        markStreamStarted: () => { streamStarted = true; },
        holdStream: () => {
          heldForStream = true;
          return () => reservation.release();
        },
        recordUsage: (usage) => reservation.reconcileUsage(usage)
      };

      const applyMetaAcrossHierarchy = (meta, { ok, status }) => {
        const nowMs = this.now();
        if (meta?.accountScopeHint && !reservation.pool.orgScopeHint) {
          reservation.pool.orgScopeHint = meta.accountScopeHint;
          reservation.pool.dirty = true;
        }
        const modelLc = model ? String(model).toLowerCase() : '';
        if (!ok && meta?.hints?.scopeHint === 'model' && modelLc && reservation.pool.sharePoolAcrossModels) {
          reservation.pool.scopedModels.add(modelLc);
        }
        const targetPools = reservation.pools || [reservation.pool];
        for (const p of targetPools) {
          if (!ok && meta?.hints?.isRateLimit) {
            if (p.scopeLevel === 'model' && meta.hints.scopeHint === 'account') continue;
            if (p.scopeLevel === 'org' && meta.hints.scopeHint === 'model') continue;
          }
          if (ok && p.scopeLevel === 'org' && !meta?.accountScopeHint && !orgScope) continue;
          this._applyMetadata(p, meta, { ok, status, nowMs });
        }
      };

      try {
        const outcome = await run(context);
        const isEnvelope = outcome && typeof outcome === 'object' && outcome.__regulatedEnvelope === true;
        const headers = isEnvelope ? outcome.headers : (outcome?.headers || null);
        const payload = isEnvelope ? outcome.payload : null;
        const status = isEnvelope ? (outcome.status || 200) : 200;
        const streamStatus = isEnvelope && outcome.streamStatus ? outcome.streamStatus : (isStream ? 'complete' : 'none');
        const partialStreamText = isEnvelope && outcome.partialStreamText ? outcome.partialStreamText : '';
        const meta = typeof extractMetadata === 'function'
          ? extractMetadata({ headers, payload, status, error: null, provider, endpoint, model, nowMs: this.now() })
          : extractProviderRateLimitMetadata({ headers, payload, status, error: null, provider, endpoint, model, nowMs: this.now() });

        const rawOrNormalizedUsage = (isEnvelope && outcome.usage) ? outcome.usage : (meta.usage || extractUsageFromPayload(payload, { provider, endpoint, model }));
        const telemetryRecord = this.contextTelemetry.completeRequest(telemetryId, {
          ok: true,
          status,
          usage: rawOrNormalizedUsage,
          payload,
          streamStatus,
          partialStreamText
        });
        const usageForPool = rawOrNormalizedUsage || (telemetryRecord ? {
          inputTokens: telemetryRecord.inputTokens,
          outputTokens: telemetryRecord.outputTokens ?? 0,
          totalTokens: telemetryRecord.totalTokens ?? telemetryRecord.inputTokens
        } : null);
        if (usageForPool) reservation.reconcileUsage(usageForPool);
        applyMetaAcrossHierarchy({ ...meta, usage: usageForPool }, { ok: true, status });

        if (!heldForStream) reservation.release();
        return isEnvelope ? outcome.result : outcome;
      } catch (error) {
        lastError = error;
        reservation.release();
        const status = Number(error?.details?.status || error?.status || 0);
        const errHeaders = error?.rateLimitHeaders || error?.details?.rateLimitHeaders || error?.headers || null;
        const errPayload = error?.providerPayload || null;
        const isTimeout = error?.code === 'PROVIDER_TIMEOUT' || (error?.name === 'AbortError' && !signal?.aborted);
        if (isTimeout) reservation.pool.stats.timeoutCount += 1;

        this.contextTelemetry.completeRequest(telemetryId, {
          ok: false,
          status,
          usage: error?.usage || null,
          payload: errPayload,
          error,
          streamStatus: error?.streamStatus || (isStream ? 'incomplete' : 'none'),
          partialStreamText: error?.partialStreamText || ''
        });

        const meta = typeof extractMetadata === 'function'
          ? extractMetadata({ headers: errHeaders, payload: errPayload, status, error, provider, endpoint, model, nowMs: this.now() })
          : extractProviderRateLimitMetadata({ headers: errHeaders, payload: errPayload, status, error, provider, endpoint, model, nowMs: this.now() });

        applyMetaAcrossHierarchy(meta, { ok: false, status });

        if (signal?.aborted) throw makeAbortError(signal);

        const shouldRetry = attempt < allowedRetries && isRetryableFailure(error, meta, {
          isStream,
          streamStarted,
          isAmbiguousTimeout: isTimeout,
          retryOnAmbiguousTimeout,
          idempotent
        });

        if (!shouldRetry) {
          if (error && typeof error === 'object') {
            error.details = { ...(error.details || {}), attemptsMade: attempt + 1, poolKey: reservation.pool.poolKey };
          }
          throw error;
        }

        const waitInfo = this._computeRetryWait(reservation.pool, meta, attempt);
        const delayMs = waitInfo.delayMs;
        const exceedsDeadline = deadlineAt && (this.now() + delayMs) >= deadlineAt;
        const exceedsExplicitWaitCap = Number.isFinite(failOnWaitExceedingMs) && delayMs > failOnWaitExceedingMs;
        if (exceedsDeadline || exceedsExplicitWaitCap) {
          if (error && typeof error === 'object') {
            error.details = {
              ...(error.details || {}),
              attemptsMade: attempt + 1,
              retrySkipped: exceedsDeadline ? 'deadline_exceeded' : 'wait_exceeds_limit',
              retryAfterMs: delayMs,
              cooldownSource: waitInfo.source,
              cooldownUntil: reservation.pool.cooldownUntil > this.now()
                ? new Date(reservation.pool.cooldownUntil).toISOString()
                : null
            };
          }
          throw error;
        }

        attempt += 1;
        reservation.pool.stats.retryCount += 1;
        this._recordDecision(reservation.pool, 'retry', meta?.hints?.isRateLimit ? 'rate_limit_retry' : 'transient_retry', {
          purpose,
          attempt,
          delayMs,
          delaySource: waitInfo.source,
          status
        });
        if (taskId && this.store?.addTaskTrace) {
          try {
            this.store.addTaskTrace({
              taskId,
              stepId: randomUUID(),
              event: 'model.retry',
              details: { purpose, retry: attempt, status, code: error?.code, delayMs, delaySource: waitInfo.source, poolKey: reservation.pool.poolKey }
            });
          } catch {}
        }
        await this.sleep(delayMs, signal);
      }
    }
  }

  /**
   * Release any timers, reject queued waiters safely, and flush dirty profiles cleanly on shutdown.
   */
  close() {
    this.closed = true;
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    const shutdownErr = new Error('API rate regulator shut down before request could be dispatched.');
    shutdownErr.code = 'REGULATOR_CLOSED';
    shutdownErr.retryable = false;
    for (const pool of this.pools.values()) {
      while (pool.queue.length > 0) {
        const item = pool.queue.shift();
        item.cleanup?.();
        item.reject(shutdownErr);
      }
      this._persistPool(pool, { force: true });
    }
  }

  /**
   * Safe diagnostic snapshot — never exposes raw API keys or sensitive headers.
   * Explicitly separates confirmed, local, estimated, and unknown metrics.
   */
  diagnostics() {
    const nowMs = this.now();
    const pools = [];
    for (const pool of this.pools.values()) {
      const local = summarizeWindowUsage(pool, nowMs);
      const mode = computePoolMode(pool, nowMs);
      const confirmedLimits = {};
      const unknownDimensions = [];
      for (const [k, d] of Object.entries(pool.dimensions)) {
        if (d.source === LIMIT_SOURCE.CONFIRMED) {
          confirmedLimits[k] = {
            limit: d.limit,
            remaining: (d.resetAt && d.resetAt <= nowMs) ? null : d.remaining,
            resetAt: (d.resetAt && d.resetAt > nowMs) ? new Date(d.resetAt).toISOString() : null,
            source: d.source
          };
        } else {
          unknownDimensions.push(k);
        }
      }
      const avgWaitMs = pool.stats.queuedTotal > 0 ? Math.round(pool.stats.totalWaitMs / pool.stats.queuedTotal) : 0;
      const cooldownActive = pool.cooldownUntil > nowMs;
      pools.push({
        poolKey: pool.poolKey,
        provider: pool.provider,
        host: pool.host,
        scopeLevel: pool.scopeLevel || 'account',
        orgScopeLinked: Boolean(pool.orgScopeHint),
        scopedModels: [...pool.scopedModels],
        models: [...pool.modelsSeen],
        sharePoolAcrossModels: pool.sharePoolAcrossModels,
        mode,
        health: cooldownActive ? 'cooldown' : pool.health,
        cooldownUntil: cooldownActive ? new Date(pool.cooldownUntil).toISOString() : null,
        cooldownRemainingMs: cooldownActive ? (pool.cooldownUntil - nowMs) : 0,
        cooldownSource: cooldownActive ? (pool.cooldownSource || LIMIT_SOURCE.UNKNOWN) : LIMIT_SOURCE.UNKNOWN,
        activeConcurrency: pool.activeCount,
        activeStreams: pool.activeStreamCount,
        queuedRequests: pool.queue.length,
        confirmedLimits,
        estimatedCapacity: {
          concurrencyLimit: pool.adaptive.concurrencyLimit,
          estimatedRpm: pool.adaptive.estimatedRpm,
          estimatedTpm: pool.adaptive.estimatedTpm,
          minSpacingMs: pool.adaptive.minSpacingMs,
          source: LIMIT_SOURCE.ESTIMATED
        },
        unknownDimensions,
        localWindowUsage: local,
        stats: { ...pool.stats, avgWaitMs },
        lastThrottle: pool.lastThrottle ? {
          ...pool.lastThrottle,
          reason: redact(String(pool.lastThrottle.reason || '')).slice(0, 200)
        } : null,
        lastObservedAt: pool.lastObservedAt ? new Date(pool.lastObservedAt).toISOString() : null,
        recentDecisions: pool.recentDecisions.slice(-10)
      });
    }
    return {
      enabled: this.config.enabled,
      closed: this.closed,
      poolCount: pools.length,
      pools,
      recentDecisions: this.globalDecisions.slice(-15),
      contextTelemetry: this.contextTelemetry.diagnostics()
    };
  }
}

let sharedRegulator = null;
export function getSharedApiRateRegulator(opts = {}) {
  if (!sharedRegulator) sharedRegulator = new ApiTrafficRegulator(opts);
  return sharedRegulator;
}

export function resetSharedApiRateRegulator() {
  if (sharedRegulator) sharedRegulator.close();
  sharedRegulator = null;
}
