import { createHash } from 'node:crypto';
import { containsSensitiveContent } from './context-classifier.mjs';
import { estimateTokens, estimateToolsTokens } from './context-budget.mjs';

/**
 * Provider-Aware Prompt Caching Abstraction for EMMA.
 *
 * Strictly separate from compression:
 * - Compression reduces context SIZE (fewer tokens stored/transmitted).
 * - Caching reduces repeated prefix PROCESSING COST & LATENCY (KV reuse).
 *
 * Grounded in official provider docs:
 * - Anthropic Claude: strict prefix order (tools -> system -> messages),
 *   up to 4 explicit `cache_control: { type: "ephemeral", ttl?: "1h" }`
 *   breakpoints, min 512–4096 tokens, read=0.1x, write=1.25x(5m)/2.0x(1h).
 * - OpenAI: automatic prefix matching (>=1024 tokens, 128-token blocks) +
 *   optional `prompt_cache_key` / `ttl` (`30m` default / `12h`), read=0.1x,
 *   write=1.25x(30m)/2.5x(12h).
 * - Google Gemini: implicit caching (Gemini 2.5/3/4+, min 2048–4096 tokens,
 *   no storage fee, 90%–95% read discount) & explicit `cachedContent`
 *   (Gemini 2.5/3 only, NOT Gemini 4+, hourly storage fee).
 * - Custom/unknown endpoints: graceful fallback (supported=false, no extra fields).
 */

