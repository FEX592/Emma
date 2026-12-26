import { randomUUID } from 'node:crypto';
import { redact } from '../../server/lib/security.mjs';

export const TASK_COMM_EVENTS = Object.freeze({
  TASK_INITIATED: 'task_initiated',
  STAGE_COMPLETED: 'stage_completed',
  DISCOVERY: 'discovery',
  APPROACH_CHANGED: 'approach_changed',
  LOOP_INTERVENTION_STARTED: 'loop_intervention_started',
  RECOVERY_STRATEGY_SELECTED: 'recovery_strategy_selected',
  DELAY_DETECTED: 'delay_detected',
  EXTERNAL_WAIT: 'external_wait',
  ERROR_ENCOUNTERED: 'error_encountered',
  RECOVERY_ATTEMPTED: 'recovery_attempted',
  RECOVERY_SUCCEEDED: 'recovery_succeeded',
  RECOVERY_FAILED: 'recovery_failed',
  TASK_PAUSED: 'task_paused',
  TASK_RESUMED: 'task_resumed',
  TASK_INTERRUPTED: 'task_interrupted',
  APPROVAL_REQUIRED: 'approval_required',
  ETA_UPDATED: 'eta_updated',
  TASK_COMPLETED: 'task_completed',
  TASK_FAILED: 'task_failed',
  TASK_CANCELLED: 'task_cancelled'
});

export const PAUSE_REASONS = Object.freeze({
  DELIBERATE_PAUSE: 'deliberate_pause',
  USER_REQUESTED_PAUSE: 'user_requested_pause',
  EXECUTION_TIMEOUT: 'execution_timeout',
  PROVIDER_INTERRUPTION: 'provider_interruption',
  RATE_LIMITED: 'rate_limited',
  TOOL_FAILURE: 'tool_failure',
  DEPENDENCY_UNAVAILABLE: 'dependency_unavailable',
  AUTHENTICATION_FAILURE: 'authentication_failure',
  RESOURCE_EXHAUSTION: 'resource_exhaustion',
  PROCESS_TERMINATION: 'process_termination',
  AWAITING_USER_APPROVAL: 'awaiting_user_approval',
  RECOVERABLE_INTERRUPTION: 'recoverable_interruption',
  UNRECOVERABLE_FAILURE: 'unrecoverable_failure'
});

export const ERROR_STATES = Object.freeze({
  RECOVERED: 'recovered',
  INVESTIGATING: 'investigating',
  REQUIRES_USER_INTERVENTION: 'requires_user_intervention',
  PERMANENT_FAILURE: 'permanent_failure'
});

export const DEFAULT_COMM_POLICY = Object.freeze({
  enabled: true,
  maxUpdatesPerTask: 6,
  minCooldownMs: 12_000,
  blockerCooldownMs: 8_000,
  silentShortTaskMs: 10_000,
  longTaskSilenceThresholdMs: 45_000,
  etaShiftPctThreshold: 0.35,
  etaShiftMinMs: 25_000,
  maxHistoryEvents: 40,
  maxPreviousUpdates: 20,
  maxErrorsTracked: 20,
  maxMilestonesTracked: 25,
  allowDeliveryRetries: true,
  maxDeliveryAttempts: 4
});

const HIGH_PRIORITY_EVENTS = new Set([
  TASK_COMM_EVENTS.TASK_PAUSED,
  TASK_COMM_EVENTS.TASK_INTERRUPTED,
  TASK_COMM_EVENTS.APPROVAL_REQUIRED,
  TASK_COMM_EVENTS.RECOVERY_FAILED,
  TASK_COMM_EVENTS.TASK_COMPLETED,
  TASK_COMM_EVENTS.TASK_FAILED,
  TASK_COMM_EVENTS.TASK_CANCELLED
]);

const MEDIUM_PRIORITY_EVENTS = new Set([
  TASK_COMM_EVENTS.TASK_RESUMED,
  TASK_COMM_EVENTS.ERROR_ENCOUNTERED,
  TASK_COMM_EVENTS.RECOVERY_ATTEMPTED,
  TASK_COMM_EVENTS.RECOVERY_SUCCEEDED,
  TASK_COMM_EVENTS.DELAY_DETECTED,
  TASK_COMM_EVENTS.EXTERNAL_WAIT,
  TASK_COMM_EVENTS.APPROACH_CHANGED,
  TASK_COMM_EVENTS.LOOP_INTERVENTION_STARTED,
  TASK_COMM_EVENTS.RECOVERY_STRATEGY_SELECTED,
  TASK_COMM_EVENTS.DISCOVERY,
  TASK_COMM_EVENTS.STAGE_COMPLETED,
  TASK_COMM_EVENTS.ETA_UPDATED
]);

const NON_SUPPRESSIBLE_EVENTS = new Set([
  TASK_COMM_EVENTS.TASK_PAUSED,
  TASK_COMM_EVENTS.TASK_INTERRUPTED,
  TASK_COMM_EVENTS.APPROVAL_REQUIRED,
  TASK_COMM_EVENTS.RECOVERY_FAILED,
  TASK_COMM_EVENTS.TASK_FAILED
]);

const STACK_FRAME_RE = /^\s*at\s+(?:[^\n(]+\s+\()?[^\n)]+:\d+:\d+\)?\s*$/gm;
const INTERNAL_NOISE_RE = /\b(?:node:internal\/[^\s]+|file:\/\/\/[^\s]+)\b/gi;

