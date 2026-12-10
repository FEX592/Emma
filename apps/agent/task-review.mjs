const EXPLICIT_ACTION_TASK_RE = /\b(?:fix|debug|diagnose|repair|troubleshoot|investigate|edit|modify|rewrite|write|create|delete|remove|update|configure|set\s+up|setup|schedule|trigger|send|forward|reply|react|pin|star|mute|unmute|block|unblock|allow|disallow|promote|demote|kick|pull|download|upload|run|execute|test|lint|compile|build|install|check|inspect|verify|confirm|restart|audit|search|find|list)\b/i;

const CODE_OR_DEBUG_GOAL_RE = /\b(?:debug|fix|bug|error|fail(?:ed|ing|ure)?|issue|broken|crash|traceback|exception|lint|test|compile|syntax|diagnostic|diagnostics|repair|code|script|patch|refactor)\b/i;

const SUCCESS_CLAIM_RE = /\b(?:i(?:'ve|\s+have|\s+just)?\s+(?:fixed|updated|created|edited|deleted|removed|sent|forwarded|ran|executed|tested|repaired|verified|confirmed|debugged|resolved|configured|installed|saved|restarted|checked|completed|finished|applied|enabled|disabled|cleared|rebuilt)|done[!,. ]|all\s+set|successfully|tests?\s+(?:are\s+)?pass(?:ed|ing)?|everything\s+(?:is\s+)?(?:working|fixed|resolved|healthy|clean)|confirmed\s+and\s+verified|has\s+been\s+(?:fixed|updated|created|deleted|sent|repaired|verified|resolved))\b/i;

const VERIFICATION_CLAIM_RE = /\b(?:verified|confirmed|tested|tests?\s+(?:pass(?:ed|ing)?|succeeded|ran\s+cleanly)|lint(?:ed)?\s+clean|syntax\s+check\s+passed|debugged\s+and\s+fixed|re-?tested)\b/i;

const FAILURE_OR_BLOCKER_RE = /\b(?:fail(?:ed|ing|ure)?|error|couldn['’]?t|could\s+not|can['’]?t|cannot|unable\s+to|blocked|broken|not\s+working|still\s+(?:broken|failing|down|unpaired|offline|missing)|didn['’]?t\s+work|unverified|couldn['’]?t\s+verify|not\s+configured|missing\s+(?:key|token|permission|access|file)|stopped|paused)\b/i;

const CODE_OR_CONFIG_PATH_RE = /(?:^|\/)(?:apps|src|lib|scripts|config|tests|quick-actions|skills|sockets)\/|(?:\.(?:mjs|js|cjs|ts|tsx|jsx|py|sh|json|yaml|yml))$/i;

export function stripGoalWrapper(rawGoal) {
  let text = String(rawGoal || '').trim();
  text = text.replace(/^\[WhatsApp\s+(?:Group|DM|Event)[^\]]*\]:\s*/i, '');
  text = text.replace(/^\[Current chat[^\]]*\]:?\s*/i, '');
  return text.trim();
}

export function analyzeTaskRequirements(taskGoal, { activePlan = null, subtasks = [] } = {}) {
  const cleanGoal = stripGoalWrapper(taskGoal);
  const planSteps = Array.isArray(activePlan)
    ? activePlan
    : (Array.isArray(activePlan?.steps) ? activePlan.steps : []);
  const openPlanSteps = planSteps
    .filter(step => {
      if (!step || typeof step !== 'object') return false;
      const st = String(step.status || '').trim().toLowerCase();
      return Boolean(st) && !['completed', 'skipped', 'done'].includes(st);
    })
    .map(step => String(step?.title || step?.description || step?.id || 'pending step').trim())
    .filter(Boolean);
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
    openPlanSteps,
    openSubtasks
  };
}

