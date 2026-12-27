/**
 * EMMA Agent Runtime - Clean Implementation
 * Phase 5-7: Native execution engine without model tool calling
 * 
 * Architecture:
 *   Reasoning Engine (model) -> decides intent via plain text
 *   Execution Engine (native execution-engine.mjs) -> shell/Python/Baileys/file ops
 *   Task State Engine (store) -> tracks progress, results, errors
 *   Security (execution-guard.mjs) -> enforces permissions at execution boundary
 */

import { randomUUID, createHash } from 'node:crypto';
import { readdir, readFile, stat, lstat, mkdir, writeFile, rename, realpath, unlink, open } from 'node:fs/promises';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DEFAULT_CHAT_ACCESS, normalizeChannelJid, normalizeGroupJid, policyForConversation, validateChatAccess } from '../server/lib/settings.mjs';
import { sanitizeChildEnv, resolveShell, redact } from '../server/lib/security.mjs';
import { UpdateError, coerceBool, isValidGitRef } from '../server/lib/updater.mjs';
import { capabilityStatus, stageCapabilityTool } from '../server/lib/capabilities.mjs';
import { executeManageWhatsAppModulesTool } from '../server/lib/standalone-tools.mjs';
import { runDiagnostics } from '../server/lib/diagnostics.mjs';
import { getDefaultHardwareCoordinator, inferHardwareLane } from '../server/lib/hardware-parallel.mjs';
import {
  ApiTrafficRegulator,
  estimateRequestTokens,
  extractProviderRateLimitMetadata,
  hashAccountFingerprint,
  normalizeHeaders,
  normalizeProviderUsage,
  parseRetryAfterHeader
} from '../server/lib/api-rate-regulator.mjs';
import { evaluateTaskConfirmation } from './task-review.mjs';
import { getDefaultContextIntelligence } from './context-intelligence.mjs';
import {
  BackgroundProcessRegistry,
  assertAuthorizedCwd,
  assertCommandRespectsBoundaries,
  assertNotProtectedAuthPath,
  attachExecutionReceipt,
  buildExecutionReceipt,
  assessActiveTaskOverlap,
  buildExecutionRoutingGuidance,
  buildToolGuidanceCatalog,
  classifyExecutionFailure,
  detectParallelConflicts,
  discoverEnvironmentCapabilities,
  recommendExecutionStrategy,
  sanitizeCommandEnvOverrides,
  spillLargeOutput
} from './execution-orchestrator.mjs';
import {
  assessReasoningEffort,
  assessUncertainty,
  buildContextRetrievalHints,
  buildEscalationRequest,
  classifyOutcomeEvidence,
  diagnoseFailureAndAdapt,
  evaluatePlanConsistency,
  evaluateReasoningEfficiency,
  validateLessonCandidate
} from './reasoning.mjs';
import { ESCALATION_TRIGGERS } from './reasoning-effort-controller.mjs';
import {
  buildPostTaskReflection,
  buildNotificationFromReflection,
  buildNotificationFromToolResult,
  isConsequentialSystemPath,
  classifyRepairCategory,
  evaluateSensitiveOrDestructiveRepair,
  buildSystemRepairNotification,
  buildRepairNotificationFromToolResult
} from './reflection.mjs';
import {
  VALID_TODO_STATUSES,
  normalizeTodoList,
  normalizeTodoStatus,
  summarizeTodoList,
  mergePlanIntoTodoList,
  getActiveTodoFocus,
  reconcilePlanWithTodoList,
  computeTodoStateHash,
  isTodoStatusClosed,
  todoTitleFingerprint
} from './todo.mjs';
import {
  normalizeExecutionPlan,
  normalizeStepStatus,
  summarizeExecutionPlan,
  getActiveExecutionStep,
  reconcileExecutionPlanWithTodos,
  projectExecutionPlanToTodos,
  computeExecutionPlanHash,
  hasDistinctMultiOutboundPlan,
  normalizeOutboundLedger,
  summarizeOutboundLedger,
  shouldEmitMidTaskUpdate,
  buildMidTaskProgressMessage,
  isGenericProgressFiller
} from './task-plan.mjs';
import {
  normalizeTaskMemory,
  lookupTaskMemoryCache,
  recordTaskMemoryProcess,
  mergeTaskMemoryNotes,
  summarizeTaskMemoryForPrompt,
  buildProgressContextFromTaskMemory,
  describeHumanToolAction
} from './task-memory.mjs';
import {
  TASK_STATES,
  LOOP_CAUSES,
  DEFAULT_LOOP_INTERVENTION_POLICY,
  AdaptiveLoopTracker,
  evaluateAlternativeStrategy,
  buildLoopInterventionPrompt,
  extractStructuredInterventionResponse,
  classifyExhaustionOutcome,
  computeSemanticSignature,
  comparePlansSimilarity,
  diagnoseLoopCause
} from './loop-intervention.mjs';
import {
  formatQuickActionSummary,
  executeFastQuickActionTask,
  inferScheduleExecution,
  isBlockedPairingOp,
  VALID_SCHEDULE_ACTION_TYPES,
  SAFE_DIRECT_TRIGGER_TOOLS
} from './fast-dispatch.mjs';
import {
  TaskCommunicationService,
  TASK_COMM_EVENTS,
  PAUSE_REASONS,
  classifyTaskError
} from './task-communication/index.mjs';
import {
  EMMA_CORE_TOOLS,
  TOOL_ALIASES,
  WHATSAPP_OPERATION_ALIASES,
  STORE_WHATSAPP_OPERATIONS,
  GATEWAY_CONVENIENCE_OPERATIONS,
  INTERACT_MESSAGE_READ_ONLY_ACTIONS,
  NEWSLETTER_READ_ONLY_ACTIONS,
  resolveEffectiveInteractAction,
  isInteractMessageReadOnly,
  SAFE_BAILEYS_SOCKET_METHODS,
  SUPPORTED_WHATSAPP_OPERATIONS,
  PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS,
  resolveSupportedWhatsAppOperation,
  normalizeWhatsAppOperationArgs,
  PROPOSAL_TYPE_SET,
  normalizeToolKeyName,
  stripPrivateReasoning,
  parseLooseJson,
  extractAllJsonObjects,
  extractXmlToolCalls,
  extractToolKeyedCall,
  detectLeakedInternalOutput,
  formatCleanWhatsAppText,
  guardOutboundText
} from './outbound-guard.mjs';
import {
  QuickActionError,
  deleteQuickAction,
  findQuickActions,
  getQuickAction,
  listQuickActions,
  parseBotLaunchCommand,
  resolveWritableQuickActionsDir,
  runQuickAction,
  saveQuickAction,
  syncQuickActionsIndex
} from './quick-actions.mjs';
import { evaluateInboundChatPolicy, phoneNumberFromJid } from './chat-selector.mjs';
import {
  INPUT_CHANNELS,
  TRUST_LEVELS,
  buildInstructionHierarchyPreamble,
  createProvenance,
  defaultTrustForChannel,
  wrapWithTrustBoundary
} from './security/trust-boundary.mjs';
import { analyzePromptInjection } from './security/injection-detector.mjs';
import {
  authorizeExecution,
  deriveChildTaskAuthority,
  isolateToolOutput,
  validateMemoryWrite
} from './security/execution-guard.mjs';