export function sanitizeErrorForUser(rawMessage, maxLen = 280) {
  const cleaned = redact(String(rawMessage || ''))
    .replace(STACK_FRAME_RE, '')
    .replace(INTERNAL_NOISE_RE, '')
    .replace(/(?:Error|TypeError|ReferenceError|SyntaxError|RangeError):\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'An unexpected error occurred during execution.';
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function classifyPauseReason({
  code = '',
  message = '',
  phase = '',
  controlSignal = '',
  requiresApproval = false,
  retryable = null,
  statusCode = null
} = {}) {
  const normCode = String(code || '').toUpperCase();
  const normPhase = String(phase || '').toLowerCase();
  const text = `${normCode} ${String(message || '')} ${normPhase}`.toLowerCase();
  const httpStatus = Number(statusCode || 0);

  if (requiresApproval || /approval|confirm(?:ation)?_required|awaiting_user|permission_needed|awaiting_approval/.test(text)) {
    return {
      reason: PAUSE_REASONS.AWAITING_USER_APPROVAL,
      stillRunning: false,
      recoverable: true,
      requiresUserAction: true,
      expectedResumeCondition: 'Will resume once you confirm or approve the pending action.'
    };
  }
  if (controlSignal === 'pause' || normPhase === 'cooperative_pause' || /user_requested_pause|paused by user|requested pause/.test(text)) {
    return {
      reason: PAUSE_REASONS.USER_REQUESTED_PAUSE,
      stillRunning: false,
      recoverable: true,
      requiresUserAction: true,
      expectedResumeCondition: 'Will resume when you ask me to continue.'
    };
  }
  if (normPhase === 'model_decision' || normCode === 'MODEL_PAUSE') {
    return {
      reason: PAUSE_REASONS.DELIBERATE_PAUSE,
      stillRunning: false,
      recoverable: true,
      requiresUserAction: /\b(send|confirm|approve|let me know|reply|provide|share)\b/i.test(String(message || '')),
      expectedResumeCondition: 'Paused deliberately to check in before proceeding.'
    };
  }
  if (httpStatus === 429 || /rate[_ -]?limit|too many requests|quota|throttl/.test(text)) {
    return {
      reason: PAUSE_REASONS.RATE_LIMITED,
      stillRunning: true,
      recoverable: true,
      requiresUserAction: false,
      expectedResumeCondition: 'Will retry automatically after the rate-limit cooldown expires.'
    };
  }
  if (httpStatus === 401 || httpStatus === 403 || /unauth|forbidden|invalid[_ -]?api[_ -]?key|auth(?:entication)?[_ -]?fail|token[_ -]?expired|missing[_ -]?key|provider_not_configured|credential/.test(text)) {
    return {
      reason: PAUSE_REASONS.AUTHENTICATION_FAILURE,
      stillRunning: false,
      recoverable: false,
      requiresUserAction: true,
      expectedResumeCondition: 'Needs valid authentication or credentials before resuming.'
    };
  }
  if (/task_interrupted|restarted|crashed|sigterm|sigint|process_termination|shutdown/.test(text)) {
    return {
      reason: PAUSE_REASONS.PROCESS_TERMINATION,
      stillRunning: false,
      recoverable: retryable !== false,
      requiresUserAction: retryable === false,
      expectedResumeCondition: retryable === false
        ? 'Interrupted after actions may have taken effect; waiting for review before resuming.'
        : 'Safe to resume from the saved checkpoint once the service is ready.'
    };
  }
  if (/timeout|timed out|etimedout|deadline/.test(text)) {
    return {
      reason: PAUSE_REASONS.EXECUTION_TIMEOUT,
      stillRunning: false,
      recoverable: true,
      requiresUserAction: false,
      expectedResumeCondition: 'Can retry with a longer timeout or smaller batch.'
    };
  }
  if (/enomem|out of memory|disk full|enospc|resource[_ -]?exhaust|cpu limit|emfile|too many open/.test(text)) {
    return {
      reason: PAUSE_REASONS.RESOURCE_EXHAUSTION,
      stillRunning: false,
      recoverable: false,
      requiresUserAction: true,
      expectedResumeCondition: 'Needs freed system resources before continuing.'
    };
  }
  if (/econnrefused|enotfound|econnreset|ehostunreach|gateway_unavailable|dependency_unavailable|service unavailable|bad gateway|502|503|504|offline|unreachable|external service/.test(text)) {
    return {
      reason: PAUSE_REASONS.DEPENDENCY_UNAVAILABLE,
      stillRunning: false,
      recoverable: true,
      requiresUserAction: false,
      expectedResumeCondition: 'Will resume once the external service responds again.'
    };
  }
  if (/provider_transient|provider_unreachable|provider_timeout|provider_error|provider_interruption|model provider/.test(text)) {
    return {
      reason: PAUSE_REASONS.PROVIDER_INTERRUPTION,
      stillRunning: retryable === true,
      recoverable: true,
      requiresUserAction: false,
      expectedResumeCondition: 'Will resume once the model provider stabilizes.'
    };
  }
  if (/agent_loop_stuck|loop_guard|loop_intervention_exhausted|unrecoverable|permanent|access_denied|policy_blocked/.test(text) || retryable === false) {
    return {
      reason: PAUSE_REASONS.UNRECOVERABLE_FAILURE,
      stillRunning: false,
      recoverable: false,
      requiresUserAction: true,
      expectedResumeCondition: 'Cannot continue automatically without intervention or a revised approach.'
    };
  }
  if (/tool_error|tool_failed|exit code|command failed|nonzero/.test(text)) {
    return {
      reason: PAUSE_REASONS.TOOL_FAILURE,
      stillRunning: false,
      recoverable: retryable !== false,
      requiresUserAction: retryable === false,
      expectedResumeCondition: retryable === false
        ? 'Needs input or a different approach after the tool failure.'
        : 'Can retry or switch strategy to work around the failure.'
    };
  }
  return {
    reason: retryable === false ? PAUSE_REASONS.UNRECOVERABLE_FAILURE : PAUSE_REASONS.RECOVERABLE_INTERRUPTION,
    stillRunning: false,
    recoverable: retryable !== false,
    requiresUserAction: retryable === false,
    expectedResumeCondition: retryable === false
      ? 'Cannot resume automatically; manual review is needed.'
      : 'Saved checkpoint is available to resume.'
  };
}

export function classifyTaskError(error, {
  recoveryAttempted = false,
  recovered = false,
  verified = false,
  attempts = 1,
  maxRetries = 2
} = {}) {
  const code = String(error?.code || 'UNKNOWN_ERROR');
  const rawMessage = String(error?.message || error || '');
  const pauseMeta = classifyPauseReason({
    code,
    message: rawMessage,
    retryable: typeof error?.retryable === 'boolean' ? error.retryable : null,
    statusCode: error?.status || error?.statusCode || error?.details?.statusCode || null
  });

  let state = ERROR_STATES.INVESTIGATING;
  if (recovered && verified) {
    state = ERROR_STATES.RECOVERED;
  } else if (
    pauseMeta.reason === PAUSE_REASONS.AUTHENTICATION_FAILURE
    || pauseMeta.reason === PAUSE_REASONS.RESOURCE_EXHAUSTION
    || pauseMeta.reason === PAUSE_REASONS.AWAITING_USER_APPROVAL
  ) {
    state = ERROR_STATES.REQUIRES_USER_INTERVENTION;
  } else if (pauseMeta.reason === PAUSE_REASONS.UNRECOVERABLE_FAILURE && !pauseMeta.recoverable) {
    state = ERROR_STATES.PERMANENT_FAILURE;
  } else if (recoveryAttempted && !recovered && attempts >= maxRetries) {
    state = pauseMeta.recoverable ? ERROR_STATES.REQUIRES_USER_INTERVENTION : ERROR_STATES.PERMANENT_FAILURE;
  }

  return {
    code,
    state,
    pauseReason: pauseMeta.reason,
    recoverable: pauseMeta.recoverable,
    requiresUserAction: state === ERROR_STATES.REQUIRES_USER_INTERVENTION || state === ERROR_STATES.PERMANENT_FAILURE,
    userSummary: sanitizeErrorForUser(rawMessage),
    technicalDetail: redact(rawMessage).slice(0, 1200),
    verified: Boolean(recovered && verified)
  };
}

function roundToNiceDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  if (ms < 60_000) return Math.max(10_000, Math.round(ms / 5_000) * 5_000);
  if (ms < 10 * 60_000) return Math.round(ms / 15_000) * 15_000;
  return Math.round(ms / 60_000) * 60_000;
}

export function formatEtaRange(minMs, maxMs) {
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs <= 0) return null;
  const lo = Math.max(10_000, roundToNiceDuration(Math.min(minMs, maxMs)));
  const hi = Math.max(lo, roundToNiceDuration(Math.max(minMs, maxMs)));
  if (hi < 90_000) {
    return lo === hi ? `about ${Math.round(lo / 1000)} seconds` : `about ${Math.round(lo / 1000)}–${Math.round(hi / 1000)} seconds`;
  }
  const loMin = Math.max(1, Math.round(lo / 60_000));
  const hiMin = Math.max(loMin, Math.round(hi / 60_000));
  return loMin === hiMin ? `about ${loMin} minute${loMin === 1 ? '' : 's'}` : `${loMin}–${hiMin} minutes`;
}

