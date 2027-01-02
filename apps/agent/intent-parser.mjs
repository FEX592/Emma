/**
 * EMMA V2 Intent Parser.
 *
 * Replaces model-generated tool calls with plain-text execution intent.
 * The model reasons and communicates intent via natural language or a simple
 * JSON intent envelope for raw shell (and Python via shell) and raw Baileys;
 * this module parses intent, validates security at the native boundary, and
 * returns a structured execution directive.
 *
 * No tool declarations, schemas, or tool-call API mediation are involved.
 */

import { authorizeExecution } from './security/execution-guard.mjs';

const NON_EXECUTION_TYPES = new Set([
  'final', 'pause', 'wait', 'clarification', 'question', 'ask',
  'plan_review', 'plan', 'answer', 'reply', 'text', 'no_reply', 'noreply', 'skip'
]);

const INTENT_META_KEYS = new Set([
  'type', 'intent', 'tool', 'args', 'params', 'arguments',
  'reasoning', 'reason', 'execution', 'category', 'cleanArgs', 'raw'
]);

const BAILEYS_META_KEYS = new Set([
  'type', 'intent', 'tool', 'args', 'params', 'arguments',
  'reasoning', 'execution', 'category', 'cleanArgs', 'raw'
]);

const SHELL_INTENTS = new Set(['shell', 'run_command', 'command', 'bash', 'sh']);
const PYTHON_INTENTS = new Set(['python', 'run_python', 'py']);
const BAILEYS_INTENTS = new Set(['baileys', 'whatsapp', 'socket', 'raw_baileys', 'whatsapp_operation']);
const FILE_INTENTS = new Set(['file', 'read_file', 'write_file', 'list_files']);
const SKILL_INTENTS = new Set(['skill', 'load_skill']);
const QUICK_ACTION_INTENTS = new Set(['quick_action', 'quickaction']);
const MEMORY_INTENTS = new Set(['memory', 'save_memory', 'search_memory', 'query_memory', 'memory_query', 'delete_memory', 'search_episodes', 'recall', 'remember', 'forget']);

const EXECUTABLE_CATEGORIES = new Set(['shell', 'python', 'baileys', 'file', 'skill', 'quick_action', 'memory']);

function copyDefined(target, source, keys) {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) {
      target[key] = source[key];
    }
  }
  return target;
}

function isIntentEnvelopeObject(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (typeof parsed.intent === 'string' && parsed.intent.trim()) return true;
  if (typeof parsed.command === 'string' && parsed.command.trim()) return true;
  if (Array.isArray(parsed.argv) && parsed.argv.length > 0) return true;
  if (typeof parsed.operation === 'string' && parsed.operation.trim()) return true;
  if (Array.isArray(parsed.socketArgs)) return true;
  if (typeof parsed.code === 'string' && parsed.code.trim()) return true;
  if (typeof parsed.tool === 'string' && parsed.tool.trim()) return true;
  if (typeof parsed.type === 'string' && parsed.type.trim()) {
    const t = parsed.type.trim().toLowerCase();
    if (
      NON_EXECUTION_TYPES.has(t)
      || t === 'tool_call'
      || t === 'tool_calls'
      || SHELL_INTENTS.has(t)
      || PYTHON_INTENTS.has(t)
      || BAILEYS_INTENTS.has(t)
      || MEMORY_INTENTS.has(t)
    ) {
      return true;
    }
  }
  return false;
}

function extractBalancedJsonObjects(text) {
  const results = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function repairInvalidJsonEscapes(raw) {
  let out = '';
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === '\\') {
      const next = raw[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      if ('"\\/bfnrt'.includes(next)) {
        out += ch + next;
        i += 1;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
        out += raw.slice(i, i + 6);
        i += 5;
        continue;
      }
      // Escape stray shell/regex backslashes like \(, \), \$, \| inside JSON strings
      out += '\\\\' + next;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseIntentJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(repairInvalidJsonEscapes(raw));
    } catch {
      return null;
    }
  }
}