function toolResultFailed(entry) {
  const res = entry?.result;
  if (!res || typeof res !== 'object') return false;
  if (res.ok === false) return true;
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

function isMutatingCodeOrConfigCall(entry) {
  if (!entry || toolResultFailed(entry)) return false;
  if (entry.tool === 'write_file') {
    const targetPath = String(entry.args?.path || '');
    return CODE_OR_CONFIG_PATH_RE.test(targetPath);
  }
  if (entry.tool === 'quick_action' && ['create', 'edit', 'save'].includes(String(entry.args?.action || ''))) {
    return true;
  }
  if (entry.tool === 'manage_capabilities' && entry.args?.action === 'stage_tool') {
    return true;
  }
  return false;
}

function isVerificationCall(entry) {
  if (!entry || toolResultFailed(entry)) return false;
  if (['run_command', 'run_python', 'diagnose'].includes(entry.tool)) return true;
  if (entry.tool === 'quick_action' && ['run', 'inspect'].includes(String(entry.args?.action || ''))) return true;
  if (entry.tool === 'read_file') return true;
  return false;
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
  for (let i = 0; i < toolResults.length; i += 1) {
    const entry = toolResults[i];
    if (!toolResultFailed(entry)) {
      succeededToolsCount += 1;
      continue;
    }
    failedToolsCount += 1;
    const keyLastSuccess = succeededByKey.get(toolTargetKey(entry));
    const toolLastSuccess = succeededByTool.get(String(entry?.tool || ''));
    const recoveredLater = (keyLastSuccess !== undefined && keyLastSuccess > i)
      || (toolLastSuccess !== undefined && toolLastSuccess > i && entry.tool !== 'whatsapp_operation');
    if (!recoveredLater) {
      unresolvedErrors.push({
        step: entry.step,
        tool: entry.tool,
        error: String(entry.result?.error || entry.result?.code || 'TOOL_ERROR'),
        message: String(entry.result?.message || entry.result?.reason || 'Tool call did not succeed.').slice(0, 180)
      });
    }
  }

  let lastCodeMutationIndex = -1;
  let lastVerificationAfterMutationIndex = -1;
  const codeEdits = [];
  for (let i = 0; i < toolResults.length; i += 1) {
    const entry = toolResults[i];
    if (isMutatingCodeOrConfigCall(entry)) {
      lastCodeMutationIndex = i;
      codeEdits.push({
        step: entry.step,
        tool: entry.tool,
        detail: String(entry.args?.path || entry.args?.name || entry.args?.action || '')
      });
    } else if (lastCodeMutationIndex >= 0 && isVerificationCall(entry)) {
      lastVerificationAfterMutationIndex = i;
    }
  }
  const unverifiedMutations = lastCodeMutationIndex >= 0 && lastVerificationAfterMutationIndex < lastCodeMutationIndex
    ? codeEdits.slice(-3)
    : [];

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
  if (codeEdits.length > 0 && unverifiedMutations.length === 0) {
    verifiedItems.push('Verified code/config changes after final edit');
  }
  if (reqs.hasPlan && reqs.openPlanSteps.length === 0) {
    verifiedItems.push('All active plan steps completed');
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
    if (unverifiedMutations.length > 0 && claimsVerification && !claimsFailureOrBlocker) {
      const files = unverifiedMutations.map(m => m.detail || m.tool).join(', ');
      hardBlockers.push({
        code: 'UNVERIFIED_CODE_CLAIM',
        reason: `Modified ${files} and claimed verification/testing passed without running a follow-up check afterward.`,
        fix: `Run a real check (run_command, diagnose, or read_file) after editing ${files} to verify before claiming success.`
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
  if (unverifiedMutations.length > 0 && !claimsVerification && reqs.isCodeOrDebugTask) {
    softWarnings.push({
      code: 'CODE_EDIT_NEEDS_VERIFICATION',
      reason: `Code/config was modified (${unverifiedMutations.map(m => m.detail || m.tool).join(', ')}) for a debug/fix task without a follow-up test/check.`,
      fix: 'Run tests/syntax check (`pnpm test` or `diagnose scope="self_test"`) and confirm before finishing.'
    });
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
      openSubtasks: reqs.openSubtasks
    }
  };
}