/**
 * Genuine, evidence-backed ETA calculation.
 * Never fabricates an estimate when remaining work, timing samples, or external blockers make it unreliable.
 */
export function computeDynamicEta({
  remainingSteps = 0,
  completedSteps = 0,
  stepDurationsMs = [],
  historicalStepMs = null,
  activeToolElapsedMs = 0,
  externalWait = false,
  blocked = false,
  retryCount = 0,
  complexityFactor = 1,
  previousEta = null,
  policy = DEFAULT_COMM_POLICY
} = {}) {
  const basis = [];

  if (blocked) {
    return {
      reliable: false,
      estimatedMinMs: null,
      estimatedMaxMs: null,
      formattedRange: null,
      confidence: null,
      reason: 'blocked',
      basis: ['task_blocked'],
      changedSignificantly: Boolean(previousEta?.reliable),
      previousRange: previousEta?.reliable ? { minMs: previousEta.estimatedMinMs, maxMs: previousEta.estimatedMaxMs } : null
    };
  }
  if (externalWait) {
    return {
      reliable: false,
      estimatedMinMs: null,
      estimatedMaxMs: null,
      formattedRange: null,
      confidence: null,
      reason: 'external_dependency_unknown',
      basis: ['awaiting_external_dependency'],
      changedSignificantly: Boolean(previousEta?.reliable),
      previousRange: previousEta?.reliable ? { minMs: previousEta.estimatedMinMs, maxMs: previousEta.estimatedMaxMs } : null
    };
  }

  const samples = Array.isArray(stepDurationsMs)
    ? stepDurationsMs.filter(n => Number.isFinite(n) && n > 0)
    : [];
  const hasHistorical = Number.isFinite(historicalStepMs) && historicalStepMs > 0;

  if (remainingSteps <= 0) {
    return {
      reliable: false,
      estimatedMinMs: null,
      estimatedMaxMs: null,
      formattedRange: null,
      confidence: null,
      reason: 'no_remaining_step_count',
      basis: samples.length > 0 ? ['observed_step_times_no_plan'] : ['insufficient_plan_info'],
      changedSignificantly: false,
      previousRange: previousEta?.reliable ? { minMs: previousEta.estimatedMinMs, maxMs: previousEta.estimatedMaxMs } : null
    };
  }

  if (samples.length === 0 && !hasHistorical) {
    return {
      reliable: false,
      estimatedMinMs: null,
      estimatedMaxMs: null,
      formattedRange: null,
      confidence: null,
      reason: 'insufficient_history',
      basis: ['remaining_steps_known_no_duration_samples'],
      changedSignificantly: false,
      previousRange: previousEta?.reliable ? { minMs: previousEta.estimatedMinMs, maxMs: previousEta.estimatedMaxMs } : null
    };
  }

  let avgStepMs = 0;
  if (samples.length > 0 && hasHistorical) {
    const recentAvg = samples.reduce((sum, n) => sum + n, 0) / samples.length;
    const recentWeight = Math.min(0.8, 0.35 + samples.length * 0.12);
    avgStepMs = (recentAvg * recentWeight) + (historicalStepMs * (1 - recentWeight));
    basis.push('recent_step_durations', 'historical_duration');
  } else if (samples.length > 0) {
    avgStepMs = samples.reduce((sum, n) => sum + n, 0) / samples.length;
    basis.push('recent_step_durations');
  } else {
    avgStepMs = historicalStepMs;
    basis.push('historical_duration');
  }

  const safeComplexity = Math.max(0.6, Math.min(3.5, Number(complexityFactor) || 1));
  if (safeComplexity !== 1) basis.push('complexity_adjusted');
  const retryMultiplier = 1 + Math.min(0.75, Math.max(0, Number(retryCount) || 0) * 0.2);
  if (retryCount > 0) basis.push('retry_history');

  const baseRemainingMs = remainingSteps * avgStepMs * safeComplexity * retryMultiplier;
  const activeOverrunMs = activeToolElapsedMs > avgStepMs ? (activeToolElapsedMs - avgStepMs) * 0.6 : 0;
  if (activeOverrunMs > 0) basis.push('active_tool_overrun');

  const centerMs = baseRemainingMs + activeOverrunMs;

  let confidence = 'low';
  if (samples.length >= 3 && completedSteps >= 2 && retryCount === 0) confidence = 'high';
  else if (samples.length >= 1 || (hasHistorical && completedSteps >= 1)) confidence = 'medium';

  const spread = confidence === 'high' ? 0.22 : (confidence === 'medium' ? 0.35 : 0.5);
  const estimatedMinMs = Math.max(10_000, Math.round(centerMs * (1 - spread)));
  const estimatedMaxMs = Math.max(estimatedMinMs, Math.round(centerMs * (1 + spread)));
  const formattedRange = formatEtaRange(estimatedMinMs, estimatedMaxMs);

  const prevMin = previousEta?.reliable ? Number(previousEta.estimatedMinMs) : null;
  const prevMax = previousEta?.reliable ? Number(previousEta.estimatedMaxMs) : null;
  let changedSignificantly = false;
  if (!previousEta?.reliable) {
    changedSignificantly = true;
  } else if (prevMin !== null && prevMax !== null) {
    const prevCenter = (prevMin + prevMax) / 2;
    const delta = Math.abs(centerMs - prevCenter);
    const pctThreshold = Number(policy?.etaShiftPctThreshold ?? DEFAULT_COMM_POLICY.etaShiftPctThreshold);
    const minDeltaMs = Number(policy?.etaShiftMinMs ?? DEFAULT_COMM_POLICY.etaShiftMinMs);
    if (delta >= minDeltaMs && (prevCenter <= 0 || (delta / prevCenter) >= pctThreshold)) {
      changedSignificantly = true;
    }
  }

  return {
    reliable: true,
    estimatedMinMs,
    estimatedMaxMs,
    formattedRange,
    confidence,
    reason: null,
    basis,
    changedSignificantly,
    previousRange: prevMin !== null && prevMax !== null ? { minMs: prevMin, maxMs: prevMax } : null
  };
}

