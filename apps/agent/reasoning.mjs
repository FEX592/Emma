import { stripGoalWrapper } from './task-review.mjs';

/**
 * Reasoning Intelligence Subsystem for EMMA.
 *
 * Designed to cooperate cleanly with:
 * - Context Intelligence (`context-intelligence.mjs`) — requests targeted
 *   L4 original source records when summaries are insufficient.
 * - Execution Intelligence (`task-review.mjs`, `reflection.mjs`,
 *   `outbound-guard.mjs`) — NO duplicate agent loop.
 *
 * Capabilities:
 * 1. Adaptive reasoning effort scaling.
 * 2. Multi-step plan quality & plan-vs-execution consistency checks.
 * 3. Pre-execution decision verification & post-execution evidence hierarchy
 *    (planned -> attempted -> completed -> verified).
 * 4. Alternative evaluation (ONLY when genuinely multiple viable options exist).
 * 5. Uncertainty, missing-information, contradiction, and assumption detection.
 * 6. Failure-driven reconsideration with root-cause taxonomy & bounded retries.
 * 7. Context-aware retrieval hints for compressed/truncated records.
 * 8. Reasoning efficiency metrics & post-task learning validation gate.
 */

export const EVIDENCE_STATES = Object.freeze({
  PLANNED: 'planned',
  ATTEMPTED: 'attempted',
  COMPLETED: 'completed',
  VERIFIED: 'verified'
});

export const FAILURE_ROOT_CAUSES = Object.freeze({
  PLANNING: 'planning',
  CONTEXT: 'context',
  TOOL: 'tool',
  PERMISSION: 'permission',
  EXTERNAL_SERVICE: 'external_service',
  IMPLEMENTATION: 'implementation',
  TRANSIENT: 'transient',
  UNKNOWN: 'unknown'
});

export const REASONING_TIERS = Object.freeze({
  MINIMAL: 'minimal',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  MAXIMUM: 'maximum',
  DEEP: 'maximum' // Backward-compatible alias for MAXIMUM
});

const HIGH_COMPLEXITY_RE = /\b(?:architect|architecture|design\s+and\s+implement|refactor|migrate|security|vulnerab|audit|debug|root\s*cause|race\s+condition|deadlock|memory\s+leak|multi[- ]step|benchmark|optimize|end[- ]to[- ]end|compare|evaluate|trade[- ]?off|database\s+schema|distributed|encryption|authentication|oauth|deploy|production)\b/i;
const PRECISION_SENSITIVE_RE = /\b(?:exact|verbatim|security|permission|delete|remove|drop|reset|money|payment|legal|contract|production|credential|secret|token|policy|code|syntax|compile|test|verify|audit|mention\s+@all|@all)\b/i;
const TRIVIAL_CHAT_RE = /^(?:hi|hey|hello|yo|sup|thanks?|thank\s+you|ok(?:ay)?|cool|nice|gm|gn|ping|lol|haha|bye)\b[.!?~\s]*$/i;
const AMBIGUOUS_TARGET_RE = /\b(?:it|that|this|them|those|the\s+other\s+one|same\s+thing|that\s+file|that\s+group|that\s+person|someone|maybe|probably|either)\b/i;
const CONSEQUENTIAL_TOOLS = new Set([
  'write_file', 'run_command', 'run_python', 'repair',
  'manage_chat_access', 'manage_system_update', 'manage_capabilities'
]);

/**
 * 1. Adaptive Reasoning Effort Selector.
 * Determines optimal reasoning effort from task complexity, dependencies,
 * consequence level, uncertainty, prior failures, and precision requirements.
 */
