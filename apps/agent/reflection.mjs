import { stripGoalWrapper } from './task-review.mjs';

export const REFLECTION_DESTINATIONS = Object.freeze([
  'none',
  'learning_memory',
  'project_memory',
  'reference',
  'skill',
  'quick_action',
  'existing_improvement'
]);

export const CONFIDENCE_TIERS = Object.freeze(['hypothesis', 'likely', 'proven']);

const TRIVIAL_GOAL_RE = /^(?:hi|hey|hello|yo|sup|good\s+(?:morning|afternoon|evening)|thanks?|thank\s+you|ok(?:ay)?|cool|nice|lol|lmao|haha|gm|gn|ping|test)\b[.!?~\s]*$/i;
const PROJECT_HINT_RE = /\b(?:project|repo|repository|codebase|workspace|package\.json|config|endpoint|port|schema|migration|branch|deploy|build|directory|service|server\.mjs|engine\.mjs|store\.mjs|baileys\.mjs|apps\/|tests\/|scripts\/)\b/i;
const REFERENCE_HINT_RE = /\b(?:socket|baileys|gitplog|protocol|api|method|capability|format|header|codec|granule|opus|mime|sqlite|schema|error\s+code|status\s+code|jid|lid|endpoint)\b/i;
const REPEATABLE_OP_RE = /\b(?:every\s+(?:day|time|week)|whenever|again|repeat(?:edly)?|always|quick\s*action|slash\s*command|shortcut|one[- ]?shot|routine|batch|template)\b/i;

function cleanReflectionGoal(rawGoal) {
  return stripGoalWrapper(rawGoal)
    .replace(/^\[[^\]]+\]:\s*/, '')
    .trim();
}

