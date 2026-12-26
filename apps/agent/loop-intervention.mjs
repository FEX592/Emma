import { createHash } from 'node:crypto';
import { redact } from '../server/lib/security.mjs';
import { summarizeExecutionPlan, getActiveExecutionStep } from './task-plan.mjs';
import { summarizeTodoList, getActiveTodoFocus } from './todo.mjs';

export const TASK_STATES = Object.freeze({
  RUNNING: 'running',
  REASONING_INTERVENTION: 'reasoning_intervention',
  RECOVERING: 'recovering',
  WAITING_EXTERNAL_DEPENDENCY: 'waiting_external_dependency',
  AWAITING_USER_INPUT: 'awaiting_user_input',
  PAUSED_BY_USER: 'paused_by_user',
  COMPLETED: 'completed',
  FAILED: 'failed'
});

export const VALID_TASK_STATES = new Set(Object.values(TASK_STATES));

export const DEFAULT_LOOP_INTERVENTION_POLICY = Object.freeze({
  maxInterventionRounds: 3,
  maxRepeatedConclusions: 3,
  maxEquivalentApproachRepeats: 3,
  maxStagnantOutcomeSteps: 5,
  maxApproachFailuresBeforePivot: 3,
  adaptivePressureThreshold: 5,
  maxOrchestratorBounces: 3,
  planSimilarityThreshold: 0.78
});

export const LOOP_CAUSES = Object.freeze({
  REPEATED_TOOL_ERROR: 'repeated_tool_error',
  STATIC_NO_PROGRESS: 'static_no_progress',
  MISSING_OR_TRUNCATED_CONTEXT: 'missing_or_truncated_context',
  ORCHESTRATOR_BOUNCE: 'orchestrator_bounce',
  REPEATED_PLAN_OR_CONCLUSION: 'repeated_plan_or_conclusion',
  PERMISSION_OR_CAPABILITY_BLOCKED: 'permission_or_capability_blocked',
  MALFORMED_TOOL_CALL: 'malformed_tool_call',
  INVALID_TOOL_ARGUMENTS: 'invalid_tool_arguments'
});

const COSMETIC_LOOP_KEYS = new Set([
  'timeout', 'timeoutms', 'timeout_ms', 'retry', 'retries', 'attempt',
  'requestid', 'request_id', 'traceid', 'trace_id', 'ts', 'timestamp', 'nonce'
]);

const DIAGNOSTIC_TOOLS = new Set([
  'diagnose', 'read_file', 'list_files', 'search_memory', 'search_episodes', 'manage_tasks'
]);

const CONTEXT_RESTORATION_TOOLS = new Set([
  'read_file', 'list_files', 'search_memory', 'search_episodes', 'manage_tasks', 'load_skill'
]);

const TODO_META_ACTIONS = new Set([
  'todo_list', 'todo_set', 'todo_add', 'todo_update', 'todo_remove', 'todo_clear',
  'plan_get', 'plan_set', 'plan_update'
]);

const PLAN_STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'for', 'and', 'or', 'of', 'in', 'on', 'with', 'using', 'via',
  'step', 'first', 'then', 'next', 'finally', 'check', 'verify', 'make', 'sure', 'try', 'do'
]);

function stableJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
}

