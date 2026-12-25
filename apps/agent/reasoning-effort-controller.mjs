import { stripGoalWrapper } from './task-review.mjs';
import {
  ModelContextTelemetry,
  detectTelemetryProviderFamily
} from '../server/lib/model-context-telemetry.mjs';

/**
 * Adaptive Reasoning Effort Controller for EMMA.
 *
 * Lives within Context Intelligence (`ContextIntelligenceEngine`) so resource
 * allocation, context-window preservation, bounded escalation/reduction,
 * provider parameter compatibility, and verified quality feedback remain under
 * one authoritative coordinator — while Reasoning Intelligence (`reasoning.mjs`)
 * retains analytical/planning judgment and can request bounded escalations.
 */

export const REASONING_PROFILES = Object.freeze({
  MINIMAL: 'minimal',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  MAXIMUM: 'maximum'
});

export const PROFILE_ORDER = Object.freeze([
  REASONING_PROFILES.MINIMAL,
  REASONING_PROFILES.LOW,
  REASONING_PROFILES.MEDIUM,
  REASONING_PROFILES.HIGH,
  REASONING_PROFILES.MAXIMUM
]);

export const ESCALATION_TRIGGERS = Object.freeze({
  UNEXPECTED_OUTCOME: 'unexpected_outcome',
  CONTRADICTORY_EVIDENCE: 'contradictory_evidence',
  MISSING_CRITICAL_INFO: 'missing_critical_info',
  REPEATED_FAILURES: 'repeated_failures',
  UNRESOLVED_DEPENDENCIES: 'unresolved_dependencies',
  INCORRECT_ASSUMPTION: 'incorrect_assumption',
  COMPLEX_DECISION: 'complex_decision',
  FAILED_VERIFICATION: 'failed_verification',
  REASONING_REQUEST: 'reasoning_request'
});

export const REDUCTION_TRIGGERS = Object.freeze({
  STRAIGHTFORWARD_TASK: 'straightforward_task',
  COMPLETE_CONTEXT: 'complete_context',
  ESTABLISHED_PATH: 'established_path',
  NO_MARGINAL_BENEFIT: 'no_marginal_benefit',
  VERIFICATION_PASSED: 'verification_passed',
  CAPACITY_CONSTRAINED: 'capacity_constrained'
});

const PROFILE_TOKEN_BUDGETS = Object.freeze({
  [REASONING_PROFILES.MINIMAL]: Object.freeze({ reasoningTokens: 0, outputReserve: 512 }),
  [REASONING_PROFILES.LOW]: Object.freeze({ reasoningTokens: 256, outputReserve: 768 }),
  [REASONING_PROFILES.MEDIUM]: Object.freeze({ reasoningTokens: 1024, outputReserve: 1536 }),
  [REASONING_PROFILES.HIGH]: Object.freeze({ reasoningTokens: 4096, outputReserve: 4096 }),
  [REASONING_PROFILES.MAXIMUM]: Object.freeze({ reasoningTokens: 10240, outputReserve: 6144 })
});

const LIGHTWEIGHT_PURPOSES = new Set([
  'inbound_screening',
  'task_acknowledgement',
  'failure_explanation',
  'system_notification',
  'proposal_repair',
  'stuck_wrapup',
  'loop_warning'
]);

const HIGH_COMPLEXITY_RE = /\b(?:architect|architecture|design\s+and\s+implement|refactor|migrate|security|vulnerab|audit|debug|root\s*cause|race\s+condition|deadlock|memory\s+leak|multi[- ]step|benchmark|optimize|end[- ]to[- ]end|compare|evaluate|trade[- ]?off|database\s+schema|distributed|encryption|authentication|oauth|deploy|production)\b/i;
const PRECISION_SENSITIVE_RE = /\b(?:exact|verbatim|security|permission|delete|remove|drop|reset|money|payment|legal|contract|production|credential|secret|token|policy|code|syntax|compile|test|verify|audit|mention\s+@all|@all)\b/i;
const TRIVIAL_CHAT_RE = /^(?:hi|hey|hello|yo|sup|thanks?|thank\s+you|ok(?:ay)?|cool|nice|gm|gn|ping|lol|haha|bye)\b[.!?~\s]*$/i;

export function normalizeReasoningProfile(value, fallback = REASONING_PROFILES.MEDIUM) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'minimal') return REASONING_PROFILES.MINIMAL;
  if (v === 'low') return REASONING_PROFILES.LOW;
  if (v === 'medium' || v === 'default') return REASONING_PROFILES.MEDIUM;
  if (v === 'high') return REASONING_PROFILES.HIGH;
  if (v === 'maximum' || v === 'max' || v === 'deep') return REASONING_PROFILES.MAXIMUM;
  return fallback;
}

export function profileRank(profile) {
  const norm = normalizeReasoningProfile(profile);
  return PROFILE_ORDER.indexOf(norm);
}

export function stepProfileUp(profile, steps = 1) {
  const idx = profileRank(profile);
  return PROFILE_ORDER[Math.min(PROFILE_ORDER.length - 1, Math.max(0, idx + steps))];
}

export function stepProfileDown(profile, steps = 1) {
  const idx = profileRank(profile);
  return PROFILE_ORDER[Math.max(0, Math.min(PROFILE_ORDER.length - 1, idx - steps))];
}

export function inferTaskArchetype(goal = '', purpose = 'task') {
  if (LIGHTWEIGHT_PURPOSES.has(purpose)) return `purpose:${purpose}`;
  if (['response_review', 'pre_action_rethink'].includes(purpose)) return `purpose:${purpose}`;
  const clean = stripGoalWrapper(goal);
  if (TRIVIAL_CHAT_RE.test(clean)) return 'trivial_chat';
  if (/\b(?:security|auth|oauth|permission|policy|audit|credential)\b/i.test(clean)) return 'security_sensitive';
  if (/\b(?:architect|refactor|migrate|schema|code|bug|test|lint|build|debug|implement)\b/i.test(clean)) return 'engineering';
  if (/\b(?:whatsapp|group|message|reply|mention|chat)\b/i.test(clean)) return 'messaging';
  if (/\b(?:diagnose|repair|sandbox|system|health)\b/i.test(clean)) return 'diagnostics';
  return 'general';
}

let FALLBACK_TELEMETRY = null;
function resolveTelemetry(rateRegulator = null) {
  if (rateRegulator?.contextTelemetry) return rateRegulator.contextTelemetry;
  if (typeof rateRegulator?.getModelCapacity === 'function') return rateRegulator;
  if (!FALLBACK_TELEMETRY) FALLBACK_TELEMETRY = new ModelContextTelemetry();
  return FALLBACK_TELEMETRY;
}