function norm(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(value) {
  return new Set(
    norm(value)
      .split(' ')
      .filter(token => token.length >= 3)
  );
}

function jaccardSimilarity(a, b) {
  const sa = a instanceof Set ? a : tokenSet(a);
  const sb = b instanceof Set ? b : tokenSet(b);
  if (!sa.size || !sb.size) return 0;
  let intersection = 0;
  for (const token of sa) if (sb.has(token)) intersection += 1;
  return intersection / (sa.size + sb.size - intersection);
}

function toolSignature(entry) {
  const tool = String(entry?.tool || '').trim();
  const args = entry?.args && typeof entry.args === 'object' ? entry.args : {};
  const detail = args.operation || args.action || args.scope || args.path || args.name || args.slug || '';
  return detail ? `${tool}(${String(detail).slice(0, 60)})` : tool;
}

function normalizeSequence(tools) {
  return (Array.isArray(tools) ? tools : [])
    .map(item => String(item || '').trim())
    .filter(Boolean);
}

function isDiscoverOnly(toolCalls) {
  return toolCalls.length > 0 && toolCalls.every(call =>
    String(call.tool || '') === 'whatsapp_operation'
    && String(call.args?.operation || '').trim().toLowerCase() === 'discover'
  );
}

/**
 * Assesses whether a completed execution was actually optimal, separating
 * what worked, what was necessary, and what was redundant or improvable.
 */
export function assessExecutionOptimality({ task = {}, context = {}, traces = [] } = {}) {
  const traceList = Array.isArray(traces) ? traces : [];
  const toolResults = traceList.filter(t => t?.event === 'tool.result' && t?.details?.tool);
  const toolErrors = traceList.filter(t =>
    t?.event === 'tool.error' || t?.event === 'tool.rethink_blocked' || t?.event === 'proposal.repair'
  );
  const guardrailRethinks = traceList.filter(t => t?.event === 'guardrail.rethink');
  const planSets = traceList.filter(t => t?.event === 'agent.plan_set');

  const usedSignatures = toolResults.map(t => toolSignature(t.details));
  const uniqueTools = [...new Set(toolResults.map(t => String(t.details.tool)))];
  const uniqueSignatures = [...new Set(usedSignatures)];

  // Detect repeated identical calls that likely represent redundant work or polling churn.
  const sigCounts = new Map();
  for (const sig of usedSignatures) sigCounts.set(sig, (sigCounts.get(sig) || 0) + 1);
  const redundantCalls = [...sigCounts.entries()]
    .filter(([, count]) => count >= 2)
    .map(([signature, count]) => ({ signature, count, excess: count - 1 }));

  const whatWorked = [];
  if (uniqueSignatures.length > 0) {
    whatWorked.push(`Succeeded via ${uniqueSignatures.slice(0, 6).join(' -> ')}`);
  }
  const recoveredPairs = [];
  const pendingErrors = [];
  for (const tr of traceList) {
    if (tr?.event === 'tool.error' || tr?.event === 'tool.rethink_blocked') {
      pendingErrors.push(tr);
    } else if (tr?.event === 'tool.result' && tr?.details?.tool && pendingErrors.length > 0) {
      const prior = pendingErrors.pop();
      recoveredPairs.push({
        failedTool: String(prior.details?.tool || ''),
        errorCode: String(prior.details?.code || prior.details?.reason || 'TOOL_ERROR'),
        recoveredWith: toolSignature(tr.details)
      });
    }
  }
  if (recoveredPairs.length > 0) {
    whatWorked.push(`Recovered cleanly from ${recoveredPairs.length} error(s) (e.g. ${recoveredPairs[0].failedTool}:${recoveredPairs[0].errorCode} -> ${recoveredPairs[0].recoveredWith})`);
  }

  // Necessary steps: unique successful tools minus excess retries/duplicates.
  const whatWasNecessary = uniqueSignatures.filter(sig => !sig.startsWith('whatsapp_operation(discover)'));
  if (whatWasNecessary.length === 0 && uniqueSignatures.length > 0) {
    whatWasNecessary.push(...uniqueSignatures);
  }

  const whatCouldBeImproved = [];
  const unnecessarySteps = [];
  if (redundantCalls.length > 0) {
    const desc = redundantCalls.slice(0, 3).map(r => `${r.signature} (${r.count}x)`).join(', ');
    unnecessarySteps.push(`Repeated identical call(s): ${desc}`);
    whatCouldBeImproved.push(`Reduce repeated call(s): ${desc}`);
  }
  if (toolErrors.length > 0) {
    const codes = [...new Set(toolErrors.map(e => String(e.details?.code || e.details?.reason || 'TOOL_ERROR')))];
    whatCouldBeImproved.push(`Avoid initial error(s) (${codes.slice(0, 3).join(', ')}) by validating inputs or preconditions first`);
  }
  if (guardrailRethinks.length > 0) {
    const reasons = [...new Set(guardrailRethinks.map(g => String(g.details?.reason || 'review')).slice(0, 2))];
    whatCouldBeImproved.push(`Tighten verification/reply discipline before final draft (flagged: ${reasons.join(', ')})`);
  }
  if (planSets.length >= 2) {
    whatCouldBeImproved.push(`Plan was revised ${planSets.length} times — gather slightly more upfront evidence before locking complex steps`);
  }
  const hasDiscoverCall = usedSignatures.some(sig => sig === 'whatsapp_operation(discover)');
  const onlyDiscover = isDiscoverOnly(toolResults.map(t => t.details));
  if (hasDiscoverCall && onlyDiscover) {
    whatCouldBeImproved.push('Only ran discover; pair capability checks with direct state/log verification when tracing issues');
  }

  const totalCalls = toolResults.length;
  const excessCount = redundantCalls.reduce((sum, r) => sum + r.excess, 0);
  const penalty = Math.min(0.7, (excessCount * 0.1) + (toolErrors.length * 0.12) + (guardrailRethinks.length * 0.1) + (onlyDiscover ? 0.25 : 0));
  const efficiencyScore = totalCalls === 0 ? 1 : Number(Math.max(0.2, 1 - penalty).toFixed(2));
  const optimal = toolErrors.length === 0 && redundantCalls.length === 0 && guardrailRethinks.length === 0 && !onlyDiscover;

  return {
    optimal,
    efficiencyScore,
    totalToolCalls: totalCalls,
    uniqueTools,
    uniqueSignatures,
    errorCount: toolErrors.length,
    guardrailRethinkCount: guardrailRethinks.length,
    planRevisionCount: planSets.length,
    recoveredPairs,
    redundantCalls,
    unnecessarySteps,
    whatWorked,
    whatWasNecessary,
    whatCouldBeImproved
  };
}

function overlapSimilarity(a, b) {
  const sa = a instanceof Set ? a : tokenSet(a);
  const sb = b instanceof Set ? b : tokenSet(b);
  const minSize = Math.min(sa.size, sb.size);
  if (minSize < 2) return 0;
  let intersection = 0;
  for (const token of sa) if (sb.has(token)) intersection += 1;
  return intersection / minSize;
}

/**
 * Finds the closest existing Quick Action, Skill, Lesson, or Memory to avoid duplicates
 * and encourage consolidating/improving existing knowledge instead.
 */
export function findExistingKnowledgeMatch({
  goal = '',
  workflowSignature = '',
  existingQuickActions = [],
  existingSkills = [],
  existingLessons = [],
  existingMemories = []
} = {}) {
  const cleanGoalTokens = tokenSet(goal);
  const combinedTokens = tokenSet(`${goal} ${workflowSignature}`);
  const normGoal = norm(goal);

  let bestQuickAction = null;
  for (const qa of Array.isArray(existingQuickActions) ? existingQuickActions : []) {
    const slug = String(qa?.slug || qa?.name || '').trim();
    if (!slug) continue;
    const text = `${slug} ${qa?.title || ''} ${qa?.description || ''} ${qa?.command || ''}`;
    const sim = Math.max(jaccardSimilarity(cleanGoalTokens, text), overlapSimilarity(cleanGoalTokens, text) * 0.85);
    if (sim >= 0.45 && (!bestQuickAction || sim > bestQuickAction.score)) {
      bestQuickAction = { kind: 'quick_action', id: slug, label: slug, score: Number(sim.toFixed(2)) };
    }
  }

  let bestSkill = null;
  for (const skill of Array.isArray(existingSkills) ? existingSkills : []) {
    const name = String(typeof skill === 'string' ? skill : (skill?.name || skill?.id || '')).trim();
    if (!name) continue;
    const text = typeof skill === 'string' ? skill : `${name} ${skill?.description || ''}`;
    const sim = Math.max(jaccardSimilarity(cleanGoalTokens, text), overlapSimilarity(cleanGoalTokens, text) * 0.85);
    if (sim >= 0.45 && (!bestSkill || sim > bestSkill.score)) {
      bestSkill = { kind: 'skill', id: name, label: name, score: Number(sim.toFixed(2)) };
    }
  }

  let bestLesson = null;
  for (const lesson of Array.isArray(existingLessons) ? existingLessons : []) {
    if (!lesson || lesson.reviewStatus === 'retired') continue;
    const text = `${lesson.triggerPattern || ''} ${lesson.lesson || ''} ${lesson.resolution || ''} ${lesson.toolName || ''}`;
    const sim = Math.max(
      normGoal && norm(lesson.triggerPattern) === normGoal ? 1 : 0,
      jaccardSimilarity(combinedTokens, text)
    );
    if (sim >= 0.48 && (!bestLesson || sim > bestLesson.score)) {
      bestLesson = {
        kind: 'lesson',
        id: lesson.id,
        label: lesson.lesson || lesson.triggerPattern || lesson.id,
        score: Number(sim.toFixed(2)),
        confidence: Number(lesson.confidence || 0.6)
      };
    }
  }

  let bestMemory = null;
  for (const mem of Array.isArray(existingMemories) ? existingMemories : []) {
    if (!mem || !mem.key) continue;
    const text = `${mem.key} ${mem.content || ''}`;
    const sim = jaccardSimilarity(cleanGoalTokens, text);
    if (sim >= 0.55 && (!bestMemory || sim > bestMemory.score)) {
      bestMemory = { kind: 'memory', id: mem.key, label: mem.key, score: Number(sim.toFixed(2)) };
    }
  }

  const best = [bestQuickAction, bestSkill, bestLesson, bestMemory]
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)[0] || null;

  return {
    best,
    quickAction: bestQuickAction,
    skill: bestSkill,
    lesson: bestLesson,
    memory: bestMemory
  };
}

/**
 * Learning Quality Control gate:
 * - Reusability assessment (ignore trivial/one-off banter)
 * - Evidence validation (never learn from unverified success)
 * - Duplicate/consolidation detection
 * - Confidence tier assessment (proven vs likely vs hypothesis)
 * - Consequential change approval flag
 */
