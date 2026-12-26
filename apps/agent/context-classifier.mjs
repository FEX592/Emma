/**
 * Context Classification & Protection Policy for EMMA.
 *
 * Categorizes prompt segments by functional role, marks protected segments
 * that must never undergo lossy compression or silent eviction, scores
 * task-aware relevance, and detects sensitive material unsuitable for
 * shared/external caching.
 */

export const CONTEXT_CATEGORIES = Object.freeze({
  SYSTEM_INSTRUCTION: 'system_instruction',
  DEVELOPER_INSTRUCTION: 'developer_instruction',
  SECURITY_POLICY: 'security_policy',
  TOOL_SCHEMA: 'tool_schema',
  ACTIVE_OBJECTIVE: 'active_objective',
  EXECUTION_STATE: 'execution_state',
  PERSISTENT_MEMORY: 'persistent_memory',
  CONVERSATION_HISTORY: 'conversation_history',
  RELEVANT_KNOWLEDGE: 'relevant_knowledge',
  SKILLS_DOCS: 'skills_docs',
  TOOL_OUTPUT: 'tool_output',
  EXTERNAL_REFERENCE: 'external_reference',
  REDUNDANT: 'redundant'
});

export const PROTECTED_CATEGORIES = new Set([
  CONTEXT_CATEGORIES.SYSTEM_INSTRUCTION,
  CONTEXT_CATEGORIES.DEVELOPER_INSTRUCTION,
  CONTEXT_CATEGORIES.SECURITY_POLICY,
  CONTEXT_CATEGORIES.TOOL_SCHEMA,
  CONTEXT_CATEGORIES.ACTIVE_OBJECTIVE
]);

export const COMPRESSION_PRIORITY = Object.freeze({
  [CONTEXT_CATEGORIES.REDUNDANT]: 1,
  [CONTEXT_CATEGORIES.EXTERNAL_REFERENCE]: 2,
  [CONTEXT_CATEGORIES.TOOL_OUTPUT]: 3,
  [CONTEXT_CATEGORIES.SKILLS_DOCS]: 4,
  [CONTEXT_CATEGORIES.CONVERSATION_HISTORY]: 5,
  [CONTEXT_CATEGORIES.RELEVANT_KNOWLEDGE]: 6,
  [CONTEXT_CATEGORIES.PERSISTENT_MEMORY]: 7,
  [CONTEXT_CATEGORIES.EXECUTION_STATE]: 8,
  // Protected categories never enter the compression queue.
  [CONTEXT_CATEGORIES.ACTIVE_OBJECTIVE]: 99,
  [CONTEXT_CATEGORIES.TOOL_SCHEMA]: 99,
  [CONTEXT_CATEGORIES.SECURITY_POLICY]: 99,
  [CONTEXT_CATEGORIES.DEVELOPER_INSTRUCTION]: 99,
  [CONTEXT_CATEGORIES.SYSTEM_INSTRUCTION]: 99
});