// Native execution engine - replaces model tool calling
import {
  executeShell,
  executePython,
  executeBaileys,
  executeFileOp
} from './execution-engine.mjs';
import {
  parseIntent,
  validateIntent
} from './intent-parser.mjs';

// ============================================================
// Native execution helpers (V2)
// ============================================================

/**
 * Direct native execution dispatcher. Routes a tool call to the appropriate
 * V2 native execution pathway without model tool-call mediation.
 */
export async function executeTool(tool, args = {}, opts = {}) {
  const {
    workspace, store, taskId, actorId, actorRole, gateway, home, repoRoot,
    activeChildren, capabilities, logger, env: processEnv = process.env,
    scheduler, updater, settings, rateRegulator, sandbox, resources,
    contextIntelligence, triggerMessageId, quotedMessageId, launchTask,
    runtimeDepth, taskGoal, taskProvenance, taintedContext
  } = opts;

  const executionOpts = {
    workspace, store, taskId, actorId, actorRole, gateway, home, repoRoot,
    activeChildren, capabilities, logger, env: processEnv,
    scheduler, updater, settings, rateRegulator, sandbox, resources,
    waEventRuntime, contextIntelligence, triggerMessageId, quotedMessageId,
    launchTask, runtimeDepth, taskGoal: taskGoal || '', taskProvenance, taintedContext
  };

  switch (tool) {
    case 'run_command':
    case 'shell':
      return executeShell(args, executionOpts);
    case 'run_python':
    case 'python':
      return executePython(args, executionOpts);
    case 'whatsapp_operation':
      return executeBaileys(args, executionOpts);
    case 'read_file':
    case 'write_file':
    case 'list_files':
      return executeFileOp(args, executionOpts);
    case 'quick_action': {
      const { runQuickAction } = await import('./quick-actions.mjs');
      return runQuickAction({ ...args, workspace, store, taskId, actorId, actorRole, gateway, home, logger });
    }
    case 'manage_whatsapp_modules': {
      const { executeManageWhatsAppModulesTool } = await import('../server/lib/standalone-tools.mjs');
      return executeManageWhatsAppModulesTool(args, executionOpts);
    }
    default:
      const err = new Error('TOOL_NOT_IMPLEMENTED: Native execution pathway for tool "' + tool + '" is not yet wired.');
      err.code = 'TOOL_NOT_IMPLEMENTED';
      throw err;
  }
}

/**
 * Detect whether a user message explicitly requests a voice reply.
 */
export function explicitlyRequestsVoiceReply(text = '') {
  const t = String(text || '').trim().toLowerCase();
  const voiceTriggers = [
    'voice reply', 'voice response', 'speak', 'read aloud', 'tts',
    'text to speech', 'say it', 'say that', 'read this', 'voice message',
    'audio reply', 'speak this', 'read out loud'
  ];
  return voiceTriggers.some(kw => t.includes(kw));
}

/**
 * Detect whether a request is purely voice (no text response needed).
 */
export function isPureVoiceRequest(text = '') {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return false;
  const voiceOnly = [
    'voice only', 'voice reply only', 'speak only', 'tts only',
    'no text', 'textless', 'just speak', 'just read'
  ];
  return voiceOnly.some(kw => t.includes(kw));
}


