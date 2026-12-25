/**
 * Centralized Context Budget Manager for EMMA.
 *
 * Delegates model context-window discovery, provenance status
 * (VERIFIED | DOCUMENTED | CONFIGURED | ESTIMATED | UNKNOWN), and
 * provider-aware token estimation to the single authoritative
 * ModelContextTelemetry registry (owned by ApiTrafficRegulator).
 */

import {
  CONTEXT_CAPACITY_STATUS,
  ModelContextTelemetry,
  estimateTextTokens
} from '../server/lib/model-context-telemetry.mjs';

let FALLBACK_TELEMETRY = null;
function getTelemetryProvider(rateRegulator = null) {
  if (rateRegulator?.contextTelemetry) return rateRegulator.contextTelemetry;
  if (typeof rateRegulator?.getModelCapacity === 'function') return rateRegulator;
  if (!FALLBACK_TELEMETRY) FALLBACK_TELEMETRY = new ModelContextTelemetry();
  return FALLBACK_TELEMETRY;
}

export function resolveModelContextWindow(model = '', provider = '', { endpoint = '', rateRegulator = null } = {}) {
  const telemetry = getTelemetryProvider(rateRegulator);
  const cap = telemetry.getModelCapacity({ provider, endpoint, model });
  const isUnknown = cap.maxContextTokens === null;
  return {
    provider: cap.provider,
    model: cap.model,
    status: cap.status,
    isConfirmedCapacity: cap.isConfirmedCapacity,
    contextWindow: cap.maxContextTokens ?? cap.conservativeBudget.maxContextTokens,
    rawMaxContextTokens: cap.maxContextTokens,
    maxOutputTokens: cap.maxOutputTokens ?? cap.conservativeBudget.maxOutputTokens,
    rawMaxOutputTokens: cap.maxOutputTokens,
    separateIoLimits: cap.separateIoLimits,
    isStale: cap.isStale,
    isUnknown,
    source: cap.source,
    tokenization: cap.tokenization,
    capabilities: cap.capabilities
  };
}

/**
 * Calibrated token estimator shared with ModelContextTelemetry.
 */
export function estimateTokens(text, provider = '') {
  return estimateTextTokens(text, { provider });
}

export function estimateMessageTokens(msg, provider = '') {
  if (!msg) return 0;
  let tokens = 4; // role/framing overhead
  if (typeof msg.content === 'string') {
    tokens += estimateTokens(msg.content, provider);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part) continue;
      if (typeof part.text === 'string') tokens += estimateTokens(part.text, provider);
      else if (part.type === 'image' || part.type === 'image_url') tokens += 765;
      else if (part.type === 'input_audio') tokens += 600;
      else if (part.type === 'document' || part.type === 'file') tokens += 1200;
      else tokens += estimateTokens(JSON.stringify(part), provider);
    }
  } else if (msg.content != null) {
    tokens += estimateTokens(JSON.stringify(msg.content), provider);
  }
  if (Array.isArray(msg.attachments)) {
    for (const att of msg.attachments) {
      const kind = String(att?.kind || att?.mimeType || att?.mimetype || '').toLowerCase();
      if (kind.includes('image') || kind.includes('sticker')) tokens += 765;
      else if (kind.includes('pdf') || kind.includes('document')) tokens += 1200;
      else if (kind.includes('audio') || kind.includes('video')) tokens += 600;
      else tokens += 250;
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    tokens += estimateTokens(JSON.stringify(msg.tool_calls), provider);
  }
  return tokens;
}

export function estimateToolsTokens(tools = [], provider = '') {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  try {
    return estimateTokens(JSON.stringify(tools), provider);
  } catch {
    return 0;
  }
}

export function reserveOutputTokens({ effort = 'medium', purpose = 'task', maxOutputTokens = 4096 } = {}) {
  const eff = String(effort || 'medium').toLowerCase();
  const purp = String(purpose || 'task').toLowerCase();
  let desired = 1024;
  if (['inbound_screening', 'task_acknowledgement', 'failure_explanation', 'system_notification'].includes(purp)) {
    desired = 384;
  } else if (['response_review', 'pre_action_rethink', 'stuck_wrapup', 'loop_warning'].includes(purp)) {
    desired = 768;
  } else if (eff === 'minimal') {
    desired = 512;
  } else if (eff === 'low') {
    desired = 768;
  } else if (eff === 'high') {
    desired = 4096;
  } else if (eff === 'maximum' || eff === 'deep' || eff === 'max') {
    desired = 6144;
  } else {
    desired = 1536;
  }
  return Math.max(256, Math.min(maxOutputTokens || 4096, desired));
}