export class TaskAwarenessState {
  constructor({
    taskId,
    conversationId = null,
    actorId = null,
    actorRole = 'participant',
    originalGoal = '',
    executionStatus = 'queued',
    taskState = null,
    createdAt = null,
    policy = null
  } = {}) {
    if (!taskId) throw new Error('TaskAwarenessState requires a taskId.');
    const now = createdAt || new Date().toISOString();
    this.taskId = String(taskId);
    this.conversationId = conversationId ? String(conversationId) : null;
    this.actorId = actorId ? String(actorId) : null;
    this.actorRole = String(actorRole || 'participant');
    this.originalGoal = String(originalGoal || '').slice(0, 1000);
    this.executionStatus = String(executionStatus || 'queued');
    this.taskState = taskState ? String(taskState) : (executionStatus === 'reasoning_intervention' || executionStatus === 'recovering' ? executionStatus : 'running');
    this.completedMilestones = [];
    this.currentOperation = null;
    this.remainingWork = [];
    this.errorsAndRecoveries = [];
    this.loopIntervention = null;
    this.previousUpdates = [];
    this.eventLog = [];
    this.stepDurationsMs = [];
    this.currentEta = null;
    this.pauseReason = null;
    this.pauseMeta = null;
    this.resumeConditions = null;
    this.lastMeaningfulProgressAt = now;
    this.lastUpdateSentAt = null;
    this.lastBlockerUpdateAt = null;
    this.createdAt = now;
    this.updatedAt = now;
    this.isResumed = false;
    this.resumeCount = 0;
    this.recipientProfile = null;
    this.policy = { ...DEFAULT_COMM_POLICY, ...(policy && typeof policy === 'object' ? policy : {}) };
  }