/**
 * Coordinates reasoning token budgets + output reservations against available
 * model context capacity while strictly protecting critical/protected context.
 */
export function coordinateBudgetAndReasoning({
  profile = REASONING_PROFILES.MEDIUM,
  purpose = 'task',
  inputTokens = 0,
  protectedTokens = 0,
  toolTokens = 0,
  budget = null,
  modelCapacity = null
} = {}) {
  let effectiveProfile = normalizeReasoningProfile(profile);
  const spec = PROFILE_TOKEN_BUDGETS[effectiveProfile] || PROFILE_TOKEN_BUDGETS[REASONING_PROFILES.MEDIUM];
  const reasoningCaps = modelCapacity?.capabilities?.reasoning || {};
  const separateIo = Boolean(modelCapacity?.separateIoLimits);
  const maxOutputCap = Number(modelCapacity?.maxOutputTokens ?? modelCapacity?.conservativeBudget?.maxOutputTokens ?? 16_384);
  const effectiveWindow = Number(
    budget?.effectiveBudgetWindow
    ?? modelCapacity?.maxContextTokens
    ?? modelCapacity?.conservativeBudget?.maxContextTokens
    ?? 32_768
  );
  const safetyBuffer = Number(budget?.safetyBuffer ?? Math.min(2048, Math.max(256, Math.floor(effectiveWindow * 0.03))));

  const protectedFloorTokens = Math.max(0, Number(protectedTokens || 0) + Number(toolTokens || 0));
  const desiredReasoningTokens = reasoningCaps.supported
    ? Math.min(
        reasoningCaps.maxThinkingBudgetTokens || spec.reasoningTokens,
        spec.reasoningTokens
      )
    : 0;
  let desiredOutputReserve = Math.max(
    256,
    Math.min(maxOutputCap, LIGHTWEIGHT_PURPOSES.has(purpose) ? 384 : spec.outputReserve)
  );

  // Separate I/O models (e.g. Gemini) still honor maxOutputTokens + thinking ceiling, not subtracting input from output.
  if (separateIo) {
    const allocatedReasoningTokens = Math.min(
      desiredReasoningTokens,
      reasoningCaps.maxThinkingBudgetTokens || desiredReasoningTokens
    );
    return {
      profile: effectiveProfile,
      desiredReasoningTokens,
      allocatedReasoningTokens,
      outputReserve: desiredOutputReserve,
      protectedFloorTokens,
      effectiveWindow,
      availableRemainingTokens: Math.max(0, effectiveWindow - Math.max(inputTokens, protectedFloorTokens) - safetyBuffer),
      capacityConstrained: false,
      downgradedByCapacity: false
    };
  }

  const protectedPlusInput = Math.max(Number(inputTokens || 0), protectedFloorTokens);
  const availableForGen = Math.max(0, effectiveWindow - protectedPlusInput - safetyBuffer);

  let allocatedReasoningTokens = desiredReasoningTokens;
  let outputReserve = desiredOutputReserve;
  let capacityConstrained = false;
  let downgradedByCapacity = false;

  if (availableForGen < (outputReserve + allocatedReasoningTokens)) {
    capacityConstrained = true;
    // Step 1: Trim optional reasoning tokens FIRST — never starve protected input or output text!
    const roomAfterMinOutput = Math.max(0, availableForGen - Math.min(outputReserve, 512));
    if (allocatedReasoningTokens > roomAfterMinOutput) {
      allocatedReasoningTokens = roomAfterMinOutput >= 1024 ? Math.min(allocatedReasoningTokens, roomAfterMinOutput) : 0;
    }
    outputReserve = Math.max(256, Math.min(outputReserve, Math.max(256, availableForGen - allocatedReasoningTokens)));

    // Step 2: Downgrade logical profile if available window cannot comfortably hold high/maximum deliberation
    while (
      profileRank(effectiveProfile) > profileRank(REASONING_PROFILES.LOW)
      && (availableForGen < (PROFILE_TOKEN_BUDGETS[effectiveProfile].outputReserve + (allocatedReasoningTokens > 0 ? 1024 : 0)))
    ) {
      effectiveProfile = stepProfileDown(effectiveProfile, 1);
      downgradedByCapacity = true;
      const nextSpec = PROFILE_TOKEN_BUDGETS[effectiveProfile];
      outputReserve = Math.max(256, Math.min(nextSpec.outputReserve, Math.max(256, availableForGen)));
      allocatedReasoningTokens = Math.min(
        allocatedReasoningTokens,
        reasoningCaps.supported ? nextSpec.reasoningTokens : 0,
        Math.max(0, availableForGen - outputReserve)
      );
    }
  }

  return {
    profile: effectiveProfile,
    desiredReasoningTokens,
    allocatedReasoningTokens: Math.max(0, Math.round(allocatedReasoningTokens)),
    outputReserve: Math.max(256, Math.round(outputReserve)),
    protectedFloorTokens,
    effectiveWindow,
    availableRemainingTokens: Math.max(0, availableForGen - outputReserve - allocatedReasoningTokens),
    capacityConstrained,
    downgradedByCapacity
  };
}

/**
 * Resolves exact provider/model-compatible reasoning parameters or safe fallback strategies.
 * Guarantees unsupported parameters are NEVER emitted blindly.
 */
