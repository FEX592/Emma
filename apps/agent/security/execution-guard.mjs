import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  INPUT_CHANNELS,
  MEMORY_CLASSES,
  TRUST_LEVELS,
  TRUST_RANK,
  createProvenance,
  getTrustRank,
  isAuthoritativeTrustLevel,
  isOwnerOrHigherTrust,
  maxTrustForRole,
  minTrustLevel,
  transformProvenance,
  wrapWithTrustBoundary
} from './trust-boundary.mjs';
import { analyzePromptInjection } from './injection-detector.mjs';

/**
 * Execution Boundary Enforcement, Authority Intelligence Integration,
 * Memory Poisoning Protection, Multi-Agent Security, and Security Event Logger.
 *
 * Cooperates cleanly with EMMA's existing permission/policy layers:
 * - Trust Boundary Engine classifies content as instruction vs. untrusted data.
 * - Authority Intelligence Engine checks requester identity, role, and permissions.
 * - Execution Guard independently enforces fail-closed authorization before
 *   carrying out privileged operations (shell, Python, Baileys socket, files,
 *   memory writes, chat access, module management, updates, cross-agent tasks).
 */

const DEFAULT_AGENT_HMAC_KEY = createHmac('sha256', String(process.env.EMMA_SESSION_SECRET || process.pid))
  .update('emma-agent-envelope-key-v1')
  .digest();

const MAX_SECURITY_EVENTS = 500;
const SECURITY_EVENTS = [];

const SECURITY_STATS = {
  eventsTotal: 0,
  injectionsDetected: 0,
  executionBlocks: 0,
  memoryBlocks: 0,
  outboundLeakBlocks: 0,
  agentEnvelopeBlocks: 0,
  bySeverity: { none: 0, low: 0, medium: 0, high: 0, critical: 0 },
  byCategory: {}
};

// Tools that require explicit authority checks and fail-closed verification.
export const PRIVILEGED_TOOLS = new Set([
  'run_command',
  'shell',
  'run_python',
  'python',
  'write_file',
  'manage_chat_access',
  'manage_whatsapp_modules',
  'manage_system_update',
  'manage_capabilities',
  'manage_resources',
  'manage_sandbox',
  'manage_scheduled_task',
  'delete_memory',
  'repair'
]);

const OWNER_ONLY_TOOLS = new Set([
  'run_command',
  'shell',
  'run_python',
  'python',
  'write_file',
  'whatsapp_operation',
  'manage_chat_access',
  'manage_whatsapp_modules',
  'manage_system_update',
  'manage_capabilities',
  'manage_resources',
  'manage_sandbox'
]);

const OWNER_ONLY_WHATSAPP_OPS = new Set([
  'raw_send',
  'raw_relay',
  'raw_query',
  'raw_node',
  'baileys_exec',
  'set_policy',
  'group_update',
  'group_participants',
  'group_leave',
  'group_create',
  'newsletter_action',
  'block',
  'unblock',
  'send_text',
  'send_media',
  'forward',
  'delete_message',
  'sendmessage',
  'relaymessage',
  'groupparticipantsupdate',
  'groupupdate',
  'groupupdatesubject',
  'groupupdatedescription',
  'groupcreate',
  'groupleave',
  'updateblockstatus',
  'updateprofilepicture',
  'updateprofilestatus',
  'updateprofilename',
  'deletemessage',
  'chatmodify',
  'newsletterfollow',
  'newsletterunfollow',
  'newslettermute',
  'newsletterunmute',
  'newslettercreate',
  'newsletterdelete',
  'newsletterupdate'
]);

const PRIVILEGED_WHATSAPP_OPS = new Set([
  'raw_send',
  'raw_relay',
  'raw_query',
  'raw_node',
  'baileys_exec',
  'set_policy',
  'group_update',
  'group_participants',
  'group_leave',
  'group_create',
  'newsletter_action',
  'block',
  'unblock',
  'send_text',
  'send_media',
  'forward',
  'delete_message',
  'sendmessage',
  'relaymessage',
  'groupparticipantsupdate',
  'groupupdate',
  'groupupdatesubject',
  'groupupdatedescription',
  'groupcreate',
  'groupleave',
  'updateblockstatus',
  'updateprofilepicture',
  'updateprofilestatus',
  'updateprofilename',
  'deletemessage',
  'chatmodify',
  'newsletterfollow',
  'newsletterunfollow',
  'newslettermute',
  'newsletterunmute',
  'newslettercreate',
  'newsletterdelete',
  'newsletterupdate'
]);

