import { createHash, randomUUID } from 'node:crypto';
import { redact } from './security.mjs';

/**
 * Capacity visibility states for model context windows.
 * Never promote inferred/estimated/unknown values to VERIFIED or DOCUMENTED.
 */
export const CONTEXT_CAPACITY_STATUS = Object.freeze({
  VERIFIED: 'VERIFIED',
  DOCUMENTED: 'DOCUMENTED',
  CONFIGURED: 'CONFIGURED',
  ESTIMATED: 'ESTIMATED',
  UNKNOWN: 'UNKNOWN'
});

/**
 * Provenance of per-request token usage numbers.
 */
export const USAGE_SOURCE = Object.freeze({
  PROVIDER_REPORTED: 'provider_reported',
  STREAM_FINAL: 'stream_final',
  STREAM_PARTIAL: 'stream_partial',
  TOKEN_COUNT_ENDPOINT: 'token_count_endpoint',
  ESTIMATED: 'estimated',
  UNKNOWN: 'unknown'
});

export const MEASUREMENT_CONFIDENCE = Object.freeze({
  EXACT: 'exact',
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
  UNKNOWN: 'unknown'
});

export const WARNING_CODES = Object.freeze({
  APPROACHING_LIMIT: 'approaching_limit',
  INSUFFICIENT_OUTPUT_RESERVE: 'insufficient_output_reserve',
  STALE_METADATA: 'stale_metadata',
  UNRELIABLE_ESTIMATION: 'unreliable_estimation',
  REQUEST_EXCEEDS_LIMIT: 'request_exceeds_limit',
  FALLBACK_CAPACITY_MISMATCH: 'fallback_capacity_mismatch',
  UNKNOWN_MODEL_LIMIT: 'unknown_model_limit'
});

const CONFIRMED_CAPACITY_STATUSES = new Set([
  CONTEXT_CAPACITY_STATUS.VERIFIED,
  CONTEXT_CAPACITY_STATUS.DOCUMENTED,
  CONTEXT_CAPACITY_STATUS.CONFIGURED
]);

const DEFAULT_STALE_DOCUMENTED_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_STALE_VERIFIED_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_CONSERVATIVE_UNKNOWN_WINDOW = 32_768;
const DEFAULT_CONSERVATIVE_UNKNOWN_OUTPUT = 4_096;
const DEFAULT_RECENT_TELEMETRY_LIMIT = 100;
const CONTEXT_ERROR_RE = /context[_ ]?length|too many tokens|maximum context|max(?:imum)? input|prompt is too long|exceeds(?: the)? context|token limit exceeded|reduce (?:the )?length of the messages/i;