export function resolveProviderReasoningParams({
  profile = REASONING_PROFILES.MEDIUM,
  provider = '',
  endpoint = '',
  model = '',
  modelCapacity = null,
  allocatedReasoningTokens = 0,
  outputReserve = 1536,
  hasTools = false
} = {}) {
  const logicalProfile = normalizeReasoningProfile(profile);
  const family = modelCapacity?.provider || detectTelemetryProviderFamily({ provider, endpoint, model });
  const rCap = modelCapacity?.capabilities?.reasoning || {};
  const supported = Boolean(rCap.supported);
  const mode = rCap.mode || 'none';
  const supportedEfforts = Array.isArray(rCap.supportedEfforts) ? rCap.supportedEfforts : null;
  const maxOutputCap = Number(modelCapacity?.maxOutputTokens ?? 16_384);

  if (!supported || mode === 'none') {
    const fallbackStrategy = rCap.fallbackStrategy || (logicalProfile === REASONING_PROFILES.MINIMAL ? 'none' : 'staged_decomposition');
    const needsGuidance = fallbackStrategy === 'staged_decomposition'
      && (logicalProfile === REASONING_PROFILES.HIGH || logicalProfile === REASONING_PROFILES.MAXIMUM);
    return {
      logicalProfile,
      supported: false,
      mode: 'none',
      provider: family,
      model: String(model || modelCapacity?.model || ''),
      apiParams: {},
      providerEffort: null,
      omitTemperature: false,
      maxTokens: Math.min(maxOutputCap, outputReserve),
      fallbackStrategy,
      promptGuidance: needsGuidance
        ? 'Decompose complex or uncertain steps carefully: state assumptions, gather/verify missing evidence via tools before mutating state, and confirm results.'
        : null
    };
  }

  // Provider-specific supported parameter mappings
  if (mode === 'openai_reasoning_effort' || mode === 'reasoning_effort') {
    let providerEffort = 'medium';
    if (logicalProfile === REASONING_PROFILES.MINIMAL) {
      providerEffort = supportedEfforts?.includes('minimal')
        ? 'minimal'
        : (supportedEfforts?.includes('none') ? 'none' : 'low');
    } else if (logicalProfile === REASONING_PROFILES.LOW) {
      providerEffort = supportedEfforts?.includes('none') && !supportedEfforts?.includes('low')
        ? 'none'
        : 'low';
    } else if (logicalProfile === REASONING_PROFILES.MEDIUM) {
      providerEffort = supportedEfforts?.includes('default') && !supportedEfforts?.includes('medium')
        ? 'default'
        : 'medium';
    } else if (logicalProfile === REASONING_PROFILES.HIGH) {
      providerEffort = supportedEfforts?.includes('default') && !supportedEfforts?.includes('high')
        ? 'default'
        : 'high';
    } else {
      providerEffort = supportedEfforts?.includes('max')
        ? 'max'
        : (supportedEfforts?.includes('default') && !supportedEfforts?.includes('high') ? 'default' : 'high');
    }
    if (supportedEfforts && !supportedEfforts.includes(providerEffort)) {
      providerEffort = supportedEfforts[supportedEfforts.length - 1] || null;
    }
    return {
      logicalProfile,
      supported: Boolean(providerEffort),
      mode,
      provider: family,
      model: String(model || modelCapacity?.model || ''),
      apiParams: providerEffort ? { reasoning_effort: providerEffort } : {},
      providerEffort,
      omitTemperature: Boolean(rCap.omitTemperatureWhenReasoning),
      maxTokens: Math.min(maxOutputCap, outputReserve),
      fallbackStrategy: 'none',
      promptGuidance: null
    };
  }

  if (mode === 'anthropic_adaptive_thinking') {
    if (logicalProfile === REASONING_PROFILES.MINIMAL) {
      return {
        logicalProfile,
        supported: true,
        mode,
        provider: family,
        model: String(model || modelCapacity?.model || ''),
        apiParams: {},
        providerEffort: 'low',
        omitTemperature: false,
        maxTokens: Math.min(maxOutputCap, Math.max(512, outputReserve)),
        fallbackStrategy: 'none',
        promptGuidance: null
      };
    }
    const desired = logicalProfile === REASONING_PROFILES.MAXIMUM
      ? (supportedEfforts?.includes('max') ? 'max' : 'high')
      : logicalProfile;
    const providerEffort = supportedEfforts?.includes(desired) ? desired : 'high';
    return {
      logicalProfile,
      supported: true,
      mode,
      provider: family,
      model: String(model || modelCapacity?.model || ''),
      apiParams: {
        thinking: { type: 'adaptive' },
        output_config: { effort: providerEffort }
      },
      providerEffort,
      omitTemperature: Boolean(rCap.omitTemperatureWhenReasoning ?? true),
      maxTokens: Math.min(maxOutputCap, Math.max(hasTools ? 4096 : 2048, outputReserve + allocatedReasoningTokens)),
      fallbackStrategy: 'none',
      promptGuidance: null
    };
  }

  if (mode === 'anthropic_thinking_budget') {
    if (logicalProfile === REASONING_PROFILES.MINIMAL) {
      return {
        logicalProfile,
        supported: true,
        mode,
        provider: family,
        model: String(model || modelCapacity?.model || ''),
        apiParams: {},
        providerEffort: 'low',
        omitTemperature: false,
        maxTokens: Math.min(maxOutputCap, Math.max(512, outputReserve)),
        fallbackStrategy: 'none',
        promptGuidance: null
      };
    }
    const budgetTokens = Math.max(
      1024,
      Math.min(
        rCap.maxThinkingBudgetTokens || 32_000,
        allocatedReasoningTokens || PROFILE_TOKEN_BUDGETS[logicalProfile].reasoningTokens || 1024
      )
    );
    const maxTokens = Math.min(maxOutputCap, Math.max(budgetTokens + 1024, budgetTokens + outputReserve));
    return {
      logicalProfile,
      supported: true,
      mode,
      provider: family,
      model: String(model || modelCapacity?.model || ''),
      apiParams: {
        thinking: { type: 'enabled', budget_tokens: budgetTokens }
      },
      providerEffort: logicalProfile === REASONING_PROFILES.MAXIMUM ? 'high' : logicalProfile,
      omitTemperature: true,
      maxTokens,
      fallbackStrategy: 'none',
      promptGuidance: null
    };
  }

  if (mode === 'gemini_thinking_budget' || mode === 'gemini_thinking_level') {
    const budgetTokens = logicalProfile === REASONING_PROFILES.MINIMAL
      ? 0
      : Math.min(
          rCap.maxThinkingBudgetTokens || 24_576,
          allocatedReasoningTokens || PROFILE_TOKEN_BUDGETS[logicalProfile].reasoningTokens || 1024
        );
    return {
      logicalProfile,
      supported: true,
      mode,
      provider: family,
      model: String(model || modelCapacity?.model || ''),
      apiParams: {
        generationConfig: { thinkingConfig: { thinkingBudget: budgetTokens } }
      },
      providerEffort: logicalProfile === REASONING_PROFILES.MAXIMUM ? 'high' : logicalProfile,
      omitTemperature: false,
      maxTokens: Math.min(maxOutputCap, outputReserve + budgetTokens),
      fallbackStrategy: 'none',
      promptGuidance: null
    };
  }

  return {
    logicalProfile,
    supported: false,
    mode: 'none',
    provider: family,
    model: String(model || modelCapacity?.model || ''),
    apiParams: {},
    providerEffort: null,
    omitTemperature: false,
    maxTokens: Math.min(maxOutputCap, outputReserve),
    fallbackStrategy: 'staged_decomposition',
    promptGuidance: null
  };
}

