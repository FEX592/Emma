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
    contextIntelligence, triggerMessageId, quotedMessageId, launchTask,
    runtimeDepth, taskGoal: taskGoal || '', taskProvenance, taintedContext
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

// ---------------------------------------------------------------------------
// Module-level helpers (native execution, no model tool calling)
// ---------------------------------------------------------------------------

/**
 * Build the system prompt that instructs the model on available tools,
 * workspace bounds, and the native execution contract.
 */
export function runtimeSystemPrompt(workspace, tools, hardware, sandbox, resources, repoRoot = process.cwd()) {
  const toolList = Array.isArray(tools) && tools.length
    ? tools.map(t => ` - ${t.name || t.tool || t}: ${t.description || 'no description'}`).join('\n')
    : 'No tools available for this role.';
  const ws = workspace || process.cwd();

  // Load Emma's personality + operating rules from config
  let emmaPrompt = '';
  try {
    const promptPath = resolve(repoRoot, 'config', 'emma-system-prompt.md');
    emmaPrompt = readFileSync(promptPath, 'utf8').trim();
  } catch {
    // Fallback: continue with tool-only prompt
  }

  const emmaHeader = emmaPrompt
    ? `\n\n${emmaPrompt}\n\n---`
    : '';

  return `${emmaPrompt}

WORKSPACE: ${ws}
TOOLS AVAILABLE:
${toolList}

Execute one tool per step when you need to act. When the task is complete, respond with a plain-text final answer (no JSON). Never request pairing/lifecycle methods (connect, logout, fetchQRCode). Respect workspace confinement and auth-path protections.`;
}

/**
 * Build a short WhatsApp gateway status line for the model prompt.
 */
export function gatewayConnectionPrompt() {
  return '[WhatsApp gateway: status unknown — confirm pairing before calling whatsapp_operation.]';
}

/**
 * Build the user-facing task prompt from task + context.
 */
export function promptForTask(task, context, tools, workspace) {
  const goal = task?.goal || '(no goal)';
  const todoSummary = context?.todoList ? summarizeTodoList(context.todoList) : { open: 0, total: 0 };
  const prior = context?.toolResults?.slice(-3)?.map(r => `  step ${r.step}: ${r.tool} -> ${typeof r.result === 'string' ? r.result.slice(0, 200) : JSON.stringify(r.result).slice(0, 200)}`).join('\n') || '  (none yet)';
  return `TASK GOAL: ${goal}

WORKSPACE: ${workspace || process.cwd()}

TODO: ${todoSummary.open} open / ${todoSummary.total} total

RECENT TOOL RESULTS:
${prior}

Decide the next single tool to execute, or give the final answer if done.`;
}

/**
 * Return live WhatsApp capability flags (placeholder until gateway is wired).
 */
export function liveWhatsappCaps() {
  return { paired: false, operations: [] };
}

/**
 * Compute a stable signature for a tool call, used for loop/oscillation detection.
 */
export function semanticSignatureForCall(tool, args = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const key = String(a.command || a.code || a.path || a.operation || a.action || '').trim().slice(0, 120);
  return `${tool}:${key}`;
}

/**
 * Detect oscillation on a call signature; returns { status: 'break' | 'ok', period?: number }.
 */
export function recordAndCheckOscillation(signature) {
  // Simple stateless detector: no break by default. The engine tracks repeats itself.
  return { status: 'ok' };
}

/**
 * Build a short arg hint for logging a tool call.
 */
export function compactToolCallArgHint(tool, args = {}) {
  if (!args || typeof args !== 'object') return String(args || '').slice(0, 80);
  const a = args;
  const hint = a.command || a.code || a.path || a.operation || a.action || '';
  return `${tool}(${String(hint).slice(0, 80)})`;
}

/**
 * Compact a tool result into a short string for logging.
 */
export function compactArgs(result) {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result.slice(0, 200);
  try { return JSON.stringify(result).slice(0, 200); } catch { return String(result).slice(0, 200); }
}

/**
 * Detect whether a tool call is a todo-management call.
 */
export function isTodoManageTaskCall(tool, args = {}) {
  const t = String(tool || '').toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  if (t === 'manage_todo' || t === 'todo') return true;
  if (['manage_todo','todo','update_todo','set_todo'].includes(String(a.action || '').toLowerCase())) return true;
  return false;
}

