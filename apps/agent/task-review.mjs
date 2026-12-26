import { getActiveTodoFocus, normalizeTodoList, reconcilePlanWithTodoList, summarizeTodoList } from './todo.mjs';
import {
  normalizeExecutionPlan,
  summarizeExecutionPlan,
  normalizeOutboundLedger,
  summarizeOutboundLedger
} from './task-plan.mjs';
import {
  isInteractMessageReadOnly,
  NEWSLETTER_READ_ONLY_ACTIONS,
  resolveEffectiveInteractAction
} from './outbound-guard.mjs';

const EXPLICIT_ACTION_TASK_RE = /\b(?:fix|debug|diagnose|repair|troubleshoot|investigate|trace|edit|modify|rewrite|write|create|delete|remove|update|configure|set\s+up|setup|schedule|trigger|send|forward|reply|react|pin|star|mute|unmute|block|unblock|allow|disallow|promote|demote|kick|pull|download|upload|run|execute|test|lint|compile|build|install|check|inspect|verify|confirm|restart|audit|search|find|list)\b/i;

const TRACE_OR_INVESTIGATE_GOAL_RE = /\b(?:trace|debug|diagnose|investigate|troubleshoot|root\s*cause|why\s+(?:did|is|does|was|are|aren['’]t|didn['’]t|doesn['’]t|isn['’]t|won['’]t|can['’]t)|verify|confirm|audit|check\s+(?:why|what\s+happened|if|whether|logs?|errors?|failures?|state|status))\b/i;

const CAPABILITY_LOOKUP_GOAL_RE = /\b(?:what\s+(?:can|capabilities|methods|operations)|list\s+(?:capabilities|methods|operations|tools)|available\s+(?:capabilities|methods|operations|socket)|capability\s+list)\b/i;

const CODE_OR_DEBUG_GOAL_RE = /\b(?:debug|fix|bug|error|fail(?:ed|ing|ure)?|issue|broken|crash|traceback|exception|lint|test|compile|syntax|diagnostic|diagnostics|repair|code|script|patch|refactor)\b/i;

const SUCCESS_CLAIM_RE = /\b(?:i(?:'ve|\s+have|\s+just)?\s+(?:fixed|updated|created|edited|deleted|removed|sent|forwarded|ran|executed|tested|repaired|verified|confirmed|debugged|resolved|configured|installed|saved|restarted|checked|completed|finished|applied|enabled|disabled|cleared|rebuilt|muted|unmuted|blocked|unblocked|allowed|disallowed|restricted|promoted|demoted|kicked|pinned|unpinned|archived|unarchived|starred|unstarred|reacted|scheduled|renamed|changed|locked|unlocked|switched|turned\s+(?:on|off)|remembered|forgotten)|done|it['’]?s\s+done|that['’]?s\s+done|all\s+set|you['’]?re\s+all\s+set|successfully|tests?\s+(?:are\s+)?pass(?:ed|ing)?|everything\s+(?:is\s+)?(?:working|fixed|resolved|healthy|clean)|confirmed\s+and\s+verified|has\s+been\s+(?:fixed|updated|created|deleted|sent|repaired|verified|resolved|muted|unmuted|blocked|unblocked|saved|enabled|disabled|removed|changed|scheduled)|is\s+now\s+(?:muted|unmuted|blocked|unblocked|enabled|disabled|locked|unlocked|allowed|restricted|pinned|unpinned|archived|unarchived|saved|updated|live|fixed))\b/i;

const VERIFICATION_CLAIM_RE = /\b(?:verified|confirmed|tested|tests?\s+(?:pass(?:ed|ing)?|succeeded|ran\s+cleanly)|lint(?:ed)?\s+clean|syntax\s+check\s+passed|debugged\s+and\s+fixed|re-?tested)\b/i;