export function assessReasoningEffort({
  goal = '',
  purpose = 'task',
  toolCount = 0,
  step = 1,
  priorErrors = 0,
  loopPressure = 'normal',
  hasPlan = false,
  todoCount = 0,
  precisionSensitive = false,
  isGroupAction = false,
  uncertainty = null,
  hasContradictions = false,
  needsVerification = false,
  verificationPassed = false
} = {}) {
  const cleanGoal = stripGoalWrapper(goal);
  const factors = [];
  let score = 0;

  if (['inbound_screening', 'task_acknowledgement', 'failure_explanation', 'system_notification', 'proposal_repair', 'stuck_wrapup', 'loop_warning'].includes(purpose)) {
    return {
      tier: REASONING_TIERS.LOW,
      profile: REASONING_TIERS.LOW,
      providerEffort: 'low',
      score: 10,
      precisionSensitive: false,
      factors: [`lightweight_purpose:${purpose}`],
      rationale: `Purpose "${purpose}" is structured/bounded; keep reasoning effort low for speed and cost.`
    };
  }

  if (['response_review', 'pre_action_rethink'].includes(purpose)) {
    const elevated = priorErrors > 0 || precisionSensitive || loopPressure !== 'normal' || hasContradictions;
    const tier = elevated ? REASONING_TIERS.MEDIUM : REASONING_TIERS.LOW;
    return {
      tier,
      profile: tier,
      providerEffort: elevated ? 'medium' : 'low',
      score: elevated ? 45 : 22,
      precisionSensitive: Boolean(precisionSensitive),
      factors: [elevated ? 'elevated_verification_risk' : 'standard_guardrail_check'],
      rationale: elevated ? 'Elevated verification risk warrants medium reasoning effort.' : 'Standard guardrail check uses low effort.'
    };
  }

  if (TRIVIAL_CHAT_RE.test(cleanGoal) && toolCount === 0 && priorErrors === 0 && !precisionSensitive) {
    return {
      tier: REASONING_TIERS.MINIMAL,
      profile: REASONING_TIERS.MINIMAL,
      providerEffort: 'low',
      score: 5,
      precisionSensitive: false,
      factors: ['trivial_greeting_or_ack'],
      rationale: 'Trivial conversational message requires minimal reasoning.'
    };
  }

  if (cleanGoal.length >= 240) { score += 20; factors.push('detailed_multi_clause_goal'); }
  else if (cleanGoal.length >= 90) { score += 10; factors.push('moderate_goal_length'); }

  if (HIGH_COMPLEXITY_RE.test(cleanGoal)) { score += 28; factors.push('high_complexity_domain'); }
  const isPrecision = Boolean(precisionSensitive || PRECISION_SENSITIVE_RE.test(cleanGoal));
  if (isPrecision) { score += 18; factors.push('precision_or_consequence_sensitive'); }
  if (toolCount > 0) { score += 10; factors.push('tool_orchestration_available'); }
  if (hasPlan || todoCount >= 3) { score += 12; factors.push('multi_step_dependencies'); }
  if (isGroupAction) { score += 8; factors.push('external_group_impact'); }
  if (priorErrors > 0) { score += Math.min(24, priorErrors * 12); factors.push(`prior_errors:${priorErrors}`); }
  if (loopPressure !== 'normal') { score += 16; factors.push(`loop_pressure:${loopPressure}`); }
  if (step >= 5) { score += 8; factors.push('deep_execution_step'); }
  if (hasContradictions || uncertainty?.hasContradictions) { score += 18; factors.push('contradictory_evidence'); }
  if (uncertainty?.missingCriticalInfo?.length > 0 || uncertainty?.needsSourceDetail) { score += 12; factors.push('incomplete_context'); }
  if (needsVerification && !verificationPassed) { score += 10; factors.push('verification_needed'); }

  let tier = REASONING_TIERS.LOW;
  let providerEffort = 'low';
  if (score >= 76) { tier = REASONING_TIERS.MAXIMUM; providerEffort = 'high'; }
  else if (score >= 54) { tier = REASONING_TIERS.HIGH; providerEffort = 'high'; }
  else if (score >= 28) { tier = REASONING_TIERS.MEDIUM; providerEffort = 'medium'; }
  else if (score >= 12) { tier = REASONING_TIERS.LOW; providerEffort = 'low'; }
  else { tier = REASONING_TIERS.MINIMAL; providerEffort = 'low'; }

  return {
    tier,
    profile: tier,
    providerEffort,
    score: Math.min(100, score),
    precisionSensitive: isPrecision,
    factors,
    rationale: `Selected "${tier}" (provider effort="${providerEffort}", score=${Math.min(100, score)}) from ${factors.join(', ') || 'baseline'}.`
  };
}

/**
 * Authority bridge: builds a structured escalation request from Reasoning Intelligence
 * to Context Intelligence's ReasoningEffortController.
 */