export class ReasoningEffortController {
  constructor({
    rateRegulator = null,
    maxEscalationsPerTask = 2,
    maxTaskStates = 200,
    minStepsBetweenEscalations = 1
  } = {}) {
    this.rateRegulator = rateRegulator;
    this.maxEscalationsPerTask = Math.max(1, maxEscalationsPerTask);
    this.maxTaskStates = Math.max(20, maxTaskStates);
    this.minStepsBetweenEscalations = Math.max(0, minStepsBetweenEscalations);

    this.taskStates = new Map(); // taskId -> per-task state
    this.archetypeFeedback = new Map(); // archetype -> quality calibration stats
    this.metrics = {
      allocationsTotal: 0,
      profileCounts: {
        minimal: 0,
        low: 0,
        medium: 0,
        high: 0,
        maximum: 0
      },
      escalationsTotal: 0,
      escalationsApprovedFromReasoning: 0,
      escalationsBlockedByCap: 0,
      reductionsTotal: 0,
      capacityDowngrades: 0,
      unsupportedParamPreventedCount: 0,
      triggerCounts: {},
      outcomes: {
        tasksRecorded: 0,
        decisionAccurateCount: 0,
        completedCount: 0,
        toolSelectionSuccessCount: 0,
        verificationPassedCount: 0,
        failureRecoveryCount: 0,
        unnecessaryOverheadCount: 0,
        underThinkingCount: 0,
        totalTokensSum: 0,
        reasoningTokensSum: 0,
        latencyMsSum: 0,
        stepSamples: 0,
        byProfile: {
          minimal: { runs: 0, completed: 0, verified: 0, totalTokens: 0, reasoningTokens: 0, latencyMs: 0 },
          low: { runs: 0, completed: 0, verified: 0, totalTokens: 0, reasoningTokens: 0, latencyMs: 0 },
          medium: { runs: 0, completed: 0, verified: 0, totalTokens: 0, reasoningTokens: 0, latencyMs: 0 },
          high: { runs: 0, completed: 0, verified: 0, totalTokens: 0, reasoningTokens: 0, latencyMs: 0 },
          maximum: { runs: 0, completed: 0, verified: 0, totalTokens: 0, reasoningTokens: 0, latencyMs: 0 }
        }
      }
    };
  }

  _getOrCreateTaskState(taskId) {
    if (!taskId) return null;
    if (this.taskStates.has(taskId)) {
      const existing = this.taskStates.get(taskId);
      // Refresh LRU insertion order
      this.taskStates.delete(taskId);
      this.taskStates.set(taskId, existing);
      return existing;
    }
    while (this.taskStates.size >= this.maxTaskStates) {
      const oldest = this.taskStates.keys().next().value;
      if (oldest === undefined) break;
      this.taskStates.delete(oldest);
    }
    const created = {
      taskId,
      baselineProfile: null,
      currentProfile: null,
      escalationsCount: 0,
      reductionsCount: 0,
      lastEscalationStep: -10,
      verificationPassed: false,
      verifiedAfterMutation: false,
      pendingEscalationRequest: null,
      effortHistory: [],
      transitions: []
    };
    this.taskStates.set(taskId, created);
    return created;
  }

  _bumpTrigger(name) {
    if (!name) return;
    this.metrics.triggerCounts[name] = (this.metrics.triggerCounts[name] || 0) + 1;
  }

  /**
   * Authority interface: allows Reasoning Intelligence (`reasoning.mjs`) to request
   * bounded escalation when it uncovers ambiguity, contradictions, or failed verification.
   */
  requestEscalation({
    taskId = null,
    trigger = ESCALATION_TRIGGERS.REASONING_REQUEST,
    reason = '',
    requestedProfile = REASONING_PROFILES.HIGH,
    step = 1,
    uncertainty = null,
    failureDiagnosis = null,
    touchesProtectedPolicy = false
  } = {}) {
    const desired = normalizeReasoningProfile(requestedProfile, REASONING_PROFILES.HIGH);
    if (!taskId) {
      return {
        approved: true,
        profile: desired,
        reason: reason || 'stateless_escalation_approved',
        trigger
      };
    }

    const state = this._getOrCreateTaskState(taskId);
    // Security/policy guard: never weaken constraints via escalation and respect hard loop caps.
    if (state.escalationsCount >= this.maxEscalationsPerTask) {
      this.metrics.escalationsBlockedByCap += 1;
      return {
        approved: false,
        profile: state.currentProfile || REASONING_PROFILES.MEDIUM,
        reason: `escalation_cap_reached (${state.escalationsCount}/${this.maxEscalationsPerTask})`,
        trigger
      };
    }
    if ((step - state.lastEscalationStep) < this.minStepsBetweenEscalations && state.transitions.length > 0) {
      return {
        approved: false,
        profile: state.currentProfile || REASONING_PROFILES.MEDIUM,
        reason: 'escalation_cooldown_active',
        trigger
      };
    }

    // Do not escalate on unretryable permission rejections where more tokens won't grant permission.
    if (failureDiagnosis?.rootCause === 'permission' && touchesProtectedPolicy) {
      return {
        approved: false,
        profile: state.currentProfile || REASONING_PROFILES.LOW,
        reason: 'permission_boundary_cannot_be_reasoned_around',
        trigger
      };
    }

    state.pendingEscalationRequest = {
      trigger,
      reason: String(reason || '').slice(0, 180),
      requestedProfile: desired,
      step,
      uncertaintyConfidence: uncertainty?.confidence ?? null
    };
    this.metrics.escalationsApprovedFromReasoning += 1;
    return {
      approved: true,
      profile: desired,
      reason: reason || `queued_escalation:${trigger}`,
      trigger
    };
  }

  /**
   * Execution Intelligence hook: signal when post-execution verification succeeded
   * so remaining synthesis steps immediately reduce reasoning overhead.
   */
  markVerificationOutcome({ taskId = null, verified = false, hasMutation = false } = {}) {
    if (!taskId) return null;
    const state = this._getOrCreateTaskState(taskId);
    state.verificationPassed = Boolean(verified);
    if (verified && hasMutation) state.verifiedAfterMutation = true;
    return state;
  }

