import { createHash } from 'node:crypto';

/**
 * 4-Level Hierarchical Context Store for EMMA.
 *
 * Keeps compressed/summarized representations strictly separate from
 * unmodified original source records so EMMA can progressively retrieve
 * full source content on demand without permanently losing information
 * or double-compressing already-compressed summaries.
 *
 * Levels:
 * - working:        Level 1 — active objective, immediate turn, active focus.
 * - task:           Level 2 — plan, TODOs, execution state, compact tool results.
 * - long_term:      Level 3 — memories, lessons, episodes, skill metadata.
 * - source_records: Level 4 — unmodified authoritative original payloads.
 */

export const CONTEXT_LEVELS = Object.freeze({
  WORKING: 'working',
  TASK: 'task',
  LONG_TERM: 'long_term',
  SOURCE_RECORDS: 'source_records'
});

const DEFAULT_MAX_RECORDS = 512;
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024; // 24 MiB bounded in-memory L4 store
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function makeRecordId(content) {
  return `ctx_${createHash('sha256').update(String(content)).digest('hex').slice(0, 12)}`;
}

export class ContextHierarchyStore {
  constructor({
    maxRecords = DEFAULT_MAX_RECORDS,
    maxBytes = DEFAULT_MAX_BYTES,
    ttlMs = DEFAULT_TTL_MS,
    nowFn = () => Date.now()
  } = {}) {
    this.maxRecords = Math.max(32, Number(maxRecords) || DEFAULT_MAX_RECORDS);
    this.maxBytes = Math.max(256 * 1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
    this.ttlMs = Math.max(60_000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this.records = new Map();
    this.totalBytes = 0;
    this.stats = {
      stored: 0,
      deduplicated: 0,
      retrievals: 0,
      retrievalHits: 0,
      retrievalMisses: 0,
      evictions: 0
    };
  }

  _prune(now = this.nowFn()) {
    for (const [id, rec] of this.records.entries()) {
      if ((now - rec.lastAccessedAt) > this.ttlMs) {
        this.totalBytes -= rec.bytes;
        this.records.delete(id);
        this.stats.evictions += 1;
      }
    }
    // Evict least-recently-accessed non-pinned source records if over budget.
    while (this.records.size > this.maxRecords || this.totalBytes > this.maxBytes) {
      let oldestKey = null;
      let oldestAccess = Infinity;
      for (const [id, rec] of this.records.entries()) {
        if (rec.pinned) continue;
        if (rec.lastAccessedAt < oldestAccess) {
          oldestAccess = rec.lastAccessedAt;
          oldestKey = id;
        }
      }
      if (!oldestKey) break;
      const target = this.records.get(oldestKey);
      this.totalBytes -= target.bytes;
      this.records.delete(oldestKey);
      this.stats.evictions += 1;
    }
  }

  /**
   * Stores an unmodified original payload in Level 4 (source_records).
   * Deduplicates deterministically by content hash and never overwrites
   * an authoritative source record with a compressed summary.
   */
  storeSource(content, {
    taskId = null,
    category = 'tool_output',
    label = '',
    level = CONTEXT_LEVELS.SOURCE_RECORDS,
    pinned = false,
    metadata = {}
  } = {}) {
    const raw = typeof content === 'string' ? content : JSON.stringify(content);
    const id = makeRecordId(raw);
    const now = this.nowFn();
    const existing = this.records.get(id);
    if (existing) {
      existing.lastAccessedAt = now;
      existing.accessCount += 1;
      if (taskId && !existing.taskIds.has(taskId)) existing.taskIds.add(taskId);
      if (pinned) existing.pinned = true;
      this.stats.deduplicated += 1;
      return {
        id,
        bytes: existing.bytes,
        chars: existing.chars,
        level: existing.level,
        deduplicated: true,
        pointer: `[ref:${id} | ${existing.chars} chars | category=${existing.category}]`
      };
    }

    const bytes = Buffer.byteLength(raw, 'utf8');
    const record = {
      id,
      level,
      category,
      label: String(label || '').slice(0, 120),
      content: raw,
      chars: raw.length,
      bytes,
      taskIds: new Set(taskId ? [taskId] : []),
      pinned: Boolean(pinned),
      isOriginalSource: true,
      compressionLevel: 0,
      createdAt: now,
      lastAccessedAt: now,
      accessCount: 1,
      metadata: metadata && typeof metadata === 'object' ? { ...metadata } : {}
    };
    this.records.set(id, record);
    this.totalBytes += bytes;
    this.stats.stored += 1;
    this._prune(now);

    return {
      id,
      bytes,
      chars: raw.length,
      level,
      deduplicated: false,
      pointer: `[ref:${id} | ${raw.length} chars | category=${category}]`
    };
  }

  /**
   * Retrieves an unmodified original source record by ID, supporting optional
   * line/character slicing for progressive disclosure without dumping huge payloads.
   */
  retrieve(id, { startChar = 0, maxChars = null } = {}) {
    this.stats.retrievals += 1;
    const record = this.records.get(String(id || '').trim());
    if (!record) {
      this.stats.retrievalMisses += 1;
      return null;
    }
    record.lastAccessedAt = this.nowFn();
    record.accessCount += 1;
    this.stats.retrievalHits += 1;
    const start = Math.max(0, Math.floor(Number(startChar) || 0));
    const end = Number.isFinite(maxChars) && maxChars > 0
      ? Math.min(record.chars, start + Math.floor(maxChars))
      : record.chars;
    return {
      id: record.id,
      level: record.level,
      category: record.category,
      label: record.label,
      isOriginalSource: record.isOriginalSource,
      totalChars: record.chars,
      startChar: start,
      endChar: end,
      truncated: end < record.chars,
      content: record.content.slice(start, end),
      metadata: { ...record.metadata }
    };
  }

  /**
   * Searches stored source records by taskId, category, and/or keyword relevance.
   */
  search({ query = '', taskId = null, category = null, limit = 8 } = {}) {
    const terms = String(query || '')
      .toLowerCase()
      .split(/[^a-z0-9_./-]+/)
      .filter(t => t.length >= 2);
    const maxItems = Math.max(1, Math.min(50, Number(limit) || 8));
    const scored = [];
    for (const rec of this.records.values()) {
      if (taskId && !rec.taskIds.has(taskId)) continue;
      if (category && rec.category !== category) continue;
      let score = 0;
      if (terms.length > 0) {
        const hay = `${rec.label}\n${rec.content.slice(0, 6000)}`.toLowerCase();
        for (const term of terms) {
          if (hay.includes(term)) score += 1;
        }
        if (score === 0) continue;
      } else {
        score = 1;
      }
      scored.push({
        id: rec.id,
        level: rec.level,
        category: rec.category,
        label: rec.label,
        chars: rec.chars,
        score,
        preview: rec.content.slice(0, 200),
        lastAccessedAt: rec.lastAccessedAt
      });
    }
    return scored
      .sort((a, b) => b.score - a.score || b.lastAccessedAt - a.lastAccessedAt)
      .slice(0, maxItems);
  }

  /**
   * Organizes candidate segments into explicit hierarchy metadata for inspection
   * and progressive retrieval planning.
   */
  classifyHierarchy(segments = []) {
    const buckets = {
      [CONTEXT_LEVELS.WORKING]: [],
      [CONTEXT_LEVELS.TASK]: [],
      [CONTEXT_LEVELS.LONG_TERM]: [],
      [CONTEXT_LEVELS.SOURCE_RECORDS]: []
    };
    for (const seg of segments) {
      const cat = seg?.category || '';
      if (['system_instruction', 'developer_instruction', 'security_policy', 'tool_schema', 'active_objective'].includes(cat)) {
        buckets[CONTEXT_LEVELS.WORKING].push(seg);
      } else if (['execution_state', 'tool_output'].includes(cat)) {
        buckets[CONTEXT_LEVELS.TASK].push(seg);
      } else if (['persistent_memory', 'relevant_knowledge', 'skills_docs', 'conversation_history'].includes(cat)) {
        buckets[CONTEXT_LEVELS.LONG_TERM].push(seg);
      } else {
        buckets[CONTEXT_LEVELS.SOURCE_RECORDS].push(seg);
      }
    }
    return buckets;
  }

  getStats() {
    return {
      ...this.stats,
      recordCount: this.records.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes
    };
  }
}