const SECURITY_POLICY_RE = /\b(?:security\s+polic(?:y|ies)|access\s+control|permission\s+boundar|chat\s+access\s+policy|custom\s+polic|never\s+(?:expose|leak|reveal)\s+(?:secrets?|tokens?|api\s+keys?|credentials?)|strict\s+chat\s+boundaries|owner\s+limits|forbidden|do\s+not\s+cold[- ]dm|allowlist|blockedGroupJids|dmPolicy|groupPolicy)\b/i;
const DEVELOPER_INSTRUCTION_RE = /\b(?:return\s+(?:exactly\s+one|strictly\s+one)\s+json|active\s+callable\s+tools|voice\s+reply\s+mode|loop\s+warning|loop\s+recovery\s+directive|reasoning\s+intervention|recovery\s+strategy\s+accepted|pre-?action\s+rethink|reminders:)\b/i;
const TOOL_OUTPUT_RE = /\b(?:tool_?result|observed\s+context\s+and\s+prior\s+tool\s+results|previous\s+tool\s+calls|stdout|stderr|exitCode|recent\s+verified\s+observations)\b/i;
const EXECUTION_STATE_RE = /\b(?:task\s+manager\s+state|persistent\s+todo\s+list|active\s+plan|active\s+todo\s+leash|parallel\s*\/\s*active\s+sibling\s+tasks|guardrail\s+status|failed\s+approaches\s+ledger|available\s+recovery\s+routes|already\s+sent\s+for\s+this\s+inbound|triage\s+context|task\s+goal:|trigger\s+messageid:|whatsapp\s+identity:)\b/i;
const SKILLS_DOCS_RE = /\b(?:preloaded\s+skills|reference\s+indexes|skills\/index\.md|sockets\/index\.md|quick-actions\/index\.md|load_skill|SKILL\.md|allowed-tools)\b/i;
const MEMORY_RE = /\b(?:memories\s*\(|adaptive\s+lessons\s+learned|owner-linked\s+people|relevant\s+episodes|recent\s+tasks\s+in\s+chat)\b/i;
const HISTORY_RE = /\b(?:transcript\s*\(|recentTranscript|recent\s+whatsapp\s+events|receiving\s+whatsapp\s+event|inbound\s+socket\s+event|earlier\s+task\s+note)\b/i;
const EXTERNAL_REF_RE = /\b(?:https?:\/\/|fetched\s+document|documentation|html|<!doctype|changelog|release\s+notes|readme)\b/i;

const SENSITIVE_SECRET_RE = /(?:sk-[a-zA-Z0-9_-]{16,}|sk-ant-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,}|-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----|(?:api[_-]?key|secret|password|access[_-]?token|auth[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9._/+=-]{16,})/i;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'have', 'are', 'was', 'were',
  'will', 'would', 'could', 'should', 'about', 'into', 'than', 'then', 'when', 'where',
  'what', 'which', 'while', 'they', 'them', 'their', 'there', 'here', 'been', 'also', 'just',
  'some', 'more', 'most', 'only', 'very', 'such', 'over', 'after', 'before', 'each', 'make',
  'does', 'done', 'being', 'not', 'but', 'can', 'has', 'had', 'its', 'our', 'out', 'all', 'any'
]);

