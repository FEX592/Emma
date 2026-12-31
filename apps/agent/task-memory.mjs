import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename } from 'node:path';

export const TASK_MEMORY_VERSION = 1;
export const MAX_PROCESS_LOG_ENTRIES = 80;
export const MAX_TASK_ERRORS = 25;
export const MAX_FILES_READ = 30;
export const MAX_FILES_MODIFIED = 25;
export const MAX_TASK_MEMORY_NOTES = 30;
export const MAX_TASK_MEMORY_FACTS = 25;
export const MAX_TOOL_CACHE_ENTRIES = 24;
export const MAX_CACHED_RESULT_CHARS = 24_000;

const CACHEABLE_WHATSAPP_LOOKUP_OPS = new Set([
  'group_metadata',
  'group_info',
  'contact_lookup',
  'resolve_jid',
  'find_group',
  'list_groups'
]);

const MUTATING_WHATSAPP_CACHE_BREAKERS = new Set([
  'group_update',
  'group_participants',
  'contact_action'
]);

const CACHEABLE_DIAGNOSE_SCOPES = new Set([
  'capabilities',
  'system'
]);

const READ_ONLY_SHELL_BINARIES = new Set([
  'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'find', 'fd', 'wc', 'pwd', 'which', 'whereis', 'type', 'file',
  'stat', 'uname', 'whoami', 'id', 'date', 'df', 'du', 'free', 'uptime',
  'ps', 'env', 'printenv', 'readlink', 'realpath', 'basename', 'dirname'
]);

function safeText(value, maxLen = 400, redactFn = null) {
  let clean = String(value ?? '').replace(/\r/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (typeof redactFn === 'function') clean = String(redactFn(clean));
  return clean.slice(0, maxLen);
}

function safeExcerpt(value, maxLen = 360, redactFn = null) {
  let clean = String(value ?? '').trim();
  if (!clean) return '';
  if (typeof redactFn === 'function') clean = String(redactFn(clean));
  return clean.replace(/\s+/g, ' ').slice(0, maxLen);
}

function cloneJsonSafe(value, redactFn = null, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return typeof redactFn === 'function' ? String(redactFn(value)) : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 200).map(item => cloneJsonSafe(item, redactFn, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function') continue;
      out[k] = cloneJsonSafe(v, redactFn, depth + 1);
    }
    return out;
  }
  return String(value);
}

