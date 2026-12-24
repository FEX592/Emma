import { randomUUID } from 'node:crypto';

export const VALID_TODO_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'blocked', 'skipped']);
export const VALID_TODO_PRIORITIES = Object.freeze(['urgent', 'high', 'normal', 'low']);
export const MAX_TODO_ITEMS = 50;

const STATUS_ALIASES = new Map([
  ['pending', 'pending'],
  ['todo', 'pending'],
  ['to_do', 'pending'],
  ['open', 'pending'],
  ['queued', 'pending'],
  ['not_started', 'pending'],
  ['planned', 'pending'],
  ['in_progress', 'in_progress'],
  ['in-progress', 'in_progress'],
  ['inprogress', 'in_progress'],
  ['active', 'in_progress'],
  ['ongoing', 'in_progress'],
  ['working', 'in_progress'],
  ['running', 'in_progress'],
  ['doing', 'in_progress'],
  ['completed', 'completed'],
  ['complete', 'completed'],
  ['done', 'completed'],
  ['finished', 'completed'],
  ['resolved', 'completed'],
  ['verified', 'completed'],
  ['blocked', 'blocked'],
  ['stuck', 'blocked'],
  ['waiting', 'blocked'],
  ['paused', 'blocked'],
  ['failed', 'blocked'],
  ['skipped', 'skipped'],
  ['skip', 'skipped'],
  ['cancelled', 'skipped'],
  ['canceled', 'skipped'],
  ['dropped', 'skipped'],
  ['obsolete', 'skipped']
]);

const CLOSED_STATUSES = new Set(['completed', 'skipped']);

function sanitizeText(value, maxLen, redactFn) {
  if (value === undefined || value === null) return '';
  const str = String(value).trim();
  const safe = typeof redactFn === 'function' ? redactFn(str) : str;
  return String(safe).slice(0, maxLen);
}

export function normalizeTodoStatus(raw, fallback = 'pending') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const key = String(raw).trim().toLowerCase();
  return STATUS_ALIASES.get(key) || fallback;
}

export function normalizeTodoPriority(raw, fallback = 'normal') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const key = String(raw).trim().toLowerCase();
  return VALID_TODO_PRIORITIES.includes(key) ? key : fallback;
}