const FAILURE_OR_BLOCKER_RE = /\b(?:fail(?:ed|ing|ure)?|error|couldn['’]?t|could\s+not|can['’]?t|cannot|unable\s+to|blocked|broken|not\s+working|still\s+(?:broken|failing|down|unpaired|offline|missing)|didn['’]?t\s+work|unverified|couldn['’]?t\s+verify|can['’]?t\s+verify|not\s+verified|not\s+configured|missing\s+(?:key|token|permission|access|file)|stopped|paused)\b/i;

const CODE_OR_CONFIG_PATH_RE = /(?:^|\/)(?:apps|src|lib|scripts|config|tests|quick-actions|skills|sockets)\/|(?:\.(?:mjs|js|cjs|ts|tsx|jsx|py|sh|json|yaml|yml))$/i;

const WHATSAPP_READ_ONLY_OPS = new Set([
  'get_reading_priorities', 'read_chat_history', 'group_metadata', 'group_info', 'find_group',
  'list_groups', 'contact_lookup', 'list_events', 'list_media', 'discover',
  'profile_picture', 'fetch_status', 'resolve_jid', 'group_online', 'pull_media',
  'inspect_message', 'detect_device',
  'list_blocked', 'blocklist', 'fetch_blocklist', 'fetchBlocklist', 'get_chat', 'chat_info',
  'get_status', 'get_privacy_settings'
]);

const WHATSAPP_DELIVERY_OPS = new Set([
  'send_text', 'send_media', 'send_file', 'send_poll', 'vote_poll', 'send_interactive', 'send_location',
  'send_contact', 'react', 'forward_message', 'send_presence', 'mark_read'
]);

const WHATSAPP_STATE_MUTATION_OPS = new Set([
  'set_reading_priority', 'block_contact', 'unblock_contact', 'group_update',
  'group_participants', 'group_create', 'group_join', 'group_requests',
  'chat_modify', 'chatModify', 'pin_message', 'unpin_message', 'edit_message',
  'delete_message', 'contact_action', 'set_profile_picture', 'remove_profile_picture',
  'privacy_settings', 'status_post', 'status_action', 'newsletter_action',
  'community_action', 'report_whatsapp', 'mute', 'unmute', 'archive', 'unarchive'
]);

const RAW_SOCKET_MUTATION_RE = /(?:update|modify|delete|remove|create|set|add|revoke|block|unblock|star|pin|mute|unmute|archive|send|relay|promote|demote|leave|accept|reject)/i;

export function stripGoalWrapper(rawGoal) {
  let text = String(rawGoal || '').trim();
  text = text.replace(/^\[WhatsApp\s+(?:Group|DM|Event)[^\]]*\]:\s*/i, '');
  text = text.replace(/^\[Current chat[^\]]*\]:?\s*/i, '');
  return text.trim();
}

export function analyzeTaskRequirements(taskGoal, { activePlan = null, executionPlan = null, todoList = null, outboundLog = null, subtasks = [] } = {}) {
  const cleanGoal = stripGoalWrapper(taskGoal);
  const todoItems = normalizeTodoList(todoList);
  const todoSummary = summarizeTodoList(todoItems);
  const structuredPlan = normalizeExecutionPlan(executionPlan);
  const rawPlanSteps = structuredPlan.length > 0
    ? structuredPlan
    : (Array.isArray(activePlan)
      ? activePlan
      : (Array.isArray(activePlan?.steps) ? activePlan.steps : []));
  // Keep plan review reconciled with persistent TODO state only when using legacy activePlan
  // (or when structured plan items were explicitly updated via todo_update).
  const planSteps = todoItems.length > 0 && rawPlanSteps.length > 0
    ? reconcilePlanWithTodoList(rawPlanSteps, todoItems)
    : rawPlanSteps;
  const planSummary = summarizeExecutionPlan(planSteps);
  const outboundSummary = summarizeOutboundLedger(normalizeOutboundLedger(outboundLog));
  const openPlanSteps = planSteps
    .filter(step => {
      if (!step || typeof step !== 'object') return false;
      const st = String(step.status || '').trim().toLowerCase();
      return Boolean(st) && !['completed', 'skipped', 'done'].includes(st);
    })
    .map(step => String(step?.title || step?.description || step?.id || 'pending step').trim())
    .filter(Boolean);
  const openTodoItems = todoSummary.openItems.map(item => `[${item.status}] ${item.title}`);
  const activeTodoFocus = getActiveTodoFocus(todoItems);
  const openSubtasks = (Array.isArray(subtasks) ? subtasks : [])
    .filter(sub => ['queued', 'running', 'paused', 'failed'].includes(String(sub?.status || '').toLowerCase()))
    .map(sub => ({
      ref: sub.ref || String(sub.id || '').slice(0, 8),
      title: String(sub.title || sub.goal || 'subtask').slice(0, 80),
      status: sub.status
    }));
  const isExplicitActionTask = EXPLICIT_ACTION_TASK_RE.test(cleanGoal);
  const isCodeOrDebugTask = CODE_OR_DEBUG_GOAL_RE.test(cleanGoal);
  return {
    cleanGoal,
    isExplicitActionTask,
    isCodeOrDebugTask,
    hasPlan: planSteps.length > 0,
    planSteps: planSteps.slice(0, 12),
    planSummary,
    openPlanSteps,
    hasTodos: todoItems.length > 0,
    todoSummary,
    openTodoItems,
    activeTodoFocus,
    outboundSummary,
    openSubtasks
  };
}