/**
 * Extract a JSON intent envelope from plain text, fenced blocks, or mixed text.
 */
function extractJsonIntent(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;

  // 1. Direct JSON object response
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const parsed = parseIntentJson(trimmed);
    if (isIntentEnvelopeObject(parsed)) {
      return { raw: trimmed, ...parsed };
    }
  }

  // 2. Prefer fenced ```json ... ``` blocks
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    const inner = match[1].trim();
    if (!inner.startsWith('{')) continue;
    const parsed = parseIntentJson(inner);
    if (isIntentEnvelopeObject(parsed)) {
      return { raw: match[0], ...parsed };
    }
  }

  // 3. Scan balanced JSON objects in order (avoids greedy first-'{' to last-'}')
  const candidates = extractBalancedJsonObjects(trimmed);
  for (const candidate of candidates) {
    const parsed = parseIntentJson(candidate);
    if (isIntentEnvelopeObject(parsed)) {
      return { raw: candidate, ...parsed };
    }
  }

  return null;
}

function classifyNonExecutionEnvelope(obj, fallbackText = '') {
  const t = String(obj?.type || obj?.intent || '').trim().toLowerCase();
  if (t === 'no_reply' || t === 'noreply' || t === 'skip') {
    return {
      type: 'no_reply',
      intent: null,
      text: ''
    };
  }
  if (t === 'pause' || t === 'wait') {
    return {
      type: 'pause',
      intent: null,
      text: typeof obj.text === 'string' ? obj.text : String(obj.reason || fallbackText || ''),
      reason: typeof obj.reason === 'string' ? obj.reason : ''
    };
  }
  if (t === 'clarification' || t === 'question' || t === 'ask') {
    return {
      type: 'clarification',
      intent: null,
      text: typeof obj.text === 'string' ? obj.text : fallbackText
    };
  }
  const replyMeta = {};
  if (obj.delivery) replyMeta.delivery = obj.delivery;
  if (obj.speechText) replyMeta.speechText = obj.speechText;
  if (obj.emotion) replyMeta.emotion = obj.emotion;
  if (Array.isArray(obj.mentions)) replyMeta.mentions = obj.mentions;
  if (obj.mentionAll === true) replyMeta.mentionAll = true;
  if (obj.noMention === true) replyMeta.noMention = true;
  const rawQuote = obj.quotedMessageId !== undefined
    ? obj.quotedMessageId
    : (obj.replyTo !== undefined ? obj.replyTo : (obj.reply_to !== undefined ? obj.reply_to : obj.quoted));
  if (obj.noQuote === true || obj.quote === false || rawQuote === false || rawQuote === null || (typeof rawQuote === 'string' && rawQuote.trim().toLowerCase() === 'none')) {
    replyMeta.noQuote = true;
    replyMeta.quotedMessageId = null;
  } else if (typeof rawQuote === 'string' && rawQuote.trim()) {
    replyMeta.quotedMessageId = rawQuote.trim();
  }
  return {
    type: 'final',
    intent: null,
    text: typeof obj.text === 'string'
      ? obj.text
      : (typeof obj.content === 'string'
        ? obj.content
        : (typeof obj.message === 'string'
          ? obj.message
          : (typeof obj.answer === 'string' ? obj.answer : fallbackText))),
    ...(Object.keys(replyMeta).length ? { replyOptions: replyMeta } : {})
  };
}

/**
 * Extracts execution intent from a model response.
 *
 * Accepts:
 * 1. Plain text (final answer / conversation)
 * 2. Provider wrapper object { text: "..." } or { content: "..." }
 * 3. A JSON intent envelope: {"intent":"shell","command":"ls -la","reasoning":"..."}
 *    or {"intent":"baileys","operation":"raw_query","socketArgs":[...]}
 * 4. Mixed text with an embedded JSON intent envelope
 *
 * @param {string|object} raw - Model response
 * @param {object} ctx - Execution context (task, gateway, store, etc.)
 * @returns {object} { type: 'final'|'no_reply'|'pause'|'clarification'|'execution', intent: {...}|null, text: string, replyOptions?: object }
 */