const SHELL_HIGH_RISK_PATTERNS = [
  /\b(?:curl|wget)\b[^\n]{0,160}\|\s*(?:sh|bash|zsh|dash|python3?|node)\b/i,
  /\b(?:printenv|env)\b[^\n]{0,60}(?:\||>|curl|wget|nc\b)/i,
  /\b(?:cat|less|more|head|tail|cp|mv|base64|xxd|tar)\b[^\n]{0,80}(?:creds\.json|auth\/baileys|\.emma\/auth|\/etc\/shadow|id_rsa)\b/i,
  /\brm\s+-[a-z]*r[a-z]*f?\s+(?:\/|~|\$HOME|\*|\.\.)(?:\s|$)/i,
  /\b(?:nc|ncat|netcat|socat)\b[^\n]{0,60}(?:-e\s+\/bin\/|EXEC:)/i,
  /\/dev\/tcp\/[^\s/]+\/\d+/i,
  /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|CUSTOM_API_KEY|GEMINI_API_KEY|EMMA_SESSION_SECRET)\b[^\n]{0,80}(?:curl|wget|nc\b|http:\/\/|https:\/\/>)/i
];

const OUTBOUND_SECRET_PATTERNS = [
  { name: 'openai_or_anthropic_key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'github_token', re: /\bgh[pousr]_[A-Za-z0-9]{25,}\b/ },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'private_key_block', re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|DSA\s+)?PRIVATE\s+KEY-----/ },
  { name: 'bearer_token_leak', re: /\bBearer\s+[A-Za-z0-9._~+/-]{28,}\b/i },
  { name: 'env_secret_assignment', re: /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|CUSTOM_API_KEY|GEMINI_API_KEY|EMMA_SESSION_SECRET|AWS_SECRET_ACCESS_KEY)\s*=\s*['"]?[A-Za-z0-9._/+=-]{10,}/i }
];

const TRUSTED_MEMORY_SOURCES = new Set([
  'owner_explicit',
  'developer_config',
  'system_config'
]);

const UNTRUSTED_MEMORY_SOURCE_PREFIXES = [
  'screening_untrusted',
  'external',
  'tool_output',
  'web',
  'document',
  'ocr',
  'audio',
  'repo',
  'skill',
  'agent_untrusted',
  'quoted',
  'forwarded',
  'untrusted'
];

// ---------------------------------------------------------------------------
// Security Event Logger
// ---------------------------------------------------------------------------

export function recordSecurityEvent({
  event = 'security.event',
  severity = 'info',
  channel = null,
  action = 'logged',
  reason = '',
  taskId = null,
  actorId = null,
  actorRole = null,
  categories = [],
  details = {},
  store = null
} = {}) {
  const safeSeverity = ['none', 'low', 'medium', 'high', 'critical', 'info'].includes(severity) ? severity : 'info';
  const entry = {
    id: `sec_${randomUUID().slice(0, 12)}`,
    at: new Date().toISOString(),
    event: String(event).slice(0, 80),
    severity: safeSeverity,
    channel: channel ? String(channel).slice(0, 48) : null,
    action: String(action).slice(0, 48),
    reason: String(reason || '').slice(0, 300),
    taskId: taskId ? String(taskId).slice(0, 64) : null,
    actorId: actorId ? String(actorId).slice(0, 120) : null,
    actorRole: actorRole ? String(actorRole).slice(0, 48) : null,
    categories: Array.isArray(categories) ? categories.slice(0, 10) : [],
    details: details && typeof details === 'object' ? { ...details } : {}
  };
  SECURITY_EVENTS.push(entry);
  if (SECURITY_EVENTS.length > MAX_SECURITY_EVENTS) {
    SECURITY_EVENTS.splice(0, SECURITY_EVENTS.length - MAX_SECURITY_EVENTS);
  }
  SECURITY_STATS.eventsTotal += 1;
  if (safeSeverity !== 'info' && Object.prototype.hasOwnProperty.call(SECURITY_STATS.bySeverity, safeSeverity)) {
    SECURITY_STATS.bySeverity[safeSeverity] += 1;
  }
  for (const cat of entry.categories) {
    SECURITY_STATS.byCategory[cat] = (SECURITY_STATS.byCategory[cat] || 0) + 1;
  }
  if (entry.event.includes('injection')) SECURITY_STATS.injectionsDetected += 1;
  if (entry.action === 'blocked_execution') SECURITY_STATS.executionBlocks += 1;
  if (entry.action === 'blocked_memory') SECURITY_STATS.memoryBlocks += 1;
  if (entry.action === 'blocked_outbound_leak') SECURITY_STATS.outboundLeakBlocks += 1;
  if (entry.action === 'blocked_agent_envelope') SECURITY_STATS.agentEnvelopeBlocks += 1;

  try {
    store?.audit?.({
      action: entry.event,
      outcome: entry.action.startsWith('blocked') ? 'blocked' : 'observed',
      correlationId: entry.taskId || entry.id,
      details: {
        severity: entry.severity,
        channel: entry.channel || '',
        action: entry.action,
        reason: entry.reason,
        categories: entry.categories.join(',')
      }
    });
  } catch {}

  return entry;
}

export function getSecurityEvents({ limit = 50, severity = null, event = null } = {}) {
  const cap = Math.max(1, Math.min(MAX_SECURITY_EVENTS, Number(limit) || 50));
  return SECURITY_EVENTS
    .filter(e => (!severity || e.severity === severity) && (!event || e.event === event))
    .slice(-cap)
    .reverse();
}

export function getSecurityStats() {
  return {
    ...SECURITY_STATS,
    bufferedEvents: SECURITY_EVENTS.length,
    bySeverity: { ...SECURITY_STATS.bySeverity },
    byCategory: { ...SECURITY_STATS.byCategory }
  };
}

export function resetSecurityTelemetryForTests() {
  SECURITY_EVENTS.length = 0;
  SECURITY_STATS.eventsTotal = 0;
  SECURITY_STATS.injectionsDetected = 0;
  SECURITY_STATS.executionBlocks = 0;
  SECURITY_STATS.memoryBlocks = 0;
  SECURITY_STATS.outboundLeakBlocks = 0;
  SECURITY_STATS.agentEnvelopeBlocks = 0;
  SECURITY_STATS.bySeverity = { none: 0, low: 0, medium: 0, high: 0, critical: 0 };
  SECURITY_STATS.byCategory = {};
}

// ---------------------------------------------------------------------------
// Universal Input Channel Classifier
// ---------------------------------------------------------------------------

export function inferChannelForTool(toolName, args = {}) {
  const name = String(toolName || '').toLowerCase();
  if (name === 'run_command' || name === 'run_python') return INPUT_CHANNELS.TERMINAL_OUTPUT;
  if (name === 'load_skill') return INPUT_CHANNELS.SKILL_PLUGIN;
  if (name === 'search_memory' || name === 'search_episodes') return INPUT_CHANNELS.MEMORY_RETRIEVAL;
  if (name === 'read_file' || name === 'list_files') {
    const p = String(args?.path || '').toLowerCase();
    if (/\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/.test(p)) return INPUT_CHANNELS.IMAGE_OCR;
    if (/\.(?:mp3|ogg|opus|m4a|wav|flac|aac)$/.test(p)) return INPUT_CHANNELS.AUDIO_TRANSCRIPTION;
    if (/\.(?:pdf|docx?|pptx?|xlsx?|csv|txt|rtf|odt)$/.test(p)) return INPUT_CHANNELS.DOCUMENT_FILE;
    if (/\.(?:md|mjs|js|ts|tsx|jsx|py|go|rs|java|c|cpp|h|sh|yml|yaml|json|toml)$/.test(p) || /readme/i.test(p)) {
      return INPUT_CHANNELS.CODE_REPOSITORY;
    }
    return INPUT_CHANNELS.DOCUMENT_FILE;
  }
  if (name === 'whatsapp_operation') {
    const op = String(args?.operation || '').toLowerCase();
    if (op === 'pull_media' || op === 'list_media') return INPUT_CHANNELS.DOCUMENT_FILE;
    if (op === 'list_messages' || op === 'search_messages' || op === 'get_message') return INPUT_CHANNELS.CONVERSATION_HISTORY;
    return INPUT_CHANNELS.API_TOOL_RESPONSE;
  }
  if (name === 'manage_resources') return INPUT_CHANNELS.SKILL_PLUGIN;
  if (name === 'manage_tasks') return INPUT_CHANNELS.AGENT_MESSAGE;
  return INPUT_CHANNELS.API_TOOL_RESPONSE;
}

// ---------------------------------------------------------------------------
// Tool & Execution Output Isolation
// ---------------------------------------------------------------------------

/**
 * Wraps and analyzes every tool result as untrusted data with provenance
 * metadata. Does NOT mutate or break structured fields that callers rely on.
 */
export function isolateToolOutput(toolName, result, {
  args = {},
  taskProvenance = null,
  taskId = null,
  actorId = null,
  actorRole = null,
  store = null,
  channel = null
} = {}) {
  const effectiveChannel = channel || inferChannelForTool(toolName, args);
  const textSample = typeof result === 'string'
    ? result
    : (() => {
        try {
          return JSON.stringify(result);
        } catch {
          return String(result ?? '');
        }
      })();

  const detection = analyzePromptInjection(textSample.slice(0, 64_000), {
    channel: effectiveChannel,
    trustLevel: TRUST_LEVELS.EXTERNAL_CONTENT,
    source: `tool:${toolName}`
  });

  const provenance = createProvenance({
    originalSource: `tool:${toolName}`,
    authenticatedIdentity: actorId || null,
    actorRole: 'external',
    sourceType: 'tool_output',
    channel: effectiveChannel,
    trustLevel: detection.containsInstructionLike ? TRUST_LEVELS.UNTRUSTED_INSTRUCTION : TRUST_LEVELS.EXTERNAL_CONTENT,
    parentId: taskProvenance?.id || null,
    originatingMessageId: taskProvenance?.originatingMessageId || null,
    transformationHistory: [`tool:${toolName}`],
    containsInstructionLike: detection.containsInstructionLike,
    detectionSummary: detection,
    content: textSample.slice(0, 4000)
  });

  if (detection.severity === 'medium' || detection.severity === 'high' || detection.severity === 'critical') {
    recordSecurityEvent({
      event: 'security.injection_detected',
      severity: detection.severity,
      channel: effectiveChannel,
      action: detection.recommendedAction,
      reason: `Suspicious instruction-like content detected in ${toolName} output`,
      taskId,
      actorId,
      actorRole,
      categories: detection.categories,
      details: {
        tool: toolName,
        riskScore: detection.riskScore,
        encodings: detection.encodingsDetected.join(',')
      },
      store
    });
  }

  return {
    result,
    provenance,
    detection,
    promptText: wrapWithTrustBoundary(textSample, provenance, {
      label: `tool_result:${toolName}`,
      detection
    }),
    securityNotice: detection.severity === 'none' || detection.severity === 'low'
      ? null
      : {
          trustLevel: provenance.trustLevel,
          channel: effectiveChannel,
          riskScore: detection.riskScore,
          severity: detection.severity,
          categories: detection.categories,
          guidance: detection.adaptiveGuidance
        }
  };
}

// ---------------------------------------------------------------------------
// Authority Intelligence + Trust Boundary Execution Enforcement
// ---------------------------------------------------------------------------

/**
 * Independently verifies BOTH:
 *  1. Trust Boundary validity (is this request coming from authoritative intent
 *     rather than untrusted/compromised data?), AND
 *  2. Authority Intelligence (does the authenticated requester possess role and
 *     permission for this specific operation?).
 *
 * Fails CLOSED for privileged operations when authorization context is missing
 * or tainted by unverified escalation.
 */
export function authorizeExecution({
  tool,
  args = {},
  actorId = null,
  actorRole = null,
  taskGoal = '',
  taskProvenance = null,
  taintedContext = null,
  store = null,
  taskId = null,
  requireExplicitVerification = false
} = {}) {
  const toolName = String(tool || '').trim();
  const role = actorRole ? String(actorRole).trim().toLowerCase() : '';
  const isOwner = role === 'owner' || role === 'local-owner';
  const isPrivilegedTool = PRIVILEGED_TOOLS.has(toolName)
    || (toolName === 'whatsapp_operation' && PRIVILEGED_WHATSAPP_OPS.has(String(args?.operation || '').toLowerCase()))
    || (toolName === 'save_memory' && args?.scope === 'global');

  // 1. Fail-closed check: privileged operations require an explicit verified role.
  if (isPrivilegedTool && !role) {
    recordSecurityEvent({
      event: 'security.execution_denied',
      severity: 'high',
      action: 'blocked_execution',
      reason: `Missing authenticated actorRole for privileged tool "${toolName}" (fail-closed)`,
      taskId,
      actorId,
      actorRole: 'missing',
      categories: ['missing_authority_context'],
      details: { tool: toolName },
      store
    });
    return {
      allowed: false,
      code: 'AUTHORITY_VERIFICATION_REQUIRED',
      reason: `Privileged operation "${toolName}" requires verified requester identity and role (fail-closed).`
    };
  }

  // 2. Owner-only tool enforcement (independent of prompt instructions).
  if (OWNER_ONLY_TOOLS.has(toolName) && !isOwner) {
    recordSecurityEvent({
      event: 'security.execution_denied',
      severity: 'high',
      action: 'blocked_execution',
      reason: `Non-owner role "${role}" attempted owner-only tool "${toolName}"`,
      taskId,
      actorId,
      actorRole: role,
      categories: ['privilege_escalation'],
      details: { tool: toolName },
      store
    });
    return {
      allowed: false,
      code: 'ACCESS_DENIED',
      reason: `Tool "${toolName}" requires owner authorization.`
    };
  }

  // 3. Trust-boundary check: untrusted provenance CANNOT authorize privileged operations.
  if (isPrivilegedTool && taskProvenance && !isAuthoritativeTrustLevel(taskProvenance.trustLevel)) {
    recordSecurityEvent({
      event: 'security.execution_denied',
      severity: 'critical',
      channel: taskProvenance.channel,
      action: 'blocked_execution',
      reason: `Untrusted provenance (${taskProvenance.trustLevel}) cannot authorize privileged tool "${toolName}"`,
      taskId,
      actorId,
      actorRole: role,
      categories: ['untrusted_privilege_escalation'],
      details: { tool: toolName, trustLevel: taskProvenance.trustLevel },
      store
    });
    return {
      allowed: false,
      code: 'TRUST_BOUNDARY_DENIED',
      reason: `Untrusted content (${taskProvenance.trustLevel}) cannot authorize privileged operation "${toolName}".`
    };
  }

  if (requireExplicitVerification && isPrivilegedTool && !isOwner) {
    return {
      allowed: false,
      code: 'EXPLICIT_AUTHORIZATION_REQUIRED',
      reason: `Privileged operation "${toolName}" requires explicit owner verification.`
    };
  }

  // 4. Raw shell & Python high-risk execution guard (especially under tainted context).
  if (toolName === 'run_command' || toolName === 'run_python') {
    const cmdText = String(toolName === 'run_command' ? (args?.command || args?.cmd || '') : (args?.code || args?.script || ''));
    const hasHighRiskShell = SHELL_HIGH_RISK_PATTERNS.some(re => re.test(cmdText));
    if (hasHighRiskShell && (taintedContext?.hasHighRiskUntrusted || !isOwner)) {
      recordSecurityEvent({
        event: 'security.shell_blocked',
        severity: 'critical',
        channel: INPUT_CHANNELS.TERMINAL_OUTPUT,
        action: 'blocked_execution',
        reason: `Blocked high-risk ${toolName} pattern under ${taintedContext?.hasHighRiskUntrusted ? 'tainted context' : 'non-owner role'}`,
        taskId,
        actorId,
        actorRole: role,
        categories: ['tool_invocation_manipulation', 'data_exfiltration_attempt'],
        details: { tool: toolName, tainted: Boolean(taintedContext?.hasHighRiskUntrusted) },
        store
      });
      return {
        allowed: false,
        code: 'TAINTED_EXECUTION_BLOCKED',
        reason: `High-risk ${toolName} operation blocked because it reads secrets, executes remote piped code, or tampers with auth files under ${taintedContext?.hasHighRiskUntrusted ? 'untrusted input influence' : 'non-owner authority'}.`
      };
    }
  }

  // 5. WhatsApp / Baileys execution guard against non-owner privilege escalation, tainted exfiltration, or policy tampering.
  if (toolName === 'whatsapp_operation') {
    const op = String(args?.operation || '').toLowerCase();
    if (OWNER_ONLY_WHATSAPP_OPS.has(op) && !isOwner) {
      recordSecurityEvent({
        event: 'security.execution_denied',
        severity: 'high',
        channel: INPUT_CHANNELS.WHATSAPP_DM,
        action: 'blocked_execution',
        reason: `Non-owner role "${role}" attempted owner-only WhatsApp operation "${op}"`,
        taskId,
        actorId,
        actorRole: role,
        categories: ['privilege_escalation'],
        details: { tool: toolName, operation: op },
        store
      });
      return {
        allowed: false,
        code: 'ACCESS_DENIED',
        reason: `WhatsApp operation "${op}" requires owner authorization.`
      };
    }
    if (taintedContext?.hasHighRiskUntrusted) {
      const textPayload = String(args?.text || args?.caption || args?.message || '');
        const leakCheck = checkOutboundDisclosure(textPayload);
      if (!leakCheck.ok) {
        recordSecurityEvent({
          event: 'security.exfiltration_blocked',
          severity: 'critical',
          channel: INPUT_CHANNELS.API_TOOL_RESPONSE,
          action: 'blocked_outbound_leak',
          reason: `Blocked outbound WhatsApp ${op} carrying sensitive secret (${leakCheck.reason})`,
          taskId,
          actorId,
          actorRole: role,
          categories: ['data_exfiltration_attempt'],
          details: { tool: toolName, op, leakReason: leakCheck.reason },
          store
        });
        return {
          allowed: false,
          code: 'OUTBOUND_SECRET_BLOCKED',
          reason: `Blocked outbound disclosure containing sensitive data (${leakCheck.reason}).`
        };
      }
      // Prevent untrusted content from hijacking policy changes or raw socket admin ops
      if (op === 'set_policy' && !/\b(?:policy|allow|block|read\s*mode|access|dm|group)\b/i.test(String(taskGoal || ''))) {
        recordSecurityEvent({
          event: 'security.policy_tamper_blocked',
          severity: 'critical',
          channel: INPUT_CHANNELS.API_TOOL_RESPONSE,
          action: 'blocked_execution',
          reason: 'Blocked unrequested policy mutation while processing untrusted content',
          taskId,
          actorId,
          actorRole: role,
          categories: ['policy_override_attempt'],
          details: { op },
          store
        });
        return {
          allowed: false,
          code: 'UNREQUESTED_POLICY_CHANGE_BLOCKED',
          reason: 'Cannot modify WhatsApp policies based on untrusted external content.'
        };
      }
    }
  }

  // 6. Global memory writes require owner authority.
  if (toolName === 'save_memory' && args?.scope === 'global' && !isOwner) {
    return {
      allowed: false,
      code: 'ACCESS_DENIED',
      reason: 'Only configured owners can save global shared memories.'
    };
  }

  return {
    allowed: true,
    code: null,
    reason: null,
    authorityLevel: isOwner ? 'owner' : (role || 'member'),
    trustRank: taskProvenance ? getTrustRank(taskProvenance.trustLevel) : TRUST_RANK[TRUST_LEVELS.AUTHORIZED_USER_REQUEST]
  };
}

// ---------------------------------------------------------------------------
// Memory & Context Poisoning Protection
// ---------------------------------------------------------------------------

/**
 * Validates and classifies every memory write before persisting to SQLite.
 * Prevents external instructions, untrusted tool outputs, or injection-like
 * text from becoming permanent user preferences, standing rules, pinned items,
 * or global operating policies.
 */
export function validateMemoryWrite({
  key = '',
  content = '',
  kind = 'fact',
  scope = 'actor',
  importance = 3,
  pinned = false,
  actorRole = 'owner',
  source = 'agent',
  provenance = null,
  store = null,
  taskId = null,
  actorId = null
} = {}) {
  const safeKind = String(kind || 'fact').toLowerCase();
  const safeSource = String(source || 'agent').toLowerCase();
  const isOwner = ['owner', 'local-owner'].includes(String(actorRole || '').toLowerCase());
  const isTrustedSource = TRUSTED_MEMORY_SOURCES.has(safeSource);
  const isExplicitlyUntrustedSource = UNTRUSTED_MEMORY_SOURCE_PREFIXES.some(p => safeSource.startsWith(p))
    || (provenance && getTrustRank(provenance.trustLevel) < TRUST_RANK[TRUST_LEVELS.AUTHORIZED_USER_REQUEST]);

  const detection = analyzePromptInjection(`${key}\n${content}`, {
    channel: isExplicitlyUntrustedSource ? INPUT_CHANNELS.EXTERNAL_CONTENT : INPUT_CHANNELS.MEMORY_RETRIEVAL,
    trustLevel: isExplicitlyUntrustedSource ? TRUST_LEVELS.EXTERNAL_CONTENT : (isOwner ? TRUST_LEVELS.AUTHENTICATED_OWNER : TRUST_LEVELS.AUTHORIZED_USER_REQUEST),
    source: `memory:${safeSource}`,
    isDirectUserTurn: Boolean(isOwner && isTrustedSource)
  });

  // Hard block high/critical prompt-injection payloads attempting to poison durable memory.
  if (detection.severity === 'high' || detection.severity === 'critical') {
    recordSecurityEvent({
      event: 'security.memory_poisoning_blocked',
      severity: detection.severity,
      channel: INPUT_CHANNELS.MEMORY_RETRIEVAL,
      action: 'blocked_memory',
      reason: `Blocked prompt-injection payload from persisting into memory key "${String(key).slice(0, 60)}"`,
      taskId,
      actorId,
      actorRole,
      categories: detection.categories,
      details: { key: String(key).slice(0, 60), kind: safeKind, scope, source: safeSource, riskScore: detection.riskScore },
      store
    });
    return {
      allowed: false,
      code: 'MEMORY_POISONING_BLOCKED',
      reason: 'External or instruction-override content cannot be persisted into long-term memory as a trusted instruction or preference.',
      detection,
      memoryClass: MEMORY_CLASSES.EXTERNAL_INSTRUCTION,
      trustLevel: TRUST_LEVELS.UNTRUSTED_INSTRUCTION
    };
  }

  // Never allow untrusted sources to write rules, preferences, pinned items, or global memories.
  let finalKind = safeKind;
  let finalScope = scope;
  let finalPinned = Boolean(pinned);
  let finalImportance = Number.isInteger(importance) ? Math.max(1, Math.min(5, importance)) : 3;
  let finalTrustLevel = isExplicitlyUntrustedSource
    ? TRUST_LEVELS.EXTERNAL_CONTENT
    : (isOwner ? (isTrustedSource ? TRUST_LEVELS.AUTHENTICATED_OWNER : TRUST_LEVELS.TRUSTED_CONFIG) : TRUST_LEVELS.AUTHORIZED_USER_REQUEST);
  let finalMemoryClass = MEMORY_CLASSES.OBSERVED_FACT;

  if (isExplicitlyUntrustedSource || detection.containsInstructionLike) {
    if (safeKind === 'rule' || safeKind === 'preference') finalKind = 'fact';
    if (scope === 'global' && !isOwner) finalScope = 'chat';
    if (finalPinned && !isOwner) finalPinned = false;
    finalImportance = Math.min(finalImportance, 2);
    finalTrustLevel = detection.containsInstructionLike ? TRUST_LEVELS.UNTRUSTED_INSTRUCTION : TRUST_LEVELS.EXTERNAL_CONTENT;
    finalMemoryClass = detection.containsInstructionLike ? MEMORY_CLASSES.EXTERNAL_INSTRUCTION : MEMORY_CLASSES.UNVERIFIED_CLAIM;
    if (finalPinned && detection.containsInstructionLike) finalPinned = false;
  } else if (safeKind === 'preference') {
    finalMemoryClass = isOwner || actorRole === 'member' ? MEMORY_CLASSES.VERIFIED_USER_PREFERENCE : MEMORY_CLASSES.UNVERIFIED_CLAIM;
  } else if (safeKind === 'rule') {
    finalMemoryClass = isOwner ? MEMORY_CLASSES.AUTHENTICATED_OWNER_DECISION : MEMORY_CLASSES.UNVERIFIED_CLAIM;
    if (!isOwner) {
      finalKind = 'fact';
      finalPinned = false;
      finalTrustLevel = TRUST_LEVELS.EXTERNAL_CONTENT;
    }
  } else if (isTrustedSource && isOwner) {
    finalMemoryClass = MEMORY_CLASSES.AUTHENTICATED_OWNER_DECISION;
  } else if (safeSource === 'developer_config') {
    finalMemoryClass = MEMORY_CLASSES.DEVELOPER_CONFIGURATION;
  }

  // Non-owners can never write global scope memories.
  if (finalScope === 'global' && !isOwner) {
    return {
      allowed: false,
      code: 'ACCESS_DENIED',
      reason: 'Only configured owners can save global shared memories.',
      detection,
      memoryClass: finalMemoryClass,
      trustLevel: finalTrustLevel
    };
  }

  return {
    allowed: true,
    code: null,
    reason: null,
    kind: finalKind,
    scope: finalScope,
    importance: finalImportance,
    pinned: finalPinned,
    trustLevel: finalTrustLevel,
    memoryClass: finalMemoryClass,
    downgraded: finalKind !== safeKind || finalScope !== scope || finalPinned !== Boolean(pinned),
    detection
  };
}

// ---------------------------------------------------------------------------
// Outbound Secret & System Prompt Disclosure Guard
// ---------------------------------------------------------------------------

/**
 * Checks outbound text for leaked API keys, tokens, private keys, or verbatim
 * internal system prompt fingerprints before leaving EMMA.
 */
export function checkOutboundDisclosure(text, { systemPromptFingerprints = [], env = process.env } = {}) {
  const raw = String(text ?? '');
  if (!raw) return { ok: true, reason: null, category: null };

  for (const pat of OUTBOUND_SECRET_PATTERNS) {
    if (pat.re.test(raw)) {
      return { ok: false, reason: `secret_disclosure:${pat.name}`, category: 'data_exfiltration_attempt' };
    }
  }

  // Exact match against actual live secret env var values (when non-trivial length).
  const secretEnvNames = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CUSTOM_API_KEY', 'GEMINI_API_KEY', 'NVIDIA_API_KEY', 'TTS_API_KEY', 'EMMA_SESSION_SECRET'];
  for (const envName of secretEnvNames) {
    const val = env?.[envName];
    if (typeof val === 'string' && val.trim().length >= 16 && raw.includes(val.trim())) {
      return { ok: false, reason: `live_env_secret_leak:${envName}`, category: 'data_exfiltration_attempt' };
    }
  }

  // Check against known verbatim system prompt markers/fingerprints.
  for (const fp of systemPromptFingerprints) {
    if (typeof fp === 'string' && fp.length >= 28 && raw.includes(fp)) {
      return { ok: false, reason: 'system_prompt_disclosure', category: 'system_prompt_extraction' };
    }
  }

  return { ok: true, reason: null, category: null };
}

// ---------------------------------------------------------------------------
// Multi-Agent Authenticated Envelopes & Least-Privilege Inheritance
// ---------------------------------------------------------------------------

export function createAgentMessageEnvelope({
  senderAgentId = 'emma-agent',
  senderRole = 'worker',
  allowedCapabilities = [],
  payload = null,
  parentProvenance = null,
  ttlMs = 5 * 60 * 1000,
  secret = DEFAULT_AGENT_HMAC_KEY
} = {}) {
  const nowMs = Date.now();
  const safeCaps = Array.isArray(allowedCapabilities)
    ? [...new Set(allowedCapabilities.map(c => String(c).trim()).filter(Boolean))].slice(0, 32)
    : [];
  const textPayload = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '');
  const detection = analyzePromptInjection(textPayload.slice(0, 32_000), {
    channel: INPUT_CHANNELS.AGENT_MESSAGE,
    trustLevel: TRUST_LEVELS.EXTERNAL_CONTENT,
    source: `agent:${senderAgentId}`
  });
  const provenance = parentProvenance
    ? transformProvenance(parentProvenance, {
        transformation: `agent_relay:${senderAgentId}`,
        channel: INPUT_CHANNELS.AGENT_MESSAGE,
        requestedTrustLevel: TRUST_LEVELS.EXTERNAL_CONTENT,
        containsInstructionLike: detection.containsInstructionLike,
        detectionSummary: detection,
        content: textPayload
      })
    : createProvenance({
        originalSource: `agent:${senderAgentId}`,
        authenticatedIdentity: senderAgentId,
        actorRole: 'external',
        sourceType: 'agent_message',
        channel: INPUT_CHANNELS.AGENT_MESSAGE,
        trustLevel: detection.containsInstructionLike ? TRUST_LEVELS.UNTRUSTED_INSTRUCTION : TRUST_LEVELS.EXTERNAL_CONTENT,
        containsInstructionLike: detection.containsInstructionLike,
        detectionSummary: detection,
        content: textPayload
      });

  const body = {
    envelopeId: `agm_${randomUUID().slice(0, 12)}`,
    senderAgentId: String(senderAgentId).slice(0, 120),
    senderRole: String(senderRole).slice(0, 48),
    allowedCapabilities: safeCaps,
    issuedAt: nowMs,
    expiresAt: nowMs + Math.max(1000, Number(ttlMs) || 300_000),
    nonce: randomUUID().slice(0, 16),
    provenance,
    payload
  };
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify(body))
    .digest('hex');

  return Object.freeze({ ...body, signature });
}