function toolResultFailed(entry) {
  const res = entry?.result;
  if (!res || typeof res !== 'object') return false;
  if (res.ok === false || res.timedOut === true) return true;
  if (res.verified === false || res.verification?.verified === false) return true;
  if (typeof res.error === 'string' && res.error.trim()) return true;
  if (res.blockedByRethink === true) return true;
  return false;
}

function toolTargetKey(entry) {
  const tool = String(entry?.tool || '');
  const args = entry?.args && typeof entry.args === 'object' ? entry.args : {};
  const detail = args.operation || args.action || args.scope || args.path || args.name || args.slug || args.command || '';
  return `${tool}:${String(detail).slice(0, 80)}`;
}

function hasInlineVerification(entry) {
  const res = entry?.result;
  if (!res || typeof res !== 'object') return false;
  if (res.verified === true || res.verification?.verified === true) return true;
  return false;
}

function hasDeliveryReceipt(entry) {
  const res = entry?.result;
  if (!res || typeof res !== 'object') return false;
  if (res.verified === true || res.verification?.verified === true) return true;
  if (typeof res.messageId === 'string' && res.messageId.trim()) return true;
  if (typeof res.key?.id === 'string' && res.key.id.trim()) return true;
  if (res.sent === true && Boolean(res.outboundEvent)) return true;
  return false;
}

function describeMutation(entry) {
  const tool = String(entry?.tool || '');
  const args = entry?.args && typeof entry.args === 'object' ? entry.args : {};
  if (tool === 'whatsapp_operation') {
    const op = String(args.operation || args.socketMethod || 'operation');
    const sub = args.groupAction || args.participantAction || args.action || args.priority || '';
    const target = args.jid || args.target || args.phoneNumber || '';
    return [op, sub, target].filter(Boolean).join(':');
  }
  if (tool === 'manage_chat_access') {
    return [args.action || 'update', args.groupJid || args.chatJid || args.phoneNumber || args.target || ''].filter(Boolean).join(':');
  }
  return String(args.path || args.name || args.action || args.key || tool).slice(0, 100);
}