export function evaluateLearningQuality({
  task = {},
  context = {},
  traces = [],
  confirmation = null,
  optimality = null,
  duplicateMatch = null,
  priorEpisodeCount = 0
} = {}) {
  const cleanGoal = cleanReflectionGoal(task?.goal || '');
  const opt = optimality || assessExecutionOptimality({ task, context, traces });
  const toolResults = (Array.isArray(traces) ? traces : []).filter(t => t?.event === 'tool.result' && t?.details?.tool);

  const reasons = [];
  const isCompleted = String(task?.status || 'completed') === 'completed';
  const isTrivial = !cleanGoal || cleanGoal.length < 8 || TRIVIAL_GOAL_RE.test(cleanGoal);
  const hasDiscoverOnly = isDiscoverOnly(toolResults.map(t => t.details));
  const hasHardBlockers = Array.isArray(confirmation?.hardBlockers) && confirmation.hardBlockers.length > 0;
  const hasUnresolvedErrors = Array.isArray(confirmation?.metrics?.unresolvedErrors) && confirmation.metrics.unresolvedErrors.length > 0;
  const explicitlyUnverified = confirmation?.confirmed === false && (hasHardBlockers || hasUnresolvedErrors);

  // 1. Evidence validation
  const evidenceValid = isCompleted && !explicitlyUnverified && !hasDiscoverOnly && (toolResults.length > 0 || confirmation?.confirmed === true);
  if (!isCompleted) reasons.push('task_not_completed');
  if (explicitlyUnverified) reasons.push('unverified_or_unresolved_errors');
  if (hasDiscoverOnly) reasons.push('discover_only_not_verifiable');
  if (toolResults.length === 0) reasons.push('no_tool_evidence');

  // 2. Reusability assessment
  let reusabilityScore = 0;
  if (!isTrivial) reusabilityScore += 0.25;
  if (opt.uniqueSignatures.length >= 2) reusabilityScore += 0.25;
  else if (opt.uniqueSignatures.length === 1) reusabilityScore += 0.1;
  if (opt.recoveredPairs.length > 0) reusabilityScore += 0.25;
  if (opt.guardrailRethinkCount > 0) reusabilityScore += 0.1;
  if (priorEpisodeCount >= 1 || REPEATABLE_OP_RE.test(cleanGoal)) reusabilityScore += 0.25;
  if (PROJECT_HINT_RE.test(cleanGoal) || REFERENCE_HINT_RE.test(cleanGoal)) reusabilityScore += 0.1;
  if (opt.planRevisionCount >= 1 && opt.uniqueSignatures.length >= 2) reusabilityScore += 0.1;
  reusabilityScore = Number(Math.min(1, reusabilityScore).toFixed(2));

  const reusable = !isTrivial && evidenceValid && reusabilityScore >= 0.4;
  if (isTrivial) reasons.push('trivial_one_off');
  else if (reusabilityScore < 0.4) reasons.push('low_reusability');

  // 3. Confidence assessment (distinguish proven techniques from hypotheses)
  let confidence = 0.45;
  if (evidenceValid) confidence += 0.15;
  if (opt.optimal) confidence += 0.12;
  if (opt.uniqueSignatures.length >= 2) confidence += 0.08;
  if (priorEpisodeCount >= 1) confidence += 0.1;
  if (duplicateMatch?.lesson?.confidence) confidence = Math.max(confidence, Math.min(0.95, duplicateMatch.lesson.confidence + 0.06));
  if (opt.errorCount > 0 && opt.recoveredPairs.length === 0) confidence -= 0.18;
  if (!opt.optimal && opt.redundantCalls.length >= 2) confidence -= 0.08;
  confidence = Number(Math.max(0.15, Math.min(0.96, confidence)).toFixed(2));

  const confidenceTier = (confidence >= 0.78 && (priorEpisodeCount >= 1 || Boolean(duplicateMatch?.lesson) || opt.optimal))
    ? 'proven'
    : (confidence >= 0.55 ? 'likely' : 'hypothesis');

  return {
    shouldPreserve: reusable,
    evidenceValid,
    reusable,
    reusabilityScore,
    confidence,
    confidenceTier,
    isDuplicate: Boolean(duplicateMatch?.best),
    consolidatesWith: duplicateMatch?.best || null,
    reasons
  };
}

/**
 * Routes a genuinely reusable discovery to the single best destination
 * without polluting Skills or Quick Actions with unapproved overwrites.
 */
export function classifyKnowledgeDestination({
  task = {},
  optimality = null,
  quality = null,
  duplicateMatch = null,
  priorEpisodeCount = 0
} = {}) {
  if (!quality?.shouldPreserve) {
    return { destination: 'none', requiresApproval: false, reason: (quality?.reasons || []).join(', ') || 'not_worth_preserving' };
  }
  const cleanGoal = cleanReflectionGoal(task?.goal || '');
  const usedTools = normalizeSequence(optimality?.uniqueTools);
  const sigCount = optimality?.uniqueSignatures?.length || 0;

  // Prefer improving an existing Quick Action or Skill over creating duplicates (requires approval).
  if (duplicateMatch?.quickAction) {
    return {
      destination: 'existing_improvement',
      targetKind: 'quick_action',
      targetId: duplicateMatch.quickAction.id,
      requiresApproval: true,
      reason: `Matches existing Quick Action "${duplicateMatch.quickAction.id}" (similarity ${duplicateMatch.quickAction.score}); propose improvement instead of duplicating.`
    };
  }
  if (duplicateMatch?.skill) {
    return {
      destination: 'existing_improvement',
      targetKind: 'skill',
      targetId: duplicateMatch.skill.id,
      requiresApproval: true,
      reason: `Matches existing Skill "${duplicateMatch.skill.id}" (similarity ${duplicateMatch.skill.score}); propose improvement instead of duplicating.`
    };
  }

  // Frequently repeated operation -> Quick Action candidate (approval required before creating/changing).
  const isRepeatedOp = priorEpisodeCount >= 2 || (REPEATABLE_OP_RE.test(cleanGoal) && priorEpisodeCount >= 1);
  if (isRepeatedOp && sigCount >= 1 && sigCount <= 5 && optimality?.errorCount === 0) {
    return {
      destination: 'quick_action',
      targetKind: 'quick_action',
      targetId: null,
      requiresApproval: true,
      reason: 'Frequently repeated verified workflow — good candidate for a parameterized Quick Action.'
    };
  }

  // Reusable multi-step procedure -> Skill candidate (approval required).
  const isMultiStepProcedure = sigCount >= 3 && quality.confidenceTier !== 'hypothesis' && !usedTools.every(t => t === 'read_file');
  if (isMultiStepProcedure && (priorEpisodeCount >= 1 || optimality?.planRevisionCount >= 1 || optimality?.optimal)) {
    return {
      destination: 'skill',
      targetKind: 'skill',
      targetId: null,
      requiresApproval: true,
      reason: 'General multi-step verified procedure — strong candidate for a reusable Skill.'
    };
  }

  // Useful technical discovery -> Reference note.
  if (REFERENCE_HINT_RE.test(cleanGoal) && optimality?.uniqueSignatures?.length >= 1) {
    return {
      destination: 'reference',
      targetKind: 'reference',
      targetId: duplicateMatch?.lesson?.id || null,
      requiresApproval: false,
      reason: 'Technical discovery worth consolidating as a reusable reference.'
    };
  }

  // Project-specific durable info -> Project memory (when no duplicate lesson supersedes it).
  if (PROJECT_HINT_RE.test(cleanGoal) && optimality?.recoveredPairs?.length === 0) {
    return {
      destination: 'project_memory',
      targetKind: 'memory',
      targetId: duplicateMatch?.memory?.id || null,
      requiresApproval: false,
      reason: 'Project-specific durable context suitable for project memory.'
    };
  }

  // Default reusable discovery -> Learning memory (consolidates existing lessons automatically).
  return {
    destination: 'learning_memory',
    targetKind: 'lesson',
    targetId: duplicateMatch?.lesson?.id || null,
    requiresApproval: false,
    reason: duplicateMatch?.lesson
      ? `Consolidates and reinforces existing lesson "${duplicateMatch.lesson.id}".`
      : 'Reusable workflow or recovery lesson worth preserving in learning memory.'
  };
}

