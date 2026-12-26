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
  adaptivePressureThreshold: 5
});

const COSMETIC_LOOP_KEYS = new Set([
  'timeout', 'timeoutms', 'timeout_ms', 'retry', 'retries', 'attempt',
  'requestid', 'request_id', 'traceid', 'trace_id', 'ts', 'timestamp', 'nonce'
]);

const DIAGNOSTIC_TOOLS = new Set([
  'diagnose', 'read_file', 'list_files', 'search_memory', 'manage_tasks'
]);

const TODO_META_ACTIONS = new Set([
  'todo_list', 'todo_set', 'todo_add', 'todo_update', 'todo_remove', 'todo_clear',
  'plan_get', 'plan_set', 'plan_update'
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
    const norm = normalizeCommandForApproach(args.command || '');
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
  if (tool === 'read_file' || tool === 'write_file') {
    const path = String(args.path || args.file || '').trim().toLowerCase();
    return {
      coreKey: `${tool}:${path}`,
      summary: `${tool}(${path || 'unknown'})`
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

export class AdaptiveLoopTracker {
  constructor(policy = {}) {
    this.policy = { ...DEFAULT_LOOP_INTERVENTION_POLICY, ...(policy && typeof policy === 'object' ? policy : {}) };
    this.failedApproaches = []; // persisted across interventions unless unlocked by new evidence
    this.failedApproachMap = new Map(); // coreKey -> entry
    this.blockedToolCategories = new Map(); // `${tool}:${reason}` -> count
    this.stagnantCoreKeys = new Set(); // coreKeys that repeatedly yielded identical static output without progress
    this.conclusionHistory = []; // { fingerprint, type, intent, toolResultsCount, step }
    this.conclusionCounts = new Map(); // `${fingerprint}:${toolResultsCount}` -> count
    this.outcomeHistory = []; // { tool, coreKey, outcomeHash, changed, step }
    this.stagnantOutcomeSteps = 0;
    this.interventionHistory = []; // rounds attempted
    this.recoveryAttempts = []; // { round, proposalType, strategySummary, differenceType, rootCause, outcome, at }
    this.achievedWork = []; // succinct verified wins captured before/during intervention
    this.newEvidenceEpoch = 0;
    this.lastEvidenceAtStep = 0;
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

  recordToolOutcome({ tool = '', args = {}, outcomeHash = '', ok = true, errorCode = null, errorMessage = '', hadSubstantiveProgress = false, step = 0 } = {}) {
    const { coreKey, summary } = extractCoreApproachFingerprint(tool, args);
    const sig = computeSemanticSignature(tool, args);
    const prevSame = this.outcomeHistory.filter(o => o.coreKey === coreKey).slice(-1)[0] || null;
    const outcomeChanged = !prevSame || prevSame.outcomeHash !== outcomeHash;

    this.outcomeHistory.push({ tool, coreKey, sig, outcomeHash, ok, outcomeChanged, step });
    if (this.outcomeHistory.length > 60) this.outcomeHistory.shift();

    if (ok && hadSubstantiveProgress) {
      this.markNewEvidenceDiscovered({
        tool,
        summary: summary,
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
    } else if (!outcomeChanged) {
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
      && recentSinceEvidence.every(o => !o.ok || !o.outcomeChanged);
    const equivalentFailingRepeats = recentSinceEvidence.filter(o => o.coreKey === coreKey && !o.ok).length;
    const equivalentExactStaticRepeats = recentSinceEvidence.filter(o => o.sig === sig && o.ok && !o.outcomeChanged).length;
    const equivalentStaticCoreRepeats = recentSinceEvidence.filter(o => o.coreKey === coreKey && o.ok && !o.outcomeChanged).length;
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

  recordInterventionRound({ round, code, message, indicator, rootCause = '', alternativeStrategy = '', accepted = false, rejectionReason = '' } = {}) {
    const entry = {
      round: Number(round) || this.interventionHistory.length + 1,
      code: String(code || 'AGENT_LOOP_STUCK'),
      message: redact(String(message || '')).slice(0, 300),
      indicator: String(indicator || 'loop_detected'),
      ...(rootCause ? { rootCause: redact(String(rootCause)).slice(0, 260) } : {}),
      ...(alternativeStrategy ? { alternativeStrategy: redact(String(alternativeStrategy)).slice(0, 260) } : {}),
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

    const round = Number(loopWarning.round || this.interventionHistory.length || 1);
    const failedList = this.getFailedApproachesSummary(8);

    const whatIsRepeating = loopWarning.message
      || (failedList[0] ? `${failedList[0].summary} failed ${failedList[0].count}x` : 'Repeated unproductive execution steps');
    const whyFailing = recentErrors.length > 0
      ? recentErrors.map(e => `${e.tool}: ${e.code || e.status}${e.outcomeHint ? ` (${e.outcomeHint.slice(0, 90)})` : ''}`).slice(-3).join('; ')
      : (failedList[0]?.lastErrorMessage || loopWarning.message || 'No measurable state progress was produced.');

    return {
      goal: redact(String(goal || '')).slice(0, 500),
      triggerCode: loopWarning.code || 'AGENT_LOOP_STUCK',
      triggerIndicator: loopWarning.indicator || 'loop_detected',
      whatIsRepeating: redact(String(whatIsRepeating)).slice(0, 280),
      whyFailing: redact(String(whyFailing)).slice(0, 320),
      achievedWork: achieved,
      remainingWork: [...new Set(remaining)],
      planSummary: planSummary.total > 0 ? { completed: planSummary.completed, total: planSummary.total, open: planSummary.open, activeStep: activeStep?.title || null } : null,
      todoSummary: todoSummary.total > 0 ? { completed: todoSummary.completed, total: todoSummary.total, open: todoSummary.open, activeTodo: activeTodo?.title || null } : null,
      failedApproaches: failedList,
      recentErrors,
      recentFindings,
      previousInterventions: this.interventionHistory.slice(-4),
      round,
      maxRounds: Math.max(1, Number(maxRounds) || this.policy.maxInterventionRounds),
      remainingBudget: Math.max(0, (Number(maxRounds) || this.policy.maxInterventionRounds) - round)
    };
  }
}

export function extractStructuredInterventionResponse(rawValue) {
  if (!rawValue || typeof rawValue !== 'object') {
    return {
      analysis: '',
      rootCause: '',
      alternativeStrategy: '',
      userUpdate: '',
      candidateProposal: rawValue
    };
  }
  const analysis = typeof rawValue.analysis === 'string' ? rawValue.analysis.trim() : '';
  const rootCause = typeof rawValue.rootCause === 'string'
    ? rawValue.rootCause.trim()
    : (typeof rawValue.root_cause === 'string' ? rawValue.root_cause.trim() : '');
  const alternativeStrategy = typeof rawValue.alternativeStrategy === 'string'
    ? rawValue.alternativeStrategy.trim()
    : (typeof rawValue.alternative_strategy === 'string'
      ? rawValue.alternative_strategy.trim()
      : (typeof rawValue.strategy === 'string' ? rawValue.strategy.trim() : ''));
  const userUpdate = typeof rawValue.userUpdate === 'string'
    ? rawValue.userUpdate.trim()
    : (typeof rawValue.user_update === 'string' ? rawValue.user_update.trim() : '');

  const nextAction = rawValue.nextAction && typeof rawValue.nextAction === 'object'
    ? rawValue.nextAction
    : (rawValue.next_action && typeof rawValue.next_action === 'object'
      ? rawValue.next_action
      : (rawValue.proposal && typeof rawValue.proposal === 'object' ? rawValue.proposal : null));

  if (nextAction) {
    return {
      analysis,
      rootCause,
      alternativeStrategy,
      userUpdate,
      candidateProposal: {
        ...nextAction,
        ...(userUpdate && !nextAction.userUpdate ? { userUpdate } : {}),
        ...(alternativeStrategy && !nextAction.intent ? { intent: alternativeStrategy } : {})
      }
    };
  }

  return {
    analysis,
    rootCause,
    alternativeStrategy,
    userUpdate,
    candidateProposal: rawValue
  };
}

function classifyDifference({ call, failedApproaches = [], previousSig = '' }) {
  if (!call || !call.tool) return 'none';
  const tool = String(call.tool || '').trim();
  const { coreKey } = extractCoreApproachFingerprint(tool, call.arguments);
  const sig = computeSemanticSignature(tool, call.arguments);

  if (tool === 'diagnose') return 'diagnostic_investigation';
  if (tool === 'read_file' || tool === 'list_files') {
    const failedSameTool = failedApproaches.some(f => f.coreKey === coreKey && !f.unlockedByNewEvidence);
    if (!failedSameTool) return 'diagnostic_investigation';
  }
  const previousTools = new Set(failedApproaches.map(f => f.tool));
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
 * rather than resetting counters to repeat the same broken action.
 */
export function evaluateAlternativeStrategy({
  proposal,
  trippedSignature = '',
  blockedSignatures = new Set(),
  failedApproaches = [],
  tracker = null,
  isTodoOnlyFn = null,
  rationale = {}
} = {}) {
  if (!proposal || typeof proposal !== 'object') {
    return { isGenuineAlternative: false, rejectionCategory: 'invalid_proposal', differenceType: 'none', reason: 'Missing recovery proposal.' };
  }

  if (['plan_review', 'progress'].includes(proposal.type)) {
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
      strategySummary: proposal.type === 'final' ? 'Conclude with verified findings' : (proposal.type === 'clarification' ? 'Request targeted user clarification' : 'Complete silently'),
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
    return {
      isGenuineAlternative: false,
      rejectionCategory: 'meta_churn',
      differenceType: 'none',
      reason: 'TODO-only call is not an execution recovery strategy.'
    };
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
      return {
        isGenuineAlternative: false,
        rejectionCategory: 'repeated_stagnant_approach',
        differenceType: 'none',
        reason: `Approach "${summary}" repeatedly yielded identical stagnant output without new evidence; try a different target, tool, or final answer.`
      };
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
        // Exception: explicit diagnostic read_file on a different line range when no file-read failure happened is allowed;
        // otherwise repeating the same failing core command/operation without new evidence is rejected.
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
    ? classifyDifference({ call: calls[0], failedApproaches: failedList, previousSig: trippedSignature })
    : (calls.length > 1 && failedList.some(f => calls.some(c => c.tool !== f.tool))
      ? 'tool_switch'
      : classifyDifference({ call: calls[0], failedApproaches: failedList, previousSig: trippedSignature }));

  const strategySummary = rationale?.alternativeStrategy
    || calls.map(c => extractCoreApproachFingerprint(c.tool, c.arguments).summary).join(' -> ');

  return {
    isGenuineAlternative: true,
    rejectionCategory: null,
    differenceType: diffType === 'none' ? 'assumption_revision' : diffType,
    strategySummary: String(strategySummary).slice(0, 240),
    reason: `Accepted alternative strategy (${diffType}).`
  };
}

export function buildLoopInterventionPrompt({
  evidence,
  baseTaskPrompt = '',
  commPromptSection = '',
  rejectionFeedback = ''
} = {}) {
  const lines = [
    baseTaskPrompt,
    commPromptSection,
    '',
    '## REASONING INTERVENTION REQUIRED (EXECUTION INTERRUPTED — NOT PAUSED)',
    `You entered an unproductive execution loop (recovery round ${evidence.round}/${evidence.maxRounds}, trigger: ${evidence.triggerCode}).`,
    `What is repeating: ${evidence.whatIsRepeating}`,
    `Why it is failing: ${evidence.whyFailing}`,
    evidence.achievedWork?.length
      ? `Already accomplished (preserve this work): ${evidence.achievedWork.join('; ')}`
      : 'Already accomplished: No verified milestones completed yet.',
    evidence.remainingWork?.length
      ? `Remaining objective items: ${evidence.remainingWork.join('; ')}`
      : '',
    evidence.failedApproaches?.length
      ? `Failed approaches to AVOID unless new evidence justifies retrying:\n${evidence.failedApproaches.map(f => `- ${f.summary} (failed ${f.count}x: ${f.lastErrorCode}${f.lastErrorMessage ? ` - ${f.lastErrorMessage.slice(0, 120)}` : ''})`).join('\n')}`
      : '',
    evidence.recentFindings?.length
      ? `Verified findings so far:\n${evidence.recentFindings.map(r => `- [s${r.step}] ${r.tool}: ${r.preview.slice(0, 160)}`).join('\n')}`
      : '',
    rejectionFeedback ? `Previous recovery proposal rejected: ${rejectionFeedback}` : '',
    '',
    'INSTRUCTIONS FOR RECOVERY:',
    '1. Do NOT repeat any failed/tripped action above, and do NOT emit empty plans or progress chatter.',
    '2. Reassess the original goal against what is already done.',
    '3. Choose ONE genuinely different alternative strategy:',
    '   - Switch to a different tool or method,',
    '   - Investigate the root cause with diagnostics (`diagnose`, `read_file`, targeted inspection),',
    '   - Break the failing operation into smaller, safer steps,',
    '   - Revisit faulty assumptions/arguments,',
    '   - Or, if truly blocked by missing external info/permissions, return a clear honest `final` or `clarification` explaining the exact blocker.',
    '4. Respond with either a direct valid action proposal (e.g. tool_call / tool_calls / final / clarification) OR JSON envelope {"analysis":"why it failed","rootCause":"...","alternativeStrategy":"what changes","userUpdate":"optional concise natural update","nextAction":{...}}.'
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