// ============================================================
// Constants
// ============================================================
const MAX_CONSECUTIVE_TOOL_FAILURES = 8;
const MAX_TOTAL_TOOL_FAILURES = 16;
const MAX_IDENTICAL_ERROR_FAILURES = 4;
const MAX_STATIC_REPEATED_OUTCOMES = 8;
const MAX_POLLING_REPEATS = 24;
const MAX_EDIT_TEST_FAIL_CYCLES = 9;
const MAX_TASK_STEPS = 60;
const MAX_PROPOSAL_REPAIRS_TOTAL = 6;
const MAX_MODEL_RETHINK_BLOCKS_TOTAL = 6;
const MAX_DETERMINISTIC_RETHINK_BLOCKS_TOTAL = 8;
const MAX_CONSECUTIVE_TODO_ONLY_TURNS = 4;
const MAX_CONSECUTIVE_META_ONLY_TURNS = 5;
const MAX_IDLE_STEPS_WITHOUT_TODO_PROGRESS = 12;
const MAX_STEPS_WITHOUT_TODO_PROGRESS = 26;
const MAX_STEPS_WITHOUT_SUBSTANTIVE_PROGRESS = 18;
const MAX_TODO_ITEM_FLIPS = 3;
const MAX_LOOP_WARNING_RECOVERY_ROUNDS = DEFAULT_LOOP_INTERVENTION_POLICY.maxInterventionRounds;
const MAX_OUTPUT = 16_000;