function buildReflectionKey(goal, uniqueSignatures, destination) {
  const goalSlug = norm(stripGoalWrapper(goal)).split(' ').slice(0, 6).join('-') || 'task';
  const toolSlug = uniqueSignatures.slice(0, 3).map(sig => norm(sig).replace(/\s+/g, '_')).join('+') || 'none';
  return `${destination}:${goalSlug}:${toolSlug}`.slice(0, 140);
}

/**
 * Pure entry point that reviews a completed task end-to-end and returns a
 * structured post-task reflection with quality control and destination routing.
 */
export function buildPostTaskReflection({
  task = {},
  context = {},
  traces = [],
  confirmation = null,
  existingQuickActions = [],
  existingSkills = [],
  existingLessons = [],
  existingMemories = [],
  outcome = ''
} = {}) {
  const cleanGoal = cleanReflectionGoal(task?.goal || '');
  const priorEpisodes = Array.isArray(context?.episodes) ? context.episodes : [];
  const goalTokens = tokenSet(cleanGoal);
  const similarPriorCount = priorEpisodes.filter(ep =>
    ep?.taskId !== task?.id && jaccardSimilarity(goalTokens, `${ep?.goal || ''} ${ep?.outcome || ''}`) >= 0.42
  ).length;

  const optimality = assessExecutionOptimality({ task, context, traces });
  const workflowSummary = optimality.whatWasNecessary.slice(0, 6).join(' -> ');

  const duplicateMatch = findExistingKnowledgeMatch({
    goal: cleanGoal,
    workflowSignature: workflowSummary,
    existingQuickActions,
    existingSkills,
    existingLessons,
    existingMemories
  });

  const quality = evaluateLearningQuality({
    task,
    context,
    traces,
    confirmation,
    optimality,
    duplicateMatch,
    priorEpisodeCount: similarPriorCount
  });

  const routing = classifyKnowledgeDestination({
    task,
    optimality,
    quality,
    duplicateMatch,
    priorEpisodeCount: similarPriorCount
  });

  const reflectionKey = buildReflectionKey(cleanGoal, optimality.uniqueSignatures, routing.destination);
  const status = !quality.shouldPreserve
    ? 'skipped'
    : routing.requiresApproval
      ? 'pending_approval'
      : (duplicateMatch.best ? 'consolidated' : 'saved');

  const summary = quality.shouldPreserve
    ? `${optimality.optimal ? 'Optimal' : 'Suboptimal'} completion (efficiency ${optimality.efficiencyScore}, ${quality.confidenceTier}): ${workflowSummary || cleanGoal.slice(0, 80)}.`
    : `Skipped saving (${quality.reasons.join(', ') || 'low reusability'}).`;

  const lessonText = optimality.recoveredPairs.length > 0
    ? `When "${cleanGoal.slice(0, 90)}" hit ${optimality.recoveredPairs[0].failedTool}:${optimality.recoveredPairs[0].errorCode}, recovered via ${optimality.recoveredPairs[0].recoveredWith}.`
    : `Completed "${cleanGoal.slice(0, 90)}" using ${workflowSummary || 'direct reply'}.`;

  const resolutionParts = [];
  if (optimality.whatWasNecessary.length > 0) {
    resolutionParts.push(`Necessary steps: ${optimality.whatWasNecessary.slice(0, 6).join(' -> ')}.`);
  }
  if (optimality.whatCouldBeImproved.length > 0) {
    resolutionParts.push(`Improve next time: ${optimality.whatCouldBeImproved.slice(0, 2).join('; ')}.`);
  } else if (optimality.optimal) {
    resolutionParts.push('Clean execution with no redundant calls or errors.');
  }
  const resolutionText = resolutionParts.join(' ').trim() || String(outcome || cleanGoal).slice(0, 240);

  return {
    reflectionKey,
    taskId: task?.id || null,
    actorId: task?.actorId || 'local-owner',
    conversationId: task?.conversationId || null,
    goal: cleanGoal.slice(0, 240),
    destination: routing.destination,
    targetKind: routing.targetKind || null,
    targetId: routing.targetId || null,
    requiresApproval: routing.requiresApproval,
    status,
    summary,
    lesson: lessonText.slice(0, 400),
    resolution: resolutionText.slice(0, 500),
    routingReason: routing.reason,
    quality,
    optimality,
    similarPriorCount,
    duplicateMatch: duplicateMatch.best
  };
}

const KIND_LABELS = Object.freeze({
  quick_action: { created: 'New Quick Action', updated: 'Quick Action Updated' },
  skill: { created: 'New Skill', updated: 'Skill Improvement' },
  reference: { created: 'New Reference', updated: 'Reference Updated' },
  project_memory: { created: 'Project Knowledge Saved', updated: 'Project Knowledge Updated' },
  learning_memory: { created: 'Knowledge Saved', updated: 'Knowledge Update' },
  capability_tool: { created: 'New Capability Tool', updated: 'Capability Tool Updated' }
});

/**
 * Formats a concise, structured Learning & Capability Notification.
 * Strictly returns null unless the change has been BOTH saved AND validated
 * (never emits for merely proposed / pending_approval items).
 */