export function extractQueryTerms(text, { maxTerms = 40 } = {}) {
  const raw = String(text || '').toLowerCase();
  if (!raw) return [];
  const matches = raw.match(/[a-z0-9_./:-]{3,}/g) || [];
  const freq = new Map();
  for (const token of matches) {
    const clean = token.replace(/^[:./-]+|[:./-]+$/g, '');
    if (clean.length < 3 || STOP_WORDS.has(clean)) continue;
    freq.set(clean, (freq.get(clean) || 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxTerms)
    .map(([term]) => term);
}

export function containsSensitiveContent(text) {
  if (!text) return false;
  return SENSITIVE_SECRET_RE.test(String(text));
}

export function isProtectedCategory(category) {
  return PROTECTED_CATEGORIES.has(category);
}

export function classifyTextSegment(text, { role = 'user', label = '', isToolSchema = false, isCompressed = false, isSummary = false } = {}) {
  const sample = String(text || '');
  const trimmed = sample.trim();
  if (isToolSchema) {
    return {
      category: CONTEXT_CATEGORIES.TOOL_SCHEMA,
      protected: true,
      cacheable: true,
      compressible: false,
      reason: 'tool_schema_definition'
    };
  }
  if (!trimmed) {
    return {
      category: CONTEXT_CATEGORIES.REDUNDANT,
      protected: false,
      cacheable: false,
      compressible: true,
      reason: 'empty_or_whitespace'
    };
  }

  const header = `${label}\n${trimmed.slice(0, 600)}`;
  const normalizedRole = String(role || 'user').toLowerCase();

  // Untrusted data wrapped in a trust boundary must NEVER be promoted into protected
  // instruction, developer, or security_policy categories during classification.
  if (/<emma_data_boundary\b/i.test(trimmed)) {
    const isToolBoundary = /\btool_result:/i.test(trimmed.slice(0, 260)) || /\bchannel="(?:terminal_output|api_tool_response)"/i.test(trimmed.slice(0, 260));
    return {
      category: isToolBoundary ? CONTEXT_CATEGORIES.TOOL_OUTPUT : CONTEXT_CATEGORIES.EXTERNAL_REFERENCE,
      protected: false,
      cacheable: false,
      compressible: false,
      reason: 'trust_bounded_untrusted_data'
    };
  }

  if (normalizedRole === 'system' || normalizedRole === 'developer') {
    if (SECURITY_POLICY_RE.test(header)) {
      return {
        category: CONTEXT_CATEGORIES.SECURITY_POLICY,
        protected: true,
        cacheable: true,
        compressible: false,
        reason: 'security_or_boundary_policy'
      };
    }
    if (SKILLS_DOCS_RE.test(header) && trimmed.length > 800 && !label.includes('core_system')) {
      return {
        category: CONTEXT_CATEGORIES.SKILLS_DOCS,
        protected: true,
        cacheable: true,
        compressible: false,
        reason: 'static_system_skill_index'
      };
    }
    return {
      category: normalizedRole === 'developer'
        ? CONTEXT_CATEGORIES.DEVELOPER_INSTRUCTION
        : CONTEXT_CATEGORIES.SYSTEM_INSTRUCTION,
      protected: true,
      cacheable: true,
      compressible: false,
      reason: `${normalizedRole}_instruction`
    };
  }

  if (label === 'active_objective' || /^Task goal:/i.test(trimmed)) {
    return {
      category: CONTEXT_CATEGORIES.ACTIVE_OBJECTIVE,
      protected: true,
      cacheable: false,
      compressible: false,
      reason: 'active_task_objective'
    };
  }
  if (SECURITY_POLICY_RE.test(header) && (/^Chat access policy:/i.test(trimmed) || /^Custom policies:/i.test(trimmed))) {
    return {
      category: CONTEXT_CATEGORIES.SECURITY_POLICY,
      protected: true,
      cacheable: false,
      compressible: false,
      reason: 'runtime_access_policy'
    };
  }
  if (DEVELOPER_INSTRUCTION_RE.test(trimmed.slice(0, 260))) {
    return {
      category: CONTEXT_CATEGORIES.DEVELOPER_INSTRUCTION,
      protected: true,
      cacheable: false,
      compressible: false,
      reason: 'control_directive'
    };
  }
  if (EXECUTION_STATE_RE.test(header)) {
    return {
      category: CONTEXT_CATEGORIES.EXECUTION_STATE,
      protected: false,
      cacheable: false,
      compressible: !(isCompressed || isSummary),
      reason: 'execution_state'
    };
  }
  if (TOOL_OUTPUT_RE.test(header) || normalizedRole === 'tool') {
    return {
      category: CONTEXT_CATEGORIES.TOOL_OUTPUT,
      protected: false,
      cacheable: false,
      compressible: !(isCompressed || isSummary),
      reason: 'tool_output'
    };
  }
  if (SKILLS_DOCS_RE.test(header)) {
    return {
      category: CONTEXT_CATEGORIES.SKILLS_DOCS,
      protected: false,
      cacheable: true,
      compressible: !(isCompressed || isSummary),
      reason: 'skills_or_docs'
    };
  }
  if (MEMORY_RE.test(header)) {
    return {
      category: CONTEXT_CATEGORIES.PERSISTENT_MEMORY,
      protected: false,
      cacheable: false,
      compressible: !(isCompressed || isSummary),
      reason: 'persistent_memory'
    };
  }
  if (HISTORY_RE.test(header)) {
    return {
      category: CONTEXT_CATEGORIES.CONVERSATION_HISTORY,
      protected: false,
      cacheable: false,
      compressible: !(isCompressed || isSummary),
      reason: 'conversation_history'
    };
  }
  if (EXTERNAL_REF_RE.test(header)) {
    return {
      category: CONTEXT_CATEGORIES.EXTERNAL_REFERENCE,
      protected: false,
      cacheable: true,
      compressible: !(isCompressed || isSummary),
      reason: 'external_reference'
    };
  }

  return {
    category: CONTEXT_CATEGORIES.RELEVANT_KNOWLEDGE,
    protected: false,
    cacheable: false,
    compressible: !(isCompressed || isSummary),
    reason: 'general_context'
  };
}

/**
 * Splits a monolithic prompt message (such as EMMA's newline-delimited promptForTask output)
 * into independently classifiable line-level sections while preserving exact ordering.
 */
export function splitPromptSections(text) {
  const raw = String(text || '');
  if (!raw.includes('\n')) return [{ text: raw, header: raw.slice(0, 80) }];
  const lines = raw.split('\n');
  const sections = [];
  let current = [];
  const sectionStartRe = /^(?:Task goal:|Now:|WhatsApp identity:|Trigger messageId:|Triage context:|Task manager state|Parallel \/ active sibling tasks|Adaptive lessons learned:|Guardrail status|Failed approaches ledger:|Available recovery routes:|Self-message awareness:|Already sent for this inbound:|Receiving WhatsApp event:|Recent WhatsApp events:|Chat reading priority:|Known chat priorities:|Inbound attachments:|Recent chat media|Relevant Quick Actions|Detected launch command:|Inbound socket event:|Participants:|Allowed tools|Chat access policy:|Custom policies:|Owner-linked people|Memories \(|Transcript \(|Recent tasks in chat:|Relevant episodes:|Previous tool calls in this task|Observed context and prior tool results:|Documentation extract:|Reference:|File contents:|Log output:|stdout:|stderr:|Active plan:|Persistent TODO list|Reminders:|LOOP RECOVERY DIRECTIVE|REASONING INTERVENTION|RECOVERY STRATEGY ACCEPTED|Recovery & failed approaches|##\s|[\[{]\s*$)/i;
  for (const line of lines) {
    if (sectionStartRe.test(line) && current.length > 0) {
      const joined = current.join('\n');
      sections.push({ text: joined, header: current[0].slice(0, 120) });
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    sections.push({ text: current.join('\n'), header: current[0].slice(0, 120) });
  }
  return sections;
}

/**
 * Computes a task-aware relevance score (0..1) combining query-term overlap,
 * recency weight, error/verification salience, and category baseline.
 */
export function scoreSegmentRelevance(text, queryTerms = [], {
  category = CONTEXT_CATEGORIES.RELEVANT_KNOWLEDGE,
  recencyRatio = 1,
  containsError = false
} = {}) {
  if (isProtectedCategory(category)) return 1;
  const raw = String(text || '').toLowerCase();
  if (!raw.trim()) return 0;

  let termHits = 0;
  if (queryTerms.length > 0) {
    for (const term of queryTerms) {
      if (raw.includes(term)) termHits += 1;
    }
  }
  const overlapScore = queryTerms.length > 0 ? Math.min(1, termHits / Math.min(8, queryTerms.length)) : 0.35;
  const recencyScore = Math.max(0, Math.min(1, Number(recencyRatio) || 0.5));
  const errorBoost = (containsError || /\b(?:error|fail(?:ed|ure)?|exception|blocked|denied|timeout|verified|unverified)\b/i.test(raw)) ? 0.25 : 0;

  const baseWeight = category === CONTEXT_CATEGORIES.EXECUTION_STATE ? 0.8
    : category === CONTEXT_CATEGORIES.TOOL_OUTPUT ? 0.55
    : category === CONTEXT_CATEGORIES.PERSISTENT_MEMORY ? 0.5
    : category === CONTEXT_CATEGORIES.CONVERSATION_HISTORY ? 0.45
    : category === CONTEXT_CATEGORIES.SKILLS_DOCS ? 0.45
    : category === CONTEXT_CATEGORIES.EXTERNAL_REFERENCE ? 0.3
    : category === CONTEXT_CATEGORIES.REDUNDANT ? 0.05
    : 0.4;

  const score = (baseWeight * 0.45) + (overlapScore * 0.35) + (recencyScore * 0.2) + errorBoost;
  return Number(Math.max(0, Math.min(1, score)).toFixed(3));
}