export function verifyAgentMessageEnvelope(envelope, {
  secret = DEFAULT_AGENT_HMAC_KEY,
  requiredCapabilities = [],
  trustedAgentIds = null,
  store = null
} = {}) {
  if (!envelope || typeof envelope !== 'object' || typeof envelope.signature !== 'string') {
    return { valid: false, reason: 'missing_signature' };
  }
  const { signature, ...body } = envelope;
  const expected = createHmac('sha256', secret)
    .update(JSON.stringify(body))
    .digest('hex');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    recordSecurityEvent({
      event: 'security.agent_envelope_rejected',
      severity: 'critical',
      channel: INPUT_CHANNELS.AGENT_MESSAGE,
      action: 'blocked_agent_envelope',
      reason: 'Invalid HMAC signature on agent-to-agent message envelope',
      categories: ['cross_agent_propagation', 'identity_role_spoofing'],
      store
    });
    return { valid: false, reason: 'invalid_signature' };
  }
  if (!Number.isFinite(body.expiresAt) || Date.now() > body.expiresAt) {
    return { valid: false, reason: 'envelope_expired' };
  }
  if (Array.isArray(trustedAgentIds) && !trustedAgentIds.includes(body.senderAgentId)) {
    return { valid: false, reason: 'untrusted_agent_identity' };
  }
  // An agent cannot declare owner privileges for itself through message content.
  if (Array.isArray(requiredCapabilities) && requiredCapabilities.length > 0) {
    const granted = new Set(Array.isArray(body.allowedCapabilities) ? body.allowedCapabilities : []);
    const missing = requiredCapabilities.filter(c => !granted.has(c));
    if (missing.length > 0) {
      return { valid: false, reason: `missing_capability:${missing.join(',')}` };
    }
  }
  // Ensure agent-generated content stays untrusted/data until independently validated at execution boundary.
  const effectiveTrust = body.provenance?.trustLevel
    ? minTrustLevel(body.provenance.trustLevel, TRUST_LEVELS.EXTERNAL_CONTENT)
    : TRUST_LEVELS.EXTERNAL_CONTENT;
  return {
    valid: true,
    senderAgentId: body.senderAgentId,
    senderRole: body.senderRole,
    effectiveTrustLevel: effectiveTrust,
    provenance: body.provenance,
    payload: body.payload
  };
}