export function buildEscalationRequest({
  taskId = null,
  trigger = 'reasoning_request',
  reason = '',
  requestedProfile = REASONING_TIERS.HIGH,
  uncertainty = null,
  failureDiagnosis = null,
  step = 1,
  touchesProtectedPolicy = false
} = {}) {
  const recProfile = failureDiagnosis?.rootCause === 'permission' && touchesProtectedPolicy
    ? REASONING_TIERS.LOW
    : requestedProfile;
  return {
    taskId,
    trigger,
    reason: String(reason || '').slice(0, 200),
    requestedProfile: recProfile,
    uncertainty,
    failureDiagnosis,
    step,
    touchesProtectedPolicy: Boolean(touchesProtectedPolicy)
  };
}

/**
 * 2. Multi-step plan analyzer & plan-vs-execution consistency checker.
 */
export function evaluatePlanConsistency({
  goal = '',
  activePlan = [],
  todoList = [],
  toolResults = []
} = {}) {
  const steps = Array.isArray(activePlan) ? activePlan : (Array.isArray(activePlan?.steps) ? activePlan.steps : []);
  const todos = Array.isArray(todoList) ? todoList : [];
  const results = Array.isArray(toolResults) ? toolResults : [];

  const issues = [];
  const completedSteps = steps.filter(s => ['completed', 'done', 'skipped'].includes(String(s?.status || '').toLowerCase()));
  const openSteps = steps.filter(s => s && !['completed', 'done', 'skipped'].includes(String(s?.status || '').toLowerCase()));

  // Check for dependency inversions (a later step completed while an earlier dependency is still open).
  const stepById = new Map(steps.filter(s => s?.id).map(s => [String(s.id), s]));
  for (const s of steps) {
    const deps = Array.isArray(s?.dependsOn) ? s.dependsOn : [];
    const st = String(s?.status || '').toLowerCase();
    if (['completed', 'done'].includes(st)) {
      for (const depId of deps) {
        const dep = stepById.get(String(depId));
        if (dep && !['completed', 'done', 'skipped'].includes(String(dep.status || '').toLowerCase())) {
          issues.push({
            code: 'DEPENDENCY_ORDER_VIOLATION',
            detail: `Step "${s.title || s.id}" marked done before dependency "${dep.title || dep.id}".`
          });
        }
      }
    }
  }

  // Check plan vs todo mismatch.
  if (steps.length > 0 && todos.length > 0) {
    const todosDone = todos.filter(t => ['completed', 'done', 'skipped'].includes(String(t?.status || '').toLowerCase())).length;
    if (todosDone === todos.length && openSteps.length > 0) {
      issues.push({
        code: 'PLAN_TODO_DRIFT',
        detail: `All ${todos.length} TODO item(s) are closed, but ${openSteps.length} plan step(s) remain open.`
      });
    }
  }

  // Flag multi-step complex goal without completion criteria or verification step.
  const cleanGoal = stripGoalWrapper(goal);
  if (HIGH_COMPLEXITY_RE.test(cleanGoal) && steps.length >= 3) {
    const hasVerificationStep = steps.some(s => /\b(?:test|verify|lint|check|validate|confirm|review|benchmark)\b/i.test(String(s?.title || s?.description || '')));
    if (!hasVerificationStep) {
      issues.push({
        code: 'MISSING_VERIFICATION_STEP',
        detail: 'Complex multi-step plan has no explicit verification/testing step.'
      });
    }
  }

  // Detect stalled plan (many tool executions with zero completed steps).
  if (steps.length > 0 && results.length >= 6 && completedSteps.length === 0) {
    issues.push({
      code: 'PLAN_STALLED',
      detail: `Executed ${results.length} tool call(s) with 0 completed plan steps — reconsider strategy or break down blockers.`
    });
  }

  return {
    consistent: issues.length === 0,
    totalSteps: steps.length,
    completedSteps: completedSteps.length,
    openSteps: openSteps.length,
    issues
  };
}

/**
 * 3. Pre-execution decision verifier.
 * Evaluates consequence level, missing preconditions, and whether evidence
 * supports proceeding before mutating state or calling a consequential tool.
 */