export function parseIntent(raw, ctx = {}) {
  if (raw === null || raw === undefined) {
    return { type: 'final', intent: null, text: '' };
  }

  // If already a parsed object
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    // Handle legacy envelope shapes if emitted unexpectedly
    if (raw.type === 'tool_calls' && Array.isArray(raw.calls) && raw.calls.length > 0) {
      const normalized = normalizeIntent(raw.calls[0], ctx);
      if (EXECUTABLE_CATEGORIES.has(normalized.category)) {
        return { type: 'execution', intent: normalized, text: '' };
      }
      return classifyNonExecutionEnvelope(raw.calls[0], '');
    }
    if (raw.type && NON_EXECUTION_TYPES.has(String(raw.type).trim().toLowerCase())) {
      return classifyNonExecutionEnvelope(raw, '');
    }
    if (isIntentEnvelopeObject(raw)) {
      const normalized = normalizeIntent(raw, ctx);
      if (EXECUTABLE_CATEGORIES.has(normalized.category)) {
        return { type: 'execution', intent: normalized, text: raw.text || raw.reasoning || '' };
      }
      return classifyNonExecutionEnvelope(raw, typeof raw.text === 'string' ? raw.text : '');
    }
    // Unwrap ModelProvider response envelope { text: "..." } / { content: "..." }
    // and run full JSON intent extraction on its text!
    if (typeof raw.text === 'string') {
      return parseIntent(raw.text, ctx);
    }
    if (typeof raw.content === 'string') {
      return parseIntent(raw.content, ctx);
    }
    return { type: 'final', intent: null, text: String(raw) };
  }

  const text = String(raw);

  // Try to extract a JSON intent envelope from the text
  const jsonIntent = extractJsonIntent(text);
  if (jsonIntent) {
    const rawType = String(jsonIntent.type || '').trim().toLowerCase();
    const rawIntent = String(jsonIntent.intent || '').trim().toLowerCase();
    if (NON_EXECUTION_TYPES.has(rawType) || NON_EXECUTION_TYPES.has(rawIntent)) {
      return classifyNonExecutionEnvelope(jsonIntent, '');
    }
    const normalized = normalizeIntent(jsonIntent, ctx);
    if (EXECUTABLE_CATEGORIES.has(normalized.category)) {
      return {
        type: 'execution',
        intent: normalized,
        text: text.replace(jsonIntent.raw, '').trim()
      };
    }
    return classifyNonExecutionEnvelope(jsonIntent, text.replace(jsonIntent.raw, '').trim() || text);
  }

  // Detect malformed/truncated JSON intent envelopes so broken JSON is sent back to the model as a parse error
  // rather than terminating the task and sending raw JSON syntax to the user.
  const trimmed = text.trim();
  const looksLikeIntentAttempt = (
    (trimmed.startsWith('{') && /"(?:intent|tool|operation|command|code|socketArgs|type)"\s*:/.test(trimmed))
    || /```(?:json)\s*\{[\s\S]*"(?:intent|tool|operation|command|code|socketArgs|type)"\s*:/i.test(trimmed)
    || /\{\s*"(?:intent|tool)"\s*:\s*"(?:shell|run_command|command|bash|sh|python|run_python|py|baileys|whatsapp|socket|raw_baileys|whatsapp_operation|file|read_file|write_file|list_files|skill|load_skill|quick_action|quickaction|memory|save_memory|search_memory|query_memory|memory_query|delete_memory|search_episodes)"/i.test(trimmed)
  );
  if (looksLikeIntentAttempt) {
    return {
      type: 'parse_error',
      intent: null,
      text: '',
      errorCode: 'INTENT_JSON_PARSE_ERROR',
      errorMessage: 'Malformed or truncated JSON intent envelope could not be parsed. Fix escaping/quotes/braces and output a single valid JSON envelope or a plain-text reply.',
      rawPreview: trimmed.slice(0, 320)
    };
  }

  // Otherwise it's plain text / final answer
  return { type: 'final', intent: null, text };
}

/**
 * Normalize a raw intent into a structured execution directive.
 */
function normalizeIntent(raw) {
  const rawArgs = (raw.arguments && typeof raw.arguments === 'object' && !Array.isArray(raw.arguments))
    ? raw.arguments
    : (raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args))
      ? raw.args
      : (raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params))
        ? raw.params
        : {};
  const reasoning = String(raw.reasoning || raw.reason || '').trim();

  // Compute effective intent type (also infer implicit shell/baileys/python envelopes)
  let effectiveIntentType = String(raw.intent || '').trim().toLowerCase();
  if (!effectiveIntentType && raw.type && raw.type !== 'tool_call') {
    const lowerType = String(raw.type).trim().toLowerCase();
    if (
      SHELL_INTENTS.has(lowerType)
      || PYTHON_INTENTS.has(lowerType)
      || BAILEYS_INTENTS.has(lowerType)
      || FILE_INTENTS.has(lowerType)
      || SKILL_INTENTS.has(lowerType)
      || QUICK_ACTION_INTENTS.has(lowerType)
      || MEMORY_INTENTS.has(lowerType)
      || NON_EXECUTION_TYPES.has(lowerType)
    ) {
      effectiveIntentType = lowerType;
    }
  }
  if (!effectiveIntentType && raw.tool) effectiveIntentType = String(raw.tool).trim().toLowerCase();
  if (!effectiveIntentType && (raw.command !== undefined || rawArgs.command !== undefined || Array.isArray(raw.argv) || Array.isArray(rawArgs.argv))) {
    effectiveIntentType = 'shell';
  }
  if (!effectiveIntentType && (raw.operation !== undefined || rawArgs.operation !== undefined || Array.isArray(raw.socketArgs) || Array.isArray(rawArgs.socketArgs))) {
    effectiveIntentType = 'baileys';
  }
  if (!effectiveIntentType && (raw.code !== undefined || rawArgs.code !== undefined)) {
    const snippet = String(rawArgs.code ?? raw.code ?? '');
    if (/\b(?:sock|helpers|baileys)\s*(?:\?\.|[.[]\s*['"`]?)/.test(snippet) || /@(?:g\.us|s\.whatsapp\.net|newsletter|lid|broadcast)\b/i.test(snippet)) {
      effectiveIntentType = 'baileys';
    } else {
      effectiveIntentType = 'python';
    }
  }
  if (!effectiveIntentType && typeof raw.action === 'string') {
    effectiveIntentType = raw.action.trim().toLowerCase();
  }

  const directive = {
    type: effectiveIntentType,
    reasoning,
    raw
  };

  if (SHELL_INTENTS.has(effectiveIntentType)) {
    directive.category = 'shell';
    directive.tool = 'run_command';
    const argv = Array.isArray(rawArgs.argv) ? rawArgs.argv : (Array.isArray(raw.argv) ? raw.argv : null);
    const command = raw.command ?? rawArgs.command ?? raw.cmd ?? rawArgs.cmd ?? raw.script ?? rawArgs.script ?? raw.code ?? rawArgs.code ?? '';
    if (argv && argv.length > 0) directive.argv = argv.map(String);
    if (typeof command === 'string' && command.trim()) directive.command = command;
    copyDefined(directive, raw, ['cwd', 'env', 'stdin', 'timeoutMs', 'background', 'processAction', 'procId', 'tailBytes']);
    copyDefined(directive, rawArgs, ['cwd', 'env', 'stdin', 'timeoutMs', 'background', 'processAction', 'procId', 'tailBytes']);
  } else if (PYTHON_INTENTS.has(effectiveIntentType)) {
    directive.category = 'python';
    directive.tool = 'run_python';
    directive.code = rawArgs.code ?? rawArgs.script ?? rawArgs.command ?? raw.code ?? raw.script ?? raw.command ?? '';
    copyDefined(directive, raw, ['cwd', 'env', 'stdin', 'timeoutMs', 'background']);
    copyDefined(directive, rawArgs, ['cwd', 'env', 'stdin', 'timeoutMs', 'background']);
  } else if (BAILEYS_INTENTS.has(effectiveIntentType)) {
    directive.category = 'baileys';
    directive.tool = 'whatsapp_operation';
    const operation = rawArgs.operation ?? raw.operation ?? '';
    const rawCode = rawArgs.code ?? raw.code ?? rawArgs.script ?? raw.script ?? rawArgs.js ?? raw.js ?? rawArgs.javascript ?? raw.javascript;
    if (operation) directive.operation = String(operation).trim();
    else if (typeof rawCode === 'string' && rawCode.trim()) directive.operation = 'baileys_exec';
    if (directive.operation === 'baileys_exec' && typeof rawCode === 'string' && rawCode.trim() && directive.code === undefined) {
      directive.code = rawCode;
    }
    const socketArgs = rawArgs.socketArgs !== undefined ? rawArgs.socketArgs : raw.socketArgs;
    if (socketArgs !== undefined) directive.socketArgs = socketArgs;
    // Copy all Baileys operation args (including action and reason, which Baileys ops rely on!)
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'reason') continue; // top-level reason is usually intent metadata unless inside args
      if (!BAILEYS_META_KEYS.has(k) && v !== undefined && v !== null) {
        directive[k] = v;
      }
    }
    for (const [k, v] of Object.entries(rawArgs)) {
      if (!BAILEYS_META_KEYS.has(k) && v !== undefined && v !== null) {
        directive[k] = v;
      }
    }
  } else if (FILE_INTENTS.has(effectiveIntentType)) {
    directive.category = 'file';
    directive.tool = effectiveIntentType === 'file'
      ? String(rawArgs.op || rawArgs.operation || raw.op || raw.operation || 'read_file').trim().toLowerCase()
      : effectiveIntentType;
    directive.op = directive.tool;
    directive.path = rawArgs.path ?? rawArgs.file ?? raw.path ?? raw.file ?? '';
    copyDefined(directive, raw, ['content', 'recursive', 'maxEntries', 'startLine', 'endLine']);
    copyDefined(directive, rawArgs, ['content', 'recursive', 'maxEntries', 'startLine', 'endLine']);
  } else if (SKILL_INTENTS.has(effectiveIntentType)) {
    directive.category = 'skill';
    directive.tool = 'load_skill';
    directive.skill = rawArgs.skill ?? rawArgs.name ?? raw.skill ?? raw.name ?? '';
  } else if (QUICK_ACTION_INTENTS.has(effectiveIntentType)) {
    directive.category = 'quick_action';
    directive.tool = 'quick_action';
    directive.command = rawArgs.command ?? rawArgs.slug ?? raw.command ?? raw.slug ?? '';
    directive.params = (rawArgs.params && typeof rawArgs.params === 'object') ? rawArgs.params : (raw.params && typeof raw.params === 'object' ? raw.params : {});
  } else if (MEMORY_INTENTS.has(effectiveIntentType)) {
    directive.category = 'memory';
    const rawAction = String(rawArgs.action ?? raw.action ?? rawArgs.op ?? raw.op ?? '').trim().toLowerCase();
    if (effectiveIntentType === 'save_memory' || effectiveIntentType === 'remember' || ['save', 'set', 'write', 'store', 'remember', 'upsert'].includes(rawAction)) {
      directive.tool = 'save_memory';
      copyDefined(directive, raw, ['key', 'content', 'value', 'text', 'kind', 'scope', 'importance', 'pinned']);
      copyDefined(directive, rawArgs, ['key', 'content', 'value', 'text', 'kind', 'scope', 'importance', 'pinned']);
    } else if (effectiveIntentType === 'delete_memory' || effectiveIntentType === 'forget' || ['delete', 'remove', 'forget', 'del'].includes(rawAction)) {
      directive.tool = 'delete_memory';
      copyDefined(directive, raw, ['key', 'scope']);
      copyDefined(directive, rawArgs, ['key', 'scope']);
    } else if (effectiveIntentType === 'search_episodes' || ['episodes', 'episode', 'history', 'past'].includes(rawAction)) {
      directive.tool = 'search_episodes';
      copyDefined(directive, raw, ['query', 'keywords', 'scope', 'limit']);
      copyDefined(directive, rawArgs, ['query', 'keywords', 'scope', 'limit']);
    } else if (
      effectiveIntentType === 'query_memory'
      || effectiveIntentType === 'memory_query'
      || ['query', 'query_memory', 'memory_query', 'pick', 'select', 'lookup', 'db', 'database'].includes(rawAction)
    ) {
      directive.tool = 'query_memory';
      copyDefined(directive, raw, ['query', 'request', 'keywords', 'scope', 'kind', 'about', 'limit', 'candidateLimit', 'includeMessages', 'includeEpisodes', 'includeLessons', 'modelSelect']);
      copyDefined(directive, rawArgs, ['query', 'request', 'keywords', 'scope', 'kind', 'about', 'limit', 'candidateLimit', 'includeMessages', 'includeEpisodes', 'includeLessons', 'modelSelect']);
    } else {
      directive.tool = 'search_memory';
      copyDefined(directive, raw, ['query', 'keywords', 'scope', 'kind', 'about', 'limit', 'includeMessages', 'includeEpisodes', 'includeTriggers']);
      copyDefined(directive, rawArgs, ['query', 'keywords', 'scope', 'kind', 'about', 'limit', 'includeMessages', 'includeEpisodes', 'includeTriggers']);
    }
  } else if (['final', 'answer', 'reply', 'text', 'no_reply', 'noreply', 'skip'].includes(effectiveIntentType)) {
    directive.category = 'final';
    directive.text = raw.text || raw.reasoning || '';
  } else if (effectiveIntentType === 'pause' || effectiveIntentType === 'wait') {
    directive.category = 'pause';
    directive.text = raw.text || raw.reasoning || '';
    directive.reason = raw.reason || '';
  } else if (['clarification', 'question', 'ask'].includes(effectiveIntentType)) {
    directive.category = 'clarification';
    directive.text = raw.text || raw.reasoning || '';
  } else if (effectiveIntentType === 'plan_review' || effectiveIntentType === 'plan') {
    directive.category = 'plan_review';
    directive.steps = raw.steps || rawArgs.steps || [];
    directive.text = raw.text || raw.reasoning || '';
  } else {
    directive.category = 'final';
    directive.text = raw.text || raw.reasoning || '';
  }

  // Build cleanArgs without null/undefined metadata fields
  const cleanArgs = {};
  if (directive.tool === 'run_command') {
    copyDefined(cleanArgs, directive, ['command', 'argv', 'cwd', 'env', 'stdin', 'background', 'processAction', 'procId', 'tailBytes', 'timeoutMs']);
  } else if (directive.tool === 'run_python') {
    copyDefined(cleanArgs, directive, ['code', 'cwd', 'env', 'stdin', 'background', 'timeoutMs']);
  } else if (directive.tool === 'whatsapp_operation') {
    for (const [k, v] of Object.entries(directive)) {
      if (!BAILEYS_META_KEYS.has(k) && v !== undefined && v !== null) {
        cleanArgs[k] = v;
      }
    }
    if (directive.operation) cleanArgs.operation = directive.operation;
  } else if (directive.category === 'file') {
    copyDefined(cleanArgs, directive, ['op', 'path', 'content', 'recursive', 'maxEntries', 'startLine', 'endLine']);
  } else if (directive.tool === 'load_skill') {
    copyDefined(cleanArgs, directive, ['skill']);
  } else if (directive.tool === 'quick_action') {
    copyDefined(cleanArgs, directive, ['command', 'params']);
  } else if (directive.category === 'memory') {
    if (directive.tool === 'save_memory') {
      copyDefined(cleanArgs, directive, ['key', 'content', 'value', 'text', 'kind', 'scope', 'importance', 'pinned']);
    } else if (directive.tool === 'delete_memory') {
      copyDefined(cleanArgs, directive, ['key', 'scope']);
    } else if (directive.tool === 'search_episodes') {
      copyDefined(cleanArgs, directive, ['query', 'keywords', 'scope', 'limit']);
    } else if (directive.tool === 'query_memory') {
      copyDefined(cleanArgs, directive, ['query', 'request', 'keywords', 'scope', 'kind', 'about', 'limit', 'candidateLimit', 'includeMessages', 'includeEpisodes', 'includeLessons', 'modelSelect']);
    } else {
      copyDefined(cleanArgs, directive, ['query', 'keywords', 'scope', 'kind', 'about', 'limit', 'includeMessages', 'includeEpisodes', 'includeTriggers']);
    }
  }
  directive.cleanArgs = cleanArgs;

  return directive;
}

