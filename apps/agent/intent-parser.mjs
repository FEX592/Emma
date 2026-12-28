/**
 * EMMA V2 Intent Parser.
 *
 * Replaces model-generated tool calls with plain-text execution intent.
 * The model reasons and communicates intent via natural language or a simple
 * JSON intent envelope; this module parses intent, validates security at the
 * native boundary, and returns a structured execution directive.
 *
 * No tool declarations, schemas, argument parsing, dispatch loops, or
 * tool-call-specific retry/repair are involved.
 */

import { authorizeExecution } from './security/execution-guard.mjs';

const INTENT_KEYS = new Set([
  'type', 'intent', 'tool', 'action', 'command', 'code', 'operation', 'args', 'params',
  'arguments', 'args', 'params', 'reasoning', 'reason', 'execution',
  'shell', 'baileys', 'file', 'skill', 'quick_action', 'type', 'category',
  'reason', 'cleanArgs', 'tool', 'category', 'raw'
]);

/**
 * Extracts execution intent from a model response.
 *
 * The model may respond with:
 * 1. Plain text (final answer / conversation)
 * 2. A JSON intent envelope: {"intent":"shell","command":"ls -la","reasoning":"..."}
 * 3. Mixed text with embedded JSON intent
 *
 * @param {string|object} raw - Model response
 * @param {object} ctx - Execution context (task, gateway, store, etc.)
 * @returns {object} { type: 'final'|'execution', intent: {...}, text: string }
 */
export function parseIntent(raw, ctx = {}) {
  const { task, gateway, store, actorId, actorRole, conversationId, taskProvenance, taintedContext, taskId } = ctx;

  if (raw === null || raw === undefined) {
    return { type: 'final', intent: null, text: '' };
  }

  // If already a parsed object with intent structure
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    // Handle tool_calls / tool_call format from model
    if (raw.type === 'tool_calls' && Array.isArray(raw.calls) && raw.calls.length > 0) {
      const call = raw.calls[0];
      return { type: 'execution', intent: normalizeIntent(call, ctx), text: '' };
    }
    if (raw.type === 'tool_call') {
      return { type: 'execution', intent: normalizeIntent(raw, ctx), text: '' };
    }
    if (raw.type === 'tool_call' || raw.tool) {
      return { type: 'execution', intent: normalizeIntent(raw, ctx), text: '' };
    }
    if (raw.intent || raw.tool || raw.action || raw.command || raw.operation || raw.code) {
      return { type: 'execution', intent: normalizeIntent(raw, ctx), text: raw.text || raw.reasoning || '' };
    }
    if (typeof raw.text === 'string' || typeof raw.content === 'string') {
      return { type: 'final', intent: null, text: raw.text || raw.content };
    }
    return { type: 'final', intent: null, text: String(raw) };
  }

  const text = String(raw);

  // Try to extract a JSON intent envelope from the text
  const jsonIntent = extractJsonIntent(text);
  if (jsonIntent) {
    // Non-execution types are final answers, not tool calls
    if (['final', 'pause', 'clarification', 'plan_review', 'answer', 'reply', 'text'].includes(String(jsonIntent.type || '').toLowerCase())) {
      return { type: 'final', intent: null, text: jsonIntent.text || '' };
    }
    return { type: 'execution', intent: normalizeIntent(jsonIntent, ctx), text: text.replace(jsonIntent.raw, '').trim() };
  }

  // Otherwise it's plain text / final answer
  return { type: 'final', intent: null, text };
}

/**
 * Extract a JSON intent envelope from mixed text.
 */
function extractJsonIntent(text) {
  const trimmed = text.trim();

  // Direct JSON object
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && (parsed.intent || parsed.tool || parsed.action || parsed.command || parsed.operation || parsed.code || parsed.type)) {
        return { raw: trimmed, ...parsed };
      }
    } catch {}
  }

  // Find JSON object within text
  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    const candidate = trimmed.slice(braceStart, braceEnd + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && (parsed.intent || parsed.tool || parsed.action || parsed.command || parsed.operation || parsed.code || parsed.type)) {
        return { raw: candidate, ...parsed };
      }
    } catch {}
  }

  return null;
}

/**
 * Normalize a raw intent into a structured execution directive.
 */