  /**
   * Evaluates all Section 2-6 factors and produces a deterministic, provider-safe
   * ReasoningAllocationPlan coordinated with Context Intelligence and ModelContextTelemetry.
   */
  allocateForRequest({
    taskId = null,
    goal = '',
    purpose = 'task',
    provider = '',
    endpoint = '',
    model = '',
    toolCount = 0,
    step = 1,
    priorErrors = 0,
    consecutiveFailures = 0,
    rethinkCount = 0,
    loopPressure = 'normal',
    hasPlan = false,
    planSteps = 0,
    planIssues = 0,
    todoCount = 0,
    openTodoCount = 0,
    blockedTodos = 0,
    precisionSensitive = false,
    isConsequential = false,
    isGroupAction = false,
    needsVerification = false,
    verificationPassed = null,
    unexpectedOutcome = false,
    incorrectAssumption = false,
    establishedPath = false,
    uncertainty = null,
    failureDiagnosis = null,
    compressedSegmentsCount = 0,
    sourceRefsCount = 0,
    contextCompleteness = null, // optional 0..1
    inputTokens = 0,
    protectedTokens = 0,
    toolTokens = 0,
    budget = null,
    rateRegulator = null,
    overrideProfile = null
  } = {}) {
    const activeRegulator = rateRegulator || this.rateRegulator;
    const telemetry = resolveTelemetry(activeRegulator);
    const modelCapacity = telemetry?.getModelCapacity?.({ provider, endpoint, model }) || null;
    const cleanGoal = stripGoalWrapper(goal);
    const archetype = inferTaskArchetype(cleanGoal, purpose);
    const state = this._getOrCreateTaskState(taskId);
    const effectiveVerified = verificationPassed !== null
      ? Boolean(verificationPassed)
      : Boolean(state?.verificationPassed);

    const factors = [];
    const triggersApplied = [];

    // Fast path for structured lightweight auxiliary operations (never waste deep thinking on acks/screening)
    if (LIGHTWEIGHT_PURPOSES.has(purpose)) {
      const targetProfile = overrideProfile
        ? normalizeReasoningProfile(overrideProfile)
        : (purpose === 'stuck_wrapup' || purpose === 'failure_explanation' ? REASONING_PROFILES.LOW : REASONING_PROFILES.MINIMAL);
      factors.push(`lightweight_purpose:${purpose}`);
      triggersApplied.push(REDUCTION_TRIGGERS.STRAIGHTFORWARD_TASK);
      this._bumpTrigger(REDUCTION_TRIGGERS.STRAIGHTFORWARD_TASK);
      return this._finalizePlan({
        taskId,
        state,
        archetype,
        purpose,
        candidateProfile: targetProfile,
        score: targetProfile === REASONING_PROFILES.MINIMAL ? 8 : 16,
        precisionSensitive: false,
        factors,
        triggersApplied,
        inputTokens,
        protectedTokens,
        toolTokens,
        budget,
        modelCapacity,
        provider,
        endpoint,
        model,
        hasTools: toolCount > 0,
        step
      });
    }

    if (['response_review', 'pre_action_rethink'].includes(purpose)) {
      const elevated = priorErrors > 0 || precisionSensitive || loopPressure !== 'normal' || rethinkCount > 0;
      const targetProfile = overrideProfile
        ? normalizeReasoningProfile(overrideProfile)
        : (elevated ? REASONING_PROFILES.MEDIUM : REASONING_PROFILES.LOW);
      factors.push(elevated ? 'elevated_guardrail_risk' : 'routine_guardrail_check');
      return this._finalizePlan({
        taskId,
        state,
        archetype,
        purpose,
        candidateProfile: targetProfile,
        score: elevated ? 44 : 20,
        precisionSensitive: Boolean(precisionSensitive),
        factors,
        triggersApplied,
        inputTokens,
        protectedTokens,
        toolTokens,
        budget,
        modelCapacity,
        provider,
        endpoint,
        model,
        hasTools: toolCount > 0,
        step
      });
    }

    // Trivial conversational chat without errors or tools -> MINIMAL
    if (
      !overrideProfile
      && TRIVIAL_CHAT_RE.test(cleanGoal)
      && toolCount === 0
      && priorErrors === 0
      && !precisionSensitive
      && !isConsequential
      && !uncertainty?.hasContradictions
    ) {
      factors.push('trivial_conversational_request');
      triggersApplied.push(REDUCTION_TRIGGERS.STRAIGHTFORWARD_TASK);
      triggersApplied.push(REDUCTION_TRIGGERS.NO_MARGINAL_BENEFIT);
      this._bumpTrigger(REDUCTION_TRIGGERS.STRAIGHTFORWARD_TASK);
      return this._finalizePlan({
        taskId,
        state,
        archetype,
        purpose,
        candidateProfile: REASONING_PROFILES.MINIMAL,
        score: 5,
        precisionSensitive: false,
        factors,
        triggersApplied,
        inputTokens,
        protectedTokens,
        toolTokens,
        budget,
        modelCapacity,
        provider,
        endpoint,
        model,
        hasTools: false,
        step
      });
    }

    // Score all Section 2 dimensions
    let score = 0;

    // Non-trivial routine questions / tool-assisted requests start at LOW baseline rather than MINIMAL
    if (cleanGoal.length >= 30 || /\?/.test(cleanGoal) || toolCount > 0 || hasPlan || todoCount > 0) {
      score += 12;
      factors.push('non_trivial_routine_baseline');
    }

    // 1. Task complexity & goal depth
    if (HIGH_COMPLEXITY_RE.test(cleanGoal)) {
      score += 28;
      factors.push('high_complexity_domain');
    }
    if (cleanGoal.length >= 260) {
      score += 18;
      factors.push('detailed_multi_clause_goal');
    } else if (cleanGoal.length >= 100) {
      score += 10;
      factors.push('moderate_goal_scope');
    }

    // 2. Execution stages & dependencies
    const stages = Math.max(Number(planSteps) || 0, Number(todoCount) || 0);
    if (stages >= 5) {
      score += 16;
      factors.push(`many_execution_stages:${stages}`);
    } else if (hasPlan || stages >= 2 || toolCount >= 4) {
      score += 10;
      factors.push('multi_step_orchestration');
    } else if (toolCount > 0) {
      score += 6;
      factors.push('tool_use_available');
    }
    if (blockedTodos > 0 || planIssues > 0) {
      score += 14;
      factors.push('unresolved_dependencies');
    }

    // 3. Context completeness & information uncertainty / contradictions
    const missingCount = Array.isArray(uncertainty?.missingCriticalInfo) ? uncertainty.missingCriticalInfo.length : 0;
    const assumptionCount = Array.isArray(uncertainty?.assumptions) ? uncertainty.assumptions.length : 0;
    const contradictionCount = Array.isArray(uncertainty?.contradictions) ? uncertainty.contradictions.length : (uncertainty?.hasContradictions ? 1 : 0);
    const derivedCompleteness = contextCompleteness !== null
      ? Number(contextCompleteness)
      : Math.max(0.1, Math.min(1, 1 - missingCount * 0.25 - contradictionCount * 0.2 - (uncertainty?.needsSourceDetail ? 0.15 : 0)));

    if (missingCount > 0 || uncertainty?.needsSourceDetail || derivedCompleteness < 0.6) {
      score += 14;
      factors.push(`incomplete_context:${derivedCompleteness.toFixed(2)}`);
    }
    if (assumptionCount > 0 || incorrectAssumption) {
      score += 12;
      factors.push('unverified_assumptions');
    }
    if (contradictionCount > 0) {
      score += 20;
      factors.push(`contradictions:${contradictionCount}`);
    }

    // 4. Consequence severity & precision requirements
    const isPrecision = Boolean(precisionSensitive || PRECISION_SENSITIVE_RE.test(cleanGoal));
    if (isPrecision) {
      score += 16;
      factors.push('required_accuracy_precision');
    }
    if (isConsequential) {
      score += 12;
      factors.push('high_consequence_action');
    }
    if (isGroupAction) {
      score += 8;
      factors.push('external_group_impact');
    }

    // 5. Prior failures & verification state
    if (priorErrors > 0 || consecutiveFailures > 0) {
      const errBoost = Math.min(26, (Math.max(priorErrors, consecutiveFailures) * 12));
      score += errBoost;
      factors.push(`prior_failures:${priorErrors}`);
    }
    if (loopPressure !== 'normal' || rethinkCount > 0) {
      score += 16;
      factors.push(`recovery_or_loop_pressure:${loopPressure}`);
    }
    if (needsVerification) {
      score += 12;
      factors.push('verification_required');
    }
    if (unexpectedOutcome) {
      score += 16;
      factors.push('unexpected_execution_outcome');
    }

    // 6. Verified quality feedback calibration (bounded, conservative)
    const fb = this.archetypeFeedback.get(archetype);
    if (fb && fb.bias !== 0) {
      // Never reduce below safe minimum when task has errors, contradictions, or high consequence
      const safeToReduceBias = fb.bias < 0 && !isConsequential && !isPrecision && priorErrors === 0 && contradictionCount === 0;
      if (fb.bias > 0 || safeToReduceBias) {
        score += fb.bias;
        factors.push(`quality_feedback_bias:${fb.bias > 0 ? `+${fb.bias}` : fb.bias}`);
      }
    }

    if (compressedSegmentsCount > 0 && sourceRefsCount > 0 && isPrecision) {
      score += 6;
      factors.push('precision_compressed_context');
    }

    // Map numeric score to baseline 5-tier profile
    let candidateProfile = REASONING_PROFILES.LOW;
    if (score >= 80) candidateProfile = REASONING_PROFILES.MAXIMUM;
    else if (score >= 54) candidateProfile = REASONING_PROFILES.HIGH;
    else if (score >= 28) candidateProfile = REASONING_PROFILES.MEDIUM;
    else if (score >= 12) candidateProfile = REASONING_PROFILES.LOW;
    else candidateProfile = REASONING_PROFILES.MINIMAL;

    if (overrideProfile) {
      candidateProfile = normalizeReasoningProfile(overrideProfile);
      factors.push(`explicit_override:${candidateProfile}`);
    }

    // Section 3: Dynamic Escalation Triggers (strictly bounded per task)
    let escalationTrigger = null;
    if (contradictionCount > 0) escalationTrigger = ESCALATION_TRIGGERS.CONTRADICTORY_EVIDENCE;
    else if (unexpectedOutcome) escalationTrigger = ESCALATION_TRIGGERS.UNEXPECTED_OUTCOME;
    else if (consecutiveFailures >= 1 || (priorErrors >= 2 && step >= 2)) escalationTrigger = ESCALATION_TRIGGERS.REPEATED_FAILURES;
    else if (incorrectAssumption) escalationTrigger = ESCALATION_TRIGGERS.INCORRECT_ASSUMPTION;
    else if (missingCount > 0 && isConsequential) escalationTrigger = ESCALATION_TRIGGERS.MISSING_CRITICAL_INFO;
    else if (blockedTodos > 0 || planIssues > 0) escalationTrigger = ESCALATION_TRIGGERS.UNRESOLVED_DEPENDENCIES;
    else if (rethinkCount > 0 && needsVerification) escalationTrigger = ESCALATION_TRIGGERS.FAILED_VERIFICATION;
    else if (state?.pendingEscalationRequest) escalationTrigger = state.pendingEscalationRequest.trigger;

    if (escalationTrigger && state) {
      const baseRank = state.currentProfile ? profileRank(state.currentProfile) : profileRank(candidateProfile);
      const requestedRank = state.pendingEscalationRequest
        ? profileRank(state.pendingEscalationRequest.requestedProfile)
        : Math.min(PROFILE_ORDER.length - 1, baseRank + 1);

      if (requestedRank > profileRank(candidateProfile) || (state.currentProfile && requestedRank > profileRank(state.currentProfile))) {
        const canEscalate = state.escalationsCount < this.maxEscalationsPerTask
          && (step - state.lastEscalationStep) >= this.minStepsBetweenEscalations
          && !(state.verificationPassed && effectiveVerified && !unexpectedOutcome && consecutiveFailures === 0);
        if (canEscalate) {
          candidateProfile = PROFILE_ORDER[Math.max(profileRank(candidateProfile), requestedRank)];
          triggersApplied.push(escalationTrigger);
          this._bumpTrigger(escalationTrigger);
        } else if (state.escalationsCount >= this.maxEscalationsPerTask) {
          this.metrics.escalationsBlockedByCap += 1;
          factors.push('escalation_cap_respected');
        }
      }
      state.pendingEscalationRequest = null;
    }

    // Section 4: Proactive Effort Reduction Triggers
    const noActiveRisk = priorErrors === 0
      && consecutiveFailures === 0
      && contradictionCount === 0
      && !unexpectedOutcome
      && !escalationTrigger
      && openTodoCount <= 1;

    if (!overrideProfile && noActiveRisk) {
      if (effectiveVerified && profileRank(candidateProfile) > profileRank(REASONING_PROFILES.LOW)) {
        candidateProfile = REASONING_PROFILES.LOW;
        triggersApplied.push(REDUCTION_TRIGGERS.VERIFICATION_PASSED);
        this._bumpTrigger(REDUCTION_TRIGGERS.VERIFICATION_PASSED);
        factors.push('verification_already_passed');
      } else if (establishedPath && derivedCompleteness >= 0.85 && step >= 2 && profileRank(candidateProfile) > profileRank(REASONING_PROFILES.LOW)) {
        candidateProfile = stepProfileDown(candidateProfile, 1);
        triggersApplied.push(REDUCTION_TRIGGERS.ESTABLISHED_PATH);
        triggersApplied.push(REDUCTION_TRIGGERS.COMPLETE_CONTEXT);
        this._bumpTrigger(REDUCTION_TRIGGERS.ESTABLISHED_PATH);
        factors.push('established_execution_path');
      } else if (derivedCompleteness >= 0.9 && !isPrecision && !HIGH_COMPLEXITY_RE.test(cleanGoal) && toolCount === 0 && cleanGoal.length < 90 && profileRank(candidateProfile) > profileRank(REASONING_PROFILES.LOW)) {
        candidateProfile = REASONING_PROFILES.LOW;
        triggersApplied.push(REDUCTION_TRIGGERS.STRAIGHTFORWARD_TASK);
        this._bumpTrigger(REDUCTION_TRIGGERS.STRAIGHTFORWARD_TASK);
      }
    }

    return this._finalizePlan({
      taskId,
      state,
      archetype,
      purpose,
      candidateProfile,
      score: Math.max(0, Math.min(100, score)),
      precisionSensitive: isPrecision,
      factors,
      triggersApplied,
      inputTokens,
      protectedTokens,
      toolTokens,
      budget,
      modelCapacity,
      provider,
      endpoint,
      model,
      hasTools: toolCount > 0,
      step
    });
  }