export function verifyPreExecutionDecision({
  tool = '',
  args = {},
  goal = '',
  uncertainty = null,
  priorFailedSameSignature = false
} = {}) {
  const toolName = String(tool || '').trim();
  const isConsequential = CONSEQUENTIAL_TOOLS.has(toolName)
    || (toolName === 'whatsapp_operation' && !['discover', 'read_chat_history', 'group_metadata', 'find_group', 'list_groups', 'contact_lookup', 'resolve_jid', 'list_events', 'list_media', 'inspect_message', 'get_reading_priorities'].includes(String(args?.operation || '').toLowerCase()));

  const concerns = [];
  if (priorFailedSameSignature) {
    concerns.push({ code: 'REPEATED_FAILED_ACTION', severity: 'high', message: 'Same tool/argument signature already failed; change inputs or diagnose before retrying.' });
  }
  if (isConsequential && uncertainty?.missingCriticalInfo?.length > 0) {
    concerns.push({ code: 'MISSING_CRITICAL_PRECONDITION', severity: 'high', message: `Missing info before consequential action: ${uncertainty.missingCriticalInfo.join('; ')}.` });
  }
  if (isConsequential && uncertainty?.hasContradictions) {
    concerns.push({ code: 'UNRESOLVED_CONTRADICTION', severity: 'medium', message: 'Conflicting evidence detected; verify authoritative source before mutating state.' });
  }
  if (toolName === 'write_file' && !String(args?.path || '').trim()) {
    concerns.push({ code: 'MISSING_TARGET_PATH', severity: 'high', message: 'write_file requires an explicit target path.' });
  }
  if (toolName === 'whatsapp_operation' && args?.mentionAll === true && !goal.toLowerCase().includes('all') && !goal.toLowerCase().includes('everyone')) {
    concerns.push({ code: 'UNJUSTIFIED_MENTION_ALL', severity: 'high', message: 'Using @all without explicit group-wide necessity risks unnecessary notification noise.' });
  }

  const highSeverity = concerns.some(c => c.severity === 'high');
  return {
    proceed: !highSeverity,
    isConsequential,
    concerns,
    recommendation: highSeverity ? 'rethink_or_verify' : (concerns.length > 0 ? 'verify_first' : 'proceed')
  };
}

/**
 * 4. Post-execution evidence hierarchy classifier.
 * Strictly separates PLANNED -> ATTEMPTED -> COMPLETED -> VERIFIED.
 * Never promotes an attempted or unverified mutation to VERIFIED.
 */
export function classifyOutcomeEvidence({
  hasPlan = false,
  toolResults = [],
  verificationPassed = false,
  hasMutation = false,
  hasUnresolvedError = false
} = {}) {
  const results = Array.isArray(toolResults) ? toolResults : [];
  if (results.length === 0) {
    return {
      state: hasPlan ? EVIDENCE_STATES.PLANNED : EVIDENCE_STATES.PLANNED,
      verified: false,
      confidence: hasPlan ? 0.2 : 0.1,
      reason: 'No tool execution evidence recorded yet.'
    };
  }
  if (hasUnresolvedError) {
    return {
      state: EVIDENCE_STATES.ATTEMPTED,
      verified: false,
      confidence: 0.25,
      reason: 'Execution attempted, but unresolved error(s) remain.'
    };
  }
  if (hasMutation && !verificationPassed) {
    return {
      state: EVIDENCE_STATES.COMPLETED,
      verified: false,
      confidence: 0.6,
      reason: 'Mutation executed without independent post-execution verification.'
    };
  }
  if (verificationPassed || (!hasMutation && results.length > 0)) {
    return {
      state: EVIDENCE_STATES.VERIFIED,
      verified: true,
      confidence: 0.92,
      reason: verificationPassed ? 'Outcome confirmed by post-execution verification.' : 'Read-only evidence gathered without unresolved errors.'
    };
  }
  return {
    state: EVIDENCE_STATES.ATTEMPTED,
    verified: false,
    confidence: 0.4,
    reason: 'Insufficient verification evidence.'
  };
}

/**
 * 5. Alternative Evaluator.
 * Activates ONLY when >=2 genuinely viable approaches are provided; otherwise
 * skips comparative overhead for single-path tasks.
 */