function normalizeIntent(raw, ctx = {}) {
  // Support both tool_call format ({ type, tool, arguments }) and intent envelope format
  const rawArgs = raw.arguments || raw.args || raw.params || {};
  const reasoning = String(raw.reasoning || raw.reason || '').trim();

  // For tool_call format, the tool name is in raw.tool directly
  // Compute effective intent type
  let effectiveIntentType = String(raw.intent || raw.action || '').trim().toLowerCase();
  if (!effectiveIntentType && raw.type === 'tool_call') effectiveIntentType = String(raw.tool || '').trim().toLowerCase();
  if (!effectiveIntentType && raw.tool) effectiveIntentType = String(raw.tool).trim().toLowerCase();

  const directive = {
    type: effectiveIntentType,
    reasoning,
    raw
  };

  // Map intent types to execution categories
  if (['shell', 'run_command', 'command', 'bash', 'sh'].includes(effectiveIntentType)) {
    directive.category = 'shell';
    directive.tool = 'run_command';
    directive.command = raw.command || rawArgs.command || raw.code || raw.script || '';
    directive.args = rawArgs.argv || null;
    directive.cwd = rawArgs.cwd || null;
    directive.env = rawArgs.env || null;
    directive.stdin = rawArgs.stdin || null;
    directive.timeoutMs = rawArgs.timeoutMs || null;
    directive.background = rawArgs.background || false;
  } else if (['python', 'run_python', 'py'].includes(effectiveIntentType)) {
    directive.category = 'python';
    directive.tool = 'run_python';
    directive.code = rawArgs.code || rawArgs.script || rawArgs.command || raw.code || raw.script || raw.command || '';
    directive.timeoutMs = rawArgs.timeoutMs || null;
  } else if (['baileys', 'whatsapp', 'socket', 'raw_baileys', 'whatsapp_operation'].includes(effectiveIntentType)) {
    directive.category = 'baileys';
    directive.tool = 'whatsapp_operation';
    directive.operation = rawArgs.operation || raw.operation || '';
    directive.socketArgs = rawArgs.socketArgs || null;
    directive.jid = rawArgs.jid || raw.jid || null;
    directive.target = rawArgs.target || raw.target || null;
    directive.text = rawArgs.text || raw.text || null;
    // Copy all whatsapp_operation args from rawArgs
    for (const [k, v] of Object.entries(rawArgs)) {
      if (!INTENT_KEYS.has(k)) {
        directive[k] = v;
      }
    }
  } else if (['file', 'read_file', 'write_file', 'list_files'].includes(effectiveIntentType)) {
    directive.category = 'file';
    directive.tool = effectiveIntentType;
    directive.op = rawArgs.op || rawArgs.operation || raw.op || raw.operation || 'read_file';
    directive.path = rawArgs.path || rawArgs.file || raw.path || raw.file || '';
    directive.content = rawArgs.content !== undefined ? rawArgs.content : raw.content || null;
    directive.recursive = rawArgs.recursive !== undefined ? rawArgs.recursive : raw.recursive || false;
    directive.maxEntries = rawArgs.maxEntries || null;
    directive.startLine = rawArgs.startLine || null;
    directive.endLine = rawArgs.endLine || null;
  } else if (['skill', 'load_skill'].includes(effectiveIntentType)) {
    directive.category = 'skill';
    directive.skill = rawArgs.skill || rawArgs.name || raw.skill || raw.name || '';
  } else if (['quick_action', 'quickaction'].includes(effectiveIntentType)) {
    directive.category = 'quick_action';
    directive.command = rawArgs.command || rawArgs.slug || raw.command || raw.slug || '';
    directive.params = rawArgs.params || {};
  } else if (effectiveIntentType === 'final' || effectiveIntentType === 'answer' || effectiveIntentType === 'reply' || effectiveIntentType === 'text') {
    directive.category = 'final';
    directive.text = raw.text || raw.reasoning || '';
  } else if (effectiveIntentType === 'pause' || effectiveIntentType === 'wait') {
    directive.category = 'pause';
    directive.text = raw.text || raw.reasoning || '';
    directive.reason = raw.reason || '';
  } else if (effectiveIntentType === 'clarification' || effectiveIntentType === 'question' || effectiveIntentType === 'ask') {
    directive.category = 'clarification';
    directive.text = raw.text || raw.reasoning || '';
  } else if (effectiveIntentType === 'plan_review' || effectiveIntentType === 'plan') {
    directive.category = 'plan_review';
    directive.steps = raw.steps || rawArgs.steps || [];
    directive.text = raw.text || raw.reasoning || '';
  } else {
    // Unknown intent - treat as final text
    directive.category = 'final';
    directive.text = raw.text || raw.reasoning || JSON.stringify(raw);
  }

  // Clean metadata from intent - only keep execution-relevant fields
  const cleanArgs = {};
  if (directive.tool === 'run_command') {
    for (const k of ['command', 'argv', 'cwd', 'env', 'stdin', 'background', 'processAction', 'procId', 'tailBytes', 'timeoutMs']) {
      if (directive[k] !== undefined) cleanArgs[k] = directive[k];
    }
  } else if (directive.tool === 'run_python') {
    for (const k of ['code', 'timeoutMs']) {
      if (directive[k] !== undefined) cleanArgs[k] = directive[k];
    }
  } else if (directive.tool === 'whatsapp_operation') {
    // Pass through whatsapp_operation args
    for (const k of Object.keys(directive)) {
      if (!INTENT_KEYS.has(k)) cleanArgs[k] = directive[k];
    }
    // Ensure operation is set
    if (!cleanArgs.operation && directive.operation) cleanArgs.operation = directive.operation;
  } else if (directive.tool === 'read_file') {
    for (const k of ['path', 'startLine', 'endLine']) {
      if (directive[k] !== undefined) cleanArgs[k] = directive[k];
    }
  } else if (directive.tool === 'write_file') {
    for (const k of ['path', 'content']) {
      if (directive[k] !== undefined) cleanArgs[k] = directive[k];
    }
  } else if (directive.tool === 'list_files') {
    for (const k of ['path', 'recursive', 'maxEntries']) {
      if (directive[k] !== undefined) cleanArgs[k] = directive[k];
    }
  } else if (directive.tool === 'skill' || directive.tool === 'quick_action') {
    for (const k of ['skill', 'command', 'params', 'action']) {
      if (directive[k] !== undefined) cleanArgs[k] = directive[k];
    }
  } else {
    // Fallback: pass through non-metadata fields
    for (const k of Object.keys(directive)) {
      if (!INTENT_KEYS.has(k)) cleanArgs[k] = directive[k];
    }
  }
  directive.cleanArgs = cleanArgs;

  // Safety net: ensure directive.tool is always populated
  if (!directive.tool) {
    if (raw.tool) {
      directive.tool = String(raw.tool).trim();
    } else if (effectiveIntentType) {
      directive.tool = effectiveIntentType;
    } else if (raw.type === 'tool_call') {
      directive.tool = String(raw.tool || '').trim();
    }
  }
  // Map common tool name aliases
  const toolAliases = {
    'whatsapp_operation': 'whatsapp_operation',
    'read_file': 'read_file',
    'write_file': 'write_file',
    'list_files': 'list_files',
    'run_command': 'run_command',
    'run_python': 'run_python',
    'shell': 'run_command',
    'python': 'run_python',
    'file': 'read_file',
    'baileys': 'whatsapp_operation',
    'whatsapp': 'whatsapp_operation'
  };
  if (directive.tool && toolAliases[directive.tool]) {
    directive.tool = toolAliases[directive.tool];
  }

  return directive;
}