export function buildCapabilityNotification({
  kind = 'learning_memory',
  action = 'created',
  title = '',
  whyUseful = '',
  futureCapability = '',
  confidenceTier = null,
  version = 1,
  saved = false,
  validated = false,
  dedupeKey = null,
  taskId = null,
  actorId = null,
  conversationId = null
} = {}) {
  const safeAction = action === 'updated' ? 'updated' : (action === 'created' ? 'created' : 'proposed');
  // Critical rule: notify ONLY after successfully saved & validated, never merely proposed.
  if (!saved || !validated || safeAction === 'proposed') return null;
  const cleanTitle = String(title || '').trim().slice(0, 140);
  const cleanWhy = String(whyUseful || '').trim().slice(0, 260);
  const cleanFuture = String(futureCapability || '').trim().slice(0, 260);
  if (!cleanTitle || !cleanWhy || !cleanFuture) return null;

  const labelSet = KIND_LABELS[kind] || KIND_LABELS.learning_memory;
  const heading = labelSet[safeAction] || labelSet.created;
  const statusLabel = safeAction === 'updated' ? `Updated${version > 1 ? ` (v${version})` : ''}` : 'Newly created';
  const confidenceSuffix = confidenceTier ? ` • ${confidenceTier}` : '';
  const lines = [
    `${heading}: ${cleanTitle}`,
    `Status: ${statusLabel}${confidenceSuffix}`,
    `Why useful: ${cleanWhy}`,
    `Future use: ${cleanFuture}`
  ];
  const key = dedupeKey
    ? String(dedupeKey).slice(0, 180)
    : `${kind}:${safeAction}:${norm(cleanTitle).slice(0, 60)}:v${version}:${taskId || 'global'}`;

  return {
    dedupeKey: key,
    taskId: taskId || null,
    actorId: actorId || null,
    conversationId: conversationId || null,
    kind,
    action: safeAction,
    title: cleanTitle,
    whyUseful: cleanWhy,
    futureCapability: cleanFuture,
    confidenceTier: confidenceTier || null,
    version: Math.max(1, Number(version) || 1),
    validated: true,
    saved: true,
    message: lines.join('\n')
  };
}

/**
 * Builds a notification from a completed post-task reflection ONLY when the
 * reflection was actually saved/consolidated & validated (never for pending_approval).
 */
export function buildNotificationFromReflection(reflection, { savedRecord = null } = {}) {
  if (!reflection || !savedRecord) return null;
  if (!reflection.quality?.shouldPreserve || reflection.requiresApproval) return null;
  if (reflection.status === 'pending_approval' || reflection.status === 'skipped') return null;

  const dest = reflection.destination;
  if (!['reference', 'project_memory', 'learning_memory'].includes(dest)) return null;

  const isUpdate = Boolean(
    reflection.status === 'consolidated'
    || savedRecord.merged
    || Number(savedRecord.version || 1) > 1
  );
  const title = dest === 'reference'
    ? (reflection.goal || 'Technical reference').slice(0, 90)
    : dest === 'project_memory'
      ? (savedRecord.key || reflection.goal || 'Project context').slice(0, 90)
      : (reflection.lesson || reflection.goal || 'Task lesson').slice(0, 90);

  const whyUseful = reflection.routingReason
    || (reflection.optimality?.recoveredPairs?.length
      ? 'Captured a verified recovery approach from this task.'
      : 'Captured a verified, reusable pattern from this completed task.');

  const futureCapability = dest === 'reference'
    ? 'Lets me reuse this verified technical discovery directly instead of rediscovering it.'
    : dest === 'project_memory'
      ? 'Lets me remember this project context automatically in future tasks.'
      : (reflection.resolution || 'Lets me apply this proven workflow and avoid unnecessary steps on similar tasks.');

  return buildCapabilityNotification({
    kind: dest,
    action: isUpdate ? 'updated' : 'created',
    title,
    whyUseful,
    futureCapability,
    confidenceTier: savedRecord.confidenceTier || reflection.quality?.confidenceTier || null,
    version: Number(savedRecord.version || 1),
    saved: true,
    validated: true,
    dedupeKey: `reflect:${reflection.reflectionKey}:v${Number(savedRecord.version || 1)}`,
    taskId: reflection.taskId || null,
    actorId: reflection.actorId || null,
    conversationId: reflection.conversationId || null
  });
}

/**
 * Builds a notification from a direct, validated capability-creating tool result
 * (e.g. quick_action create/edit/save, manage_capabilities stage_tool, or durable project/lesson memory).
 */
export function buildNotificationFromToolResult({ tool, args = {}, result = null, task = {} } = {}) {
  if (!result || typeof result !== 'object') return null;
  if (result.ok === false || result.error || result.verified === false || result.verification?.verified === false) {
    return null;
  }

  if (tool === 'quick_action') {
    const act = String(args?.action || '').toLowerCase();
    if (!['create', 'edit', 'save'].includes(act)) return null;
    const slug = String(result.slug || result.action?.slug || args.slug || args.name || '').trim();
    if (!slug) return null;
    const isUpdate = act === 'edit' || Boolean(result.updated);
    const desc = String(result.description || args.description || 'Reusable parameterized workflow').trim();
    return buildCapabilityNotification({
      kind: 'quick_action',
      action: isUpdate ? 'updated' : 'created',
      title: `/${slug}`,
      whyUseful: desc,
      futureCapability: `Lets me run /${slug} in one shot on future tasks instead of repeating the manual steps.`,
      version: Number(result.version || 1),
      saved: true,
      validated: true,
      dedupeKey: `qa:${slug}:${isUpdate ? 'updated' : 'created'}:${task?.id || ''}`,
      taskId: task?.id || null,
      actorId: task?.actorId || null,
      conversationId: task?.conversationId || null
    });
  }

  if (tool === 'manage_capabilities' && String(args?.action || '').toLowerCase() === 'stage_tool') {
    const toolName = String(result.toolName || args?.manifest?.name || result.name || '').trim();
    if (!toolName) return null;
    return buildCapabilityNotification({
      kind: 'capability_tool',
      action: result.updated ? 'updated' : 'created',
      title: toolName,
      whyUseful: String(args?.manifest?.description || 'Validated reusable capability tool staged cleanly.').trim(),
      futureCapability: `Adds "${toolName}" to my capability branch so it activates safely after validation on next boot.`,
      version: 1,
      saved: true,
      validated: true,
      dedupeKey: `cap:${toolName}:${task?.id || ''}`,
      taskId: task?.id || null,
      actorId: task?.actorId || null,
      conversationId: task?.conversationId || null
    });
  }

  if (tool === 'save_memory') {
    const kind = String(args?.kind || result?.kind || 'fact');
    const importance = Number(args?.importance ?? result?.importance ?? 3);
    if (!['lesson', 'project'].includes(kind) || importance < 3) return null;
    const key = String(result.key || args?.key || '').trim();
    if (!key) return null;
    const isUpdate = Boolean(result.merged || result.updated);
    return buildCapabilityNotification({
      kind: kind === 'project' ? 'project_memory' : 'learning_memory',
      action: isUpdate ? 'updated' : 'created',
      title: key,
      whyUseful: String(args?.content || 'Verified durable context saved for future reuse.').trim().slice(0, 200),
      futureCapability: kind === 'project'
        ? 'Lets me recall this project reference automatically on related work.'
        : 'Lets me apply this verified lesson to avoid repeating mistakes.',
      version: 1,
      saved: true,
      validated: true,
      dedupeKey: `mem:${kind}:${key}:${task?.id || ''}`,
      taskId: task?.id || null,
      actorId: task?.actorId || null,
      conversationId: task?.conversationId || null
    });
  }

  return null;
}