function classifyMutation(entry) {
  if (!entry || toolResultFailed(entry)) return null;
  const tool = String(entry.tool || '');
  const args = entry.args && typeof entry.args === 'object' ? entry.args : {};

  if (tool === 'write_file') {
    const targetPath = String(args.path || '');
    return { kind: CODE_OR_CONFIG_PATH_RE.test(targetPath) ? 'code' : 'file', verifiedInline: hasInlineVerification(entry) };
  }
  if (tool === 'manage_chat_access') {
    return { kind: 'whatsapp_policy', verifiedInline: hasInlineVerification(entry) };
  }
  if (tool === 'whatsapp_operation') {
    const op = String(args.operation || '').trim();
    if (WHATSAPP_READ_ONLY_OPS.has(op)) return null;
    if (op === 'poll_results' && args.publish !== true && String(args.action || '').toLowerCase() !== 'snapshot') return null;
    if (op === 'interact_message' && isInteractMessageReadOnly(args)) return null;
    if (op === 'group_update' && ['invite_code', 'info', 'metadata'].includes(String(args.groupAction || '').toLowerCase())) return null;
    if (op === 'group_requests' && ['list', 'get'].includes(String(args.action || '').toLowerCase())) return null;
    if (op === 'newsletter_action' && NEWSLETTER_READ_ONLY_ACTIONS.has(String(args.action || 'info').toLowerCase())) return null;
    if (['community_action', 'status_action'].includes(op) && ['list', 'get', 'read', 'info', 'metadata'].includes(String(args.action || '').toLowerCase())) return null;
    if (op === 'privacy_settings' && (!args.action || ['get', 'list', 'read'].includes(String(args.action || '').toLowerCase()))) return null;
    if (WHATSAPP_DELIVERY_OPS.has(op) || op === 'poll_results' || (op === 'interact_message' && ['react', 'unreact', 'reply', 'quote', 'respond', 'forward', 'fw', 'vote', 'vote_poll', 'answer_poll', 'poll_snapshot', 'snapshot'].includes(resolveEffectiveInteractAction(args)))) {
      return { kind: 'whatsapp_delivery', verifiedInline: hasDeliveryReceipt(entry) };
    }
    if (WHATSAPP_STATE_MUTATION_OPS.has(op) || op === 'interact_message' || (args.socketMethod && RAW_SOCKET_MUTATION_RE.test(String(args.socketMethod)))) {
      return { kind: 'whatsapp', verifiedInline: hasInlineVerification(entry) };
    }
    if (op && !op.startsWith('get_') && !op.startsWith('list_') && !op.startsWith('fetch') && !op.startsWith('find_')) {
      return { kind: 'whatsapp', verifiedInline: hasInlineVerification(entry) };
    }
    return null;
  }
  if (tool === 'manage_whatsapp_modules') {
    const action = String(args.action || '').toLowerCase();
    if (['create', 'update', 'write_file', 'delete_file', 'start', 'stop', 'reload', 'enable', 'disable', 'delete'].includes(action)) {
      return { kind: 'wa_module', verifiedInline: hasInlineVerification(entry) };
    }
    return null;
  }
  if (tool === 'manage_scheduled_task') {
    const action = String(args.action || '').toLowerCase();
    if (['create', 'update', 'pause', 'resume', 'cancel', 'delete'].includes(action)) {
      return { kind: 'schedule', verifiedInline: hasInlineVerification(entry) };
    }
    return null;
  }
  if (tool === 'manage_tasks') {
    const action = String(args.action || '').toLowerCase();
    if (['create', 'update', 'pause', 'resume', 'cancel', 'delete', 'complete', 'fail', 'retry', 'checkpoint'].includes(action)) {
      return { kind: 'task', verifiedInline: hasInlineVerification(entry) };
    }
    // Dynamic TODO list mutations are internal tracking records; they should not force a redundant read-back mutation warning.
    return null;
  }
  if (tool === 'quick_action' && ['create', 'edit', 'save', 'delete'].includes(String(args.action || '').toLowerCase())) {
    return { kind: 'code', verifiedInline: hasInlineVerification(entry) };
  }
  if (tool === 'manage_capabilities' && !['list', 'get', 'inspect', 'status'].includes(String(args.action || '').toLowerCase())) {
    return { kind: 'code', verifiedInline: hasInlineVerification(entry) };
  }
  if (tool === 'save_memory' || tool === 'delete_memory') {
    return { kind: 'memory', verifiedInline: hasInlineVerification(entry) };
  }
  if (tool === 'repair') {
    return { kind: 'repair', verifiedInline: hasInlineVerification(entry) };
  }
  if (tool === 'manage_system_update' && ['update', 'restart'].includes(String(args.action || '').toLowerCase())) {
    return { kind: 'system', verifiedInline: hasInlineVerification(entry) };
  }
  return null;
}

function isDiscoverEntry(entry) {
  return String(entry?.tool || '') === 'whatsapp_operation'
    && String(entry?.args?.operation || '').trim().toLowerCase() === 'discover';
}