/**
 * Evaluates total input budget, soft target (to avoid bloated requests even on
 * large-window models), overhead, output reservation, and recommended compression intensity.
 * Explicitly separates confirmed/known limits from conservative unknown-model budgets.
 */
export function computeBudgetPlan({
  provider = '',
  endpoint = '',
  model = '',
  purpose = 'task',
  effort = 'medium',
  totalInputTokens = 0,
  protectedTokens = 0,
  toolTokens = 0,
  maxTaskInputTarget = null,
  precisionSensitive = false,
  rateRegulator = null,
  fallbackModel = null
} = {}) {
  const win = resolveModelContextWindow(model, provider, { endpoint, rateRegulator });
  const outputReserve = reserveOutputTokens({ effort, purpose, maxOutputTokens: win.maxOutputTokens });
  const effectiveWindow = win.contextWindow;
  const safetyBuffer = Math.min(2048, Math.max(256, Math.floor(effectiveWindow * 0.03)));
  const hardInputLimit = win.separateIoLimits
    ? Math.max(1024, effectiveWindow - safetyBuffer)
    : Math.max(1024, effectiveWindow - outputReserve - safetyBuffer);

  // Operational soft target keeps latency & API cost disciplined even on 200k-1M windows.
  const defaultSoftTarget = ['inbound_screening', 'response_review', 'pre_action_rethink', 'failure_explanation', 'task_acknowledgement'].includes(purpose)
    ? 6_000
    : precisionSensitive ? 24_000 : 18_000;
  const softInputTarget = Math.min(
    hardInputLimit,
    Number.isFinite(maxTaskInputTarget) && maxTaskInputTarget > 0 ? maxTaskInputTarget : defaultSoftTarget
  );

  const utilizationHard = totalInputTokens / Math.max(1, hardInputLimit);
  const utilizationSoft = totalInputTokens / Math.max(1, softInputTarget);

  let recommendedIntensity = 'none';
  if (utilizationHard >= 0.90) recommendedIntensity = precisionSensitive ? 'moderate' : 'aggressive';
  else if (utilizationHard >= 0.72 || utilizationSoft >= 1.25) recommendedIntensity = 'moderate';
  else if (utilizationSoft >= 0.85 || totalInputTokens > 2500) recommendedIntensity = 'light';

  const requiresStagedRetrieval = totalInputTokens > hardInputLimit;
  const compressibleBudgetTokens = Math.max(0, softInputTarget - protectedTokens - toolTokens);
  const remainingCapacity = win.isUnknown
    ? null
    : Math.max(0, effectiveWindow - totalInputTokens - (win.separateIoLimits ? 0 : outputReserve));

  let warnings = [];
  if (fallbackModel) {
    const fb = resolveModelContextWindow(
      typeof fallbackModel === 'string' ? fallbackModel : fallbackModel?.model || '',
      typeof fallbackModel === 'string' ? provider : fallbackModel?.provider || provider,
      { endpoint: fallbackModel?.endpoint || endpoint, rateRegulator }
    );
    if (!fb.isUnknown && totalInputTokens + outputReserve > fb.contextWindow) {
      warnings.push({
        code: 'fallback_capacity_mismatch',
        severity: 'warn',
        fallbackModel: fb.model,
        fallbackContextWindow: fb.contextWindow,
        message: `Fallback model ${fb.model} (${fb.contextWindow}) has insufficient capacity for ${totalInputTokens + outputReserve} tokens.`
      });
    }
  }
  if (win.status === CONTEXT_CAPACITY_STATUS.UNKNOWN) {
    warnings.push({
      code: 'unknown_model_limit',
      severity: 'info',
      message: `Context window for ${win.provider}/${win.model || 'unknown'} is UNKNOWN; using conservative ${effectiveWindow}-token budget.`
    });
  }

  return {
    provider: win.provider,
    model: win.model,
    capacityStatus: win.status,
    isConfirmedCapacity: win.isConfirmedCapacity,
    isUnknownCapacity: win.isUnknown,
    contextWindow: win.rawMaxContextTokens, // null when UNKNOWN!
    effectiveBudgetWindow: effectiveWindow,
    maxOutputTokens: win.rawMaxOutputTokens,
    windowSource: win.source,
    isStale: win.isStale,
    remainingCapacity,
    outputReserve,
    safetyBuffer,
    hardInputLimit,
    softInputTarget,
    totalInputTokens,
    protectedTokens,
    toolTokens,
    compressibleBudgetTokens,
    utilizationHard: Number(utilizationHard.toFixed(3)),
    utilizationSoft: Number(utilizationSoft.toFixed(3)),
    recommendedIntensity,
    requiresStagedRetrieval,
    warnings
  };
}