  _finalizePlan({
    taskId,
    state,
    archetype,
    purpose,
    candidateProfile,
    score,
    precisionSensitive,
    factors,
    triggersApplied,
    inputTokens,
    protectedTokens,
    toolTokens,
    budget,
    modelCapacity,
    provider,
    endpoint,
    model,
    hasTools,
    step
  }) {
    const budgetCoord = coordinateBudgetAndReasoning({
      profile: candidateProfile,
      purpose,
      inputTokens,
      protectedTokens,
      toolTokens,
      budget,
      modelCapacity
    });

    if (budgetCoord.downgradedByCapacity) {
      triggersApplied.push(REDUCTION_TRIGGERS.CAPACITY_CONSTRAINED);
      this._bumpTrigger(REDUCTION_TRIGGERS.CAPACITY_CONSTRAINED);
      this.metrics.capacityDowngrades += 1;
      factors.push('downgraded_for_context_capacity');
    }

    const finalProfile = budgetCoord.profile;
    const providerMapping = resolveProviderReasoningParams({
      profile: finalProfile,
      provider,
      endpoint,
      model,
      modelCapacity,
      allocatedReasoningTokens: budgetCoord.allocatedReasoningTokens,
      outputReserve: budgetCoord.outputReserve,
      hasTools
    });

    if (!providerMapping.supported) {
      this.metrics.unsupportedParamPreventedCount += 1;
    }

    // Track per-task profile transitions cleanly
    const prevProfile = state?.currentProfile || null;
    let changeDirection = 'unchanged';
    if (prevProfile && prevProfile !== finalProfile) {
      if (profileRank(finalProfile) > profileRank(prevProfile)) {
        changeDirection = 'escalated';
        if (state) {
          state.escalationsCount += 1;
          state.lastEscalationStep = step;
        }
        this.metrics.escalationsTotal += 1;
      } else {
        changeDirection = 'reduced';
        if (state) state.reductionsCount += 1;
        this.metrics.reductionsTotal += 1;
      }
    }

    if (state) {
      if (!state.baselineProfile) state.baselineProfile = finalProfile;
      state.currentProfile = finalProfile;
      state.effortHistory.push(finalProfile);
      if (state.effortHistory.length > 40) state.effortHistory.shift();
      if (changeDirection !== 'unchanged' || state.transitions.length === 0) {
        state.transitions.push({
          step,
          from: prevProfile,
          to: finalProfile,
          direction: prevProfile ? changeDirection : 'initial',
          triggers: [...triggersApplied]
        });
        if (state.transitions.length > 20) state.transitions.shift();
      }
    }

    this.metrics.allocationsTotal += 1;
    this.metrics.profileCounts[finalProfile] = (this.metrics.profileCounts[finalProfile] || 0) + 1;

    return {
      taskId: taskId || null,
      archetype,
      profile: finalProfile,
      previousProfile: prevProfile,
      changed: Boolean(prevProfile && prevProfile !== finalProfile),
      changeDirection,
      escalationsUsed: state?.escalationsCount || 0,
      escalationsRemaining: state ? Math.max(0, this.maxEscalationsPerTask - state.escalationsCount) : this.maxEscalationsPerTask,
      score,
      precisionSensitive,
      factors,
      triggersApplied,
      budgetCoordination: budgetCoord,
      providerMapping,
      rationale: `Profile "${finalProfile}" (score=${score}${changeDirection !== 'unchanged' ? `, ${changeDirection} from ${prevProfile}` : ''}, mode=${providerMapping.mode}): ${factors.join(', ') || 'baseline'}.`
    };
  }