export class AgentError extends Error {
  constructor(code, message, retryable = false, details = {}) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

export function toolsFor(role, { nonOwnerTools = DEFAULT_CHAT_ACCESS.nonOwnerTools, capabilities = [] } = {}) {
  const capabilityTools = (role === 'owner' || role === 'local-owner') && Array.isArray(capabilities)
    ? capabilities.map(({ name, description, arguments: toolArguments }) => ({ name, description, arguments: toolArguments }))
    : [];
  if (role === 'owner' || role === 'local-owner') return capabilityTools;
  return nonOwnerTools === 'chat' ? [] : [];
}

function safeJson(value) { try { return JSON.stringify(value); } catch { return '{}'; } }
function canonicalJson(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== 'object') return safeJson(value);
  if (seen.has(value)) return '"[circular]"';
  seen.add(value);
  if (Array.isArray(value)) {
    const out = `[${value.map(item => canonicalJson(item, seen)).join(',')}]`;
    seen.delete(value);
    return out;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${stableJson(value[key])}`);
  }
  return `{${pairs.join(',')}}`;
}
function stableJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(value[key])}`).join(',')}}`;
}

export class AgentRuntime {
  constructor({ store, settings, workspace, provider = null, gateway = null, waEventRuntime = null, scheduler = null, updater = null, hardware = null, rateRegulator = null, sandbox = null, resources = null, contextIntelligence = null, taskComm = null, repoRoot = process.cwd(), home = null, capabilities = [], reviewResponses = false, rethinkActions = !provider, logger = null, onCapabilityNotification = null, onRepairNotification = null } = {}) {
    this.store = store;
    this.settings = settings;
    this.workspace = resolve(workspace);
    this.rateRegulator = rateRegulator || new ApiTrafficRegulator({ store, logger });
    this.contextIntelligence = contextIntelligence || getDefaultContextIntelligence();
    if (!this.contextIntelligence.rateRegulator) {
      this.contextIntelligence.rateRegulator = this.rateRegulator;
    }
    this.provider = provider || null;
    this.gateway = gateway;
    this.waEventRuntime = waEventRuntime;
    this.scheduler = scheduler;
    this.updater = updater;
    this.hardware = hardware || getDefaultHardwareCoordinator();
    this.sandbox = sandbox;
    this.resources = resources;
    this.repoRoot = resolve(repoRoot);
    this.home = home ? resolve(home) : resolve(process.env.HOME || '.', '.emma');
    this.capabilities = Array.isArray(capabilities) ? capabilities : [];
    this.reviewResponses = reviewResponses === 'smart' ? 'smart' : Boolean(reviewResponses);
    this.rethinkActions = Boolean(rethinkActions);
    this.logger = logger;
    this.taskComm = taskComm || new TaskCommunicationService({
      store,
      provider: this.provider,
      logger,
      policy: settings?.taskCommunication || null
    });
    if (this.taskComm && !this.taskComm.provider && typeof this.taskComm.setProvider === 'function') {
      this.taskComm.setProvider(this.provider);
    }
    this.running = new Map();
    this.taskAbortControllers = new Map();
    this.taskPhases = new Map();
    this.taskMentions = new Map();
    this.taskReplyOptions = new Map();
    this.taskFollowUps = new Map();
    this.gatewayOnlineState = null;
    this.gatewayStateTransitions = [];
    this.activeChildren = new Set();
    this.recentOutboundByChat = new Map();
    this.inflightOutboundKeys = new Set();
    this.stopping = false;
  }

  async screenInboundMessage({ text, chatId, isGroup, senderName, senderNumber, isOwner, chatSettings, mentionedOther, mediaKind, attachments, quotedMessageId, quotedText, quotedSenderName, repliedToSelf, lastMessageWasSelf, messageId, participants, transcript, chatPriority, mayStartAgentTask, isTagged, priority, inboundMessageEvent, recentWhatsAppEvents } = {}) {
    if (!this.provider) {
      return { shouldReply: false, decision: 'watch', reason: 'NO_PROVIDER', reply: '' };
    }

    const isOwnerRole = isOwner || false;
    const isGroupChat = Boolean(isGroup);

    // Build screening context for the model
    const contextParts = [];
    contextParts.push(`## Inbound Message Screening`);
    contextParts.push(`Message: ${JSON.stringify(text || '')}`);
    contextParts.push(`Chat: ${chatId || 'unknown'}`);
    contextParts.push(`Is Group: ${isGroupChat}`);
    contextParts.push(`Sender: ${senderName || 'unknown'} (${senderNumber || 'unknown'})`);
    contextParts.push(`Is Owner: ${isOwnerRole}`);
    contextParts.push(`May Start Task: ${Boolean(mayStartAgentTask)}`);
    contextParts.push(`Is Tagged: ${Boolean(isTagged)}`);
    contextParts.push(`Priority: ${priority || 'normal'}`);

    if (mentionedOther) contextParts.push(`Mentions Others: true`);
    if (quotedMessageId) contextParts.push(`Quoted Message: ${quotedMessageId}`);
    if (quotedText) contextParts.push(`Quoted Text: ${quotedText}`);
    if (quotedSenderName) contextParts.push(`Quoted Sender: ${quotedSenderName}`);
    if (repliedToSelf) contextParts.push(`Replied to Self: true`);
    if (mediaKind) contextParts.push(`Media Kind: ${mediaKind}`);
    if (attachments && attachments.length) contextParts.push(`Attachments: ${attachments.length}`);
    if (messageId) contextParts.push(`Message ID: ${messageId}`);

    if (participants && participants.length) {
      contextParts.push(`Participants: ${participants.join(', ')}`);
    }

    if (chatPriority) {
      contextParts.push(`Chat Priority: ${JSON.stringify(chatPriority)}`);
    }

    if (inboundMessageEvent) {
      contextParts.push(`Inbound Event: ${JSON.stringify(inboundMessageEvent)}`);
    }

    if (recentWhatsAppEvents && recentWhatsAppEvents.length) {
      contextParts.push(`Recent Events: ${JSON.stringify(recentWhatsAppEvents)}`);
    }

    if (transcript && transcript.length) {
      contextParts.push(`\n## Recent Transcript`);
      contextParts.push(transcript.slice(-10).join('\n'));
    }

    const systemPrompt = `You are EMMA's inbound message screening model. Your job is to decide whether an inbound WhatsApp message deserves a reply and what action to take.

Rules:
- If the message is clearly spam, a scam, or malicious: shouldReply=false, decision='ignore', reason='SPAM_OR_SCAM'
- If the message is a casual greeting with no actionable content: shouldReply=false, decision='watch', reason='CASUAL_GREETING'
- If the message asks EMMA for help or mentions EMMA by name: shouldReply=true, decision='engage', reason='USER_REQUEST'
- If the message is a command or task request: shouldReply=true, decision='engage', reason='TASK_REQUEST', isTask=true
- If the message is from an owner in a DM: shouldReply=true, decision='engage', reason='OWNER_DM'
- If uncertain: shouldReply=false, decision='watch', reason='UNCERTAIN'

Respond with a JSON object containing: shouldReply (boolean), decision (string), reason (string), isTask (boolean, optional), reply (string, optional - a short reply text if shouldReply is true).

Be concise and decisive. Do not output anything except the JSON.`;

    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: contextParts.join('\n') }
    ];

    try {
      const response = await this.provider.complete(messages, []);
      let result;
      if (typeof response === 'string') {
        try { result = JSON.parse(response); } catch { result = { shouldReply: false, decision: 'watch', reason: 'PARSE_ERROR', reply: '' }; }
      } else if (response && typeof response === 'object') {
        result = response;
      } else {
        result = { shouldReply: false, decision: 'watch', reason: 'INVALID_RESPONSE', reply: '' };
      }

      return {
        shouldReply: Boolean(result.shouldReply),
        decision: result.decision || 'watch',
        reason: result.reason || 'SCREENED',
        isTask: Boolean(result.isTask),
        reply: result.reply || '',
        ...(result.quietAction !== undefined ? { quietAction: result.quietAction } : {}),
        ...(result.reactionEmoji !== undefined ? { reactionEmoji: result.reactionEmoji } : {})
      };
    } catch (error) {
      this.logger?.error?.({ errorCode: 'SCREENING_FAILED', message: error?.message || String(error) }, 'Inbound message screening failed');
      return { shouldReply: false, decision: 'watch', reason: 'SCREENING_ERROR', reply: '' };
    }
  }

  async run(taskId, options = {}) {
    if (this.running.has(taskId)) return this.running.get(taskId);
    const task = this.store.getTask(taskId);
    if (!task) throw new AgentError('TASK_NOT_FOUND', 'Task not found.');
    
    const taskIdStr = taskId;
    const promise = this._run(taskId, options);
    this.running.set(taskId, promise);
    return promise;
  }

  async _run(taskId, options = {}) {
    const task = this.store.getTask(taskId);
    if (!task) throw new AgentError('TASK_NOT_FOUND', 'Task not found.');
    
    const chatAccess = validateChatAccess(this.store.getSetting('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
    const scopedChatSettings = policyForConversation(chatAccess, task.conversationId);
    const voiceRequested = !options.inboundEvent && explicitlyRequestsVoiceReply(task.goal);
    const pureVoiceRequest = !options.inboundEvent && isPureVoiceRequest(task.goal);
    const voiceReplyForced = voiceRequested;
    
    const roleTools = toolsFor(task.actorRole, { nonOwnerTools: chatAccess.nonOwnerTools, capabilities: this.capabilities });
    const tools = pureVoiceRequest ? [] : roleTools;
    
    const isOwnerRole = ['owner', 'local-owner'].includes(task.actorRole);
    const enforceCurrentGroupPolicy = () => {
      if (!String(task.conversationId || '').toLowerCase().endsWith('@g.us')) return;
      const currentPolicy = validateChatAccess(this.store.getSetting('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
      const groupJid = normalizeGroupJid(task.conversationId) || task.conversationId;
      if (currentPolicy.blockedGroupJids.includes(groupJid)) throw new AgentError('GROUP_POLICY_CHANGED', 'The group is now blocked by the owner policy');
      if (isOwnerRole) return;
      if (currentPolicy.groupPolicy === 'disabled') throw new AgentError('GROUP_POLICY_CHANGED', 'Group messaging is disabled');
      if (currentPolicy.groupPolicy === 'allowlist' && !currentPolicy.groupJids.includes(groupJid)) throw new AgentError('GROUP_POLICY_CHANGED', 'This group is not on the allowlist');
    };
    enforceCurrentGroupPolicy();
    
    const context = {
      messages: this.store.listTaskMessages(taskId) || [],
      toolResults: [],
      rethinkHistory: [],
      taskProvenance: task.taskProvenance,
      taintedContext: { hasHighRiskUntrusted: false, categories: [], sources: [] },
      todoList: normalizeTodoList(task.todoList),
      executionPlan: normalizeExecutionPlan(task.executionPlan),
      outboundLog: normalizeOutboundLedger(task.outboundLog),
      todoList: normalizeTodoList(task.todoList),
      taskMemory: normalizeTaskMemory(task.taskMemory),
      participants: [],
      memories: this.store.memoryContext?.({ actorId: task.actorId, conversationId: task.conversationId, goal: task.goal }) || [],
      chatAccess: scopedChatSettings,
      transcript: this.store.listConversationMessages?.(task.conversationId, { limit: 20, maxChars: 6000 }) || [],
      episodes: this.store.searchEpisodes?.(task.actorId, task.goal, 8) || [],
      crossChatRecall: null,
      taskMemory: normalizeTaskMemory(task.taskMemory),
    };
    
    const maxTaskTokens = Number(this.settings?.maxTaskTokens) || 0;
    let taskTokensUsed = 0;
    let totalToolFailures = 0;
    const taskStartMs = Date.now();
    const taskEffortHistory = [];
    let taskVerificationPassed = false;
    let taskFailureRecovered = false;
    
    const commState = this.taskComm?.getOrCreateState?.(task) || null;
    
    const runLoop = async () => {
      let step = 0;
      let consecutiveToolFailures = 0;
      let totalToolFailures = 0;
      let taskTokensUsed = 0;
      let lastFailureDiagnosis = null;
      let taskVerificationPassed = false;
      let taskFailureRecovered = false;
      let lastSignature = '';
      let repeated = 0;
      const signatureCounts = new Map();
      const blockedSignaturesSet = new Set();
      let workspaceEditEpoch = 0;
      let lastFailEditEpoch = -1;
      let totalEditTestFailCycles = 0;
      let consecutiveProgressTurns = 0;
      let consecutivePlanReviews = 0;
      let consecutiveTodoOnlyTurns = 0;
      let consecutiveMetaOnlyTurns = 0;
      let stepsSinceSubstantiveProgress = 0;
      let stepsSinceTodoProgress = 0;
      let stepsSinceTodoIdleProgress = 0;
      let nudgedTodoStagnation = false;
      let nudgedSubstantiveStagnation = false;
      let loopBreakCount = 0;
      let recoveryActive = false;
      let activeRecoveryMeta = null;
      const blockedSigCounts = new Map();
      const earlyLoopWarnings = new Set();
      const seenOutcomeHashes = new Set();
      const workspaceFileHashes = new Map();
      
      const syncGuardrailState = () => {
        const todoSummary = summarizeTodoList(context.todoList);
        const activeFocus = getActiveTodoFocus(context.todoList);
        const highPressure = consecutiveToolFailures >= 4
          || stepsSinceSubstantiveProgress >= 10
          || totalToolFailures >= 10;
        const criticalPressure = consecutiveToolFailures >= 6
          || stepsSinceSubstantiveProgress >= MAX_STEPS_WITHOUT_SUBSTANTIVE_PROGRESS;
        context.failedApproachesSummary = adaptiveLoop.getFailedApproachesSummary(8);
        context.guardrailState = {
          loopPressure: criticalPressure ? 'critical' : (highPressure ? 'elevated' : 'normal'),
          consecutiveToolFailures,
          totalToolFailures,
          stepsSinceSubstantiveProgress,
          stepsSinceTodoProgress,
          consecutiveTodoOnlyTurns: 0,
          consecutiveMetaOnlyTurns: 0,
          tokensUsed: taskTokensUsed,
          todoOpenCount: todoSummary.open,
          taskRef: task.ref || taskId.slice(0, 8)
        };
      };
      
      const checkLeashAfterStep = ({ isTodoCall = false, isMetaOnly = false, hadSubstantiveProgress = false, isNovelOutcome = false, step = 0 } = {}) => {
        const todoSummary = summarizeTodoList(context.todoList);
        const activeFocus = getActiveTodoFocus(context.todoList);
        if (isTodoCall) consecutiveTodoOnlyTurns++;
        else consecutiveTodoOnlyTurns = 0;
        if (isMetaOnly) consecutiveMetaOnlyTurns++;
        else consecutiveMetaOnlyTurns = 0;
        if (hadSubstantiveProgress) stepsSinceSubstantiveProgress = 0;
        else stepsSinceSubstantiveProgress++;
        if (todoSummary.open > 0) {
          stepsSinceTodoProgress++;
          if (hadSubstantiveProgress && isNovelOutcome && !isTodoOnly && !isMetaOnly) {
            stepsSinceTodoIdleProgress = 0;
          } else stepsSinceTodoIdleProgress++;
        } else {
          stepsSinceTodoProgress = 0;
          stepsSinceTodoIdleProgress = 0;
        }
        syncGuardrailState();
        if (consecutiveTodoOnlyTurns >= MAX_CONSECUTIVE_TODO_ONLY_TURNS) {
          failStuck('AGENT_LOOP_STUCK', `Model made ${consecutiveTodoOnlyTurns} consecutive TODO-only calls without executing real work.`);
        }
        if (consecutiveMetaOnlyTurns >= MAX_CONSECUTIVE_META_ONLY_TURNS) {
          failStuck('AGENT_LOOP_STUCK', `Model spent ${consecutiveMetaOnlyTurns} consecutive turns on planning without executing real action.`);
        }
        if (todoSummary.open > 0 && stepsSinceTodoIdleProgress >= MAX_IDLE_STEPS_WITHOUT_TODO_PROGRESS) {
          const focusLabel = activeFocus ? ` [${activeFocus.id}] "${activeFocus.title}"` : '';
          failStuck('AGENT_LOOP_STUCK', `No TODO item progressed after ${stepsSinceTodoIdleProgress} stagnant steps${focusLabel ? ` (stuck on${focusLabel})` : ''}.`);
        }
        if (todoSummary.open > 0 && stepsSinceTodoProgress >= MAX_STEPS_WITHOUT_TODO_PROGRESS) {
          const focusLabel = activeFocus ? ` [${activeFocus.id}] "${activeFocus.title}"` : '';
          failStuck('AGENT_LOOP_STUCK', `No TODO item progressed after ${stepsSinceTodoProgress} consecutive steps${focusLabel ? ` (stuck on${focusLabel})` : ''}.`);
        }
        if (stepsSinceSubstantiveProgress >= MAX_STEPS_WITHOUT_SUBSTANTIVE_PROGRESS) {
          failStuck('AGENT_LOOP_STUCK', `No substantive progress occurred after ${stepsSinceSubstantiveProgress} consecutive steps.`);
        }
      };
      
      const failStuck = (code, message, extraCheckpoint = {}) => {
        try {
          this.store.checkpointTask?.(taskId, {
            ...checkpointBase,
            stagnationReason: message.slice(0, 240),
            tokensUsed: taskTokensUsed
          });
        } catch {}
        const err = new AgentError(code, message);
        err.__deferredFailStuck = true;
        throw err;
      };
      
      const fail = (error, { result = null } = {}) => {
        const normalized = normalizeError(error);
        this.store.failTask(taskId, normalized, { result });
        throw normalized;
      };
      
      while (true) {
        step++;
        if (this.stopping) throw new AgentError('TASK_INTERRUPTED', 'EMMA is shutting down.');
        if (step > stepCeiling) failStuck('AGENT_LOOP_STUCK', `EMMA exceeded ${stepCeiling} steps without finishing.`);
        
        const stepId = randomUUID();
        this.store.addTaskTrace({ taskId, stepId, event: 'model.request', details: { step } });
        
        // Check direct quick action
        if (context.screeningContext?.directQuickAction && !context.directQuickActionResult) {
          const command = String(context.screeningContext.directQuickAction.command || '').trim();
          if (!command.startsWith('/')) throw fail(new AgentError('QUICK_ACTION_COMMAND_INVALID', 'Invalid quick-action command.'));
          const outcome = await executeToolCall({ tool: 'quick_action', arguments: { action: 'run', command, params: context.screeningContext.directQuickAction.params || {} } }, step, stepId);
          context.directQuickActionResult = outcome?.rethought ? { ok: false, message: 'Blocked by safety policy.' } : context.toolResults.at(-1)?.result || { ok: false, message: 'No action result.' };
          continue;
        }
        
        const proposalOptions = { liveWhatsappCapabilities: liveWhatsappCaps() };
        
        // Request model reasoning (no tool calling - just text)
        const messages = [
          { role: 'system', content: `${runtimeSystemPrompt(this.workspace, tools, this.hardware, this.sandbox, this.resources)}\n\n${this.gatewayConnectionPrompt()}` },
          { role: 'user', content: promptForTask(task, context, tools, this.workspace) }
        ];
        
        let raw;
        try {
          this.taskPhases.set(taskId, 'model');
          raw = await completeModelRequest(messages, [], { step });
        } catch (error) {
          this.taskPhases.set(taskId, 'idle');
          if (error?.__deferredFailStuck) throw error;
          throw fail(error);
        }
        this.taskPhases.set(taskId, 'idle');
        
        // Parse the model's intent (no tool calling - just text-based intent parsing)
        let proposal;
        try {
          const parsed = parseIntent(raw, {
            task, gateway: this.gateway, store: this.store, actorId: task.actorId,
            actorRole: task.actorRole, conversationId: task.conversationId,
            taskProvenance: context.taskProvenance, taintedContext: context.taintedContext, taskId
          });
          if (parsed.type === 'execution') {
            proposal = {
              type: 'tool_call',
              tool: parsed.intent.tool,
              arguments: parsed.intent.cleanArgs || {},
              intent: parsed.intent.reasoning
            };
          } else {
            proposal = { type: 'final', text: parsed.text };
          }
        } catch (error) {
          throw fail(error);
        }
        
        if (proposal.type === 'final' || proposal.type === 'clarification') {
          return completeSilently(proposal.text || '');
        }
        
        if (proposal.type === 'tool_call') {
          const result = await executeToolCall(proposal, step, stepId);
          if (!result.executed) {
            continue;
          }
          continue;
        }
        
        if (proposal.type === 'progress') {
          continue;
        }
        
        return completeSilently(proposal.text || '');
      }
    };
    
    async function executeToolCall(call, step, stepId) {
      enforceCurrentGroupPolicy();
      const signature = semanticSignatureForCall(call.tool, call.arguments);
      const isTodoCall = isTodoManageTaskCall(call.tool, call.arguments);
      repeated = signature === lastSignature ? repeated + 1 : 1; lastSignature = signature;
      const totalForSig = (signatureCounts.get(signature) || 0) + 1;
      signatureCounts.set(signature, totalForSig);
      if (repeated >= MAX_POLLING_REPEATS || totalForSig >= MAX_POLLING_REPEATS) {
        failStuck('AGENT_LOOP_STUCK', `The same ${call.tool} call was repeated ${Math.max(repeated, totalForSig)} times without finishing.`);
      }
      const osc = recordAndCheckOscillation(signature);
      if (osc.status === 'break') {
        failStuck('AGENT_LOOP_STUCK', `Detected a repeating ${osc.period}-step tool oscillation loop without progress.`);
      }
      syncGuardrailState();
      const effectiveArgs = call.tool === 'whatsapp_operation' ? { ...call.arguments } : call.arguments;
      if (call.tool === 'whatsapp_operation' && typeof effectiveArgs.quotedMessageId === 'string') {
        const qAlias = effectiveArgs.quotedMessageId.trim().toLowerCase();
        if (['previous', 'last_sent', 'self_last'].includes(qAlias) && context.lastSentMessageId) {
          effectiveArgs.quotedMessageId = context.lastSentMessageId;
        } else if (['current', 'latest', 'self', 'trigger'].includes(qAlias) && context.triggerMessageId) {
          effectiveArgs.quotedMessageId = context.triggerMessageId;
        }
      }
      const callArgHint = compactToolCallArgHint(call.tool, effectiveArgs);
      const ledgerId = recordToolCallLedger(context, {
        step,
        batchId: null,
        batchSize: 1,
        tool: call.tool,
        argHint: callArgHint,
        status: 'running'
      });
      this._setTaskActivityPhase(taskId, { step, phase: 'tool', inFlightTools: [`${call.tool}(${callArgHint})`] });
      
      try {
        const result = await executeTool(call.tool, effectiveArgs, {
          workspace: this.workspace,
          store: this.store,
          taskId,
          actorId: task.actorId,
          actorRole: task.actorRole,
          conversationId: task.conversationId,
          gateway: this.gateway,
          waEventRuntime: this.waEventRuntime,
          scheduler: this.scheduler,
          updater: this.updater,
          settings: this.settings,
          logger: this.logger,
          activeChildren: this.activeChildren,
          triggerMessageId: context.triggerMessageId,
          quotedMessageId: context.quotedMessageId,
          launchTask,
          runtimeDepth,
          repoRoot: this.repoRoot,
          rateRegulator: this.rateRegulator,
          sandbox: this.sandbox,
          resources: this.resources,
          contextIntelligence: this.contextIntelligence,
          home: this.home,
          capabilities: this.capabilities,
          taskGoal: task.goal || '',
          taskProvenance: context.taskProvenance,
          taintedContext: context.taintedContext,
        });
        
        this.taskPhases.set(taskId, { step, phase: 'after_tool', inFlightTools: [] });
        
        context.toolResults.push({
          step,
          tool: call.tool,
          args: compactArgs(effectiveArgs),
          result
        });
        
        this._recordTaskActivityTool(taskId, { step, tool: call.tool, argHint: callArgHint, status: 'ok', outcomeHint: resLedger.outcomeHint || '' });
        updateToolCallLedger(context, ledgerId, { status: 'ok', code: '', outcomeHint: 'ok' });
        
        checkLeashAfterStep({ isTodoCall, isMetaOnly: isMetaCall, hadSubstantiveProgress: !softFailure.failed && !softFailure.nonZeroExit, isNovelOutcome, step });
        
        return { executed: true, rethought: false };
      } catch (rawError) {
        this.taskPhases.set(taskId, { step, phase: 'after_tool', inFlightTools: [] });
        const error = normalizeError(rawError);
        if (rawError?.__deferredFailStuck) throw rawError;
        if (error.code === 'AGENT_LOOP_STUCK') failStuck('AGENT_LOOP_STUCK', error.message);
        
        consecutiveToolFailures += 1;
        totalToolFailures += 1;
        lastFailureDiagnosis = diagnoseFailureAndAdapt({
          errorCode: error.code,
          errorMessage: error.message,
          tool: call.tool,
          retryCount: Math.max(0, consecutiveToolFailures - 1)
        });
        
        adaptiveLoop.recordFailedApproach({
          tool: call.tool,
          args: effectiveArgs,
          signature,
          errorCode: error.code,
          message: error.message,
          step
        });
        syncGuardrailState();
        this.store.addTaskTrace({ taskId, stepId, event: 'tool.error', details: { tool: call.tool, args: effectiveArgs, code: error.code, message: error.message, recoverable: false } });
        
        checkLeashAfterStep({ isTodoCall, isMetaOnly: isMetaCall, hadSubstantiveProgress: false, isNovelOutcome: false, step });
        return { executed: false, rethought: false };
      }
    }
  
    async function completeWithRecoveryRetry(provider, messages, tools, options = {}) {
      return provider.complete(messages, tools, options);
    }
  
    async function completeModelRequest(requestMessages, requestTools, { step, purpose = 'task', requestOptions = null } = {}) {
      const activeCtx = context;
      const activeTodos = Array.isArray(activeCtx?.todoList) ? activeCtx.todoList : [];
      const openTodoCount = activeTodos.filter(item => !['completed', 'done', 'skipped'].includes(String(item?.status || '').toLowerCase())).length;
      const blockedTodos = activeTodos.filter(item => String(item?.status || '').toLowerCase() === 'blocked').length;
      const activePlanList = Array.isArray(activeCtx?.activePlan) ? activeCtx.activePlan : [];
      const toolResList = Array.isArray(activeCtx?.toolResults) ? activeCtx.toolResults : [];
      const uncertainty = assessUncertainty({ goal: task.goal, toolResults: toolResList });
      const planConsistency = activePlanList.length > 0 ? evaluatePlanConsistency({ goal: task.goal, activePlan: activePlanList, todoList: activeTodos, toolResults: toolResList }) : null;
      const consecutiveFailures = Number(activeCtx?.guardrailState?.consecutiveToolFailures || 0);
      const rethinkCount = Array.isArray(activeCtx?.rethinkHistory) ? activeCtx.rethinkHistory.length : 0;
      const establishedPath = (Number(step) || 1) >= 3 && consecutiveFailures === 0 && toolResList.length >= 2 && rethinkCount === 0 && !uncertainty.hasContradictions;
      const preliminaryAssessment = assessReasoningEffort({
        goal: task.goal, purpose, toolCount: 0, step: Number(step) || 1,
        priorErrors: totalToolFailures, loopPressure: activeCtx?.guardrailState?.loopPressure || 'normal',
        hasPlan: activePlanList.length > 0, todoCount: activeTodos.length, uncertainty,
        hasContradictions: uncertainty.hasContradictions,
        needsVerification: Boolean(activeCtx?.pendingRepairs?.size),
        verificationPassed: taskVerificationPassed
      });
      const reasoningContext = {
        goal: task.goal, purpose, step: Number(step) || 1, toolCount: 0,
        hasPlan: activePlanList.length > 0, planSteps: activePlanList.length,
        planIssues: planConsistency?.issues?.length || 0,
        todoCount: activeTodos.length, openTodoCount, blockedTodos,
        priorErrors: totalToolFailures, consecutiveFailures, rethinkCount,
        loopPressure: activeCtx?.guardrailState?.loopPressure || 'normal',
        isGroupAction: Boolean(String(task.conversationId || '').toLowerCase().endsWith('@g.us')),
        needsVerification: Boolean(activeCtx?.pendingRepairs?.size),
        verificationPassed: taskVerificationPassed,
        establishedPath, uncertainty,
        failureDiagnosis: lastFailureDiagnosis,
        initialProfile: preliminaryAssessment.profile
      };
      const raw = await completeWithRecoveryRetry(this.provider, messages, [], {
        logger: this.logger, store: this.store, taskId, step, purpose,
        isStopping: () => this.stopping || this._isTaskHalted(taskId),
        abortSignal: this.taskAbortControllers.get(taskId)?.signal || null,
        requestOptions: requestOptions || {},
        rateRegulator: this.rateRegulator,
        settings: this.settings,
        contextIntelligence: this.contextIntelligence,
        taskGoal: task.goal,
        precisionSensitive: preliminaryAssessment.precisionSensitive,
        reasoningContext
      });
      return raw;
    }
  
    return runLoop();
  }
}