export function detectCacheProviderFamily({ provider = '', endpoint = '', model = '' } = {}) {
  const p = String(provider || '').toLowerCase();
  const e = String(endpoint || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (p === 'anthropic' || e.includes('api.anthropic.com') || m.startsWith('claude-')) return 'anthropic';
  if (p === 'gemini' || e.includes('generativelanguage.googleapis.com') || m.startsWith('gemini-')) return 'gemini';
  if (p === 'openai' || e.includes('api.openai.com')) return 'openai';
  return 'unsupported';
}

export function getProviderCacheSpec(family, model = '') {
  const m = String(model || '').toLowerCase();
  if (family === 'anthropic') {
    const minTokens = /^claude-(?:opus|sonnet|haiku)-5/.test(m) ? 512
      : /^claude-sonnet-(?:4\.6|5)/.test(m) ? 1024
        : /^claude-(?:opus-4\.6|haiku-4\.5)/.test(m) ? 4096
          : 1024;
    return {
      supported: true,
      mode: 'explicit_breakpoints',
      maxBreakpoints: 4,
      minTokens,
      defaultTtl: '5m',
      ttlMs: 5 * 60_000,
      longTtlSupported: true,
      readMultiplier: 0.1,
      writeMultiplier: 1.25,
      longWriteMultiplier: 2.0,
      prefixOrder: ['tools', 'system', 'messages']
    };
  }
  if (family === 'openai') {
    return {
      supported: true,
      mode: 'automatic_prefix_with_key',
      maxBreakpoints: 1,
      minTokens: 1024,
      blockAlignmentTokens: 128,
      defaultTtl: '30m',
      ttlMs: 30 * 60_000,
      longTtlSupported: true,
      readMultiplier: 0.1,
      writeMultiplier: 1.25,
      longWriteMultiplier: 2.5,
      prefixOrder: ['system', 'tools', 'messages']
    };
  }
  if (family === 'gemini') {
    const isGemini4Plus = /^gemini-[4-9]/.test(m);
    const minTokens = isGemini4Plus || /^gemini-3/.test(m) ? 4096 : 2048;
    return {
      supported: true,
      mode: isGemini4Plus ? 'implicit_only' : 'implicit_and_explicit',
      explicitCachedContentSupported: !isGemini4Plus,
      maxBreakpoints: isGemini4Plus ? 0 : 1,
      minTokens,
      defaultTtl: '1h',
      ttlMs: 60 * 60_000,
      readMultiplier: isGemini4Plus ? 0.05 : 0.1,
      writeMultiplier: 1.0, // implicit has zero write surcharge
      storageFeeAppliesToExplicit: true,
      prefixOrder: ['system', 'tools', 'messages']
    };
  }
  return {
    supported: false,
    mode: 'none',
    maxBreakpoints: 0,
    minTokens: Infinity,
    defaultTtl: null,
    ttlMs: 0,
    readMultiplier: 1,
    writeMultiplier: 1,
    prefixOrder: ['system', 'tools', 'messages']
  };
}

/**
 * Splits a system prompt into a byte-stable immutable prefix and a volatile
 * runtime suffix (timestamps, hardware/subsystem counters, gateway online notes,
 * voice delivery notices) so volatile state NEVER invalidates the cached prefix.
 */
const VOLATILE_SYS_MARKERS = [
  '\n\n## Host hardware\n',
  '\n\n## Current WhatsApp connection',
  '\n\n## WhatsApp gateway',
  '\n\n## Observed voice delivery result',
  '\n\nRuntime-resolved proot root:'
];

export function splitStableSystemPrefix(systemText) {
  const full = String(systemText || '');
  if (!full) return { stablePrefix: '', volatileSuffix: '' };
  let earliest = full.length;
  for (const marker of VOLATILE_SYS_MARKERS) {
    const idx = full.indexOf(marker);
    if (idx > 0 && idx < earliest) earliest = idx;
  }
  if (earliest === full.length) {
    return { stablePrefix: full, volatileSuffix: '' };
  }
  return {
    stablePrefix: full.slice(0, earliest),
    volatileSuffix: full.slice(earliest)
  };
}

function hashPrefix(parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
}

/**
 * Extracts normalized cache read/write token counts from Anthropic, OpenAI,
 * and Gemini usage payloads.
 */
export function extractCacheUsage(payloadUsage = {}, family = '') {
  if (!payloadUsage || typeof payloadUsage !== 'object') {
    return { cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0, source: 'none' };
  }
  // Anthropic
  if (payloadUsage.cache_read_input_tokens !== undefined || payloadUsage.cache_creation_input_tokens !== undefined) {
    return {
      cacheReadTokens: Number(payloadUsage.cache_read_input_tokens || 0),
      cacheWriteTokens: Number(payloadUsage.cache_creation_input_tokens || 0),
      uncachedInputTokens: Number(payloadUsage.input_tokens || 0),
      source: 'anthropic_reported'
    };
  }
  // OpenAI Chat Completions / Responses API
  const cachedOpenAI = payloadUsage?.prompt_tokens_details?.cached_tokens
    ?? payloadUsage?.input_tokens_details?.cached_tokens;
  if (cachedOpenAI !== undefined) {
    const totalIn = Number(payloadUsage.prompt_tokens ?? payloadUsage.input_tokens ?? 0);
    const read = Number(cachedOpenAI || 0);
    return {
      cacheReadTokens: read,
      cacheWriteTokens: 0,
      uncachedInputTokens: Math.max(0, totalIn - read),
      source: 'openai_reported'
    };
  }
  // Google Gemini
  const cachedGemini = payloadUsage.cachedContentTokenCount ?? payloadUsage.total_cached_tokens;
  if (cachedGemini !== undefined) {
    const totalIn = Number(payloadUsage.promptTokenCount ?? payloadUsage.input_tokens ?? 0);
    const read = Number(cachedGemini || 0);
    return {
      cacheReadTokens: read,
      cacheWriteTokens: 0,
      uncachedInputTokens: Math.max(0, totalIn - read),
      source: 'gemini_reported'
    };
  }
  return {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    uncachedInputTokens: Number(payloadUsage.prompt_tokens ?? payloadUsage.input_tokens ?? payloadUsage.promptTokens ?? 0),
    source: family ? `${family}_no_cache_fields` : 'unreported'
  };
}

export class ContextCacheManager {
  constructor({ nowFn = () => Date.now() } = {}) {
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this.entries = new Map(); // prefixKey -> metadata
    this.metrics = {
      requestsPlanned: 0,
      eligibleRequests: 0,
      skippedSensitive: 0,
      skippedBelowThreshold: 0,
      skippedUnsupported: 0,
      predictedHits: 0,
      predictedMisses: 0,
      reportedHits: 0,
      reportedMisses: 0,
      reportedCacheReadTokens: 0,
      reportedCacheWriteTokens: 0,
      estimatedTokensSavedByCache: 0
    };
  }

  /**
   * Builds a provider-safe caching plan and canonicalized system/tool breakpoints.
   * Never mutates prompt meaning and refuses to cache sensitive credentials.
   */
  planCache({
    provider = '',
    endpoint = '',
    model = '',
    systemText = '',
    tools = [],
    purpose = 'task',
    reuseExpected = true,
    useLongTtl = false
  } = {}) {
    this.metrics.requestsPlanned += 1;
    const family = detectCacheProviderFamily({ provider, endpoint, model });
    const spec = getProviderCacheSpec(family, model);

    if (!spec.supported || !reuseExpected) {
      this.metrics.skippedUnsupported += 1;
      return {
        supported: false,
        family,
        mode: 'none',
        cacheKey: null,
        stablePrefix: systemText,
        volatileSuffix: '',
        breakpoints: [],
        headers: {},
        bodyHints: {},
        skipReason: !spec.supported ? 'provider_unsupported' : 'reuse_not_expected'
      };
    }

    const { stablePrefix, volatileSuffix } = splitStableSystemPrefix(systemText);
    const toolsStr = Array.isArray(tools) && tools.length > 0 ? JSON.stringify(tools) : '';
    if (containsSensitiveContent(stablePrefix) || containsSensitiveContent(toolsStr)) {
      this.metrics.skippedSensitive += 1;
      return {
        supported: true,
        family,
        mode: 'bypassed_sensitive',
        cacheKey: null,
        stablePrefix,
        volatileSuffix,
        breakpoints: [],
        headers: {},
        bodyHints: {},
        skipReason: 'sensitive_content_detected'
      };
    }

    const toolTokens = estimateToolsTokens(tools, family);
    const prefixTokens = estimateTokens(stablePrefix, family);
    const cacheableTokens = toolTokens + prefixTokens;

    if (cacheableTokens < spec.minTokens) {
      this.metrics.skippedBelowThreshold += 1;
      return {
        supported: true,
        family,
        mode: spec.mode,
        cacheKey: null,
        stablePrefix,
        volatileSuffix,
        prefixTokens,
        toolTokens,
        cacheableTokens,
        minTokens: spec.minTokens,
        breakpoints: [],
        headers: {},
        bodyHints: {},
        skipReason: `below_min_tokens_${spec.minTokens}`
      };
    }

    const cacheKey = `emma_${family}_${hashPrefix([family, model, toolsStr, stablePrefix])}`;
    const now = this.nowFn();
    const ttlMs = useLongTtl && spec.longTtlSupported ? (family === 'anthropic' ? 60 * 60_000 : 12 * 60 * 60_000) : spec.ttlMs;
    const existing = this.entries.get(cacheKey);
    const isWarm = Boolean(existing && existing.expiresAt > now);
    if (isWarm) {
      existing.lastUsedAt = now;
      existing.expiresAt = now + ttlMs;
      existing.hits += 1;
      this.metrics.predictedHits += 1;
    } else {
      this.entries.set(cacheKey, {
        key: cacheKey,
        family,
        model,
        purpose,
        tokens: cacheableTokens,
        createdAt: now,
        lastUsedAt: now,
        expiresAt: now + ttlMs,
        hits: 0
      });
      this.metrics.predictedMisses += 1;
    }
    this.metrics.eligibleRequests += 1;
    this._pruneExpired(now);

    const breakpoints = [];
    const bodyHints = {};
    const headers = {};

    if (family === 'anthropic') {
      const ttl = useLongTtl ? '1h' : undefined;
      const cacheControl = ttl ? { type: 'ephemeral', ttl } : { type: 'ephemeral' };
      if (toolTokens > 0) breakpoints.push({ slot: 'tools_tail', cache_control: cacheControl });
      if (prefixTokens > 0) breakpoints.push({ slot: 'system_stable_prefix', cache_control: cacheControl });
      bodyHints.anthropic = { cacheControl, breakpoints };
    } else if (family === 'openai') {
      bodyHints.openai = {
        prompt_cache_key: cacheKey.slice(0, 64),
        ttl: useLongTtl ? '12h' : '30m'
      };
      breakpoints.push({ slot: 'prefix_key', key: bodyHints.openai.prompt_cache_key });
    } else if (family === 'gemini') {
      bodyHints.gemini = {
        mode: spec.mode,
        explicitSupported: spec.explicitCachedContentSupported,
        ttlSeconds: Math.round(ttlMs / 1000),
        implicitPrefixHash: cacheKey
      };
    }

    return {
      supported: true,
      family,
      mode: spec.mode,
      cacheKey,
      warm: isWarm,
      stablePrefix,
      volatileSuffix,
      prefixTokens,
      toolTokens,
      cacheableTokens,
      minTokens: spec.minTokens,
      ttlMs,
      readMultiplier: spec.readMultiplier,
      writeMultiplier: useLongTtl && spec.longWriteMultiplier ? spec.longWriteMultiplier : spec.writeMultiplier,
      breakpoints,
      headers,
      bodyHints,
      skipReason: null
    };
  }

  /**
   * Invalidates one cached prefix or clears all expired/matching entries.
   */
  invalidate({ cacheKey = null, model = null } = {}) {
    let removed = 0;
    if (cacheKey) {
      if (this.entries.delete(cacheKey)) removed += 1;
      return removed;
    }
    for (const [key, entry] of this.entries.entries()) {
      if (!model || entry.model === model) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Records provider-reported cache usage to measure real hit rate & token savings.
   */
  recordUsage({ provider = '', endpoint = '', model = '', usage = null, cachePlan = null } = {}) {
    const family = cachePlan?.family || detectCacheProviderFamily({ provider, endpoint, model });
    const parsed = extractCacheUsage(usage, family);
    if (parsed.cacheReadTokens > 0) {
      this.metrics.reportedHits += 1;
      this.metrics.reportedCacheReadTokens += parsed.cacheReadTokens;
      const spec = getProviderCacheSpec(family, model);
      this.metrics.estimatedTokensSavedByCache += Math.round(parsed.cacheReadTokens * (1 - spec.readMultiplier));
    } else if (cachePlan?.supported && cachePlan?.cacheKey) {
      this.metrics.reportedMisses += 1;
    }
    if (parsed.cacheWriteTokens > 0) {
      this.metrics.reportedCacheWriteTokens += parsed.cacheWriteTokens;
    }
    return parsed;
  }

  _pruneExpired(now = this.nowFn()) {
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > 128) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  getMetrics() {
    const totalPredicted = this.metrics.predictedHits + this.metrics.predictedMisses;
    const totalReported = this.metrics.reportedHits + this.metrics.reportedMisses;
    return {
      ...this.metrics,
      activeEntries: this.entries.size,
      predictedHitRate: totalPredicted > 0 ? Number((this.metrics.predictedHits / totalPredicted).toFixed(3)) : 0,
      reportedHitRate: totalReported > 0 ? Number((this.metrics.reportedHits / totalReported).toFixed(3)) : 0
    };
  }
}