export function evaluateAlternatives({
  candidates = [],
  precisionSensitive = false,
  budgetSensitive = false
} = {}) {
  const list = Array.isArray(candidates) ? candidates.filter(c => c && typeof c === 'object' && c.id) : [];
  if (list.length < 2) {
    return {
      triggered: false,
      selected: list[0] || null,
      ranked: list,
      reason: list.length === 1 ? 'single_viable_approach' : 'no_candidates'
    };
  }

  const weights = {
    effectiveness: 0.35,
    safety: precisionSensitive ? 0.3 : 0.2,
    reversibility: 0.15,
    costEfficiency: budgetSensitive ? 0.2 : 0.15,
    simplicity: 0.15
  };
  const totalW = Object.values(weights).reduce((a, b) => a + b, 0);

  const ranked = list.map(c => {
    const score = (
      (Number(c.effectiveness ?? 0.6) * weights.effectiveness) +
      (Number(c.safety ?? 0.7) * weights.safety) +
      (Number(c.reversibility ?? 0.6) * weights.reversibility) +
      (Number(c.costEfficiency ?? 0.6) * weights.costEfficiency) +
      (Number(c.simplicity ?? 0.6) * weights.simplicity)
    ) / totalW;
    return {
      ...c,
      compositeScore: Number(score.toFixed(3))
    };
  }).sort((a, b) => b.compositeScore - a.compositeScore);

  const margin = ranked[0].compositeScore - ranked[1].compositeScore;
  return {
    triggered: true,
    selected: ranked[0],
    ranked,
    margin: Number(margin.toFixed(3)),
    closeCall: margin < 0.08,
    reason: `Compared ${ranked.length} viable alternatives; "${ranked[0].id}" scored ${ranked[0].compositeScore} (margin ${margin.toFixed(3)}).`
  };
}

/**
 * 6. Uncertainty, Missing-Information, Contradiction & Assumption Detector.
 */
export function assessUncertainty({
  goal = '',
  toolResults = [],
  sourceRefs = [],
  compressedSegmentsCount = 0,
  requiredFields = []
} = {}) {
  const cleanGoal = stripGoalWrapper(goal);
  const results = Array.isArray(toolResults) ? toolResults : [];
  const missingCriticalInfo = [];
  const assumptions = [];
  const contradictions = [];

  // Detect ambiguous deictic targets with no supporting tool evidence.
  if (AMBIGUOUS_TARGET_RE.test(cleanGoal) && cleanGoal.length < 70 && results.length === 0) {
    assumptions.push('Goal references an implicit target ("it/that/this/them") without explicit identifier.');
  }

  for (const field of requiredFields) {
    if (!field?.value) {
      missingCriticalInfo.push(field?.label || String(field));
    }
  }

  // Detect contradictory outcomes for the same tool/target (e.g. ok:true then ok:false or verified:false).
  const byTool = new Map();
  for (const entry of results) {
    const key = String(entry?.tool || '');
    if (!key) continue;
    const failed = Boolean(entry?.result?.ok === false || entry?.result?.error || entry?.result?.verified === false);
    const prev = byTool.get(key);
    if (prev !== undefined && prev !== failed) {
      contradictions.push({ tool: key, detail: `Conflicting outcomes observed for "${key}" across execution steps.` });
    }
    byTool.set(key, failed);
  }

  // Detect when summaries/compression might hide needed detail for high-precision queries.
  const needsSourceDetail = compressedSegmentsCount > 0
    && PRECISION_SENSITIVE_RE.test(cleanGoal)
    && sourceRefs.length > 0;

  let confidence = 0.85;
  confidence -= missingCriticalInfo.length * 0.25;
  confidence -= contradictions.length * 0.2;
  confidence -= assumptions.length * 0.1;
  if (needsSourceDetail) confidence -= 0.12;
  confidence = Number(Math.max(0.05, Math.min(0.98, confidence)).toFixed(2));

  let action = 'proceed';
  if (missingCriticalInfo.length > 0) action = 'ask_clarification';
  else if (needsSourceDetail) action = 'retrieve_context';
  else if (contradictions.length > 0) action = 'verify_first';

  return {
    confidence,
    missingCriticalInfo,
    assumptions,
    contradictions,
    hasContradictions: contradictions.length > 0,
    needsSourceDetail,
    action,
    calibrationNote: confidence < 0.55
      ? 'Low confidence — gather missing facts, retrieve full source record, or ask user before acting.'
      : 'Adequate confidence to proceed with standard verification.'
  };
}