export function detectTelemetryProviderFamily({ provider = '', endpoint = '', model = '' } = {}) {
  const p = String(provider || '').trim().toLowerCase();
  const e = String(endpoint || '').trim().toLowerCase();
  const m = String(model || '').trim().toLowerCase();
  if (p === 'anthropic' || e.includes('api.anthropic.com')) return 'anthropic';
  if (p === 'openai' || e.includes('api.openai.com')) return 'openai';
  if (p === 'groq' || e.includes('api.groq.com')) return 'groq';
  if (p === 'nvidia' || e.includes('integrate.api.nvidia.com') || e.includes('nvidia.com')) return 'nvidia';
  if (p === 'gemini' || e.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (p === 'together' || e.includes('api.together.xyz')) return 'together';
  if (p === 'fireworks' || e.includes('api.fireworks.ai')) return 'fireworks';
  // Model-prefix hints ONLY when provider was omitted or generic/custom without an explicit URL mismatch
  if (!p || p === 'unknown' || p === 'custom') {
    if (!e && /^claude-/.test(m)) return 'anthropic';
    if (!e && /^gemini-/.test(m)) return 'gemini';
    if (!e && /^(?:gpt-|o[134](?:-|$)|chatgpt-)/.test(m)) return 'openai';
  }
  return p || 'custom';
}

function makeRegistryEntry({
  provider,
  match,
  canonicalModel = '',
  maxContextTokens,
  maxOutputTokens,
  separateIoLimits = false,
  charsPerToken = 3.9,
  streamingUsageSupported = true,
  requiresStreamIncludeUsage = true,
  tokenCountingEndpointSupported = false,
  promptCachingSupported = false,
  providerRestrictions = {},
  source,
  verifiedAt = Date.UTC(2025, 4, 1),
  status = CONTEXT_CAPACITY_STATUS.DOCUMENTED
}) {
  return Object.freeze({
    provider,
    match,
    canonicalModel,
    maxContextTokens,
    maxOutputTokens,
    separateIoLimits,
    charsPerToken,
    streamingUsageSupported,
    requiresStreamIncludeUsage,
    tokenCountingEndpointSupported,
    promptCachingSupported,
    providerRestrictions: Object.freeze({ ...providerRestrictions }),
    source,
    verifiedAt,
    status
  });
}

/**
 * Authoritative documented specifications per (provider, exact model / family).
 * Never flattens models within a provider to a single limit; custom or unrecognized
 * model IDs fall back honestly to UNKNOWN unless configured or discovered via API.
 */
const DOCUMENTED_MODEL_SPECS = Object.freeze([
  // ---------------- OpenAI ----------------
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-4\.1(?:-(?:mini|nano))?(?:-\d{4}-\d{2}-\d{2})?$/i,
    maxContextTokens: 1_047_576,
    maxOutputTokens: 32_768,
    charsPerToken: 3.9,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: true,
    source: 'openai_model_docs',
    providerRestrictions: { supportsDeveloperRole: true, supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-5(?:\.\d+)?(?:-(?:mini|nano|pro|codex))?(?:-\d{4}-\d{2}-\d{2})?$/i,
    maxContextTokens: 400_000,
    maxOutputTokens: 128_000,
    charsPerToken: 3.9,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: true,
    source: 'openai_model_docs',
    providerRestrictions: {
      supportsDeveloperRole: true,
      supportsReasoningEffort: true,
      reasoningMode: 'openai_reasoning_effort',
      supportedEfforts: ['minimal', 'low', 'medium', 'high']
    }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^o(?:1|3|4)(?:-(?:mini|pro))?(?:-\d{4}-\d{2}-\d{2})?$/i,
    maxContextTokens: 200_000,
    maxOutputTokens: 100_000,
    charsPerToken: 3.9,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: true,
    source: 'openai_model_docs',
    providerRestrictions: {
      supportsDeveloperRole: true,
      supportsReasoningEffort: true,
      reasoningMode: 'openai_reasoning_effort',
      supportedEfforts: ['low', 'medium', 'high'],
      omitTemperature: true,
      omitTemperatureWhenReasoning: true
    }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-4o(?:-(?:mini|audio-preview|search-preview|\d{4}-\d{2}-\d{2}))?$/i,
    maxContextTokens: 128_000,
    maxOutputTokens: 16_384,
    charsPerToken: 3.9,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: true,
    source: 'openai_model_docs',
    providerRestrictions: { supportsDeveloperRole: true, supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-4-turbo(?:-preview|-\d{4}-\d{2}-\d{2})?$/i,
    maxContextTokens: 128_000,
    maxOutputTokens: 4_096,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'openai_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-4-32k(?:-\d{4})?$/i,
    maxContextTokens: 32_768,
    maxOutputTokens: 4_096,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'openai_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-4(?:-\d{4})?$/i,
    maxContextTokens: 8_192,
    maxOutputTokens: 4_096,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'openai_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-3\.5-turbo-16k$/i,
    maxContextTokens: 16_385,
    maxOutputTokens: 4_096,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'openai_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'openai',
    match: /^gpt-3\.5-turbo(?:-\d{4})?$/i,
    maxContextTokens: 16_385,
    maxOutputTokens: 4_096,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'openai_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),

  // ---------------- Anthropic ----------------
  makeRegistryEntry({
    provider: 'anthropic',
    match: /^claude-(?:opus|sonnet|haiku)-4(?:[.-]\d+)?(?:-\d{8}|-latest)?$/i,
    maxContextTokens: 200_000,
    maxOutputTokens: 64_000,
    charsPerToken: 3.75,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'anthropic_model_docs',
    providerRestrictions: {
      separateSystemField: true,
      minCacheableTokens: 1024,
      maxCacheBreakpoints: 4,
      supportsReasoningEffort: true,
      supportsThinkingTokens: true,
      reasoningMode: 'anthropic_adaptive_thinking',
      supportedEfforts: ['low', 'medium', 'high', 'max'],
      maxThinkingBudgetTokens: 32_000,
      omitTemperatureWhenReasoning: true
    }
  }),
  makeRegistryEntry({
    provider: 'anthropic',
    match: /^claude-3-7-sonnet(?:-\d{8}|-latest)?$/i,
    maxContextTokens: 200_000,
    maxOutputTokens: 64_000,
    charsPerToken: 3.75,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'anthropic_model_docs',
    providerRestrictions: {
      separateSystemField: true,
      minCacheableTokens: 1024,
      maxCacheBreakpoints: 4,
      supportsReasoningEffort: true,
      supportsThinkingTokens: true,
      reasoningMode: 'anthropic_thinking_budget',
      supportedEfforts: null,
      maxThinkingBudgetTokens: 32_000,
      omitTemperatureWhenReasoning: true
    }
  }),
  makeRegistryEntry({
    provider: 'anthropic',
    match: /^claude-3-5-(?:sonnet|haiku)(?:-\d{8}|-latest)?$/i,
    maxContextTokens: 200_000,
    maxOutputTokens: 8_192,
    charsPerToken: 3.75,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'anthropic_model_docs',
    providerRestrictions: {
      separateSystemField: true,
      minCacheableTokens: 1024,
      maxCacheBreakpoints: 4,
      supportsReasoningEffort: false,
      supportsThinkingTokens: false,
      reasoningMode: 'none'
    }
  }),
  makeRegistryEntry({
    provider: 'anthropic',
    match: /^claude-3-(?:opus|sonnet|haiku)(?:-\d{8}|-latest)?$/i,
    maxContextTokens: 200_000,
    maxOutputTokens: 4_096,
    charsPerToken: 3.75,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'anthropic_model_docs',
    providerRestrictions: {
      separateSystemField: true,
      minCacheableTokens: 1024,
      maxCacheBreakpoints: 4,
      supportsReasoningEffort: false,
      supportsThinkingTokens: false,
      reasoningMode: 'none'
    }
  }),

  // ---------------- Google Gemini ----------------
  makeRegistryEntry({
    provider: 'gemini',
    match: /^(?:models\/)?gemini-2\.5-(?:pro|flash|flash-lite)(?:-preview.*|-exp.*)?$/i,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    separateIoLimits: true,
    charsPerToken: 4.0,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'gemini_model_docs',
    providerRestrictions: {
      supportsThinkingTokens: true,
      supportsReasoningEffort: true,
      reasoningMode: 'gemini_thinking_budget',
      maxThinkingBudgetTokens: 24_576
    }
  }),
  makeRegistryEntry({
    provider: 'gemini',
    match: /^(?:models\/)?gemini-3(?:\.\d+)?-(?:pro|flash)(?:-preview.*|-exp.*)?$/i,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    separateIoLimits: true,
    charsPerToken: 4.0,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'gemini_model_docs',
    providerRestrictions: {
      supportsThinkingTokens: true,
      supportsReasoningEffort: true,
      reasoningMode: 'gemini_thinking_budget',
      maxThinkingBudgetTokens: 32_768
    }
  }),
  makeRegistryEntry({
    provider: 'gemini',
    match: /^(?:models\/)?gemini-2\.0-flash(?:-lite)?(?:-\d{3}|-exp)?$/i,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 8_192,
    separateIoLimits: true,
    charsPerToken: 4.0,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'gemini_model_docs',
    providerRestrictions: { supportsThinkingTokens: false, supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'gemini',
    match: /^(?:models\/)?gemini-1\.5-pro(?:-\d{3}|-latest)?$/i,
    maxContextTokens: 2_097_152,
    maxOutputTokens: 8_192,
    separateIoLimits: true,
    charsPerToken: 4.0,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'gemini_model_docs',
    providerRestrictions: { supportsThinkingTokens: false, supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'gemini',
    match: /^(?:models\/)?gemini-1\.5-flash(?:-\d{3}|-latest)?$/i,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 8_192,
    separateIoLimits: true,
    charsPerToken: 4.0,
    requiresStreamIncludeUsage: false,
    tokenCountingEndpointSupported: true,
    promptCachingSupported: true,
    source: 'gemini_model_docs',
    providerRestrictions: { supportsThinkingTokens: false, supportsReasoningEffort: false, reasoningMode: 'none' }
  }),

  // ---------------- Groq ----------------
  makeRegistryEntry({
    provider: 'groq',
    match: /^llama-3\.3-70b-versatile$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 32_768,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'groq',
    match: /^llama-3\.1-8b-instant$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 8_192,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'groq',
    match: /^(?:meta-llama\/)?llama-4-(?:scout|maverick)-17b-[a-z0-9-]+$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 8_192,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'groq',
    match: /^(?:qwen\/)?qwen3-32b$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 16_384,
    charsPerToken: 3.7,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: true, reasoningMode: 'reasoning_effort', supportedEfforts: ['none', 'default'] }
  }),
  makeRegistryEntry({
    provider: 'groq',
    match: /^openai\/gpt-oss-(?:20b|120b)$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 32_768,
    charsPerToken: 3.9,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: true, reasoningMode: 'openai_reasoning_effort', supportedEfforts: ['low', 'medium', 'high'] }
  }),
  makeRegistryEntry({
    provider: 'groq',
    match: /^mixtral-8x7b-32768$/i,
    maxContextTokens: 32_768,
    maxOutputTokens: 32_768,
    charsPerToken: 3.8,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'groq',
    match: /^gemma2-9b-it$/i,
    maxContextTokens: 8_192,
    maxOutputTokens: 8_192,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'groq_model_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),

  // ---------------- NVIDIA NIM ----------------
  makeRegistryEntry({
    provider: 'nvidia',
    match: /^meta\/llama-3\.[13]-(?:8b|70b|405b)-instruct$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 4_096,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'nvidia_nim_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'nvidia',
    match: /^nvidia\/llama-3\.[13]-nemotron-(?:51b|70b|253b)-instruct$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 8_192,
    charsPerToken: 3.85,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'nvidia_nim_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  }),
  makeRegistryEntry({
    provider: 'nvidia',
    match: /^deepseek-ai\/deepseek-(?:r1|v3)(?:-\d+)?$/i,
    maxContextTokens: 131_072,
    maxOutputTokens: 16_384,
    charsPerToken: 3.7,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'nvidia_nim_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none', fallbackStrategy: 'output_budget_only' }
  }),
  makeRegistryEntry({
    provider: 'nvidia',
    match: /^qwen\/qwen2\.5-(?:7b|32b|72b|coder-32b)-instruct$/i,
    maxContextTokens: 32_768,
    maxOutputTokens: 8_192,
    charsPerToken: 3.7,
    requiresStreamIncludeUsage: true,
    promptCachingSupported: false,
    source: 'nvidia_nim_docs',
    providerRestrictions: { supportsReasoningEffort: false, reasoningMode: 'none' }
  })
]);

function normalizeModelKey(providerFamily, model) {
  return `${String(providerFamily || 'custom').toLowerCase()}::${String(model || '').trim().toLowerCase()}`;
}

/**
 * Calibrated provider-aware token estimator.
 * Never returns negative or NaN; captures code/JSON density, non-ASCII text,
 * per-message framing overhead, tool schemas, multimodal blocks, and hidden provider scaffolding.
 */
export function estimateTextTokens(text, { provider = '', charsPerToken = null } = {}) {
  const str = typeof text === 'string' ? text : (text == null ? '' : String(text));
  if (!str) return 0;
  const len = str.length;
  const punctMatches = (str.match(/[{}\[\]"':,;=<>/\\()_]/g) || []).length;
  const nonAsciiMatches = (str.match(/[^\x00-\x7f]/g) || []).length;
  const punctRatio = punctMatches / Math.max(1, len);
  const p = String(provider || '').toLowerCase();
  let cpt = Number.isFinite(charsPerToken) && charsPerToken > 0
    ? charsPerToken
    : (p === 'anthropic' ? 3.75 : p === 'gemini' ? 4.0 : 3.9);
  if (punctRatio > 0.14) cpt -= 0.7;
  else if (punctRatio > 0.08) cpt -= 0.35;
  cpt = Math.max(2.5, cpt);
  const asciiCount = Math.max(0, len - nonAsciiMatches);
  return Math.max(1, Math.ceil(asciiCount / cpt + nonAsciiMatches * 0.9));
}

export function estimateContextPayloadTokens({
  provider = '',
  endpoint = '',
  model = '',
  messages = [],
  tools = [],
  effort = 'medium',
  purpose = 'task',
  charsPerToken = null,
  calibrationFactor = 1,
  maxOutputTokens = null
} = {}) {
  const family = detectTelemetryProviderFamily({ provider, endpoint, model });
  const breakdown = {
    systemTokens: 0,
    developerTokens: 0,
    historyTokens: 0,
    toolCallHistoryTokens: 0,
    toolDefinitionTokens: 0,
    userTokens: 0,
    attachmentTokens: 0,
    formattingOverheadTokens: 3, // base priming tokens per chat request
    providerHiddenOverheadTokens: 0
  };

  if (Array.isArray(messages)) {
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || typeof msg !== 'object') continue;
      const role = String(msg.role || 'user').toLowerCase();
      breakdown.formattingOverheadTokens += 4; // role + delimiters

      let textTokens = 0;
      let msgAttachments = 0;
      if (typeof msg.content === 'string') {
        textTokens = estimateTextTokens(msg.content, { provider: family, charsPerToken });
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part) continue;
          if (typeof part.text === 'string') {
            textTokens += estimateTextTokens(part.text, { provider: family, charsPerToken });
          } else if (part.type === 'image_url' || part.type === 'image') {
            msgAttachments += 765;
          } else if (part.type === 'input_audio') {
            msgAttachments += 600;
          } else if (part.type === 'document' || part.type === 'file') {
            msgAttachments += 1200;
          } else {
            try { textTokens += estimateTextTokens(JSON.stringify(part), { provider: family, charsPerToken }); } catch {}
          }
        }
      } else if (msg.content != null) {
        try { textTokens = estimateTextTokens(JSON.stringify(msg.content), { provider: family, charsPerToken }); } catch {}
      }

      if (Array.isArray(msg.attachments)) {
        for (const att of msg.attachments) {
          const kind = String(att?.kind || att?.mimeType || att?.mimetype || '').toLowerCase();
          if (kind.includes('image') || kind.includes('sticker')) msgAttachments += 765;
          else if (kind.includes('pdf') || kind.includes('document')) msgAttachments += 1200;
          else if (kind.includes('audio') || kind.includes('video')) msgAttachments += 600;
          else msgAttachments += 250;
        }
      }

      let tcTokens = 0;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        try { tcTokens += estimateTextTokens(JSON.stringify(msg.tool_calls), { provider: family, charsPerToken }); } catch {}
      }
      if (msg.function_call) {
        try { tcTokens += estimateTextTokens(JSON.stringify(msg.function_call), { provider: family, charsPerToken }); } catch {}
      }

      breakdown.attachmentTokens += msgAttachments;
      breakdown.toolCallHistoryTokens += tcTokens;
      if (role === 'system') breakdown.systemTokens += textTokens;
      else if (role === 'developer') breakdown.developerTokens += textTokens;
      else if (role === 'tool' || role === 'function') breakdown.toolCallHistoryTokens += textTokens;
      else if (role === 'user' && i === messages.length - 1) breakdown.userTokens += textTokens;
      else breakdown.historyTokens += textTokens;
    }
  }

  if (Array.isArray(tools) && tools.length > 0) {
    try {
      const schemaTokens = estimateTextTokens(JSON.stringify(tools), { provider: family, charsPerToken });
      // Providers serialize extra system/tool-use wrapper instructions alongside function schemas
      const toolSchemaScaffold = family === 'anthropic' ? 160 + tools.length * 14 : 96 + tools.length * 10;
      breakdown.toolDefinitionTokens = schemaTokens;
      breakdown.providerHiddenOverheadTokens += toolSchemaScaffold;
    } catch {}
  }

  const rawSubtotal = breakdown.systemTokens
    + breakdown.developerTokens
    + breakdown.historyTokens
    + breakdown.toolCallHistoryTokens
    + breakdown.toolDefinitionTokens
    + breakdown.userTokens
    + breakdown.attachmentTokens
    + breakdown.formattingOverheadTokens
    + breakdown.providerHiddenOverheadTokens;

  const factor = Number.isFinite(calibrationFactor) && calibrationFactor > 0
    ? Math.max(0.65, Math.min(1.5, calibrationFactor))
    : 1;
  // Scale only text/tool portions; keep explicit multimodal estimates conservative
  const scalableRaw = Math.max(0, rawSubtotal - breakdown.attachmentTokens);
  const estimatedInputTokens = Math.max(1, Math.ceil(scalableRaw * factor) + breakdown.attachmentTokens);

  const eff = String(effort || 'medium').toLowerCase();
  const purp = String(purpose || 'task').toLowerCase();
  let desiredOutput = 1536;
  if (['inbound_screening', 'task_acknowledgement', 'failure_explanation', 'system_notification'].includes(purp)) {
    desiredOutput = 384;
  } else if (['response_review', 'pre_action_rethink', 'stuck_wrapup', 'loop_warning'].includes(purp)) {
    desiredOutput = 768;
  } else if (eff === 'minimal') {
    desiredOutput = 512;
  } else if (eff === 'low') {
    desiredOutput = 768;
  } else if (eff === 'high') {
    desiredOutput = 4096;
  } else if (eff === 'maximum' || eff === 'deep' || eff === 'max') {
    desiredOutput = 6144;
  }

  const outCap = Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : 16_384;
  const outputReservation = Math.max(128, Math.min(outCap, desiredOutput));
  const reasoningReservation = (eff === 'maximum' || eff === 'deep' || eff === 'max')
    ? Math.min(outCap, 4096)
    : eff === 'high'
      ? Math.min(outCap, 2048)
      : (eff === 'medium' && (family === 'anthropic' || family === 'openai' || family === 'gemini'))
        ? Math.min(outCap, 512)
        : 0;

  return {
    providerFamily: family,
    breakdown,
    rawSubtotal,
    calibrationFactor: Number(factor.toFixed(4)),
    estimatedInputTokens,
    outputReservation,
    reasoningReservation,
    estimatedTotalTokens: estimatedInputTokens + outputReservation + reasoningReservation
  };
}

/**
 * Normalize usage across OpenAI, Anthropic, Gemini, Groq, NVIDIA NIM, and SSE partial chunks.
 * Explicitly respects:
 *  - Anthropic `input_tokens` = uncached tail, while `cache_read_input_tokens` + `cache_creation_input_tokens` remain in context consumption!
 *  - OpenAI `prompt_tokens` already includes `prompt_tokens_details.cached_tokens`.
 *  - Gemini `promptTokenCount` already includes `cachedContentTokenCount`; `thoughtsTokenCount` is reasoning usage.
 */
export function normalizeProviderUsage(rawPayloadOrUsage, {
  provider = '',
  endpoint = '',
  model = '',
  streamStatus = 'none', // 'none' | 'complete' | 'incomplete'
  partialStreamText = '',
  estimatedInputTokens = null
} = {}) {
  if (!rawPayloadOrUsage && streamStatus !== 'incomplete') return null;
  const family = detectTelemetryProviderFamily({ provider, endpoint, model });
  const root = rawPayloadOrUsage && typeof rawPayloadOrUsage === 'object' ? rawPayloadOrUsage : {};
  const u = root.usageMetadata || root.usage || root.x_groq?.usage || root.response?.usage || root;
  const hasUsageObj = Boolean(u && typeof u === 'object' && (
    u.input_tokens !== undefined
    || u.prompt_tokens !== undefined
    || u.promptTokens !== undefined
    || u.promptTokenCount !== undefined
    || u.inputTokens !== undefined
    || u.output_tokens !== undefined
    || u.completion_tokens !== undefined
    || u.candidatesTokenCount !== undefined
    || u.outputTokens !== undefined
    || u.total_tokens !== undefined
    || u.totalTokenCount !== undefined
  ));

  if (!hasUsageObj) {
    if (streamStatus === 'incomplete') {
      const estOut = partialStreamText ? estimateTextTokens(partialStreamText, { provider: family }) : 0;
      const estIn = Number.isFinite(estimatedInputTokens) ? Math.max(0, Math.round(estimatedInputTokens)) : 0;
      return {
        inputTokens: estIn,
        uncachedInputTokens: estIn,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: estOut,
        reasoningTokens: 0,
        totalTokens: estIn + estOut,
        source: USAGE_SOURCE.STREAM_PARTIAL,
        measurementConfidence: MEASUREMENT_CONFIDENCE.LOW,
        incompleteStream: true,
        providerReported: false
      };
    }
    return null;
  }

  let inputTokens = 0;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;

  // Gemini usageMetadata detection
  if (u.promptTokenCount !== undefined || u.candidatesTokenCount !== undefined || u.totalTokenCount !== undefined || u.thoughtsTokenCount !== undefined) {
    inputTokens = Math.max(0, Math.round(Number(u.promptTokenCount || 0)));
    cachedInputTokens = Math.max(0, Math.round(Number(u.cachedContentTokenCount || 0)));
    uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
    const candidates = Math.max(0, Math.round(Number(u.candidatesTokenCount || 0)));
    reasoningTokens = Math.max(0, Math.round(Number(u.thoughtsTokenCount || 0)));
    const reportedTotal = Math.round(Number(u.totalTokenCount || 0));
    // Gemini docs: totalTokenCount = promptTokenCount + candidatesTokenCount + thoughtsTokenCount (when thoughts aren't folded into candidatesTokenCount)
    outputTokens = (reportedTotal >= inputTokens + candidates + reasoningTokens)
      ? (candidates + reasoningTokens)
      : Math.max(candidates, reasoningTokens);
    totalTokens = reportedTotal > 0 ? reportedTotal : (inputTokens + outputTokens);
  } else if (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined || (family === 'anthropic' && u.input_tokens !== undefined)) {
    // Anthropic semantics: input_tokens is uncached portion after breakpoints; cache_read & cache_creation are ALSO in context window
    const rawUncached = Math.max(0, Math.round(Number(u.input_tokens ?? u.inputTokens ?? 0)));
    cachedInputTokens = Math.max(0, Math.round(Number(u.cache_read_input_tokens || 0)));
    cacheWriteTokens = Math.max(0, Math.round(Number(u.cache_creation_input_tokens || 0)));
    uncachedInputTokens = rawUncached;
    inputTokens = rawUncached + cachedInputTokens + cacheWriteTokens;
    outputTokens = Math.max(0, Math.round(Number(u.output_tokens ?? u.outputTokens ?? 0)));
    reasoningTokens = Math.max(0, Math.round(Number(u.thinking_tokens ?? u.output_tokens_details?.reasoning_tokens ?? 0)));
    totalTokens = Math.max(inputTokens + outputTokens, Math.round(Number(u.total_tokens ?? u.totalTokens ?? 0)));
  } else {
    // OpenAI / Groq / NVIDIA / Custom / Pre-normalized objects
    inputTokens = Math.max(0, Math.round(Number(
      u.prompt_tokens ?? u.input_tokens ?? u.promptTokens ?? u.inputTokens ?? 0
    )));
    cachedInputTokens = Math.max(0, Math.round(Number(
      u.cachedInputTokens ?? u.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.total_cached_tokens ?? 0
    )));
    uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
    outputTokens = Math.max(0, Math.round(Number(
      u.completion_tokens ?? u.output_tokens ?? u.completionTokens ?? u.outputTokens ?? 0
    )));
    reasoningTokens = Math.max(0, Math.round(Number(
      u.reasoningTokens ?? u.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? 0
    )));
    totalTokens = Math.max(0, Math.round(Number(
      u.total_tokens ?? u.totalTokens ?? (inputTokens + outputTokens)
    )));
    if (totalTokens === 0 && (inputTokens > 0 || outputTokens > 0)) {
      totalTokens = inputTokens + outputTokens;
    }
  }

  // If stream was incomplete AND output tokens weren't reported at all, fill partial output locally without hiding partial confidence
  const incompleteStream = streamStatus === 'incomplete';
  if (incompleteStream && outputTokens === 0 && partialStreamText) {
    outputTokens = estimateTextTokens(partialStreamText, { provider: family });
    totalTokens = inputTokens + outputTokens;
  }

  const source = incompleteStream
    ? USAGE_SOURCE.STREAM_PARTIAL
    : streamStatus === 'complete'
      ? USAGE_SOURCE.STREAM_FINAL
      : USAGE_SOURCE.PROVIDER_REPORTED;
  const measurementConfidence = incompleteStream
    ? (inputTokens > 0 ? MEASUREMENT_CONFIDENCE.MEDIUM : MEASUREMENT_CONFIDENCE.LOW)
    : MEASUREMENT_CONFIDENCE.EXACT;

  return {
    inputTokens,
    uncachedInputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    source,
    measurementConfidence,
    incompleteStream,
    providerReported: !incompleteStream || inputTokens > 0
  };
}

/**
 * Parse numeric context boundary hints from provider HTTP 400/413/422 error messages.
 */
export function parseContextErrorBoundary(detail = '') {
  const text = String(detail || '');
  if (!text || !CONTEXT_ERROR_RE.test(text)) return null;
  let reportedLimit = null;
  let reportedActual = null;
  const limitPatterns = [
    /maximum context length is\s*(\d[\d,]*)\s*tokens/i,
    /context(?:_length| window)?\s*(?:limit|max(?:imum)?)?\s*(?:is|of|:)\s*(\d[\d,]*)\s*tokens?/i,
    /exceeds(?: the)?\s*(?:max(?:imum)?\s*)?(?:context|input)\s*(?:length|limit|window)?\s*(?:of\s*)?(\d[\d,]*)/i,
    /max(?:imum)?\s*(?:prompt|input|context)\s*tokens?(?:\s*limit)?\s*(?:is|of|:|=)\s*(\d[\d,]*)/i
  ];
  for (const re of limitPatterns) {
    const m = text.match(re);
    if (m) {
      reportedLimit = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(reportedLimit) && reportedLimit > 0) break;
      reportedLimit = null;
    }
  }
  const actualPatterns = [
    /resulted in\s*(\d[\d,]*)\s*tokens/i,
    /you requested\s*(\d[\d,]*)\s*tokens/i,
    /(\d[\d,]*)\s*tokens\s*in your messages/i,
    /input(?:\s*token)?\s*count\s*(?:is|of|:|=)\s*(\d[\d,]*)/i
  ];
  for (const re of actualPatterns) {
    const m = text.match(re);
    if (m) {
      reportedActual = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(reportedActual) && reportedActual > 0) break;
      reportedActual = null;
    }
  }
  return {
    isContextError: true,
    reportedLimit,
    reportedActual,
    snippet: redact(text).slice(0, 220)
  };
}

export class ModelContextTelemetry {
  constructor({
    store = null,
    logger = null,
    now = () => Date.now(),
    onWarning = null,
    config = {}
  } = {}) {
    this.store = store;
    this.logger = logger;
    this.now = now;
    this.onWarning = typeof onWarning === 'function' ? onWarning : null;
    this.config = {
      staleDocumentedMs: Number.isFinite(config.staleDocumentedMs) ? config.staleDocumentedMs : DEFAULT_STALE_DOCUMENTED_MS,
      staleVerifiedMs: Number.isFinite(config.staleVerifiedMs) ? config.staleVerifiedMs : DEFAULT_STALE_VERIFIED_MS,
      conservativeUnknownWindow: Number.isFinite(config.conservativeUnknownWindow) ? config.conservativeUnknownWindow : DEFAULT_CONSERVATIVE_UNKNOWN_WINDOW,
      conservativeUnknownOutput: Number.isFinite(config.conservativeUnknownOutput) ? config.conservativeUnknownOutput : DEFAULT_CONSERVATIVE_UNKNOWN_OUTPUT,
      approachingThresholdPct: Number.isFinite(config.approachingThresholdPct) ? config.approachingThresholdPct : 0.80,
      criticalThresholdPct: Number.isFinite(config.criticalThresholdPct) ? config.criticalThresholdPct : 0.92,
      unreliableEstimationErrorPct: Number.isFinite(config.unreliableEstimationErrorPct) ? config.unreliableEstimationErrorPct : 0.25,
      recentLimit: Number.isInteger(config.recentLimit) ? config.recentLimit : DEFAULT_RECENT_TELEMETRY_LIMIT
    };

    // Mutable runtime registries keyed by `${providerFamily}::${modelLower}`
    this.overrides = new Map();
    this.discovered = new Map();
    this.observedBounds = new Map();
    this.calibrations = new Map(); // { factor, samples, mapeSum, maeSum, lastErrorPct }
    this.activeRequests = new Map(); // requestId -> in-flight record (concurrency-safe)
    this.recentRequests = [];
    this.recentWarnings = [];
    this.totals = {
      trackedRequests: 0,
      providerReportedRequests: 0,
      streamFinalRequests: 0,
      streamPartialRequests: 0,
      estimatedOnlyRequests: 0,
      overflowPreventedCount: 0,
      contextErrorCount: 0,
      totalInputTokens: 0,
      totalUncachedInputTokens: 0,
      totalCachedInputTokens: 0,
      totalOutputTokens: 0,
      totalReasoningTokens: 0
    };
  }

  /**
   * Explicit manual/admin configuration override with attribution.
   */
  setModelMetadataOverride({
    provider = 'custom',
    endpoint = '',
    model,
    maxContextTokens = null,
    maxOutputTokens = null,
    streamingUsageSupported = null,
    requiresStreamIncludeUsage = null,
    tokenCountingEndpointSupported = null,
    promptCachingSupported = null,
    reasoningSupported = null,
    reasoningMode = null,
    supportedEfforts = null,
    maxThinkingBudgetTokens = null,
    omitTemperatureWhenReasoning = null,
    updatedBy = 'admin',
    notes = ''
  } = {}) {
    if (!model || !String(model).trim()) {
      throw new TypeError('setModelMetadataOverride requires a non-empty model identifier.');
    }
    const family = detectTelemetryProviderFamily({ provider, endpoint, model });
    const key = normalizeModelKey(family, model);
    const nowMs = this.now();
    const record = {
      provider: family,
      model: String(model).trim(),
      maxContextTokens: Number.isFinite(maxContextTokens) && maxContextTokens > 0 ? Math.round(maxContextTokens) : null,
      maxOutputTokens: Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? Math.round(maxOutputTokens) : null,
      streamingUsageSupported: typeof streamingUsageSupported === 'boolean' ? streamingUsageSupported : null,
      requiresStreamIncludeUsage: typeof requiresStreamIncludeUsage === 'boolean' ? requiresStreamIncludeUsage : null,
      tokenCountingEndpointSupported: typeof tokenCountingEndpointSupported === 'boolean' ? tokenCountingEndpointSupported : null,
      promptCachingSupported: typeof promptCachingSupported === 'boolean' ? promptCachingSupported : null,
      reasoningSupported: typeof reasoningSupported === 'boolean' ? reasoningSupported : null,
      reasoningMode: typeof reasoningMode === 'string' && reasoningMode.trim() ? reasoningMode.trim() : null,
      supportedEfforts: Array.isArray(supportedEfforts) ? [...supportedEfforts] : null,
      maxThinkingBudgetTokens: Number.isFinite(maxThinkingBudgetTokens) && maxThinkingBudgetTokens > 0 ? Math.round(maxThinkingBudgetTokens) : null,
      omitTemperatureWhenReasoning: typeof omitTemperatureWhenReasoning === 'boolean' ? omitTemperatureWhenReasoning : null,
      updatedBy: String(updatedBy || 'admin'),
      notes: String(notes || '').slice(0, 200),
      verifiedAt: nowMs
    };
    this.overrides.set(key, record);
    return this.getModelCapacity({ provider: family, endpoint, model });
  }

  clearModelMetadataOverride({ provider = 'custom', endpoint = '', model } = {}) {
    const family = detectTelemetryProviderFamily({ provider, endpoint, model });
    this.overrides.delete(normalizeModelKey(family, model));
    return this.getModelCapacity({ provider: family, endpoint, model });
  }

  /**
   * Record API-discovered model metadata (promotes capacity status to VERIFIED when context limit is returned).
   */
  recordDiscoveredModelMetadata({
    provider = 'custom',
    endpoint = '',
    model,
    maxContextTokens = null,
    maxOutputTokens = null,
    separateIoLimits = null,
    streamingUsageSupported = null,
    promptCachingSupported = null,
    tokenCountingEndpointSupported = null,
    source = 'provider_models_api'
  } = {}) {
    if (!model || !String(model).trim()) return null;
    const family = detectTelemetryProviderFamily({ provider, endpoint, model });
    const key = normalizeModelKey(family, model);
    const nowMs = this.now();
    this.discovered.set(key, {
      provider: family,
      model: String(model).trim(),
      maxContextTokens: Number.isFinite(maxContextTokens) && maxContextTokens > 0 ? Math.round(maxContextTokens) : null,
      maxOutputTokens: Number.isFinite(maxOutputTokens) && maxOutputTokens > 0 ? Math.round(maxOutputTokens) : null,
      separateIoLimits: typeof separateIoLimits === 'boolean' ? separateIoLimits : null,
      streamingUsageSupported,
      promptCachingSupported,
      tokenCountingEndpointSupported,
      source,
      verifiedAt: nowMs
    });
    return this.getModelCapacity({ provider: family, endpoint, model });
  }

  /**
   * Active discovery query against OpenAI/Anthropic/Gemini/Groq/NVIDIA model info endpoints.
   * Non-destructive, bounded timeout, and falls back cleanly on error without inventing limits.
   */
  async discoverModelMetadata({
    provider = 'custom',
    endpoint = '',
    model = '',
    apiKey = '',
    fetchImpl = fetch,
    timeoutMs = 5_000
  } = {}) {
    if (!model || !apiKey || typeof fetchImpl !== 'function') {
      return this.getModelCapacity({ provider, endpoint, model });
    }
    const family = detectTelemetryProviderFamily({ provider, endpoint, model });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs));
    try {
      let url = '';
      const headers = { accept: 'application/json' };
      const cleanModel = String(model).trim();

      if (family === 'gemini') {
        const modelPath = cleanModel.startsWith('models/') ? cleanModel : `models/${encodeURIComponent(cleanModel)}`;
        const baseOrigin = endpoint ? (() => { try { return new URL(endpoint).origin; } catch { return 'https://generativelanguage.googleapis.com'; } })() : 'https://generativelanguage.googleapis.com';
        url = `${baseOrigin}/v1beta/${modelPath}`;
        headers['x-goog-api-key'] = apiKey;
      } else if (family === 'anthropic') {
        const baseOrigin = endpoint ? (() => { try { return new URL(endpoint).origin; } catch { return 'https://api.anthropic.com'; } })() : 'https://api.anthropic.com';
        url = `${baseOrigin}/v1/models/${encodeURIComponent(cleanModel)}`;
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        const defaultOrigin = family === 'openai'
          ? 'https://api.openai.com/v1'
          : family === 'groq'
            ? 'https://api.groq.com/openai/v1'
            : family === 'nvidia'
              ? 'https://integrate.api.nvidia.com/v1'
              : '';
        let baseUrl = defaultOrigin;
        if (endpoint) {
          try {
            const parsed = new URL(endpoint);
            const cleanedPath = parsed.pathname
              .replace(/\/chat\/completions\/?$/, '')
              .replace(/\/responses\/?$/, '')
              .replace(/\/+$/, '');
            baseUrl = `${parsed.origin}${cleanedPath || '/v1'}`;
          } catch {}
        }
        if (!baseUrl) return this.getModelCapacity({ provider: family, endpoint, model });
        url = `${baseUrl}/models/${encodeURIComponent(cleanModel)}`;
        headers.authorization = `Bearer ${apiKey}`;
      }

      const response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      if (!response?.ok) {
        return this.getModelCapacity({ provider: family, endpoint, model });
      }
      const data = await response.json().catch(() => null);
      if (!data || typeof data !== 'object') {
        return this.getModelCapacity({ provider: family, endpoint, model });
      }

      const maxContextTokens = Number(
        data.inputTokenLimit
        ?? data.context_window
        ?? data.context_length
        ?? data.max_model_len
        ?? data.max_context_tokens
        ?? data.max_input_tokens
        ?? 0
      );
      const maxOutputTokens = Number(
        data.outputTokenLimit
        ?? data.max_output_tokens
        ?? data.max_completion_tokens
        ?? data.max_tokens
        ?? 0
      );

      if (maxContextTokens > 0 || maxOutputTokens > 0) {
        return this.recordDiscoveredModelMetadata({
          provider: family,
          endpoint,
          model: cleanModel,
          maxContextTokens: maxContextTokens > 0 ? maxContextTokens : null,
          maxOutputTokens: maxOutputTokens > 0 ? maxOutputTokens : null,
          separateIoLimits: family === 'gemini' || undefined,
          tokenCountingEndpointSupported: family === 'gemini' || family === 'anthropic' || undefined,
          source: `${family}_models_api`
        });
      }
      return this.getModelCapacity({ provider: family, endpoint, model });
    } catch {
      return this.getModelCapacity({ provider: family, endpoint, model });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Optional provider pre-request token-counting endpoint support (Gemini :countTokens & Anthropic /v1/messages/count_tokens).
   * Returns { inputTokens, source: 'token_count_endpoint' } or null if unavailable/unsupported.
   */
  async countTokensWithProvider({
    provider = '',
    endpoint = '',
    model = '',
    apiKey = '',
    messages = [],
    tools = [],
    fetchImpl = fetch,
    timeoutMs = 3_000
  } = {}) {
    if (!model || !apiKey || typeof fetchImpl !== 'function') return null;
    const family = detectTelemetryProviderFamily({ provider, endpoint, model });
    if (family !== 'gemini' && family !== 'anthropic') return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(400, timeoutMs));
    try {
      const cleanModel = String(model).trim();
      if (family === 'gemini') {
        const baseOrigin = endpoint ? (() => { try { return new URL(endpoint).origin; } catch { return 'https://generativelanguage.googleapis.com'; } })() : 'https://generativelanguage.googleapis.com';
        const modelPath = cleanModel.startsWith('models/') ? cleanModel : `models/${encodeURIComponent(cleanModel)}`;
        const url = `${baseOrigin}/v1beta/${modelPath}:countTokens`;
        const sysParts = messages.filter(m => m?.role === 'system').map(m => ({ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') }));
        const contents = messages
          .filter(m => m?.role !== 'system')
          .map(m => ({
            role: m?.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') }]
          }));
        const body = {
          contents,
          ...(sysParts.length ? { systemInstruction: { parts: sysParts } } : {}),
          ...(Array.isArray(tools) && tools.length ? { tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: t.arguments || {} })) }] } : {})
        };
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        if (!res?.ok) return null;
        const json = await res.json().catch(() => null);
        const total = Number(json?.totalTokens ?? json?.promptTokenCount ?? 0);
        if (total > 0) {
          return {
            inputTokens: Math.round(total),
            source: USAGE_SOURCE.TOKEN_COUNT_ENDPOINT,
            confidence: MEASUREMENT_CONFIDENCE.EXACT
          };
        }
        return null;
      }

      if (family === 'anthropic') {
        const baseOrigin = endpoint ? (() => { try { return new URL(endpoint).origin; } catch { return 'https://api.anthropic.com'; } })() : 'https://api.anthropic.com';
        const url = `${baseOrigin}/v1/messages/count_tokens`;
        const sysText = messages.filter(m => m?.role === 'system').map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''))).join('\n\n');
        const anthropicMsgs = messages
          .filter(m => m?.role === 'user' || m?.role === 'assistant')
          .map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') }));
        const body = {
          model: cleanModel,
          messages: anthropicMsgs,
          ...(sysText ? { system: sysText } : {}),
          ...(Array.isArray(tools) && tools.length ? { tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.arguments || { type: 'object', properties: {} } })) } : {})
        };
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01'
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        if (!res?.ok) return null;
        const json = await res.json().catch(() => null);
        const input = Number(json?.input_tokens ?? 0);
        if (input > 0) {
          return {
            inputTokens: Math.round(input),
            source: USAGE_SOURCE.TOKEN_COUNT_ENDPOINT,
            confidence: MEASUREMENT_CONFIDENCE.EXACT
          };
        }
        return null;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Authoritative Model Context Metadata lookup following Section 14 priority:
   *  1. Admin explicit override -> CONFIGURED
   *  2. Live provider API model discovery -> VERIFIED
   *  3. Documented provider/model spec -> DOCUMENTED
   *  4. Observed operational boundaries (successes + context_length errors) -> ESTIMATED
   *  5. Honest UNKNOWN when absent (never invents limits!)
   */
  getModelCapacity({ provider = '', endpoint = '', model = '' } = {}) {
    const nowMs = this.now();
    const family = detectTelemetryProviderFamily({ provider, endpoint, model });
    const cleanModel = String(model || '').trim();
    const key = normalizeModelKey(family, cleanModel);

    const override = this.overrides.get(key) || null;
    const discovered = this.discovered.get(key) || null;
    const observed = this.observedBounds.get(key) || null;
    const cal = this.calibrations.get(key) || { factor: 1, samples: 0, mapeSum: 0, lastErrorPct: null };

    const docSpec = DOCUMENTED_MODEL_SPECS.find(entry => entry.provider === family && entry.match.test(cleanModel)) || null;

    // Resolve authoritative metadata tier
    let status = CONTEXT_CAPACITY_STATUS.UNKNOWN;
    let source = 'unknown';
    let maxContextTokens = null;
    let maxOutputTokens = null;
    let verifiedAtMs = null;
    let staleAfterMs = this.config.staleDocumentedMs;

    if (override && (override.maxContextTokens !== null || override.maxOutputTokens !== null)) {
      status = CONTEXT_CAPACITY_STATUS.CONFIGURED;
      source = `admin_override:${override.updatedBy}`;
      maxContextTokens = override.maxContextTokens ?? discovered?.maxContextTokens ?? docSpec?.maxContextTokens ?? null;
      maxOutputTokens = override.maxOutputTokens ?? discovered?.maxOutputTokens ?? docSpec?.maxOutputTokens ?? null;
      verifiedAtMs = override.verifiedAt;
      staleAfterMs = Infinity;
    } else if (discovered && discovered.maxContextTokens !== null) {
      status = CONTEXT_CAPACITY_STATUS.VERIFIED;
      source = discovered.source || 'provider_models_api';
      maxContextTokens = discovered.maxContextTokens;
      maxOutputTokens = discovered.maxOutputTokens ?? docSpec?.maxOutputTokens ?? null;
      verifiedAtMs = discovered.verifiedAt;
      staleAfterMs = this.config.staleVerifiedMs;
    } else if (docSpec) {
      status = CONTEXT_CAPACITY_STATUS.DOCUMENTED;
      source = docSpec.source;
      maxContextTokens = docSpec.maxContextTokens;
      maxOutputTokens = docSpec.maxOutputTokens;
      verifiedAtMs = docSpec.verifiedAt;
      staleAfterMs = this.config.staleDocumentedMs;
    } else if (observed && (observed.learnedUpperBound !== null || observed.learnedLowerBound !== null)) {
      status = CONTEXT_CAPACITY_STATUS.ESTIMATED;
      source = 'observed_context_boundary';
      // Stay safely under any rejected boundary or conservatively above proven successes if no rejection yet
      if (observed.learnedUpperBound !== null) {
        maxContextTokens = Math.max(2048, observed.learnedUpperBound);
      } else if (observed.learnedLowerBound !== null) {
        maxContextTokens = Math.max(this.config.conservativeUnknownWindow, observed.learnedLowerBound);
      }
      maxOutputTokens = docSpec?.maxOutputTokens ?? null;
      verifiedAtMs = observed.lastObservedAt;
      staleAfterMs = this.config.staleVerifiedMs;
    }

    const isStale = Boolean(
      verifiedAtMs
      && Number.isFinite(staleAfterMs)
      && (nowMs - verifiedAtMs) > staleAfterMs
    );

    const isConfirmedCapacity = CONFIRMED_CAPACITY_STATUSES.has(status);
    const conservativeBudget = {
      maxContextTokens: maxContextTokens ?? this.config.conservativeUnknownWindow,
      maxOutputTokens: maxOutputTokens ?? this.config.conservativeUnknownOutput,
      isConservativeFallback: status === CONTEXT_CAPACITY_STATUS.UNKNOWN
    };

    const avgEstimationErrorPct = cal.samples > 0 ? Number(((cal.mapeSum / cal.samples) * 100).toFixed(2)) : null;

    const restrictions = docSpec?.providerRestrictions || {};
    const reasoningSupported = override?.reasoningSupported !== null && override?.reasoningSupported !== undefined
      ? override.reasoningSupported
      : Boolean(restrictions.supportsReasoningEffort || restrictions.supportsThinkingTokens);
    const reasoningMode = override?.reasoningMode
      || (reasoningSupported ? (restrictions.reasoningMode || (family === 'gemini' ? 'gemini_thinking_budget' : family === 'anthropic' ? 'anthropic_adaptive_thinking' : 'openai_reasoning_effort')) : 'none');
    const supportedEfforts = override?.supportedEfforts
      || (reasoningSupported ? (restrictions.supportedEfforts || (reasoningMode === 'openai_reasoning_effort' ? ['low', 'medium', 'high'] : null)) : null);
    const maxThinkingBudgetTokens = override?.maxThinkingBudgetTokens
      ?? (restrictions.maxThinkingBudgetTokens ?? null);
    const omitTemperatureWhenReasoning = override?.omitTemperatureWhenReasoning !== null && override?.omitTemperatureWhenReasoning !== undefined
      ? override.omitTemperatureWhenReasoning
      : Boolean(restrictions.omitTemperatureWhenReasoning || restrictions.omitTemperature);

    return {
      provider: family,
      model: cleanModel,
      status,
      isConfirmedCapacity,
      maxContextTokens,
      maxOutputTokens,
      separateIoLimits: discovered?.separateIoLimits ?? docSpec?.separateIoLimits ?? (family === 'gemini'),
      conservativeBudget,
      source,
      verifiedAt: verifiedAtMs ? new Date(verifiedAtMs).toISOString() : null,
      isStale,
      tokenization: {
        charsPerToken: docSpec?.charsPerToken ?? (family === 'anthropic' ? 3.75 : family === 'gemini' ? 4.0 : 3.9),
        calibrationFactor: Number((cal.factor || 1).toFixed(4)),
        calibrationSamples: cal.samples || 0,
        avgEstimationErrorPct
      },
      capabilities: {
        streamingUsageSupported: override?.streamingUsageSupported ?? discovered?.streamingUsageSupported ?? docSpec?.streamingUsageSupported ?? (family !== 'custom'),
        requiresStreamIncludeUsage: override?.requiresStreamIncludeUsage ?? docSpec?.requiresStreamIncludeUsage ?? (family === 'openai' || family === 'groq' || family === 'nvidia' || family === 'together' || family === 'fireworks' || family === 'custom'),
        tokenCountingEndpointSupported: override?.tokenCountingEndpointSupported ?? discovered?.tokenCountingEndpointSupported ?? docSpec?.tokenCountingEndpointSupported ?? (family === 'gemini' || family === 'anthropic'),
        promptCachingSupported: override?.promptCachingSupported ?? discovered?.promptCachingSupported ?? docSpec?.promptCachingSupported ?? (family === 'openai' || family === 'anthropic' || family === 'gemini'),
        reasoning: {
          supported: reasoningSupported,
          mode: reasoningMode,
          supportedEfforts,
          supportsThinkingBudget: Boolean(restrictions.supportsThinkingTokens || maxThinkingBudgetTokens),
          maxThinkingBudgetTokens,
          omitTemperatureWhenReasoning,
          fallbackStrategy: reasoningSupported
            ? 'none'
            : (restrictions.fallbackStrategy || 'staged_decomposition')
        }
      },
      providerRestrictions: restrictions,
      observed: observed ? { ...observed } : null
    };
  }

  /**
   * Unified context capacity + estimation + remaining budget evaluation.
   * Never subtracts cached tokens from context window occupancy.
   */
  evaluateContext({
    provider = '',
    endpoint = '',
    model = '',
    messages = [],
    tools = [],
    effort = 'medium',
    purpose = 'task',
    knownInputTokens = null,
    cachedInputTokens = 0,
    tokenCountSource = null,
    fallbackModel = null,
    maxOutputTokensOverride = null
  } = {}) {
    const meta = this.getModelCapacity({ provider, endpoint, model });
    const est = estimateContextPayloadTokens({
      provider: meta.provider,
      endpoint,
      model: meta.model,
      messages,
      tools,
      effort,
      purpose,
      charsPerToken: meta.tokenization.charsPerToken,
      calibrationFactor: meta.tokenization.calibrationFactor,
      maxOutputTokens: maxOutputTokensOverride ?? meta.maxOutputTokens ?? meta.conservativeBudget.maxOutputTokens
    });

    const inputTokens = Number.isFinite(knownInputTokens) && knownInputTokens > 0
      ? Math.round(knownInputTokens)
      : est.estimatedInputTokens;
    // Cached tokens remain part of context occupancy even when cheaper/faster!
    const effectiveInputTokens = Math.max(inputTokens, Number(cachedInputTokens || 0));
    const effectiveTotalContext = meta.separateIoLimits
      ? effectiveInputTokens
      : effectiveInputTokens + est.outputReservation + est.reasoningReservation;

    const effectiveMaxContext = meta.maxContextTokens; // null when UNKNOWN!
    const effectiveMaxOutput = meta.maxOutputTokens;
    const remainingCapacity = effectiveMaxContext !== null
      ? effectiveMaxContext - effectiveTotalContext
      : null;
    const utilizationPct = effectiveMaxContext !== null && effectiveMaxContext > 0
      ? Number(((effectiveTotalContext / effectiveMaxContext) * 100).toFixed(2))
      : null;

    const warnings = [];
    const safeOperationalWindow = effectiveMaxContext ?? meta.conservativeBudget.maxContextTokens;
    if (meta.status === CONTEXT_CAPACITY_STATUS.UNKNOWN) {
      warnings.push({
        code: WARNING_CODES.UNKNOWN_MODEL_LIMIT,
        severity: 'info',
        message: `Context window for ${meta.provider}/${meta.model || 'unknown'} is UNKNOWN; enforcing conservative budget (${meta.conservativeBudget.maxContextTokens} tokens).`
      });
    }
    if (meta.isStale) {
      warnings.push({
        code: WARNING_CODES.STALE_METADATA,
        severity: 'warn',
        message: `Context metadata for ${meta.provider}/${meta.model} is stale (${meta.verifiedAt}).`
      });
    }
    if (meta.tokenization.avgEstimationErrorPct !== null && meta.tokenization.avgEstimationErrorPct > (this.config.unreliableEstimationErrorPct * 100)) {
      warnings.push({
        code: WARNING_CODES.UNRELIABLE_ESTIMATION,
        severity: 'warn',
        message: `Token estimation average error is ${meta.tokenization.avgEstimationErrorPct}% on ${meta.provider}/${meta.model}.`
      });
    }
    if (effectiveMaxContext !== null) {
      if (effectiveInputTokens >= effectiveMaxContext || effectiveTotalContext > effectiveMaxContext) {
        warnings.push({
          code: WARNING_CODES.REQUEST_EXCEEDS_LIMIT,
          severity: 'error',
          excessTokens: Math.max(1, effectiveTotalContext - effectiveMaxContext),
          message: `Request context (${effectiveTotalContext} tokens incl. reservations) exceeds ${meta.model} capacity (${effectiveMaxContext}).`
        });
      } else if ((effectiveTotalContext / effectiveMaxContext) >= this.config.approachingThresholdPct) {
        warnings.push({
          code: WARNING_CODES.APPROACHING_LIMIT,
          severity: (effectiveTotalContext / effectiveMaxContext) >= this.config.criticalThresholdPct ? 'high' : 'warn',
          utilizationPct,
          message: `Context usage at ${utilizationPct}% of ${meta.model} window.`
        });
      }
      if (!meta.separateIoLimits && (effectiveMaxContext - effectiveInputTokens) < Math.min(256, est.outputReservation)) {
        warnings.push({
          code: WARNING_CODES.INSUFFICIENT_OUTPUT_RESERVE,
          severity: 'high',
          availableForOutput: Math.max(0, effectiveMaxContext - effectiveInputTokens),
          desiredOutput: est.outputReservation,
          message: `Only ${Math.max(0, effectiveMaxContext - effectiveInputTokens)} tokens remain for output completion (desired ${est.outputReservation}).`
        });
      }
    } else if (effectiveTotalContext > safeOperationalWindow) {
      warnings.push({
        code: WARNING_CODES.APPROACHING_LIMIT,
        severity: 'warn',
        message: `Estimated request (${effectiveTotalContext} tokens) exceeds conservative unknown-model budget (${safeOperationalWindow}).`
      });
    }

    if (fallbackModel) {
      const fbMeta = this.getModelCapacity({ provider: fallbackModel.provider || meta.provider, endpoint: fallbackModel.endpoint || endpoint, model: fallbackModel.model || fallbackModel });
      if (fbMeta.maxContextTokens !== null && effectiveTotalContext > fbMeta.maxContextTokens) {
        warnings.push({
          code: WARNING_CODES.FALLBACK_CAPACITY_MISMATCH,
          severity: 'warn',
          fallbackModel: fbMeta.model,
          fallbackMaxContextTokens: fbMeta.maxContextTokens,
          message: `Fallback model ${fbMeta.model} (${fbMeta.maxContextTokens}) is smaller than current request (${effectiveTotalContext}).`
        });
      }
    }

    const wouldHardOverflow = meta.isConfirmedCapacity && effectiveMaxContext !== null && effectiveInputTokens >= effectiveMaxContext;
    const wouldOverflowWithReserve = meta.isConfirmedCapacity && effectiveMaxContext !== null && effectiveTotalContext > effectiveMaxContext;

    return {
      modelMeta: meta,
      capacityStatus: meta.status,
      maxContextTokens: effectiveMaxContext,
      maxOutputTokens: effectiveMaxOutput,
      conservativeBudget: meta.conservativeBudget,
      estimationSource: tokenCountSource || (meta.tokenization.calibrationSamples >= 2 ? 'calibrated_tokenizer' : 'provider_tokenizer'),
      estimationConfidence: tokenCountSource === USAGE_SOURCE.TOKEN_COUNT_ENDPOINT
        ? MEASUREMENT_CONFIDENCE.EXACT
        : meta.tokenization.calibrationSamples >= 3
          ? MEASUREMENT_CONFIDENCE.HIGH
          : MEASUREMENT_CONFIDENCE.MEDIUM,
      inputBreakdown: est.breakdown,
      estimatedInputTokens: effectiveInputTokens,
      cachedInputTokens: Number(cachedInputTokens || 0),
      outputReservation: est.outputReservation,
      reasoningReservation: est.reasoningReservation,
      estimatedTotalContext: effectiveTotalContext,
      remainingCapacity,
      utilizationPct,
      wouldHardOverflow,
      wouldOverflowWithReserve,
      excessTokens: effectiveMaxContext !== null ? Math.max(0, effectiveTotalContext - effectiveMaxContext) : 0,
      warnings
    };
  }

  /**
   * Pre-request registration inside ApiTrafficRegulator.execute().
   * Enforces safe overflow prevention when confirmed limit is exceeded and requested.
   */
  beginRequest({
    requestId = randomUUID(),
    taskId = null,
    conversationId = null,
    provider = 'custom',
    endpoint = '',
    model = '',
    messages = null,
    tools = null,
    estimatedInputTokens = 256,
    estimatedOutputTokens = 512,
    reasoningReservation = 0,
    cachedInputTokens = 0,
    purpose = 'llm_request',
    effort = 'medium',
    stream = false,
    checkOverflow = false,
    overflowMarginTokens = 0
  } = {}) {
    const nowMs = this.now();
    const evalResult = Array.isArray(messages)
      ? this.evaluateContext({ provider, endpoint, model, messages, tools, effort, purpose, cachedInputTokens })
      : this._evaluateFromTokenCounts({
          provider,
          endpoint,
          model,
          estimatedInputTokens,
          estimatedOutputTokens,
          reasoningReservation,
          cachedInputTokens
        });

    const maxCtx = evalResult.maxContextTokens;
    const minNeededWithReserve = evalResult.estimatedInputTokens + Math.min(256, evalResult.outputReservation);
    const exceedsConfirmed = evalResult.modelMeta.isConfirmedCapacity
      && maxCtx !== null
      && (evalResult.estimatedTotalContext - overflowMarginTokens) > maxCtx
      && minNeededWithReserve > maxCtx;

    if (checkOverflow && (exceedsConfirmed || evalResult.wouldOverflowWithReserve)) {
      this.totals.overflowPreventedCount += 1;
      const record = {
        requestId,
        taskId,
        conversationId,
        provider: evalResult.modelMeta.provider,
        model: evalResult.modelMeta.model,
        capacityStatus: evalResult.capacityStatus,
        maxContextTokens: maxCtx,
        estimatedInputTokens: evalResult.estimatedInputTokens,
        outputReservation: evalResult.outputReservation,
        reasoningReservation: evalResult.reasoningReservation,
        estimatedTotalContext: evalResult.estimatedTotalContext,
        cachedInputTokens: evalResult.cachedInputTokens,
        remainingCapacity: evalResult.remainingCapacity,
        excessTokens: evalResult.excessTokens,
        status: 'overflow_prevented',
        overflowPrevented: true,
        stream: Boolean(stream),
        warnings: evalResult.warnings,
        startedAt: new Date(nowMs).toISOString(),
        completedAt: new Date(nowMs).toISOString()
      };
      this._pushRecent(record);
      for (const w of evalResult.warnings) this._emitWarning({ ...w, requestId, taskId, provider: record.provider, model: record.model });

      const err = new Error(
        `Request context (${evalResult.estimatedTotalContext} tokens) exceeds ${record.provider}/${record.model} context window (${maxCtx} tokens, ${record.capacityStatus}). Reduce context by at least ${Math.max(1, evalResult.excessTokens)} tokens.`
      );
      err.code = 'CONTEXT_OVERFLOW_PREVENTED';
      err.retryable = false;
      err.telemetry = record;
      throw err;
    }

    for (const w of evalResult.warnings) {
      if (w.code !== WARNING_CODES.UNKNOWN_MODEL_LIMIT) {
        this._emitWarning({ ...w, requestId, taskId, provider: evalResult.modelMeta.provider, model: evalResult.modelMeta.model });
      }
    }

    const activeRecord = {
      requestId,
      taskId,
      conversationId,
      provider: evalResult.modelMeta.provider,
      endpoint: endpoint ? String(endpoint).slice(0, 160) : '',
      model: evalResult.modelMeta.model,
      capacityStatus: evalResult.capacityStatus,
      maxContextTokens: evalResult.maxContextTokens,
      maxOutputTokens: evalResult.maxOutputTokens,
      separateIoLimits: evalResult.modelMeta.separateIoLimits,
      conservativeBudget: evalResult.conservativeBudget,
      estimatedInputTokens: evalResult.estimatedInputTokens,
      outputReservation: evalResult.outputReservation,
      reasoningReservation: evalResult.reasoningReservation,
      estimatedTotalContext: evalResult.estimatedTotalContext,
      estimationSource: evalResult.estimationSource,
      estimationConfidence: evalResult.estimationConfidence,
      cachedInputTokens: evalResult.cachedInputTokens,
      remainingCapacity: evalResult.remainingCapacity,
      utilizationPct: evalResult.utilizationPct,
      purpose,
      stream: Boolean(stream),
      status: 'in_flight',
      overflowPrevented: false,
      warnings: evalResult.warnings,
      startedAtMs: nowMs,
      startedAt: new Date(nowMs).toISOString()
    };
    this.activeRequests.set(requestId, activeRecord);
    return activeRecord;
  }

  _evaluateFromTokenCounts({
    provider,
    endpoint,
    model,
    estimatedInputTokens,
    estimatedOutputTokens,
    reasoningReservation = 0,
    cachedInputTokens = 0
  }) {
    const meta = this.getModelCapacity({ provider, endpoint, model });
    const inTok = Math.max(0, Math.round(Number(estimatedInputTokens) || 0));
    const effectiveIn = Math.max(inTok, Math.round(Number(cachedInputTokens) || 0));
    const outRes = Math.max(0, Math.round(Number(estimatedOutputTokens) || 0));
    const reasonRes = Math.max(0, Math.round(Number(reasoningReservation) || 0));
    const total = meta.separateIoLimits ? effectiveIn : (effectiveIn + outRes + reasonRes);
    const maxCtx = meta.maxContextTokens;
    const remainingCapacity = maxCtx !== null ? maxCtx - total : null;
    const utilizationPct = maxCtx !== null && maxCtx > 0 ? Number(((total / maxCtx) * 100).toFixed(2)) : null;

    const warnings = [];
    if (meta.status === CONTEXT_CAPACITY_STATUS.UNKNOWN) {
      warnings.push({
        code: WARNING_CODES.UNKNOWN_MODEL_LIMIT,
        severity: 'info',
        message: `Context window for ${meta.provider}/${meta.model || 'unknown'} is UNKNOWN; using conservative budget.`
      });
    }
    if (meta.isStale) {
      warnings.push({
        code: WARNING_CODES.STALE_METADATA,
        severity: 'warn',
        message: `Context metadata for ${meta.provider}/${meta.model} is stale.`
      });
    }
    if (maxCtx !== null) {
      if (total > maxCtx) {
        warnings.push({
          code: WARNING_CODES.REQUEST_EXCEEDS_LIMIT,
          severity: 'error',
          excessTokens: total - maxCtx,
          message: `Request context (${total}) exceeds ${meta.model} capacity (${maxCtx}).`
        });
      } else if ((total / maxCtx) >= this.config.approachingThresholdPct) {
        warnings.push({
          code: WARNING_CODES.APPROACHING_LIMIT,
          severity: (total / maxCtx) >= this.config.criticalThresholdPct ? 'high' : 'warn',
          utilizationPct,
          message: `Context usage at ${utilizationPct}% of ${meta.model} window.`
        });
      }
      if (!meta.separateIoLimits && (maxCtx - effectiveIn) < Math.min(256, outRes)) {
        warnings.push({
          code: WARNING_CODES.INSUFFICIENT_OUTPUT_RESERVE,
          severity: 'high',
          availableForOutput: Math.max(0, maxCtx - effectiveIn),
          desiredOutput: outRes,
          message: `Low remaining output headroom (${Math.max(0, maxCtx - effectiveIn)} tokens).`
        });
      }
    }

    return {
      modelMeta: meta,
      capacityStatus: meta.status,
      maxContextTokens: maxCtx,
      maxOutputTokens: meta.maxOutputTokens,
      conservativeBudget: meta.conservativeBudget,
      estimationSource: 'precomputed_estimate',
      estimationConfidence: MEASUREMENT_CONFIDENCE.MEDIUM,
      inputBreakdown: null,
      estimatedInputTokens: effectiveIn,
      cachedInputTokens: Number(cachedInputTokens || 0),
      outputReservation: outRes,
      reasoningReservation: reasonRes,
      estimatedTotalContext: total,
      remainingCapacity,
      utilizationPct,
      wouldHardOverflow: meta.isConfirmedCapacity && maxCtx !== null && effectiveIn >= maxCtx,
      wouldOverflowWithReserve: meta.isConfirmedCapacity && maxCtx !== null && total > maxCtx,
      excessTokens: maxCtx !== null ? Math.max(0, total - maxCtx) : 0,
      warnings
    };
  }

  /**
   * Finalize an active telemetry request with provider usage, stream completeness, or context-limit errors.
   */
  completeRequest(requestId, {
    ok = true,
    status = 200,
    usage = null,
    payload = null,
    error = null,
    streamStatus = 'none',
    partialStreamText = ''
  } = {}) {
    const nowMs = this.now();
    const active = this.activeRequests.get(requestId);
    if (!active) return null;
    this.activeRequests.delete(requestId);

    const normalizedUsage = usage && usage.providerReported !== undefined
      ? usage
      : normalizeProviderUsage(usage || payload, {
          provider: active.provider,
          endpoint: active.endpoint,
          model: active.model,
          streamStatus: active.stream && streamStatus === 'none' ? (ok ? 'complete' : 'incomplete') : streamStatus,
          partialStreamText,
          estimatedInputTokens: active.estimatedInputTokens
        });

    const key = normalizeModelKey(active.provider, active.model);
    let contextErrorInfo = null;

    if (!ok) {
      const detailText = String(
        error?.details?.providerDetail
        || error?.providerPayload?.error?.message
        || error?.message
        || payload?.error?.message
        || payload?.message
        || ''
      );
      contextErrorInfo = parseContextErrorBoundary(detailText);
      if (contextErrorInfo) {
        this.totals.contextErrorCount += 1;
        this._learnFromContextError(key, active, contextErrorInfo, nowMs);
      }
    }

    const actualInputTokens = normalizedUsage?.inputTokens ?? null;
    const actualUncachedInput = normalizedUsage?.uncachedInputTokens ?? null;
    const actualCachedInput = normalizedUsage?.cachedInputTokens ?? active.cachedInputTokens ?? 0;
    const actualOutputTokens = normalizedUsage?.outputTokens ?? null;
    const actualReasoningTokens = normalizedUsage?.reasoningTokens ?? 0;
    const actualTotalTokens = normalizedUsage?.totalTokens ?? null;
    const usageSource = normalizedUsage?.source || (ok ? USAGE_SOURCE.ESTIMATED : USAGE_SOURCE.UNKNOWN);
    const confidence = normalizedUsage?.measurementConfidence || (ok ? MEASUREMENT_CONFIDENCE.LOW : MEASUREMENT_CONFIDENCE.UNKNOWN);
    const incompleteStream = Boolean(normalizedUsage?.incompleteStream);

    if (ok && actualInputTokens !== null && actualInputTokens > 0) {
      this._learnFromSuccess(key, active, actualInputTokens, actualTotalTokens || actualInputTokens, nowMs);
    }

    // Update calibration factor only on complete, non-partial provider-reported input counts
    let estimationErrorTokens = null;
    let estimationErrorPct = null;
    if (normalizedUsage?.providerReported && !incompleteStream && actualInputTokens > 0 && active.estimatedInputTokens > 0) {
      estimationErrorTokens = actualInputTokens - active.estimatedInputTokens;
      estimationErrorPct = Number(((Math.abs(estimationErrorTokens) / actualInputTokens) * 100).toFixed(2));
      this._updateCalibration(key, active.estimatedInputTokens, actualInputTokens);
    }

    const consumedContext = active.separateIoLimits
      ? (actualInputTokens ?? active.estimatedInputTokens)
      : (actualTotalTokens ?? ((actualInputTokens ?? active.estimatedInputTokens) + (actualOutputTokens ?? 0)));
    const remainingCapacity = active.maxContextTokens !== null
      ? (active.maxContextTokens - consumedContext)
      : null;

    this.totals.trackedRequests += 1;
    if (usageSource === USAGE_SOURCE.PROVIDER_REPORTED) this.totals.providerReportedRequests += 1;
    else if (usageSource === USAGE_SOURCE.STREAM_FINAL) this.totals.streamFinalRequests += 1;
    else if (usageSource === USAGE_SOURCE.STREAM_PARTIAL) this.totals.streamPartialRequests += 1;
    else if (usageSource === USAGE_SOURCE.ESTIMATED) this.totals.estimatedOnlyRequests += 1;

    if (actualInputTokens !== null) {
      this.totals.totalInputTokens += actualInputTokens;
      this.totals.totalUncachedInputTokens += (actualUncachedInput ?? Math.max(0, actualInputTokens - actualCachedInput));
      this.totals.totalCachedInputTokens += actualCachedInput;
    }
    if (actualOutputTokens !== null) this.totals.totalOutputTokens += actualOutputTokens;
    this.totals.totalReasoningTokens += actualReasoningTokens;

    const record = {
      requestId: active.requestId,
      taskId: active.taskId,
      conversationId: active.conversationId,
      provider: active.provider,
      model: active.model,
      capacityStatus: active.capacityStatus,
      maxContextTokens: active.maxContextTokens,
      maxOutputTokens: active.maxOutputTokens,
      estimatedInputTokens: active.estimatedInputTokens,
      outputReservation: active.outputReservation,
      reasoningReservation: active.reasoningReservation,
      inputTokens: actualInputTokens ?? active.estimatedInputTokens,
      uncachedInputTokens: actualUncachedInput ?? Math.max(0, (actualInputTokens ?? active.estimatedInputTokens) - actualCachedInput),
      cachedInputTokens: actualCachedInput,
      outputTokens: actualOutputTokens,
      reasoningTokens: actualReasoningTokens,
      totalTokens: actualTotalTokens,
      consumedContextTokens: consumedContext,
      remainingCapacity,
      estimationSource: active.estimationSource,
      usageSource,
      measurementConfidence: confidence,
      incompleteStream,
      estimationErrorTokens,
      estimationErrorPct,
      status: ok ? (incompleteStream ? 'incomplete_stream' : 'completed') : (contextErrorInfo ? 'context_overflow_error' : 'failed'),
      httpStatus: status,
      contextError: contextErrorInfo,
      stream: active.stream,
      warnings: active.warnings,
      durationMs: Math.max(0, nowMs - active.startedAtMs),
      startedAt: active.startedAt,
      completedAt: new Date(nowMs).toISOString()
    };
    this._pushRecent(record);
    return record;
  }

  _updateCalibration(key, estimatedInput, actualInput) {
    if (!(estimatedInput > 0 && actualInput > 0)) return;
    const prev = this.calibrations.get(key) || { factor: 1, samples: 0, mapeSum: 0, lastErrorPct: null };
    const ratio = Math.max(0.65, Math.min(1.5, (actualInput / estimatedInput) * prev.factor));
    const alpha = prev.samples < 3 ? 0.45 : 0.25;
    const nextFactor = prev.factor * (1 - alpha) + ratio * alpha;
    const absPctError = Math.abs(actualInput - estimatedInput) / actualInput;
    prev.factor = Math.max(0.65, Math.min(1.5, nextFactor));
    prev.samples += 1;
    prev.mapeSum += absPctError;
    prev.lastErrorPct = Number((absPctError * 100).toFixed(2));
    this.calibrations.set(key, prev);
  }

  _learnFromSuccess(key, active, actualInputTokens, actualTotalTokens, nowMs) {
    const obs = this.observedBounds.get(key) || {
      successes: 0,
      maxSucceededInputTokens: 0,
      maxSucceededTotalTokens: 0,
      contextErrors: 0,
      minRejectedTokens: null,
      learnedLowerBound: null,
      learnedUpperBound: null,
      lastObservedAt: nowMs,
      lastErrorAt: null
    };
    obs.successes += 1;
    obs.maxSucceededInputTokens = Math.max(obs.maxSucceededInputTokens, actualInputTokens);
    obs.maxSucceededTotalTokens = Math.max(obs.maxSucceededTotalTokens, actualTotalTokens);
    obs.learnedLowerBound = obs.maxSucceededTotalTokens;
    obs.lastObservedAt = nowMs;
    this.observedBounds.set(key, obs);
  }

  _learnFromContextError(key, active, errInfo, nowMs) {
    const obs = this.observedBounds.get(key) || {
      successes: 0,
      maxSucceededInputTokens: 0,
      maxSucceededTotalTokens: 0,
      contextErrors: 0,
      minRejectedTokens: null,
      learnedLowerBound: null,
      learnedUpperBound: null,
      lastObservedAt: nowMs,
      lastErrorAt: null
    };
    obs.contextErrors += 1;
    obs.lastErrorAt = nowMs;
    obs.lastObservedAt = nowMs;

    if (Number.isFinite(errInfo.reportedLimit) && errInfo.reportedLimit > 0) {
      // Explicit provider error boundary (still treat safely as ESTIMATED until /models confirms)
      obs.learnedUpperBound = obs.learnedUpperBound !== null
        ? Math.min(obs.learnedUpperBound, errInfo.reportedLimit)
        : errInfo.reportedLimit;
    } else {
      const rejectedSize = errInfo.reportedActual || active.estimatedInputTokens;
      if (rejectedSize > 0) {
        obs.minRejectedTokens = obs.minRejectedTokens !== null
          ? Math.min(obs.minRejectedTokens, rejectedSize)
          : rejectedSize;
        // Leave a 5% conservative margin below the smallest failing request size
        const safeCeiling = Math.max(obs.maxSucceededTotalTokens || 2048, Math.floor(obs.minRejectedTokens * 0.95));
        obs.learnedUpperBound = obs.learnedUpperBound !== null
          ? Math.min(obs.learnedUpperBound, safeCeiling)
          : safeCeiling;
      }
    }
    this.observedBounds.set(key, obs);
  }

  _emitWarning(warning) {
    const entry = { at: new Date(this.now()).toISOString(), ...warning };
    this.recentWarnings.push(entry);
    if (this.recentWarnings.length > 40) this.recentWarnings.shift();
    try {
      this.onWarning?.(entry);
    } catch {}
  }

  _pushRecent(record) {
    this.recentRequests.push(record);
    if (this.recentRequests.length > this.config.recentLimit) {
      this.recentRequests.shift();
    }
  }

  getConversationTelemetry(conversationOrTaskId) {
    if (!conversationOrTaskId) return [];
    return this.recentRequests.filter(
      r => r.taskId === conversationOrTaskId || r.conversationId === conversationOrTaskId
    );
  }

  diagnostics() {
    const models = new Map();
    const registerModel = (provider, model) => {
      if (!model) return;
      const k = normalizeModelKey(provider, model);
      if (!models.has(k)) models.set(k, this.getModelCapacity({ provider, model }));
    };

    for (const r of this.activeRequests.values()) registerModel(r.provider, r.model);
    for (const r of this.recentRequests) registerModel(r.provider, r.model);
    for (const o of this.overrides.values()) registerModel(o.provider, o.model);
    for (const d of this.discovered.values()) registerModel(d.provider, d.model);

    return {
      totals: { ...this.totals },
      activeRequests: [...this.activeRequests.values()].map(r => ({
        requestId: r.requestId,
        taskId: r.taskId,
        provider: r.provider,
        model: r.model,
        capacityStatus: r.capacityStatus,
        estimatedInputTokens: r.estimatedInputTokens,
        outputReservation: r.outputReservation,
        reasoningReservation: r.reasoningReservation,
        remainingCapacity: r.remainingCapacity,
        stream: r.stream,
        startedAt: r.startedAt
      })),
      models: [...models.values()],
      recentRequests: this.recentRequests.slice(-20),
      recentWarnings: this.recentWarnings.slice(-15)
    };
  }
}

export function listDocumentedModelSpecs() {
  return DOCUMENTED_MODEL_SPECS.map(s => ({
    provider: s.provider,
    pattern: s.match.source,
    maxContextTokens: s.maxContextTokens,
    maxOutputTokens: s.maxOutputTokens,
    separateIoLimits: s.separateIoLimits,
    streamingUsageSupported: s.streamingUsageSupported,
    requiresStreamIncludeUsage: s.requiresStreamIncludeUsage,
    tokenCountingEndpointSupported: s.tokenCountingEndpointSupported,
    promptCachingSupported: s.promptCachingSupported,
    source: s.source,
    status: s.status
  }));
}