function hashValue(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function normalizePathHint(rawPath = '') {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function pathsPotentiallyMatch(a, b) {
  const normA = normalizePathHint(a);
  const normB = normalizePathHint(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.endsWith(`/${normB}`) || normB.endsWith(`/${normA}`)) return true;
  return false;
}

function isClearlyReadOnlyCommand(args = {}) {
  const procAction = String(args?.processAction || 'run').trim().toLowerCase();
  if (procAction === 'ps' || procAction === 'logs') return true;
  const cmdStr = Array.isArray(args?.argv) && args.argv.length > 0
    ? args.argv.join(' ')
    : String(args?.command || '').trim();
  if (!cmdStr) return false;
  // Pipelines, redirection, subshells, chaining, or inline scripts may write files.
  if (/[><;`$&|]/.test(cmdStr)) return false;
  const parts = cmdStr.trim().split(/\s+/);
  const bin = basename(parts[0] || '').toLowerCase();
  if (READ_ONLY_SHELL_BINARIES.has(bin)) return true;
  if (bin === 'git') {
    const sub = String(parts[1] || '').toLowerCase();
    return ['status', 'log', 'diff', 'show', 'branch', 'tag', 'rev-parse', 'remote', 'describe', 'ls-files'].includes(sub);
  }
  return false;
}

export function createEmptyTaskMemory({ now = new Date().toISOString() } = {}) {
  return {
    version: TASK_MEMORY_VERSION,
    updatedAt: now,
    processLog: [],
    errors: [],
    filesRead: [],
    filesModified: [],
    notes: [],
    facts: {},
    toolCache: [],
    stats: {
      toolCalls: 0,
      cacheHits: 0,
      cacheMisses: 0,
      errorCount: 0,
      unresolvedErrors: 0,
      filesReadCount: 0,
      filesModifiedCount: 0,
      notesCount: 0
    }
  };
}

function recomputeStats(mem) {
  const unresolvedErrors = mem.errors.filter(item => item && !item.resolved).length;
  mem.stats = {
    toolCalls: Math.max(0, Number(mem.stats?.toolCalls) || mem.processLog.length),
    cacheHits: Math.max(0, Number(mem.stats?.cacheHits) || 0),
    cacheMisses: Math.max(0, Number(mem.stats?.cacheMisses) || 0),
    errorCount: mem.errors.length,
    unresolvedErrors,
    filesReadCount: mem.filesRead.length,
    filesModifiedCount: mem.filesModified.length,
    notesCount: mem.notes.length
  };
  return mem;
}

export function normalizeTaskMemory(raw, { now = new Date().toISOString(), redactFn = null } = {}) {
  const base = createEmptyTaskMemory({ now });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const processLog = Array.isArray(raw.processLog)
    ? raw.processLog
        .filter(item => item && typeof item === 'object' && item.tool)
        .slice(-MAX_PROCESS_LOG_ENTRIES)
        .map((item, idx) => ({
          seq: Number.isFinite(Number(item.seq)) && Number(item.seq) > 0 ? Math.floor(Number(item.seq)) : idx + 1,
          step: Number.isFinite(Number(item.step)) ? Math.max(0, Math.floor(Number(item.step))) : 0,
          stepId: item.stepId ? safeText(item.stepId, 64, redactFn) : null,
          at: item.at ? String(item.at).slice(0, 64) : now,
          tool: safeText(item.tool, 64),
          target: safeText(item.target, 180, redactFn),
          status: ['ok', 'error', 'nonzero', 'blocked', 'cached'].includes(item.status) ? item.status : 'ok',
          durationMs: Number.isFinite(Number(item.durationMs)) ? Math.max(0, Math.round(Number(item.durationMs))) : null,
          cached: Boolean(item.cached),
          summary: safeText(item.summary, 240, redactFn),
          ...(item.errorCode ? { errorCode: safeText(item.errorCode, 64) } : {}),
          ...(item.errorMessage ? { errorMessage: safeText(item.errorMessage, 240, redactFn) } : {})
        }))
    : [];

  const errors = Array.isArray(raw.errors)
    ? raw.errors
        .filter(item => item && typeof item === 'object' && (item.message || item.errorCode))
        .slice(-MAX_TASK_ERRORS)
        .map(item => ({
          id: safeText(item.id || hashValue(`${item.tool}:${item.target}:${item.errorCode}:${item.message}`), 32),
          tool: safeText(item.tool || 'unknown', 64),
          target: safeText(item.target || '', 160, redactFn),
          errorCode: safeText(item.errorCode || 'ERROR', 64),
          message: safeText(item.message || '', 300, redactFn),
          step: Number.isFinite(Number(item.step)) ? Math.max(0, Math.floor(Number(item.step))) : 0,
          count: Math.max(1, Math.floor(Number(item.count) || 1)),
          firstAt: item.firstAt ? String(item.firstAt).slice(0, 64) : now,
          lastAt: item.lastAt ? String(item.lastAt).slice(0, 64) : now,
          resolved: Boolean(item.resolved),
          resolvedAt: item.resolvedAt ? String(item.resolvedAt).slice(0, 64) : null,
          resolution: item.resolution ? safeText(item.resolution, 200, redactFn) : null
        }))
    : [];

  const filesRead = Array.isArray(raw.filesRead)
    ? raw.filesRead
        .filter(item => item && typeof item === 'object' && item.path)
        .slice(-MAX_FILES_READ)
        .map(item => ({
          path: safeText(item.path, 220, redactFn),
          startLine: Number.isInteger(item.startLine) ? item.startLine : null,
          endLine: Number.isInteger(item.endLine) ? item.endLine : null,
          totalLines: Number.isInteger(item.totalLines) ? item.totalLines : null,
          bytes: Number.isFinite(Number(item.bytes)) ? Math.max(0, Math.floor(Number(item.bytes))) : null,
          mtimeMs: Number.isFinite(Number(item.mtimeMs)) ? Number(item.mtimeMs) : null,
          contentHash: item.contentHash ? safeText(item.contentHash, 32) : null,
          excerpt: safeExcerpt(item.excerpt || '', 360, redactFn),
          step: Number.isFinite(Number(item.step)) ? Math.max(0, Math.floor(Number(item.step))) : 0,
          readCount: Math.max(1, Math.floor(Number(item.readCount) || 1)),
          firstReadAt: item.firstReadAt ? String(item.firstReadAt).slice(0, 64) : now,
          lastReadAt: item.lastReadAt ? String(item.lastReadAt).slice(0, 64) : now,
          stale: Boolean(item.stale)
        }))
    : [];

  const filesModified = Array.isArray(raw.filesModified)
    ? raw.filesModified
        .filter(item => item && typeof item === 'object' && item.path)
        .slice(-MAX_FILES_MODIFIED)
        .map(item => ({
          path: safeText(item.path, 220, redactFn),
          action: safeText(item.action || 'write', 32),
          bytes: Number.isFinite(Number(item.bytes)) ? Math.max(0, Math.floor(Number(item.bytes))) : null,
          contentHash: item.contentHash ? safeText(item.contentHash, 32) : null,
          step: Number.isFinite(Number(item.step)) ? Math.max(0, Math.floor(Number(item.step))) : 0,
          editCount: Math.max(1, Math.floor(Number(item.editCount) || 1)),
          firstModifiedAt: item.firstModifiedAt ? String(item.firstModifiedAt).slice(0, 64) : now,
          lastModifiedAt: item.lastModifiedAt ? String(item.lastModifiedAt).slice(0, 64) : now
        }))
    : [];

  const notes = Array.isArray(raw.notes)
    ? raw.notes
        .filter(item => item && typeof item === 'object' && item.text)
        .slice(-MAX_TASK_MEMORY_NOTES)
        .map(item => ({
          id: safeText(item.id || hashValue(`${item.key || ''}:${item.text}:${item.at || ''}`), 32),
          key: item.key ? safeText(item.key, 80, redactFn) : null,
          category: ['note', 'finding', 'decision', 'blocker', 'fact', 'step_evidence'].includes(item.category) ? item.category : 'note',
          text: safeText(item.text, 500, redactFn),
          stepId: item.stepId ? safeText(item.stepId, 64) : null,
          by: safeText(item.by || 'agent', 80),
          step: Number.isFinite(Number(item.step)) ? Math.max(0, Math.floor(Number(item.step))) : null,
          at: item.at ? String(item.at).slice(0, 64) : now
        }))
    : [];

  const facts = {};
  if (raw.facts && typeof raw.facts === 'object' && !Array.isArray(raw.facts)) {
    for (const [k, v] of Object.entries(raw.facts).slice(0, MAX_TASK_MEMORY_FACTS)) {
      const cleanKey = safeText(k, 80, redactFn);
      if (!cleanKey) continue;
      const valText = typeof v === 'object' && v !== null ? safeText(v.value ?? '', 300, redactFn) : safeText(v, 300, redactFn);
      if (!valText) continue;
      facts[cleanKey] = {
        value: valText,
        source: typeof v === 'object' && v?.source ? safeText(v.source, 64) : 'agent',
        updatedAt: typeof v === 'object' && v?.updatedAt ? String(v.updatedAt).slice(0, 64) : now
      };
    }
  }

  const toolCache = Array.isArray(raw.toolCache)
    ? raw.toolCache
        .filter(item => item && typeof item === 'object' && item.cacheKey && item.result && typeof item.result === 'object')
        .slice(-MAX_TOOL_CACHE_ENTRIES)
        .map(item => ({
          cacheKey: String(item.cacheKey).slice(0, 260),
          kind: safeText(item.kind || item.tool || 'other', 40),
          tool: safeText(item.tool || '', 64),
          target: safeText(item.target || '', 180, redactFn),
          step: Number.isFinite(Number(item.step)) ? Math.max(0, Math.floor(Number(item.step))) : 0,
          cachedAt: item.cachedAt ? String(item.cachedAt).slice(0, 64) : now,
          lastUsedAt: item.lastUsedAt ? String(item.lastUsedAt).slice(0, 64) : now,
          ttlMs: Number.isFinite(Number(item.ttlMs)) && Number(item.ttlMs) > 0 ? Math.floor(Number(item.ttlMs)) : 120_000,
          hitCount: Math.max(0, Math.floor(Number(item.hitCount) || 0)),
          invalidated: Boolean(item.invalidated),
          ...(item.invalidationReason ? { invalidationReason: safeText(item.invalidationReason, 80) } : {}),
          stat: item.stat && typeof item.stat === 'object' && item.stat.resolvedPath
            ? {
                resolvedPath: String(item.stat.resolvedPath).slice(0, 320),
                mtimeMs: Number(item.stat.mtimeMs) || 0,
                size: Number(item.stat.size) || 0
              }
            : null,
          result: cloneJsonSafe(item.result, redactFn)
        }))
    : [];

  const normalized = {
    version: TASK_MEMORY_VERSION,
    updatedAt: raw.updatedAt ? String(raw.updatedAt).slice(0, 64) : now,
    processLog,
    errors,
    filesRead,
    filesModified,
    notes,
    facts,
    toolCache,
    stats: {
      toolCalls: Math.max(0, Number(raw.stats?.toolCalls) || processLog.length),
      cacheHits: Math.max(0, Number(raw.stats?.cacheHits) || 0),
      cacheMisses: Math.max(0, Number(raw.stats?.cacheMisses) || 0),
      errorCount: errors.length,
      unresolvedErrors: 0,
      filesReadCount: filesRead.length,
      filesModifiedCount: filesModified.length,
      notesCount: notes.length
    }
  };
  return recomputeStats(normalized);
}

export function describeToolTarget(toolName, args = {}) {
  const tool = String(toolName || '').trim();
  const obj = args && typeof args === 'object' ? args : {};
  if (tool === 'read_file') {
    const p = normalizePathHint(obj.path || obj.file_path || obj.filePath || obj.target || '');
    if (!p) return '';
    if (obj.startLine !== undefined || obj.endLine !== undefined) {
      return `${p}:${obj.startLine ?? 1}${obj.endLine !== undefined ? `-${obj.endLine}` : ''}`;
    }
    return p;
  }
  if (tool === 'write_file' || tool === 'list_files') {
    return normalizePathHint(obj.path || obj.file_path || obj.filePath || obj.target || (tool === 'list_files' ? '.' : ''));
  }
  if (tool === 'load_skill') return safeText(obj.name || obj.path || '', 140);
  if (tool === 'run_command') {
    if (obj.processAction && obj.processAction !== 'run') {
      return `${obj.processAction}${obj.procId ? ` ${obj.procId}` : ''}`;
    }
    const rawCmd = Array.isArray(obj.argv) && obj.argv.length > 0 ? obj.argv.join(' ') : (obj.command || obj.cmd || '');
    return safeText(rawCmd, 140);
  }
  if (tool === 'run_python') return safeText(obj.code || obj.script || '', 120);
  if (tool === 'whatsapp_operation') {
    return [obj.operation, obj.jid || obj.chatId || obj.target || obj.groupAction || obj.participantAction].filter(Boolean).join(' ').slice(0, 140);
  }
  if (tool === 'manage_tasks') {
    return [obj.action, obj.stepId || obj.todoId || obj.taskId || obj.key || obj.title].filter(Boolean).join(' ').slice(0, 120);
  }
  if (tool === 'diagnose') return [obj.scope, obj.ref || obj.query].filter(Boolean).join(' ').slice(0, 120);
  if (tool === 'repair') return safeText(obj.action || '', 80);
  if (tool === 'quick_action') return [obj.action, obj.command || obj.slug || obj.name || obj.query].filter(Boolean).join(' ').slice(0, 120);
  if (tool === 'search_memory' || tool === 'search_episodes') return [obj.scope || 'actor', obj.query || (Array.isArray(obj.keywords) ? obj.keywords.join(',') : '')].filter(Boolean).join(':').slice(0, 120);
  if (tool === 'save_memory' || tool === 'delete_memory') return [obj.scope || 'actor', obj.key].filter(Boolean).join(':').slice(0, 120);
  if (tool === 'manage_chat_access') return [obj.action, obj.target || obj.groupJid || obj.chatJid || obj.dmPolicy || obj.groupPolicy || obj.groupReadMode].filter(Boolean).join(' ').slice(0, 120);
  return '';
}

export function describeHumanToolAction(toolName, args = {}) {
  const tool = String(toolName || '').trim();
  const obj = args && typeof args === 'object' ? args : {};
  if (!tool) return '';
  if (tool === 'read_file') {
    const target = obj.path || obj.file_path || obj.filePath || obj.target || '';
    const fileLabel = target ? basename(String(target).trim()) : 'a file';
    if (obj.startLine !== undefined) {
      return `reading ${fileLabel} (L${obj.startLine}${obj.endLine !== undefined ? `-${obj.endLine}` : ''})`;
    }
    return `reading ${fileLabel}`;
  }
  if (tool === 'write_file') {
    const fileLabel = obj.path ? basename(String(obj.path).trim()) : 'a file';
    return `updating ${fileLabel}`;
  }
  if (tool === 'list_files') {
    const dirLabel = obj.path && obj.path !== '.' ? basename(String(obj.path).trim()) : 'workspace files';
    return `listing ${dirLabel}`;
  }
  if (tool === 'load_skill') {
    const docLabel = obj.name ? basename(String(obj.name).trim()) : 'reference docs';
    return `checking ${docLabel}`;
  }
  if (tool === 'run_command') {
    if (obj.processAction === 'logs') return `checking process logs (${obj.procId || 'bg'})`;
    if (obj.processAction === 'ps') return 'checking running processes';
    if (obj.processAction === 'stop') return `stopping process ${obj.procId || 'bg'}`;
    const rawCmd = Array.isArray(obj.argv) && obj.argv.length > 0 ? obj.argv.join(' ') : String(obj.command || '').trim();
    const shortCmd = rawCmd.replace(/\s+/g, ' ').slice(0, 48);
    return shortCmd ? `running "${shortCmd}${rawCmd.length > 48 ? '...' : ''}"` : 'running a shell command';
  }
  if (tool === 'run_python') return 'running a Python script';
  if (tool === 'diagnose') return `running ${obj.scope || 'system'} diagnostics`;
  if (tool === 'repair') return `running repair (${String(obj.action || '').replace(/_/g, ' ')})`;
  if (tool === 'quick_action') {
    const cmd = obj.command || obj.slug || obj.name || obj.query || obj.action || '';
    return `running quick action ${cmd}`.trim();
  }
  if (tool === 'whatsapp_operation') {
    const op = String(obj.operation || '').trim().toLowerCase();
    const target = obj.jid || obj.target || '';
    const shortTarget = target && !String(target).includes('@') ? ` ${target}` : '';
    if (op === 'send_text' || op === 'send_media' || op === 'send_file') return `sending WhatsApp message${shortTarget}`;
    if (op === 'group_metadata' || op === 'group_info') return 'fetching group details';
    if (op === 'group_participants') return `updating group members (${obj.participantAction || 'edit'})`;
    if (op === 'group_update') return `updating group settings (${obj.groupAction || 'edit'})`;
    if (op === 'read_chat_history') return 'reading chat history';
    if (op === 'list_media' || op === 'pull_media') return 'fetching chat media';
    if (op === 'discover' || op === 'socket_info') return 'inspecting WhatsApp capabilities';
    return op ? `running WhatsApp ${op.replace(/_/g, ' ')}` : 'running WhatsApp action';
  }
  if (tool === 'search_memory' || tool === 'search_episodes') {
    const q = obj.query ? ` for "${String(obj.query).slice(0, 32)}"` : '';
    return `searching memory${q}`;
  }
  if (tool === 'manage_chat_access') return `updating chat access (${obj.action || 'policy'})`;
  if (tool === 'manage_whatsapp_modules') return `managing WhatsApp module (${obj.id || obj.name || obj.action || ''})`.trim();
  if (tool === 'manage_scheduled_task') return `updating schedule (${obj.action || ''})`.trim();
  return '';
}

export function classifyCacheableToolCall(toolName, args = {}) {
  const tool = String(toolName || '').trim();
  const obj = args && typeof args === 'object' ? args : {};
  if (obj.bypassCache === true || obj.fresh === true || obj.noCache === true) {
    return { cacheable: false };
  }
  if (tool === 'read_file') {
    const rawPath = normalizePathHint(obj.path || obj.file_path || obj.filePath || obj.target || '');
    if (!rawPath) return { cacheable: false };
    const startLine = Number.isInteger(obj.startLine) ? obj.startLine : '';
    const endLine = Number.isInteger(obj.endLine) ? obj.endLine : '';
    return {
      cacheable: true,
      kind: 'read_file',
      target: startLine !== '' || endLine !== '' ? `${rawPath}:${startLine || 1}-${endLine}` : rawPath,
      cacheKey: `read_file:${rawPath}:${startLine}:${endLine}`,
      ttlMs: 300_000
    };
  }
  if (tool === 'list_files') {
    const rawPath = normalizePathHint(obj.path || '.');
    const recursive = Boolean(obj.recursive);
    const maxEntries = Number.isInteger(obj.maxEntries) ? obj.maxEntries : '';
    return {
      cacheable: true,
      kind: 'list_files',
      target: rawPath || '.',
      cacheKey: `list_files:${rawPath || '.'}:r=${recursive ? 1 : 0}:m=${maxEntries}`,
      ttlMs: 120_000
    };
  }
  if (tool === 'load_skill') {
    const name = normalizePathHint(obj.name || obj.path || obj.skill || '');
    if (!name) return { cacheable: false };
    return {
      cacheable: true,
      kind: 'load_skill',
      target: name,
      cacheKey: `load_skill:${name}`,
      ttlMs: 600_000
    };
  }
  if (tool === 'diagnose') {
    const scope = String(obj.scope || '').trim().toLowerCase();
    if (!CACHEABLE_DIAGNOSE_SCOPES.has(scope)) return { cacheable: false };
    const query = String(obj.query || '').trim().toLowerCase();
    return {
      cacheable: true,
      kind: 'diagnose',
      target: query ? `${scope}:${query.slice(0, 60)}` : scope,
      cacheKey: `diagnose:${scope}:${hashValue(query)}`,
      ttlMs: 180_000
    };
  }
  if (tool === 'whatsapp_operation') {
    const op = String(obj.operation || '').trim().toLowerCase();
    if (!CACHEABLE_WHATSAPP_LOOKUP_OPS.has(op)) return { cacheable: false };
    const keyBody = JSON.stringify({
      op,
      jid: obj.jid || obj.chatId || '',
      target: obj.target || '',
      query: obj.query || obj.name || '',
      phoneNumber: obj.phoneNumber || ''
    });
    return {
      cacheable: true,
      kind: 'whatsapp_lookup',
      target: [op, obj.jid || obj.target || obj.query || obj.phoneNumber || ''].filter(Boolean).join(' ').slice(0, 120),
      cacheKey: `wa_lookup:${op}:${hashValue(keyBody)}`,
      ttlMs: 90_000
    };
  }
  if (tool === 'search_memory' || tool === 'search_episodes') {
    const keyBody = JSON.stringify({
      tool,
      scope: obj.scope || 'actor',
      kind: obj.kind || '',
      query: String(obj.query || '').trim(),
      about: String(obj.about || '').trim(),
      keywords: Array.isArray(obj.keywords) ? obj.keywords : [],
      limit: obj.limit || ''
    });
    return {
      cacheable: true,
      kind: 'memory_search',
      target: `${obj.scope || 'actor'}:${String(obj.query || '').slice(0, 60)}`,
      cacheKey: `${tool}:${hashValue(keyBody)}`,
      ttlMs: 90_000
    };
  }
  return { cacheable: false };
}

function defaultStatCheck(resolvedPath) {
  try {
    return statSync(resolvedPath);
  } catch {
    return null;
  }
}

export function lookupTaskMemoryCache(memory, toolName, args = {}, { now = Date.now(), statCheckFn = defaultStatCheck } = {}) {
  if (!memory || !Array.isArray(memory.toolCache) || memory.toolCache.length === 0) {
    return { hit: false, reason: 'empty_cache' };
  }
  const spec = classifyCacheableToolCall(toolName, args);
  if (!spec.cacheable) {
    return { hit: false, reason: 'not_cacheable' };
  }
  const nowMs = typeof now === 'number' ? now : Date.parse(now) || Date.now();
  const entry = memory.toolCache.find(item => item && !item.invalidated && item.cacheKey === spec.cacheKey);
  if (!entry) {
    return { hit: false, reason: 'miss' };
  }
  const cachedMs = Date.parse(entry.cachedAt) || 0;
  if (cachedMs > 0 && entry.ttlMs > 0 && (nowMs - cachedMs) > entry.ttlMs) {
    entry.invalidated = true;
    entry.invalidationReason = 'ttl_expired';
    return { hit: false, reason: 'expired' };
  }
  if (entry.kind === 'read_file' && entry.stat?.resolvedPath) {
    const liveStat = typeof statCheckFn === 'function' ? statCheckFn(entry.stat.resolvedPath) : null;
    if (!liveStat || Math.trunc(Number(liveStat.mtimeMs) || 0) !== Math.trunc(Number(entry.stat.mtimeMs) || 0) || Number(liveStat.size) !== Number(entry.stat.size)) {
      entry.invalidated = true;
      entry.invalidationReason = 'file_changed_on_disk';
      for (const fr of memory.filesRead || []) {
        if (pathsPotentiallyMatch(fr.path, entry.target)) fr.stale = true;
      }
      return { hit: false, reason: 'stale_on_disk' };
    }
  }
  const nowIso = new Date(nowMs).toISOString();
  entry.hitCount = (Number(entry.hitCount) || 0) + 1;
  entry.lastUsedAt = nowIso;
  memory.updatedAt = nowIso;
  memory.stats = memory.stats || {};
  memory.stats.cacheHits = (Number(memory.stats.cacheHits) || 0) + 1;
  const resultCopy = cloneJsonSafe(entry.result);
  if (resultCopy && typeof resultCopy === 'object' && !Array.isArray(resultCopy)) {
    resultCopy._fromTaskMemory = true;
    resultCopy._cachedAtStep = entry.step;
  }
  return {
    hit: true,
    entry,
    cachedAtStep: entry.step,
    target: entry.target,
    result: resultCopy
  };
}

function summarizeOutcomeForTaskMemory(toolName, args = {}, result = null, error = null, redactFn = null) {
  if (error) {
    return safeText(error.message || error.code || 'failed', 220, redactFn);
  }
  if (!result || typeof result !== 'object') {
    return safeText(result, 200, redactFn);
  }
  if (result.blockedByRethink) {
    return safeText(`blocked (${result.reason || 'policy'}): ${result.message || ''}`, 220, redactFn);
  }
  if (toolName === 'read_file') {
    if (result.eof) return safeText(`EOF (${result.totalLines ?? 0} lines total)`, 160, redactFn);
    const span = Number.isInteger(result.startLine) && Number.isInteger(result.endLine)
      ? `L${result.startLine}-${result.endLine}${Number.isInteger(result.totalLines) ? `/${result.totalLines}` : ''}`
      : (typeof result.content === 'string' ? `${result.content.split(/\r?\n/).length} lines` : 'read');
    return safeText(`read ${result.path || args?.path || 'file'} (${span})`, 200, redactFn);
  }
  if (toolName === 'write_file') {
    return safeText(result.message || `wrote ${result.path || args?.path || 'file'}`, 200, redactFn);
  }
  if (toolName === 'list_files') {
    const entries = Array.isArray(result.entries) ? result.entries : (Array.isArray(result.files) ? result.files : []);
    return safeText(`${entries.length} entries in ${result.path || args?.path || '.'}`, 200, redactFn);
  }
  if (toolName === 'load_skill') {
    return safeText(`loaded ${result.name || args?.name || 'doc'} (${result.bytes ?? String(result.content || '').length}B)`, 200, redactFn);
  }
  if (toolName === 'run_command' || toolName === 'run_python') {
    if (result.timedOut) return 'command timed out';
    const exit = result.exitCode ?? 0;
    const rawLine = exit !== 0
      ? (result.stderr || result.stdout || result.message || '')
      : (result.stdout || result.stderr || result.message || '');
    const snippet = String(rawLine || '').trim().split(/\r?\n/).filter(Boolean).slice(exit !== 0 ? -1 : 0)[0] || '';
    return safeText(`exit=${exit}${snippet ? ` | ${snippet}` : ''}`, 220, redactFn);
  }
  if (toolName === 'whatsapp_operation') {
    const op = String(args?.operation || '').trim();
    if (result.ok === false || result.error) return safeText(`${op} failed: ${result.message || result.error || ''}`, 220, redactFn);
    if (Array.isArray(result.groups)) return `${result.groups.length} groups`;
    if (Array.isArray(result.messages)) return `${result.messages.length} messages`;
    if (result.messageId) return safeText(`${op} sent (${result.messageId})`, 180, redactFn);
    return safeText(result.message || `${op} ok`, 200, redactFn);
  }
  if (toolName === 'diagnose') {
    return safeText(result.summary || `${args?.scope || 'system'} ok`, 220, redactFn);
  }
  if (toolName === 'search_memory' || toolName === 'search_episodes') {
    const memLen = Array.isArray(result.memories) ? result.memories.length : 0;
    const msgLen = Array.isArray(result.messages) ? result.messages.length : 0;
    const epLen = Array.isArray(result.episodes) ? result.episodes.length : 0;
    const listLen = Array.isArray(result.results) ? result.results.length : 0;
    return `${memLen + listLen} mem, ${msgLen} msg, ${epLen} ep`;
  }
  return safeText(result.message || result.status || (result.ok === false ? 'failed' : 'ok'), 200, redactFn);
}

function invalidateCache(memory, predicate, reason = 'mutated') {
  for (const entry of memory.toolCache || []) {
    if (!entry || entry.invalidated) continue;
    if (predicate(entry)) {
      entry.invalidated = true;
      entry.invalidationReason = reason;
    }
  }
}

export function recordTaskMemoryProcess(memory, {
  step = 0,
  stepId = null,
  tool = '',
  args = {},
  result = null,
  error = null,
  durationMs = null,
  cached = false,
  fileMeta = null,
  now = new Date().toISOString(),
  redactFn = null
} = {}) {
  const mem = memory && typeof memory === 'object' ? memory : createEmptyTaskMemory({ now });
  if (!Array.isArray(mem.processLog)) mem.processLog = [];
  if (!Array.isArray(mem.errors)) mem.errors = [];
  if (!Array.isArray(mem.filesRead)) mem.filesRead = [];
  if (!Array.isArray(mem.filesModified)) mem.filesModified = [];
  if (!Array.isArray(mem.notes)) mem.notes = [];
  if (!mem.facts || typeof mem.facts !== 'object') mem.facts = {};
  if (!Array.isArray(mem.toolCache)) mem.toolCache = [];
  if (!mem.stats || typeof mem.stats !== 'object') mem.stats = {};

  const toolName = safeText(tool, 64);
  if (!toolName) return mem;

  const target = describeToolTarget(toolName, args);
  const softExitFail = (toolName === 'run_command' || toolName === 'run_python')
    && result
    && (result.timedOut === true || (Number.isFinite(Number(result.exitCode)) && Number(result.exitCode) !== 0));
  const softErrorFail = Boolean(!error && !softExitFail && result && (result.ok === false || result.error) && !result.blockedByRethink);
  const blocked = Boolean(!error && result?.blockedByRethink);

  let status = 'ok';
  if (cached) status = 'cached';
  else if (error) status = 'error';
  else if (blocked) status = 'blocked';
  else if (softErrorFail) status = 'error';
  else if (softExitFail) status = 'nonzero';

  const errorCode = error
    ? safeText(error.code || 'ERROR', 64)
    : (softErrorFail
      ? safeText(result.errorCode || (typeof result.error === 'string' ? result.error : 'TOOL_FAILED'), 64)
      : (softExitFail ? (result.timedOut ? 'COMMAND_TIMEOUT' : `EXIT_${result.exitCode}`) : ''));
  const errorMsg = error
    ? safeText(error.message || error.code || 'Tool failed', 280, redactFn)
    : (softErrorFail
      ? safeText(result.message || result.error || 'Tool returned failure', 280, redactFn)
      : (softExitFail ? safeText(result.stderr || result.stdout || result.message || `Exit code ${result.exitCode}`, 280, redactFn) : ''));

  const summary = summarizeOutcomeForTaskMemory(toolName, args, result, error, redactFn);
  const prevSeq = mem.processLog.reduce((m, e) => Math.max(m, Number(e?.seq) || 0), 0);
  mem.processLog.push({
    seq: prevSeq + 1,
    step: Math.max(0, Number(step) || 0),
    stepId: stepId ? safeText(stepId, 64) : null,
    at: now,
    tool: toolName,
    target: safeText(target, 180, redactFn),
    status,
    durationMs: Number.isFinite(Number(durationMs)) ? Math.max(0, Math.round(Number(durationMs))) : null,
    cached: Boolean(cached),
    summary,
    ...(errorCode ? { errorCode } : {}),
    ...(errorMsg ? { errorMessage: errorMsg } : {})
  });
  if (mem.processLog.length > MAX_PROCESS_LOG_ENTRIES) {
    mem.processLog = mem.processLog.slice(-MAX_PROCESS_LOG_ENTRIES);
  }

  mem.stats.toolCalls = (Number(mem.stats.toolCalls) || 0) + 1;

  // Record or resolve errors
  if (status === 'error' || status === 'nonzero') {
    const errId = hashValue(`${toolName}:${target}:${errorCode}:${errorMsg.slice(0, 80)}`);
    const existingErr = mem.errors.find(e => e.id === errId);
    if (existingErr) {
      existingErr.count = (Number(existingErr.count) || 1) + 1;
      existingErr.lastAt = now;
      existingErr.step = Math.max(0, Number(step) || 0);
      existingErr.resolved = false;
      existingErr.resolvedAt = null;
      existingErr.resolution = null;
    } else {
      mem.errors.push({
        id: errId,
        tool: toolName,
        target: safeText(target, 160, redactFn),
        errorCode: errorCode || 'ERROR',
        message: errorMsg || summary || 'Failed',
        step: Math.max(0, Number(step) || 0),
        count: 1,
        firstAt: now,
        lastAt: now,
        resolved: false,
        resolvedAt: null,
        resolution: null
      });
      if (mem.errors.length > MAX_TASK_ERRORS) {
        mem.errors = mem.errors.slice(-MAX_TASK_ERRORS);
      }
    }
  } else if (status === 'ok' && !cached) {
    for (const err of mem.errors) {
      if (!err || err.resolved) continue;
      if (err.tool === toolName && (!target || !err.target || err.target === safeText(target, 160, redactFn) || pathsPotentiallyMatch(err.target, target))) {
        err.resolved = true;
        err.resolvedAt = now;
        err.resolution = summary || 'succeeded on retry';
      }
    }
  }

  // Record files read & handle file modifications / cache invalidations
  if (status === 'ok' && toolName === 'read_file' && result) {
    const readPath = safeText(result.path || args?.path || target, 220, redactFn);
    const startLine = Number.isInteger(result.startLine) ? result.startLine : null;
    const endLine = Number.isInteger(result.endLine) ? result.endLine : null;
    const totalLines = Number.isInteger(result.totalLines)
      ? result.totalLines
      : (typeof result.content === 'string' ? result.content.split(/\r?\n/).length : null);
    const contentText = typeof result.content === 'string' ? result.content : '';
    const existingFr = mem.filesRead.find(fr =>
      pathsPotentiallyMatch(fr.path, readPath) && fr.startLine === startLine && fr.endLine === endLine
    );
    const bytes = fileMeta?.size ?? (contentText ? Buffer.byteLength(contentText, 'utf8') : null);
    const contentHash = contentText ? hashValue(contentText) : null;
    const excerpt = result.eof ? '' : safeExcerpt(contentText, 360, redactFn);
    if (existingFr) {
      existingFr.path = readPath || existingFr.path;
      existingFr.totalLines = totalLines ?? existingFr.totalLines;
      existingFr.bytes = bytes ?? existingFr.bytes;
      existingFr.mtimeMs = fileMeta?.mtimeMs ?? existingFr.mtimeMs;
      existingFr.contentHash = contentHash ?? existingFr.contentHash;
      if (excerpt) existingFr.excerpt = excerpt;
      existingFr.step = Math.max(0, Number(step) || 0);
      existingFr.readCount = (Number(existingFr.readCount) || 1) + 1;
      existingFr.lastReadAt = now;
      existingFr.stale = false;
    } else if (readPath) {
      mem.filesRead.push({
        path: readPath,
        startLine,
        endLine,
        totalLines,
        bytes,
        mtimeMs: fileMeta?.mtimeMs ?? null,
        contentHash,
        excerpt,
        step: Math.max(0, Number(step) || 0),
        readCount: 1,
        firstReadAt: now,
        lastReadAt: now,
        stale: false
      });
      if (mem.filesRead.length > MAX_FILES_READ) {
        mem.filesRead = mem.filesRead.slice(-MAX_FILES_READ);
      }
    }
  }

  if (status === 'ok' && toolName === 'write_file' && result) {
    const modPath = safeText(result.path || args?.path || target, 220, redactFn);
    const bytes = Number.isFinite(Number(result.bytes))
      ? Number(result.bytes)
      : (typeof args?.content === 'string' ? Buffer.byteLength(args.content, 'utf8') : null);
    const contentHash = typeof args?.content === 'string' ? hashValue(args.content) : null;
    const existingFm = mem.filesModified.find(fm => pathsPotentiallyMatch(fm.path, modPath));
    if (existingFm) {
      existingFm.bytes = bytes ?? existingFm.bytes;
      existingFm.contentHash = contentHash ?? existingFm.contentHash;
      existingFm.step = Math.max(0, Number(step) || 0);
      existingFm.editCount = (Number(existingFm.editCount) || 1) + 1;
      existingFm.lastModifiedAt = now;
    } else if (modPath) {
      mem.filesModified.push({
        path: modPath,
        action: 'write',
        bytes,
        contentHash,
        step: Math.max(0, Number(step) || 0),
        editCount: 1,
        firstModifiedAt: now,
        lastModifiedAt: now
      });
      if (mem.filesModified.length > MAX_FILES_MODIFIED) {
        mem.filesModified = mem.filesModified.slice(-MAX_FILES_MODIFIED);
      }
    }
    for (const fr of mem.filesRead) {
      if (pathsPotentiallyMatch(fr.path, modPath)) fr.stale = true;
    }
    invalidateCache(mem, entry => (
      (entry.kind === 'read_file' && pathsPotentiallyMatch(entry.target.split(':')[0], modPath))
      || entry.kind === 'list_files'
      || (entry.kind === 'load_skill' && pathsPotentiallyMatch(entry.target, modPath))
    ), 'write_file');
  }

  if ((toolName === 'run_command' || toolName === 'run_python' || toolName === 'manage_sandbox') && !isClearlyReadOnlyCommand(args)) {
    invalidateCache(mem, entry => entry.kind === 'list_files' || entry.kind === 'read_file', `${toolName}_mutation`);
    for (const fr of mem.filesRead) {
      fr.stale = true;
    }
  }
  if (toolName === 'save_memory' || toolName === 'delete_memory') {
    invalidateCache(mem, entry => entry.kind === 'memory_search', toolName);
  }
  if (toolName === 'quick_action' && ['save', 'create', 'edit', 'delete'].includes(String(args?.action || '').toLowerCase())) {
    invalidateCache(mem, entry => entry.kind === 'load_skill' || entry.kind === 'list_files', 'quick_action_mutation');
  }
  if (toolName === 'whatsapp_operation' && MUTATING_WHATSAPP_CACHE_BREAKERS.has(String(args?.operation || '').toLowerCase())) {
    invalidateCache(mem, entry => entry.kind === 'whatsapp_lookup', String(args?.operation || 'whatsapp_mutation'));
  }
  if (toolName === 'repair') {
    invalidateCache(mem, entry => entry.kind === 'diagnose' || entry.kind === 'whatsapp_lookup', 'repair');
  }

  // Populate toolCache on uncached cacheable success
  if (!cached && status === 'ok' && result && typeof result === 'object') {
    const cacheSpec = classifyCacheableToolCall(toolName, args);
    if (cacheSpec.cacheable) {
      mem.stats.cacheMisses = (Number(mem.stats.cacheMisses) || 0) + 1;
      const sanitizedResult = cloneJsonSafe(result, redactFn);
      let serializedSize = 0;
      try { serializedSize = JSON.stringify(sanitizedResult).length; } catch { serializedSize = MAX_CACHED_RESULT_CHARS + 1; }
      if (serializedSize <= MAX_CACHED_RESULT_CHARS) {
        const cacheEntry = {
          cacheKey: cacheSpec.cacheKey,
          kind: cacheSpec.kind,
          tool: toolName,
          target: safeText(cacheSpec.target, 180, redactFn),
          step: Math.max(0, Number(step) || 0),
          cachedAt: now,
          lastUsedAt: now,
          ttlMs: cacheSpec.ttlMs,
          hitCount: 0,
          invalidated: false,
          stat: fileMeta?.resolvedPath
            ? {
                resolvedPath: String(fileMeta.resolvedPath).slice(0, 320),
                mtimeMs: Number(fileMeta.mtimeMs) || 0,
                size: Number(fileMeta.size) || 0
              }
            : null,
          result: sanitizedResult
        };
        const idx = mem.toolCache.findIndex(e => e.cacheKey === cacheSpec.cacheKey);
        if (idx >= 0) mem.toolCache[idx] = cacheEntry;
        else mem.toolCache.push(cacheEntry);
        if (mem.toolCache.length > MAX_TOOL_CACHE_ENTRIES) {
          mem.toolCache = mem.toolCache.filter(e => !e.invalidated).concat(mem.toolCache.filter(e => e.invalidated)).slice(-MAX_TOOL_CACHE_ENTRIES);
        }
      }
    }
  }

  mem.updatedAt = now;
  return recomputeStats(mem);
}

export function addTaskMemoryNote(memory, {
  key = null,
  text = '',
  category = 'note',
  stepId = null,
  step = null,
  by = 'agent',
  now = new Date().toISOString(),
  redactFn = null
} = {}) {
  const mem = memory && typeof memory === 'object' ? memory : createEmptyTaskMemory({ now });
  if (!Array.isArray(mem.notes)) mem.notes = [];
  if (!mem.facts || typeof mem.facts !== 'object') mem.facts = {};
  const cleanText = safeText(text, 500, redactFn);
  if (!cleanText) return mem;
  const cleanKey = key ? safeText(key, 80, redactFn) : null;
  const safeCat = ['note', 'finding', 'decision', 'blocker', 'fact', 'step_evidence'].includes(category) ? category : 'note';

  if (cleanKey) {
    mem.facts[cleanKey] = {
      value: cleanText.slice(0, 300),
      source: safeText(by, 64),
      updatedAt: now
    };
    const keys = Object.keys(mem.facts);
    if (keys.length > MAX_TASK_MEMORY_FACTS) {
      delete mem.facts[keys[0]];
    }
    const existingIdx = mem.notes.findIndex(n => n.key && n.key === cleanKey);
    if (existingIdx >= 0) {
      mem.notes[existingIdx] = {
        ...mem.notes[existingIdx],
        category: safeCat,
        text: cleanText,
        stepId: stepId ? safeText(stepId, 64) : mem.notes[existingIdx].stepId,
        step: Number.isFinite(Number(step)) ? Number(step) : mem.notes[existingIdx].step,
        by: safeText(by, 80),
        at: now
      };
      mem.updatedAt = now;
      return recomputeStats(mem);
    }
  } else {
    const dup = mem.notes.find(n => !n.key && n.text.toLowerCase() === cleanText.toLowerCase());
    if (dup) {
      dup.at = now;
      mem.updatedAt = now;
      return recomputeStats(mem);
    }
  }

  mem.notes.push({
    id: hashValue(`${cleanKey || ''}:${cleanText}:${now}`),
    key: cleanKey,
    category: safeCat,
    text: cleanText,
    stepId: stepId ? safeText(stepId, 64) : null,
    by: safeText(by, 80),
    step: Number.isFinite(Number(step)) ? Number(step) : null,
    at: now
  });
  if (mem.notes.length > MAX_TASK_MEMORY_NOTES) {
    mem.notes = mem.notes.slice(-MAX_TASK_MEMORY_NOTES);
  }
  mem.updatedAt = now;
  return recomputeStats(mem);
}

export function mergeTaskMemoryNotes(targetMem, sourceMem, { now = new Date().toISOString(), redactFn = null } = {}) {
  const target = normalizeTaskMemory(targetMem, { now, redactFn });
  const source = normalizeTaskMemory(sourceMem, { now, redactFn });
  for (const n of source.notes || []) {
    addTaskMemoryNote(target, {
      key: n.key,
      text: n.text,
      category: n.category,
      stepId: n.stepId,
      step: n.step,
      by: n.by,
      now: n.at || now,
      redactFn
    });
  }
  for (const err of source.errors || []) {
    if (!target.errors.some(e => e.id === err.id)) {
      target.errors.push(err);
    }
  }
  if (target.errors.length > MAX_TASK_ERRORS) {
    target.errors = target.errors.slice(-MAX_TASK_ERRORS);
  }
  return recomputeStats(target);
}

export function queryTaskMemory(memory, { key = '', category = '', query = '', limit = 20 } = {}) {
  const mem = normalizeTaskMemory(memory);
  const cleanKey = String(key || '').trim().toLowerCase();
  const cleanCat = String(category || '').trim().toLowerCase();
  const cleanQuery = String(query || '').trim().toLowerCase();
  const cap = Math.max(1, Math.min(40, Number(limit) || 20));

  const matches = text => !cleanQuery || String(text || '').toLowerCase().includes(cleanQuery);

  const notes = mem.notes.filter(n => (
    (!cleanKey || String(n.key || '').toLowerCase() === cleanKey)
    && (!cleanCat || n.category === cleanCat)
    && (matches(n.text) || matches(n.key))
  )).slice(-cap);

  const errors = mem.errors.filter(e => (
    matches(e.message) || matches(e.errorCode) || matches(e.tool) || matches(e.target)
  )).slice(-cap);

  const filesRead = mem.filesRead.filter(f => (
    matches(f.path) || matches(f.excerpt)
  )).slice(-cap);

  const filesModified = mem.filesModified.filter(f => matches(f.path)).slice(-cap);

  const processLog = mem.processLog.filter(p => (
    matches(p.tool) || matches(p.target) || matches(p.summary) || matches(p.errorMessage)
  )).slice(-cap);

  const facts = {};
  for (const [k, v] of Object.entries(mem.facts || {})) {
    if ((!cleanKey || k.toLowerCase() === cleanKey) && (matches(k) || matches(v?.value))) {
      facts[k] = v;
    }
  }

  return {
    updatedAt: mem.updatedAt,
    stats: mem.stats,
    filesRead,
    filesModified,
    errors,
    notes,
    facts,
    processLog
  };
}

export function summarizeTaskMemoryForPrompt(memory, { maxChars = 2600 } = {}) {
  const mem = normalizeTaskMemory(memory);
  if (
    mem.processLog.length === 0
    && mem.errors.length === 0
    && mem.filesRead.length === 0
    && mem.filesModified.length === 0
    && mem.notes.length === 0
    && Object.keys(mem.facts).length === 0
  ) {
    return null;
  }

  const out = {
    stats: mem.stats,
    ...(mem.filesRead.length > 0 ? {
      filesRead: mem.filesRead.slice(-10).map(f => ({
        path: f.path,
        ...(f.startLine !== null ? { range: `L${f.startLine}-${f.endLine ?? ''}` } : {}),
        ...(f.totalLines !== null ? { lines: f.totalLines } : {}),
        ...(f.stale ? { stale: true } : {}),
        ...(f.excerpt ? { excerpt: f.excerpt.slice(0, 140) } : {})
      }))
    } : {}),
    ...(mem.filesModified.length > 0 ? {
      filesModified: mem.filesModified.slice(-8).map(f => ({
        path: f.path,
        editCount: f.editCount
      }))
    } : {}),
    ...(mem.errors.length > 0 ? {
      errors: mem.errors
        .sort((a, b) => Number(a.resolved) - Number(b.resolved))
        .slice(0, 8)
        .map(e => ({
          tool: e.tool,
          ...(e.target ? { target: e.target } : {}),
          code: e.errorCode,
          message: e.message.slice(0, 150),
          count: e.count,
          resolved: e.resolved
        }))
    } : {}),
    ...(Object.keys(mem.facts).length > 0 ? {
      facts: Object.fromEntries(Object.entries(mem.facts).slice(-10).map(([k, v]) => [k, v.value.slice(0, 150)]))
    } : {}),
    ...(mem.notes.length > 0 ? {
      notes: mem.notes.slice(-6).map(n => ({
        ...(n.key ? { key: n.key } : {}),
        category: n.category,
        text: n.text.slice(0, 160)
      }))
    } : {}),
    ...(mem.processLog.length > 0 ? {
      recentProcess: mem.processLog.slice(-6).map(p => (
        `s${p.step} ${p.tool}${p.target ? `(${p.target.slice(0, 42)})` : ''}->${p.cached ? 'cached' : p.status}${p.summary ? `: ${p.summary.slice(0, 75)}` : ''}`
      ))
    } : {})
  };

  let json = JSON.stringify(out);
  if (json.length > maxChars && out.filesRead) {
    out.filesRead = out.filesRead.slice(-6).map(({ excerpt: _e, ...rest }) => rest);
    json = JSON.stringify(out);
  }
  if (json.length > maxChars && out.recentProcess) {
    out.recentProcess = out.recentProcess.slice(-3);
    json = JSON.stringify(out);
  }
  return out;
}

export function buildProgressContextFromTaskMemory({
  task = null,
  taskMemory = null,
  executionPlan = [],
  planSummary = null,
  outboundSummary = null,
  currentCall = null,
  reason = 'elapsed_work',
  blockerNote = ''
} = {}) {
  const mem = normalizeTaskMemory(taskMemory);
  const plan = Array.isArray(executionPlan) ? executionPlan : [];
  const completedSteps = plan.filter(s => s && s.status === 'completed');
  const lastCompletedStep = completedSteps.length > 0 ? completedSteps[completedSteps.length - 1] : null;

  const substantiveRecent = mem.processLog
    .filter(p => p && p.tool !== 'manage_tasks' && !p.cached)
    .slice(-4)
    .map(p => ({
      tool: p.tool,
      target: p.target,
      status: p.status,
      summary: p.summary
    }));

  const unresolvedErrors = mem.errors
    .filter(e => e && !e.resolved)
    .slice(-2)
    .map(e => ({
      tool: e.tool,
      target: e.target,
      code: e.errorCode,
      message: e.message
    }));

  const recentFilesRead = mem.filesRead.slice(-4).map(f => ({
    path: f.path,
    ...(f.startLine !== null ? { range: `L${f.startLine}-${f.endLine ?? ''}` } : {})
  }));
  const recentFilesModified = mem.filesModified.slice(-4).map(f => f.path);
  const latestNote = mem.notes.length > 0 ? mem.notes[mem.notes.length - 1] : null;
  const currentAction = currentCall?.tool
    ? describeHumanToolAction(currentCall.tool, currentCall.arguments || {})
    : '';

  return {
    ...(task?.title ? { taskTitle: task.title } : {}),
    reason,
    ...(lastCompletedStep ? {
      lastCompletedStep: {
        id: lastCompletedStep.id,
        title: lastCompletedStep.title,
        ...(lastCompletedStep.evidence ? { evidence: lastCompletedStep.evidence } : {})
      }
    } : {}),
    ...(planSummary?.activeStep ? { activeStep: planSummary.activeStep } : {}),
    ...(planSummary?.total > 0 ? { planProgress: `${planSummary.closed}/${planSummary.total}` } : {}),
    ...(outboundSummary?.total > 0 ? { outboundSummary } : {}),
    ...(recentFilesRead.length > 0 ? { filesRead: recentFilesRead } : {}),
    ...(recentFilesModified.length > 0 ? { filesModified: recentFilesModified } : {}),
    ...(substantiveRecent.length > 0 ? { recentActions: substantiveRecent } : {}),
    ...(unresolvedErrors.length > 0 ? { unresolvedErrors } : {}),
    ...(blockerNote ? { blockerNote: safeText(blockerNote, 160) } : {}),
    ...(latestNote ? { latestNote: latestNote.text } : {}),
    ...(currentAction ? { currentAction } : {})
  };
}
