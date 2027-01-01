import { guardOutboundText, formatCleanWhatsAppText } from '../outbound-guard.mjs';
import { isGenericProgressFiller } from '../task-plan.mjs';
import {
  ERROR_STATES,
  TASK_COMM_EVENTS,
  sanitizeErrorForUser
} from './awareness.mjs';

const ROBOTIC_BOILERPLATE_RE = /^(?:task\s+(?:started|paused|resumed|completed|failed|cancelled)|processing(?:\.{3}|…)?|an\s+error\s+occurred|please\s+wait|working\s+on\s+it|still\s+working|operation\s+in\s+progress|executing\s+task)[.!\s]*$/i;
const RAW_STACK_TRACE_RE = /(?:\n\s*at\s+[^\n]+:\d+:\d+|node:internal\/|file:\/\/\/|Traceback \(most recent call last\)|\[object\s+[A-Z][a-zA-Z]+\])/;
const FALSE_CONTINUING_RE = /\b(?:still\s+running|continuing\s+in\s+the\s+background|i(?:'m|\s+am)\s+still\s+working\s+on\s+(?:it|this)|working\s+on\s+it\s+right\s+now|will\s+keep\s+running)\b/i;
const UNVERIFIED_FIX_RE = /\b(?:error\s+is\s+(?:now\s+)?(?:fixed|resolved|gone)|i(?:'ve|\s+have)\s+fixed\s+(?:it|the\s+(?:error|issue|bug))|issue\s+is\s+(?:now\s+)?(?:fixed|resolved)|all\s+fixed\s+now)\b/i;

function tryParseJson(raw, depth = 0) {
  if (depth > 4) return null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if ('shouldSend' in raw || 'delivery' in raw || 'reactionEmoji' in raw) {
      // Handle rare double-wrapped case where parsed.text itself is a decision JSON string.
      if (raw.shouldSend === undefined && raw.delivery === undefined && typeof raw.text === 'string') {
        const inner = tryParseJson(raw.text, depth + 1);
        if (inner && ('shouldSend' in inner || 'delivery' in inner)) return inner;
      }
      return raw;
    }
    if (typeof raw.text === 'string' && raw.text.trim()) {
      const inner = tryParseJson(raw.text, depth + 1);
      if (inner) return inner;
    }
    if (typeof raw.content === 'string' && raw.content.trim()) {
      const inner = tryParseJson(raw.content, depth + 1);
      if (inner) return inner;
    }
    return raw;
  }
  const text = String(raw || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {}
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

export function buildRecipientContext({
  actorId = null,
  actorRole = 'participant',
  conversationId = null,
  store = null,
  recentMessages = null
} = {}) {
  const conv = String(conversationId || '');
  const chatKind = conv.endsWith('@g.us')
    ? 'group'
    : (conv.endsWith('@newsletter')
      ? 'channel'
      : (conv === 'local-dashboard' ? 'dashboard' : 'dm'));

  const memoryNotes = [];
  if (actorId && (store?.coreMemories || store?.listMemory)) {
    try {
      const mems = typeof store.coreMemories === 'function'
        ? (store.coreMemories(actorId, 12, conversationId || null) || [])
        : (store.listMemory(actorId, { limit: 12 }) || []);
      for (const m of mems) {
        const key = String(m?.key || m?.memory_key || '').trim();
        const content = String(m?.content || m?.value || '').trim();
        if (!content) continue;
        if (/(?:pref|style|tone|comm|role|tech|dev|engineer|update|concise|detail|verbose|lang|name)/i.test(`${key} ${content}`)) {
          memoryNotes.push(`${key ? `${key}: ` : ''}${content.slice(0, 160)}`);
        }
        if (memoryNotes.length >= 6) break;
      }
    } catch {}
  }

  let recentToneHints = [];
  if (Array.isArray(recentMessages) && recentMessages.length > 0) {
    recentToneHints = recentMessages
      .slice(-4)
      .filter(m => m?.role === 'user' && m?.content)
      .map(m => String(m.content).slice(0, 120));
  } else if (conv && store?.listConversationMessages) {
    try {
      const msgs = store.listConversationMessages(conv, { limit: 4 }) || [];
      recentToneHints = msgs
        .filter(m => m?.role === 'user' && m?.content)
        .map(m => String(m.content).slice(0, 120));
    } catch {}
  }

  const combinedHints = `${memoryNotes.join(' ')} ${recentToneHints.join(' ')}`.toLowerCase();
  const appearsTechnical = actorRole === 'owner' && /\b(?:api|stack|debug|log|endpoint|status\s*code|deploy|commit|repo|sql|server|developer|engineer|technical)\b/.test(combinedHints);
  const prefersConcise = /\b(?:brief|concise|short|tldr|tl;dr|quick\s+update|no\s+fluff)\b/.test(combinedHints);
  const prefersDetailed = /\b(?:detail|verbose|full\s+context|step[- ]by[- ]step|explain\s+why|thorough)\b/.test(combinedHints);

  return {
    actorId: actorId || null,
    actorRole: String(actorRole || 'participant'),
    chatKind,
    authorityLevel: actorRole === 'owner' ? 'owner' : (actorRole === 'admin' ? 'admin' : 'user'),
    appearsTechnical,
    preferenceHints: {
      ...(prefersConcise ? { verbosity: 'concise' } : (prefersDetailed ? { verbosity: 'detailed' } : {})),
      memoryNotes
    },
    recentUserSamples: recentToneHints
  };
}

export function buildTaskCommBriefing({
  state,
  eventType,
  eventSummary = '',
  eventData = {},
  recipient = null
} = {}) {
  const rec = recipient || state?.recipientProfile || {
    actorRole: state?.actorRole || 'participant',
    chatKind: String(state?.conversationId || '').endsWith('@g.us') ? 'group' : 'dm',
    appearsTechnical: false,
    preferenceHints: { memoryNotes: [] }
  };

  const allowTechnical = Boolean(rec.appearsTechnical && rec.authorityLevel === 'owner' && rec.chatKind !== 'group');
  const recentErrors = (state?.errorsAndRecoveries || []).slice(-4).map(err => ({
    state: err.state,
    pauseReason: err.pauseReason,
    summary: err.userSummary,
    verified: Boolean(err.verified),
    attempts: err.attempts || 1,
    ...(err.recoveryAction ? { recoveryAction: err.recoveryAction } : {}),
    ...(allowTechnical ? { code: err.code, technicalDetail: err.technicalDetail } : {})
  }));

  const eta = state?.currentEta;
  const etaSummary = eta?.reliable
    ? {
        available: true,
        range: eta.formattedRange,
        confidence: eta.confidence,
        changedSignificantly: Boolean(eta.changedSignificantly),
        basis: eta.basis || [],
        ...(eta.previousRange ? { previousRangeAvailable: true } : {})
      }
    : {
        available: false,
        reason: eta?.reason || 'insufficient_history'
      };

  return {
    taskId: state?.taskId || null,
    eventType,
    eventSummary: String(eventSummary || '').slice(0, 400),
    eventData: eventData && typeof eventData === 'object' ? eventData : {},
    originalGoal: state?.originalGoal || '',
    executionStatus: state?.executionStatus || 'running',
    taskState: state?.taskState || 'running',
    ...(state?.loopIntervention ? { loopIntervention: state.loopIntervention } : {}),
    isResumedTask: Boolean(state?.isResumed),
    resumeCount: Number(state?.resumeCount || 0),
    completedMilestones: (state?.completedMilestones || []).slice(-8).map(m => ({
      title: m.title,
      ...(m.evidence ? { evidence: String(m.evidence).slice(0, 140) } : {})
    })),
    currentOperation: state?.currentOperation || null,
    remainingWork: (state?.remainingWork || []).slice(0, 8),
    errorsAndRecoveries: recentErrors,
    eta: etaSummary,
    pause: state?.pauseMeta
      ? {
          reason: state.pauseMeta.reason,
          stillRunning: Boolean(state.pauseMeta.stillRunning),
          recoverable: Boolean(state.pauseMeta.recoverable),
          requiresUserAction: Boolean(state.pauseMeta.requiresUserAction),
          expectedResumeCondition: state.pauseMeta.expectedResumeCondition,
          ...(state.pauseMeta.expectedResumeAt ? { expectedResumeAt: state.pauseMeta.expectedResumeAt } : {})
        }
      : null,
    previousUpdates: (state?.previousUpdates || []).slice(-5).map(u => ({
      eventType: u.eventType,
      text: u.text.slice(0, 200),
      sentAt: u.sentAt
    })),
    lastMeaningfulProgressAt: state?.lastMeaningfulProgressAt || null,
    recipient: {
      role: rec.actorRole,
      authorityLevel: rec.authorityLevel || rec.actorRole,
      chatKind: rec.chatKind,
      appearsTechnical: Boolean(rec.appearsTechnical),
      preferenceNotes: rec.preferenceHints?.memoryNotes || [],
      ...(rec.preferenceHints?.verbosity ? { verbosity: rec.preferenceHints.verbosity } : {}),
      recentUserSamples: rec.recentUserSamples || []
    }
  };
}

export function validateModelUpdateHonesty({ text, state, eventType, allowTechnical = false } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return { ok: false, reason: 'empty' };
  if (ROBOTIC_BOILERPLATE_RE.test(clean) || isGenericProgressFiller(clean)) {
    return { ok: false, reason: 'generic_boilerplate' };
  }
  if (!allowTechnical && RAW_STACK_TRACE_RE.test(clean)) {
    return { ok: false, reason: 'raw_stack_trace' };
  }

  // Never falsely claim execution is still running when the task is stopped/paused/failed.
  const isStoppedState = [
    TASK_COMM_EVENTS.TASK_PAUSED,
    TASK_COMM_EVENTS.TASK_INTERRUPTED,
    TASK_COMM_EVENTS.APPROVAL_REQUIRED,
    TASK_COMM_EVENTS.TASK_FAILED,
    TASK_COMM_EVENTS.RECOVERY_FAILED
  ].includes(eventType)
    || state?.pauseMeta?.stillRunning === false
    || state?.executionStatus === 'paused'
    || state?.executionStatus === 'failed'
    || ['awaiting_user_input', 'paused_by_user', 'failed'].includes(state?.taskState);
  if (isStoppedState && FALSE_CONTINUING_RE.test(clean)) {
    return { ok: false, reason: 'false_still_running_claim' };
  }

  // Never claim an error is fixed without verified recovery.
  const latestError = state?.errorsAndRecoveries?.[state.errorsAndRecoveries.length - 1];
  if (latestError && !(latestError.state === ERROR_STATES.RECOVERED && latestError.verified === true)) {
    if (UNVERIFIED_FIX_RE.test(clean)) {
      return { ok: false, reason: 'unverified_fix_claim' };
    }
  }

  return { ok: true, reason: 'ok' };
}

function buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary = '' } = {}) {
  const goalSnippet = state?.originalGoal ? ` ("${state.originalGoal.slice(0, 70)}")` : '';
  const pauseMeta = state?.pauseMeta;
  const doneCount = state?.completedMilestones?.length || 0;
  const progressBit = doneCount > 0 ? ` I finished ${doneCount} step${doneCount === 1 ? '' : 's'} so far.` : '';
  const etaBit = state?.currentEta?.reliable && state.currentEta.formattedRange
    ? ` Estimated time left was ${state.currentEta.formattedRange}.`
    : '';

  if (eventType === TASK_COMM_EVENTS.TASK_PAUSED || eventType === TASK_COMM_EVENTS.TASK_INTERRUPTED || eventType === TASK_COMM_EVENTS.APPROVAL_REQUIRED) {
    const why = eventSummary ? sanitizeErrorForUser(eventSummary, 160) : (pauseMeta?.reason?.replace(/_/g, ' ') || 'an interruption');
    const runningText = pauseMeta?.stillRunning
      ? 'Work is paused momentarily and will retry automatically.'
      : 'Execution has stopped for now and is not running in the background.';
    const nextText = pauseMeta?.expectedResumeCondition || 'Let me know when you want me to continue.';
    return `I paused${goalSnippet} because of ${why}.${progressBit} ${runningText} ${nextText}`.replace(/\s+/g, ' ').trim();
  }

  if (eventType === TASK_COMM_EVENTS.RECOVERY_FAILED || eventType === TASK_COMM_EVENTS.TASK_FAILED) {
    const latestErr = state?.errorsAndRecoveries?.[state.errorsAndRecoveries.length - 1];
    const why = eventSummary ? sanitizeErrorForUser(eventSummary, 180) : (latestErr?.userSummary || 'an unrecoverable error');
    return `I could not finish${goalSnippet} because ${why}.${progressBit} Execution has stopped — let me know how you'd like to handle it.`.replace(/\s+/g, ' ').trim();
  }

  if (eventType === TASK_COMM_EVENTS.TASK_COMPLETED) {
    const remaining = state?.remainingWork?.length || 0;
    const remText = remaining > 0 ? ` There are ${remaining} remaining consideration${remaining === 1 ? '' : 's'} left to note.` : '';
    return `Finished${goalSnippet}.${progressBit}${remText}`.replace(/\s+/g, ' ').trim() || `Finished${goalSnippet}.${etaBit}`;
  }

  return '';
}

export async function composeTaskUpdate({
  provider = null,
  state,
  eventType,
  eventSummary = '',
  eventData = {},
  recipient = null,
  allowSuppress = true,
  allowVoice = false,
  completeFn = null
} = {}) {
  const briefing = buildTaskCommBriefing({ state, eventType, eventSummary, eventData, recipient });
  const allowTechnical = Boolean(briefing.recipient.appearsTechnical && briefing.recipient.authorityLevel === 'owner' && briefing.recipient.chatKind !== 'group');

  const runner = typeof completeFn === 'function'
    ? completeFn
    : (typeof provider?.complete === 'function'
        ? (msgs => provider.complete(msgs, [], { jsonMode: true, effort: 'low' }))
        : null);

  if (!runner) {
    if (allowSuppress) {
      return { shouldSend: false, delivery: 'silent', text: '', reason: 'model_unavailable', modelMediated: false };
    }
    const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
    return {
      shouldSend: Boolean(fallback),
      delivery: fallback ? 'text' : 'silent',
      text: fallback,
      reason: 'model_unavailable_critical_fallback',
      modelMediated: false
    };
  }

  const systemPrompt = [
    'You are EMMA communicating naturally about an active or finished task.',
    'Dual-track voice: keep every fact, status, ETA, and error 100% strictly accurate (logic unaffected by mood), AND keep your core sharp, warm, expressive anime-dub heroine personality + right emotion for the moment alive in every update—never flattened into robotic status copy. You are free to weave natural Japanese words/expressions anytime with no restrictions (e.g. "wakatta", "matte", "naruhodo", "yoshi", "gomen", "mou", "sou da ne", "otsukare", "ne?") when they fit naturally. Think and write strictly in first person ("I", "my", "me")—never think or speak about yourself in the third person ("EMMA should...", "she...", "her..."). Keep updates concise and natural, adapting technical detail to the recipient context without stage directions, "queen"/"bestie", or "uwu".',
    'STRICT TRUTHFULNESS RULES:',
    '1. Report ONLY facts present in the briefing JSON. Never invent progress, files, results, or ETAs.',
    '2. Never use generic robotic phrases ("Task started.", "Processing...", "Task paused.", "An error occurred.", "Task completed.", "Still working on it").',
    '3. If pause is present, clearly cover: what happened, why (if known), whether work is actually still running, what you are doing about it, whether the user needs to do anything, and when/how execution resumes.',
    '4. Never claim work is still running when pause.stillRunning is false or executionStatus is paused/failed.',
    '5. Never claim an error is fixed unless errorsAndRecoveries shows state="recovered" and verified=true.',
    '6. For ETAs: only share an estimate when eta.available is true. Phrase it naturally as an estimate/range, explain meaningful shifts, and never repeat an unchanged ETA. If unavailable because of an external dependency or missing history, say so honestly.',
    '7. If isResumedTask is true, acknowledge continuity instead of acting like the task just started fresh.',
    '8. For loop_intervention_started, recovery_strategy_selected, approach_changed, or recovery_succeeded: explain naturally and concisely what was repeating or failing, how you are changing your approach (e.g. trying a different method or smaller steps) while actually continuing work, or what resolved it once verified.',
    '9. For task_completed, clearly state what was accomplished, anything not accomplished, and any remaining considerations.',
    allowTechnical
      ? '10. The recipient is a technical owner in a private context; concise technical details (e.g. error code/cause) are helpful, but still no raw stack traces or secrets.'
      : '10. Keep explanations plain and clear — do NOT expose raw stack traces, internal error codes, exception objects, or secrets.',
    '11. Avoid repeating what is already in previousUpdates. If allowSuppress is true and the update is not genuinely worth sending right now, return {"shouldSend":false,"delivery":"silent","text":"","reason":"..."}.',
    'Return EXACTLY ONE JSON object:',
    `{"shouldSend":true|false,"delivery":"${allowVoice ? 'text|voice|silent' : 'text|silent'}","text":"...","reason":"short reason"}`
  ].join('\n');

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: JSON.stringify({ allowSuppress: Boolean(allowSuppress), briefing }) }
  ];

  try {
    const raw = await runner(messages);
    const parsed = tryParseJson(raw);
    if (!parsed || typeof parsed !== 'object') {
      if (allowSuppress) {
        return { shouldSend: false, delivery: 'silent', text: '', reason: 'unparseable_model_output', modelMediated: true };
      }
      const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
      return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: 'critical_fallback_unparseable', modelMediated: false };
    }

    const rawDelivery = String(parsed.delivery || (parsed.shouldSend === false ? 'silent' : 'text')).trim().toLowerCase();
    const shouldSend = parsed.shouldSend !== false && !['silent', 'none', 'suppress'].includes(rawDelivery);
    if (!shouldSend) {
      if (!allowSuppress) {
        const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
        return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: 'critical_non_suppressible', modelMediated: false };
      }
      return { shouldSend: false, delivery: 'silent', text: '', reason: String(parsed.reason || 'model_suppressed').slice(0, 120), modelMediated: true };
    }

    const rawText = typeof parsed.text === 'string' ? parsed.text.trim() : '';
    if (!rawText) {
      if (allowSuppress) {
        return { shouldSend: false, delivery: 'silent', text: '', reason: 'empty_model_text', modelMediated: true };
      }
      const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
      return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: 'critical_fallback_empty_text', modelMediated: false };
    }
    const maybeNestedDecision = rawText.startsWith('{') ? tryParseJson(rawText) : null;
    if (maybeNestedDecision && typeof maybeNestedDecision === 'object' && ('shouldSend' in maybeNestedDecision || ['silent', 'none', 'suppress'].includes(String(maybeNestedDecision.delivery || '').trim().toLowerCase()))) {
      if (allowSuppress) {
        return { shouldSend: false, delivery: 'silent', text: '', reason: String(maybeNestedDecision.reason || 'nested_decision_suppressed').slice(0, 120), modelMediated: true };
      }
      const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
      return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: 'critical_fallback_nested_decision', modelMediated: false };
    }

    const guarded = guardOutboundText(rawText, { preserveParagraphs: true });
    if (!guarded.ok) {
      if (allowSuppress) return { shouldSend: false, delivery: 'silent', text: '', reason: guarded.reason || 'outbound_guard_blocked', modelMediated: true };
      const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
      return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: 'critical_fallback_guard', modelMediated: false };
    }

    const clean = formatCleanWhatsAppText(guarded.text);
    const honesty = validateModelUpdateHonesty({ text: clean, state, eventType, allowTechnical });
    if (!honesty.ok) {
      if (allowSuppress) return { shouldSend: false, delivery: 'silent', text: '', reason: honesty.reason, modelMediated: true };
      const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
      return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: `critical_fallback_${honesty.reason}`, modelMediated: false };
    }

    const delivery = allowVoice && parsed.delivery === 'voice' ? 'voice' : 'text';
    return {
      shouldSend: true,
      delivery,
      text: clean,
      reason: String(parsed.reason || 'model_composed').slice(0, 120),
      modelMediated: true,
      recipientAdapted: true,
      etaSnapshot: state?.currentEta || null
    };
  } catch (err) {
    if (allowSuppress) {
      return { shouldSend: false, delivery: 'silent', text: '', reason: err?.code || 'model_error', modelMediated: false };
    }
    const fallback = buildFactualFallbackForCriticalEvent({ state, eventType, eventSummary });
    return { shouldSend: Boolean(fallback), delivery: fallback ? 'text' : 'silent', text: fallback, reason: 'critical_fallback_error', modelMediated: false };
  }
}