  static hydrate(raw, fallback = {}) {
    if (!raw || typeof raw !== 'object') {
      return new TaskAwarenessState(fallback);
    }
    const state = new TaskAwarenessState({
      taskId: raw.taskId || fallback.taskId,
      conversationId: raw.conversationId || fallback.conversationId,
      actorId: raw.actorId || fallback.actorId,
      actorRole: raw.actorRole || fallback.actorRole,
      originalGoal: raw.originalGoal || fallback.originalGoal,
      executionStatus: raw.executionStatus || fallback.executionStatus || 'running',
      taskState: raw.taskState || fallback.taskState || null,
      createdAt: raw.createdAt || fallback.createdAt || null,
      policy: fallback.policy || raw.policy || null
    });
    state.completedMilestones = Array.isArray(raw.completedMilestones) ? raw.completedMilestones.slice(-state.policy.maxMilestonesTracked) : [];
    state.currentOperation = raw.currentOperation || null;
    state.remainingWork = Array.isArray(raw.remainingWork) ? raw.remainingWork.slice(0, 30) : [];
    state.errorsAndRecoveries = Array.isArray(raw.errorsAndRecoveries) ? raw.errorsAndRecoveries.slice(-state.policy.maxErrorsTracked) : [];
    state.loopIntervention = raw.loopIntervention && typeof raw.loopIntervention === 'object' ? { ...raw.loopIntervention } : null;
    state.previousUpdates = Array.isArray(raw.previousUpdates) ? raw.previousUpdates.slice(-state.policy.maxPreviousUpdates) : [];
    state.eventLog = Array.isArray(raw.eventLog) ? raw.eventLog.slice(-state.policy.maxHistoryEvents) : [];
    state.stepDurationsMs = Array.isArray(raw.stepDurationsMs) ? raw.stepDurationsMs.filter(n => Number.isFinite(n) && n > 0).slice(-30) : [];
    state.currentEta = raw.currentEta && typeof raw.currentEta === 'object' ? { ...raw.currentEta } : null;
    state.pauseReason = raw.pauseReason || null;
    state.pauseMeta = raw.pauseMeta && typeof raw.pauseMeta === 'object' ? { ...raw.pauseMeta } : null;
    state.resumeConditions = raw.resumeConditions || null;
    state.lastMeaningfulProgressAt = raw.lastMeaningfulProgressAt || state.createdAt;
    state.lastUpdateSentAt = raw.lastUpdateSentAt || null;
    state.lastBlockerUpdateAt = raw.lastBlockerUpdateAt || null;
    state.updatedAt = raw.updatedAt || new Date().toISOString();
    state.isResumed = Boolean(raw.isResumed);
    state.resumeCount = Number(raw.resumeCount || 0);
    state.recipientProfile = raw.recipientProfile && typeof raw.recipientProfile === 'object' ? { ...raw.recipientProfile } : null;
    return state;
  }

  recordEvent({
    type,
    summary = '',
    data = {},
    meaningful = false,
    timestamp = null
  }) {
    const at = timestamp || new Date().toISOString();
    const entry = {
      id: randomUUID().slice(0, 12),
      type: String(type || 'info'),
      summary: String(summary || '').slice(0, 400),
      data: data && typeof data === 'object' ? data : {},
      at
    };
    this.eventLog.push(entry);
    if (this.eventLog.length > this.policy.maxHistoryEvents) {
      this.eventLog = this.eventLog.slice(-this.policy.maxHistoryEvents);
    }
    this.updatedAt = at;
    if (meaningful) this.lastMeaningfulProgressAt = at;
    return entry;
  }

  setCurrentOperation(operation, { remainingWork = undefined, meaningful = false } = {}) {
    const at = new Date().toISOString();
    this.currentOperation = operation ? String(operation).slice(0, 240) : null;
    if (Array.isArray(remainingWork)) {
      this.remainingWork = remainingWork.map(item => String(item).slice(0, 200)).filter(Boolean).slice(0, 30);
    }
    this.updatedAt = at;
    if (meaningful) this.lastMeaningfulProgressAt = at;
  }