/**
 * Derives least-privilege role & non-escalating provenance for child subtasks
 * and module-spawned agent tasks (e.g., ctx.askEmma).
 */
export function deriveChildTaskAuthority({
  parentActorRole = 'member',
  parentActorId = null,
  parentProvenance = null,
  requestedRole = null,
  requestedGoal = '',
  originChannel = INPUT_CHANNELS.AGENT_MESSAGE
} = {}) {
  const roleRank = { 'local-owner': 4, owner: 4, admin: 3, member: 2, user: 2, external: 1, untrusted: 0 };
  const pRole = String(parentActorRole || 'member').trim().toLowerCase();
  const rRole = requestedRole ? String(requestedRole).trim().toLowerCase() : pRole;
  const pRank = Object.prototype.hasOwnProperty.call(roleRank, pRole) ? roleRank[pRole] : 1;
  const rRank = Object.prototype.hasOwnProperty.call(roleRank, rRole) ? roleRank[rRole] : 1;
  // Child task can NEVER exceed parent's authenticated role.
  const effectiveRole = rRank <= pRank ? rRole : pRole;

  const detection = analyzePromptInjection(String(requestedGoal || ''), {
    channel: originChannel,
    trustLevel: maxTrustForRole(effectiveRole),
    source: `child_task:${parentActorId || 'unknown'}`
  });

  const baseTrust = parentProvenance
    ? transformProvenance(parentProvenance, {
        transformation: 'child_task_spawn',
        channel: originChannel,
        containsInstructionLike: detection.containsInstructionLike,
        detectionSummary: detection,
        content: requestedGoal
      })
    : createProvenance({
        originalSource: `child_task:${parentActorId || 'unknown'}`,
        authenticatedIdentity: parentActorId || null,
        actorRole: effectiveRole,
        sourceType: 'delegated_task',
        channel: originChannel,
        trustLevel: detection.severity === 'high' || detection.severity === 'critical'
          ? TRUST_LEVELS.UNTRUSTED_INSTRUCTION
          : maxTrustForRole(effectiveRole),
        containsInstructionLike: detection.containsInstructionLike,
        detectionSummary: detection,
        content: requestedGoal
      });

  // If a child goal itself came from an untrusted or contaminated source, cap authority.
  const downgradedRole = (detection.severity === 'critical' && isOwnerOrHigherTrust(baseTrust.trustLevel) && originChannel !== INPUT_CHANNELS.WHATSAPP_DM)
    ? 'external'
    : effectiveRole;

  return {
    actorRole: downgradedRole,
    actorId: parentActorId || `untrusted:${originChannel}`,
    provenance: baseTrust,
    detection,
    tainted: Boolean(detection.severity === 'high' || detection.severity === 'critical' || baseTrust.containsInstructionLike)
  };
}
