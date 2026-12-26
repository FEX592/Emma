import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { normalizeTodoStatus, todoTitleFingerprint } from './todo.mjs';
import { buildProgressContextFromTaskMemory } from './task-memory.mjs';

export const VALID_STEP_STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'blocked', 'skipped'];
const STEP_STATUS_SET = new Set(VALID_STEP_STATUSES);
const CLOSED_STEP_STATUSES = new Set(['completed', 'skipped']);
const TERMINAL_STEP_STATUSES = new Set(['completed', 'skipped', 'failed']);

export const MAX_EXECUTION_STEPS = 40;
export const MAX_OUTBOUND_LEDGER_ENTRIES = 120;

export const VALID_OUTBOUND_STATUSES = new Set(['pending', 'sent', 'failed', 'blocked']);

export const VALID_TASK_TRANSITIONS = Object.freeze({
  queued: new Set(['queued', 'running', 'paused', 'completed', 'failed', 'cancelled']),
  running: new Set(['running', 'reasoning_intervention', 'recovering', 'paused', 'completed', 'failed', 'cancelled']),
  reasoning_intervention: new Set(['reasoning_intervention', 'recovering', 'running', 'paused', 'completed', 'failed', 'cancelled']),
  recovering: new Set(['recovering', 'reasoning_intervention', 'running', 'paused', 'completed', 'failed', 'cancelled']),
  paused: new Set(['paused', 'queued', 'running', 'completed', 'failed', 'cancelled']),
  failed: new Set(['failed', 'queued', 'completed', 'cancelled']),
  cancelled: new Set(['cancelled', 'queued']),
  completed: new Set(['completed', 'queued'])
});

function sanitizeText(value, maxLen = 500, redactFn = null) {
  let clean = String(value ?? '').trim();
  if (!clean) return '';
  if (typeof redactFn === 'function') clean = String(redactFn(clean));
  return clean.slice(0, maxLen);
}

export function normalizeStepStatus(rawStatus, fallback = 'pending') {
  const lower = String(rawStatus ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!lower) return STEP_STATUS_SET.has(fallback) ? fallback : 'pending';
  if (lower === 'failed' || lower === 'error' || lower === 'errored' || lower === 'fail') return 'failed';
  if (STEP_STATUS_SET.has(lower)) return lower;
  return normalizeTodoStatus(lower, fallback);
}

export function isStepStatusClosed(status) {
  return CLOSED_STEP_STATUSES.has(normalizeStepStatus(status, 'pending'));
}

export function isStepStatusTerminal(status) {
  return TERMINAL_STEP_STATUSES.has(normalizeStepStatus(status, 'pending'));
}

export function canTransitionTaskStatus(fromStatus, toStatus, { explicitRetry = false } = {}) {
  const from = String(fromStatus || '').trim().toLowerCase();
  const to = String(toStatus || '').trim().toLowerCase();
  const allowed = VALID_TASK_TRANSITIONS[from];
  if (!allowed) return false;
  if (!allowed.has(to)) return false;
  if ((from === 'completed' || from === 'cancelled') && to === 'queued' && !explicitRetry) {
    return false;
  }
  return true;
}

export function assertValidTaskTransition(fromStatus, toStatus, { explicitRetry = false, action = '' } = {}) {
  if (!canTransitionTaskStatus(fromStatus, toStatus, { explicitRetry })) {
    const label = action ? ` via "${action}"` : '';
    throw Object.assign(
      new Error(`Cannot transition task from "${fromStatus}" to "${toStatus}"${label}.`),
      { code: 'TASK_INVALID_STATE' }
    );
  }
  return true;
}

export function normalizeExecutionStep(raw, index = 0, { now = new Date().toISOString(), redactFn = null } = {}) {
  if (raw === null || raw === undefined) return null;
  const isObj = typeof raw === 'object' && !Array.isArray(raw);
  const rawTitle = isObj
    ? (raw.title || raw.description || raw.step || raw.goal || raw.action || '')
    : String(raw);
  const title = sanitizeText(rawTitle, 240, redactFn);
  if (!title) return null;

  const rawDesc = isObj ? (raw.description || raw.title || title) : title;
  const description = sanitizeText(rawDesc, 500, redactFn) || title;
  const rawId = isObj && (raw.id ?? raw.stepId ?? raw.step_id);
  const id = rawId && String(rawId).trim()
    ? sanitizeText(rawId, 64)
    : `s${index + 1}`;
  const orderNum = isObj && Number.isFinite(Number(raw.order)) && Number(raw.order) >= 1
    ? Math.floor(Number(raw.order))
    : index + 1;
  const status = normalizeStepStatus(isObj ? raw.status : 'pending', 'pending');
  const tool = isObj && raw.tool ? sanitizeText(raw.tool, 80) : null;
  const action = isObj && raw.action ? sanitizeText(raw.action, 80) : null;
  const target = isObj && (raw.target || raw.recipient || raw.jid)
    ? sanitizeText(raw.target || raw.recipient || raw.jid, 180, redactFn)
    : null;
  const expectedOutcome = isObj && (raw.expectedOutcome || raw.expected_outcome || raw.successCriteria || raw.criteria)
    ? sanitizeText(raw.expectedOutcome || raw.expected_outcome || raw.successCriteria || raw.criteria, 300, redactFn)
    : null;
  const dependsOn = isObj && Array.isArray(raw.dependsOn)
    ? [...new Set(raw.dependsOn.map(v => sanitizeText(v, 64)).filter(Boolean))].slice(0, 12)
    : [];
  const outboundRefs = isObj && Array.isArray(raw.outboundRefs)
    ? [...new Set(raw.outboundRefs.map(v => sanitizeText(v, 120)).filter(Boolean))].slice(0, 20)
    : [];
  const evidence = isObj && (raw.evidence ?? raw.findings)
    ? sanitizeText(raw.evidence ?? raw.findings, 500, redactFn)
    : '';
  const notes = isObj && (raw.notes ?? raw.note)
    ? sanitizeText(raw.notes ?? raw.note, 500, redactFn)
    : '';
  const error = isObj && raw.error
    ? sanitizeText(raw.error, 400, redactFn)
    : null;
  const attempts = isObj && Number.isFinite(Number(raw.attempts)) && Number(raw.attempts) >= 0
    ? Math.floor(Number(raw.attempts))
    : (status === 'in_progress' || status === 'completed' || status === 'failed' ? 1 : 0);
  const allowParallel = Boolean(isObj && raw.allowParallel === true);
  const startedAt = isObj && raw.startedAt
    ? String(raw.startedAt).slice(0, 64)
    : (status === 'in_progress' ? now : null);
  const completedAt = isObj && raw.completedAt
    ? String(raw.completedAt).slice(0, 64)
    : (CLOSED_STEP_STATUSES.has(status) ? now : null);
  const updatedAt = isObj && raw.updatedAt ? String(raw.updatedAt).slice(0, 64) : now;
  const isOutboundStep = Boolean(
    isObj && raw.isOutbound !== false && (
      raw.isOutbound === true
      || ['send_text', 'send_media', 'send_file', 'send_poll', 'vote_poll', 'send_interactive', 'send_location', 'forward_message', 'interact_message', 'react', 'send_vcard', 'send_event'].includes(String(action || ''))
      || (tool === 'whatsapp_operation' && target)
      || (Boolean(target) && /\b(?:send|notify|message|dm|forward|post|broadcast|share\s+with|deliver|reply\s+to|follow\s*up\s+with)\b/i.test(title))
    )
  );

  return {
    id,
    order: orderNum,
    title,
    description,
    ...(tool ? { tool } : {}),
    ...(action ? { action } : {}),
    ...(target ? { target } : {}),
    ...(expectedOutcome ? { expectedOutcome } : {}),
    ...(allowParallel ? { allowParallel: true } : {}),
    ...(isOutboundStep ? { isOutbound: true } : {}),
    status,
    dependsOn,
    outboundRefs,
    ...(evidence ? { evidence } : {}),
    ...(notes ? { notes } : {}),
    ...(error ? { error } : {}),
    attempts,
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    updatedAt
  };
}