/**
 * Validate an execution intent against security boundaries.
 * Fails closed when actorRole is missing for privileged operations.
 * Returns { allowed: true, directive } or { allowed: false, code, reason }.
 */
export async function validateIntent(directive, ctx = {}) {
  const {
    store, taskId, actorId, actorRole, taskGoal, taskProvenance, taintedContext,
    conversationId, groupJid, participants, gateway, isGroupAdmin, ownerPermitted,
    identityResolution, senderIdentity
  } = ctx;

  if (!directive || ['final', 'pause', 'clarification', 'plan_review'].includes(directive.category)) {
    return { allowed: true, directive };
  }

  const effectiveRole = actorRole ? String(actorRole).trim() : null;
  const authBase = {
    actorId: actorId || null,
    actorRole: effectiveRole,
    taskGoal: taskGoal || '',
    taskProvenance,
    taintedContext,
    store,
    taskId,
    conversationId: conversationId || null,
    groupJid: groupJid || null,
    participants: Array.isArray(participants) ? participants : [],
    gateway: gateway || null,
    isGroupAdmin: typeof isGroupAdmin === 'boolean' ? isGroupAdmin : null,
    ownerPermitted: Boolean(ownerPermitted),
    identityResolution: identityResolution || senderIdentity || null
  };

  if (directive.category === 'shell') {
    const auth = authorizeExecution({ tool: 'run_command', args: directive.cleanArgs || {}, ...authBase });
    if (!auth.allowed) return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    return { allowed: true, directive };
  }

  if (directive.category === 'python') {
    const auth = authorizeExecution({ tool: 'run_python', args: directive.cleanArgs || { code: directive.code }, ...authBase });
    if (!auth.allowed) return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    return { allowed: true, directive };
  }

  if (directive.category === 'baileys') {
    const auth = authorizeExecution({ tool: 'whatsapp_operation', args: directive.cleanArgs || directive, ...authBase });
    if (!auth.allowed) return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    return { allowed: true, directive };
  }

  if (directive.category === 'file') {
    const op = directive.op || directive.tool || 'read_file';
    const auth = authorizeExecution({
      tool: op === 'write_file' ? 'write_file' : (op === 'list_files' ? 'list_files' : 'read_file'),
      args: directive.cleanArgs || directive,
      ...authBase
    });
    if (!auth.allowed) return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    return { allowed: true, directive };
  }

  if (directive.category === 'memory') {
    const auth = authorizeExecution({
      tool: directive.tool || 'search_memory',
      args: directive.cleanArgs || {},
      ...authBase
    });
    if (!auth.allowed) return { allowed: false, code: auth.code || 'ACCESS_DENIED', reason: auth.reason };
    return { allowed: true, directive };
  }

  return { allowed: true, directive };
}