  /**
   * Records observed per-step token consumption and latency for overhead tracking.
   */
  recordStepTelemetry({
    taskId = null,
    profile = REASONING_PROFILES.MEDIUM,
    inputTokens = 0,
    outputTokens = 0,
    reasoningTokens = 0,
    totalTokens = 0,
    latencyMs = 0
  } = {}) {
    const prof = normalizeReasoningProfile(profile);
    const total = Number(totalTokens) > 0
      ? Number(totalTokens)
      : (Number(inputTokens || 0) + Number(outputTokens || 0) + Number(reasoningTokens || 0));
    const rTok = Math.max(0, Number(reasoningTokens || 0));
    const lat = Math.max(0, Number(latencyMs || 0));
    this.metrics.outcomes.totalTokensSum += total;
    this.metrics.outcomes.reasoningTokensSum += rTok;
    this.metrics.outcomes.latencyMsSum += lat;
    this.metrics.outcomes.stepSamples += 1;
    const bucket = this.metrics.outcomes.byProfile[prof];
    if (bucket) {
      bucket.totalTokens += total;
      bucket.reasoningTokens += rTok;
      bucket.latencyMs += lat;
    }
    const state = taskId ? this.taskStates.get(taskId) : null;
    if (state) {
      state.observedTokens = (state.observedTokens || 0) + total;
      state.observedReasoningTokens = (state.observedReasoningTokens || 0) + rTok;
      state.observedLatencyMs = (state.observedLatencyMs || 0) + lat;
    }
  }