/**
 * 7. Failure-Driven Reconsideration & Root-Cause Taxonomy.
 * Prevents blind retries and endless rethink-plan-execute loops.
 */
export function diagnoseFailureAndAdapt({
  errorCode = '',
  errorMessage = '',
  tool = '',
  retryCount = 0,
  maxRetries = 2,
  sameRootCauseRepeats = 0
} = {}) {
  const code = String(errorCode || '').toUpperCase();
  const msg = String(errorMessage || '').toLowerCase();

  let rootCause = FAILURE_ROOT_CAUSES.UNKNOWN;
  let retryable = false;
  let guidance = 'Inspect the exact error details and adjust strategy before retrying.';

  if (/PERMISSION|UNAUTHORIZED|FORBIDDEN|OWNER_ONLY|POLICY|ACCESS_DENIED|BLOCKED/.test(code) || /permission denied|not authorized|blocked by|eacces|eperm/.test(msg)) {
    rootCause = FAILURE_ROOT_CAUSES.PERMISSION;
    retryable = false;
    guidance = 'Permission/policy boundary rejected this action. Do not retry blindly; request owner authorization or use an authorized read-only alternative.';
  } else if (/PROVIDER_TRANSIENT|TIMEOUT|RATE_LIMIT|UNREACHABLE|ECONNRESET|ETIMEDOUT|503|429/.test(code) || /timed? out|rate limit|temporarily unavailable/.test(msg)) {
    rootCause = FAILURE_ROOT_CAUSES.TRANSIENT;
    retryable = true;
    guidance = 'Transient/rate-limit failure; bounded backoff retry is appropriate.';
  } else if (/GATEWAY|WHATSAPP|NETWORK|HTTP\s+5|EXTERNAL|UPSTREAM|SOCKET/.test(code) || /not connected|not paired|socket|upstream|enotfound/.test(msg)) {
    rootCause = FAILURE_ROOT_CAUSES.EXTERNAL_SERVICE;
    retryable = retryCount < 1;
    guidance = 'External service/gateway issue; verify live service state (e.g. diagnose) before retrying.';
  } else if (/CONTEXT|TRUNCATED|AMBIGUOUS|MISSING_INFO|NOT_FOUND|ENOENT/.test(code) || /context[_ ]?length|too many tokens|no such file|not found/.test(msg)) {
    rootCause = FAILURE_ROOT_CAUSES.CONTEXT;
    retryable = false;
    guidance = 'Context gap or missing target; retrieve original L4 source record or locate the exact resource before retrying.';
  } else if (/PLAN|LOOP|STUCK|DUPLICATE|STAGNATION|DRIFT/.test(code)) {
    rootCause = FAILURE_ROOT_CAUSES.PLANNING;
    retryable = false;
    guidance = 'Planning loop detected; discard the repeated approach, verify assumptions, and pick a genuinely distinct path or escalate honestly.';
  } else if (/SYNTAX|TYPEERROR|REFERENCEERROR|INVALID_ARGS|BAD_REQUEST|VALIDATION|MODEL_PROPOSAL_INVALID/.test(code) || /syntaxerror|typeerror|unexpected token|invalid argument/.test(msg)) {
    rootCause = FAILURE_ROOT_CAUSES.IMPLEMENTATION;
    retryable = false;
    guidance = 'Implementation or argument mismatch; fix the exact root cause in inputs/code instead of repeating the call.';
  } else if (/TOOL|UNSUPPORTED|CAPABILITY/.test(code)) {
    rootCause = FAILURE_ROOT_CAUSES.TOOL;
    retryable = false;
    guidance = 'Tool mismatch or unsupported capability; select a verified compatible tool or inspect available capabilities.';
  }

  const exhausted = retryCount >= maxRetries || sameRootCauseRepeats >= 2;
  const allowRetry = retryable && !exhausted;
  const circuitBreak = exhausted && !allowRetry;

  return {
    rootCause,
    tool: String(tool || ''),
    retryable: allowRetry,
    circuitBreak,
    nextAction: circuitBreak
      ? 'stop_and_escalate'
      : allowRetry
        ? 'retry_with_backoff'
        : 'revise_strategy',
    guidance
  };
}