function makeShortId(index = 0) {
  try {
    return `t_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  } catch {
    return `t_${index + 1}_${Date.now().toString(36).slice(-4)}`;
  }
}

export function isTodoStatusClosed(status) {
  return CLOSED_STATUSES.has(normalizeTodoStatus(status, 'pending'));
}

export function todoTitleFingerprint(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function titleFingerprint(text) {
  return todoTitleFingerprint(text);
}

export function normalizeTodoItem(raw, index = 0, { now = new Date().toISOString(), redactFn = null } = {}) {
  if (raw === null || raw === undefined) return null;
  const isString = typeof raw === 'string';
  const obj = isString ? { title: raw } : (typeof raw === 'object' ? raw : null);
  if (!obj) return null;
  const rawTitle = obj.title ?? obj.description ?? obj.step ?? obj.text ?? obj.name ?? '';
  const title = sanitizeText(rawTitle, 240, redactFn);
  if (!title) return null;
  const rawId = obj.id !== undefined && obj.id !== null ? sanitizeText(obj.id, 64) : '';
  const id = rawId || makeShortId(index);
  const status = normalizeTodoStatus(obj.status, 'pending');
  const priority = normalizeTodoPriority(obj.priority, 'normal');
  const notes = sanitizeText(obj.notes ?? obj.note ?? '', 500, redactFn);
  const evidence = sanitizeText(obj.evidence ?? obj.findings ?? obj.result ?? '', 500, redactFn);
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt.trim().slice(0, 64) : now;
  const out = {
    id,
    title,
    status,
    priority,
    updatedAt
  };
  if (notes) out.notes = notes;
  if (evidence) out.evidence = evidence;
  if (obj.source && typeof obj.source === 'string') out.source = sanitizeText(obj.source, 40);
  if (obj.tool && typeof obj.tool === 'string') out.tool = sanitizeText(obj.tool, 64);
  return out;
}

export function normalizeTodoList(rawList, { now = new Date().toISOString(), redactFn = null, maxItems = MAX_TODO_ITEMS } = {}) {
  if (!Array.isArray(rawList)) return [];
  const cap = Math.max(1, Math.min(MAX_TODO_ITEMS, Number(maxItems) || MAX_TODO_ITEMS));
  const out = [];
  const seenIds = new Set();
  for (let i = 0; i < rawList.length && out.length < cap; i += 1) {
    const item = normalizeTodoItem(rawList[i], i, { now, redactFn });
    if (!item) continue;
    let finalId = item.id;
    while (seenIds.has(finalId)) {
      finalId = makeShortId(i + out.length);
    }
    seenIds.add(finalId);
    out.push({ ...item, id: finalId });
  }
  return out;
}

export function summarizeTodoList(todoList) {
  const items = Array.isArray(todoList) ? todoList : [];
  const counts = {
    total: items.length,
    pending: 0,
    in_progress: 0,
    completed: 0,
    blocked: 0,
    skipped: 0,
    open: 0
  };
  const openItems = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const status = normalizeTodoStatus(item.status, 'pending');
    if (Object.hasOwn(counts, status)) counts[status] += 1;
    if (!CLOSED_STATUSES.has(status)) {
      counts.open += 1;
      openItems.push({
        id: item.id,
        title: String(item.title || '').slice(0, 140),
        status
      });
    }
  }
  const doneCount = counts.completed + counts.skipped;
  const pct = counts.total > 0 ? Math.round((doneCount / counts.total) * 100) : null;
  return {
    ...counts,
    completionPct: pct,
    allDone: counts.total > 0 && counts.open === 0,
    openItems: openItems.slice(0, 10)
  };
}

export function estimateTodoProgressPct(todoList) {
  const items = Array.isArray(todoList) ? todoList : [];
  if (!items.length) return null;
  let score = 0;
  for (const item of items) {
    const status = normalizeTodoStatus(item?.status, 'pending');
    if (status === 'completed' || status === 'skipped') score += 1;
    else if (status === 'in_progress') score += 0.5;
  }
  return Math.max(0, Math.min(100, Math.round((score / items.length) * 100)));
}

function findTodoIndex(list, { todoId, title } = {}) {
  if (todoId !== undefined && todoId !== null && String(todoId).trim() !== '') {
    const needle = String(todoId).trim().toLowerCase();
    const byExact = list.findIndex(item => String(item.id || '').toLowerCase() === needle);
    if (byExact >= 0) return byExact;
    const asNumber = Number(needle);
    if (Number.isInteger(asNumber) && asNumber >= 1 && asNumber <= list.length) {
      return asNumber - 1;
    }
    const byPrefix = list.findIndex(item => String(item.id || '').toLowerCase().startsWith(needle));
    if (byPrefix >= 0) return byPrefix;
  }
  if (title !== undefined && title !== null && String(title).trim() !== '') {
    const fp = titleFingerprint(title);
    if (fp) {
      const byTitle = list.findIndex(item => titleFingerprint(item.title) === fp);
      if (byTitle >= 0) return byTitle;
    }
  }
  return -1;
}

export function applyTodoAction(currentList, payload = {}, { now = new Date().toISOString(), redactFn = null, preserveCompleted = false, dedupeOpen = true } = {}) {
  const list = normalizeTodoList(currentList, { now, redactFn });
  const action = String(payload.action || 'list').trim().toLowerCase();

  if (action === 'list' || action === 'todo_list') {
    return { changed: false, todoList: list, summary: summarizeTodoList(list) };
  }

  if (action === 'clear' || action === 'todo_clear') {
    const hadItems = list.length > 0;
    return { changed: hadItems, todoList: [], summary: summarizeTodoList([]) };
  }

  if (action === 'set' || action === 'todo_set') {
    const rawItems = Array.isArray(payload.items)
      ? payload.items
      : (payload.item ? [payload.item] : (payload.title ? [{ id: payload.todoId, title: payload.title, status: payload.status, priority: payload.priority, notes: payload.notes ?? payload.note, evidence: payload.evidence }] : []));
    const nextList = normalizeTodoList(rawItems, { now, redactFn });
    if (preserveCompleted && list.some(item => CLOSED_STATUSES.has(item.status))) {
      const merged = [];
      const matchedExisting = new Set();
      for (const incoming of nextList) {
        const fp = titleFingerprint(incoming.title);
        const matchIdx = list.findIndex((prev, idx) => !matchedExisting.has(idx) && (prev.id === incoming.id || (fp && titleFingerprint(prev.title) === fp)));
        if (matchIdx >= 0) {
          matchedExisting.add(matchIdx);
          const prev = list[matchIdx];
          if (CLOSED_STATUSES.has(prev.status) && !CLOSED_STATUSES.has(incoming.status)) {
            merged.push({
              ...prev,
              evidence: incoming.evidence || prev.evidence,
              notes: incoming.notes || prev.notes
            });
            continue;
          }
        }
        merged.push(incoming);
      }
      for (let i = 0; i < list.length && merged.length < MAX_TODO_ITEMS; i += 1) {
        if (!matchedExisting.has(i) && CLOSED_STATUSES.has(list[i].status)) {
          merged.push(list[i]);
        }
      }
      const finalList = normalizeTodoList(merged, { now, redactFn });
      return { changed: true, todoList: finalList, summary: summarizeTodoList(finalList) };
    }
    return { changed: true, todoList: nextList, summary: summarizeTodoList(nextList) };
  }

  if (action === 'add' || action === 'todo_add') {
    const rawToAdd = Array.isArray(payload.items)
      ? payload.items
      : (payload.item ? [payload.item] : (payload.title ? [{ id: payload.todoId, title: payload.title, status: payload.status, priority: payload.priority, notes: payload.notes ?? payload.note, evidence: payload.evidence }] : []));
    if (!rawToAdd.length) {
      throw Object.assign(new Error('Adding a TODO item requires title, item, or items.'), { code: 'TASK_INVALID' });
    }
    const nextList = [...list];
    const added = [];
    const skippedDuplicates = [];
    const openFingerprints = new Set(
      list
        .filter(item => !CLOSED_STATUSES.has(item.status))
        .map(item => titleFingerprint(item.title))
        .filter(Boolean)
    );
    for (let i = 0; i < rawToAdd.length && nextList.length < MAX_TODO_ITEMS; i += 1) {
      const normalized = normalizeTodoItem(rawToAdd[i], nextList.length, { now, redactFn });
      if (!normalized) continue;
      const fp = titleFingerprint(normalized.title);
      if (dedupeOpen && fp && openFingerprints.has(fp)) {
        skippedDuplicates.push(normalized.title);
        continue;
      }
      let id = normalized.id;
      while (nextList.some(existing => existing.id === id)) {
        id = makeShortId(nextList.length + i);
      }
      const created = { ...normalized, id };
      nextList.push(created);
      added.push(created);
      if (fp && !CLOSED_STATUSES.has(created.status)) openFingerprints.add(fp);
    }
    if (!added.length && skippedDuplicates.length > 0) {
      return { changed: false, added: [], skippedDuplicates, todoList: nextList, summary: summarizeTodoList(nextList) };
    }
    if (!added.length) {
      throw Object.assign(new Error('No valid TODO item with a non-empty title was provided.'), { code: 'TASK_INVALID' });
    }
    return {
      changed: true,
      added,
      ...(skippedDuplicates.length ? { skippedDuplicates } : {}),
      todoList: nextList,
      summary: summarizeTodoList(nextList)
    };
  }

  if (action === 'update' || action === 'todo_update') {
    const itemPatch = payload.item && typeof payload.item === 'object' ? payload.item : {};
    const todoId = payload.todoId ?? payload.id ?? itemPatch.id;
    const matchTitle = payload.matchTitle ?? itemPatch.title ?? payload.title;
    const idx = findTodoIndex(list, { todoId, title: matchTitle });
    if (idx < 0) {
      // Adaptive convenience: if an update references a list of items, apply each matching/appended item.
      if (Array.isArray(payload.items) && payload.items.length > 0) {
        const nextList = [...list];
        let touched = 0;
        for (let i = 0; i < payload.items.length; i += 1) {
          const entry = payload.items[i];
          if (!entry || typeof entry !== 'object') continue;
          const entryIdx = findTodoIndex(nextList, { todoId: entry.id, title: entry.title ?? entry.description });
          if (entryIdx >= 0) {
            const prev = nextList[entryIdx];
            nextList[entryIdx] = normalizeTodoItem({
              ...prev,
              ...(entry.title !== undefined ? { title: entry.title } : {}),
              ...(entry.status !== undefined ? { status: entry.status } : {}),
              ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
              ...(entry.notes !== undefined || entry.note !== undefined ? { notes: entry.notes ?? entry.note } : {}),
              ...(entry.evidence !== undefined || entry.findings !== undefined ? { evidence: entry.evidence ?? entry.findings } : {}),
              updatedAt: now
            }, entryIdx, { now, redactFn }) || prev;
            touched += 1;
          } else if (nextList.length < MAX_TODO_ITEMS) {
            const created = normalizeTodoItem({ ...entry, updatedAt: now }, nextList.length, { now, redactFn });
            if (created) {
              nextList.push(created);
              touched += 1;
            }
          }
        }
        return { changed: touched > 0, todoList: nextList, summary: summarizeTodoList(nextList) };
      }
      throw Object.assign(new Error(`TODO item "${todoId || matchTitle || '(missing)'}" was not found.`), { code: 'TASK_INVALID' });
    }
    const prev = list[idx];
    const nextTitle = payload.title !== undefined ? payload.title : (itemPatch.title !== undefined ? itemPatch.title : prev.title);
    const nextStatus = payload.status !== undefined ? payload.status : (itemPatch.status !== undefined ? itemPatch.status : prev.status);
    const nextPriority = payload.priority !== undefined ? payload.priority : (itemPatch.priority !== undefined ? itemPatch.priority : prev.priority);
    const nextNotes = payload.notes !== undefined ? payload.notes : (payload.note !== undefined ? payload.note : (itemPatch.notes !== undefined ? itemPatch.notes : (itemPatch.note !== undefined ? itemPatch.note : prev.notes)));
    const nextEvidence = payload.evidence !== undefined ? payload.evidence : (payload.findings !== undefined ? payload.findings : (itemPatch.evidence !== undefined ? itemPatch.evidence : (itemPatch.findings !== undefined ? itemPatch.findings : prev.evidence)));
    const updated = normalizeTodoItem({
      ...prev,
      title: nextTitle,
      status: nextStatus,
      priority: nextPriority,
      ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
      ...(nextEvidence !== undefined ? { evidence: nextEvidence } : {}),
      updatedAt: now
    }, idx, { now, redactFn });
    const nextList = [...list];
    nextList[idx] = updated || prev;
    return { changed: true, updated: nextList[idx], todoList: nextList, summary: summarizeTodoList(nextList) };
  }

  if (action === 'remove' || action === 'todo_remove') {
    const todoId = payload.todoId ?? payload.id ?? payload.item?.id;
    const matchTitle = payload.title ?? payload.item?.title;
    const idx = findTodoIndex(list, { todoId, title: matchTitle });
    if (idx < 0) {
      throw Object.assign(new Error(`TODO item "${todoId || matchTitle || '(missing)'}" was not found.`), { code: 'TASK_INVALID' });
    }
    const nextList = list.filter((_, i) => i !== idx);
    return { changed: true, removed: list[idx], todoList: nextList, summary: summarizeTodoList(nextList) };
  }

  throw Object.assign(new Error(`Unsupported TODO action "${action}".`), { code: 'TASK_INVALID' });
}

export function mergePlanIntoTodoList(existingTodoList, planSteps, { now = new Date().toISOString(), redactFn = null } = {}) {
  const existing = normalizeTodoList(existingTodoList, { now, redactFn });
  const steps = Array.isArray(planSteps) ? planSteps : [];
  if (!steps.length) return existing;

  const matchedExistingIndices = new Set();
  const merged = [];

  for (let i = 0; i < steps.length && merged.length < MAX_TODO_ITEMS; i += 1) {
    const step = steps[i];
    const title = sanitizeText(typeof step === 'string' ? step : (step?.title || step?.description || ''), 240, redactFn);
    if (!title) continue;
    const stepId = typeof step === 'object' && step?.id ? sanitizeText(step.id, 64) : null;
    const fp = titleFingerprint(title);

    let matchIdx = -1;
    if (stepId) {
      matchIdx = existing.findIndex((item, idx) => !matchedExistingIndices.has(idx) && item.id === stepId);
    }
    if (matchIdx < 0 && fp) {
      matchIdx = existing.findIndex((item, idx) => !matchedExistingIndices.has(idx) && titleFingerprint(item.title) === fp);
    }

    const explicitStatus = typeof step === 'object' && step?.status !== undefined
      ? normalizeTodoStatus(step.status, 'pending')
      : null;
    const explicitNotes = typeof step === 'object' && (step?.notes !== undefined || step?.note !== undefined)
      ? sanitizeText(step.notes ?? step.note, 500, redactFn)
      : '';
    const explicitEvidence = typeof step === 'object' && (step?.evidence !== undefined || step?.findings !== undefined)
      ? sanitizeText(step.evidence ?? step.findings, 500, redactFn)
      : '';
    const explicitTool = typeof step === 'object' && step?.tool ? sanitizeText(step.tool, 64) : '';

    if (matchIdx >= 0) {
      matchedExistingIndices.add(matchIdx);
      const prev = existing[matchIdx];
      // Preserve completed/skipped status and gathered evidence across adaptive plan revisions
      // unless the revised plan explicitly overrides the status.
      const status = explicitStatus && !(CLOSED_STATUSES.has(prev.status) && explicitStatus === 'pending')
        ? explicitStatus
        : prev.status;
      merged.push(normalizeTodoItem({
        ...prev,
        title,
        status,
        notes: explicitNotes || prev.notes,
        evidence: explicitEvidence || prev.evidence,
        tool: explicitTool || prev.tool,
        source: prev.source || 'plan',
        updatedAt: (status !== prev.status || explicitNotes || explicitEvidence) ? now : prev.updatedAt
      }, merged.length, { now, redactFn }));
    } else {
      merged.push(normalizeTodoItem({
        ...(stepId ? { id: stepId } : {}),
        title,
        status: explicitStatus || 'pending',
        priority: typeof step === 'object' ? step?.priority : 'normal',
        notes: explicitNotes,
        evidence: explicitEvidence,
        tool: explicitTool,
        source: 'plan',
        updatedAt: now
      }, merged.length, { now, redactFn }));
    }
  }

  // Keep previously completed items (with their evidence) and explicitly added non-plan TODOs
  // so adaptive replanning never silently erases finished work or custom tracking items.
  for (let i = 0; i < existing.length && merged.length < MAX_TODO_ITEMS; i += 1) {
    if (matchedExistingIndices.has(i)) continue;
    const item = existing[i];
    if (CLOSED_STATUSES.has(item.status) || item.source !== 'plan') {
      merged.push(item);
    }
  }

  return normalizeTodoList(merged, { now, redactFn });
}

export function getActiveTodoFocus(todoList) {
  const items = Array.isArray(todoList) ? todoList : [];
  let firstPending = null;
  let firstBlocked = null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const status = normalizeTodoStatus(item.status, 'pending');
    if (status === 'in_progress') {
      return { id: item.id, title: String(item.title || '').slice(0, 180), status, priority: item.priority || 'normal' };
    }
    if (!firstPending && status === 'pending') {
      firstPending = { id: item.id, title: String(item.title || '').slice(0, 180), status, priority: item.priority || 'normal' };
    }
    if (!firstBlocked && status === 'blocked') {
      firstBlocked = { id: item.id, title: String(item.title || '').slice(0, 180), status, priority: item.priority || 'normal' };
    }
  }
  return firstPending || firstBlocked || null;
}

export function reconcilePlanWithTodoList(activePlan, todoList) {
  const steps = Array.isArray(activePlan) ? activePlan : [];
  const todos = Array.isArray(todoList) ? todoList : [];
  if (!steps.length || !todos.length) return steps;
  return steps.map(step => {
    if (!step || typeof step !== 'object') return step;
    const stepId = step.id ? String(step.id).trim().toLowerCase() : '';
    const fp = titleFingerprint(step.title || step.description || '');
    const match = todos.find(item => {
      if (!item || typeof item !== 'object') return false;
      if (stepId && String(item.id || '').trim().toLowerCase() === stepId) return true;
      return Boolean(fp && titleFingerprint(item.title) === fp);
    });
    if (!match) return step;
    const nextStatus = normalizeTodoStatus(match.status, step.status || 'pending');
    return {
      ...step,
      status: nextStatus,
      ...(match.evidence ? { evidence: match.evidence } : {}),
      ...(match.notes ? { notes: match.notes } : {})
    };
  });
}

export function computeTodoStateHash(todoList) {
  const items = Array.isArray(todoList) ? todoList : [];
  return items
    .map(item => `${item?.id || ''}:${titleFingerprint(item?.title || '')}:${normalizeTodoStatus(item?.status, 'pending')}`)
    .join('|');
}