export function normalizeExecutionPlan(rawPlan, { now = new Date().toISOString(), redactFn = null } = {}) {
  const list = Array.isArray(rawPlan)
    ? rawPlan
    : (Array.isArray(rawPlan?.steps) ? rawPlan.steps : []);
  if (!list.length) return [];
  const usedIds = new Set();
  const normalized = [];
  for (let i = 0; i < list.length && normalized.length < MAX_EXECUTION_STEPS; i += 1) {
    const step = normalizeExecutionStep(list[i], normalized.length, { now, redactFn });
    if (!step) continue;
    let uniqueId = step.id;
    let suffix = 2;
    while (usedIds.has(uniqueId.toLowerCase())) {
      uniqueId = `${step.id}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(uniqueId.toLowerCase());
    normalized.push({
      ...step,
      id: uniqueId,
      order: normalized.length + 1
    });
  }
  return normalized;
}

export function summarizeExecutionPlan(plan) {
  const steps = Array.isArray(plan) ? plan : (Array.isArray(plan?.steps) ? plan.steps : []);
  const counts = { total: 0, pending: 0, in_progress: 0, completed: 0, failed: 0, blocked: 0, skipped: 0, open: 0, closed: 0 };
  const openSteps = [];
  const failedSteps = [];
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const status = normalizeStepStatus(step.status, 'pending');
    counts.total += 1;
    if (Object.hasOwn(counts, status)) counts[status] += 1;
    if (CLOSED_STEP_STATUSES.has(status)) {
      counts.closed += 1;
    } else {
      counts.open += 1;
      openSteps.push({
        id: step.id,
        order: step.order,
        title: String(step.title || step.description || '').slice(0, 180),
        status,
        ...(step.target ? { target: step.target } : {}),
        ...(step.tool ? { tool: step.tool } : {}),
        ...(step.error ? { error: step.error } : {})
      });
    }
    if (status === 'failed') {
      failedSteps.push({
        id: step.id,
        order: step.order,
        title: String(step.title || step.description || '').slice(0, 180),
        ...(step.error ? { error: step.error } : {})
      });
    }
  }
  const activeStep = getActiveExecutionStep(steps);
  const progressPct = estimateExecutionProgressPct(steps);
  return {
    ...counts,
    allDone: counts.total > 0 && counts.open === 0,
    progressPct: progressPct === null ? 0 : progressPct,
    ...(activeStep ? { activeStep } : {}),
    openSteps,
    failedSteps
  };
}

export function getActiveExecutionStep(plan) {
  const steps = Array.isArray(plan) ? plan : (Array.isArray(plan?.steps) ? plan.steps : []);
  const closedIds = new Set(
    steps.filter(s => s && CLOSED_STEP_STATUSES.has(normalizeStepStatus(s.status, 'pending'))).map(s => String(s.id || '').toLowerCase())
  );
  let firstReadyPending = null;
  let firstAnyPending = null;
  let firstFailed = null;
  let firstBlocked = null;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const status = normalizeStepStatus(step.status, 'pending');
    const summary = {
      id: step.id,
      order: step.order,
      title: String(step.title || step.description || '').slice(0, 180),
      status,
      ...(step.tool ? { tool: step.tool } : {}),
      ...(step.action ? { action: step.action } : {}),
      ...(step.target ? { target: step.target } : {}),
      ...(step.expectedOutcome ? { expectedOutcome: step.expectedOutcome } : {}),
      ...(step.isOutbound ? { isOutbound: true } : {}),
      ...(Array.isArray(step.dependsOn) && step.dependsOn.length ? { dependsOn: step.dependsOn } : {}),
      ...(Array.isArray(step.outboundRefs) && step.outboundRefs.length ? { outboundRefs: step.outboundRefs } : {}),
      attempts: Number(step.attempts || 0)
    };
    if (status === 'in_progress') return summary;
    if (status === 'pending') {
      if (!firstAnyPending) firstAnyPending = summary;
      const depsMet = !Array.isArray(step.dependsOn) || step.dependsOn.every(dep => closedIds.has(String(dep || '').toLowerCase()));
      if (!firstReadyPending && depsMet) firstReadyPending = summary;
    } else if (!firstFailed && status === 'failed') {
      firstFailed = summary;
    } else if (!firstBlocked && status === 'blocked') {
      firstBlocked = summary;
    }
  }
  return firstReadyPending || firstAnyPending || firstFailed || firstBlocked || null;
}

export function estimateExecutionProgressPct(plan) {
  const steps = Array.isArray(plan) ? plan : (Array.isArray(plan?.steps) ? plan.steps : []);
  if (!steps.length) return null;
  let score = 0;
  for (const step of steps) {
    const status = normalizeStepStatus(step?.status, 'pending');
    if (status === 'completed' || status === 'skipped') score += 1;
    else if (status === 'in_progress') score += 0.5;
    else if (status === 'blocked' || status === 'failed') score += 0.25;
  }
  return Math.max(0, Math.min(100, Math.round((score / steps.length) * 100)));
}

function findStepIndex(steps, { stepId, title, order } = {}) {
  const cleanId = String(stepId || '').trim().toLowerCase();
  if (cleanId) {
    const byId = steps.findIndex(s => String(s.id || '').trim().toLowerCase() === cleanId);
    if (byId >= 0) return byId;
  }
  if (Number.isInteger(Number(order)) && Number(order) >= 1) {
    const byOrder = steps.findIndex(s => Number(s.order) === Number(order));
    if (byOrder >= 0) return byOrder;
  }
  const fp = todoTitleFingerprint(title || '');
  if (fp) {
    const byTitle = steps.findIndex(s => todoTitleFingerprint(s.title || s.description || '') === fp);
    if (byTitle >= 0) return byTitle;
  }
  return -1;
}

function unsatisfiedDependencies(steps, step) {
  const deps = Array.isArray(step?.dependsOn) ? step.dependsOn : [];
  if (!deps.length) return [];
  const byId = new Map(steps.map(s => [String(s.id || '').toLowerCase(), s]));
  const missing = [];
  for (const dep of deps) {
    const found = byId.get(String(dep || '').toLowerCase());
    if (!found || !CLOSED_STEP_STATUSES.has(normalizeStepStatus(found.status, 'pending'))) {
      missing.push(dep);
    }
  }
  return missing;
}

export function mergeExecutionPlan(existingPlan, incomingSteps, { now = new Date().toISOString(), redactFn = null, replaceCompleted = false } = {}) {
  const existing = normalizeExecutionPlan(existingPlan, { now, redactFn });
  const incoming = normalizeExecutionPlan(incomingSteps, { now, redactFn });
  if (!incoming.length) return existing;
  if (replaceCompleted) return incoming;

  const matchedExisting = new Set();
  const merged = [];

  for (const next of incoming) {
    if (merged.length >= MAX_EXECUTION_STEPS) break;
    const fp = todoTitleFingerprint(next.title || next.description || '');
    let matchIdx = existing.findIndex((item, idx) => !matchedExisting.has(idx) && String(item.id || '').toLowerCase() === String(next.id || '').toLowerCase());
    if (matchIdx < 0 && fp) {
      matchIdx = existing.findIndex((item, idx) => !matchedExisting.has(idx) && todoTitleFingerprint(item.title || item.description || '') === fp);
    }
    if (matchIdx >= 0) {
      matchedExisting.add(matchIdx);
      const prev = existing[matchIdx];
      const prevClosed = CLOSED_STEP_STATUSES.has(prev.status);
      const status = ((prevClosed || prev.status === 'in_progress') && next.status === 'pending') ? prev.status : next.status;
      merged.push(normalizeExecutionStep({
        ...prev,
        ...next,
        id: prev.id,
        order: merged.length + 1,
        status,
        dependsOn: next.dependsOn?.length ? next.dependsOn : prev.dependsOn,
        outboundRefs: [...new Set([...(prev.outboundRefs || []), ...(next.outboundRefs || [])])],
        evidence: next.evidence || prev.evidence,
        notes: next.notes || prev.notes,
        error: status === 'completed' || status === 'skipped' ? null : (next.error || prev.error),
        attempts: Math.max(Number(prev.attempts || 0), Number(next.attempts || 0)),
        startedAt: prev.startedAt || next.startedAt,
        completedAt: CLOSED_STEP_STATUSES.has(status) ? (prev.completedAt || next.completedAt || now) : null,
        updatedAt: (status !== prev.status || (next.evidence && next.evidence !== prev.evidence)) ? now : prev.updatedAt
      }, merged.length, { now, redactFn }));
    } else {
      merged.push({ ...next, order: merged.length + 1 });
    }
  }

  // Keep completed/skipped steps (with evidence & outboundRefs) so revisions never erase finished work.
  for (let i = 0; i < existing.length && merged.length < MAX_EXECUTION_STEPS; i += 1) {
    if (matchedExisting.has(i)) continue;
    const prev = existing[i];
    if (CLOSED_STEP_STATUSES.has(prev.status) || (Array.isArray(prev.outboundRefs) && prev.outboundRefs.length > 0)) {
      merged.push({ ...prev, order: merged.length + 1 });
    }
  }

  return normalizeExecutionPlan(merged, { now, redactFn });
}

export function applyExecutionPlanAction(currentPlan, payload = {}, { now = new Date().toISOString(), redactFn = null, replaceCompleted = false, allowParallel = false } = {}) {
  const steps = normalizeExecutionPlan(currentPlan, { now, redactFn });
  const action = String(payload?.action || 'plan_get').trim().toLowerCase();

  if (action === 'plan_get' || action === 'get') {
    return { changed: false, executionPlan: steps, planSummary: summarizeExecutionPlan(steps) };
  }

  if (action === 'plan_set' || action === 'set') {
    const rawItems = Array.isArray(payload.steps) ? payload.steps
      : (Array.isArray(payload.items) ? payload.items : []);
    if (!rawItems.length) {
      throw Object.assign(new Error('plan_set requires a non-empty steps array.'), { code: 'TASK_INVALID' });
    }
    const merged = mergeExecutionPlan(steps, rawItems, { now, redactFn, replaceCompleted });
    // Enforce single active in_progress step unless explicitly marked allowParallel.
    let activeSeen = false;
    const normalized = merged.map(step => {
      if (step.status === 'in_progress' && !step.allowParallel && !allowParallel) {
        if (activeSeen) return { ...step, status: 'pending' };
        activeSeen = true;
      }
      return step;
    });
    const prevHash = computeExecutionPlanHash(steps);
    const nextHash = computeExecutionPlanHash(normalized);
    return {
      changed: prevHash !== nextHash,
      executionPlan: normalized,
      planSummary: summarizeExecutionPlan(normalized),
      planHash: nextHash
    };
  }

  if (action === 'plan_advance' || action === 'advance') {
    if (!steps.length) {
      throw Object.assign(new Error('No execution plan is defined yet; call plan_set first.'), { code: 'TASK_INVALID' });
    }
    const nextList = steps.map(s => ({ ...s }));
    const activeIdx = nextList.findIndex(s => s.status === 'in_progress');
    let completedStep = null;
    if (activeIdx >= 0) {
      const prev = nextList[activeIdx];
      const evidence = sanitizeText(payload.evidence ?? payload.findings ?? prev.evidence, 500, redactFn);
      const notes = sanitizeText(payload.notes ?? payload.note ?? prev.notes, 500, redactFn);
      nextList[activeIdx] = {
        ...prev,
        status: 'completed',
        ...(evidence ? { evidence } : {}),
        ...(notes ? { notes } : {}),
        error: null,
        completedAt: now,
        updatedAt: now
      };
      completedStep = nextList[activeIdx];
    }
    const nextFocus = getActiveExecutionStep(nextList);
    let startedStep = null;
    if (nextFocus && nextFocus.status === 'pending') {
      const startIdx = nextList.findIndex(s => s.id === nextFocus.id);
      if (startIdx >= 0 && unsatisfiedDependencies(nextList, nextList[startIdx]).length === 0) {
        nextList[startIdx] = {
          ...nextList[startIdx],
          status: 'in_progress',
          attempts: Number(nextList[startIdx].attempts || 0) + 1,
          startedAt: nextList[startIdx].startedAt || now,
          updatedAt: now
        };
        startedStep = nextList[startIdx];
      }
    }
    const changed = Boolean(completedStep || startedStep);
    return {
      changed,
      executionPlan: nextList,
      planSummary: summarizeExecutionPlan(nextList),
      ...(completedStep ? { completedStep } : {}),
      ...(startedStep ? { startedStep } : {})
    };
  }

  if (['plan_update', 'plan_step_start', 'plan_step_complete', 'plan_step_fail', 'plan_step_skip'].includes(action)) {
    if (!steps.length) {
      throw Object.assign(new Error('No execution plan is defined yet; call plan_set first.'), { code: 'TASK_INVALID' });
    }
    const targetIdx = findStepIndex(steps, {
      stepId: payload.stepId ?? payload.todoId ?? payload.id,
      title: payload.title,
      order: payload.order
    });
    if (targetIdx < 0) {
      const fallbackActive = action === 'plan_step_complete' || action === 'plan_step_fail' || action === 'plan_step_skip'
        ? steps.findIndex(s => s.status === 'in_progress')
        : (action === 'plan_step_start' ? steps.findIndex(s => s.status === 'pending' && unsatisfiedDependencies(steps, s).length === 0) : -1);
      if (fallbackActive < 0) {
        throw Object.assign(
          new Error(`Execution step "${payload.stepId || payload.todoId || payload.title || '(missing)'}" was not found.`),
          { code: 'TASK_INVALID' }
        );
      }
      return applyExecutionPlanAction(steps, { ...payload, stepId: steps[fallbackActive].id }, { now, redactFn, replaceCompleted, allowParallel });
    }

    const prev = steps[targetIdx];
    const desiredStatus = action === 'plan_step_start' ? 'in_progress'
      : action === 'plan_step_complete' ? 'completed'
      : action === 'plan_step_fail' ? 'failed'
      : action === 'plan_step_skip' ? 'skipped'
      : normalizeStepStatus(payload.status ?? payload.todoStatus, prev.status);

    if (desiredStatus === 'in_progress') {
      const missingDeps = unsatisfiedDependencies(steps, prev);
      if (missingDeps.length > 0) {
        throw Object.assign(
          new Error(`Step "${prev.id}" cannot start yet; waiting on step(s): ${missingDeps.join(', ')}.`),
          { code: 'TASK_INVALID_STATE' }
        );
      }
      const otherActive = steps.find((s, idx) => idx !== targetIdx && s.status === 'in_progress' && !s.allowParallel && !prev.allowParallel && !allowParallel && payload.allowParallel !== true);
      if (otherActive) {
        throw Object.assign(
          new Error(`Step "${otherActive.id}" ("${otherActive.title}") is already in_progress. Complete, fail, block, or skip it before starting "${prev.id}".`),
          { code: 'TASK_INVALID_STATE' }
        );
      }
    }

    const evidence = sanitizeText(payload.evidence ?? payload.findings ?? prev.evidence, 500, redactFn);
    const notes = sanitizeText(payload.notes ?? payload.note ?? prev.notes, 500, redactFn);
    const errText = desiredStatus === 'failed'
      ? sanitizeText(payload.error ?? payload.reason ?? payload.notes ?? payload.note ?? prev.error ?? 'Step failed', 400, redactFn)
      : (CLOSED_STEP_STATUSES.has(desiredStatus) ? null : prev.error);
    const extraRefs = Array.isArray(payload.outboundRefs)
      ? payload.outboundRefs.map(r => sanitizeText(r, 120)).filter(Boolean)
      : (payload.outboundRef ? [sanitizeText(payload.outboundRef, 120)].filter(Boolean) : []);
    const nextStep = normalizeExecutionStep({
      ...prev,
      status: desiredStatus,
      ...(payload.title !== undefined && String(payload.title).trim() ? { title: payload.title } : {}),
      ...(payload.target !== undefined ? { target: payload.target } : {}),
      ...(payload.expectedOutcome !== undefined ? { expectedOutcome: payload.expectedOutcome } : {}),
      evidence,
      notes,
      error: errText,
      outboundRefs: [...new Set([...(prev.outboundRefs || []), ...extraRefs])],
      attempts: (desiredStatus === 'in_progress' && prev.status !== 'in_progress')
        ? Number(prev.attempts || 0) + 1
        : Number(prev.attempts || 0),
      startedAt: desiredStatus === 'in_progress' ? (prev.startedAt || now) : prev.startedAt,
      completedAt: CLOSED_STEP_STATUSES.has(desiredStatus) ? now : null,
      updatedAt: now
    }, targetIdx, { now, redactFn });

    const nextList = [...steps];
    nextList[targetIdx] = nextStep;
    const changed = JSON.stringify(prev) !== JSON.stringify(nextStep);
    return {
      changed,
      updated: nextStep,
      previousStatus: prev.status,
      executionPlan: nextList,
      planSummary: summarizeExecutionPlan(nextList)
    };
  }

  throw Object.assign(new Error(`Unsupported execution plan action "${action}".`), { code: 'TASK_INVALID' });
}

export function projectExecutionPlanToTodos(plan, { now = new Date().toISOString(), redactFn = null } = {}) {
  const steps = normalizeExecutionPlan(plan, { now, redactFn });
  return steps.map(step => ({
    id: step.id,
    title: step.title,
    status: step.status === 'failed' ? 'blocked' : step.status,
    priority: 'normal',
    source: 'plan',
    ...(step.tool ? { tool: step.tool } : {}),
    ...(step.evidence ? { evidence: step.evidence } : {}),
    ...(step.notes || step.error ? { notes: step.notes || step.error } : {}),
    updatedAt: step.updatedAt || now
  }));
}

export function reconcileExecutionPlanWithTodos(plan, todoList, { now = new Date().toISOString() } = {}) {
  const steps = Array.isArray(plan) ? plan : [];
  const todos = Array.isArray(todoList) ? todoList : [];
  if (!steps.length || !todos.length) return steps;
  return steps.map(step => {
    if (!step || typeof step !== 'object') return step;
    const sid = String(step.id || '').trim().toLowerCase();
    const fp = todoTitleFingerprint(step.title || step.description || '');
    const match = todos.find(item => {
      if (!item || typeof item !== 'object') return false;
      if (sid && String(item.id || '').trim().toLowerCase() === sid) return true;
      return Boolean(fp && todoTitleFingerprint(item.title) === fp);
    });
    if (!match) return step;
    const todoStatus = normalizeTodoStatus(match.status, step.status || 'pending');
    const nextStatus = (step.status === 'failed' && todoStatus === 'blocked') ? 'failed' : todoStatus;
    return {
      ...step,
      status: nextStatus,
      ...(match.evidence ? { evidence: match.evidence } : {}),
      ...(match.notes ? { notes: match.notes } : {}),
      ...(CLOSED_STEP_STATUSES.has(nextStatus) && !step.completedAt ? { completedAt: now } : {})
    };
  });
}

export function computeExecutionPlanHash(plan) {
  const steps = normalizeExecutionPlan(plan);
  const canonical = steps.map(s => ({
    id: s.id,
    order: s.order,
    title: todoTitleFingerprint(s.title),
    status: s.status,
    tool: s.tool || '',
    target: s.target || '',
    dependsOn: s.dependsOn || []
  }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function hasDistinctMultiOutboundPlan(plan) {
  const steps = Array.isArray(plan) ? plan : [];
  const outboundSteps = steps.filter(s => s && (s.isOutbound === true || ['send_text', 'send_media', 'send_file', 'send_poll', 'send_interactive', 'forward_message', 'interact_message'].includes(String(s.action || ''))));
  return outboundSteps.length >= 2;
}

// --- Multi-outbound delivery ledger ---

export function computeOutboundTextHash(text) {
  const norm = String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!norm) return '';
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

export function normalizeOutboundLedger(rawLog, { redactFn = null } = {}) {
  if (!Array.isArray(rawLog)) return [];
  const out = [];
  for (let i = 0; i < rawLog.length; i += 1) {
    const item = rawLog[i];
    if (!item || typeof item !== 'object') continue;
    const status = VALID_OUTBOUND_STATUSES.has(String(item.status || '').toLowerCase())
      ? String(item.status).toLowerCase()
      : 'pending';
    out.push({
      id: sanitizeText(item.id || `out_${i + 1}`, 80),
      seq: Number.isFinite(Number(item.seq)) && Number(item.seq) >= 1 ? Math.floor(Number(item.seq)) : (i + 1),
      ...(item.stepId ? { stepId: sanitizeText(item.stepId, 64) } : {}),
      operation: sanitizeText(item.operation || item.kind || 'send', 64),
      kind: sanitizeText(item.kind || item.operation || 'send', 40),
      ...(item.targetJid ? { targetJid: sanitizeText(item.targetJid, 160).toLowerCase() } : {}),
      ...(item.recipientLabel ? { recipientLabel: sanitizeText(item.recipientLabel, 120, redactFn) } : {}),
      ...(item.messageId ? { messageId: sanitizeText(item.messageId, 120) } : {}),
      ...(item.quotedMessageId ? { quotedMessageId: sanitizeText(item.quotedMessageId, 120) } : {}),
      ...(item.textHash ? { textHash: sanitizeText(item.textHash, 64) } : {}),
      ...(item.textPreview ? { textPreview: sanitizeText(item.textPreview, 180, redactFn) } : {}),
      ...(item.dedupeKey ? { dedupeKey: sanitizeText(item.dedupeKey, 240) } : {}),
      status,
      ...(item.errorCode ? { errorCode: sanitizeText(item.errorCode, 80) } : {}),
      ...(item.error ? { error: sanitizeText(item.error, 240, redactFn) } : {}),
      createdAt: item.createdAt ? String(item.createdAt).slice(0, 64) : new Date().toISOString(),
      ...(item.sentAt ? { sentAt: String(item.sentAt).slice(0, 64) } : {}),
      updatedAt: item.updatedAt ? String(item.updatedAt).slice(0, 64) : new Date().toISOString()
    });
  }
  return out.slice(-MAX_OUTBOUND_LEDGER_ENTRIES);
}

export function createOutboundLedgerEntry({
  seq = 1,
  stepId = null,
  operation = 'send_text',
  kind = 'send_text',
  targetJid = '',
  recipientLabel = '',
  messageId = null,
  quotedMessageId = null,
  text = '',
  dedupeKey = '',
  status = 'sent',
  errorCode = null,
  error = null,
  now = new Date().toISOString(),
  redactFn = null
} = {}) {
  const safeStatus = VALID_OUTBOUND_STATUSES.has(String(status || '').toLowerCase())
    ? String(status).toLowerCase()
    : 'pending';
  const textHash = computeOutboundTextHash(text);
  const textPreview = sanitizeText(text, 180, redactFn);
  const cleanTarget = sanitizeText(targetJid, 160).toLowerCase();
  const cleanDedupe = sanitizeText(dedupeKey, 240)
    || [kind || operation, cleanTarget || 'current', textHash || (messageId ? String(messageId) : `seq${seq}`)].join(':');
  return {
    id: `out_${seq}_${cleanDedupe.slice(-12).replace(/[^a-z0-9]/gi, '') || 'x'}`,
    seq,
    ...(stepId ? { stepId: sanitizeText(stepId, 64) } : {}),
    operation: sanitizeText(operation, 64),
    kind: sanitizeText(kind, 40),
    ...(cleanTarget ? { targetJid: cleanTarget } : {}),
    ...(recipientLabel ? { recipientLabel: sanitizeText(recipientLabel, 120, redactFn) } : {}),
    ...(messageId ? { messageId: sanitizeText(messageId, 120) } : {}),
    ...(quotedMessageId ? { quotedMessageId: sanitizeText(quotedMessageId, 120) } : {}),
    ...(textHash ? { textHash } : {}),
    ...(textPreview ? { textPreview } : {}),
    dedupeKey: cleanDedupe,
    status: safeStatus,
    ...(errorCode ? { errorCode: sanitizeText(errorCode, 80) } : {}),
    ...(error ? { error: sanitizeText(error, 240, redactFn) } : {}),
    createdAt: now,
    ...(safeStatus === 'sent' ? { sentAt: now } : {}),
    updatedAt: now
  };
}

export function upsertOutboundLedgerEntry(ledger, rawEntry, { now = new Date().toISOString(), redactFn = null } = {}) {
  const list = normalizeOutboundLedger(ledger, { redactFn });
  const nextSeq = list.reduce((max, item) => Math.max(max, Number(item.seq || 0)), 0) + 1;
  const entry = createOutboundLedgerEntry({ ...rawEntry, seq: rawEntry.seq || nextSeq, now, redactFn });
  const matchIdx = list.findIndex(item =>
    (rawEntry.id && item.id === rawEntry.id)
    || (entry.messageId && item.messageId && item.messageId === entry.messageId)
    || (entry.dedupeKey && item.dedupeKey === entry.dedupeKey && (item.status === 'pending' || entry.status === item.status))
  );
  if (matchIdx >= 0) {
    const prev = list[matchIdx];
    const updated = {
      ...prev,
      ...entry,
      id: prev.id,
      seq: prev.seq,
      createdAt: prev.createdAt,
      sentAt: entry.status === 'sent' ? (prev.sentAt || now) : prev.sentAt,
      updatedAt: now
    };
    const nextList = [...list];
    nextList[matchIdx] = updated;
    return { ledger: nextList.slice(-MAX_OUTBOUND_LEDGER_ENTRIES), entry: updated, updated: true };
  }
  const nextList = [...list, entry].slice(-MAX_OUTBOUND_LEDGER_ENTRIES);
  return { ledger: nextList, entry, updated: false };
}

export function summarizeOutboundLedger(ledger) {
  const list = Array.isArray(ledger) ? ledger : [];
  const counts = { total: 0, sent: 0, failed: 0, pending: 0, blocked: 0 };
  const recipients = new Set();
  const byStep = {};
  const failedItems = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    counts.total += 1;
    if (Object.hasOwn(counts, item.status)) counts[item.status] += 1;
    if (item.targetJid) recipients.add(item.targetJid);
    if (item.stepId) {
      byStep[item.stepId] = byStep[item.stepId] || { sent: 0, failed: 0, pending: 0, blocked: 0 };
      if (Object.hasOwn(byStep[item.stepId], item.status)) byStep[item.stepId][item.status] += 1;
    }
    if (item.status === 'failed') {
      failedItems.push({
        id: item.id,
        ...(item.stepId ? { stepId: item.stepId } : {}),
        operation: item.operation,
        ...(item.targetJid ? { targetJid: item.targetJid } : {}),
        ...(item.errorCode ? { errorCode: item.errorCode } : {}),
        ...(item.error ? { error: item.error } : {})
      });
    }
  }
  return {
    ...counts,
    distinctRecipients: recipients.size,
    byStep,
    failedItems
  };
}

export function findDeliveredOutboundMatch(ledger, { targetJid = '', operation = '', text = '', dedupeKey = '' } = {}) {
  const list = Array.isArray(ledger) ? ledger : [];
  const cleanTarget = String(targetJid || '').trim().toLowerCase();
  const cleanOp = String(operation || '').trim().toLowerCase();
  const textHash = computeOutboundTextHash(text);
  const cleanKey = String(dedupeKey || '').trim();
  return list.find(item => {
    if (!item || item.status !== 'sent') return false;
    if (cleanKey && item.dedupeKey === cleanKey) return true;
    if (cleanTarget && textHash && item.targetJid === cleanTarget && item.textHash === textHash && (!cleanOp || item.operation.toLowerCase() === cleanOp)) {
      return true;
    }
    return false;
  }) || null;
}

export function attachOutboundRefToStep(plan, stepId, outboundId) {
  if (!Array.isArray(plan) || !stepId || !outboundId) return plan;
  return plan.map(step => {
    if (!step || String(step.id || '').toLowerCase() !== String(stepId).toLowerCase()) return step;
    const refs = Array.isArray(step.outboundRefs) ? step.outboundRefs : [];
    if (refs.includes(outboundId)) return step;
    return { ...step, outboundRefs: [...refs, outboundId].slice(-20) };
  });
}

// --- Mid-task user progress update policy ---

export function isProgressTextDuplicate(candidateText, recentTexts = []) {
  const norm = String(candidateText || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  if (!norm) return true;
  return recentTexts.some(prev => {
    const pNorm = String(prev || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
    return pNorm === norm;
  });
}

export function shouldEmitMidTaskUpdate({
  reason = 'elapsed_work', // 'step_milestone' | 'elapsed_work' | 'retry_or_blocker' | 'explicit_progress'
  enabled = true,
  quietAction = false,
  pureVoiceRequest = false,
  now = Date.now(),
  taskStartedAtMs = now,
  lastUpdateAtMs = 0,
  updatesSent = 0,
  maxUpdates = 4,
  minCooldownMs = 10_000,
  blockerCooldownMs = 6_000,
  elapsedTriggerMs = 12_000,
  step = 0,
  toolResultsCount = 0,
  planSummary = null,
  candidateText = '',
  recentProgressTexts = []
} = {}) {
  if (!enabled) return { shouldSend: false, reason: 'disabled' };
  if (quietAction) return { shouldSend: false, reason: 'quiet_action' };
  if (pureVoiceRequest) return { shouldSend: false, reason: 'pure_voice' };
  if (updatesSent >= maxUpdates) return { shouldSend: false, reason: 'max_updates_reached' };

  const cooldown = reason === 'retry_or_blocker' ? blockerCooldownMs : minCooldownMs;
  if (lastUpdateAtMs > 0 && (now - lastUpdateAtMs) < cooldown) {
    return { shouldSend: false, reason: 'cooldown' };
  }
  if (candidateText && isProgressTextDuplicate(candidateText, recentProgressTexts)) {
    return { shouldSend: false, reason: 'duplicate_text' };
  }

  if (reason === 'explicit_progress') {
    return { shouldSend: true, reason: 'explicit_progress' };
  }
  if (reason === 'retry_or_blocker') {
    return { shouldSend: true, reason: 'retry_or_blocker' };
  }
  if (reason === 'step_milestone') {
    const total = Number(planSummary?.total || 0);
    const closed = Number(planSummary?.closed || 0);
    if (total < 2) return { shouldSend: false, reason: 'single_step_plan' };
    if (planSummary?.allDone) return { shouldSend: false, reason: 'plan_already_complete' };
    if (closed < 1 && !planSummary?.activeStep) return { shouldSend: false, reason: 'no_milestone_yet' };
    return { shouldSend: true, reason: 'step_milestone' };
  }
  if (reason === 'elapsed_work') {
    const elapsedTotal = now - taskStartedAtMs;
    if (step < 3 || toolResultsCount < 2) return { shouldSend: false, reason: 'too_early' };
    if (elapsedTotal < elapsedTriggerMs) return { shouldSend: false, reason: 'below_elapsed_threshold' };
    return { shouldSend: true, reason: 'elapsed_work' };
  }
  return { shouldSend: false, reason: 'unknown_reason' };
}

const GENERIC_PROGRESS_PATTERNS = [
  /^still working(?:\s+through|\s+on)?\s+(?:this|it)\b/i,
  /^still on it\b/i,
  /^working on it\b/i,
  /^checking things\b/i,
  /^just a (?:sec|second|moment)\b/i,
  /^hang tight\b/i,
  /^almost done\b/i,
  /^will drop the full result\b/i,
  /^i'?ll update you (?:shortly|soon|once it'?s done)\b/i
];

export function isGenericProgressFiller(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  const wordCount = clean.split(/\s+/).filter(Boolean).length;
  if (GENERIC_PROGRESS_PATTERNS.some(re => re.test(clean)) && wordCount <= 16) {
    return true;
  }
  return false;
}

function summarizeRecentActionForUpdate(ctx = {}) {
  const actions = Array.isArray(ctx.recentActions) ? ctx.recentActions : [];
  if (actions.length === 0) return '';
  const latest = actions[actions.length - 1];
  if (!latest) return '';
  const shortTarget = latest.target
    ? (latest.target.includes('/') ? basename(latest.target.split(':')[0]) : latest.target.slice(0, 48))
    : '';
  if (latest.status === 'error' || latest.status === 'nonzero') {
    const errText = sanitizeText(latest.summary || 'failed', 90);
    return `hit an error on ${shortTarget || latest.tool} (${errText})`;
  }
  if (latest.tool === 'write_file' && shortTarget) {
    return `updated ${shortTarget}`;
  }
  if (latest.tool === 'read_file' && shortTarget) {
    return `read ${shortTarget}`;
  }
  if (latest.tool === 'run_command' || latest.tool === 'run_python') {
    const cmdLabel = shortTarget ? `"${shortTarget.slice(0, 40)}"` : 'a command';
    return `ran ${cmdLabel}${latest.summary ? ` (${sanitizeText(latest.summary, 64)})` : ''}`;
  }
  if (latest.summary) {
    return sanitizeText(latest.summary, 95);
  }
  return '';
}

export function buildMidTaskProgressMessage({
  planSummary = null,
  outboundSummary = null,
  reason = 'elapsed_work',
  blockerNote = '',
  taskMemory = null,
  executionPlan = null,
  currentCall = null,
  progressContext = null
} = {}) {
  const ctx = progressContext || buildProgressContextFromTaskMemory({
    taskMemory,
    executionPlan,
    planSummary,
    outboundSummary,
    currentCall,
    reason,
    blockerNote
  });

  const cleanBlocker = sanitizeText(blockerNote || ctx.blockerNote || '', 120);
  const firstUnresolvedErr = Array.isArray(ctx.unresolvedErrors) && ctx.unresolvedErrors.length > 0
    ? ctx.unresolvedErrors[0]
    : null;
  const errDetail = cleanBlocker || (firstUnresolvedErr
    ? sanitizeText(`${firstUnresolvedErr.target ? `${basename(firstUnresolvedErr.target.split(':')[0])}: ` : ''}${firstUnresolvedErr.message}`, 110)
    : '');

  let outboundPart = '';
  if (outboundSummary && (outboundSummary.sent > 0 || outboundSummary.failed > 0)) {
    const parts = [];
    if (outboundSummary.sent > 0) parts.push(`${outboundSummary.sent} sent`);
    if (outboundSummary.failed > 0) {
      const failItem = Array.isArray(outboundSummary.failedItems) ? outboundSummary.failedItems[0] : null;
      const failDetail = failItem?.error || failItem?.errorCode;
      parts.push(`${outboundSummary.failed} failed${failDetail ? ` (${sanitizeText(failDetail, 60)})` : ''}`);
    }
    outboundPart = parts.join(', ');
  }

  let donePart = '';
  if (ctx.lastCompletedStep?.title) {
    const ev = ctx.lastCompletedStep.evidence ? ` (${sanitizeText(ctx.lastCompletedStep.evidence, 80)})` : '';
    donePart = `Finished "${sanitizeText(ctx.lastCompletedStep.title, 70)}"${ev}`;
  } else if (Array.isArray(ctx.filesModified) && ctx.filesModified.length > 0) {
    donePart = `Updated ${ctx.filesModified.slice(-2).map(p => basename(p)).join(', ')}`;
  } else {
    const recentSummary = summarizeRecentActionForUpdate(ctx);
    if (recentSummary) {
      donePart = recentSummary.charAt(0).toUpperCase() + recentSummary.slice(1);
    } else if (Array.isArray(ctx.filesRead) && ctx.filesRead.length > 0) {
      donePart = `Checked ${ctx.filesRead.slice(-2).map(f => `${basename(f.path)}${f.range ? ` ${f.range}` : ''}`).join(', ')}`;
    }
  }

  const nextAction = sanitizeText(ctx.currentAction || '', 90);
  const latestNote = sanitizeText(ctx.latestNote || '', 100);

  if (reason === 'retry_or_blocker' && errDetail) {
    const stepTag = planSummary && planSummary.total >= 2
      ? ` on step ${Math.min(Number(planSummary.closed || 0) + 1, Number(planSummary.total || 0))}/${planSummary.total}`
      : (planSummary?.activeStep?.title ? ` on "${sanitizeText(planSummary.activeStep.title, 60)}"` : '');
    const nextClause = nextAction ? ` — ${nextAction} next` : ' — adjusting approach now';
    return `Hit an issue${stepTag}: ${errDetail}${outboundPart ? ` (${outboundPart})` : ''}${nextClause}.`;
  }

  if (planSummary && planSummary.total >= 2) {
    const done = Number(planSummary.closed || 0);
    const total = Number(planSummary.total || 0);
    const stepIdx = Math.min(done + 1, total);
    const activeTitle = planSummary.activeStep?.title ? ` (${sanitizeText(planSummary.activeStep.title, 80)})` : '';
    const lead = donePart ? `${donePart} — moving to ` : 'Moving to ';
    const tailParts = [];
    if (outboundPart) tailParts.push(outboundPart);
    if (!activeTitle && nextAction) tailParts.push(`now ${nextAction}`);
    if (errDetail && reason !== 'step_milestone') tailParts.push(`issue: ${errDetail}`);
    const tail = tailParts.length ? `; ${tailParts.join('; ')}` : '';
    return `${lead}step ${stepIdx}/${total}${activeTitle}${tail}.`;
  }

  if (errDetail && !donePart?.toLowerCase().includes('error')) {
    const lead = donePart ? `${donePart}, then hit: ${errDetail}` : `Hit an issue: ${errDetail}`;
    return `${lead}${outboundPart ? ` (${outboundPart})` : ''}${nextAction ? ` — ${nextAction} next` : ''}.`;
  }

  if (donePart) {
    const extras = [];
    if (outboundPart) extras.push(outboundPart);
    if (latestNote && !donePart.includes(latestNote)) extras.push(latestNote);
    const tail = nextAction ? `; now ${nextAction}` : '';
    return `${donePart}${extras.length ? ` (${extras.join('; ')})` : ''}${tail}.`;
  }

  if (outboundPart) {
    return `${outboundPart.charAt(0).toUpperCase() + outboundPart.slice(1)}${nextAction ? `; now ${nextAction}` : ''}.`;
  }

  if (nextAction) {
    return `${nextAction.charAt(0).toUpperCase() + nextAction.slice(1)}${latestNote ? ` (${latestNote})` : ''}.`;
  }

  if (latestNote) {
    return `${latestNote}.`;
  }

  // Never emit generic "still working" filler when no concrete progress details exist.
  return '';
}