  addMilestone({ id = null, title, evidence = '', durationMs = null } = {}) {
    const at = new Date().toISOString();
    const cleanTitle = String(title || '').trim().slice(0, 240);
    if (!cleanTitle) return null;
    const item = {
      id: id ? String(id) : randomUUID().slice(0, 8),
      title: cleanTitle,
      ...(evidence ? { evidence: redact(String(evidence)).slice(0, 300) } : {}),
      ...(Number.isFinite(durationMs) && durationMs > 0 ? { durationMs: Math.round(durationMs) } : {}),
      completedAt: at
    };
    if (Number.isFinite(durationMs) && durationMs > 0) {
      this.stepDurationsMs.push(Math.round(durationMs));
      if (this.stepDurationsMs.length > 30) this.stepDurationsMs = this.stepDurationsMs.slice(-30);
    }
    const existingIdx = this.completedMilestones.findIndex(m => m.id === item.id || m.title === item.title);
    if (existingIdx >= 0) this.completedMilestones[existingIdx] = item;
    else this.completedMilestones.push(item);
    if (this.completedMilestones.length > this.policy.maxMilestonesTracked) {
      this.completedMilestones = this.completedMilestones.slice(-this.policy.maxMilestonesTracked);
    }
    this.remainingWork = this.remainingWork.filter(w => w !== cleanTitle);
    this.lastMeaningfulProgressAt = at;
    this.updatedAt = at;
    this.recordEvent({
      type: TASK_COMM_EVENTS.STAGE_COMPLETED,
      summary: cleanTitle,
      data: { milestoneId: item.id, durationMs: item.durationMs || null },
      meaningful: true,
      timestamp: at
    });
    return item;
  }

  recordStepDuration(durationMs) {
    const n = Number(durationMs);
    if (!Number.isFinite(n) || n <= 0) return;
    this.stepDurationsMs.push(Math.round(n));
    if (this.stepDurationsMs.length > 30) this.stepDurationsMs = this.stepDurationsMs.slice(-30);
    this.updatedAt = new Date().toISOString();
  }

  recordError(errorInfo, { action = '', recovered = false, verified = false, attempts = 1 } = {}) {
    const at = new Date().toISOString();
    const classified = errorInfo?.userSummary
      ? errorInfo
      : classifyTaskError(errorInfo, {
          recoveryAttempted: Boolean(action),
          recovered,
          verified,
          attempts
        });
    const entry = {
      id: randomUUID().slice(0, 10),
      ...classified,
      ...(action ? { recoveryAction: String(action).slice(0, 240) } : {}),
      attempts: Math.max(1, Number(attempts) || 1),
      at
    };
    this.errorsAndRecoveries.push(entry);
    if (this.errorsAndRecoveries.length > this.policy.maxErrorsTracked) {
      this.errorsAndRecoveries = this.errorsAndRecoveries.slice(-this.policy.maxErrorsTracked);
    }
    this.updatedAt = at;
    this.recordEvent({
      type: recovered && verified ? TASK_COMM_EVENTS.RECOVERY_SUCCEEDED : TASK_COMM_EVENTS.ERROR_ENCOUNTERED,
      summary: entry.userSummary,
      data: { code: entry.code, state: entry.state, pauseReason: entry.pauseReason, verified: entry.verified },
      meaningful: true,
      timestamp: at
    });
    return entry;
  }

  markReasoningIntervention({ whatIsRepeating = '', whyFailing = '', round = 1, maxRounds = 3, triggerCode = 'AGENT_LOOP_STUCK' } = {}) {
    const at = new Date().toISOString();
    this.executionStatus = 'reasoning_intervention';
    this.taskState = 'reasoning_intervention';
    this.pauseReason = null;
    this.pauseMeta = null;
    this.resumeConditions = null;
    this.loopIntervention = {
      active: true,
      phase: 'reasoning_intervention',
      round: Number(round) || 1,
      maxRounds: Number(maxRounds) || 3,
      triggerCode: String(triggerCode || 'AGENT_LOOP_STUCK'),
      whatIsRepeating: String(whatIsRepeating || '').slice(0, 260),
      whyFailing: String(whyFailing || '').slice(0, 280),
      startedAt: at
    };
    this.updatedAt = at;
    return this.loopIntervention;
  }

  markRecovering({ strategy = '', differenceType = '', rootCause = '', round = 1 } = {}) {
    const at = new Date().toISOString();
    this.executionStatus = 'recovering';
    this.taskState = 'recovering';
    this.pauseReason = null;
    this.pauseMeta = null;
    this.loopIntervention = {
      ...(this.loopIntervention || {}),
      active: true,
      phase: 'recovering',
      round: Number(round) || this.loopIntervention?.round || 1,
      alternativeStrategy: String(strategy || '').slice(0, 240),
      differenceType: String(differenceType || ''),
      rootCause: String(rootCause || '').slice(0, 240),
      resumedRecoveryAt: at
    };
    this.updatedAt = at;
    return this.loopIntervention;
  }

  markRecoveredToRunning() {
    const at = new Date().toISOString();
    this.executionStatus = 'running';
    this.taskState = 'running';
    if (this.loopIntervention) {
      this.loopIntervention = {
        ...this.loopIntervention,
        active: false,
        phase: 'recovered',
        recoveredAt: at
      };
    }
    this.lastMeaningfulProgressAt = at;
    this.updatedAt = at;
  }