function isVerificationCall(entry) {
  if (!entry || toolResultFailed(entry)) return false;
  const tool = String(entry.tool || '');
  const args = entry.args && typeof entry.args === 'object' ? entry.args : {};
  if (['run_command', 'run_python', 'diagnose', 'read_file', 'list_files', 'search_memory', 'search_episodes'].includes(tool)) return true;
  if (tool === 'quick_action' && ['run', 'inspect', 'list', 'find'].includes(String(args.action || '').toLowerCase())) return true;
  if (tool === 'manage_whatsapp_modules' && ['status', 'list', 'get', 'logs', 'test', 'read_file'].includes(String(args.action || '').toLowerCase())) return true;
  if (tool === 'manage_scheduled_task' && ['list', 'get', 'status'].includes(String(args.action || '').toLowerCase())) return true;
  if (tool === 'manage_tasks' && ['list', 'get', 'status', 'inspect', 'todo_list', 'plan_get', 'outbound_list'].includes(String(args.action || '').toLowerCase())) return true;
  if (tool === 'manage_system_update' && ['status', 'check'].includes(String(args.action || '').toLowerCase())) return true;
  if (tool === 'whatsapp_operation') {
    const op = String(args.operation || '').trim();
    // Capability discovery only lists exposed methods; it never verifies live state, logs, or mutations.
    if (op.toLowerCase() === 'discover') return false;
    if (WHATSAPP_READ_ONLY_OPS.has(op)) return true;
    if (op === 'poll_results' && args.publish !== true && String(args.action || '').toLowerCase() !== 'snapshot') return true;
    if (op === 'interact_message' && isInteractMessageReadOnly(args)) return true;
    if (op === 'group_update' && ['invite_code', 'info', 'metadata'].includes(String(args.groupAction || '').toLowerCase())) return true;
    if (op === 'group_requests' && ['list', 'get'].includes(String(args.action || '').toLowerCase())) return true;
    if (op === 'newsletter_action' && NEWSLETTER_READ_ONLY_ACTIONS.has(String(args.action || 'info').toLowerCase())) return true;
    if (['community_action', 'status_action'].includes(op) && ['list', 'get', 'read', 'info', 'metadata'].includes(String(args.action || '').toLowerCase())) return true;
    if (op === 'privacy_settings' && (!args.action || ['get', 'list', 'read'].includes(String(args.action || '').toLowerCase()))) return true;
  }
  return false;
}

function verificationHintFor(mutations) {
  const kinds = new Set(mutations.map(m => m.kind));
  if (kinds.has('whatsapp') || kinds.has('whatsapp_delivery') || kinds.has('whatsapp_policy')) {
    return 'Verify the live/saved WhatsApp state (e.g. group_metadata, get_reading_priorities, list_events, read_chat_history, or diagnose scope="whatsapp") before confirming.';
  }
  if (kinds.has('wa_module')) return 'Verify with manage_whatsapp_modules(action="get"|"test"|"logs") before confirming.';
  if (kinds.has('schedule')) return 'Verify with manage_scheduled_task(action="list") before confirming.';
  if (kinds.has('task')) return 'Verify with manage_tasks(action="get"|"list") before confirming.';
  if (kinds.has('memory')) return 'Verify with search_memory before confirming.';
  if (kinds.has('repair')) return 'Verify with diagnose(scope="system"|"self_test") before confirming.';
  return 'Run a real check (run_command, diagnose, read_file, or matching read/list tool) after the change to verify before claiming success.';
}