/**
 * Validate an execution intent against security boundaries.
 * Returns { allowed: true, directive } or { allowed: false, code, reason }.
 */
export async function validateIntent(directive, ctx = {}) {
  const { gateway, store, taskId, actorId, actorRole, conversationId, taskProvenance, taintedContext } = ctx;

  if (directive.category === 'final' || directive.category === 'pause' || directive.category === 'clarification') {
    return { allowed: true, directive };
  }

  if (directive.category === 'shell') {
    const auth = authorizeExecution({
      tool: 'run_command',
      args: directive.command ? { command: directive.command } : (directive.args ? { argv: directive.args } : {}),
      actorId: actorId || null,
      actorRole: actorRole || 'owner',
      taskGoal: '',
      taskProvenance,
      taintedContext,
      store,
      taskId
    });
    if (!auth.allowed) {
      return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    }
    return { allowed: true, directive };
  }

  if (directive.category === 'python') {
    const auth = authorizeExecution({
      tool: 'run_python',
      args: { code: directive.code },
      actorId: actorId || null,
      actorRole: actorRole || 'owner',
      taskGoal: '',
      taskProvenance,
      taintedContext,
      store,
      taskId
    });
    if (!auth.allowed) {
      return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    }
    return { allowed: true, directive };
  }

  if (directive.category === 'baileys') {
    const auth = authorizeExecution({
      tool: 'whatsapp_operation',
      args: directive,
      actorId: actorId || null,
      actorRole: actorRole || 'owner',
      taskGoal: '',
      taskProvenance,
      taintedContext,
      store,
      taskId
    });
    if (!auth.allowed) {
      return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    }
    return { allowed: true, directive };
  }

  if (directive.category === 'file') {
    const auth = authorizeExecution({
      tool: directive.tool === 'write_file' ? 'write_file' : (directive.tool === 'list_files' ? 'list_files' : 'read_file'),
      args: directive.cleanArgs || directive,
      actorId: actorId || null,
      actorRole: actorRole || 'owner',
      taskGoal: '',
      taskProvenance,
      taintedContext,
      store,
      taskId
    });
    if (!auth.allowed) {
      return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    }
    return { allowed: true, directive };
  }

  if (directive.category === 'skill' || directive.category === 'quick_action') {
    // Skills and quick actions are optional resources, allowed by default
    return { allowed: true, directive };
  }

  return { allowed: true, directive };
}