  /**
   * Records post-task quality & outcome feedback and updates bounded archetype calibration.
   * Never equates higher token usage with higher intelligence: detects over-thinking
   * on straightforward succeeded tasks and under-thinking on failed multi-step tasks.
   */
  recordTaskOutcome({
    taskId = null,
    goal = '',
    purpose = 'task',
    profile = null,
    decisionAccurate = null,
    completed = false,
    toolSelectedCorrectly = null,
    verificationPassed = false,
    failureRecovered = false,
    steps = 1,
    totalTokens = 0,
    reasoningTokens = 0,
    latencyMs = 0
  } = {}) {
    const state = taskId ? this.taskStates.get(taskId) : null;
    const effHistory = state?.effortHistory || (profile ? [normalizeReasoningProfile(profile)] : []);
    const dominantProfile = normalizeReasoningProfile(
      profile || state?.currentProfile || effHistory[effHistory.length - 1] || REASONING_PROFILES.MEDIUM
    );
    const highOrMaxCount = effHistory.filter(p => p === REASONING_PROFILES.HIGH || p === REASONING_PROFILES.MAXIMUM).length;
    const lowOrMinCount = effHistory.filter(p => p === REASONING_PROFILES.LOW || p === REASONING_PROFILES.MINIMAL).length;

    const overThinking = Boolean(completed && verificationPassed && steps <= 1 && highOrMaxCount >= 1);
    const underThinking = Boolean(!completed && steps >= 2 && highOrMaxCount === 0 && lowOrMinCount >= 1);

    const out = this.metrics.outcomes;
    out.tasksRecorded += 1;
    if (completed) out.completedCount += 1;
    if (decisionAccurate ?? (completed && verificationPassed)) out.decisionAccurateCount += 1;
    if (toolSelectedCorrectly ?? completed) out.toolSelectionSuccessCount += 1;
    if (verificationPassed) out.verificationPassedCount += 1;
    if (failureRecovered) out.failureRecoveryCount += 1;
    if (overThinking) out.unnecessaryOverheadCount += 1;
    if (underThinking) out.underThinkingCount += 1;

    if (totalTokens > 0 && !state?.observedTokens) {
      out.totalTokensSum += Number(totalTokens);
      out.reasoningTokensSum += Math.max(0, Number(reasoningTokens || 0));
      out.latencyMsSum += Math.max(0, Number(latencyMs || 0));
      out.stepSamples += Math.max(1, Number(steps || 1));
    }

    const pBucket = out.byProfile[dominantProfile];
    if (pBucket) {
      pBucket.runs += 1;
      if (completed) pBucket.completed += 1;
      if (verificationPassed) pBucket.verified += 1;
    }

    // Update conservative archetype calibration
    const archetype = inferTaskArchetype(goal, purpose);
    const fb = this.archetypeFeedback.get(archetype) || {
      runs: 0,
      verifiedSuccesses: 0,
      underThinkingCount: 0,
      overThinkingCount: 0,
      bias: 0
    };
    fb.runs += 1;
    if (completed && verificationPassed) fb.verifiedSuccesses += 1;
    if (underThinking) fb.underThinkingCount += 1;
    if (overThinking) fb.overThinkingCount += 1;

    if (underThinking) {
      fb.bias = Math.min(18, fb.bias + 12);
    } else if (overThinking && fb.overThinkingCount >= 2 && fb.underThinkingCount === 0) {
      fb.bias = Math.max(-14, fb.bias - 8);
    } else if (completed && verificationPassed && fb.bias > 0 && fb.verifiedSuccesses >= 3) {
      fb.bias = Math.max(0, fb.bias - 4);
    }
    this.archetypeFeedback.set(archetype, fb);

    return {
      profile: dominantProfile,
      archetype,
      overThinking,
      underThinking,
      archetypeBias: fb.bias
    };
  }

  getTaskState(taskId) {
    if (!taskId) return null;
    const state = this.taskStates.get(taskId);
    return state ? { ...state, transitions: [...state.transitions], effortHistory: [...state.effortHistory] } : null;
  }

  getTelemetry() {
    const out = this.metrics.outcomes;
    const totalTasks = Math.max(1, out.tasksRecorded);
    const samples = Math.max(1, out.stepSamples);
    return {
      allocationsTotal: this.metrics.allocationsTotal,
      profileCounts: { ...this.metrics.profileCounts },
      escalationsTotal: this.metrics.escalationsTotal,
      escalationsApprovedFromReasoning: this.metrics.escalationsApprovedFromReasoning,
      escalationsBlockedByCap: this.metrics.escalationsBlockedByCap,
      reductionsTotal: this.metrics.reductionsTotal,
      capacityDowngrades: this.metrics.capacityDowngrades,
      unsupportedParamPreventedCount: this.metrics.unsupportedParamPreventedCount,
      triggerCounts: { ...this.metrics.triggerCounts },
      quality: {
        tasksRecorded: out.tasksRecorded,
        decisionAccuracyRate: out.tasksRecorded > 0 ? Number((out.decisionAccurateCount / totalTasks).toFixed(3)) : null,
        taskCompletionRate: out.tasksRecorded > 0 ? Number((out.completedCount / totalTasks).toFixed(3)) : null,
        toolSelectionSuccessRate: out.tasksRecorded > 0 ? Number((out.toolSelectionSuccessCount / totalTasks).toFixed(3)) : null,
        verificationPassRate: out.tasksRecorded > 0 ? Number((out.verificationPassedCount / totalTasks).toFixed(3)) : null,
        failureRecoveryRate: out.tasksRecorded > 0 ? Number((out.failureRecoveryCount / totalTasks).toFixed(3)) : null,
        unnecessaryOverheadCount: out.unnecessaryOverheadCount,
        underThinkingCount: out.underThinkingCount,
        avgTotalTokens: out.stepSamples > 0 ? Math.round(out.totalTokensSum / samples) : 0,
        avgReasoningTokens: out.stepSamples > 0 ? Math.round(out.reasoningTokensSum / samples) : 0,
        avgLatencyMs: out.stepSamples > 0 ? Math.round(out.latencyMsSum / samples) : 0,
        byProfile: out.byProfile
      },
      archetypeFeedback: Object.fromEntries(this.archetypeFeedback.entries())
    };
  }
}