/**
 * 8. Context-Aware Retrieval Hints.
 * Suggests targeted Level 4 source-record retrievals when summaries may omit
 * exact details required for accurate reasoning.
 */
export function buildContextRetrievalHints({
  uncertainty = null,
  sourceRefs = [],
  query = '',
  maxHints = 3
} = {}) {
  if (!uncertainty?.needsSourceDetail || !Array.isArray(sourceRefs) || sourceRefs.length === 0) {
    return [];
  }
  const qTerms = String(query || '').toLowerCase().split(/[^a-z0-9_./-]+/).filter(t => t.length >= 3);
  return sourceRefs
    .map(ref => {
      const hay = `${ref.label || ''} ${ref.category || ''}`.toLowerCase();
      let score = ref.category === 'tool_output' ? 2 : 1;
      for (const t of qTerms) if (hay.includes(t)) score += 1;
      return { ...ref, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, maxHints)
    .map(ref => ({
      id: ref.id,
      category: ref.category,
      chars: ref.chars,
      reason: `High-precision reasoning may require full unmodified content for ${ref.label || ref.category}.`
    }));
}

/**
 * 9. Post-Task Learning Validation Gate.
 * Prevents unverified hypotheses or unapproved self-edits from polluting
 * reusable skills/quick-actions or altering protected behavior.
 */
export function validateLessonCandidate({
  evidenceState = EVIDENCE_STATES.ATTEMPTED,
  verificationPassed = false,
  touchesProtectedPolicy = false,
  touchesWorkingCodeAutonomously = false,
  summary = ''
} = {}) {
  if (touchesProtectedPolicy) {
    return {
      accepted: false,
      reason: 'protected_policy_modification_forbidden',
      requiresOwnerApproval: true
    };
  }
  if (touchesWorkingCodeAutonomously) {
    return {
      accepted: false,
      reason: 'autonomous_working_code_edit_requires_approval',
      requiresOwnerApproval: true
    };
  }
  if (evidenceState !== EVIDENCE_STATES.VERIFIED || !verificationPassed) {
    return {
      accepted: false,
      reason: 'unverified_outcome_cannot_be_promoted_to_reusable_knowledge',
      requiresOwnerApproval: false
    };
  }
  if (!String(summary || '').trim()) {
    return {
      accepted: false,
      reason: 'empty_lesson_summary',
      requiresOwnerApproval: false
    };
  }
  return {
    accepted: true,
    reason: 'verified_evidence_validated',
    requiresOwnerApproval: false
  };
}

/**
 * 10. Reasoning Efficiency Evaluator.
 */
export function evaluateReasoningEfficiency({
  steps = 0,
  effortHistory = [],
  verified = false,
  failed = false,
  tokensSavedByContext = 0,
  totalTokens = 0,
  reasoningTokens = 0,
  latencyMs = 0
} = {}) {
  const list = Array.isArray(effortHistory) ? effortHistory : [];
  const highCount = list.filter(e => e === 'high' || e === 'deep' || e === 'maximum' || e === 'max').length;
  const lowCount = list.filter(e => e === 'low' || e === 'minimal').length;
  const overThinking = Boolean(steps <= 1 && highCount >= 1 && !failed);
  const underThinking = Boolean(failed && highCount === 0 && steps >= 2);
  return {
    steps,
    highEffortCalls: highCount,
    lowEffortCalls: lowCount,
    verified: Boolean(verified),
    failed: Boolean(failed),
    overThinking,
    underThinking,
    tokensSavedByContext: Math.max(0, Number(tokensSavedByContext) || 0),
    totalTokens: Math.max(0, Number(totalTokens) || 0),
    reasoningTokens: Math.max(0, Number(reasoningTokens) || 0),
    latencyMs: Math.max(0, Number(latencyMs) || 0),
    recommendation: underThinking
      ? 'Escalate reasoning effort earlier on recurring failures.'
      : overThinking
        ? 'Downgrade reasoning effort for single-step routine tasks.'
        : 'Reasoning effort aligned with task complexity.'
  };
}