export const REPAIR_CATEGORIES = Object.freeze([
  'bug_fix',
  'self_repair',
  'config_repair',
  'performance_improvement',
  'dependency_repair',
  'recovery',
  'security_remediation'
]);

export const REPAIR_STATUSES = Object.freeze([
  'attempted',
  'completed',
  'failed',
  'awaiting_authorization'
]);

const REPAIR_CATEGORY_LABELS = Object.freeze({
  bug_fix: 'Bug Fix',
  self_repair: 'Self-Repair',
  config_repair: 'Configuration Repair',
  performance_improvement: 'Performance Improvement',
  dependency_repair: 'Dependency Repair',
  recovery: 'System Recovery',
  security_remediation: 'Security Remediation'
});

const REPAIR_STATUS_LABELS = Object.freeze({
  completed: 'Completed & Verified',
  attempted: 'Attempted (Unverified)',
  failed: 'Failed',
  awaiting_authorization: 'Awaiting Owner Authorization'
});

const CONSEQUENTIAL_FIX_PATH_RE = /^(?:apps|src|lib|config|scripts|sockets|capabilities)\/|(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|run\.sh|\.env(?:\.[^/]*)?)$/i;
const SENSITIVE_PATH_RE = /(?:^|\/)(?:security\.mjs|outbound-guard\.mjs|auth\/|baileys|\.env(?:\.[^/]*)?|package\.json|settings\.mjs)$/i;
const DESTRUCTIVE_CMD_RE = /\b(?:rm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)|rm\s+[^|;&]*\.(?:sqlite|db|env)|drop\s+table|truncate\s+table|git\s+reset\s+--hard|git\s+push\s+--force|npm\s+uninstall|pnpm\s+remove|yarn\s+remove|chmod\s+777|killall|pkill)\b/i;

export function isConsequentialSystemPath(filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return CONSEQUENTIAL_FIX_PATH_RE.test(clean);
}

/**
 * Classifies a fix/repair action into one of EMMA's canonical system repair categories.
 */
export function classifyRepairCategory({ tool = '', args = {}, goal = '', path = '', command = '' } = {}) {
  const text = `${goal} ${args?.action || ''} ${path || args?.path || ''} ${command || args?.command || ''}`.toLowerCase();
  if (tool === 'repair') {
    const act = String(args?.action || '').toLowerCase();
    if (act === 'reconnect_whatsapp' || act === 'recover_inbound_queue' || act === 'close_stuck_tasks') return 'recovery';
    if (act === 'rebuild_indexes' || act === 'clear_gateway_caches' || act === 'dedupe_memory') return 'performance_improvement';
    return 'self_repair';
  }
  if (/\b(?:security|vulnerab|cve|auth|token|secret|leak|xss|sqli|injection|permission|access\s+control|redact)\b|security\.mjs|outbound-guard\.mjs/.test(text)) {
    return 'security_remediation';
  }
  if (/\b(?:dependenc|package\.json|package-lock|pnpm-lock|yarn\.lock|npm\s+(?:install|update|audit|dedupe)|pnpm\s+(?:install|update)|pip\s+install|node_modules)\b/.test(text)) {
    return 'dependency_repair';
  }
  if (/\b(?:config|configuration|\.env|settings|chataccess|allowlist|env\s*var|port)\b|config\//.test(text)) {
    return 'config_repair';
  }
  if (/\b(?:perf|performance|bottleneck|latency|slow|cache|index|vacuum|memory\s+leak|timeout|parallel)\b/.test(text)) {
    return 'performance_improvement';
  }
  if (/\b(?:recover|recovery|restore|reconnect|stuck|queue|resync)\b/.test(text)) {
    return 'recovery';
  }
  if (/\b(?:self[-_\s]?repair|self[-_\s]?heal)\b/.test(text)) {
    return 'self_repair';
  }
  return 'bug_fix';
}

/**
 * Safeguard: require explicit owner authorization before sensitive or
 * potentially destructive repairs/modifications proceed.
 */