  markPaused({ reason = null, taskState = null, code = '', message = '', phase = '', controlSignal = '', requiresApproval = false, retryable = null, expectedResumeCondition = null, expectedResumeAt = null } = {}) {
    const at = new Date().toISOString();
    const meta = classifyPauseReason({
      code: reason || code,
      message,
      phase,
      controlSignal,
      requiresApproval,
      retryable
    });
    if (reason && Object.values(PAUSE_REASONS).includes(reason)) {
      meta.reason = reason;
    }
    if (expectedResumeCondition) meta.expectedResumeCondition = String(expectedResumeCondition).slice(0, 300);
    if (expectedResumeAt) meta.expectedResumeAt = expectedResumeAt;
    this.executionStatus = 'paused';
    this.taskState = taskState || (
      meta.reason === PAUSE_REASONS.USER_REQUESTED_PAUSE
        ? 'paused_by_user'
        : ([PAUSE_REASONS.DEPENDENCY_UNAVAILABLE, PAUSE_REASONS.RATE_LIMITED, PAUSE_REASONS.PROVIDER_INTERRUPTION].includes(meta.reason)
          ? 'waiting_external_dependency'
          : 'awaiting_user_input')
    );
    this.pauseReason = meta.reason;
    this.pauseMeta = { ...meta, pausedAt: at, phase: phase || null };
    this.resumeConditions = meta.expectedResumeCondition;
    this.updatedAt = at;
    this.recordEvent({
      type: meta.reason === PAUSE_REASONS.AWAITING_USER_APPROVAL
        ? TASK_COMM_EVENTS.APPROVAL_REQUIRED
        : (meta.reason === PAUSE_REASONS.PROCESS_TERMINATION ? TASK_COMM_EVENTS.TASK_INTERRUPTED : TASK_COMM_EVENTS.TASK_PAUSED),
      summary: message ? sanitizeErrorForUser(message) : meta.reason,
      data: { ...this.pauseMeta, taskState: this.taskState },
      meaningful: true,
      timestamp: at
    });
    return this.pauseMeta;
  }

  markResumed({ fromStatus = 'paused', note = '' } = {}) {
    const at = new Date().toISOString();
    const previousPauseReason = this.pauseReason;
    this.executionStatus = 'running';
    this.taskState = 'running';
    this.pauseReason = null;
    this.pauseMeta = null;
    this.resumeConditions = null;
    this.isResumed = true;
    this.resumeCount += 1;
    this.lastMeaningfulProgressAt = at;
    this.updatedAt = at;
    this.recordEvent({
      type: TASK_COMM_EVENTS.TASK_RESUMED,
      summary: note || `Resumed from ${fromStatus}${previousPauseReason ? ` (${previousPauseReason})` : ''}`,
      data: { fromStatus, previousPauseReason, resumeCount: this.resumeCount },
      meaningful: true,
      timestamp: at
    });
    return { isResumed: true, resumeCount: this.resumeCount, previousPauseReason };
  }

  updateEta(params = {}) {
    const eta = computeDynamicEta({
      ...params,
      stepDurationsMs: params.stepDurationsMs ?? this.stepDurationsMs,
      previousEta: this.currentEta,
      policy: this.policy
    });
    const prev = this.currentEta;
    this.currentEta = eta;
    this.updatedAt = new Date().toISOString();
    if (eta.changedSignificantly && (eta.reliable || prev?.reliable)) {
      this.recordEvent({
        type: TASK_COMM_EVENTS.ETA_UPDATED,
        summary: eta.reliable
          ? `Estimated remaining time: ${eta.formattedRange} (${eta.confidence} confidence)`
          : `ETA unavailable (${eta.reason})`,
        data: { eta },
        meaningful: true
      });
    }
    return eta;
  }

  recordUserFacingUpdate({ text, eventType = 'progress', eventId = null, delivery = 'text', messageId = null, sentAt = null } = {}) {
    const at = sentAt || new Date().toISOString();
    const clean = String(text || '').trim().slice(0, 1200);
    if (!clean) return null;
    const entry = {
      id: eventId || randomUUID().slice(0, 12),
      eventType: String(eventType || 'progress'),
      text: clean,
      delivery: String(delivery || 'text'),
      ...(messageId ? { messageId } : {}),
      sentAt: at
    };
    this.previousUpdates.push(entry);
    if (this.previousUpdates.length > this.policy.maxPreviousUpdates) {
      this.previousUpdates = this.previousUpdates.slice(-this.policy.maxPreviousUpdates);
    }
    this.lastUpdateSentAt = at;
    if ([
      TASK_COMM_EVENTS.ERROR_ENCOUNTERED,
      TASK_COMM_EVENTS.DELAY_DETECTED,
      TASK_COMM_EVENTS.EXTERNAL_WAIT,
      TASK_COMM_EVENTS.TASK_PAUSED,
      TASK_COMM_EVENTS.TASK_INTERRUPTED,
      TASK_COMM_EVENTS.RECOVERY_FAILED
    ].includes(eventType)) {
      this.lastBlockerUpdateAt = at;
    }
    this.updatedAt = at;
    return entry;
  }

  markFinished(status = 'completed', summary = '') {
    const at = new Date().toISOString();
    this.executionStatus = status;
    this.taskState = status === 'completed' ? 'completed' : 'failed';
    if (status === 'completed') {
      this.pauseReason = null;
      this.pauseMeta = null;
      this.resumeConditions = null;
      this.currentEta = null;
    }
    this.updatedAt = at;
    const evtType = status === 'completed'
      ? TASK_COMM_EVENTS.TASK_COMPLETED
      : (status === 'cancelled' ? TASK_COMM_EVENTS.TASK_CANCELLED : TASK_COMM_EVENTS.TASK_FAILED);
    this.recordEvent({
      type: evtType,
      summary: String(summary || status).slice(0, 400),
      data: { status, taskState: this.taskState },
      meaningful: true,
      timestamp: at
    });
  }