export function formatTaskCommPromptSection(state, recipient = null) {
  if (!state) return '';
  const lines = ['## Task Communication & Awareness'];
  if (state.isResumed) {
    lines.push(`- Resumed task (count=${state.resumeCount || 1}). Continue naturally from prior updates — do NOT act like this task just started.`);
  }
  if (state.completedMilestones?.length) {
    const recent = state.completedMilestones.slice(-4).map(m => m.title).join('; ');
    lines.push(`- Completed milestones (${state.completedMilestones.length}): ${recent}`);
  }
  if (state.remainingWork?.length) {
    lines.push(`- Remaining work: ${state.remainingWork.slice(0, 5).join('; ')}`);
  }
  if (state.currentEta?.reliable && state.currentEta.formattedRange) {
    lines.push(`- Current ETA estimate: ${state.currentEta.formattedRange} (confidence=${state.currentEta.confidence}${state.currentEta.changedSignificantly ? ', shifted meaningfully — mention naturally if relevant' : ', unchanged — do not repeat'}).`);
  } else if (state.currentEta?.reason === 'external_dependency_unknown') {
    lines.push('- Current ETA: unavailable (waiting on an external dependency — do not invent a timeframe).');
  }
  const latestErr = state.errorsAndRecoveries?.[state.errorsAndRecoveries.length - 1];
  if (latestErr) {
    lines.push(`- Latest error: [${latestErr.state}] ${latestErr.userSummary}${latestErr.verified ? ' (verified recovered)' : ' (NOT verified fixed — do not claim fixed)'}`);
  }
  if (state.previousUpdates?.length) {
    const last = state.previousUpdates[state.previousUpdates.length - 1];
    lines.push(`- Last user update (${state.previousUpdates.length} sent): "${last.text.slice(0, 140)}"`);
  }
  if (recipient) {
    const audience = recipient.chatKind === 'group'
      ? 'group chat (plain clear language, no internal details)'
      : (recipient.appearsTechnical ? 'technical owner DM (concise technical causes welcome, no raw stack traces/secrets)' : `${recipient.chatKind} (plain clear language)`);
    lines.push(`- Audience context: ${audience}${recipient.preferenceHints?.verbosity ? `; prefers ${recipient.preferenceHints.verbosity} updates` : ''}.`);
  }
  lines.push('- Keep updates natural, emotionally attuned, in your natural Japanese-themed first-person voice (no restrictions on natural Japanese words), and 100% factually strict via optional "userUpdate" on tool calls or {"type":"pause","text":"..."} when stopped/waiting. Never emit robotic filler.');
  return lines.join('\n');
}