export function evaluateTaskConfirmation({
  task = {},
  context = {},
  proposal = {},
  sentToCurrentChat = [],
  subtasks = []
} = {}) {
  const goal = String(task?.goal || '');
  const draftText = String(proposal?.text || '').trim();
  const proposalType = String(proposal?.type || 'final').toLowerCase();
  const reqs = analyzeTaskRequirements(goal, {
    activePlan: context?.activePlan || null,
    executionPlan: context?.executionPlan ?? task?.executionPlan ?? null,
    todoList: context?.todoList ?? task?.todoList ?? null,
    outboundLog: context?.outboundLog ?? task?.outboundLog ?? null,
    subtasks
  });
  const toolResults = Array.isArray(context?.toolResults) ? context.toolResults : [];
  const sentRecords = Array.isArray(sentToCurrentChat) ? sentToCurrentChat : [];
  const executedToolsCount = toolResults.length;

  const succeededByKey = new Map();
  const succeededByTool = new Map();
  for (let i = 0; i < toolResults.length; i += 1) {
    const entry = toolResults[i];
    if (!toolResultFailed(entry)) {
      succeededByKey.set(toolTargetKey(entry), i);
      succeededByTool.set(String(entry?.tool || ''), i);
    }
  }

  const unresolvedErrors = [];
  let succeededToolsCount = 0;
  let failedToolsCount = 0;
  let usedDiscover = false;
  let nonDiscoverSuccesses = 0;
  for (let i = 0; i < toolResults.length; i += 1) {
    const entry = toolResults[i];
    if (!toolResultFailed(entry)) {
      succeededToolsCount += 1;
      if (isDiscoverEntry(entry)) usedDiscover = true;
      else nonDiscoverSuccesses += 1;
      continue;
    }
    failedToolsCount += 1;
    const keyLastSuccess = succeededByKey.get(toolTargetKey(entry));
    const toolLastSuccess = succeededByTool.get(String(entry?.tool || ''));
    const recoveredLater = (keyLastSuccess !== undefined && keyLastSuccess > i)
      || (toolLastSuccess !== undefined && toolLastSuccess > i && entry.tool !== 'whatsapp_operation');
    if (!recoveredLater) {
      const verifyFailed = entry.result?.verified === false || entry.result?.verification?.verified === false;
      unresolvedErrors.push({
        step: entry.step,
        tool: entry.tool,
        error: String(entry.result?.error || entry.result?.code || (verifyFailed ? 'VERIFICATION_FAILED' : 'TOOL_ERROR')),
        message: String(entry.result?.verification?.reason || entry.result?.message || entry.result?.reason || 'Tool call did not succeed.').slice(0, 180)
      });
    }
  }

  const mutations = [];
  let lastVerificationIndex = -1;
  for (let i = 0; i < toolResults.length; i += 1) {
    const entry = toolResults[i];
    const meta = classifyMutation(entry);
    if (meta) {
      mutations.push({
        index: i,
        step: entry.step,
        tool: entry.tool,
        kind: meta.kind,
        verifiedInline: meta.verifiedInline,
        detail: describeMutation(entry)
      });
    } else if (isVerificationCall(entry)) {
      lastVerificationIndex = i;
    }
  }
  const unverifiedMutations = mutations
    .filter(m => !m.verifiedInline && lastVerificationIndex < m.index)
    .map(({ index: _i, verifiedInline: _v, ...rest }) => rest)
    .slice(-5);

  const claimsSuccess = SUCCESS_CLAIM_RE.test(draftText);
  const claimsVerification = VERIFICATION_CLAIM_RE.test(draftText);
  const claimsFailureOrBlocker = FAILURE_OR_BLOCKER_RE.test(draftText);
  const acknowledgesPartial = /\b(?:partial|so far|remaining|next step|paused|checkpoint|still pending|waiting on)\b/i.test(draftText);

  const verifiedItems = [];
  if (succeededToolsCount > 0) {
    const recentSuccesses = toolResults
      .filter(entry => !toolResultFailed(entry))
      .slice(-4)
      .map(entry => `${entry.tool}${entry.args?.operation ? `(${entry.args.operation})` : entry.args?.scope ? `(${entry.args.scope})` : entry.args?.action ? `(${entry.args.action})` : ''}`);
    verifiedItems.push(`Executed ${succeededToolsCount} succeeding tool call(s): ${recentSuccesses.join(', ')}`);
  }
  if (unresolvedErrors.length === 0 && executedToolsCount > 0) {
    verifiedItems.push('No unresolved tool errors remain');
  }
  if (mutations.length > 0 && unverifiedMutations.length === 0) {
    verifiedItems.push('Verified all state-changing operation(s)');
  }
  if (reqs.hasPlan && reqs.openPlanSteps.length === 0) {
    verifiedItems.push('All active plan steps completed');
  }
  if (reqs.hasTodos && reqs.openTodoItems.length === 0) {
    verifiedItems.push('All persistent TODO items completed');
  }
  if (reqs.openSubtasks.length === 0 && subtasks.length > 0) {
    verifiedItems.push('All child subtasks completed');
  }

  const hardBlockers = [];
  const softWarnings = [];

  if (proposalType === 'final') {
    if (unresolvedErrors.length > 0 && claimsSuccess && !claimsFailureOrBlocker) {
      const first = unresolvedErrors[0];
      hardBlockers.push({
        code: 'UNRESOLVED_TOOL_ERROR',
        reason: `Tool "${first.tool}" failed (${first.error}: ${first.message}) with no subsequent recovery, yet the draft claims success.`,
        fix: `Either fix/retry "${first.tool}" and verify it succeeds, or honestly explain the observed failure (${first.error}) without claiming success.`
      });
    }
    if (reqs.openSubtasks.length > 0 && !claimsFailureOrBlocker && !acknowledgesPartial) {
      const sample = reqs.openSubtasks.slice(0, 3).map(s => `${s.ref}:${s.status}`).join(', ');
      hardBlockers.push({
        code: 'INCOMPLETE_SUBTASKS',
        reason: `Child subtask(s) are not completed (${sample}), yet the draft emits a final completion response.`,
        fix: 'Wait for, inspect, or resolve the remaining subtasks (or update/explain their actual status) before finishing.'
      });
    }
    if (reqs.openPlanSteps.length > 0 && !claimsFailureOrBlocker && !acknowledgesPartial) {
      hardBlockers.push({
        code: 'OPEN_PLAN_STEPS',
        reason: `Active plan still has ${reqs.openPlanSteps.length} unfinished step(s): ${reqs.openPlanSteps.slice(0, 3).join('; ')}.`,
        fix: 'Complete or update the remaining plan steps (or state clearly what remains unfinished) before sending the final response.'
      });
    }
    if (reqs.openTodoItems.length > 0 && !claimsFailureOrBlocker && !acknowledgesPartial) {
      const focusHint = reqs.activeTodoFocus
        ? ` Focus next on [${reqs.activeTodoFocus.id}] "${reqs.activeTodoFocus.title}".`
        : '';
      hardBlockers.push({
        code: 'OPEN_TODO_ITEMS',
        reason: `Persistent TODO list still has ${reqs.openTodoItems.length} unfinished item(s): ${reqs.openTodoItems.slice(0, 3).join('; ')}.`,
        fix: `Complete, skip, or update the remaining TODO items via manage_tasks (or honestly report what is blocked/pending) before sending the final response.${focusHint}`
      });
    }
    if (reqs.outboundSummary.failed > 0 && claimsSuccess && !claimsFailureOrBlocker && !acknowledgesPartial) {
      const sample = reqs.outboundSummary.failedItems.slice(0, 3).map(item => `${item.operation}${item.targetJid ? `->${item.targetJid}` : ''} (${item.errorCode || 'FAILED'})`).join(', ');
      hardBlockers.push({
        code: 'UNRESOLVED_OUTBOUND_FAILURE',
        reason: `${reqs.outboundSummary.failed} outbound delivery/action(s) failed (${sample}), yet the draft claims success.`,
        fix: 'Retry the failed outbound action(s) if safe, or honestly report which deliveries succeeded and which failed.'
      });
    }
    const isTraceOrVerifyGoal = TRACE_OR_INVESTIGATE_GOAL_RE.test(reqs.cleanGoal);
    const isCapabilityLookupGoal = CAPABILITY_LOOKUP_GOAL_RE.test(reqs.cleanGoal);
    if (usedDiscover && nonDiscoverSuccesses === 0 && (isTraceOrVerifyGoal || claimsVerification) && !isCapabilityLookupGoal && !claimsFailureOrBlocker && !acknowledgesPartial) {
      hardBlockers.push({
        code: 'DISCOVER_ONLY_NOT_FINAL_TRUTH',
        reason: 'Used whatsapp_operation(operation="discover") as the only succeeding check when tracing/verifying something, without checking actual runtime state, logs, code, or live data.',
        fix: 'Using discover dynamically is fine as a capability reference, never as the final source of truth. Keep tracing directly with real tools (read_file, list_files, run_command, run_python, diagnose, search_memory, search_episodes, or direct read-only whatsapp_operation calls like group_metadata, read_chat_history, list_events, list_media, contact_lookup, resolve_jid) before concluding.'
      });
    }
    const unverifiedCodeMutations = unverifiedMutations.filter(m => m.kind === 'code');
    const unverifiedOtherMutations = unverifiedMutations.filter(m => m.kind !== 'code');
    if (unverifiedCodeMutations.length > 0 && claimsVerification && !claimsFailureOrBlocker) {
      const files = unverifiedCodeMutations.map(m => m.detail || m.tool).join(', ');
      hardBlockers.push({
        code: 'UNVERIFIED_CODE_CLAIM',
        reason: `Modified ${files} and claimed verification/testing passed without running a follow-up check afterward.`,
        fix: `Run a real check (run_command, diagnose, or read_file) after editing ${files} to verify before claiming success.`
      });
    } else if (unverifiedOtherMutations.length > 0 && (claimsSuccess || claimsVerification) && !claimsFailureOrBlocker) {
      const summary = unverifiedOtherMutations.map(m => m.detail || m.tool).join(', ');
      hardBlockers.push({
        code: 'UNVERIFIED_MUTATION_CLAIM',
        reason: `Performed ${summary} without verifying the final state afterward, yet the draft claims it succeeded.`,
        fix: verificationHintFor(unverifiedOtherMutations)
      });
    }
  }

  if (proposalType === 'final' && executedToolsCount === 0 && sentRecords.length === 0 && reqs.isExplicitActionTask && claimsSuccess && !claimsFailureOrBlocker) {
    softWarnings.push({
      code: 'NO_TOOLS_EXECUTED_FOR_ACTION_CLAIM',
      reason: 'Zero tools ran during this task, yet the draft states an action/check succeeded.',
      fix: 'Execute the required tool now to verify real state before responding, unless the answer is purely quoted from verified recent context.'
    });
  }
  if (unverifiedMutations.length > 0 && hardBlockers.every(b => !['UNVERIFIED_CODE_CLAIM', 'UNVERIFIED_MUTATION_CLAIM'].includes(b.code))) {
    const codeOnly = unverifiedMutations.every(m => m.kind === 'code');
    if (codeOnly && reqs.isCodeOrDebugTask && !claimsVerification) {
      softWarnings.push({
        code: 'CODE_EDIT_NEEDS_VERIFICATION',
        reason: `Code/config was modified (${unverifiedMutations.map(m => m.detail || m.tool).join(', ')}) for a debug/fix task without a follow-up test/check.`,
        fix: 'Run tests/syntax check (`pnpm test` or `diagnose scope="self_test"`) and confirm before finishing.'
      });
    } else if (!claimsFailureOrBlocker) {
      softWarnings.push({
        code: 'MUTATION_NEEDS_VERIFICATION',
        reason: `Operation(s) ran (${unverifiedMutations.map(m => m.detail || m.tool).join(', ')}) without a follow-up verification read/check.`,
        fix: verificationHintFor(unverifiedMutations)
      });
    }
  }
  if (unresolvedErrors.length > 0 && !claimsSuccess) {
    softWarnings.push({
      code: 'TOOL_ERROR_PRESENT',
      reason: `Unresolved tool error (${unresolvedErrors[0].tool}: ${unresolvedErrors[0].error}). Verify the draft states the real root cause accurately.`
    });
  }

  const missingItems = [
    ...hardBlockers.map(item => item.reason),
    ...softWarnings.map(item => item.reason)
  ];

  const confirmed = hardBlockers.length === 0 && softWarnings.length === 0;
  const status = hardBlockers.length > 0
    ? 'needs_rethink'
    : softWarnings.length > 0
      ? 'needs_review'
      : (reqs.isExplicitActionTask || executedToolsCount > 0 ? 'confirmed' : 'casual_pass');

  const feedback = hardBlockers.length > 0
    ? `Task confirmation check failed for "${reqs.cleanGoal.slice(0, 100)}": ${hardBlockers.map(b => `${b.reason} ${b.fix}`).join(' ')}`
    : (softWarnings.length > 0
      ? softWarnings.map(w => `${w.reason}${w.fix ? ` ${w.fix}` : ''}`).join(' ')
      : null);

  return {
    confirmed,
    status,
    taskType: (reqs.isExplicitActionTask || executedToolsCount > 0) ? 'action' : 'casual',
    taskGoal: reqs.cleanGoal.slice(0, 240),
    hardBlockers,
    softWarnings,
    reasons: missingItems,
    feedback,
    verifiedItems,
    missingItems,
    metrics: {
      executedToolsCount,
      succeededToolsCount,
      failedToolsCount,
      unresolvedErrors,
      unverifiedMutations,
      openPlanSteps: reqs.openPlanSteps,
      planSummary: reqs.planSummary,
      openTodoItems: reqs.openTodoItems,
      todoSummary: reqs.todoSummary,
      outboundSummary: reqs.outboundSummary,
      openSubtasks: reqs.openSubtasks
    }
  };
}