export function evaluateSensitiveOrDestructiveRepair({ tool = '', args = {}, task = {} } = {}) {
  const actorRole = String(task?.actorRole || 'participant').toLowerCase();
  const isOwner = actorRole === 'owner' || actorRole === 'local-owner';
  const cleanGoal = cleanReflectionGoal(task?.goal || '');
  const cleanTool = String(tool || '').trim();
  const targetPath = String(args?.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const commandText = cleanTool === 'run_command' ? String(args?.command || '') : '';
  const pythonText = cleanTool === 'run_python' ? String(args?.code || '') : '';
  const category = classifyRepairCategory({ tool: cleanTool, args, goal: cleanGoal, path: targetPath, command: commandText });

  const explicitAuthFlag = args?.authorized === true || args?.ownerApproved === true;
  const ownerExplicitlyRequestedTarget = isOwner && (
    /\b(?:authorized|approve|approved|confirm|confirmed|go ahead|yes,\s*delete|yes,\s*remove|force)\b/i.test(cleanGoal)
    || (targetPath && cleanGoal.toLowerCase().includes(targetPath.toLowerCase()))
  );

  // 1. Non-owners can never run repair, chat policy changes, system updates, or sensitive code/config repairs.
  if (!isOwner && (
    cleanTool === 'repair'
    || cleanTool === 'manage_chat_access'
    || cleanTool === 'manage_system_update'
    || (cleanTool === 'write_file' && isConsequentialSystemPath(targetPath))
  )) {
    return {
      requiresAuthorization: true,
      reason: 'owner_authorization_required_non_owner',
      category,
      problem: `Requested ${cleanTool}${targetPath ? ` on ${targetPath}` : ''} cannot execute without system owner authorization.`,
      actionDescription: `${cleanTool}${args?.action ? `(${args.action})` : targetPath ? `(${targetPath})` : ''}`,
      guidance: 'Ask the system owner for explicit authorization before making system-level, configuration, or security changes.'
    };
  }

  // 2. Destructive shell/python commands require explicit owner authorization targeting that destructive action.
  const combinedExec = `${commandText}\n${pythonText}`;
  if ((cleanTool === 'run_command' || cleanTool === 'run_python') && DESTRUCTIVE_CMD_RE.test(combinedExec)) {
    const goalMentionsDestructive = isOwner && /\b(?:rm\s+-rf|delete|remove|uninstall|drop|reset|wipe|clean\s+up)\b/i.test(cleanGoal);
    if (!explicitAuthFlag && !goalMentionsDestructive) {
      return {
        requiresAuthorization: true,
        reason: 'destructive_repair_authorization_required',
        category,
        problem: 'Detected a potentially destructive command that can delete files, databases, dependencies, or state.',
        actionDescription: `Command: ${combinedExec.trim().slice(0, 140)}`,
        guidance: 'Preserve a backup first and ask the owner for explicit authorization before running this destructive command.'
      };
    }
  }

  // 3. Sensitive security/auth/credential files require explicit owner request referencing them when modified.
  if (cleanTool === 'write_file' && SENSITIVE_PATH_RE.test(targetPath) && !explicitAuthFlag && !ownerExplicitlyRequestedTarget) {
    const goalMentionsSensitiveDomain = isOwner && /\b(?:security|auth|credential|env|\.env|package\.json|dependencies|outbound-guard|policy)\b/i.test(cleanGoal);
    if (!goalMentionsSensitiveDomain) {
      return {
        requiresAuthorization: true,
        reason: 'sensitive_file_authorization_required',
        category,
        problem: `Modifying sensitive file "${targetPath}" during a task requires explicit owner authorization.`,
        actionDescription: `Modify ${targetPath}`,
        guidance: `Explain what issue was found in "${targetPath}", ensure a backup/rollback plan exists, and obtain explicit owner authorization before editing it.`
      };
    }
  }

  return { requiresAuthorization: false, category };
}

/**
 * Formats a System Fix & Self-Repair Notification with strict safeguards:
 * - Never marks a repair "completed" without verified === true (downgrades to "attempted").
 * - Includes problem, cause, action taken, verification/backup state, and further intervention needed.
 */
export function buildSystemRepairNotification({
  category = 'self_repair',
  repairStatus = 'attempted',
  problem = '',
  cause = '',
  actionTaken = '',
  verified = false,
  verificationSummary = '',
  furtherIntervention = '',
  backupPath = null,
  rollbackAvailable = false,
  dedupeKey = null,
  taskId = null,
  actorId = null,
  conversationId = null
} = {}) {
  const safeCategory = REPAIR_CATEGORIES.includes(category) ? category : 'self_repair';
  const requestedStatus = REPAIR_STATUSES.includes(repairStatus) ? repairStatus : 'attempted';

  // Hard safeguard: NEVER claim a repair succeeded/completed without verification.
  const isVerified = verified === true;
  let effectiveStatus = requestedStatus;
  if (effectiveStatus === 'completed' && !isVerified) {
    effectiveStatus = 'attempted';
  }
  if (effectiveStatus === 'failed' || effectiveStatus === 'awaiting_authorization') {
    // Neither failed nor awaiting authorization can be marked verified-complete.
  }

  const cleanProblem = String(problem || '').trim().slice(0, 260);
  const cleanAction = String(actionTaken || '').trim().slice(0, 260);
  if (!cleanProblem || !cleanAction) return null;

  const cleanCause = String(cause || '').trim().slice(0, 240) || 'Root cause not yet isolated; observed during diagnostics/execution.';
  const hasRollback = Boolean(rollbackAvailable || backupPath);

  let defaultIntervention = 'None required.';
  if (effectiveStatus === 'attempted') {
    defaultIntervention = 'Verification is still required before confirming this repair succeeded.';
  } else if (effectiveStatus === 'failed') {
    defaultIntervention = 'Manual inspection or retry is required because the repair did not succeed.';
  } else if (effectiveStatus === 'awaiting_authorization') {
    defaultIntervention = 'Owner authorization is required before applying this sensitive or potentially destructive repair.';
  }
  const cleanIntervention = String(furtherIntervention || '').trim().slice(0, 240) || defaultIntervention;

  const statusText = effectiveStatus === 'completed'
    ? `Verified & completed${verificationSummary ? ` (${String(verificationSummary).trim().slice(0, 120)})` : ''}${hasRollback ? ' • backup saved' : ''}`
    : effectiveStatus === 'attempted'
      ? `Attempted only — not verified yet${hasRollback ? ' • backup saved for rollback' : ''}`
      : effectiveStatus === 'awaiting_authorization'
        ? 'Blocked pending owner authorization (no changes applied)'
        : `Repair failed${verificationSummary ? ` (${String(verificationSummary).trim().slice(0, 120)})` : ''}${hasRollback ? ' • rollback backup preserved' : ''}`;

  const categoryLabel = REPAIR_CATEGORY_LABELS[safeCategory] || 'System Repair';
  const statusLabel = REPAIR_STATUS_LABELS[effectiveStatus] || 'Attempted';
  const lines = [
    `${categoryLabel} (${statusLabel})`,
    `Problem: ${cleanProblem}`,
    `Cause: ${cleanCause}`,
    `Action taken: ${cleanAction}`,
    `Verification: ${statusText}`,
    `Further intervention: ${cleanIntervention}`
  ];

  const key = dedupeKey
    ? String(dedupeKey).slice(0, 180)
    : `repair:${safeCategory}:${effectiveStatus}:${norm(cleanProblem).slice(0, 50)}:${taskId || 'global'}`;

  return {
    dedupeKey: key,
    taskId: taskId || null,
    actorId: actorId || null,
    conversationId: conversationId || null,
    category: safeCategory,
    repairStatus: effectiveStatus,
    problem: cleanProblem,
    cause: cleanCause,
    actionTaken: cleanAction,
    verified: effectiveStatus === 'completed' && isVerified,
    verificationSummary: String(verificationSummary || '').trim().slice(0, 200) || null,
    furtherIntervention: cleanIntervention,
    backupPath: backupPath ? String(backupPath).slice(0, 260) : null,
    rollbackAvailable: hasRollback,
    message: lines.join('\n')
  };
}

/**
 * Builds a structured System Fix & Self-Repair Notification from a tool outcome
 * (direct `repair` calls or verified/attempted code, config, dependency, and security fixes).
 */
export function buildRepairNotificationFromToolResult({
  tool = '',
  args = {},
  result = null,
  task = {},
  verificationResult = null,
  phase = 'execution'
} = {}) {
  const goal = cleanReflectionGoal(task?.goal || '');
  const category = classifyRepairCategory({
    tool,
    args,
    goal,
    path: args?.path || '',
    command: args?.command || ''
  });

  if (tool === 'repair') {
    const action = String(args?.action || '').trim();
    if (!action) return null;
    if (!result || typeof result !== 'object') return null;

    if (result.ok === false || result.error) {
      return buildSystemRepairNotification({
        category,
        repairStatus: 'failed',
        problem: `System issue triggered repair "${action}".`,
        cause: result.message || result.error || 'Underlying component or gateway state prevented repair.',
        actionTaken: `Attempted repair(action="${action}").`,
        verified: false,
        verificationSummary: result.error || 'repair errored',
        furtherIntervention: action === 'reconnect_whatsapp' && result.error === 'WHATSAPP_NOT_PAIRED'
          ? 'Owner must re-pair the WhatsApp session from the local dashboard.'
          : 'Inspect diagnostics and resolve the reported failure before retrying.',
        backupPath: result.backupPath || null,
        rollbackAvailable: Boolean(result.rollbackAvailable || result.backupPath),
        dedupeKey: `repair:${action}:failed:${task?.id || ''}`,
        taskId: task?.id || null,
        actorId: task?.actorId || null,
        conversationId: task?.conversationId || null
      });
    }

    // No-op (e.g. WhatsApp already connected or 0 stuck tasks found and nothing needed fixing)
    const didMutate = result.changed === true
      || Number(result.closed || 0) > 0
      || Number(result.repaired || 0) > 0
      || Number(result.merged || 0) > 0
      || Number(result.removed || 0) > 0
      || result.rebuilt === true
      || (typeof result.cleared === 'object' && Object.values(result.cleared || {}).some(v => Number(v) > 0));
    if (!didMutate && result.changed === false) return null;
    if (!didMutate && ['close_stuck_tasks', 'dedupe_memory', 'recover_inbound_queue'].includes(action) && !result.recovered && !result.resetProcessing && !result.retryable) {
      return null;
    }

    const verified = result.verified === true || result.verification?.verified === true || verificationResult?.verified === true;
    const summaryText = result.verification?.detail || verificationResult?.detail || (verified ? 'Post-repair state check passed' : '');
    const problemMap = {
      reconnect_whatsapp: 'WhatsApp gateway connection was disconnected or stale.',
      close_stuck_tasks: 'One or more tasks remained stuck in a running state.',
      recover_inbound_queue: 'Inbound WhatsApp queue had stale/stuck processing items.',
      dedupe_memory: 'Duplicate memory entries accumulated in persistent memory.',
      rebuild_indexes: 'Quick-action and SQLite query indexes needed refreshing.',
      clear_gateway_caches: 'Transient WhatsApp gateway caches held stale group/presence state.'
    };
    const actionMap = {
      reconnect_whatsapp: 'Reconnected the WhatsApp gateway session and triggered lightweight message history sync.',
      close_stuck_tasks: `Reconciled ${Number(result.closed || 0)} interrupted/stuck task(s) safely.`,
      recover_inbound_queue: `Recovered inbound queue state cleanly (processed=${Number(result.recovered || result.resetProcessing || 0)}).`,
      dedupe_memory: `Deduplicated persistent memory entries (removed=${Number(result.removed || 0)}).`,
      rebuild_indexes: 'Synced Quick Actions index and refreshed SQLite indexes.',
      clear_gateway_caches: 'Flushed transient WhatsApp gateway caches.'
    };
    return buildSystemRepairNotification({
      category,
      repairStatus: verified ? 'completed' : 'attempted',
      problem: problemMap[action] || `System repair "${action}" was invoked.`,
      cause: goal || 'Detected runtime anomaly or requested system recovery.',
      actionTaken: actionMap[action] || `Executed repair(action="${action}").`,
      verified,
      verificationSummary: summaryText,
      furtherIntervention: verified ? 'None required.' : 'Run diagnose(scope="system") to confirm live health.',
      backupPath: result.backupPath || null,
      rollbackAvailable: Boolean(result.rollbackAvailable || result.backupPath),
      dedupeKey: `repair:${action}:${verified ? 'completed' : 'attempted'}:${task?.id || ''}`,
      taskId: task?.id || null,
      actorId: task?.actorId || null,
      conversationId: task?.conversationId || null
    });
  }

  if (tool === 'write_file') {
    const targetPath = String(args?.path || result?.path || '').trim();
    if (!targetPath || !isConsequentialSystemPath(targetPath)) return null;
    const isFixGoal = /\b(?:fix|bug|repair|patch|resolve|remediate|vulnerability|security|config|dependenc|bottleneck|optimiz|recover|broken|crash|error)\b/i.test(goal);
    if (!isFixGoal && category === 'bug_fix') return null;
    const verified = phase === 'verified' && (verificationResult?.verified === true);
    const status = result?.ok === false || result?.error
      ? 'failed'
      : (verified ? 'completed' : 'attempted');

    return buildSystemRepairNotification({
      category,
      repairStatus: status,
      problem: `Issue identified requiring changes to "${targetPath}"${goal ? ` (${goal.slice(0, 120)})` : ''}.`,
      cause: result?.cause || (goal ? `Identified while handling: ${goal.slice(0, 120)}` : 'Detected in workspace configuration/code.'),
      actionTaken: `Updated "${targetPath}" (${Number(result?.bytes || 0)} bytes)${result?.backupPath ? ' after saving a pre-change backup' : ''}.`,
      verified,
      verificationSummary: verificationResult?.detail || '',
      furtherIntervention: status === 'completed'
        ? 'None required.'
        : 'Run syntax/test verification before treating this fix as confirmed.',
      backupPath: result?.backupPath || null,
      rollbackAvailable: Boolean(result?.rollbackAvailable || result?.backupPath),
      dedupeKey: `writefix:${targetPath}:${status}:${task?.id || ''}`,
      taskId: task?.id || null,
      actorId: task?.actorId || null,
      conversationId: task?.conversationId || null
    });
  }

  return null;
}