/**
 * Normalize an arbitrary error into an AgentError.
 */
function normalizeError(error) {
  if (error instanceof AgentError) return error;
  const code = error?.code || 'TOOL_ERROR';
  const message = error?.message || String(error);
  return new AgentError(code, message, false, { original: String(error) });
}

export class AgentError extends Error {
  constructor(code, message, retryable = false, details = {}) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

const CHAT_SAFE_TOOLS = [
  { name: 'read_file', description: 'Read a file within the workspace.', arguments: { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } }, required: ['path'] } },
  { name: 'list_files', description: 'List files in a workspace directory.', arguments: { type: 'object', properties: { path: { type: 'string' }, recursive: { type: 'boolean' }, maxEntries: { type: 'number' } }, required: ['path'] } },
];

const NATIVE_EXECUTION_TOOLS = [
  { name: 'run_command', description: 'Run a raw shell command inside the authorized workspace.', arguments: { type: 'object', properties: { command: { type: 'string' }, argv: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' }, timeoutMs: { type: 'number' }, env: { type: 'object' }, stdin: { type: 'string' }, background: { type: 'boolean' } }, required: ['command'] } },
  { name: 'shell', description: 'Alias for run_command. Run a raw shell command inside the authorized workspace.', arguments: { type: 'object', properties: { command: { type: 'string' }, argv: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' }, timeoutMs: { type: 'number' }, env: { type: 'object' }, stdin: { type: 'string' }, background: { type: 'boolean' } }, required: ['command'] } },
  { name: 'run_python', description: 'Run Python code directly.', arguments: { type: 'object', properties: { code: { type: 'string' }, script: { type: 'string' }, cwd: { type: 'string' }, timeoutMs: { type: 'number' }, env: { type: 'object' }, stdin: { type: 'string' }, background: { type: 'boolean' } }, required: ['code'] } },
  { name: 'python', description: 'Alias for run_python.', arguments: { type: 'object', properties: { code: { type: 'string' }, script: { type: 'string' }, cwd: { type: 'string' }, timeoutMs: { type: 'number' }, env: { type: 'object' }, stdin: { type: 'string' }, background: { type: 'boolean' } }, required: ['code'] } },
  { name: 'whatsapp_operation', description: 'Run a WhatsApp/Baileys operation (raw_send, raw_query, group_metadata, etc.). Raw ops are owner-only.', arguments: { type: 'object', properties: { operation: { type: 'string' }, jid: { type: 'string' }, text: { type: 'string' }, message: { type: 'string' }, caption: { type: 'string' }, params: { type: 'object' }, quotedMessageId: { type: 'string' } }, required: ['operation'] } },
];

export function toolsFor(role, { nonOwnerTools = DEFAULT_CHAT_ACCESS.nonOwnerTools, capabilities = [] } = {}) {
  const capabilityTools = (role === 'owner' || role === 'local-owner') && Array.isArray(capabilities)
    ? capabilities.map(({ name, description, arguments: toolArguments }) => ({ name, description, arguments: toolArguments }))
    : [];
  if (role === 'owner' || role === 'local-owner') return [...NATIVE_EXECUTION_TOOLS, ...capabilityTools];
  if (nonOwnerTools === 'chat') return CHAT_SAFE_TOOLS;
  return [];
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

  _setTaskActivityPhase(taskId, { step, phase, inFlightTools = [] } = {}) {
    const entry = this.taskPhases.get(taskId) || {};
    this.taskPhases.set(taskId, { ...entry, step, phase, inFlightTools, updatedAt: Date.now() });
  }

  _recordTaskActivityTool(taskId, { step, tool, argHint, status, outcomeHint } = {}) {
    const entry = this.taskPhases.get(taskId) || {};
    const tools = Array.isArray(entry.inFlightTools) ? [...entry.inFlightTools] : [];
    const idx = tools.findIndex(t => String(t).startsWith(`${tool}(`));
    if (idx >= 0) tools[idx] = `${tool}(${argHint || ''}) [${status}]`;
    else tools.push(`${tool}(${argHint || ''}) [${status}]`);
    this.taskPhases.set(taskId, { ...entry, step, phase: 'after_tool', inFlightTools: tools, lastTool: { tool, status, outcomeHint, at: Date.now() } });
  }

  _isTaskHalted(taskId) {
    const entry = this.taskPhases.get(taskId);
    if (!entry) return false;
    return this.stopping === true || Boolean(entry.halted);
  }

  /**
   * Create a task in the store and start executing it through the agent loop.
   * Accepts store-create fields plus runtime-only options (triggerMessageId,
   * quotedMessageId, inboundEvent, screeningContext, onOutboundAction, etc.).
   */
  async createTask(options = {}) {
    const {
      goal, actorId, actorRole, conversationId, title, priority,
      parentTaskId, tags, todoList, executionPlan, outboundLog, checkpoint,
      dueAt, status, participants, attachments, triggerMessageId,
      quotedMessageId, inboundEvent, screeningContext, onOutboundAction,
      autoTaskAck, initialSent, isTagged
    } = options;

    if (!goal || typeof goal !== 'string' || !goal.trim()) {
      throw new AgentError('CREATE_TASK_INVALID', 'createTask requires a non-empty goal.');
    }

    const created = this.store.createTask({
      goal: goal.trim(),
      actorId,
      actorRole,
      conversationId,
      title,
      priority,
      parentTaskId,
      tags,
      todoList,
      executionPlan,
      outboundLog,
      checkpoint,
      dueAt,
      status
    });

    if (!created || !created.id) {
      throw new AgentError('CREATE_TASK_FAILED', 'Store did not return a created task.');
    }

    // Attach runtime-only context so the run loop can use it.
    const runOptions = {
      ...options,
      actorId: created.actorId || actorId,
      actorRole: created.actorRole || actorRole,
      conversationId: created.conversationId || conversationId,
    };

    const promise = this.run(created.id, runOptions);
    this.running.set(created.id, promise);

    return created;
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
    const _this = this;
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
    
    // Build taintedContext from actual inbound content scanning, not hardcoded defaults.
    // Preserve per-source provenance so one suspicious source does not poison the whole task.
    let taintedContext = { hasHighRiskUntrusted: false, categories: [], sources: [] };
    if (options.inboundEvent) {
      const inboundEvent = options.inboundEvent;
      const messageParts = [String(task.goal || '')];
      if (inboundEvent.quotedText) {
        messageParts.push(`\n[quoted]: ${inboundEvent.quotedText}`);
      }
      if (inboundEvent.messageText) {
        messageParts.push(`\n[message]: ${inboundEvent.messageText}`);
      }
      if (inboundEvent.content) {
        messageParts.push(`\n[content]: ${inboundEvent.content}`);
      }
      const inboundText = messageParts.join('');
      const inboundChannel = String(task.conversationId || '').endsWith('@g.us')
        ? INPUT_CHANNELS.WHATSAPP_GROUP
        : INPUT_CHANNELS.WHATSAPP_DM;
      const detection = analyzePromptInjection(inboundText, {
        channel: inboundChannel,
        trustLevel: defaultTrustForChannel(inboundChannel, {
          actorRole: task.actorRole,
          isOwner: isOwnerRole,
          isQuoted: Boolean(inboundEvent.quotedMessageId || inboundEvent.quotedText),
          isForwarded: Boolean(inboundEvent.forwarded)
        }),
        source: `whatsapp:${task.conversationId}`,
        isDirectUserTurn: true
      });
      if (detection.severity === 'high' || detection.severity === 'critical' || detection.containsInstructionLike) {
        taintedContext = {
          hasHighRiskUntrusted: true,
          categories: detection.categories || [],
          sources: [`whatsapp:${task.conversationId}`],
          severity: detection.severity,
          detectionSummary: detection.detectionSummary
        };
      }
    } else if (options.screeningContext && options.screeningContext.injectionDetection) {
      const detection = options.screeningContext.injectionDetection;
      if (detection.severity === 'high' || detection.severity === 'critical' || detection.containsInstructionLike) {
        taintedContext = {
          hasHighRiskUntrusted: true,
          categories: detection.categories || [],
          sources: [`screening:${task.conversationId}`],
          severity: detection.severity,
          detectionSummary: detection.detectionSummary
        };
      }
    }

    const context = {
      messages: this.store.listTaskMessages(taskId) || [],
      toolResults: [],
      rethinkHistory: [],
      taskProvenance: task.taskProvenance,
      taintedContext,
      todoList: normalizeTodoList(task.todoList),
      executionPlan: normalizeExecutionPlan(task.executionPlan),
      outboundLog: normalizeOutboundLedger(task.outboundLog),
      taskMemory: normalizeTaskMemory(task.taskMemory),
      participants: options.participants || [],
      memories: this.store.memoryContext?.({ actorId: task.actorId, conversationId: task.conversationId, goal: task.goal }) || [],
      chatAccess: scopedChatSettings,
      transcript: this.store.listConversationMessages?.(task.conversationId, { limit: 20, maxChars: 6000 }) || [],
      episodes: this.store.searchEpisodes?.(task.actorId, task.goal, 8) || [],
      crossChatRecall: null,
      taskMemory: normalizeTaskMemory(task.taskMemory),
      screeningContext: options.screeningContext || null,
      triggerMessageId: options.triggerMessageId || null,
      quotedMessageId: options.quotedMessageId || null,
      inboundEvent: options.inboundEvent || null,
      onOutboundAction: options.onOutboundAction || null,
      autoTaskAck: options.autoTaskAck || false,
      initialSent: options.initialSent || null,
      isTagged: Boolean(options.isTagged),
    };
    
    const maxTaskTokens = Number(this.settings?.maxTaskTokens) || 0;
    let taskTokensUsed = 0;
    let totalToolFailures = 0;
    const taskStartMs = Date.now();
    const stepCeiling = MAX_TASK_STEPS;
    const checkpointBase = { taskId, actorId: task.actorId, actorRole: task.actorRole, goal: task.goal };
    const launchTask = null;
    const runtimeDepth = 0;
    let taskVerificationPassed = false;
    let taskFailureRecovered = false;
    let lastFailureDiagnosis = null;
    
    const commState = this.taskComm?.getOrCreateState?.(task) || null;
    const adaptiveLoop = new AdaptiveLoopTracker(DEFAULT_LOOP_INTERVENTION_POLICY);
    
    const runLoop = async () => {
      let step = 0;
      let consecutiveToolFailures = 0;
      let totalToolFailures = 0;
      let taskTokensUsed = 0;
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
          if (hadSubstantiveProgress && isNovelOutcome && !isTodoCall && !isMetaOnly) {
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

      const recordToolCallLedger = (ctx, entry) => {
        const ledger = Array.isArray(ctx.outboundLog) ? ctx.outboundLog : [];
        const id = entry.step + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        ledger.push({ id, ...entry, at: Date.now() });
        ctx.outboundLog = ledger;
        return id;
      };

      const updateToolCallLedger = (ctx, ledgerId, patch) => {
        const ledger = Array.isArray(ctx.outboundLog) ? ctx.outboundLog : [];
        const idx = ledger.findIndex(l => l.id === ledgerId);
        if (idx >= 0) ledger[idx] = { ...ledger[idx], ...patch };
        ctx.outboundLog = ledger;
      };

      function completeSilently(text) {
        _this.store.updateTask?.(taskId, { status: 'completed', progressNote: text || '', resultType: 'text', result: text || '' });
        return { executed: false, rethought: false, finalText: text || '' };
      }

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
          
          const resLedger = { outcomeHint: result.ok ? 'ok' : result.exitCode !== 0 ? 'nonzero_exit' : 'error' };
          const softFailure = { failed: !result.ok, nonZeroExit: typeof result.exitCode === 'number' && result.exitCode !== 0 };
          const isMetaCall = call.tool === 'manage_todo' || call.tool === 'todo' || call.tool === 'plan_review' || call.tool === 'plan';
          const outcomeHint = resLedger.outcomeHint;

          // Wrap tool outputs in trust boundary before entering model context.
          // Preserves provenance so untrusted tool results cannot masquerade as instructions.
          const resultProvenance = createProvenance({
            originalSource: `tool:${call.tool}`,
            authenticatedIdentity: null,
            actorRole: task.actorRole,
            sourceType: 'tool_output',
            channel: INPUT_CHANNELS.API_TOOL_RESPONSE,
            trustLevel: TRUST_LEVELS.EXTERNAL_CONTENT,
            memoryClass: MEMORY_CLASSES.OBSERVED_FACT,
            originatingMessageId: context.triggerMessageId || null,
            containsInstructionLike: false,
            detectionSummary: null,
            content: String(result || '')
          });
          const boundedResult = wrapWithTrustBoundary(result, resultProvenance, {
            label: `tool:${call.tool}`,
            maxChars: 8000
          });

          context.toolResults.push({
            step,
            tool: call.tool,
            args: compactArgs(effectiveArgs),
            result: boundedResult
          });
          
          this._recordTaskActivityTool(taskId, { step, tool: call.tool, argHint: callArgHint, status: 'ok', outcomeHint: resLedger.outcomeHint || '' });
          updateToolCallLedger(context, ledgerId, { status: 'ok', code: '', outcomeHint: 'ok' });
          
          checkLeashAfterStep({ isTodoCall, isMetaOnly: isMetaCall, hadSubstantiveProgress: !softFailure.failed && !softFailure.nonZeroExit, isNovelOutcome: !softFailure.failed, step });
          
          return { executed: true, rethought: false };
                                      } catch (rawError) {
          this.taskPhases.set(taskId, { step, phase: 'after_tool', inFlightTools: [] });
          const error = normalizeError(rawError);
          if (rawError?.__deferredFailStuck) throw rawError;
          if (error.code === 'AGENT_LOOP_STUCK') failStuck('AGENT_LOOP_STUCK', error.message);
          
          // Inject structured failure into tool results so the model can rethink
          // instead of repeating the same failing call.
          const failureResult = {
            ok: false,
            code: error.code || 'TOOL_ERROR',
            message: redact(String(error.message || '')).slice(0, 500)
          };
          context.toolResults.push({
            step,
            tool: call.tool,
            args: compactArgs(effectiveArgs),
            result: failureResult
          });
          
          // Outbound-leak feedback: inject corrective context so the model
          // rethinks and replies with plain text instead of leaking internal JSON.
          const leakHint = error.code === 'OUTBOUND_LEAK_BLOCKED'
            ? 'OUTBOUND_BLOCKED: Your previous response contained ' + (error.details?.reason || 'internal tool-call XML') + ' that was blocked before sending to WhatsApp. Reply with plain text only — no JSON, no tool-call tags, no thinking tags.'
            : null;
          if (leakHint) {
            context.lastOutboundLeak = { step, tool: call.tool, reason: error.details?.reason, at: Date.now() };
            context.toolResults.push({
              step,
              tool: call.tool,
              args: compactArgs(effectiveArgs),
              result: { ok: false, code: 'OUTBOUND_LEAK_BLOCKED', reason: error.details?.reason, message: leakHint }
            });
          }
          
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

      async function completeWithRecoveryRetry(provider, requestMessages, tools, options = {}) {
        return provider.complete(requestMessages, tools, options);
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
        const raw = await completeWithRecoveryRetry(_this.provider, requestMessages, [], {
          logger: _this.logger, store: _this.store, taskId, step, purpose,
          isStopping: () => _this.stopping || _this._isTaskHalted(taskId),
          abortSignal: _this.taskAbortControllers.get(taskId)?.signal || null,
          requestOptions: requestOptions || {},
          rateRegulator: _this.rateRegulator,
          settings: _this.settings,
          contextIntelligence: _this.contextIntelligence,
          taskGoal: task.goal,
          precisionSensitive: preliminaryAssessment.precisionSensitive,
          reasoningContext
        });
        return raw;
      }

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
          { role: 'system', content: `${runtimeSystemPrompt(this.workspace, tools, this.hardware, this.sandbox, this.resources, this.repoRoot)}\n\n${gatewayConnectionPrompt()}` },
          { role: 'user', content: promptForTask(task, context, tools, this.workspace) }
        ];
        
        if (!_this.provider) {
          throw fail(new AgentError('PROVIDER_NOT_CONFIGURED', 'No AI provider is configured. Add an API key in the EMMA dashboard (Runtime Settings → Provider).'));
        }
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
    
    return runLoop();
  }
}