function normalizeTextFingerprint(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\b\d+\b/g, '#')
    .replace(/[^a-z0-9\s#<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tryParseJsonLoose(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
}

export function deriveTaskState(task = {}) {
  const status = String(task?.status || '').trim().toLowerCase();
  const explicit = String(task?.taskState || task?.task_state || '').trim().toLowerCase();

  if (status === 'completed') return TASK_STATES.COMPLETED;
  if (status === 'failed' || status === 'cancelled') return TASK_STATES.FAILED;
  if (status === 'reasoning_intervention') return TASK_STATES.REASONING_INTERVENTION;
  if (status === 'recovering') return TASK_STATES.RECOVERING;
  if (status === 'running') {
    if (explicit === TASK_STATES.RECOVERING || explicit === TASK_STATES.REASONING_INTERVENTION) {
      return explicit;
    }
    return TASK_STATES.RUNNING;
  }

  if (status === 'paused') {
    if (explicit && [
      TASK_STATES.WAITING_EXTERNAL_DEPENDENCY,
      TASK_STATES.AWAITING_USER_INPUT,
      TASK_STATES.PAUSED_BY_USER
    ].includes(explicit)) {
      return explicit;
    }
    let cp = task?.checkpoint || null;
    if (!cp && typeof task?.checkpointJson === 'string') {
      try { cp = JSON.parse(task.checkpointJson); } catch { cp = null; }
    }
    const phase = String(cp?.pausedAtPhase || '').toLowerCase();
    const metaReason = String(cp?.pauseMeta?.reason || '').toLowerCase();
    const pauseReason = String(task?.pauseReason || task?.pause_reason || '').toLowerCase();
    const combined = `${phase} ${metaReason} ${pauseReason}`;

    if (phase === 'cooperative_pause' || phase === 'forced' || phase === 'queued' || /user_requested_pause|paused via task manager|paused by user|requested pause/.test(combined)) {
      return TASK_STATES.PAUSED_BY_USER;
    }
    if (phase === 'dependency_wait' || /rate_limited|dependency_unavailable|external_wait|provider_interruption|service unavailable|econnrefused|etimedout/.test(combined)) {
      return TASK_STATES.WAITING_EXTERNAL_DEPENDENCY;
    }
    return TASK_STATES.AWAITING_USER_INPUT;
  }

  if (explicit && VALID_TASK_STATES.has(explicit)) return explicit;
  return TASK_STATES.RUNNING;
}

export function normalizeCommandForApproach(cmdOrCode) {
  return String(cmdOrCode || '')
    .split('\n')
    .map(line => line.replace(/#.*$/, '').trim())
    .filter(Boolean)
    .join(' && ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
}

export function stripCosmeticArgs(toolName, rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const cleaned = {};
  for (const [key, val] of Object.entries(rawArgs)) {
    if (COSMETIC_LOOP_KEYS.has(key.toLowerCase())) continue;
    cleaned[key] = val;
  }
  if (toolName === 'run_command' && cleaned.command !== undefined) {
    cleaned.command = normalizeCommandForApproach(cleaned.command);
  } else if (toolName === 'run_python' && cleaned.code !== undefined) {
    cleaned.code = normalizeCommandForApproach(cleaned.code);
  }
  return cleaned;
}

export function computeSemanticSignature(toolName, args) {
  return `${String(toolName || '').trim()}:${stableJson(stripCosmeticArgs(toolName, args))}`;
}

/**
 * Extracts a coarse-grained "approach key" representing the strategy + target/command root,
 * so minor parameter tweaks to the same failing action don't masquerade as a brand new strategy.
 */
export function extractCoreApproachFingerprint(toolName, rawArgs = {}) {
  const tool = String(toolName || '').trim().toLowerCase();
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  if (tool === 'run_command') {
    const rawCmd = Array.isArray(args.argv) && args.argv.length ? args.argv.join(' ') : (args.command || '');
    const norm = normalizeCommandForApproach(rawCmd);
    const headTokens = norm.split(/\s+/).slice(0, 3).join(' ');
    const fullHash = createHash('sha256').update(norm).digest('hex').slice(0, 10);
    return {
      coreKey: `run_command:${headTokens.toLowerCase()}`,
      exactCommandHash: fullHash,
      summary: `run_command("${norm.slice(0, 90)}")`
    };
  }
  if (tool === 'run_python') {
    const norm = normalizeCommandForApproach(args.code || '');
    const firstLine = (norm.split(/[;\n]/)[0] || '').slice(0, 60);
    return {
      coreKey: `run_python:${createHash('sha256').update(firstLine).digest('hex').slice(0, 12)}`,
      exactCommandHash: createHash('sha256').update(norm).digest('hex').slice(0, 10),
      summary: `run_python("${firstLine.slice(0, 80)}")`
    };
  }
  if (tool === 'whatsapp_operation') {
    const op = String(args.operation || '').trim().toLowerCase();
    const target = String(args.jid || args.chatId || args.recipient || '').trim().toLowerCase();
    return {
      coreKey: `whatsapp_operation:${op}:${target || 'current'}`,
      summary: `whatsapp_operation(${op}${target ? ` -> ${target}` : ''})`
    };
  }
  if (tool === 'manage_whatsapp_modules') {
    const act = String(args.action || '').trim().toLowerCase();
    const modTarget = String(args.id || args.name || 'none').trim().toLowerCase();
    return {
      coreKey: `manage_whatsapp_modules:${act}:${modTarget}`,
      summary: `manage_whatsapp_modules(${act}${modTarget !== 'none' ? `:${modTarget}` : ''})`
    };
  }
  if (tool === 'quick_action') {
    const act = String(args.action || '').trim().toLowerCase();
    const target = String(args.command || args.slug || args.name || args.target || 'none').trim().toLowerCase();
    return {
      coreKey: `quick_action:${act}:${target}`,
      summary: `quick_action(${act}${target !== 'none' ? `:${target}` : ''})`
    };
  }
  if (tool === 'read_file' || tool === 'write_file') {
    const path = String(args.path || args.file || '').trim().toLowerCase();
    return {
      coreKey: `${tool}:${path}`,
      summary: `${tool}(${path || 'unknown'})`
    };
  }
  if (tool === 'list_files') {
    const path = String(args.path || '.').trim().toLowerCase();
    return {
      coreKey: `list_files:${path}`,
      summary: `list_files(${path})`
    };
  }
  if (tool === 'manage_tasks') {
    const act = String(args.action || '').trim().toLowerCase();
    const id = String(args.taskId || args.id || '').trim().toLowerCase();
    return {
      coreKey: `manage_tasks:${act}:${id || 'none'}`,
      summary: `manage_tasks(${act})`
    };
  }
  return {
    coreKey: `${tool}:${createHash('sha256').update(stableJson(stripCosmeticArgs(tool, args))).digest('hex').slice(0, 12)}`,
    summary: `${tool}(${stableJson(args).slice(0, 80)})`
  };
}

/**
 * Computes a canonical + token-level semantic profile for an execution plan so cosmetically
 * reworded plans targeting the same tools/actions are detected as substantially unchanged.
 */
export function computePlanSemanticProfile(steps = []) {
  const list = Array.isArray(steps) ? steps : [];
  const tokenSet = new Set();
  const normalizedSteps = [];

  for (const item of list) {
    const isObj = item && typeof item === 'object';
    const rawDesc = isObj
      ? [item.title, item.description, item.step, item.tool, item.action, item.target].filter(Boolean).join(' ')
      : String(item || '');
    const tokens = normalizeTextFingerprint(rawDesc)
      .split(/\s+/)
      .filter(tok => tok && !PLAN_STOP_WORDS.has(tok) && tok.length >= 2);
    for (const tok of tokens) tokenSet.add(tok);
    const stepTokens = [...new Set(tokens)].sort().join(' ');
    if (stepTokens) normalizedSteps.push(stepTokens);
  }

  const semanticKey = normalizedSteps.join(' | ');
  const semanticHash = createHash('sha256').update(semanticKey).digest('hex');
  return {
    stepCount: list.length,
    tokens: [...tokenSet],
    normalizedSteps,
    semanticKey,
    semanticHash
  };
}

export function comparePlansSimilarity(planA = [], planB = []) {
  const profA = computePlanSemanticProfile(planA);
  const profB = computePlanSemanticProfile(planB);
  if (profA.stepCount === 0 || profB.stepCount === 0) {
    return { similarity: 0, exactSemanticMatch: false, isSubstantiallyUnchanged: false };
  }
  if (profA.semanticHash === profB.semanticHash) {
    return { similarity: 1, exactSemanticMatch: true, isSubstantiallyUnchanged: true };
  }
  const setA = new Set(profA.tokens);
  const setB = new Set(profB.tokens);
  if (setA.size === 0 || setB.size === 0) {
    return { similarity: 0, exactSemanticMatch: false, isSubstantiallyUnchanged: false };
  }
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  const countDelta = Math.abs(profA.stepCount - profB.stepCount);
  const stepAlignmentPenalty = countDelta > 1 ? 0.12 : 0;
  const similarity = Math.max(0, Number((jaccard - stepAlignmentPenalty).toFixed(3)));
  return {
    similarity,
    exactSemanticMatch: false,
    isSubstantiallyUnchanged: similarity >= DEFAULT_LOOP_INTERVENTION_POLICY.planSimilarityThreshold
  };
}

/**
 * Determines whether two sequential invocations of the same core tool represent legitimate
 * iterative exploration/work (e.g. paginated slices of a large file, different paths/queries,
 * post-edit re-tests) rather than an unproductive loop.
 */
export function isLegitimateIterativeStep({
  tool = '',
  currentArgs = {},
  previousArgs = {},
  outcomeChanged = true,
  editEpochChanged = false
} = {}) {
  const t = String(tool || '').trim().toLowerCase();
  const cur = currentArgs && typeof currentArgs === 'object' ? currentArgs : {};
  const prev = previousArgs && typeof previousArgs === 'object' ? previousArgs : {};

  if (t === 'read_file') {
    if (String(cur.path || '') !== String(prev.path || '')) return true;
    const curStart = Number(cur.startLine);
    const prevStart = Number(prev.startLine);
    const curEnd = Number(cur.endLine);
    const prevEnd = Number(prev.endLine);
    if ((Number.isFinite(curStart) || Number.isFinite(curEnd)) && (curStart !== prevStart || curEnd !== prevEnd)) {
      return outcomeChanged;
    }
    return false;
  }

  if (t === 'list_files' || t === 'search_memory' || t === 'search_episodes') {
    if (stableJson(stripCosmeticArgs(t, cur)) !== stableJson(stripCosmeticArgs(t, prev))) {
      return true;
    }
    return false;
  }

  if ((t === 'run_command' || t === 'run_python') && editEpochChanged) {
    return true;
  }

  return outcomeChanged;
}

export function diagnoseLoopCause({
  triggerCode = 'AGENT_LOOP_STUCK',
  indicator = 'loop_detected',
  triggerMessage = '',
  tracker = null,
  toolResults = []
} = {}) {
  const ind = String(indicator || '').toLowerCase();
  const msg = String(triggerMessage || '').toLowerCase();
  const combined = `${triggerCode} ${ind} ${msg}`.toLowerCase();

  if (ind.includes('malformed_tool_call') || /model_response_invalid|malformed json|non-object tool input|invalid or non-tool entry/.test(combined)) {
    return LOOP_CAUSES.MALFORMED_TOOL_CALL;
  }
  if (ind.includes('invalid_tool_arguments') || /unexpected argument|unexpected_arguments|model_proposal_invalid/.test(combined)) {
    return LOOP_CAUSES.INVALID_TOOL_ARGUMENTS;
  }
  if (ind.includes('orchestrator_') || ind.includes('proposal_repair') || ind.includes('verification_bounce')) {
    return LOOP_CAUSES.ORCHESTRATOR_BOUNCE;
  }
  if (ind.includes('conclusion') || ind.includes('plan') || /repeatedly submitted plans|semantically unchanged plan/.test(msg)) {
    return LOOP_CAUSES.REPEATED_PLAN_OR_CONCLUSION;
  }
  if (/access_denied|permission|blocked|capability_unsupported|rethink/.test(combined)) {
    return LOOP_CAUSES.PERMISSION_OR_CAPABILITY_BLOCKED;
  }
  const hasMalformedHistory = (tracker?.failedApproaches || []).some(f => /MODEL_RESPONSE_INVALID|UNEXPECTED_ARGUMENTS/i.test(String(f.lastErrorCode || '')));
  if (hasMalformedHistory) {
    return LOOP_CAUSES.MALFORMED_TOOL_CALL;
  }
  const hasSchemaHistory = (tracker?.failedApproaches || []).some(f => /MODEL_PROPOSAL_INVALID|INPUT_INVALID/i.test(String(f.lastErrorCode || '')));
  if (hasSchemaHistory) {
    return LOOP_CAUSES.INVALID_TOOL_ARGUMENTS;
  }
  const hasTruncatedReads = (tracker?.contextEvictionSignals > 0)
    || (Array.isArray(toolResults) && toolResults.some(r => r?.result?.truncated === true && r?.tool === 'read_file'));
  const repeatedSameReadOrMissingArg = /missing|required|truncated|not found|requires id|requires path|exact section/.test(msg)
    || (tracker?.failedApproaches || []).some(f => /WORKSPACE_PATH_INVALID/i.test(String(f.lastErrorCode || '')));
  if (hasTruncatedReads || repeatedSameReadOrMissingArg) {
    return LOOP_CAUSES.MISSING_OR_TRUNCATED_CONTEXT;
  }
  if (ind.includes('static_repeated_outcome') || ind.includes('no_state_change') || ind.includes('zero_measurable_progress')) {
    return LOOP_CAUSES.STATIC_NO_PROGRESS;
  }
  return LOOP_CAUSES.REPEATED_TOOL_ERROR;
}

export class AdaptiveLoopTracker {
  constructor(policy = {}) {
    this.policy = { ...DEFAULT_LOOP_INTERVENTION_POLICY, ...(policy && typeof policy === 'object' ? policy : {}) };
    this.failedApproaches = []; // persisted across interventions unless unlocked by new evidence
    this.failedApproachMap = new Map(); // coreKey -> entry
    this.blockedToolCategories = new Map(); // `${tool}:${reason}` -> count
    this.stagnantCoreKeys = new Set(); // coreKeys that repeatedly yielded identical static output without progress
    this.conclusionHistory = []; // { fingerprint, type, intent, toolResultsCount, step }
    this.conclusionCounts = new Map(); // `${fingerprint}:${toolResultsCount}` -> count
    this.outcomeHistory = []; // { tool, coreKey, sig, args, outcomeHash, ok, outcomeChanged, step }
    this.stagnantOutcomeSteps = 0;
    this.interventionHistory = []; // rounds attempted
    this.recoveryAttempts = []; // { round, proposalType, strategySummary, differenceType, rootCause, verificationPlan, outcome, at }
    this.achievedWork = []; // succinct verified wins captured before/during intervention
    this.orchestratorEvents = []; // { stage, signature, reason, step, at }
    this.orchestratorCounts = new Map(); // `${stage}:${signature}` -> count
    this.planSemanticHistory = []; // { exactHash, semanticHash, stepCount, step }
    this.rejectedPlanHashes = new Set();
    this.contextEvictionSignals = 0;
    this.newEvidenceEpoch = 0;
    this.lastEvidenceAtStep = 0;
  }

  static hydrate(checkpointOrState, policy = {}) {
    const tracker = new AdaptiveLoopTracker(policy);
    if (!checkpointOrState || typeof checkpointOrState !== 'object') return tracker;
    const state = checkpointOrState.adaptiveLoopState && typeof checkpointOrState.adaptiveLoopState === 'object'
      ? checkpointOrState.adaptiveLoopState
      : checkpointOrState;

    const rawFailed = Array.isArray(state.failedApproaches) ? state.failedApproaches : [];
    for (const item of rawFailed) {
      if (!item || !item.coreKey) continue;
      const entry = {
        tool: item.tool || 'unknown',
        coreKey: String(item.coreKey),
        summary: String(item.summary || item.coreKey),
        signatures: new Set(Array.isArray(item.signatures) ? item.signatures : []),
        count: Math.max(1, Number(item.count || 1)),
        failuresSinceNewEvidence: Number.isFinite(item.failuresSinceNewEvidence)
          ? Number(item.failuresSinceNewEvidence)
          : (item.unlockedByNewEvidence || item.hasNewEvidenceSinceFailure ? 0 : Math.max(1, Number(item.count || 1))),
        lastErrorCode: String(item.lastErrorCode || 'TOOL_FAILED'),
        lastErrorMessage: String(item.lastErrorMessage || ''),
        firstStep: Number(item.firstStep || 0),
        lastStep: Number(item.lastStep || 0),
        evidenceEpochAtFailure: Number(item.evidenceEpochAtFailure || 0),
        hasNewEvidenceSinceFailure: Boolean(item.hasNewEvidenceSinceFailure ?? item.unlockedByNewEvidence),
        lastAt: item.lastAt || new Date().toISOString()
      };
      tracker.failedApproachMap.set(entry.coreKey, entry);
      tracker.failedApproaches.push(entry);
    }

    if (Array.isArray(state.stagnantCoreKeys)) {
      for (const k of state.stagnantCoreKeys) {
        if (typeof k === 'string' && k) tracker.stagnantCoreKeys.add(k);
      }
    }
    if (Array.isArray(state.blockedToolCategories)) {
      for (const [k, v] of state.blockedToolCategories) {
        if (k && Number.isFinite(v)) tracker.blockedToolCategories.set(k, v);
      }
    } else if (state.blockedToolCategories && typeof state.blockedToolCategories === 'object') {
      for (const [k, v] of Object.entries(state.blockedToolCategories)) {
        if (k && Number.isFinite(v)) tracker.blockedToolCategories.set(k, v);
      }
    }
    if (Array.isArray(state.conclusionHistory)) {
      tracker.conclusionHistory = state.conclusionHistory.slice(-40);
    }
    if (state.conclusionCounts && typeof state.conclusionCounts === 'object') {
      const entries = Array.isArray(state.conclusionCounts) ? state.conclusionCounts : Object.entries(state.conclusionCounts);
      for (const [k, v] of entries) {
        if (k && Number.isFinite(v)) tracker.conclusionCounts.set(k, v);
      }
    }
    if (Array.isArray(state.achievedWork)) {
      tracker.achievedWork = state.achievedWork.slice(-25);
    }
    const rawInterventions = Array.isArray(state.interventionHistory)
      ? state.interventionHistory
      : (Array.isArray(checkpointOrState.recoveryHistory) ? checkpointOrState.recoveryHistory : []);
    tracker.interventionHistory = rawInterventions.slice(-20);

    if (Array.isArray(state.orchestratorEvents)) {
      tracker.orchestratorEvents = state.orchestratorEvents.slice(-25);
    }
    if (state.orchestratorCounts && typeof state.orchestratorCounts === 'object') {
      const entries = Array.isArray(state.orchestratorCounts) ? state.orchestratorCounts : Object.entries(state.orchestratorCounts);
      for (const [k, v] of entries) {
        if (k && Number.isFinite(v)) tracker.orchestratorCounts.set(k, v);
      }
    }
    if (Array.isArray(state.planSemanticHistory)) {
      tracker.planSemanticHistory = state.planSemanticHistory.slice(-15);
    }
    if (Array.isArray(state.rejectedPlanHashes)) {
      for (const h of state.rejectedPlanHashes) {
        if (typeof h === 'string' && h) tracker.rejectedPlanHashes.add(h);
      }
    }
    tracker.contextEvictionSignals = Number(state.contextEvictionSignals || 0);
    tracker.newEvidenceEpoch = Number(state.newEvidenceEpoch || 0);
    tracker.lastEvidenceAtStep = Number(state.lastEvidenceAtStep || 0);
    tracker.stagnantOutcomeSteps = Number(state.stagnantOutcomeSteps || 0);
    return tracker;
  }

  serialize() {
    return {
      failedApproaches: this.failedApproaches.slice(-20).map(item => ({
        tool: item.tool,
        coreKey: item.coreKey,
        summary: item.summary,
        signatures: [...item.signatures].slice(-12),
        count: item.count,
        failuresSinceNewEvidence: item.failuresSinceNewEvidence,
        lastErrorCode: item.lastErrorCode,
        lastErrorMessage: item.lastErrorMessage,
        firstStep: item.firstStep,
        lastStep: item.lastStep,
        evidenceEpochAtFailure: item.evidenceEpochAtFailure,
        hasNewEvidenceSinceFailure: Boolean(item.hasNewEvidenceSinceFailure),
        lastAt: item.lastAt
      })),
      stagnantCoreKeys: [...this.stagnantCoreKeys].slice(-20),
      blockedToolCategories: [...this.blockedToolCategories.entries()].slice(-30),
      conclusionHistory: this.conclusionHistory.slice(-20),
      conclusionCounts: [...this.conclusionCounts.entries()].slice(-20),
      achievedWork: this.achievedWork.slice(-20),
      interventionHistory: this.interventionHistory.slice(-15),
      orchestratorEvents: this.orchestratorEvents.slice(-15),
      orchestratorCounts: [...this.orchestratorCounts.entries()].slice(-20),
      planSemanticHistory: this.planSemanticHistory.slice(-10),
      rejectedPlanHashes: [...this.rejectedPlanHashes].slice(-20),
      contextEvictionSignals: this.contextEvictionSignals,
      newEvidenceEpoch: this.newEvidenceEpoch,
      lastEvidenceAtStep: this.lastEvidenceAtStep,
      stagnantOutcomeSteps: this.stagnantOutcomeSteps
    };
  }

  recordReasoningConclusion({ type = 'thought', intent = '', text = '', planHash = '', toolResultsCount = 0, step = 0 } = {}) {
    const rawBasis = [intent, text, planHash].filter(Boolean).join(' | ');
    const fp = normalizeTextFingerprint(rawBasis);
    if (!fp || fp.length < 4) {
      return { repeatedCount: 0, tripped: false };
    }
    const evidenceKey = `${type}:${fp}:tr=${Number(toolResultsCount) || 0}`;
    const nextCount = (this.conclusionCounts.get(evidenceKey) || 0) + 1;
    this.conclusionCounts.set(evidenceKey, nextCount);
    this.conclusionHistory.push({
      key: evidenceKey,
      fingerprint: fp.slice(0, 160),
      type,
      intent: String(intent || '').slice(0, 140),
      toolResultsCount: Number(toolResultsCount) || 0,
      step: Number(step) || 0
    });
    if (this.conclusionHistory.length > 40) this.conclusionHistory.shift();

    return {
      repeatedCount: nextCount,
      tripped: nextCount >= this.policy.maxRepeatedConclusions,
      fingerprint: fp.slice(0, 120)
    };
  }

  recordSubmittedPlan(steps = [], { exactHash = '', step = 0, rejected = false } = {}) {
    const profile = computePlanSemanticProfile(steps);
    let maxSimilarity = 0;
    let matchedPrevious = null;
    for (const prev of this.planSemanticHistory.slice(-6)) {
      if (exactHash && prev.exactHash && exactHash === prev.exactHash) {
        maxSimilarity = 1;
        matchedPrevious = prev;
        break;
      }
      if (prev.semanticHash === profile.semanticHash) {
        maxSimilarity = 1;
        matchedPrevious = prev;
        break;
      }
      const setA = new Set(profile.tokens);
      const setB = new Set(prev.tokens || []);
      let inter = 0;
      for (const t of setA) if (setB.has(t)) inter += 1;
      const union = setA.size + setB.size - inter;
      const score = union > 0 ? inter / union : 0;
      if (score > maxSimilarity) {
        maxSimilarity = score;
        matchedPrevious = prev;
      }
    }
    const entry = {
      exactHash: exactHash || profile.semanticHash,
      semanticHash: profile.semanticHash,
      tokens: profile.tokens.slice(0, 40),
      stepCount: profile.stepCount,
      step
    };
    this.planSemanticHistory.push(entry);
    if (this.planSemanticHistory.length > 15) this.planSemanticHistory.shift();
    if (rejected && exactHash) {
      this.rejectedPlanHashes.add(exactHash);
      this.rejectedPlanHashes.add(profile.semanticHash);
    }
    const isRejectedBefore = Boolean((exactHash && this.rejectedPlanHashes.has(exactHash)) || this.rejectedPlanHashes.has(profile.semanticHash));
    const isSubstantiallyUnchanged = isRejectedBefore || maxSimilarity >= this.policy.planSimilarityThreshold;
    return {
      profile,
      similarity: Number(maxSimilarity.toFixed(3)),
      unchanged: isSubstantiallyUnchanged,
      isSubstantiallyUnchanged,
      isRejectedBefore,
      matchedPrevious
    };
  }

  recordOrchestratorEvent(stageOrOpts = 'orchestrator', maybeOpts = {}) {
    const opts = typeof stageOrOpts === 'string'
      ? { stage: stageOrOpts, ...(maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {}) }
      : (stageOrOpts && typeof stageOrOpts === 'object' ? stageOrOpts : {});
    const { stage = 'orchestrator', signature = '', reason = '', detail = '', step = 0 } = opts;
    const rawReason = reason || detail || '';
    const cleanStage = String(stage || 'orchestrator').trim().toLowerCase();
    const cleanSig = normalizeTextFingerprint(signature || rawReason || cleanStage).slice(0, 140) || cleanStage;
    const key = `${cleanStage}:${cleanSig}`;
    const count = (this.orchestratorCounts.get(key) || 0) + 1;
    this.orchestratorCounts.set(key, count);
    this.orchestratorEvents.push({
      stage: cleanStage,
      signature: cleanSig,
      reason: redact(String(rawReason || '')).slice(0, 220),
      count,
      step: Number(step) || 0,
      at: new Date().toISOString()
    });
    if (this.orchestratorEvents.length > 30) this.orchestratorEvents.shift();

    return {
      stage: cleanStage,
      key,
      count,
      sameDetailCount: count,
      tripped: count >= this.policy.maxOrchestratorBounces
    };
  }

  /**
   * Track malformed tool calls and schema validation errors distinctly from runtime errors
   * so identical broken proposals are caught early and routed into adaptive reconsideration.
   */
  recordMalformedProposal({ tool = 'proposal', code = 'MODEL_PROPOSAL_INVALID', message = '', signature = '', step = 0 } = {}) {
    const cleanTool = String(tool || 'proposal').trim() || 'proposal';
    const cleanCode = String(code || 'MODEL_PROPOSAL_INVALID').trim().toUpperCase();
    const cleanMsg = redact(String(message || '')).slice(0, 220);
    const sig = signature || `${cleanCode}:${cleanTool}:${normalizeTextFingerprint(cleanMsg).slice(0, 120)}`;
    const stage = cleanCode === 'MODEL_RESPONSE_INVALID' ? 'malformed_tool_call' : 'invalid_tool_arguments';
    const stats = this.recordOrchestratorEvent(stage, {
      signature: sig,
      reason: cleanMsg || cleanCode,
      step
    });
    const entry = this.recordFailedApproach({
      tool: cleanTool,
      args: {},
      signature: sig,
      errorCode: cleanCode,
      message: cleanMsg || cleanCode,
      step
    });
    if (entry) entry.errorOrigin = 'model';
    return {
      ...stats,
      errorOrigin: 'model',
      isRepeatedMalformed: stats.sameDetailCount >= 2,
      shouldReconsiderRoute: stats.sameDetailCount >= 2 || cleanCode === 'CAPABILITY_UNSUPPORTED',
      failedEntry: entry
    };
  }

  recordContextEvictionSignal({ tool = '', argHint = '', step = 0 } = {}) {
    this.contextEvictionSignals += 1;
    return {
      count: this.contextEvictionSignals,
      tool,
      argHint,
      step
    };
  }

  markNewEvidenceDiscovered({ tool = '', summary = '', step = 0 } = {}) {
    this.newEvidenceEpoch += 1;
    this.lastEvidenceAtStep = Number(step) || this.lastEvidenceAtStep;
    this.stagnantOutcomeSteps = 0;
    this.stagnantCoreKeys.clear();
    for (const entry of this.failedApproachMap.values()) {
      entry.hasNewEvidenceSinceFailure = true;
      entry.failuresSinceNewEvidence = 0;
    }
    if (summary) {
      this.achievedWork.push(`${tool ? `${tool}: ` : ''}${redact(String(summary)).slice(0, 160)}`);
      if (this.achievedWork.length > 25) this.achievedWork.shift();
    }
  }

  recordToolOutcome({ tool = '', args = {}, outcomeHash = '', ok = true, errorCode = null, errorMessage = '', hadSubstantiveProgress = false, editEpochChanged = false, cached = false, step = 0 } = {}) {
    const { coreKey, summary } = extractCoreApproachFingerprint(tool, args);
    const sig = computeSemanticSignature(tool, args);
    const prevSame = this.outcomeHistory.filter(o => o.coreKey === coreKey).slice(-1)[0] || null;
    const outcomeChanged = !prevSame || prevSame.outcomeHash !== outcomeHash;

    if (cached && !outcomeChanged && tool === 'read_file') {
      this.recordContextEvictionSignal({ tool, argHint: summary, step });
    }

    const legitimateIterative = ok && prevSame && isLegitimateIterativeStep({
      tool,
      currentArgs: args,
      previousArgs: prevSame.args,
      outcomeChanged,
      editEpochChanged
    });

    this.outcomeHistory.push({ tool, coreKey, sig, args, outcomeHash, ok, outcomeChanged, legitimateIterative, step });
    if (this.outcomeHistory.length > 60) this.outcomeHistory.shift();

    if (ok && hadSubstantiveProgress) {
      this.markNewEvidenceDiscovered({
        tool,
        summary,
        step
      });
    } else if (!ok || errorCode) {
      this.recordFailedApproach({
        tool,
        args,
        signature: sig,
        errorCode: errorCode || 'TOOL_FAILED',
        message: errorMessage,
        step
      });
      this.stagnantOutcomeSteps += 1;
    } else if (!outcomeChanged && !legitimateIterative) {
      this.stagnantOutcomeSteps += 1;
    } else {
      // Novel read/inspection observation counts as new evidence
      this.markNewEvidenceDiscovered({
        tool,
        summary: `${tool} returned new observation`,
        step
      });
    }

    const adaptiveIndicators = this.computeAdaptiveIndicators({ sig, coreKey });
    return {
      coreKey,
      outcomeChanged,
      legitimateIterative,
      adaptiveIndicators
    };
  }

  recordBlockedApproach({ tool = '', args = {}, signature = '', code = 'ACTION_RETHINK_BLOCKED', reason = '', message = '', step = 0 } = {}) {
    const toolKey = String(tool || '').trim().toLowerCase();
    const catKey = `${toolKey}:${String(code || 'ACTION_RETHINK_BLOCKED').trim().toUpperCase()}`;
    const reasonKey = reason ? `${catKey}:${String(reason).trim().toLowerCase()}` : catKey;
    this.blockedToolCategories.set(catKey, (this.blockedToolCategories.get(catKey) || 0) + 1);
    if (reasonKey !== catKey) {
      this.blockedToolCategories.set(reasonKey, (this.blockedToolCategories.get(reasonKey) || 0) + 1);
    }
    return this.recordFailedApproach({
      tool,
      args,
      signature,
      errorCode: code || 'ACTION_RETHINK_BLOCKED',
      message: message || reason || 'Action blocked by pre-action policy.',
      step
    });
  }

  recordFailedApproach({ tool = '', args = {}, signature = '', errorCode = 'TOOL_FAILED', message = '', step = 0 } = {}) {
    const sig = signature || computeSemanticSignature(tool, args);
    const { coreKey, summary } = extractCoreApproachFingerprint(tool, args);
    const existing = this.failedApproachMap.get(coreKey);
    const at = new Date().toISOString();
    const cleanErr = redact(String(message || '')).slice(0, 220);

    if (existing) {
      existing.count += 1;
      existing.failuresSinceNewEvidence = (existing.failuresSinceNewEvidence || 0) + 1;
      existing.lastErrorCode = errorCode || existing.lastErrorCode;
      existing.lastErrorMessage = cleanErr || existing.lastErrorMessage;
      existing.lastStep = step;
      existing.lastAt = at;
      existing.hasNewEvidenceSinceFailure = false;
      existing.signatures.add(sig);
    } else {
      const entry = {
        tool,
        coreKey,
        summary,
        signatures: new Set([sig]),
        count: 1,
        failuresSinceNewEvidence: 1,
        lastErrorCode: errorCode || 'TOOL_FAILED',
        lastErrorMessage: cleanErr,
        firstStep: step,
        lastStep: step,
        evidenceEpochAtFailure: this.newEvidenceEpoch,
        hasNewEvidenceSinceFailure: false,
        lastAt: at
      };
      this.failedApproachMap.set(coreKey, entry);
      this.failedApproaches.push(entry);
    }
    return this.failedApproachMap.get(coreKey);
  }

  computeAdaptiveIndicators({ sig = '', coreKey = '' } = {}) {
    const failedEntry = coreKey ? this.failedApproachMap.get(coreKey) : null;
    const recentOutputs = this.outcomeHistory.slice(-this.policy.maxStagnantOutcomeSteps);
    const recentSinceEvidence = recentOutputs.filter(o => Number(o.step || 0) > Number(this.lastEvidenceAtStep || 0));
    const zeroProgressTail = recentSinceEvidence.length >= this.policy.maxStagnantOutcomeSteps
      && recentSinceEvidence.every(o => (!o.ok || !o.outcomeChanged) && !o.legitimateIterative);
    const equivalentFailingRepeats = recentSinceEvidence.filter(o => o.coreKey === coreKey && !o.ok).length;
    const equivalentExactStaticRepeats = recentSinceEvidence.filter(o => o.sig === sig && o.ok && !o.outcomeChanged && !o.legitimateIterative).length;
    const equivalentStaticCoreRepeats = recentSinceEvidence.filter(o => o.coreKey === coreKey && o.ok && !o.outcomeChanged && !o.legitimateIterative).length;
    const equivalentRepeatCount = Math.max(equivalentFailingRepeats, equivalentExactStaticRepeats, equivalentStaticCoreRepeats);
    const failuresSinceEvidence = failedEntry ? Number(failedEntry.failuresSinceNewEvidence ?? failedEntry.count ?? 0) : 0;
    const totalFailures = failedEntry ? Number(failedEntry.count || 0) : 0;
    const editTestCyclesCeiling = Math.max(7, this.policy.maxApproachFailuresBeforePivot * 2 + 1);
    const staticReadCeiling = Math.max(4, this.policy.maxEquivalentApproachRepeats + 1);

    let pressureScore = 0;
    const activeSignals = [];
    if (failedEntry && !failedEntry.hasNewEvidenceSinceFailure && (failuresSinceEvidence >= 2 || totalFailures >= 5)) {
      pressureScore += Math.min(4, Math.max(failuresSinceEvidence, Math.floor(totalFailures / 2)));
      activeSignals.push(`repeated_error(${failedEntry.tool}:${failedEntry.lastErrorCode} x${totalFailures})`);
    }
    if (equivalentRepeatCount >= 2) {
      pressureScore += equivalentRepeatCount;
      activeSignals.push(`equivalent_call(${coreKey} x${equivalentRepeatCount})`);
    }
    if (this.stagnantOutcomeSteps >= 3) {
      pressureScore += Math.min(3, this.stagnantOutcomeSteps - 1);
      activeSignals.push(`no_state_change(${this.stagnantOutcomeSteps} steps)`);
    }
    const maxConcCount = Math.max(0, ...this.conclusionCounts.values());
    if (maxConcCount >= 2) {
      pressureScore += maxConcCount;
      activeSignals.push(`repeated_conclusion_no_evidence(x${maxConcCount})`);
    }
    const maxBounceCount = Math.max(0, ...this.orchestratorCounts.values());
    if (maxBounceCount >= 2) {
      pressureScore += maxBounceCount;
      activeSignals.push(`orchestrator_bounce(x${maxBounceCount})`);
    }
    if (zeroProgressTail) {
      pressureScore += 2;
      activeSignals.push('zero_measurable_progress_window');
    }

    const shouldInterveneAdaptively = (
      (failedEntry && !failedEntry.hasNewEvidenceSinceFailure && (
        failuresSinceEvidence >= this.policy.maxApproachFailuresBeforePivot
        || totalFailures >= editTestCyclesCeiling
      ))
      || equivalentFailingRepeats >= this.policy.maxEquivalentApproachRepeats
      || equivalentExactStaticRepeats >= this.policy.maxEquivalentApproachRepeats
      || equivalentStaticCoreRepeats >= staticReadCeiling
      || maxBounceCount >= this.policy.maxOrchestratorBounces
      || pressureScore >= this.policy.adaptivePressureThreshold
    );

    if (coreKey && shouldInterveneAdaptively && (equivalentExactStaticRepeats >= 2 || equivalentStaticCoreRepeats >= 2)) {
      this.stagnantCoreKeys.add(coreKey);
    }

    return {
      pressureScore,
      activeSignals,
      shouldInterveneAdaptively,
      trippedSignature: sig
    };
  }

  markDominantStagnantApproach(minTail = 4) {
    const tail = this.outcomeHistory.slice(-minTail);
    if (tail.length >= minTail) {
      const keys = new Set(tail.map(o => o.coreKey).filter(Boolean));
      if (keys.size === 1) {
        const dominant = [...keys][0];
        this.stagnantCoreKeys.add(dominant);
        return dominant;
      }
    }
    return null;
  }

  recordInterventionRound({ round, code, message, indicator, rootCause = '', assumptionsToReconsider = '', alternativeStrategy = '', verificationPlan = '', accepted = false, rejectionReason = '' } = {}) {
    const entry = {
      round: Number(round) || this.interventionHistory.length + 1,
      code: String(code || 'AGENT_LOOP_STUCK'),
      message: redact(String(message || '')).slice(0, 300),
      indicator: String(indicator || 'loop_detected'),
      ...(rootCause ? { rootCause: redact(String(rootCause)).slice(0, 260) } : {}),
      ...(assumptionsToReconsider ? { assumptionsToReconsider: redact(String(assumptionsToReconsider)).slice(0, 220) } : {}),
      ...(alternativeStrategy ? { alternativeStrategy: redact(String(alternativeStrategy)).slice(0, 260) } : {}),
      ...(verificationPlan ? { verificationPlan: redact(String(verificationPlan)).slice(0, 220) } : {}),
      accepted: Boolean(accepted),
      ...(rejectionReason ? { rejectionReason: String(rejectionReason) } : {}),
      at: new Date().toISOString()
    };
    this.interventionHistory.push(entry);
    if (this.interventionHistory.length > 20) this.interventionHistory.shift();
    return entry;
  }

  getFailedApproachesSummary(limit = 8) {
    return this.failedApproaches
      .slice(-limit)
      .map(item => ({
        tool: item.tool,
        coreKey: item.coreKey,
        summary: item.summary,
        count: item.count,
        lastErrorCode: item.lastErrorCode,
        lastErrorMessage: item.lastErrorMessage,
        unlockedByNewEvidence: Boolean(item.hasNewEvidenceSinceFailure)
      }));
  }

  snapshotEvidence({
    goal = '',
    loopWarning = {},
    executionPlan = [],
    todoList = [],
    toolCallHistory = [],
    toolResults = [],
    rethinkHistory = [],
    availableCapabilities = null,
    taskStateSummary = null,
    maxRounds = this.policy.maxInterventionRounds
  } = {}) {
    const planSummary = summarizeExecutionPlan(executionPlan);
    const activeStep = getActiveExecutionStep(executionPlan);
    const todoSummary = summarizeTodoList(todoList);
    const activeTodo = getActiveTodoFocus(todoList);

    const achieved = [...new Set([
      ...this.achievedWork,
      ...(Array.isArray(executionPlan)
        ? executionPlan.filter(s => s?.status === 'completed').map(s => `${s.title}${s.evidence ? ` (${String(s.evidence).slice(0, 80)})` : ''}`)
        : []),
      ...(Array.isArray(todoList)
        ? todoList.filter(t => t?.status === 'completed').map(t => t.title)
        : [])
    ])].slice(-10);

    const completedOperations = (Array.isArray(toolCallHistory) ? toolCallHistory : [])
      .filter(item => item && item.status === 'ok')
      .slice(-8)
      .map(item => `s${item.step} ${item.tool}(${item.argHint || ''})${item.outcomeHint ? ` -> ${item.outcomeHint}` : ''}`);

    const remaining = [
      ...(Array.isArray(executionPlan)
        ? executionPlan.filter(s => !['completed', 'skipped'].includes(s?.status)).map(s => s.title)
        : []),
      ...(Array.isArray(todoList)
        ? todoList.filter(t => !['completed', 'skipped'].includes(t?.status)).map(t => t.title)
        : [])
    ].filter(Boolean).slice(0, 8);

    const recentErrors = (Array.isArray(toolCallHistory) ? toolCallHistory : [])
      .filter(item => item && ['blocked', 'err', 'nonzero'].includes(item.status))
      .slice(-6)
      .map(item => ({
        step: item.step,
        tool: item.tool,
        argHint: item.argHint || '',
        status: item.status,
        code: item.code || null,
        outcomeHint: item.outcomeHint || ''
      }));

    const recentFindings = (Array.isArray(toolResults) ? toolResults : [])
      .filter(r => r && r.result && r.result.ok !== false && !r.result.error)
      .slice(-5)
      .map(r => ({
        step: r.step,
        tool: r.tool,
        preview: redact(typeof r.result === 'string' ? r.result : JSON.stringify(r.result)).slice(0, 220)
      }));

    const previousDecisions = [
      ...this.conclusionHistory.slice(-4).map(c => `${c.type}: ${c.intent || c.fingerprint}`),
      ...(Array.isArray(rethinkHistory) ? rethinkHistory.slice(-4).map(r => `rejected(${r.tool || 'review'}): ${r.reason || ''} - ${String(r.feedback || '').slice(0, 120)}`) : [])
    ].slice(-6);

    const round = Number(loopWarning.round || this.interventionHistory.length || 1);
    const failedList = this.getFailedApproachesSummary(8);
    const loopCause = diagnoseLoopCause({
      triggerCode: loopWarning.code,
      indicator: loopWarning.indicator,
      triggerMessage: loopWarning.message,
      tracker: this,
      toolResults
    });

    const whatIsRepeating = loopWarning.message
      || (failedList[0] ? `${failedList[0].summary} failed ${failedList[0].count}x` : 'Repeated unproductive execution steps');
    const whyFailing = recentErrors.length > 0
      ? recentErrors.map(e => `${e.tool}: ${e.code || e.status}${e.outcomeHint ? ` (${e.outcomeHint.slice(0, 90)})` : ''}`).slice(-3).join('; ')
      : (failedList[0]?.lastErrorMessage || loopWarning.message || 'No measurable state progress was produced.');

    return {
      goal: redact(String(goal || '')).slice(0, 500),
      triggerCode: loopWarning.code || 'AGENT_LOOP_STUCK',
      triggerIndicator: loopWarning.indicator || 'loop_detected',
      loopCause,
      whatIsRepeating: redact(String(whatIsRepeating)).slice(0, 280),
      whyFailing: redact(String(whyFailing)).slice(0, 320),
      taskStateSummary: taskStateSummary || null,
      achievedWork: achieved,
      completedOperations,
      remainingWork: [...new Set(remaining)],
      planSummary: planSummary.total > 0 ? { completed: planSummary.completed, total: planSummary.total, open: planSummary.open, activeStep: activeStep?.title || null } : null,
      todoSummary: todoSummary.total > 0 ? { completed: todoSummary.completed, total: todoSummary.total, open: todoSummary.open, activeTodo: activeTodo?.title || null } : null,
      failedApproaches: failedList,
      previousDecisions,
      orchestratorBounces: this.orchestratorEvents.slice(-4),
      recentErrors,
      recentFindings,
      availableCapabilities: availableCapabilities && typeof availableCapabilities === 'object' ? availableCapabilities : null,
      previousInterventions: this.interventionHistory.slice(-4),
      round,
      maxRounds: Math.max(1, Number(maxRounds) || this.policy.maxInterventionRounds),
      remainingBudget: Math.max(0, (Number(maxRounds) || this.policy.maxInterventionRounds) - round)
    };
  }
}

export function extractStructuredInterventionResponse(rawValue) {
  let working = rawValue;
  let inlineDiagnosisText = '';

  // Handle plain strings (or fenced JSON strings returned by providers without native JSON mode)
  if (typeof working === 'string') {
    const parsed = tryParseJsonLoose(working);
    if (parsed) {
      working = parsed;
    } else {
      return {
        whatWentWrong: '',
        whyPreviousFailed: '',
        assumptionsToReconsider: '',
        verificationPlan: '',
        analysis: '',
        rootCause: '',
        alternativeStrategy: '',
        userUpdate: '',
        hasExplicitDiagnosis: false,
        candidateProposal: working
      };
    }
  }

  // Handle raw Gemini / Anthropic / OpenAI-like envelopes if passed before provider normalization
  if (working && typeof working === 'object' && Array.isArray(working.candidates) && working.candidates[0]?.content?.parts) {
    const parts = working.candidates[0].content.parts;
    const textPart = parts.filter(p => typeof p?.text === 'string' && !p.thought).map(p => p.text).join('\n').trim();
    const fnPart = parts.find(p => p?.functionCall?.name);
    if (fnPart) {
      inlineDiagnosisText = textPart;
      working = {
        type: 'tool_call',
        tool: fnPart.functionCall.name,
        arguments: fnPart.functionCall.args && typeof fnPart.functionCall.args === 'object' ? fnPart.functionCall.args : {}
      };
    } else if (textPart) {
      const parsedText = tryParseJsonLoose(textPart);
      working = parsedText || { type: 'final', text: textPart };
    }
  } else if (working && typeof working === 'object' && Array.isArray(working.content)) {
    const textPart = working.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim();
    const toolUse = working.content.find(b => b?.type === 'tool_use' && b.name);
    if (toolUse) {
      inlineDiagnosisText = textPart;
      working = { type: 'tool_call', tool: toolUse.name, arguments: toolUse.input || {} };
    } else if (textPart) {
      const parsedText = tryParseJsonLoose(textPart);
      working = parsedText || { type: 'final', text: textPart };
    }
  }

  if (!working || typeof working !== 'object') {
    return {
      whatWentWrong: '',
      whyPreviousFailed: '',
      assumptionsToReconsider: '',
      verificationPlan: '',
      analysis: '',
      rootCause: '',
      alternativeStrategy: '',
      userUpdate: '',
      hasExplicitDiagnosis: false,
      candidateProposal: rawValue
    };
  }

  // If a provider parsed text as { type: 'final', text: '{"whatWentWrong":...,"nextAction":...}' }, unwrap the inner JSON envelope
  if ((working.type === 'final' || !working.type) && typeof working.text === 'string') {
    const nested = tryParseJsonLoose(working.text);
    if (nested && (nested.nextAction || nested.next_action || nested.proposal || nested.whatWentWrong || nested.rootCause || nested.alternativeStrategy)) {
      working = nested;
    }
  }

  if (!inlineDiagnosisText && typeof working._reasoningText === 'string') {
    inlineDiagnosisText = working._reasoningText.trim();
  }
  const inlineParsed = inlineDiagnosisText ? tryParseJsonLoose(inlineDiagnosisText) : null;
  const pickStr = (...vals) => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };

  const whatWentWrong = pickStr(
    working.whatWentWrong,
    working.what_went_wrong,
    working.analysis,
    inlineParsed?.whatWentWrong,
    inlineParsed?.analysis
  );
  const whyPreviousFailed = pickStr(
    working.whyPreviousFailed,
    working.why_previous_failed,
    working.rootCause,
    working.root_cause,
    inlineParsed?.whyPreviousFailed,
    inlineParsed?.rootCause
  );
  const assumptionsToReconsider = pickStr(
    working.assumptionsToReconsider,
    working.assumptions_to_reconsider,
    working.assumptions,
    inlineParsed?.assumptionsToReconsider,
    inlineParsed?.assumptions
  );
  const alternativeStrategy = pickStr(
    working.alternativeStrategy,
    working.alternative_strategy,
    working.strategy,
    working.intent,
    inlineParsed?.alternativeStrategy,
    inlineParsed?.strategy
  );
  const verificationPlan = pickStr(
    working.verificationPlan,
    working.verification_plan,
    working.howToVerify,
    working.how_to_verify,
    working.verification,
    inlineParsed?.verificationPlan,
    inlineParsed?.howToVerify
  );
  const userUpdate = pickStr(
    working.userUpdate,
    working.user_update,
    inlineParsed?.userUpdate
  );

  const analysis = whatWentWrong || whyPreviousFailed;
  const rootCause = whyPreviousFailed || whatWentWrong;
  const hasExplicitDiagnosis = Boolean((whatWentWrong || rootCause) && alternativeStrategy);

  const nextAction = working.nextAction && typeof working.nextAction === 'object'
    ? working.nextAction
    : (working.next_action && typeof working.next_action === 'object'
      ? working.next_action
      : (working.proposal && typeof working.proposal === 'object' ? working.proposal : null));

  if (nextAction) {
    return {
      whatWentWrong,
      whyPreviousFailed,
      assumptionsToReconsider,
      verificationPlan,
      analysis,
      rootCause,
      alternativeStrategy,
      userUpdate,
      hasExplicitDiagnosis,
      candidateProposal: {
        ...nextAction,
        ...(userUpdate && !nextAction.userUpdate ? { userUpdate } : {}),
        ...(alternativeStrategy && !nextAction.intent ? { intent: alternativeStrategy } : {})
      }
    };
  }

  return {
    whatWentWrong,
    whyPreviousFailed,
    assumptionsToReconsider,
    verificationPlan,
    analysis,
    rootCause,
    alternativeStrategy,
    userUpdate,
    hasExplicitDiagnosis,
    candidateProposal: working
  };
}

function classifyDifference({ call, failedApproaches = [], previousSig = '', loopCause = '' }) {
  if (!call || !call.tool) return 'none';
  const tool = String(call.tool || '').trim();
  const { coreKey } = extractCoreApproachFingerprint(tool, call.arguments);
  const sig = computeSemanticSignature(tool, call.arguments);

  if (loopCause === LOOP_CAUSES.MISSING_OR_TRUNCATED_CONTEXT && CONTEXT_RESTORATION_TOOLS.has(tool)) {
    const failedExact = failedApproaches.some(f => f.coreKey === coreKey && !f.unlockedByNewEvidence);
    if (!failedExact || (tool === 'read_file' && sig !== previousSig)) {
      return 'context_restoration';
    }
  }
  if (tool === 'diagnose') return 'diagnostic_investigation';
  if (tool === 'read_file' || tool === 'list_files' || tool === 'search_memory' || tool === 'search_episodes') {
    const failedSameTool = failedApproaches.some(f => f.coreKey === coreKey && !f.unlockedByNewEvidence);
    if (!failedSameTool) return 'diagnostic_investigation';
  }
  const previousTools = new Set(failedApproaches.map(f => f.tool));
  const rawRouteTools = new Set(['run_command', 'run_python']);
  const extensionRouteTools = new Set(['manage_whatsapp_modules', 'quick_action', 'manage_capabilities', 'manage_sandbox']);
  const prevUsedRaw = [...previousTools].some(t => rawRouteTools.has(t));
  const isCrossRouteRawPivot = rawRouteTools.has(tool) && previousTools.size > 0 && !prevUsedRaw;
  const isCrossRouteStructuredPivot = !rawRouteTools.has(tool) && prevUsedRaw && previousTools.size > 0 && !previousTools.has(tool);
  const isStructuredWhatsappPivot = tool === 'whatsapp_operation' && !previousTools.has(tool) && (
    Array.isArray(call.arguments?.socketArgs)
    || ['raw_send', 'raw_relay', 'raw_query', 'raw_node', 'socket_info'].includes(String(call.arguments?.operation || '').toLowerCase())
  );
  if ((extensionRouteTools.has(tool) && !previousTools.has(tool)) || isCrossRouteRawPivot || isCrossRouteStructuredPivot || isStructuredWhatsappPivot) {
    return 'route_switch';
  }
  if (previousTools.size > 0 && !previousTools.has(tool)) {
    return 'tool_switch';
  }
  if (tool === 'run_command' || tool === 'run_python') {
    const cmd = String(call.arguments?.command || call.arguments?.code || '').trim();
    const prevMatched = failedApproaches.find(f => f.tool === tool);
    if (prevMatched && cmd && cmd.length > 0 && coreKey !== prevMatched.coreKey) {
      return 'step_decomposition';
    }
  }
  if (sig !== previousSig) return 'different_arguments';
  return 'none';
}

/**
 * Verifies that a proposed recovery strategy is genuinely different from tripped/failed approaches
 * rather than resetting counters to repeat the same broken action, and obeys security boundaries.
 */
export function evaluateAlternativeStrategy({
  proposal,
  trippedSignature = '',
  blockedSignatures = new Set(),
  failedApproaches = [],
  tracker = null,
  isTodoOnlyFn = null,
  rationale = {},
  loopCause = '',
  previousPlan = null,
  allowedToolNames = null,
  securityCheckFn = null,
  requireFullDiagnosis = false
} = {}) {
  if (!proposal || typeof proposal !== 'object') {
    return { isGenuineAlternative: false, rejectionCategory: 'invalid_proposal', differenceType: 'none', reason: 'Missing recovery proposal.' };
  }

  if (requireFullDiagnosis && !rationale?.hasExplicitDiagnosis) {
    return {
      isGenuineAlternative: false,
      rejectionCategory: 'incomplete_diagnosis',
      differenceType: 'none',
      reason: 'Recovery response must explicitly state what went wrong / why it failed and the alternative strategy.'
    };
  }

  if (['plan_review', 'progress'].includes(proposal.type)) {
    if (proposal.type === 'plan_review' && Array.isArray(proposal.steps) && Array.isArray(previousPlan) && previousPlan.length > 0) {
      const sim = comparePlansSimilarity(proposal.steps, previousPlan);
      if (sim.isSubstantiallyUnchanged) {
        return {
          isGenuineAlternative: false,
          rejectionCategory: 'unchanged_plan',
          differenceType: 'none',
          reason: `Submitted plan is substantially unchanged (similarity=${sim.similarity}) from the previously stuck plan.`
        };
      }
    }
    return {
      isGenuineAlternative: false,
      rejectionCategory: 'meta_churn',
      differenceType: 'none',
      reason: `Cannot use "${proposal.type}" without changing execution action.`
    };
  }

  if (proposal.type === 'pause') {
    return {
      isGenuineAlternative: false,
      rejectionCategory: 'premature_pause',
      differenceType: 'none',
      reason: 'Do not pause immediately during reasoning intervention; execute an alternative strategy or return an honest final/clarification outcome.'
    };
  }

  if (['final', 'clarification', 'no_reply'].includes(proposal.type)) {
    if (tracker && proposal.type === 'clarification' && proposal.text) {
      const conclusionFp = normalizeTextFingerprint(proposal.text);
      const repeatedSameAsk = tracker.conclusionHistory.filter(c => c.fingerprint === conclusionFp).length >= 2;
      if (repeatedSameAsk) {
        return {
          isGenuineAlternative: false,
          rejectionCategory: 'repeated_conclusion_without_evidence',
          differenceType: 'none',
          reason: 'Repeated the same conclusion/clarification without new evidence.'
        };
      }
    }
    return {
      isGenuineAlternative: true,
      rejectionCategory: null,
      differenceType: 'direct_resolution',
      strategySummary: rationale?.alternativeStrategy || (proposal.type === 'final' ? 'Conclude with verified findings' : (proposal.type === 'clarification' ? 'Request targeted user clarification' : 'Complete silently')),
      reason: 'Direct task resolution accepted.'
    };
  }

  const calls = proposal.type === 'tool_calls'
    ? (Array.isArray(proposal.calls) ? proposal.calls : [])
    : (proposal.type === 'tool_call' ? [{ tool: proposal.tool, arguments: proposal.arguments }] : []);

  if (calls.length === 0) {
    return { isGenuineAlternative: false, rejectionCategory: 'invalid_proposal', differenceType: 'none', reason: 'No executable tool call in proposal.' };
  }

  const checkTodoOnly = typeof isTodoOnlyFn === 'function'
    ? isTodoOnlyFn
    : ((t, a) => t === 'manage_tasks' && TODO_META_ACTIONS.has(String(a?.action || '').trim().toLowerCase()));

  if (calls.every(c => checkTodoOnly(c.tool, c.arguments))) {
    if (calls.some(c => c.tool === 'manage_tasks' && String(c.arguments?.action || '').toLowerCase() === 'plan_set' && Array.isArray(c.arguments?.steps) && Array.isArray(previousPlan))) {
      const planArg = calls.find(c => String(c.arguments?.action || '').toLowerCase() === 'plan_set');
      const sim = comparePlansSimilarity(planArg?.arguments?.steps || [], previousPlan);
      if (sim.isSubstantiallyUnchanged) {
        return {
          isGenuineAlternative: false,
          rejectionCategory: 'unchanged_plan',
          differenceType: 'none',
          reason: `Revised plan via plan_set is substantially unchanged (similarity=${sim.similarity}); execute a concrete recovery action instead.`
        };
      }
    }
    return {
      isGenuineAlternative: false,
      rejectionCategory: 'meta_churn',
      differenceType: 'none',
      reason: 'TODO-only call is not an execution recovery strategy.'
    };
  }

  // Enforce strict permission, scope, and prompt-injection security boundaries BEFORE accepting any recovery proposal.
  const allowedSet = allowedToolNames ? new Set(allowedToolNames) : null;
  for (const c of calls) {
    if (allowedSet && !allowedSet.has(c.tool)) {
      return {
        isGenuineAlternative: false,
        rejectionCategory: 'security_boundary_violation',
        differenceType: 'none',
        reason: `Recovery proposal cannot invoke unauthorized tool "${c.tool}".`
      };
    }
    if (typeof securityCheckFn === 'function') {
      const sec = securityCheckFn(c.tool, c.arguments || {});
      if (sec && sec.allowed === false) {
        return {
          isGenuineAlternative: false,
          rejectionCategory: 'security_boundary_violation',
          differenceType: 'none',
          reason: sec.reason || `Recovery proposal blocked by security boundary for tool "${c.tool}".`
        };
      }
    }
  }

  const sig = calls.length === 1
    ? computeSemanticSignature(calls[0].tool, calls[0].arguments)
    : calls.map(c => computeSemanticSignature(c.tool, c.arguments)).sort().join(' | ');

  if (trippedSignature && sig === trippedSignature) {
    return {
      isGenuineAlternative: false,
      rejectionCategory: 'repeated_tripped_action',
      differenceType: 'none',
      reason: `Repeated exact tripped action signature (${sig.slice(0, 90)}).`
    };
  }

  for (const c of calls) {
    const cSig = computeSemanticSignature(c.tool, c.arguments);
    if (blockedSignatures && blockedSignatures.has(cSig)) {
      return {
        isGenuineAlternative: false,
        rejectionCategory: 'repeated_blocked_action',
        differenceType: 'none',
        reason: `Repeated previously blocked action (${c.tool}).`
      };
    }
    if (tracker?.blockedToolCategories) {
      const toolKey = String(c.tool || '').trim().toLowerCase();
      for (const [catKey, count] of tracker.blockedToolCategories.entries()) {
        if (count >= 3 && catKey.startsWith(`${toolKey}:`)) {
          return {
            isGenuineAlternative: false,
            rejectionCategory: 'repeated_blocked_tool',
            differenceType: 'none',
            reason: `Tool "${c.tool}" was repeatedly blocked (${count}x under ${catKey}); choose a different tool or strategy.`
          };
        }
      }
    }
  }

  const failedList = tracker?.getFailedApproachesSummary ? tracker.getFailedApproachesSummary(12) : failedApproaches;
  const failedMap = tracker?.failedApproachMap;
  for (const c of calls) {
    const { coreKey, summary } = extractCoreApproachFingerprint(c.tool, c.arguments);
    if (tracker?.stagnantCoreKeys?.has(coreKey)) {
      const allowTargetedSlice = c.tool === 'read_file'
        && loopCause === LOOP_CAUSES.MISSING_OR_TRUNCATED_CONTEXT
        && (Number.isInteger(c.arguments?.startLine) || Number.isInteger(c.arguments?.endLine))
        && computeSemanticSignature(c.tool, c.arguments) !== trippedSignature;
      if (!allowTargetedSlice) {
        return {
          isGenuineAlternative: false,
          rejectionCategory: 'repeated_stagnant_approach',
          differenceType: 'none',
          reason: `Approach "${summary}" repeatedly yielded identical stagnant output without new evidence; try a different target, tool, or final answer.`
        };
      }
    }
    const cSig = computeSemanticSignature(c.tool, c.arguments);
    const prevByMap = failedMap?.get(coreKey);
    const prevByList = failedList.find(f => f.coreKey === coreKey);
    const matched = prevByMap || prevByList;

    if (matched) {
      const unlocked = Boolean(matched.hasNewEvidenceSinceFailure ?? matched.unlockedByNewEvidence);
      const exactFailedSig = prevByMap?.signatures?.has(cSig) || false;
      const lockedFailureCount = Number(matched.count || 0);
      if (!unlocked && (exactFailedSig || lockedFailureCount >= 2)) {
        return {
          isGenuineAlternative: false,
          rejectionCategory: 'equivalent_failed_approach',
          differenceType: 'none',
          reason: `Approach "${summary}" already failed (${matched.lastErrorCode}: ${matched.lastErrorMessage || 'no new evidence'}). Choose a different tool, inspect root cause, or break the task down.`
        };
      }
    }
  }

  const diffType = DIAGNOSTIC_TOOLS.has(calls[0].tool) && calls.length === 1
    ? classifyDifference({ call: calls[0], failedApproaches: failedList, previousSig: trippedSignature, loopCause })
    : (calls.length > 1 && failedList.some(f => calls.some(c => c.tool !== f.tool))
      ? 'tool_switch'
      : classifyDifference({ call: calls[0], failedApproaches: failedList, previousSig: trippedSignature, loopCause }));

  const strategySummary = rationale?.alternativeStrategy
    || calls.map(c => extractCoreApproachFingerprint(c.tool, c.arguments).summary).join(' -> ');

  return {
    isGenuineAlternative: true,
    rejectionCategory: null,
    differenceType: diffType === 'none' ? 'assumption_revision' : diffType,
    strategySummary: String(strategySummary).slice(0, 240),
    verificationPlan: rationale?.verificationPlan || '',
    reason: `Accepted alternative strategy (${diffType}).`
  };
}

export function buildLoopInterventionPrompt({
  evidence,
  baseTaskPrompt = '',
  commPromptSection = '',
  rejectionFeedback = ''
} = {}) {
  const caps = evidence.availableCapabilities || null;
  const waMods = Array.isArray(caps?.modules)
    ? caps.modules
    : (Array.isArray(caps?.whatsappModules) ? caps.whatsappModules : []);
  const routesLine = caps
    ? [
        Array.isArray(caps.tools) && caps.tools.length ? `tools=[${caps.tools.join(', ')}]` : '',
        Array.isArray(caps.quickActions) && caps.quickActions.length ? `quickActions=[${caps.quickActions.slice(0, 10).join(', ')}]` : '',
        waMods.length ? `whatsappModules=[${waMods.slice(0, 8).join(', ')}]` : '',
        Array.isArray(caps.executionRoutes) && caps.executionRoutes.length ? `routes=[${caps.executionRoutes.join(', ')}]` : ''
      ].filter(Boolean).join(' | ')
    : '';

  const lines = [
    baseTaskPrompt,
    commPromptSection,
    '',
    '## REASONING INTERVENTION REQUIRED (EXECUTION INTERRUPTED — NOT PAUSED)',
    `You entered an unproductive execution loop (recovery round ${evidence.round}/${evidence.maxRounds}, trigger: ${evidence.triggerCode}, diagnosed cause: ${evidence.loopCause || 'repeated_failure'}).`,
    `What is repeating: ${evidence.whatIsRepeating}`,
    `Why it is failing: ${evidence.whyFailing}`,
    evidence.achievedWork?.length
      ? `Already accomplished (preserve this work): ${evidence.achievedWork.join('; ')}`
      : 'Already accomplished: No verified milestones completed yet.',
    evidence.completedOperations?.length
      ? `Completed operations ledger:\n${evidence.completedOperations.map(op => `- ${op}`).join('\n')}`
      : '',
    evidence.remainingWork?.length
      ? `Remaining objective items: ${evidence.remainingWork.join('; ')}`
      : '',
    evidence.previousDecisions?.length
      ? `Previous reasoning decisions/rejections:\n${evidence.previousDecisions.map(d => `- ${d}`).join('\n')}`
      : '',
    evidence.failedApproaches?.length
      ? `Failed approaches to AVOID unless new evidence justifies retrying:\n${evidence.failedApproaches.map(f => `- ${f.summary} (failed ${f.count}x: ${f.lastErrorCode}${f.lastErrorMessage ? ` - ${f.lastErrorMessage.slice(0, 120)}` : ''})`).join('\n')}`
      : '',
    evidence.recentFindings?.length
      ? `Verified findings so far:\n${evidence.recentFindings.map(r => `- [s${r.step}] ${r.tool}: ${r.preview.slice(0, 160)}`).join('\n')}`
      : '',
    routesLine ? `Available capabilities & execution routes: ${routesLine}` : '',
    (evidence.loopCause === LOOP_CAUSES.MALFORMED_TOOL_CALL || evidence.loopCause === LOOP_CAUSES.INVALID_TOOL_ARGUMENTS)
      ? 'MODEL-GENERATION DIAGNOSTIC: This failure came from malformed JSON, unexpected keys, or invalid tool arguments — NOT a runtime outage. Either fix the exact parameter schema cleanly OR reconsider the execution route (e.g., use run_command/run_python or raw Baileys socketArgs when a structured wrapper is awkward). Never resubmit the unchanged malformed call.'
      : '',
    rejectionFeedback ? `Previous recovery proposal REJECTED: ${rejectionFeedback}` : '',
    '',
    'MANDATORY DIAGNOSIS & RECOVERY PROTOCOL:',
    '1. Explicitly determine: (a) what went wrong, (b) why the previous approach failed, (c) what assumptions need reconsideration, (d) what genuinely different alternative approach is available using your allowed tools/modules/routes, and (e) how success will be verified.',
    '2. Do NOT repeat any failed/tripped/blocked action, rephrased identical plan, or empty progress chatter.',
    '3. Resume seamlessly from completed work — do not redo already-completed steps unless invalid.',
    '4. Respond with either JSON envelope {"whatWentWrong":"...","whyPreviousFailed":"...","assumptionsToReconsider":"...","alternativeStrategy":"...","verificationPlan":"...","userUpdate":"optional concise natural update","nextAction":{...}} OR a valid direct tool_call / tool_calls / final / clarification proposal.'
  ];
  return lines.filter(Boolean).join('\n');
}

export function classifyExhaustionOutcome({
  loopWarning = {},
  failedApproaches = []
} = {}) {
  const code = String(loopWarning?.code || '').toLowerCase();
  const msg = String(loopWarning?.message || '').toLowerCase();
  const errs = (failedApproaches || []).map(f => `${f.lastErrorCode || ''} ${f.lastErrorMessage || ''}`).join(' ').toLowerCase();
  const combined = `${code} ${msg} ${errs}`;

  if (/rate[-_ ]?limit|rate[-_ ]?overlimit|whatsapp_rate_limited|connection_closed|whatsapp_connection_closed|econnrefused|enotfound|econnreset|service unavailable|dependency_unavailable|provider_transient|provider_unreachable|502|503|504/i.test(combined)) {
    return {
      taskState: TASK_STATES.WAITING_EXTERNAL_DEPENDENCY,
      status: 'paused',
      pausedAtPhase: 'dependency_wait',
      summary: 'Waiting on an unavailable external dependency or rate limit after recovery attempts exhausted.'
    };
  }
  if (/enomem|disk full|enospc|resource_exhaust|capability_unsupported|permission_denied_permanent/i.test(combined)) {
    return {
      taskState: TASK_STATES.FAILED,
      status: 'failed',
      pausedAtPhase: 'unrecoverable_failure',
      summary: 'Stopped permanently due to an unrecoverable system or capability limitation.'
    };
  }
  return {
    taskState: TASK_STATES.AWAITING_USER_INPUT,
    status: 'paused',
    pausedAtPhase: 'loop_guard',
    summary: 'Loop recovery budget exhausted without a viable autonomous path; awaiting user guidance.'
  };
}