  serialize() {
    return {
      taskId: this.taskId,
      conversationId: this.conversationId,
      actorId: this.actorId,
      actorRole: this.actorRole,
      originalGoal: this.originalGoal,
      executionStatus: this.executionStatus,
      taskState: this.taskState,
      completedMilestones: this.completedMilestones.slice(-this.policy.maxMilestonesTracked),
      currentOperation: this.currentOperation,
      remainingWork: this.remainingWork.slice(0, 30),
      errorsAndRecoveries: this.errorsAndRecoveries.slice(-this.policy.maxErrorsTracked),
      ...(this.loopIntervention ? { loopIntervention: this.loopIntervention } : {}),
      previousUpdates: this.previousUpdates.slice(-this.policy.maxPreviousUpdates),
      eventLog: this.eventLog.slice(-this.policy.maxHistoryEvents),
      stepDurationsMs: this.stepDurationsMs.slice(-30),
      currentEta: this.currentEta,
      pauseReason: this.pauseReason,
      pauseMeta: this.pauseMeta,
      resumeConditions: this.resumeConditions,
      lastMeaningfulProgressAt: this.lastMeaningfulProgressAt,
      lastUpdateSentAt: this.lastUpdateSentAt,
      lastBlockerUpdateAt: this.lastBlockerUpdateAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      isResumed: this.isResumed,
      resumeCount: this.resumeCount,
      ...(this.recipientProfile ? { recipientProfile: this.recipientProfile } : {})
    };
  }
}

export function evaluateCommPolicy({
  state,
  eventType,
  nowMs = Date.now(),
  explicitModelUpdate = false,
  quietAction = false,
  policyOverride = null
} = {}) {
  const policy = { ...DEFAULT_COMM_POLICY, ...(state?.policy || {}), ...(policyOverride || {}) };
  if (!policy.enabled) return { shouldConsider: false, allowSuppress: true, reason: 'policy_disabled' };

  if (quietAction && !NON_SUPPRESSIBLE_EVENTS.has(eventType)) {
    return { shouldConsider: false, allowSuppress: true, reason: 'quiet_action' };
  }

  const isHigh = HIGH_PRIORITY_EVENTS.has(eventType);
  const isNonSuppressible = NON_SUPPRESSIBLE_EVENTS.has(eventType);
  const taskAgeMs = state?.createdAt ? Math.max(0, nowMs - Date.parse(state.createdAt)) : 0;
  const lastSentMs = state?.lastUpdateSentAt ? Date.parse(state.lastUpdateSentAt) : 0;
  const sinceLastSentMs = lastSentMs > 0 ? Math.max(0, nowMs - lastSentMs) : taskAgeMs;
  const updatesSent = Array.isArray(state?.previousUpdates) ? state.previousUpdates.length : 0;

  if (isNonSuppressible) {
    return { shouldConsider: true, allowSuppress: false, priority: 'critical', reason: 'critical_state_change' };
  }

  if (eventType === TASK_COMM_EVENTS.TASK_COMPLETED) {
    return { shouldConsider: true, allowSuppress: false, priority: 'high', reason: 'task_completion' };
  }

  if (updatesSent >= policy.maxUpdatesPerTask && !isHigh) {
    return { shouldConsider: false, allowSuppress: true, reason: 'max_updates_reached' };
  }

  if (eventType === TASK_COMM_EVENTS.ETA_UPDATED && !state?.currentEta?.changedSignificantly) {
    return { shouldConsider: false, allowSuppress: true, reason: 'eta_unchanged' };
  }

  const isBlocker = [
    TASK_COMM_EVENTS.ERROR_ENCOUNTERED,
    TASK_COMM_EVENTS.DELAY_DETECTED,
    TASK_COMM_EVENTS.EXTERNAL_WAIT,
    TASK_COMM_EVENTS.APPROACH_CHANGED,
    TASK_COMM_EVENTS.LOOP_INTERVENTION_STARTED,
    TASK_COMM_EVENTS.RECOVERY_STRATEGY_SELECTED
  ].includes(eventType);

  // Prevent long-running tasks from becoming silent black holes.
  if (sinceLastSentMs >= policy.longTaskSilenceThresholdMs && taskAgeMs >= policy.longTaskSilenceThresholdMs) {
    return { shouldConsider: true, allowSuppress: true, priority: 'medium', reason: 'long_silence_check_in' };
  }

  // Short tasks should complete without mid-task noise unless an event is critical or explicitly requested by the model.
  if (!isHigh && !isBlocker && !explicitModelUpdate && taskAgeMs < policy.silentShortTaskMs) {
    return { shouldConsider: false, allowSuppress: true, reason: 'short_task_quiet' };
  }

  const cooldown = isBlocker ? policy.blockerCooldownMs : policy.minCooldownMs;
  if (lastSentMs > 0 && sinceLastSentMs < cooldown && !isHigh) {
    return { shouldConsider: false, allowSuppress: true, reason: 'cooldown_active' };
  }

  if (isHigh || MEDIUM_PRIORITY_EVENTS.has(eventType) || explicitModelUpdate) {
    return {
      shouldConsider: true,
      allowSuppress: true,
      priority: isHigh ? 'high' : 'medium',
      reason: explicitModelUpdate ? 'model_initiated' : 'meaningful_event'
    };
  }

  return { shouldConsider: false, allowSuppress: true, reason: 'minor_internal_event' };
}
