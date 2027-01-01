import os from 'node:os';
import { mkdir, chmod } from 'node:fs/promises';
import { mkdirSync, chmodSync, readdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './security.mjs';
import {
  normalizeTodoList,
  summarizeTodoList,
  applyTodoAction,
  estimateTodoProgressPct
} from '../../agent/todo.mjs';
import {
  normalizeExecutionPlan,
  summarizeExecutionPlan,
  applyExecutionPlanAction,
  estimateExecutionProgressPct,
  projectExecutionPlanToTodos,
  reconcileExecutionPlanWithTodos,
  normalizeOutboundLedger,
  upsertOutboundLedgerEntry,
  summarizeOutboundLedger,
  attachOutboundRefToStep,
  getActiveExecutionStep,
  assertValidTaskTransition
} from '../../agent/task-plan.mjs';
import {
  createEmptyTaskMemory,
  normalizeTaskMemory,
  addTaskMemoryNote,
  recordTaskMemoryProcess,
  queryTaskMemory
} from '../../agent/task-memory.mjs';
import {
  TASK_STATES,
  VALID_TASK_STATES,
  deriveTaskState
} from '../../agent/loop-intervention.mjs';
import {
  structureMemories
} from '../../agent/memory-context.mjs';

const STOP_WORDS = new Set([
  'the','and','for','with','that','this','from','into','then','please','emma','about',
  'what','when','where','how','can','could','would','should','have','has','had','was',
  'were','are','you','your','why','did','does','not','but','all','any','get','got',
  'just','also','there','their','they','them','been','being','will','more','some',
  'than','here','very','much','even','still','well','good','sure','yeah','okay',
  'hello','hey','hi','pls','thx','thanks','tell','know','need','want','think',
  'check','look','find','help','make','give','take','really','actually','maybe',
  'thing','things','something','anything','everything'
]);
// Light stemming so "groups"/"grouped"/"grouping" all match "group".
function stem(term) {
  let value = term;
  if (value.length > 5) value = value.replace(/(ing|ed)$/, '');
  if (value.length > 4 && value.endsWith('es')) return value.slice(0, -2);
  return value.length > 3 && value.endsWith('s') && !value.endsWith('ss') ? value.slice(0, -1) : value;
}
function searchTerms(query) {
  return [...new Set((String(query || '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || []).filter(term => !STOP_WORDS.has(term)).map(stem))];
}
function combineSearchTerms(query = '', keywords = []) {
  const parts = [];
  if (typeof query === 'string' && query.trim()) parts.push(query);
  if (Array.isArray(keywords)) {
    for (const kw of keywords) {
      if (typeof kw === 'string' && kw.trim()) parts.push(kw.trim());
    }
  } else if (typeof keywords === 'string' && keywords.trim()) {
    parts.push(keywords.trim());
  }
  return [...new Set(parts.flatMap(p => searchTerms(p)))].slice(0, 16);
}
function actorPhoneDigits(actorId) {
  const raw = String(actorId || '').trim();
  if (!raw) return '';
  const stripped = raw.startsWith('whatsapp:') ? raw.slice(9) : raw;
  const userPart = stripped.split('@')[0];
  const digits = userPart.replace(/\D/g, '');
  return digits.length >= 6 ? digits : '';
}
function escapeLike(str) {
  return String(str || '').replace(/[\\%_]/g, ch => `\\${ch}`);
}
function relevance(text, terms) {
  if (!terms.length) return 0;
  const value = String(text || '').toLowerCase();
  if (!value) return 0;
  const stemmedTokens = [...new Set((value.match(/[\p{L}\p{N}]{2,}/gu) || []).map(stem))];
  const stemmedSet = new Set(stemmedTokens);
  let matched = 0;
  let score = 0;
  for (const term of terms) {
    if (stemmedSet.has(term)) {
      matched += 1;
      score += Math.min(6, 2 + term.length / 6);
    } else if (value.includes(term)) {
      matched += 1;
      score += Math.min(4, 1 + term.length / 8);
    } else if (term.length >= 5 && stemmedTokens.some(tok => tok.length >= 5 && term.startsWith(tok))) {
      matched += 1;
      score += 1.25;
    }
  }
  if (matched > 0 && terms.length > 1) {
    score += (matched / terms.length) * 1.5;
  }
  return score;
}
function normalizeText(text) { return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }
function recencyBonus(iso) { const days = Math.max(0, (Date.now() - (Date.parse(iso) || 0)) / 86_400_000); return Math.pow(0.5, days / 30); }
function redactMetadata(value) {
  if (Array.isArray(value)) return value.map(redactMetadata);
  if (!value || typeof value !== 'object') return typeof value === 'string' ? redact(value) : value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['base64', 'path'].includes(key))
    .map(([key, item]) => [key, redactMetadata(item)]));
}

export const MEMORY_KINDS = ['preference', 'rule', 'fact', 'person', 'project', 'lesson'];
export const GLOBAL_ACTOR = 'global';

export class Store {
  #stmtCache = new Map();
  #diagInsertCount = 0;
  #convPruneCounters = new Map();
  #changeListeners = new Set();
  #triggerCache = null;

  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
  }

  onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  #emitChange(topic, payload = null) {
    for (const listener of this.#changeListeners) {
      try { listener(topic, payload); } catch {}
    }
  }

  stmt(sql) {
    if (!this.db) throw new Error('Database is not open.');
    let cached = this.#stmtCache.get(sql);
    if (cached) return cached;
    cached = this.db.prepare(sql);
    if (this.#stmtCache.size >= 512) {
      const oldest = this.#stmtCache.keys().next().value;
      if (oldest !== undefined) this.#stmtCache.delete(oldest);
    }
    this.#stmtCache.set(sql, cached);
    return cached;
  }

  transaction(fn) {
    if (!this.db) throw new Error('Database is not open.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  async open() {
    await mkdir(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.#stmtCache.clear();
    this.#triggerCache = null;
    this.db = new DatabaseSync(this.dbPath);
    const totalMemMb = Math.max(256, Math.round(os.totalmem() / (1024 * 1024)));
    // Scale SQLite cache & mmap proportionally to system RAM so DB reads/writes stay hyper-fast without starving low-RAM hosts.
    const cacheSizeKb = Math.min(131072, Math.max(16384, Math.round(totalMemMb * 4)));
    const mmapSizeBytes = totalMemMb >= 4096
      ? 268_435_456
      : totalMemMb >= 1024
        ? 134_217_728
        : 33_554_432;
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA temp_store=MEMORY;
      PRAGMA cache_size=-${cacheSizeKb};
      PRAGMA mmap_size=${mmapSizeBytes};
      PRAGMA wal_autocheckpoint=1000;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        state TEXT NOT NULL,
        mode TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        session_hint TEXT,
        last_error_code TEXT
      );
      CREATE TABLE IF NOT EXISTS diagnostics (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        level TEXT NOT NULL,
        code TEXT NOT NULL,
        summary TEXT NOT NULL,
        correlation_id TEXT,
        details_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        correlation_id TEXT,
        details_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        checkpoint_json TEXT,
        approved_plan_hash TEXT,
        result TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_traces (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        step_id TEXT,
        event TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS saved_errors (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        task_id TEXT,
        conversation_id TEXT,
        step INTEGER,
        source TEXT NOT NULL,
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        details_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS saved_errors_created ON saved_errors(created_at DESC);
      CREATE INDEX IF NOT EXISTS saved_errors_task ON saved_errors(task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS saved_errors_conv ON saved_errors(conversation_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS agent_memory (
        actor_id TEXT NOT NULL,
        memory_key TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        trust_level TEXT NOT NULL DEFAULT 'external_content',
        memory_class TEXT NOT NULL DEFAULT 'observed_fact',
        provenance_json TEXT,
        PRIMARY KEY(actor_id, memory_key)
      );
      CREATE TABLE IF NOT EXISTS agent_episodes (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        goal TEXT NOT NULL,
        outcome TEXT NOT NULL,
        completed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT,
        sender_role TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        message_type TEXT NOT NULL DEFAULT 'text',
        metadata_json TEXT,
        message_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound_messages (
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        task_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(conversation_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS outbound_messages (
        dedupe_key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        inbound_message_id TEXT,
        task_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        sent_message_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_person_links (
        owner_actor_id TEXT NOT NULL,
        person_actor_id TEXT NOT NULL,
        person_label TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(owner_actor_id, person_actor_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        owner_actor_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        cron_expression TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        next_run_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        last_run_at TEXT,
        last_task_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_rate_profiles (
        pool_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        account_scope TEXT NOT NULL DEFAULT 'default',
        model_scope TEXT NOT NULL DEFAULT '*',
        share_pool_across_models INTEGER NOT NULL DEFAULT 1,
        mode TEXT NOT NULL DEFAULT 'adaptive',
        confirmed_limits_json TEXT NOT NULL DEFAULT '{}',
        local_usage_json TEXT NOT NULL DEFAULT '{}',
        adaptive_state_json TEXT NOT NULL DEFAULT '{}',
        cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
        cooldown_source TEXT NOT NULL DEFAULT 'unknown',
        last_throttle_json TEXT,
        health TEXT NOT NULL DEFAULT 'healthy',
        last_observed_at_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_rate_reservations (
        id TEXT PRIMARY KEY,
        pool_key TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        owner_instance TEXT,
        task_id TEXT,
        priority TEXT NOT NULL DEFAULT 'normal',
        est_input_tokens INTEGER NOT NULL DEFAULT 0,
        est_output_tokens INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api_rate_reservations_pool_exp ON api_rate_reservations(pool_key, expires_at_ms);
      CREATE TABLE IF NOT EXISTS api_rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pool_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        action TEXT NOT NULL,
        reason TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api_rate_events_pool_created ON api_rate_events(pool_key, id DESC);
      CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(status, next_run_at);
      CREATE INDEX IF NOT EXISTS memory_person_links_owner_chat ON memory_person_links(owner_actor_id, conversation_id);
      CREATE INDEX IF NOT EXISTS agent_episodes_actor_completed ON agent_episodes(actor_id, completed_at DESC);
      CREATE INDEX IF NOT EXISTS conversation_messages_conv_created ON conversation_messages(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS inbound_messages_status_updated ON inbound_messages(status, updated_at);
      CREATE INDEX IF NOT EXISTS outbound_messages_status_updated ON outbound_messages(status, updated_at);
      INSERT OR IGNORE INTO pairing_state(singleton,state,mode,updated_at,session_hint,last_error_code)
      VALUES (1,'unpaired','baileys',datetime('now'),'No WhatsApp session is paired.',NULL);
    `);
    this.migrate();
    try { this.recoverStaleApiReservations(Date.now()); } catch {}
    await chmod(this.dbPath, 0o600).catch(() => {});
    return this;
  }

  // Additive, idempotent migrations: existing databases keep their data and gain the richer memory schema.
  ensureColumns(table, columns) {
    const existing = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
    for (const [name, definition] of Object.entries(columns)) if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }

  migrate() {
    this.ensureColumns('conversation_messages', {
      message_type: "TEXT NOT NULL DEFAULT 'text'",
      metadata_json: 'TEXT'
    });
    this.ensureColumns('agent_memory', {
      kind: "TEXT NOT NULL DEFAULT 'fact'",
      importance: 'INTEGER NOT NULL DEFAULT 3',
      pinned: 'INTEGER NOT NULL DEFAULT 0',
      source: "TEXT NOT NULL DEFAULT 'agent'",
      created_at: 'TEXT',
      last_used_at: 'TEXT',
      use_count: 'INTEGER NOT NULL DEFAULT 0',
      trust_level: "TEXT NOT NULL DEFAULT 'external_content'",
      memory_class: "TEXT NOT NULL DEFAULT 'observed_fact'",
      provenance_json: 'TEXT'
    });
    this.db.exec("UPDATE agent_memory SET created_at = updated_at WHERE created_at IS NULL");
    this.ensureColumns('tasks', {
      result_type: "TEXT DEFAULT 'final'",
      title: 'TEXT',
      priority: "TEXT NOT NULL DEFAULT 'normal'",
      parent_task_id: 'TEXT',
      progress_pct: 'INTEGER NOT NULL DEFAULT 0',
      progress_note: 'TEXT',
      tags_json: "TEXT NOT NULL DEFAULT '[]'",
      notes_json: "TEXT NOT NULL DEFAULT '[]'",
      control_signal: "TEXT NOT NULL DEFAULT 'none'",
      due_at: 'TEXT',
      started_at: 'TEXT',
      completed_at: 'TEXT',
      todo_json: "TEXT NOT NULL DEFAULT '[]'",
      execution_plan_json: "TEXT NOT NULL DEFAULT '[]'",
      outbound_log_json: "TEXT NOT NULL DEFAULT '[]'",
      retry_count: 'INTEGER NOT NULL DEFAULT 0',
      pause_reason: 'TEXT',
      task_memory_json: 'TEXT',
      task_state: 'TEXT'
    });
    this.ensureColumns('agent_episodes', { status: "TEXT NOT NULL DEFAULT 'completed'", error_code: 'TEXT', conversation_id: 'TEXT' });
    this.ensureColumns('api_rate_profiles', { cooldown_source: "TEXT NOT NULL DEFAULT 'unknown'" });
    this.ensureColumns('api_rate_reservations', { owner_instance: 'TEXT' });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_reading_priorities (
        chat_id TEXT PRIMARY KEY,
        priority TEXT NOT NULL DEFAULT 'normal',
        reason TEXT,
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_message_at TEXT,
        last_read_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbound_media (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        message_id TEXT,
        sender_id TEXT,
        sender_name TEXT,
        kind TEXT NOT NULL,
        file_name TEXT,
        mimetype TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        file_path TEXT NOT NULL,
        caption TEXT,
        is_view_once INTEGER NOT NULL DEFAULT 0,
        downloaded INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sticker_packs (
        id TEXT PRIMARY KEY,
        owner_actor_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        command TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_actor_id, slug)
      );
      CREATE TABLE IF NOT EXISTS sticker_pack_items (
        id TEXT PRIMARY KEY,
        pack_id TEXT NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_name TEXT,
        mimetype TEXT,
        source_message_id TEXT,
        use_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        UNIQUE(pack_id, file_path)
      );
      CREATE INDEX IF NOT EXISTS sticker_pack_items_pack_kind ON sticker_pack_items(pack_id, kind, created_at DESC);
      CREATE TABLE IF NOT EXISTS quick_action_stats (
        slug TEXT PRIMARY KEY,
        run_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        last_run_at TEXT,
        last_error_code TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quick_action_runs (
        run_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL,
        status TEXT NOT NULL,
        actor_id TEXT,
        conversation_id TEXT,
        task_id TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms INTEGER,
        error_code TEXT,
        failure_step TEXT,
        repair_suggestion TEXT
      );
      CREATE TABLE IF NOT EXISTS workflow_candidates (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        conversation_id TEXT,
        goal TEXT NOT NULL,
        workflow_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        failure_count INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        repair_suggestion TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workflow_candidates_status_updated ON workflow_candidates(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS quick_action_runs_status_started ON quick_action_runs(status, started_at);
      CREATE TABLE IF NOT EXISTS whatsapp_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        direction TEXT NOT NULL DEFAULT 'inbound',
        socket_event TEXT,
        protocol_type TEXT,
        operation TEXT,
        conversation_id TEXT,
        actor_jid TEXT,
        actor_name TEXT,
        action TEXT,
        subject TEXT,
        summary TEXT NOT NULL,
        message_id TEXT,
        participants_json TEXT NOT NULL DEFAULT '[]',
        data_json TEXT NOT NULL DEFAULT '{}',
        actionable INTEGER NOT NULL DEFAULT 0,
        from_self INTEGER NOT NULL DEFAULT 0,
        handled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS whatsapp_triggers (
        id TEXT PRIMARY KEY,
        owner_actor_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        event_type TEXT NOT NULL DEFAULT '*',
        conditions_json TEXT NOT NULL DEFAULT '[]',
        actions_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        bypass_agent INTEGER NOT NULL DEFAULT 0,
        bypass_read_mode INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_actor_id, conversation_id, name)
      );
      CREATE TABLE IF NOT EXISTS whatsapp_trigger_runs (
        trigger_id TEXT NOT NULL REFERENCES whatsapp_triggers(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(trigger_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS whatsapp_triggers_scope ON whatsapp_triggers(owner_actor_id, conversation_id, enabled);
      CREATE INDEX IF NOT EXISTS agent_memory_actor_kind ON agent_memory(actor_id, kind);
      CREATE INDEX IF NOT EXISTS agent_episodes_conv_completed ON agent_episodes(conversation_id, completed_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_conversation_created ON tasks(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS tasks_actor_status ON tasks(actor_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS task_traces_task_created ON task_traces(task_id, created_at);
      CREATE TABLE IF NOT EXISTS agent_lessons (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        conversation_id TEXT,
        scope TEXT NOT NULL DEFAULT 'actor',
        domain TEXT NOT NULL DEFAULT 'general',
        trigger_pattern TEXT NOT NULL,
        error_code TEXT,
        tool_name TEXT,
        lesson TEXT NOT NULL,
        resolution TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.65,
        success_count INTEGER NOT NULL DEFAULT 1,
        failure_count INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'auto_recovery',
        last_applied_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_lessons_actor_conf ON agent_lessons(actor_id, confidence DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS agent_lessons_code_tool ON agent_lessons(error_code, tool_name);
      CREATE INDEX IF NOT EXISTS agent_lessons_conv_conf ON agent_lessons(conversation_id, confidence DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS chat_reading_priorities_rank ON chat_reading_priorities(priority, unread_count DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS inbound_media_conv_created ON inbound_media(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS inbound_media_msg_id ON inbound_media(message_id);
      CREATE INDEX IF NOT EXISTS whatsapp_events_created ON whatsapp_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS whatsapp_events_conv_created ON whatsapp_events(conversation_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS task_reflections (
        id TEXT PRIMARY KEY,
        reflection_key TEXT NOT NULL,
        task_id TEXT,
        actor_id TEXT NOT NULL,
        conversation_id TEXT,
        goal TEXT NOT NULL,
        destination TEXT NOT NULL DEFAULT 'none',
        target_kind TEXT,
        target_id TEXT,
        requires_approval INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'saved',
        version INTEGER NOT NULL DEFAULT 1,
        previous_summary TEXT,
        summary TEXT NOT NULL,
        lesson TEXT,
        resolution TEXT,
        reusability_score REAL NOT NULL DEFAULT 0,
        efficiency_score REAL NOT NULL DEFAULT 1,
        optimal INTEGER NOT NULL DEFAULT 1,
        confidence REAL NOT NULL DEFAULT 0.5,
        confidence_tier TEXT NOT NULL DEFAULT 'hypothesis',
        payload_json TEXT NOT NULL DEFAULT '{}',
        reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS task_reflections_actor_key ON task_reflections(actor_id, reflection_key);
      CREATE INDEX IF NOT EXISTS task_reflections_status_updated ON task_reflections(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS task_reflections_dest_updated ON task_reflections(destination, updated_at DESC);
      CREATE TABLE IF NOT EXISTS capability_notifications (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        task_id TEXT,
        actor_id TEXT,
        conversation_id TEXT,
        kind TEXT NOT NULL,
        action TEXT NOT NULL,
        title TEXT NOT NULL,
        why_useful TEXT NOT NULL,
        future_capability TEXT NOT NULL,
        message TEXT NOT NULL,
        confidence_tier TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        validated INTEGER NOT NULL DEFAULT 1,
        delivered_to_user INTEGER NOT NULL DEFAULT 0,
        delivered_to_owner INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS capability_notifications_created ON capability_notifications(created_at DESC);
      CREATE TABLE IF NOT EXISTS system_repair_notifications (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        task_id TEXT,
        actor_id TEXT,
        conversation_id TEXT,
        category TEXT NOT NULL,
        repair_status TEXT NOT NULL,
        problem TEXT NOT NULL,
        cause TEXT,
        action_taken TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0,
        verification_summary TEXT,
        further_intervention TEXT,
        backup_path TEXT,
        message TEXT NOT NULL,
        delivered_to_user INTEGER NOT NULL DEFAULT 0,
        delivered_to_owner INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS system_repair_notifications_created ON system_repair_notifications(created_at DESC);
      CREATE INDEX IF NOT EXISTS system_repair_notifications_status ON system_repair_notifications(repair_status, category, created_at DESC);
      CREATE TABLE IF NOT EXISTS wa_modules (
        id TEXT PRIMARY KEY,
        owner_actor_id TEXT NOT NULL DEFAULT 'local-owner',
        name TEXT NOT NULL,
        entry TEXT NOT NULL,
        dir TEXT NOT NULL DEFAULT '.',
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        bypass_read_mode INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT 'global',
        scope_targets_json TEXT NOT NULL DEFAULT '[]',
        timeout_ms INTEGER NOT NULL DEFAULT 15000,
        max_consecutive_errors INTEGER NOT NULL DEFAULT 10,
        version INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        last_error_at TEXT,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wa_module_state (
        module_id TEXT NOT NULL REFERENCES wa_modules(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL DEFAULT 'null',
        updated_at TEXT NOT NULL,
        PRIMARY KEY(module_id, key)
      );
      CREATE TABLE IF NOT EXISTS wa_module_logs (
        id TEXT PRIMARY KEY,
        module_id TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        event_name TEXT,
        message TEXT NOT NULL DEFAULT '',
        data_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS wa_module_logs_mod_created ON wa_module_logs(module_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS wa_module_logs_created ON wa_module_logs(created_at DESC);
      CREATE TABLE IF NOT EXISTS task_comm_queue (
        dedupe_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'whatsapp',
        event_type TEXT NOT NULL DEFAULT 'progress',
        text TEXT NOT NULL,
        quote_message_id TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 4,
        next_attempt_at TEXT NOT NULL,
        sent_message_id TEXT,
        last_error TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_comm_queue_due ON task_comm_queue(status, next_attempt_at);
      CREATE INDEX IF NOT EXISTS task_comm_queue_task ON task_comm_queue(task_id, created_at DESC);
    `);
    this.ensureColumns('wa_modules', {
      scope: "TEXT NOT NULL DEFAULT 'global'",
      scope_targets_json: "TEXT NOT NULL DEFAULT '[]'"
    });
    this.ensureColumns('agent_lessons', {
      confidence_tier: "TEXT NOT NULL DEFAULT 'likely'",
      version: 'INTEGER NOT NULL DEFAULT 1',
      previous_resolution: 'TEXT',
      review_status: "TEXT NOT NULL DEFAULT 'active'"
    });
    this.ensureColumns('quick_action_runs', {
      failure_step: 'TEXT',
      repair_suggestion: 'TEXT'
    });
    this.ensureColumns('whatsapp_events', {
      direction: "TEXT NOT NULL DEFAULT 'inbound'",
      socket_event: 'TEXT',
      protocol_type: 'TEXT',
      operation: 'TEXT',
      message_id: 'TEXT'
    });
    this.ensureColumns('scheduled_tasks', {
      action_type: "TEXT NOT NULL DEFAULT 'auto'",
      action_payload: 'TEXT'
    });
    this.ensureColumns('whatsapp_triggers', {
      bypass_agent: 'INTEGER NOT NULL DEFAULT 0',
      bypass_read_mode: 'INTEGER NOT NULL DEFAULT 0'
    });
    this.db.exec('CREATE INDEX IF NOT EXISTS whatsapp_events_dir_created ON whatsapp_events(direction, created_at DESC);');
    this.db.exec('CREATE INDEX IF NOT EXISTS conversation_messages_conv_msgid ON conversation_messages(conversation_id, message_id);');
    this.db.exec('CREATE INDEX IF NOT EXISTS conversation_messages_created ON conversation_messages(created_at DESC);');
    this.db.exec('CREATE INDEX IF NOT EXISTS conversation_messages_sender ON conversation_messages(sender_id);');
  }

  getSetting(key) {
    const row = this.stmt('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value_json) : undefined;
  }

  setSetting(key, value) {
    this.stmt(`INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
      .run(key, JSON.stringify(value), new Date().toISOString());
    this.#emitChange('settings', { key });
  }

  getSettings() {
    return Object.fromEntries(this.stmt('SELECT key,value_json FROM settings ORDER BY key').all()
      .map(row => [row.key, JSON.parse(row.value_json)]));
  }

  getPairing() {
    return this.stmt('SELECT state,mode,updated_at AS updatedAt,session_hint AS sessionHint,last_error_code AS lastErrorCode FROM pairing_state WHERE singleton=1').get();
  }

  setPairing({ state, mode = 'baileys', sessionHint = null, lastErrorCode = null }) {
    this.stmt(`UPDATE pairing_state SET state=?,mode=?,updated_at=?,session_hint=?,last_error_code=? WHERE singleton=1`)
      .run(state, mode, new Date().toISOString(), sessionHint ? redact(sessionHint) : null, lastErrorCode);
    this.#emitChange('pairing', { state, mode });
  }

  diagnostic({ level = 'info', code, summary, correlationId = null, details = {} }) {
    const id = crypto.randomUUID();
    const safeDetails = Object.fromEntries(Object.entries(details).map(([k, v]) => [redact(k), redact(v)]));
    this.stmt(`INSERT INTO diagnostics(id,created_at,level,code,summary,correlation_id,details_json) VALUES(?,?,?,?,?,?,?)`)
      .run(id, new Date().toISOString(), level, redact(code), redact(summary), correlationId, JSON.stringify(safeDetails));
    this.#diagInsertCount += 1;
    if (this.#diagInsertCount >= 25) {
      this.#diagInsertCount = 0;
      this.stmt(`DELETE FROM diagnostics WHERE id NOT IN (SELECT id FROM diagnostics ORDER BY created_at DESC LIMIT 300)`).run();
    }
    return id;
  }

  listDiagnostics(limit = 100) {
    return this.stmt('SELECT id,created_at AS createdAt,level,code,summary,correlation_id AS correlationId,details_json AS detailsJson FROM diagnostics ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(300, limit))).map(row => ({ ...row, details: JSON.parse(row.detailsJson), detailsJson: undefined }));
  }

  audit({ action, outcome = 'success', correlationId = null, details = {} }) {
    this.stmt(`INSERT INTO audit_events(id,created_at,action,outcome,correlation_id,details_json) VALUES(?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), new Date().toISOString(), redact(action), redact(outcome), correlationId,
        JSON.stringify(Object.fromEntries(Object.entries(details).map(([k, v]) => [redact(k), redact(v)]))));
  }

  listSecurityEvents(limit = 100) {
    return this.stmt("SELECT id,created_at AS createdAt,action,outcome,correlation_id AS correlationId,details_json AS detailsJson FROM audit_events WHERE action LIKE 'security.%' ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(300, Number(limit) || 100)))
      .map(row => ({ ...row, details: JSON.parse(row.detailsJson || '{}'), detailsJson: undefined }));
  }

  deriveTaskTitle(goal, explicitTitle = null) {
    if (typeof explicitTitle === 'string' && explicitTitle.trim()) return redact(explicitTitle.trim()).slice(0, 140);
    const cleaned = String(goal || '').replace(/^\[[^\]]+\]:\s*/, '').replace(/\s+/g, ' ').trim();
    return redact(cleaned).slice(0, 120) || 'Untitled task';
  }

  normalizeTaskPriority(priority) {
    const p = String(priority || 'normal').trim().toLowerCase();
    return ['low', 'normal', 'high', 'urgent'].includes(p) ? p : 'normal';
  }

  normalizeTaskTags(tags) {
    if (!Array.isArray(tags)) return [];
    return [...new Set(tags.map(t => String(t || '').trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 12);
  }

  formatTaskRow(row, { includeCheckpoint = true } = {}) {
    if (!row) return null;
    let parsedCp = null;
    if (row.checkpointJson) {
      try { parsedCp = JSON.parse(row.checkpointJson); } catch { parsedCp = null; }
    }
    const out = {
      id: row.id,
      ref: String(row.id).slice(0, 8),
      conversationId: row.conversationId,
      actorId: row.actorId,
      actorRole: row.actorRole,
      title: row.title || this.deriveTaskTitle(row.goal),
      goal: row.goal,
      status: row.status,
      taskState: deriveTaskState({ ...row, checkpoint: parsedCp }),
      priority: row.priority || 'normal',
      parentTaskId: row.parentTaskId || null,
      progressPct: Number.isFinite(Number(row.progressPct)) ? Math.max(0, Math.min(100, Number(row.progressPct))) : 0,
      progressNote: row.progressNote || null,
      tags: row.tagsJson ? JSON.parse(row.tagsJson) : [],
      notes: row.notesJson ? JSON.parse(row.notesJson) : [],
      todoList: (() => {
        if (!row.todoJson) return [];
        try { return normalizeTodoList(JSON.parse(row.todoJson)); } catch { return []; }
      })(),
      executionPlan: (() => {
        if (!row.executionPlanJson) return [];
        try { return normalizeExecutionPlan(JSON.parse(row.executionPlanJson)); } catch { return []; }
      })(),
      outboundLog: (() => {
        if (!row.outboundLogJson) return [];
        try { return normalizeOutboundLedger(JSON.parse(row.outboundLogJson)); } catch { return []; }
      })(),
      taskMemory: (() => {
        if (!row.taskMemoryJson) return createEmptyTaskMemory();
        try { return normalizeTaskMemory(JSON.parse(row.taskMemoryJson)); } catch { return createEmptyTaskMemory(); }
      })(),
      retryCount: Number.isFinite(Number(row.retryCount)) ? Math.max(0, Number(row.retryCount)) : 0,
      pauseReason: row.pauseReason || null,
      controlSignal: row.controlSignal || 'none',
      dueAt: row.dueAt || null,
      startedAt: row.startedAt || null,
      completedAt: row.completedAt || null,
      approvedPlanHash: row.approvedPlanHash || null,
      result: row.result ?? null,
      resultType: row.resultType || 'final',
      errorCode: row.errorCode || null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
    out.todoSummary = summarizeTodoList(out.todoList);
    out.planSummary = summarizeExecutionPlan(out.executionPlan);
    out.outboundSummary = summarizeOutboundLedger(out.outboundLog);
    if (includeCheckpoint) {
      out.checkpoint = parsedCp;
    }
    return out;
  }

  createTask({ goal, actorId, actorRole, conversationId, title = null, priority = 'normal', parentTaskId = null, tags = [], todoList = [], executionPlan = [], outboundLog = [], checkpoint = null, dueAt = null, status = 'queued' }) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const safeTitle = this.deriveTaskTitle(goal, title);
    const safePriority = this.normalizeTaskPriority(priority);
    const safeTags = this.normalizeTaskTags(tags);
    const safeExecutionPlan = normalizeExecutionPlan(executionPlan, { now, redactFn: redact });
    const safeTodoList = todoList.length > 0
      ? normalizeTodoList(todoList, { now, redactFn: redact })
      : (safeExecutionPlan.length > 0 ? projectExecutionPlanToTodos(safeExecutionPlan, { now, redactFn: redact }) : []);
    const safeOutboundLog = normalizeOutboundLedger(outboundLog, { redactFn: redact });
    const safeStatus = ['queued', 'paused'].includes(status) ? status : 'queued';
    let resolvedParent = null;
    if (parentTaskId) {
      resolvedParent = this.findTask(parentTaskId) || (this.getTask(parentTaskId)?.id || null);
    }
    this.stmt(`
      INSERT INTO tasks(id,conversation_id,actor_id,actor_role,goal,status,title,priority,parent_task_id,progress_pct,tags_json,notes_json,todo_json,execution_plan_json,outbound_log_json,retry_count,pause_reason,control_signal,due_at,checkpoint_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,'[]',?,?,?,0,NULL,'none',?,?,?,?)
    `).run(
      id, conversationId, actorId, actorRole, goal, safeStatus, safeTitle, safePriority,
      resolvedParent, 0, JSON.stringify(safeTags), JSON.stringify(safeTodoList), JSON.stringify(safeExecutionPlan), JSON.stringify(safeOutboundLog), dueAt ? String(dueAt).slice(0, 64) : null,
      checkpoint && typeof checkpoint === 'object' ? JSON.stringify(checkpoint) : null, now, now
    );
    this.audit({ action: 'agent.task.create', correlationId: id, details: { actorId, actorRole, priority: safePriority, status: safeStatus, parentTaskId: resolvedParent || undefined, goalLength: goal.length, todoCount: safeTodoList.length, planSteps: safeExecutionPlan.length } });
    try {
      this.addTaskTrace({ taskId: id, event: 'task.created', details: { goal: String(goal).slice(0, 300), priority: safePriority, actorId, conversationId } });
    } catch {}
    this.#emitChange('task', { id, status: safeStatus });
    return this.getTask(id);
  }

  getTask(id) {
    const row = this.stmt(`
      SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,
             task_state AS taskState,title,priority,parent_task_id AS parentTaskId,progress_pct AS progressPct,progress_note AS progressNote,
             tags_json AS tagsJson,notes_json AS notesJson,todo_json AS todoJson,
             execution_plan_json AS executionPlanJson,outbound_log_json AS outboundLogJson,
             task_memory_json AS taskMemoryJson,
             retry_count AS retryCount,pause_reason AS pauseReason,
             control_signal AS controlSignal,due_at AS dueAt,
             started_at AS startedAt,completed_at AS completedAt,checkpoint_json AS checkpointJson,
             approved_plan_hash AS approvedPlanHash,result,result_type AS resultType,error_code AS errorCode,
             created_at AS createdAt,updated_at AS updatedAt
      FROM tasks WHERE id=?
    `).get(id);
    return this.formatTaskRow(row, { includeCheckpoint: true });
  }

  getTaskDepth(id) {
    let depth = 0;
    let current = this.getTask(id);
    const seen = new Set();
    while (current?.parentTaskId && !seen.has(current.parentTaskId) && depth < 10) {
      seen.add(current.parentTaskId);
      depth += 1;
      current = this.getTask(current.parentTaskId);
    }
    return depth;
  }

  listTasks(limitOrOpts = 50) {
    const opts = typeof limitOrOpts === 'number'
      ? { limit: limitOrOpts, legacyOrder: true }
      : (limitOrOpts && typeof limitOrOpts === 'object' ? limitOrOpts : { limit: 50, legacyOrder: true });
    const cap = Math.max(1, Math.min(100, Number(opts.limit) || 50));
    const where = [];
    const params = [];
    if (opts.status && typeof opts.status === 'string') {
      where.push('status=?');
      params.push(opts.status.trim().toLowerCase());
    } else if (Array.isArray(opts.statuses) && opts.statuses.length) {
      const list = opts.statuses.map(s => String(s || '').trim().toLowerCase()).filter(Boolean).slice(0, 8);
      if (list.length) {
        where.push(`status IN (${list.map(() => '?').join(',')})`);
        params.push(...list);
      }
    } else if (opts.includeCompleted === false) {
      where.push("status IN ('queued','running','reasoning_intervention','recovering','paused')");
    }
    if (opts.taskState && typeof opts.taskState === 'string') {
      where.push('task_state=?');
      params.push(opts.taskState.trim().toLowerCase());
    }
    if (opts.actorId) {
      where.push('actor_id=?');
      params.push(String(opts.actorId).slice(0, 160));
    }
    if (opts.conversationId) {
      where.push('conversation_id=?');
      params.push(String(opts.conversationId).slice(0, 200));
    }
    if (opts.parentTaskId) {
      where.push('parent_task_id=?');
      params.push(String(opts.parentTaskId).slice(0, 80));
    }
    if (opts.priority) {
      where.push('priority=?');
      params.push(this.normalizeTaskPriority(opts.priority));
    }
    if (opts.query && String(opts.query).trim()) {
      const needle = `%${String(opts.query).trim().toLowerCase().slice(0, 120)}%`;
      where.push("(lower(goal) LIKE ? OR lower(COALESCE(title,'')) LIKE ? OR lower(COALESCE(progress_note,'')) LIKE ?)");
      params.push(needle, needle, needle);
    }
    const orderSql = opts.legacyOrder
      ? 'ORDER BY updated_at DESC'
      : `ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'recovering' THEN 0 WHEN 'reasoning_intervention' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 WHEN 'failed' THEN 3 WHEN 'completed' THEN 4 ELSE 5 END,
                  CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                  updated_at DESC`;
    const rows = this.db.prepare(`
      SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,
             task_state AS taskState,title,priority,parent_task_id AS parentTaskId,progress_pct AS progressPct,progress_note AS progressNote,
             tags_json AS tagsJson,notes_json AS notesJson,todo_json AS todoJson,
             execution_plan_json AS executionPlanJson,outbound_log_json AS outboundLogJson,
             task_memory_json AS taskMemoryJson,
             retry_count AS retryCount,pause_reason AS pauseReason,
             control_signal AS controlSignal,due_at AS dueAt,
             started_at AS startedAt,completed_at AS completedAt,checkpoint_json AS checkpointJson,
             approved_plan_hash AS approvedPlanHash,result,result_type AS resultType,error_code AS errorCode,
             created_at AS createdAt,updated_at AS updatedAt
      FROM tasks
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ${orderSql}
      LIMIT ?
    `).all(...params, cap);
    return rows.map(row => this.formatTaskRow(row, { includeCheckpoint: Boolean(opts.includeCheckpoint) }));
  }

  createScheduledTask({ ownerActorId, conversationId, goal, cronExpression = null, timezone = 'UTC', nextRunAt, actionType = 'auto', actionPayload = null }) {
    const id = crypto.randomUUID(); const now = new Date().toISOString();
    const safeType = ['auto', 'send_text', 'quick_action', 'operation', 'tool', 'agent'].includes(String(actionType || 'auto').toLowerCase())
      ? String(actionType || 'auto').toLowerCase()
      : 'auto';
    const payloadJson = actionPayload && typeof actionPayload === 'object' ? JSON.stringify(actionPayload).slice(0, 20_000) : null;
    this.stmt(`INSERT INTO scheduled_tasks(id,owner_actor_id,conversation_id,goal,cron_expression,timezone,next_run_at,action_type,action_payload,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'active',?,?)`).run(id, ownerActorId, conversationId, goal, cronExpression, timezone, nextRunAt, safeType, payloadJson, now, now);
    this.audit({ action: 'agent.schedule.create', correlationId: id, details: { ownerActorId, conversationId, goalLength: goal.length, recurring: Boolean(cronExpression), actionType: safeType } });
    this.#emitChange('schedule', { id });
    return this.getScheduledTask(id, ownerActorId);
  }

  #formatScheduledTask(row) {
    if (!row) return null;
    let parsedPayload = null;
    if (row.actionPayload) {
      try { parsedPayload = JSON.parse(row.actionPayload); } catch { parsedPayload = null; }
    }
    return {
      ...row,
      actionType: row.actionType || 'auto',
      actionPayload: parsedPayload
    };
  }

  getScheduledTask(id, ownerActorId) {
    const row = this.stmt(`SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt,action_type AS actionType,action_payload AS actionPayload,status,last_run_at AS lastRunAt,last_task_id AS lastTaskId,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt FROM scheduled_tasks WHERE id=? AND owner_actor_id=?`).get(id, ownerActorId);
    return this.#formatScheduledTask(row);
  }

  listScheduledTasks(ownerActorId, limit = 50) {
    return this.stmt(`SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt,action_type AS actionType,action_payload AS actionPayload,status,last_run_at AS lastRunAt,last_task_id AS lastTaskId,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt FROM scheduled_tasks WHERE owner_actor_id=? ORDER BY next_run_at LIMIT ?`).all(ownerActorId, Math.max(1, Math.min(100, limit))).map(r => this.#formatScheduledTask(r));
  }

  getNextScheduledRunAt() {
    const row = this.stmt(`SELECT MIN(next_run_at) AS nextRunAt FROM scheduled_tasks WHERE status='active'`).get();
    return row?.nextRunAt || null;
  }

  updateScheduledTask(id, ownerActorId, patch = {}) {
    const map = { status: 'status', nextRunAt: 'next_run_at', lastRunAt: 'last_run_at', lastTaskId: 'last_task_id', lastError: 'last_error' };
    const fields = []; const values = [];
    for (const [key, column] of Object.entries(map)) if (Object.hasOwn(patch, key)) { fields.push(`${column}=?`); values.push(patch[key]); }
    if (!fields.length) return this.getScheduledTask(id, ownerActorId);
    fields.push('updated_at=?'); values.push(new Date().toISOString(), id, ownerActorId);
    this.stmt(`UPDATE scheduled_tasks SET ${fields.join(',')} WHERE id=? AND owner_actor_id=?`).run(...values);
    this.#emitChange('schedule', { id });
    return this.getScheduledTask(id, ownerActorId);
  }

  claimDueScheduledTasks(now = new Date().toISOString(), limit = 64) {
    const cleanLimit = Math.max(1, Math.min(1000, Number(limit) || 64));
    return this.transaction(() => {
      const due = this.stmt(`SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt,action_type AS actionType,action_payload AS actionPayload FROM scheduled_tasks WHERE status='active' AND next_run_at<=? ORDER BY next_run_at LIMIT ?`).all(now, cleanLimit);
      if (!due.length) return [];
      const claim = this.stmt(`UPDATE scheduled_tasks SET status='running',updated_at=? WHERE id=? AND status='active' AND next_run_at<=?`);
      return due.filter(row => claim.run(now, row.id, now).changes === 1).map(r => this.#formatScheduledTask(r));
    });
  }

  listRunningScheduledTasks() {
    return this.stmt(`SELECT id,owner_actor_id AS ownerActorId,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt FROM scheduled_tasks WHERE status='running'`).all();
  }

  recoverScheduledTask(id, ownerActorId, { status, nextRunAt = null, error = 'EMMA restarted during the previous scheduled run; the occurrence was skipped to avoid duplicate actions.' }) {
    this.stmt(`UPDATE scheduled_tasks SET status=?,next_run_at=COALESCE(?,next_run_at),last_error=?,updated_at=? WHERE id=? AND owner_actor_id=? AND status='running'`)
      .run(status, nextRunAt, error, new Date().toISOString(), id, ownerActorId);
    return this.getScheduledTask(id, ownerActorId);
  }

  finishScheduledTask(id, ownerActorId, { status, nextRunAt = null, taskId = null, error = null, ranAt = new Date().toISOString() }) {
    this.stmt(`UPDATE scheduled_tasks SET status=?,next_run_at=COALESCE(?,next_run_at),last_run_at=?,last_task_id=?,last_error=?,updated_at=? WHERE id=? AND owner_actor_id=? AND status='running'`)
      .run(status, nextRunAt, ranAt, taskId, error ? String(error).slice(0, 500) : null, new Date().toISOString(), id, ownerActorId);
    this.#emitChange('schedule', { id, status });
    return this.getScheduledTask(id, ownerActorId);
  }

  updateTask(id, patch) {
    const fields = []; const values = [];
    const now = new Date().toISOString();
    const map = {
      status: 'status',
      taskState: 'task_state',
      checkpoint: 'checkpoint_json',
      approvedPlanHash: 'approved_plan_hash',
      result: 'result',
      resultType: 'result_type',
      errorCode: 'error_code',
      title: 'title',
      priority: 'priority',
      parentTaskId: 'parent_task_id',
      progressPct: 'progress_pct',
      progressNote: 'progress_note',
      tags: 'tags_json',
      notes: 'notes_json',
      todoList: 'todo_json',
      executionPlan: 'execution_plan_json',
      outboundLog: 'outbound_log_json',
      taskMemory: 'task_memory_json',
      retryCount: 'retry_count',
      pauseReason: 'pause_reason',
      controlSignal: 'control_signal',
      dueAt: 'due_at',
      startedAt: 'started_at',
      completedAt: 'completed_at',
      goal: 'goal'
    };
    const nextPatch = { ...patch };
    if (['running', 'reasoning_intervention', 'recovering'].includes(nextPatch.status) && !Object.hasOwn(nextPatch, 'startedAt')) {
      const existing = this.stmt('SELECT started_at AS startedAt FROM tasks WHERE id=?').get(id);
      if (existing && !existing.startedAt) nextPatch.startedAt = now;
    }
    if (['running', 'recovering'].includes(nextPatch.status) && !Object.hasOwn(nextPatch, 'pauseReason')) {
      nextPatch.pauseReason = null;
    }
    if (['completed', 'failed', 'cancelled'].includes(nextPatch.status) && !Object.hasOwn(nextPatch, 'completedAt')) {
      nextPatch.completedAt = now;
      if (!Object.hasOwn(nextPatch, 'controlSignal')) nextPatch.controlSignal = 'none';
      if (!Object.hasOwn(nextPatch, 'pauseReason')) nextPatch.pauseReason = null;
    }
    if (Object.hasOwn(nextPatch, 'taskState')) {
      nextPatch.taskState = VALID_TASK_STATES.has(nextPatch.taskState) ? nextPatch.taskState : deriveTaskState(nextPatch);
    } else if (Object.hasOwn(nextPatch, 'status')) {
      if (nextPatch.status === 'running') nextPatch.taskState = TASK_STATES.RUNNING;
      else if (nextPatch.status === 'reasoning_intervention') nextPatch.taskState = TASK_STATES.REASONING_INTERVENTION;
      else if (nextPatch.status === 'recovering') nextPatch.taskState = TASK_STATES.RECOVERING;
      else if (nextPatch.status === 'completed') nextPatch.taskState = TASK_STATES.COMPLETED;
      else if (nextPatch.status === 'failed' || nextPatch.status === 'cancelled') nextPatch.taskState = TASK_STATES.FAILED;
      else if (nextPatch.status === 'paused') nextPatch.taskState = deriveTaskState(nextPatch);
    }
    if (Object.hasOwn(nextPatch, 'priority')) nextPatch.priority = this.normalizeTaskPriority(nextPatch.priority);
    if (Object.hasOwn(nextPatch, 'progressPct')) {
      const num = Number(nextPatch.progressPct);
      nextPatch.progressPct = Number.isFinite(num) ? Math.max(0, Math.min(100, Math.round(num))) : 0;
    }
    if (Object.hasOwn(nextPatch, 'title') && typeof nextPatch.title === 'string') nextPatch.title = redact(nextPatch.title.trim()).slice(0, 140);
    if (Object.hasOwn(nextPatch, 'progressNote')) nextPatch.progressNote = nextPatch.progressNote ? redact(String(nextPatch.progressNote)).slice(0, 500) : null;
    if (Object.hasOwn(nextPatch, 'pauseReason')) nextPatch.pauseReason = nextPatch.pauseReason ? redact(String(nextPatch.pauseReason)).slice(0, 300) : null;
    if (Object.hasOwn(nextPatch, 'retryCount')) nextPatch.retryCount = Math.max(0, Math.floor(Number(nextPatch.retryCount) || 0));
    if (Object.hasOwn(nextPatch, 'tags')) nextPatch.tags = this.normalizeTaskTags(nextPatch.tags);
    if (Object.hasOwn(nextPatch, 'todoList')) nextPatch.todoList = normalizeTodoList(nextPatch.todoList, { now, redactFn: redact });
    if (Object.hasOwn(nextPatch, 'executionPlan')) nextPatch.executionPlan = normalizeExecutionPlan(nextPatch.executionPlan, { now, redactFn: redact });
    if (Object.hasOwn(nextPatch, 'outboundLog')) nextPatch.outboundLog = normalizeOutboundLedger(nextPatch.outboundLog, { redactFn: redact });
    if (Object.hasOwn(nextPatch, 'taskMemory')) nextPatch.taskMemory = normalizeTaskMemory(nextPatch.taskMemory, { now, redactFn: redact });
    for (const [key, column] of Object.entries(map)) {
      if (!Object.hasOwn(nextPatch, key)) continue;
      fields.push(`${column}=?`);
      if (key === 'checkpoint' || key === 'tags' || key === 'notes' || key === 'todoList' || key === 'executionPlan' || key === 'outboundLog' || key === 'taskMemory') values.push(nextPatch[key] === null ? null : JSON.stringify(nextPatch[key]));
      else values.push(nextPatch[key]);
    }
    if (!fields.length) return this.getTask(id);
    fields.push('updated_at=?'); values.push(now, id);
    this.stmt(`UPDATE tasks SET ${fields.join(',')} WHERE id=?`).run(...values);
    this.#emitChange('task', { id, status: nextPatch.status, taskState: nextPatch.taskState });
    return this.getTask(id);
  }

  getTaskMemory(idOrRef, filterOpts = {}) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) return null;
    return {
      taskId: task.id,
      taskRef: task.ref,
      memory: queryTaskMemory(task.taskMemory, filterOpts)
    };
  }

  updateTaskMemory(idOrRef, updaterOrMemory, { trace = false } = {}) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) return null;
    const now = new Date().toISOString();
    const current = normalizeTaskMemory(task.taskMemory, { now, redactFn: redact });
    const next = typeof updaterOrMemory === 'function'
      ? updaterOrMemory(current)
      : updaterOrMemory;
    const normalized = normalizeTaskMemory(next, { now, redactFn: redact });
    const updated = this.updateTask(task.id, { taskMemory: normalized });
    if (trace) {
      try {
        this.addTaskTrace({
          taskId: task.id,
          event: 'task.memory_updated',
          details: normalized.stats
        });
      } catch {}
    }
    return updated;
  }

  checkpointTask(id, checkpointPatch = {}, { progressPct = undefined, note = undefined, trace = false } = {}) {
    const task = this.getTask(id);
    if (!task) return null;
    const prev = task.checkpoint && typeof task.checkpoint === 'object' ? task.checkpoint : {};
    const merged = {
      ...prev,
      ...(checkpointPatch && typeof checkpointPatch === 'object' ? checkpointPatch : {}),
      updatedAt: new Date().toISOString()
    };
    const patch = { checkpoint: merged };
    if (progressPct !== undefined) patch.progressPct = progressPct;
    if (note !== undefined) patch.progressNote = note;
    const updated = this.updateTask(id, patch);
    if (trace) {
      this.addTaskTrace({ taskId: id, event: 'task.checkpoint', details: { progressPct: updated.progressPct, note: note || merged.summary || undefined, step: merged.step } });
    }
    return updated;
  }

  controlTask(idOrRef, { action, actorId = null, isOwner = false, title, goal, priority, progressPct, note, key, category, dueAt, tags, checkpoint, force = false, isLive = null, cascade = true } = {}) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) throw Object.assign(new Error(`Task "${idOrRef}" was not found.`), { code: 'TASK_NOT_FOUND' });
    if (!isOwner && actorId && task.actorId !== actorId) {
      throw Object.assign(new Error('You can only inspect or control your own tasks.'), { code: 'ACCESS_DENIED' });
    }
    const act = String(action || '').trim().toLowerCase();
    const now = new Date().toISOString();
    const prevCp = task.checkpoint && typeof task.checkpoint === 'object' ? task.checkpoint : {};
    const shouldForce = Boolean(force || isLive === false);
    const activeStatuses = new Set(['running', 'reasoning_intervention', 'recovering']);
    const isTaskActive = activeStatuses.has(task.status);
    if (act === 'pause') {
      if (['completed', 'failed', 'cancelled'].includes(task.status)) {
        throw Object.assign(new Error(`Cannot pause a task that is already ${task.status}.`), { code: 'TASK_INVALID_STATE' });
      }
      const nextReason = note !== undefined ? redact(String(note)).slice(0, 500) : null;
      if (task.status === 'paused') {
        if (nextReason && nextReason !== task.pauseReason) {
          const updated = this.updateTask(task.id, {
            taskState: TASK_STATES.PAUSED_BY_USER,
            pauseReason: nextReason,
            progressNote: nextReason,
            checkpoint: { ...prevCp, pauseReasonUpdatedAt: now }
          });
          this.addTaskTrace({ taskId: task.id, event: 'task.pause_updated', details: { by: actorId || 'agent' } });
          return { changed: true, alreadyPaused: true, cooperative: false, task: updated };
        }
        return { changed: false, alreadyPaused: true, cooperative: false, task };
      }
      let subtasksPaused = 0;
      if (cascade !== false) {
        const activeSubtasks = this.db.prepare("SELECT id, status FROM tasks WHERE parent_task_id=? AND status IN ('queued','running','reasoning_intervention','recovering')").all(task.id);
        for (const sub of activeSubtasks) {
          try {
            const subRes = this.controlTask(sub.id, {
              action: 'pause',
              actorId,
              isOwner: true,
              note: 'Parent task paused.',
              force: Boolean(force),
              isLive: null,
              cascade: true
            });
            if (subRes?.changed) subtasksPaused += 1;
          } catch {}
        }
      }
      if (isTaskActive && !shouldForce) {
        if (task.controlSignal === 'pause') {
          if (nextReason && nextReason !== task.pauseReason) {
            const updated = this.updateTask(task.id, {
              pauseReason: nextReason,
              progressNote: nextReason,
              checkpoint: { ...prevCp, pauseReasonUpdatedAt: now }
            });
            return { changed: true, alreadyRequested: true, cooperative: true, subtasksPaused, task: updated };
          }
          return { changed: false, alreadyRequested: true, cooperative: true, subtasksPaused, task };
        }
        const reason = nextReason || 'Pause requested via task manager.';
        const updated = this.updateTask(task.id, {
          controlSignal: 'pause',
          pauseReason: reason,
          progressNote: note !== undefined ? reason : 'Pause requested; saving checkpoint at next safe boundary.',
          checkpoint: { ...prevCp, pausedRequestedAt: now }
        });
        this.addTaskTrace({ taskId: task.id, event: 'task.pause_requested', details: { by: actorId || 'agent', subtasksPaused } });
        return { changed: true, cooperative: true, subtasksPaused, task: updated };
      }
      assertValidTaskTransition(task.status, 'paused', { action: act });
      const reason = nextReason || (shouldForce && isTaskActive ? 'Paused forcibly (task not actively running).' : 'Paused via task manager.');
      const updated = this.updateTask(task.id, {
        status: 'paused',
        taskState: TASK_STATES.PAUSED_BY_USER,
        controlSignal: 'none',
        pauseReason: reason,
        progressNote: note !== undefined ? reason : reason,
        checkpoint: { ...prevCp, pausedAt: now, pausedAtPhase: shouldForce && isTaskActive ? 'forced' : (prevCp.pausedAtPhase || 'queued') }
      });
      this.addTaskTrace({ taskId: task.id, event: 'task.paused', details: { by: actorId || 'agent', forced: Boolean(shouldForce && isTaskActive), subtasksPaused } });
      return { changed: true, cooperative: false, forced: Boolean(shouldForce && isTaskActive), subtasksPaused, task: updated };
    }
    if (act === 'resume' || act === 'retry') {
      if (isTaskActive && !shouldForce) return { changed: false, alreadyRunning: true, task };
      if (isTaskActive && shouldForce && act === 'resume') {
        // Recover an orphaned active task by re-queuing it cleanly with its checkpoint intact.
      } else {
        if (act === 'resume' && task.status === 'completed') {
          throw Object.assign(new Error('This task is already completed.'), { code: 'TASK_INVALID_STATE' });
        }
        assertValidTaskTransition(task.status, 'queued', { explicitRetry: act === 'retry', action: act });
      }
      const pausedSubtaskRows = this.db.prepare("SELECT id FROM tasks WHERE parent_task_id=? AND status='paused'").all(task.id);
      let subtasksResumed = 0;
      if (cascade === true && pausedSubtaskRows.length > 0) {
        for (const sub of pausedSubtaskRows) {
          try {
            const subRes = this.controlTask(sub.id, { action: 'resume', actorId, isOwner: true, note: 'Parent task resumed.', cascade: true });
            if (subRes?.changed) subtasksResumed += 1;
          } catch {}
        }
      }
      const nextRetryCount = act === 'retry' ? (Number(task.retryCount || 0) + 1) : Number(task.retryCount || 0);
      const updated = this.updateTask(task.id, {
        status: 'queued',
        taskState: TASK_STATES.RUNNING,
        controlSignal: 'none',
        pauseReason: null,
        errorCode: null,
        completedAt: null,
        retryCount: nextRetryCount,
        checkpoint: {
          ...prevCp,
          resumedAt: now,
          resumedFromStatus: task.status,
          ...(prevCp.pausedAtPhase ? { lastPausedAtPhase: prevCp.pausedAtPhase } : {})
        },
        ...(note !== undefined ? { progressNote: note } : { progressNote: `${act === 'retry' ? 'Retried' : 'Resumed'} at ${now}` })
      });
      this.addTaskTrace({
        taskId: task.id,
        event: act === 'retry' ? 'task.retried' : 'task.resumed',
        details: { by: actorId || 'agent', previousStatus: task.status, retryCount: nextRetryCount, pausedSubtasks: pausedSubtaskRows.length, subtasksResumed }
      });
      return {
        changed: true,
        readyToRun: true,
        pausedSubtasks: pausedSubtaskRows.length,
        subtasksResumed,
        task: updated
      };
    }
    if (act === 'cancel') {
      if (task.status === 'completed') {
        throw Object.assign(new Error('Completed tasks cannot be cancelled.'), { code: 'TASK_INVALID_STATE' });
      }
      if (task.status === 'cancelled') return { changed: false, alreadyCancelled: true, task };
      assertValidTaskTransition(task.status, 'cancelled', { action: act });

      let subtasksCancelled = 0;
      if (cascade !== false) {
        const subtasks = this.db.prepare("SELECT id, status FROM tasks WHERE parent_task_id=? AND status NOT IN ('completed','failed','cancelled')").all(task.id);
        for (const sub of subtasks) {
          try {
            const subRes = this.controlTask(sub.id, { action: 'cancel', actorId, isOwner: true, note: 'Parent task cancelled.', force: Boolean(force), cascade: true });
            if (subRes?.changed) subtasksCancelled += 1;
          } catch {}
        }
      }

      if (isTaskActive && !shouldForce) {
        if (task.controlSignal === 'cancel') {
          return { changed: false, alreadyRequested: true, cooperative: true, subtasksCancelled, task };
        }
        const updated = this.updateTask(task.id, {
          controlSignal: 'cancel',
          progressNote: note !== undefined ? note : 'Cancellation requested.',
          checkpoint: { ...prevCp, cancelRequestedAt: now }
        });
        this.addTaskTrace({ taskId: task.id, event: 'task.cancel_requested', details: { by: actorId || 'agent', subtasksCancelled } });
        return { changed: true, cooperative: true, subtasksCancelled, task: updated };
      }
      const updated = this.updateTask(task.id, {
        status: 'cancelled',
        taskState: TASK_STATES.FAILED,
        controlSignal: 'none',
        pauseReason: null,
        completedAt: now,
        progressNote: note !== undefined ? note : (shouldForce && isTaskActive ? 'Cancelled forcibly (task not actively running).' : 'Cancelled by task manager.'),
        checkpoint: { ...prevCp, cancelledAt: now }
      });
      this.addTaskTrace({ taskId: task.id, event: 'task.cancelled', details: { by: actorId || 'agent', forced: Boolean(shouldForce && isTaskActive), subtasksCancelled } });
      return { changed: true, cooperative: false, forced: Boolean(shouldForce && isTaskActive), subtasksCancelled, task: updated };
    }
    if (act === 'steer') {
      if (['completed', 'failed', 'cancelled'].includes(task.status)) {
        throw Object.assign(new Error(`Cannot steer a task that is already ${task.status}.`), { code: 'TASK_INVALID_STATE' });
      }
      const cleanNote = redact(String(note || '').trim()).slice(0, 800);
      if (!cleanNote) throw Object.assign(new Error('Provide non-empty steer guidance in note.'), { code: 'TASK_INVALID' });
      const existingNotes = Array.isArray(task.notes) ? task.notes : [];
      const nextNotes = [...existingNotes, { at: now, by: actorId || 'agent', kind: 'steer', text: cleanNote }].slice(-30);
      const updated = this.updateTask(task.id, {
        notes: nextNotes,
        progressNote: `Steered: ${cleanNote.slice(0, 200)}`,
        checkpoint: { ...prevCp, lastSteeredAt: now, pendingSteer: cleanNote.slice(0, 400) }
      });
      this.addTaskMessage({ taskId: task.id, role: 'system', content: `LIVE TASK STEER/REDIRECT from ${actorId || 'user'}: ${cleanNote}. Adjust your next step immediately to honor this guidance while preserving verified completed work and avoiding duplicate sends.` });
      this.addTaskTrace({ taskId: task.id, event: 'task.steered', details: { by: actorId || 'agent', status: task.status } });
      return { changed: true, steered: true, task: updated };
    }
    if (act === 'complete') {
      assertValidTaskTransition(task.status, 'completed', { action: act });
      const updated = this.updateTask(task.id, {
        status: 'completed',
        controlSignal: 'none',
        progressPct: 100,
        errorCode: null,
        result: note ? redact(String(note)) : (task.result || 'Marked complete via task manager.'),
        resultType: task.resultType || 'final'
      });
      this.addTaskTrace({ taskId: task.id, event: 'task.completed_manually', details: { by: actorId || 'agent' } });
      return { changed: true, task: updated };
    }
    if (act === 'add_note') {
      if (!note || !String(note).trim()) throw Object.assign(new Error('Provide non-empty note text.'), { code: 'TASK_INVALID' });
      const existingNotes = Array.isArray(task.notes) ? task.notes : [];
      const cleanNote = redact(String(note).trim()).slice(0, 500);
      const nextNotes = [...existingNotes, { at: now, by: actorId || 'agent', text: cleanNote, ...(key ? { key: String(key).trim().slice(0, 80) } : {}), ...(category ? { category: String(category).trim().slice(0, 32) } : {}) }].slice(-30);
      const nextMem = addTaskMemoryNote(normalizeTaskMemory(task.taskMemory, { now, redactFn: redact }), {
        key: key || null,
        text: cleanNote,
        category: category || 'note',
        by: actorId || 'agent',
        now,
        redactFn: redact
      });
      const updated = this.updateTask(task.id, { notes: nextNotes, progressNote: cleanNote, taskMemory: nextMem });
      return { changed: true, task: updated };
    }
    if (act === 'checkpoint') {
      const updated = this.checkpointTask(task.id, checkpoint || { note: note || '' }, {
        ...(progressPct !== undefined ? { progressPct } : {}),
        ...(note !== undefined ? { note } : {}),
        trace: true
      });
      return { changed: true, task: updated };
    }
    if (act === 'update') {
      const patch = {};
      if (title !== undefined) patch.title = title;
      if (goal !== undefined && typeof goal === 'string' && goal.trim().length >= 2) patch.goal = goal.trim();
      if (priority !== undefined) patch.priority = priority;
      if (progressPct !== undefined) patch.progressPct = progressPct;
      if (note !== undefined) patch.progressNote = note;
      if (dueAt !== undefined) patch.dueAt = dueAt ? String(dueAt).slice(0, 64) : null;
      if (tags !== undefined) patch.tags = tags;
      if (checkpoint !== undefined) patch.checkpoint = { ...(task.checkpoint || {}), ...checkpoint, updatedAt: now };
      const updated = this.updateTask(task.id, patch);
      return { changed: true, task: updated };
    }
    throw Object.assign(new Error(`Unsupported manage_tasks action "${action}".`), { code: 'TASK_INVALID' });
  }

  getTaskTodoList(idOrRef) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) return null;
    return {
      taskId: task.id,
      taskRef: task.ref,
      todoList: Array.isArray(task.todoList) ? task.todoList : [],
      todoSummary: summarizeTodoList(task.todoList)
    };
  }

  updateTaskTodoList(idOrRef, { action = 'list', items, item, todoId, title, matchTitle, status, priority, notes, note, evidence, findings, actorId = null, isOwner = false, syncProgress = true, trace = true, preserveCompleted = false, dedupeOpen = true } = {}) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) throw Object.assign(new Error(`Task "${idOrRef}" was not found.`), { code: 'TASK_NOT_FOUND' });
    if (!isOwner && actorId && task.actorId !== actorId) {
      throw Object.assign(new Error('You can only inspect or update TODO items on your own tasks.'), { code: 'ACCESS_DENIED' });
    }
    const now = new Date().toISOString();
    const res = applyTodoAction(task.todoList, {
      action,
      items,
      item,
      todoId,
      title,
      matchTitle,
      status,
      priority,
      notes: notes ?? note,
      evidence: evidence ?? findings
    }, { now, redactFn: redact, preserveCompleted, dedupeOpen });
    if (!res.changed) {
      return {
        changed: false,
        task,
        todoList: res.todoList,
        todoSummary: res.summary,
        ...(res.skippedDuplicates ? { skippedDuplicates: res.skippedDuplicates } : {})
      };
    }
    const prevCheckpoint = task.checkpoint && typeof task.checkpoint === 'object' ? task.checkpoint : {};
    const patch = {
      todoList: res.todoList,
      checkpoint: { ...prevCheckpoint, todoSummary: { total: res.summary.total, completed: res.summary.completed, in_progress: res.summary.in_progress, pending: res.summary.pending, blocked: res.summary.blocked, open: res.summary.open }, updatedAt: now }
    };
    if (Array.isArray(task.executionPlan) && task.executionPlan.length > 0) {
      patch.executionPlan = reconcileExecutionPlanWithTodos(task.executionPlan, res.todoList, { now });
    }
    if (syncProgress && res.todoList.length > 0 && task.status !== 'completed') {
      const est = estimateTodoProgressPct(res.todoList);
      if (est !== null) patch.progressPct = Math.min(95, est);
    }
    const updatedTask = this.updateTask(task.id, patch);
    if (trace) {
      try {
        this.addTaskTrace({
          taskId: task.id,
          event: 'task.todo_updated',
          details: { action, total: res.summary.total, open: res.summary.open, completed: res.summary.completed, inProgress: res.summary.in_progress, blocked: res.summary.blocked }
        });
      } catch {}
    }
    return {
      changed: true,
      task: updatedTask,
      todoList: updatedTask.todoList,
      todoSummary: updatedTask.todoSummary,
      ...(res.added ? { added: res.added } : {}),
      ...(res.updated ? { updated: res.updated } : {}),
      ...(res.removed ? { removed: res.removed } : {})
    };
  }

  getTaskExecutionPlan(idOrRef) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) return null;
    return {
      taskId: task.id,
      taskRef: task.ref,
      executionPlan: Array.isArray(task.executionPlan) ? task.executionPlan : [],
      planSummary: summarizeExecutionPlan(task.executionPlan),
      outboundLog: Array.isArray(task.outboundLog) ? task.outboundLog : [],
      outboundSummary: summarizeOutboundLedger(task.outboundLog)
    };
  }

  updateTaskExecutionPlan(idOrRef, { action = 'plan_get', steps, items, stepId, todoId, id, title, order, status, target, expectedOutcome, evidence, findings, notes, note, error, reason, outboundRef, outboundRefs, actorId = null, isOwner = false, syncProgress = true, syncTodo = true, trace = true, replaceCompleted = false, allowParallel = false } = {}) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) throw Object.assign(new Error(`Task "${idOrRef}" was not found.`), { code: 'TASK_NOT_FOUND' });
    if (!isOwner && actorId && task.actorId !== actorId) {
      throw Object.assign(new Error('You can only inspect or update execution steps on your own tasks.'), { code: 'ACCESS_DENIED' });
    }
    const now = new Date().toISOString();
    const res = applyExecutionPlanAction(task.executionPlan, {
      action,
      steps,
      items,
      stepId: stepId ?? todoId ?? id,
      title,
      order,
      status,
      target,
      expectedOutcome,
      evidence: evidence ?? findings,
      notes: notes ?? note,
      error: error ?? reason,
      outboundRef,
      outboundRefs,
      allowParallel
    }, { now, redactFn: redact, replaceCompleted, allowParallel });
    if (!res.changed) {
      return {
        changed: false,
        task,
        executionPlan: res.executionPlan,
        planSummary: res.planSummary
      };
    }
    const prevCheckpoint = task.checkpoint && typeof task.checkpoint === 'object' ? task.checkpoint : {};
    const patch = {
      executionPlan: res.executionPlan,
      checkpoint: {
        ...prevCheckpoint,
        activePlan: res.executionPlan,
        planSummary: {
          total: res.planSummary.total,
          open: res.planSummary.open,
          completed: res.planSummary.completed,
          in_progress: res.planSummary.in_progress,
          failed: res.planSummary.failed,
          blocked: res.planSummary.blocked,
          skipped: res.planSummary.skipped
        },
        ...(res.planSummary.activeStep ? { activeStep: res.planSummary.activeStep } : { activeStep: null }),
        updatedAt: now
      }
    };
    if (syncTodo) {
      patch.todoList = projectExecutionPlanToTodos(res.executionPlan, { now, redactFn: redact });
    }
    if (syncProgress && res.executionPlan.length > 0 && task.status !== 'completed') {
      const est = estimateExecutionProgressPct(res.executionPlan);
      if (est !== null) patch.progressPct = Math.min(95, est);
    }
    let nextMem = normalizeTaskMemory(task.taskMemory, { now, redactFn: redact });
    if (res.completedStep && (evidence || findings || res.completedStep.evidence)) {
      nextMem = addTaskMemoryNote(nextMem, {
        key: `step:${res.completedStep.id}`,
        text: `${res.completedStep.title}: ${evidence ?? findings ?? res.completedStep.evidence}`,
        category: 'step_evidence',
        stepId: res.completedStep.id,
        by: actorId || 'agent',
        now,
        redactFn: redact
      });
      patch.taskMemory = nextMem;
    }
    if (String(action).toLowerCase() === 'plan_step_fail' && (error || reason)) {
      nextMem = recordTaskMemoryProcess(nextMem, {
        tool: 'plan_step',
        stepId: res.updated?.id || stepId || null,
        args: { stepId: res.updated?.id || stepId, title: res.updated?.title || title },
        error: { code: 'STEP_FAILED', message: String(error || reason) },
        now,
        redactFn: redact
      });
      patch.taskMemory = nextMem;
    }
    const updatedTask = this.updateTask(task.id, patch);
    if (trace) {
      try {
        this.addTaskTrace({
          taskId: task.id,
          event: 'task.plan_updated',
          details: {
            action,
            total: res.planSummary.total,
            open: res.planSummary.open,
            completed: res.planSummary.completed,
            inProgress: res.planSummary.in_progress,
            failed: res.planSummary.failed,
            blocked: res.planSummary.blocked,
            activeStepId: res.planSummary.activeStep?.id || null
          }
        });
      } catch {}
    }
    return {
      changed: true,
      task: updatedTask,
      executionPlan: updatedTask.executionPlan,
      planSummary: updatedTask.planSummary,
      todoList: updatedTask.todoList,
      todoSummary: updatedTask.todoSummary,
      ...(res.updated ? { updated: res.updated } : {}),
      ...(res.completedStep ? { completedStep: res.completedStep } : {}),
      ...(res.startedStep ? { startedStep: res.startedStep } : {}),
      ...(res.previousStatus ? { previousStatus: res.previousStatus } : {}),
      ...(res.planHash ? { planHash: res.planHash } : {})
    };
  }

  getTaskOutboundLog(idOrRef) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) return null;
    return {
      taskId: task.id,
      taskRef: task.ref,
      outboundLog: Array.isArray(task.outboundLog) ? task.outboundLog : [],
      outboundSummary: summarizeOutboundLedger(task.outboundLog)
    };
  }

  recordTaskOutbound(idOrRef, entry = {}, { attachToStep = true, trace = false } = {}) {
    const resolvedId = this.findTask(idOrRef) || idOrRef;
    const task = resolvedId ? this.getTask(resolvedId) : null;
    if (!task) return null;
    const now = new Date().toISOString();
    const activeStepId = attachToStep && !entry.stepId && Array.isArray(task.executionPlan) && task.executionPlan.length > 0
      ? (getActiveExecutionStep(task.executionPlan)?.id || null)
      : null;
    const entryWithStep = activeStepId ? { ...entry, stepId: activeStepId } : entry;
    const { ledger, entry: savedEntry, updated } = upsertOutboundLedgerEntry(task.outboundLog, entryWithStep, { now, redactFn: redact });
    const summary = summarizeOutboundLedger(ledger);
    const prevCheckpoint = task.checkpoint && typeof task.checkpoint === 'object' ? task.checkpoint : {};
    const patch = {
      outboundLog: ledger,
      checkpoint: {
        ...prevCheckpoint,
        outboundSummary: {
          total: summary.total,
          sent: summary.sent,
          failed: summary.failed,
          pending: summary.pending,
          blocked: summary.blocked,
          distinctRecipients: summary.distinctRecipients
        },
        updatedAt: now
      }
    };
    if (attachToStep && savedEntry.stepId && Array.isArray(task.executionPlan) && task.executionPlan.length > 0) {
      patch.executionPlan = attachOutboundRefToStep(task.executionPlan, savedEntry.stepId, savedEntry.id);
    }
    const updatedTask = this.updateTask(task.id, patch);
    if (trace) {
      try {
        this.addTaskTrace({
          taskId: task.id,
          event: savedEntry.status === 'failed' ? 'task.outbound_failed' : 'task.outbound_recorded',
          details: {
            outboundId: savedEntry.id,
            stepId: savedEntry.stepId || null,
            operation: savedEntry.operation,
            kind: savedEntry.kind,
            targetJid: savedEntry.targetJid || null,
            status: savedEntry.status,
            messageId: savedEntry.messageId || null,
            errorCode: savedEntry.errorCode || null
          }
        });
      } catch {}
    }
    return { entry: savedEntry, updated, outboundLog: updatedTask.outboundLog, outboundSummary: updatedTask.outboundSummary, task: updatedTask };
  }

  getTaskSummary({ actorId = null, conversationId = null, excludeTaskId = null, limit = 8 } = {}) {
    const where = [];
    const params = [];
    if (actorId && conversationId) {
      where.push('(actor_id=? OR conversation_id=?)');
      params.push(String(actorId).slice(0, 160), String(conversationId).slice(0, 200));
    } else if (actorId) {
      where.push('actor_id=?');
      params.push(String(actorId).slice(0, 160));
    } else if (conversationId) {
      where.push('conversation_id=?');
      params.push(String(conversationId).slice(0, 200));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countRows = this.db.prepare(`SELECT status, COUNT(*) AS cnt FROM tasks ${whereSql} GROUP BY status`).all(...params);
    const counts = { queued: 0, running: 0, paused: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const row of countRows) {
      if (Object.hasOwn(counts, row.status)) counts[row.status] = Number(row.cnt || 0);
    }
    const openWhere = [...where, "status IN ('running','queued','paused','failed')"];
    const openParams = [...params];
    if (excludeTaskId) {
      openWhere.push('id<>?');
      openParams.push(String(excludeTaskId));
    }
    const cap = Math.max(1, Math.min(20, Number(limit) || 8));
    const activeRows = this.db.prepare(`
      SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,
             title,priority,parent_task_id AS parentTaskId,progress_pct AS progressPct,progress_note AS progressNote,
             tags_json AS tagsJson,notes_json AS notesJson,todo_json AS todoJson,
             execution_plan_json AS executionPlanJson,outbound_log_json AS outboundLogJson,
             task_memory_json AS taskMemoryJson,
             retry_count AS retryCount,pause_reason AS pauseReason,
             control_signal AS controlSignal,due_at AS dueAt,
             started_at AS startedAt,completed_at AS completedAt,checkpoint_json AS checkpointJson,
             approved_plan_hash AS approvedPlanHash,result,result_type AS resultType,error_code AS errorCode,
             created_at AS createdAt,updated_at AS updatedAt
      FROM tasks
      WHERE ${openWhere.join(' AND ')}
      ORDER BY CASE status WHEN 'paused' THEN 0 WHEN 'running' THEN 1 WHEN 'queued' THEN 2 WHEN 'failed' THEN 3 ELSE 4 END,
               CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
               updated_at DESC
      LIMIT ?
    `).all(...openParams, cap);
    const activeTasks = activeRows.map(row => {
      const formatted = this.formatTaskRow(row, { includeCheckpoint: true });
      const compactGoal = String(formatted.goal || '')
        .replace(/^\[WhatsApp\s+(?:Group|DM|Event)[^\]]*\]:\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140);
      return {
        ref: formatted.ref,
        id: formatted.id,
        title: formatted.title,
        ...(compactGoal && compactGoal !== formatted.title ? { goal: compactGoal } : {}),
        ...(formatted.conversationId ? { conversationId: formatted.conversationId } : {}),
        status: formatted.status,
        priority: formatted.priority,
        progressPct: formatted.progressPct,
        ...(formatted.progressNote ? { progressNote: formatted.progressNote } : {}),
        ...(formatted.parentTaskId ? { parentTaskRef: String(formatted.parentTaskId).slice(0, 8) } : {}),
        ...(formatted.dueAt ? { dueAt: formatted.dueAt } : {}),
        ...(formatted.errorCode ? { errorCode: formatted.errorCode } : {}),
        ...(formatted.checkpoint?.step ? { lastStep: formatted.checkpoint.step } : {}),
        ...(formatted.checkpoint?.lastTool ? { lastTool: formatted.checkpoint.lastTool } : {}),
        ...(formatted.todoSummary?.total > 0 ? { todoSummary: { total: formatted.todoSummary.total, open: formatted.todoSummary.open, completed: formatted.todoSummary.completed, in_progress: formatted.todoSummary.in_progress, blocked: formatted.todoSummary.blocked } } : {}),
        ...(formatted.planSummary?.total > 0 ? { planSummary: { total: formatted.planSummary.total, open: formatted.planSummary.open, completed: formatted.planSummary.completed, in_progress: formatted.planSummary.in_progress, failed: formatted.planSummary.failed, blocked: formatted.planSummary.blocked, skipped: formatted.planSummary.skipped, ...(formatted.planSummary.activeStep ? { activeStep: formatted.planSummary.activeStep } : {}) } } : {}),
        ...(formatted.outboundSummary?.total > 0 ? { outboundSummary: { total: formatted.outboundSummary.total, sent: formatted.outboundSummary.sent, failed: formatted.outboundSummary.failed, pending: formatted.outboundSummary.pending, distinctRecipients: formatted.outboundSummary.distinctRecipients } } : {}),
        ...(formatted.retryCount > 0 ? { retryCount: formatted.retryCount } : {}),
        ...(formatted.pauseReason ? { pauseReason: formatted.pauseReason } : {}),
        updatedAt: formatted.updatedAt
      };
    });
    return { counts, activeTasks };
  }

  controlTasksBatch({ action, scope = 'current_chat', actorId = null, isOwner = false, conversationId = null, excludeTaskId = null, note, force = false, cascade = true, isLiveFn = null } = {}) {
    const act = String(action || '').trim().toLowerCase();
    const mappedAction = act === 'pause_all' ? 'pause' : (act === 'cancel_all' ? 'cancel' : act);
    if (!['pause', 'cancel'].includes(mappedAction)) {
      throw Object.assign(new Error(`Unsupported batch task control action "${action}".`), { code: 'TASK_INVALID' });
    }
    const cleanScope = String(scope || 'current_chat').trim().toLowerCase();
    if (cleanScope === 'all' && !isOwner) {
      throw Object.assign(new Error('Only configured owners can control tasks across scope "all".'), { code: 'ACCESS_DENIED' });
    }
    const targetStatuses = mappedAction === 'pause' ? ['queued', 'running'] : ['queued', 'running', 'paused'];
    const where = [`status IN (${targetStatuses.map(() => '?').join(',')})`];
    const params = [...targetStatuses];
    if (cleanScope === 'current_chat') {
      if (conversationId) {
        where.push('conversation_id=?');
        params.push(String(conversationId));
      }
      if (!isOwner && actorId) {
        where.push('actor_id=?');
        params.push(String(actorId));
      }
    } else if (cleanScope === 'actor' && actorId) {
      where.push('actor_id=?');
      params.push(String(actorId));
    }
    if (excludeTaskId) {
      where.push('id!=?');
      params.push(String(excludeTaskId));
    }
    const rows = this.db.prepare(`SELECT id FROM tasks WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 100`).all(...params);
    const affected = [];
    let cooperativeCount = 0;
    let skippedCount = 0;
    for (const row of rows) {
      try {
        const isLive = typeof isLiveFn === 'function' ? Boolean(isLiveFn(row.id)) : null;
        const res = this.controlTask(row.id, { action: mappedAction, actorId, isOwner, note, force, isLive, cascade });
        if (res?.changed) {
          affected.push({ id: row.id, ref: row.id.slice(0, 8), status: res.task?.status, cooperative: Boolean(res.cooperative), forced: Boolean(res.forced) });
          if (res.cooperative) cooperativeCount += 1;
        } else {
          skippedCount += 1;
        }
      } catch {
        skippedCount += 1;
      }
    }
    return { action: act, scope: cleanScope, affectedCount: affected.length, cooperativeCount, skippedCount, tasks: affected };
  }

  completeTask(id, result, resultType = 'final') {
    const current = this.getTask(id);
    if (current && ['cancelled', 'paused'].includes(current.status)) {
      return current;
    }
    if (current && ['running', 'reasoning_intervention', 'recovering'].includes(current.status) && ['pause', 'cancel'].includes(current.controlSignal)) {
      const now = new Date().toISOString();
      const prevCp = current.checkpoint && typeof current.checkpoint === 'object' ? current.checkpoint : {};
      if (current.controlSignal === 'cancel') {
        const cancelled = this.updateTask(id, {
          status: 'cancelled',
          taskState: TASK_STATES.FAILED,
          controlSignal: 'none',
          pauseReason: null,
          completedAt: now,
          checkpoint: { ...prevCp, cancelledAt: now, pausedAtPhase: 'before_complete' }
        });
        this.addTaskTrace({ taskId: id, event: 'task.cancelled', details: { phase: 'before_complete_guard' } });
        return cancelled;
      }
      const paused = this.updateTask(id, {
        status: 'paused',
        taskState: TASK_STATES.PAUSED_BY_USER,
        controlSignal: 'none',
        checkpoint: { ...prevCp, pausedAt: now, pausedAtPhase: 'before_complete', pendingFinalDraft: redact(String(result || '')).slice(0, 800) }
      });
      this.addTaskTrace({ taskId: id, event: 'task.paused', details: { phase: 'before_complete_guard' } });
      return paused;
    }
    return this.updateTask(id, {
      status: 'completed',
      taskState: TASK_STATES.COMPLETED,
      result: String(result),
      resultType,
      errorCode: null,
      pauseReason: null,
      progressPct: 100,
      controlSignal: 'none'
    });
  }

  failTask(id, error, { result = null } = {}) {
    const current = this.getTask(id);
    if (current && ['completed', 'cancelled', 'paused'].includes(current.status)) {
      return current;
    }
    if (current && ['running', 'reasoning_intervention', 'recovering'].includes(current.status) && ['pause', 'cancel'].includes(current.controlSignal)) {
      const now = new Date().toISOString();
      const prevCp = current.checkpoint && typeof current.checkpoint === 'object' ? current.checkpoint : {};
      if (current.controlSignal === 'cancel') {
        const cancelled = this.updateTask(id, {
          status: 'cancelled',
          taskState: TASK_STATES.FAILED,
          controlSignal: 'none',
          pauseReason: null,
          completedAt: now,
          checkpoint: { ...prevCp, cancelledAt: now, pausedAtPhase: 'error_guard' }
        });
        this.addTaskTrace({ taskId: id, event: 'task.cancelled', details: { phase: 'error_guard' } });
        return cancelled;
      }
      const paused = this.updateTask(id, {
        status: 'paused',
        taskState: TASK_STATES.PAUSED_BY_USER,
        controlSignal: 'none',
        checkpoint: { ...prevCp, pausedAt: now, pausedAtPhase: 'error_guard' }
      });
      this.addTaskTrace({ taskId: id, event: 'task.paused', details: { phase: 'error_guard' } });
      return paused;
    }
    const cleanResult = typeof result === 'string' && result.trim() ? result.trim() : null;
    const task = this.updateTask(id, {
      status: 'failed',
      errorCode: error.code || 'TASK_FAILED',
      result: cleanResult,
      controlSignal: 'none'
    });
    // Keep the human-readable cause and structured facts (status, endpoint, model...) for diagnostics; values are redacted by addTaskTrace.
    this.addTaskTrace({ taskId: id, event: 'task.failed', details: { code: error.code || 'TASK_FAILED', message: error.message || '', ...(error.details || {}) } });
    this.recordSavedError({
      taskId: id,
      conversationId: current?.conversationId || task?.conversationId || null,
      source: 'task',
      code: error.code || 'TASK_FAILED',
      message: error.message || '',
      details: error.details || {}
    });
    return task;
  }

  getTaskFailure(id) {
    const row = this.stmt(`SELECT details_json AS detailsJson FROM task_traces WHERE task_id=? AND event='task.failed' ORDER BY created_at DESC LIMIT 1`).get(id);
    if (!row) return null;
    const { code, message, ...details } = JSON.parse(row.detailsJson);
    return { code, message, details };
  }

  addTaskMessage({ taskId, role, content }) { this.stmt(`INSERT INTO task_messages(id,task_id,role,content,created_at) VALUES(?,?,?,?,?)`).run(crypto.randomUUID(), taskId, role, String(content), new Date().toISOString()); }
  listTaskMessages(taskId) { return this.stmt(`SELECT role,content,created_at AS createdAt FROM task_messages WHERE task_id=? ORDER BY created_at ASC LIMIT 100`).all(taskId); }
  addTaskTrace({ taskId, stepId = null, event, details = {} }) {
    const sanitizeValue = (val, depth = 0) => {
      if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'number') return val;
      if (typeof val === 'string') return redact(val);
      if (depth >= 3) return redact(String(val));
      if (Array.isArray(val)) return val.slice(0, 20).map(item => sanitizeValue(item, depth + 1));
      if (typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val).slice(0, 24)) {
          if (v === undefined) continue;
          out[redact(k)] = sanitizeValue(v, depth + 1);
        }
        return out;
      }
      return redact(String(val));
    };
    const cleanDetails = details && typeof details === 'object' ? sanitizeValue(details, 0) : {};
    this.stmt(`INSERT INTO task_traces(id,task_id,step_id,event,details_json,created_at) VALUES(?,?,?,?,?,?)`).run(crypto.randomUUID(), taskId, stepId, event, JSON.stringify(cleanDetails), new Date().toISOString());
  }
  listTaskTraces(taskId) { return this.stmt(`SELECT id,step_id AS stepId,event,details_json AS detailsJson,created_at AS createdAt FROM task_traces WHERE task_id=? ORDER BY created_at ASC LIMIT 200`).all(taskId).map(row => ({ ...row, details: JSON.parse(row.detailsJson), detailsJson: undefined })); }

  recordSavedError({ taskId = null, conversationId = null, step = null, source = 'runtime', code = 'ERROR', message = '', details = {} } = {}) {
    const sanitizeValue = (val, depth = 0) => {
      if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'number') return val;
      if (typeof val === 'string') return redact(val);
      if (depth >= 3) return redact(String(val));
      if (Array.isArray(val)) return val.slice(0, 20).map(item => sanitizeValue(item, depth + 1));
      if (typeof val === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(val).slice(0, 24)) {
          if (v === undefined) continue;
          out[redact(k)] = sanitizeValue(v, depth + 1);
        }
        return out;
      }
      return redact(String(val));
    };
    const id = crypto.randomUUID();
    const cleanDetails = details && typeof details === 'object' ? sanitizeValue(details, 0) : {};
    const stepNum = Number.isFinite(Number(step)) ? Math.max(0, Math.floor(Number(step))) : null;
    this.stmt(`INSERT INTO saved_errors(id,created_at,task_id,conversation_id,step,source,code,message,details_json) VALUES(?,?,?,?,?,?,?,?,?)`).run(
      id,
      new Date().toISOString(),
      taskId ? String(taskId) : null,
      conversationId ? String(conversationId) : null,
      stepNum,
      redact(String(source || 'runtime')).slice(0, 64),
      redact(String(code || 'ERROR')).slice(0, 80),
      redact(String(message || '')).slice(0, 1000),
      JSON.stringify(cleanDetails)
    );
    return id;
  }

  listSavedErrors({ taskId = null, conversationId = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    let rows;
    if (taskId) {
      rows = this.stmt(`SELECT id,created_at AS createdAt,task_id AS taskId,conversation_id AS conversationId,step,source,code,message,details_json AS detailsJson FROM saved_errors WHERE task_id=? ORDER BY created_at DESC LIMIT ?`).all(String(taskId), safeLimit);
    } else if (conversationId) {
      rows = this.stmt(`SELECT id,created_at AS createdAt,task_id AS taskId,conversation_id AS conversationId,step,source,code,message,details_json AS detailsJson FROM saved_errors WHERE conversation_id=? ORDER BY created_at DESC LIMIT ?`).all(String(conversationId), safeLimit);
    } else {
      rows = this.stmt(`SELECT id,created_at AS createdAt,task_id AS taskId,conversation_id AS conversationId,step,source,code,message,details_json AS detailsJson FROM saved_errors ORDER BY created_at DESC LIMIT ?`).all(safeLimit);
    }
    return rows.map(row => ({ ...row, details: JSON.parse(row.detailsJson || '{}'), detailsJson: undefined }));
  }

  recordWorkflowCandidate({ taskId, actorId, conversationId = null, goal, workflow, status = 'pending' }) {
    if (!taskId || !actorId || !goal || !workflow || typeof workflow !== 'object') return null;
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO workflow_candidates(id,task_id,actor_id,conversation_id,goal,workflow_json,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET actor_id=excluded.actor_id,conversation_id=excluded.conversation_id,goal=excluded.goal,workflow_json=excluded.workflow_json,status=excluded.status,updated_at=excluded.updated_at`)
      // Candidates are pending owner-review artifacts: retain exact paths so the
      // successful process can be inspected and repaired before promotion. They
      // are never executable until an owner explicitly promotes/parameterizes it.
      .run(crypto.randomUUID(), String(taskId), String(actorId).slice(0, 160), conversationId, redact(goal), JSON.stringify(workflow), status, now, now);
    return this.getWorkflowCandidate(taskId);
  }

  getWorkflowCandidate(taskId) {
    const row = this.db.prepare(`SELECT id,task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,workflow_json AS workflowJson,status,failure_count AS failureCount,last_error_code AS lastErrorCode,repair_suggestion AS repairSuggestion,created_at AS createdAt,updated_at AS updatedAt FROM workflow_candidates WHERE task_id=?`).get(String(taskId));
    if (!row) return null;
    row.workflow = JSON.parse(row.workflowJson); delete row.workflowJson;
    return row;
  }

  listWorkflowCandidates({ status = null, limit = 20 } = {}) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    const rows = status
      ? this.db.prepare(`SELECT task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,workflow_json AS workflowJson,status,failure_count AS failureCount,last_error_code AS lastErrorCode,repair_suggestion AS repairSuggestion,created_at AS createdAt,updated_at AS updatedAt FROM workflow_candidates WHERE status=? ORDER BY updated_at DESC LIMIT ?`).all(String(status), cap)
      : this.db.prepare(`SELECT task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,workflow_json AS workflowJson,status,failure_count AS failureCount,last_error_code AS lastErrorCode,repair_suggestion AS repairSuggestion,created_at AS createdAt,updated_at AS updatedAt FROM workflow_candidates ORDER BY updated_at DESC LIMIT ?`).all(cap);
    return rows.map(row => { row.workflow = JSON.parse(row.workflowJson); delete row.workflowJson; return row; });
  }

  recordWorkflowCandidateFailure(taskId, { errorCode = 'WORKFLOW_REPLAY_FAILED', repairSuggestion = null } = {}) {
    this.db.prepare(`UPDATE workflow_candidates SET failure_count=failure_count+1,last_error_code=?,repair_suggestion=?,updated_at=? WHERE task_id=?`)
      .run(String(errorCode).slice(0, 80), repairSuggestion ? String(repairSuggestion).slice(0, 500) : null, new Date().toISOString(), String(taskId));
    return this.getWorkflowCandidate(taskId);
  }

  resolveMemoryTarget(actorId, { scope = 'actor', conversationId = null } = {}) {
    if (scope === 'global') return GLOBAL_ACTOR;
    if (scope === 'chat' && conversationId) return `chat:${String(conversationId).slice(0, 150)}`;
    return String(actorId || 'local-owner').slice(0, 160);
  }

  saveMemory(actorId, key, content, { kind = 'fact', importance = 3, pinned = false, source = 'agent', scope = 'actor', conversationId = null, trustLevel = null, memoryClass = null, provenance = null, provenanceJson = null } = {}) {
    const targetActor = this.resolveMemoryTarget(actorId, { scope, conversationId });
    const cleanKey = String(key).trim().slice(0, 80); const text = redact(content);
    const safeKind = MEMORY_KINDS.includes(kind) ? kind : 'fact';
    const safeImportance = Math.max(1, Math.min(5, Number.isInteger(importance) ? importance : 3));
    const safeSource = String(source || 'agent');
    const isUntrustedSource = safeSource.startsWith('screening_untrusted') || safeSource.startsWith('external') || safeSource.startsWith('tool:');
    const resolvedTrust = trustLevel || (isUntrustedSource ? 'external_content' : (safeSource === 'agent' || safeSource === 'post_task_reflection' ? 'trusted_config' : 'external_content'));
    const resolvedClass = memoryClass || (isUntrustedSource ? 'unverified_claim' : (safeKind === 'preference' ? 'verified_user_preference' : (safeKind === 'rule' ? 'authenticated_owner_decision' : 'observed_fact')));
    const resolvedProvJson = typeof provenanceJson === 'string'
      ? provenanceJson
      : (provenance && typeof provenance === 'object' ? JSON.stringify(provenance) : null);
    const now = new Date().toISOString();
    // Same fact under a different key in the same scope: update that record instead of storing a near-duplicate.
    const duplicate = this.db.prepare('SELECT memory_key AS key FROM agent_memory WHERE actor_id=? AND memory_key<>?').all(targetActor, cleanKey)
      .find(row => normalizeText(this.db.prepare('SELECT content FROM agent_memory WHERE actor_id=? AND memory_key=?').get(targetActor, row.key)?.content) === normalizeText(text));
    const targetKey = duplicate?.key || cleanKey;
    this.db.prepare(`INSERT INTO agent_memory(actor_id,memory_key,content,updated_at,kind,importance,pinned,source,created_at,trust_level,memory_class,provenance_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(actor_id,memory_key) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at,kind=excluded.kind,importance=excluded.importance,pinned=excluded.pinned,source=excluded.source,trust_level=excluded.trust_level,memory_class=excluded.memory_class,provenance_json=excluded.provenance_json`)
      .run(targetActor, targetKey, text, now, safeKind, safeImportance, pinned ? 1 : 0, safeSource, now, resolvedTrust, resolvedClass, resolvedProvJson);
    const pruned = this.pruneMemories(targetActor);
    const resolvedScope = targetActor === GLOBAL_ACTOR ? 'global' : targetActor.startsWith('chat:') ? 'chat' : 'actor';
    return { key: targetKey, scope: resolvedScope, merged: Boolean(duplicate), pruned, kind: safeKind, importance: safeImportance, pinned: Boolean(pinned), trustLevel: resolvedTrust, memoryClass: resolvedClass };
  }

  // Controlled memory budget: keep pinned, preference, rule, and high-importance records intact while pruning stale low-value noise.
  pruneMemories(targetActor, { maxUnpinned = 80 } = {}) {
    const cap = Math.max(20, Math.min(300, Number(maxUnpinned) || 80));
    const candidates = this.db.prepare(`
      SELECT memory_key AS key
      FROM agent_memory
      WHERE actor_id = ? AND pinned = 0 AND kind NOT IN ('preference', 'rule') AND importance <= 3
      ORDER BY importance DESC, use_count DESC, COALESCE(last_used_at, updated_at) DESC
    `).all(targetActor);
    if (candidates.length <= cap) return 0;
    const toRemove = candidates.slice(cap);
    const del = this.db.prepare('DELETE FROM agent_memory WHERE actor_id=? AND memory_key=?');
    for (const row of toRemove) del.run(targetActor, row.key);
    return toRemove.length;
  }

  getActorConversationIds(actorId, currentConversationId = null) {
    const convs = new Set();
    if (currentConversationId) convs.add(String(currentConversationId).slice(0, 200));
    if (!this.db) return convs;
    const actor = String(actorId || '').trim().slice(0, 160);
    const digits = actorPhoneDigits(actor);
    if (digits) {
      convs.add(`${digits}@s.whatsapp.net`);
      convs.add(`${digits}@c.us`);
    }
    const senderCandidates = [...new Set([actor, digits, digits ? `${digits}@s.whatsapp.net` : '', digits ? `${digits}@lid` : ''].filter(Boolean))];
    if (senderCandidates.length) {
      const ph = senderCandidates.map(() => '?').join(',');
      const msgRows = this.db.prepare(`SELECT DISTINCT conversation_id AS conversationId FROM conversation_messages WHERE sender_id IN (${ph})`).all(...senderCandidates);
      for (const r of msgRows) if (r.conversationId) convs.add(r.conversationId);
    }
    if (actor) {
      const taskRows = this.db.prepare('SELECT DISTINCT conversation_id AS conversationId FROM tasks WHERE actor_id=?').all(actor);
      for (const r of taskRows) if (r.conversationId) convs.add(r.conversationId);
    }
    return convs;
  }

  memoryRows(actorId, conversationId = null, { scope = null, isOwner = false, terms = [] } = {}) {
    const actor = String(actorId || 'local-owner').slice(0, 160);
    const chatActor = conversationId ? `chat:${String(conversationId).slice(0, 150)}` : null;
    const likeTerms = Array.isArray(terms) ? terms.filter(t => t && t.length >= 2).slice(0, 10) : [];
    const likeClause = likeTerms.length
      ? `(${likeTerms.map(() => "(LOWER(memory_key) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\')").join(' OR ')})`
      : '';
    const likeParams = likeTerms.flatMap(t => {
      const p = `%${escapeLike(t)}%`;
      return [p, p];
    });
    let rows;
    const baseColQuery = 'SELECT actor_id AS actorId,memory_key AS key,content,kind,importance,pinned,source,updated_at AS updatedAt,last_used_at AS lastUsedAt,use_count AS useCount,trust_level AS trustLevel,memory_class AS memoryClass,provenance_json AS provenanceJson FROM agent_memory';
    if (scope === 'chat') {
      rows = chatActor ? this.db.prepare(`${baseColQuery} WHERE actor_id=?`).all(chatActor) : [];
    } else if (scope === 'actor') {
      rows = this.db.prepare(`${baseColQuery} WHERE actor_id=?`).all(actor);
    } else if (scope === 'global') {
      rows = this.db.prepare(`${baseColQuery} WHERE actor_id=?`).all(GLOBAL_ACTOR);
    } else if (scope === 'all' || scope === 'chats') {
      if (isOwner) {
        rows = likeClause
          ? this.db.prepare(`${baseColQuery} WHERE ${likeClause}`).all(...likeParams)
          : this.db.prepare(baseColQuery).all();
      } else {
        const userConvs = [...this.getActorConversationIds(actor, conversationId)].map(c => `chat:${String(c).slice(0, 150)}`);
        const allowedActors = [...new Set([actor, GLOBAL_ACTOR, ...userConvs])];
        const placeholders = allowedActors.map(() => '?').join(',');
        rows = likeClause
          ? this.db.prepare(`${baseColQuery} WHERE actor_id IN (${placeholders}) AND ${likeClause}`).all(...allowedActors, ...likeParams)
          : this.db.prepare(`${baseColQuery} WHERE actor_id IN (${placeholders})`).all(...allowedActors);
      }
    } else {
      const actors = [actor, GLOBAL_ACTOR];
      if (chatActor && !actors.includes(chatActor)) actors.push(chatActor);
      const placeholders = actors.map(() => '?').join(',');
      rows = this.db.prepare(`${baseColQuery} WHERE actor_id IN (${placeholders})`).all(...actors);
    }
    return rows.map(row => {
      let provenance = null;
      if (row.provenanceJson) {
        try { provenance = JSON.parse(row.provenanceJson); } catch { provenance = null; }
      }
      return {
        ...row,
        provenanceJson: undefined,
        provenance,
        trustLevel: row.trustLevel || 'external_content',
        memoryClass: row.memoryClass || 'observed_fact',
        pinned: Boolean(row.pinned),
        scope: row.actorId === GLOBAL_ACTOR ? 'global' : row.actorId.startsWith('chat:') ? 'chat' : 'actor',
        conversationId: row.actorId.startsWith('chat:') ? row.actorId.slice(5) : null
      };
    });
  }

  searchMemorySync(actorId, query = '', opts = {}) { return this.searchMemory(actorId, query, opts); }
  saveMemorySync(actorId, key, content, opts = {}) { return this.saveMemory(actorId, key, content, opts); }
  deleteMemorySync(actorId, key, opts = {}) { return this.deleteMemory(actorId, key, opts); }
  memoryContextSync(actorIdOrOpts, maybeGoal = '') { return this.memoryContext(actorIdOrOpts, maybeGoal); }
  memoryRowsSync(actorId, conversationId = null, opts = {}) { return this.memoryRows(actorId, conversationId, opts); }
  coreMemoriesSync(actorId, limit = 24, conversationId = null) { return this.coreMemories(actorId, limit, conversationId); }

  listMemory(actorId, { conversationId = null, scope = null, kind = null, limit = 50, isOwner = false } = {}) {
    return this.memoryRows(actorId, conversationId, { scope, isOwner })
      .filter(row => (!kind || row.kind === kind))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  // Standing preferences, rules, pinned items and important lessons: injected into every task whether or not the words overlap the request.
  // Excludes untrusted/external instructions and unverified claims to prevent memory poisoning from entering core standing context.
  coreMemories(actorId, limit = 24, conversationId = null) {
    const scopeRank = (row) => (row.scope === 'global' ? 0 : (row.scope === 'chat' ? 1 : 2));
    const kindRank = (row) => (row.kind === 'rule' ? 0 : (row.kind === 'preference' ? 1 : (row.kind === 'lesson' ? 2 : 3)));
    return this.memoryRows(actorId, conversationId)
      .filter(row => {
        const src = String(row.source || '').toLowerCase();
        if (src.startsWith('screening_untrusted') || src.startsWith('external') || src.startsWith('tool:')) return false;
        if (row.trustLevel === 'untrusted_instruction' || row.trustLevel === 'external_content') return false;
        if (row.memoryClass === 'external_instruction' || row.memoryClass === 'unverified_claim') return false;
        return row.pinned || row.kind === 'preference' || row.kind === 'rule' || (row.kind === 'lesson' && row.importance >= 4);
      })
      .sort((a, b) =>
        Number(b.pinned) - Number(a.pinned)
        || b.importance - a.importance
        || kindRank(a) - kindRank(b)
        || scopeRank(a) - scopeRank(b)
        || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
      )
      .slice(0, limit);
  }

  searchMemory(actorId, query = '', { limit = 20, kind = null, touch = false, conversationId = null, scope = null, about = null, linkOwnerActorId = null, keywords = [], isOwner = false } = {}) {
    if (about) {
      const label = normalizeText(about);
      if (!label || !String(query || '').trim()) return [];
      const link = this.listMemoryPersonLinks(linkOwnerActorId || actorId, conversationId).find(item => normalizeText(item.label) === label);
      if (!link) return [];
      return this.searchMemory(link.personActorId, query, { limit: Math.min(8, limit), kind, touch, scope: 'actor', keywords });
    }
    const terms = combineSearchTerms(query, keywords);
    const effectiveIsOwner = isOwner || (scope === 'all' && !String(actorId || '').startsWith('whatsapp:'));
    const ranked = this.memoryRows(actorId, conversationId, { scope, isOwner: effectiveIsOwner, terms: (scope === 'all' || scope === 'chats') ? terms : [] })
      .filter(row => (!kind || row.kind === kind))
      .map(row => {
        const keyMatch = relevance(row.key, terms) * 1.6;
        const kindMatch = relevance(row.kind, terms) * 0.8;
        const contentMatch = relevance(row.content, terms);
        const match = keyMatch + kindMatch + contentMatch;
        const scopeBoost = row.scope === 'chat' && row.conversationId === conversationId ? 0.65 : (row.scope === 'global' ? 0.35 : 0.25);
        const trustBoost = row.memoryClass === 'unverified_claim' || row.trustLevel === 'external_content' ? -0.8 : 0.5;
        const weight = row.importance * 0.4 + (row.pinned ? 3 : 0) + recencyBonus(row.updatedAt) + Math.min(1, row.useCount / 10) + scopeBoost + trustBoost;
        return { row, match, score: (terms.length ? match * 2 : 0) + weight };
      })
      .filter(item => !terms.length || item.match > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(50, limit))).map(item => item.row);
    if (touch && ranked.length) this.touchMemories(ranked);
    return ranked;
  }

  touchMemories(rows) {
    const now = new Date().toISOString();
    const statement = this.db.prepare('UPDATE agent_memory SET last_used_at=?, use_count=use_count+1 WHERE actor_id=? AND memory_key=?');
    for (const row of rows) statement.run(now, row.actorId, row.key);
  }

  linkMemoryPerson(ownerActorId, personActorId, label, conversationId) {
    const owner = String(ownerActorId || '').slice(0, 160);
    const person = String(personActorId || '').slice(0, 160);
    const name = String(label || '').trim().slice(0, 80);
    const chat = String(conversationId || '').slice(0, 200);
    if (!owner || !person || !name || !chat || owner === person) throw new TypeError('A distinct person actor, label, and current conversation are required.');
    this.db.prepare(`INSERT INTO memory_person_links(owner_actor_id,person_actor_id,person_label,conversation_id,created_at) VALUES(?,?,?,?,?) ON CONFLICT(owner_actor_id,person_actor_id,conversation_id) DO UPDATE SET person_label=excluded.person_label,created_at=excluded.created_at`).run(owner, person, name, chat, new Date().toISOString());
    return { linked: true, label: name, personActorId: person, conversationId: chat };
  }

  unlinkMemoryPerson(ownerActorId, label, conversationId) {
    return Boolean(this.db.prepare('DELETE FROM memory_person_links WHERE owner_actor_id=? AND conversation_id=? AND lower(person_label)=lower(?)').run(String(ownerActorId || '').slice(0,160), String(conversationId || '').slice(0,200), String(label || '').trim()).changes);
  }

  listMemoryPersonLinks(ownerActorId, conversationId) {
    if (!ownerActorId || !conversationId) return [];
    return this.db.prepare('SELECT person_actor_id AS personActorId,person_label AS label,conversation_id AS conversationId,created_at AS createdAt FROM memory_person_links WHERE owner_actor_id=? AND conversation_id=? ORDER BY person_label').all(String(ownerActorId).slice(0,160), String(conversationId).slice(0,200));
  }

  // Memory the task should start with: standing core memories first (global + chat + actor), then query-matched relevant memories, bounded stably.
  memoryContext(actorIdOrOpts, maybeGoal = '') {
    const opts = actorIdOrOpts && typeof actorIdOrOpts === 'object'
      ? actorIdOrOpts
      : { actorId: actorIdOrOpts, goal: maybeGoal, conversationId: null };
    const { actorId, conversationId = null, goal = '', maxChars = 12000, coreLimit = 24, relevantLimit = 20 } = opts;
    const core = this.coreMemories(actorId, coreLimit, conversationId)
      .map(row => ({ ...row, retrievalReason: 'standing' }));
    const seen = new Set(core.map(row => `${row.actorId}:${row.key}`));
    const goalTerms = searchTerms(goal);
    const relevant = goalTerms.length > 0
      ? this.searchMemory(actorId, goal, { limit: relevantLimit, conversationId })
          .filter(row => !seen.has(`${row.actorId}:${row.key}`))
          .map(row => ({ ...row, retrievalReason: 'query_match' }))
      : [];
    const selected = [];
    let usedChars = 0;
    for (const row of [...core, ...relevant]) {
      const size = String(row.key).length + String(row.content).length + 48;
      if (selected.length > 0 && usedChars + size > maxChars) continue;
      selected.push(row);
      usedChars += size;
    }
    this.touchMemories(selected);
    return selected.map(({ key, content, kind, importance, pinned, scope, conversationId: memConv, trustLevel, memoryClass, source, retrievalReason, updatedAt }) => ({
      key,
      content,
      kind,
      importance,
      pinned,
      scope,
      ...(memConv ? { conversationId: memConv } : {}),
      trustLevel,
      memoryClass,
      ...(source ? { source } : {}),
      ...(retrievalReason ? { retrievalReason } : {}),
      updatedAt
    }));
  }

  // Full structured memory fetch for task loops and inbound message screening.
  structuredMemoryContext(actorIdOrOpts, maybeGoal = '') {
    const opts = actorIdOrOpts && typeof actorIdOrOpts === 'object'
      ? actorIdOrOpts
      : { actorId: actorIdOrOpts, goal: maybeGoal, conversationId: null };
    const {
      actorId,
      conversationId = null,
      goal = '',
      maxChars = 12000,
      episodeLimit = 8,
      adaptiveLessonLimit = 6,
      fallbackRecentEpisodes = true,
      crossChatRecall = null
    } = opts;
    const memories = this.memoryContext({ actorId, conversationId, goal, maxChars });
    let episodes = typeof this.searchEpisodes === 'function'
      ? (this.searchEpisodes(actorId, goal, episodeLimit) || [])
      : [];
    if (fallbackRecentEpisodes && episodes.length === 0 && String(goal || '').trim() && typeof this.searchEpisodes === 'function') {
      episodes = this.searchEpisodes(actorId, '', Math.min(4, episodeLimit)) || [];
    }
    const adaptiveLessons = typeof this.searchAdaptiveLessons === 'function'
      ? (this.searchAdaptiveLessons({ actorId, conversationId, query: goal, limit: adaptiveLessonLimit }) || [])
      : [];
    const linkedPeople = (actorId && conversationId && typeof this.listMemoryPersonLinks === 'function')
      ? this.listMemoryPersonLinks(actorId, conversationId).map(item => item.label).filter(Boolean)
      : [];
    const structured = structureMemories(memories, {
      episodes,
      adaptiveLessons,
      linkedPeople,
      crossChatRecall
    });
    return {
      memories,
      episodes,
      adaptiveLessons,
      linkedPeople,
      ...structured
    };
  }

  memoryStats(actorId = null, conversationId = null) {
    const rows = actorId ? this.memoryRows(actorId, conversationId) : this.db.prepare('SELECT actor_id AS actorId,memory_key AS key,content,kind FROM agent_memory').all();
    const byKind = {}; for (const row of rows) byKind[row.kind || 'fact'] = (byKind[row.kind || 'fact'] || 0) + 1;
    return { total: rows.length, byKind };
  }

  // Repair: merge memories whose normalized content is identical (keeps the most important / pinned / newest).
  dedupeMemories(actorId = null) {
    const rows = this.db.prepare('SELECT actor_id AS actorId,memory_key AS key,content,importance,pinned,updated_at AS updatedAt FROM agent_memory' + (actorId ? ' WHERE actor_id=?' : '')).all(...(actorId ? [String(actorId).slice(0, 160)] : []));
    const groups = new Map();
    for (const row of rows) { const id = `${row.actorId}\u0000${normalizeText(row.content)}`; groups.set(id, [...(groups.get(id) || []), row]); }
    let removed = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => b.pinned - a.pinned || b.importance - a.importance || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      for (const extra of group.slice(1)) { this.db.prepare('DELETE FROM agent_memory WHERE actor_id=? AND memory_key=?').run(extra.actorId, extra.key); removed += 1; }
    }
    return { removed };
  }

  recordEpisode({ actorId, taskId, goal, outcome, status = 'completed', errorCode = null, conversationId = null }) {
    const resolvedConvId = conversationId || this.getTask(taskId)?.conversationId || null;
    this.db.prepare(`INSERT INTO agent_episodes(id,actor_id,task_id,goal,outcome,completed_at,status,error_code,conversation_id) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET actor_id=excluded.actor_id,goal=excluded.goal,outcome=excluded.outcome,completed_at=excluded.completed_at,status=excluded.status,error_code=excluded.error_code,conversation_id=COALESCE(excluded.conversation_id,agent_episodes.conversation_id)`)
      .run(crypto.randomUUID(), String(actorId).slice(0, 160), taskId, redact(goal), redact(String(outcome).slice(0, 2000)), new Date().toISOString(), status, errorCode, resolvedConvId);
  }

  searchEpisodes(actorIdOrOpts, query = '', limit = 8, conversationId = null, scope = null) {
    let actorId = actorIdOrOpts;
    let keywords = [];
    let isOwner = false;
    if (actorIdOrOpts && typeof actorIdOrOpts === 'object') {
      actorId = actorIdOrOpts.actorId;
      query = actorIdOrOpts.query ?? '';
      limit = actorIdOrOpts.limit ?? 8;
      conversationId = actorIdOrOpts.conversationId ?? null;
      scope = actorIdOrOpts.scope ?? 'actor';
      keywords = actorIdOrOpts.keywords ?? [];
      isOwner = Boolean(actorIdOrOpts.isOwner);
    }
    const actor = String(actorId || '').slice(0, 160);
    const terms = combineSearchTerms(query, keywords);
    const allScope = scope === 'all' || scope === 'chats';
    // A chat scope must be requested explicitly in object form; retain the
    // legacy positional fourth argument as an explicit shared-chat request.
    const shared = Boolean(conversationId && (scope === 'chat' || (scope === null && arguments.length >= 4)));
    const likeTerms = terms.filter(t => t && t.length >= 2).slice(0, 10);
    const likeClause = likeTerms.length
      ? `(${likeTerms.map(() => "(LOWER(goal) LIKE ? ESCAPE '\\' OR LOWER(outcome) LIKE ? ESCAPE '\\')").join(' OR ')})`
      : '';
    const likeParams = likeTerms.flatMap(t => {
      const p = `%${escapeLike(t)}%`;
      return [p, p];
    });
    const baseSelect = 'SELECT task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,outcome,completed_at AS completedAt,status,error_code AS errorCode FROM agent_episodes';
    let rows;
    if (allScope) {
      if (isOwner) {
        rows = likeClause
          ? this.db.prepare(`${baseSelect} WHERE ${likeClause} ORDER BY completed_at DESC LIMIT 200`).all(...likeParams)
          : this.db.prepare(`${baseSelect} ORDER BY completed_at DESC LIMIT 200`).all();
      } else {
        const userConvs = [...this.getActorConversationIds(actor, conversationId)];
        if (userConvs.length) {
          const ph = userConvs.map(() => '?').join(',');
          const userClause = `(actor_id=? OR conversation_id IN (${ph}))`;
          rows = likeClause
            ? this.db.prepare(`${baseSelect} WHERE ${userClause} AND ${likeClause} ORDER BY completed_at DESC LIMIT 200`).all(actor, ...userConvs, ...likeParams)
            : this.db.prepare(`${baseSelect} WHERE ${userClause} ORDER BY completed_at DESC LIMIT 200`).all(actor, ...userConvs);
        } else {
          rows = likeClause
            ? this.db.prepare(`${baseSelect} WHERE actor_id=? AND ${likeClause} ORDER BY completed_at DESC LIMIT 200`).all(actor, ...likeParams)
            : this.db.prepare(`${baseSelect} WHERE actor_id=? ORDER BY completed_at DESC LIMIT 200`).all(actor);
        }
      }
    } else if (shared) {
      rows = this.db.prepare(`${baseSelect} WHERE conversation_id=?`).all(String(conversationId).slice(0, 200));
    } else {
      rows = this.db.prepare(`${baseSelect} WHERE actor_id=?`).all(actor);
    }
    return rows.map(row => ({
      row,
      score: (relevance(row.goal, terms) * 1.3) + relevance(row.outcome, terms) + (conversationId && row.conversationId === conversationId ? 0.5 : 0),
      time: Date.parse(row.completedAt) || 0
    }))
      .filter(item => !terms.length || item.score > 0).sort((a, b) => b.score - a.score || b.time - a.time)
      .slice(0, Math.max(1, Math.min(25, limit))).map(({ row }) => {
        const traces = this.listTaskTraces(row.taskId);
        const successfulTools = [...new Set(traces.filter(trace => trace.event === 'tool.result' && trace.details?.tool).map(trace => String(trace.details.tool).slice(0, 80)))].slice(0, 12);
        const failedTools = [...new Map(traces.filter(trace => trace.event === 'tool.error' && trace.details?.tool).map(trace => [String(trace.details.tool).slice(0, 80), String(trace.details.code || 'TOOL_ERROR').slice(0, 80)])).entries()]
          .slice(0, 12).map(([tool, code]) => ({ tool, code }));
        const plannedTools = [...new Set(traces.filter(trace => trace.event === 'agent.plan_set').flatMap(trace => Array.isArray(trace.details?.steps) ? trace.details.steps : []).map(step => String(step?.tool || '').slice(0, 80)).filter(Boolean))].slice(0, 12);
        return { ...row, learning: { successfulTools, failedTools, plannedTools } };
      });
  }

  searchConversationMessages({ actorId = null, query = '', keywords = [], conversationId = null, scope = 'all', isOwner = false, limit = 15, excludeCurrentChat = false } = {}) {
    if (!this.db) return [];
    const terms = combineSearchTerms(query, keywords);
    const maxRows = Math.max(1, Math.min(50, Number(limit) || 15));
    const allScope = scope === 'all' || scope === 'chats';
    const likeTerms = terms.filter(t => t && t.length >= 2).slice(0, 10);
    const likeClause = likeTerms.length
      ? `(${likeTerms.map(() => "LOWER(content) LIKE ? ESCAPE '\\'").join(' OR ')})`
      : '';
    const likeParams = likeTerms.flatMap(t => [`%${escapeLike(t)}%`]);
    const baseSelect = `SELECT conversation_id AS conversationId,sender_id AS senderId,sender_name AS senderName,sender_role AS senderRole,role,content,message_type AS messageType,message_id AS messageId,created_at AS createdAt
      FROM conversation_messages`;
    const conditions = [];
    const params = [];
    if (allScope) {
      if (!isOwner) {
        const userConvs = [...this.getActorConversationIds(actorId, conversationId)];
        const digits = actorPhoneDigits(actorId);
        const senderCandidates = [...new Set([String(actorId || ''), digits, digits ? `${digits}@s.whatsapp.net` : '', digits ? `${digits}@lid` : ''].filter(Boolean))];
        const subParts = [];
        if (userConvs.length) {
          subParts.push(`conversation_id IN (${userConvs.map(() => '?').join(',')})`);
          params.push(...userConvs);
        }
        if (senderCandidates.length) {
          subParts.push(`sender_id IN (${senderCandidates.map(() => '?').join(',')})`);
          params.push(...senderCandidates);
        }
        if (!subParts.length) return [];
        conditions.push(`(${subParts.join(' OR ')})`);
      }
      if (excludeCurrentChat && conversationId) {
        conditions.push('conversation_id <> ?');
        params.push(String(conversationId).slice(0, 200));
      }
    } else if (conversationId) {
      conditions.push('conversation_id = ?');
      params.push(String(conversationId).slice(0, 200));
    } else {
      return [];
    }
    if (likeClause) {
      conditions.push(likeClause);
      params.push(...likeParams);
    }
    const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db.prepare(`${baseSelect} ${whereSql} ORDER BY created_at DESC LIMIT 250`).all(...params);
    return rows
      .map(row => {
        const score = terms.length ? relevance(row.content, terms) : 1;
        const time = Date.parse(row.createdAt) || 0;
        const chatType = row.conversationId.endsWith('@g.us')
          ? 'group'
          : row.conversationId.endsWith('@newsletter')
            ? 'channel'
            : row.conversationId.includes('@')
              ? 'dm'
              : 'dashboard';
        return {
          row: {
            chatId: row.conversationId,
            chatType,
            inCurrentChat: Boolean(conversationId && row.conversationId === conversationId),
            senderName: row.senderName || row.senderId || 'unknown',
            senderRole: row.senderRole,
            role: row.role,
            isSelf: row.role === 'assistant' || row.senderId === 'emma',
            content: redact(String(row.content || '').slice(0, 400)),
            messageId: row.messageId || null,
            createdAt: row.createdAt
          },
          score: score + recencyBonus(row.createdAt) * 0.35,
          match: score,
          time
        };
      })
      .filter(item => !terms.length || item.match > 0)
      .sort((a, b) => b.score - a.score || b.time - a.time)
      .slice(0, maxRows)
      .map(item => item.row);
  }

  crossChatRecall({ actorId = 'local-owner', conversationId = null, query = '', keywords = [], isOwner = false, limit = 8 } = {}) {
    const terms = combineSearchTerms(query, keywords);
    if (!terms.length) {
      return { terms: [], scope: isOwner ? 'all' : 'user_chats', memories: [], episodes: [], messages: [], triggers: [] };
    }
    const memories = this.searchMemory(actorId, query, {
      keywords,
      scope: 'all',
      conversationId,
      isOwner,
      limit,
      touch: true
    }).map(({ key, content, kind, importance, pinned, scope, conversationId: memConv, updatedAt }) => ({
      key,
      content,
      kind,
      importance,
      pinned,
      scope,
      ...(memConv ? { chatId: memConv } : {}),
      updatedAt
    }));
    const episodes = this.searchEpisodes({
      actorId,
      query,
      keywords,
      conversationId,
      scope: 'all',
      isOwner,
      limit: Math.min(8, limit)
    }).map(({ taskId, conversationId: epConv, goal, outcome, completedAt, status }) => ({
      taskId: String(taskId || '').slice(0, 8),
      ...(epConv ? { chatId: epConv } : {}),
      goal: redact(String(goal || '').slice(0, 200)),
      outcome: redact(String(outcome || '').slice(0, 320)),
      status,
      completedAt
    }));
    const messages = this.searchConversationMessages({
      actorId,
      query,
      keywords,
      conversationId,
      scope: 'all',
      isOwner,
      limit
    });
    const allowedConvs = isOwner ? null : this.getActorConversationIds(actorId, conversationId);
    const triggers = (typeof this.listWhatsAppTriggers === 'function' ? this.listWhatsAppTriggers({ scope: 'all', includeDisabled: true }) : [])
      .filter(t => isOwner || t.conversationId === '*' || t.ownerActorId === actorId || allowedConvs?.has(t.conversationId))
      .map(t => {
        const hay = `${t.name || ''} ${t.description || ''} ${t.eventType || ''} ${JSON.stringify(t.conditions || [])} ${JSON.stringify(t.actions || [])}`;
        const score = relevance(hay, terms);
        return { t, score };
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6)
      .map(({ t }) => ({
        id: t.id,
        name: t.name,
        scope: t.scope,
        chatId: t.conversationId,
        enabled: Boolean(t.enabled),
        eventType: t.eventType,
        description: t.description || ''
      }));
    return {
      terms,
      scope: isOwner ? 'all' : 'user_chats',
      memories,
      episodes,
      messages,
      triggers
    };
  }

  queryMemorySync(requestOrOpts = '', maybeOpts = {}) {
    return this.queryMemory(requestOrOpts, maybeOpts);
  }

  // Full-database memory query with ZERO hardcoded access blocks.
  // Retrieves candidates across agent_memory, agent_episodes, agent_lessons, and conversation_messages
  // and annotates each item with ownership/scope/chat provenance so the model decides both relevance and access.
  queryMemory(requestOrOpts = '', maybeOpts = {}) {
    const opts = requestOrOpts && typeof requestOrOpts === 'object'
      ? { ...maybeOpts, ...requestOrOpts }
      : { ...(maybeOpts || {}), query: requestOrOpts };
    const {
      query = '',
      request = '',
      keywords = [],
      actorId = null,
      actorRole = null,
      conversationId = null,
      scope = null,
      kind = null,
      about = null,
      candidateLimit = 45,
      includeEpisodes = true,
      includeLessons = true,
      includeMessages = true,
      fallbackLimit = 18
    } = opts;

    if (!this.db) {
      return {
        query: String(query || request || '').trim(),
        request: String(request || query || '').trim(),
        terms: [],
        noHardcodedBlock: true,
        totalScanned: { memories: 0, episodes: 0, lessons: 0, messages: 0 },
        candidates: []
      };
    }

    const effectiveQuery = String(query || request || about || '').trim();
    const effectiveRequest = String(request || query || effectiveQuery || '').trim();
    const extraKeywords = [
      ...(Array.isArray(keywords) ? keywords : (typeof keywords === 'string' && keywords.trim() ? [keywords.trim()] : [])),
      ...(about ? [String(about).trim()] : [])
    ];
    const terms = combineSearchTerms(`${effectiveRequest} ${effectiveQuery}`, extraKeywords);
    const reqActor = actorId ? String(actorId).slice(0, 160) : null;
    const reqDigits = actorPhoneDigits(reqActor);
    const reqRole = actorRole ? String(actorRole).trim().toLowerCase() : null;
    const reqIsOwner = reqRole === 'owner' || reqRole === 'local-owner';
    const currentConv = conversationId ? String(conversationId).slice(0, 200) : null;
    const maxCandidates = Math.max(5, Math.min(100, Number(candidateLimit) || 45));
    const maxFallback = Math.max(4, Math.min(40, Number(fallbackLimit) || 18));

    const ownerLinkedActors = new Set();
    if (currentConv) {
      try {
        const linkRows = this.db.prepare('SELECT person_actor_id AS personActorId, person_label AS label FROM memory_person_links WHERE conversation_id=?').all(currentConv);
        for (const lr of linkRows) {
          if (lr.personActorId) ownerLinkedActors.add(String(lr.personActorId));
        }
      } catch {}
    }

    const buildAccessHints = (ownerActor, itemScope, itemChatId) => {
      const ownerStr = String(ownerActor || '');
      const ownerDigits = actorPhoneDigits(ownerStr);
      const belongsToRequester = Boolean(
        reqActor && (
          ownerStr === reqActor
          || (reqDigits && ownerDigits && reqDigits === ownerDigits)
        )
      );
      const isGlobal = itemScope === 'global' || ownerStr === GLOBAL_ACTOR;
      const isCurrentChat = Boolean(currentConv && itemChatId && itemChatId === currentConv);
      return {
        requesterActorId: reqActor,
        requesterRole: reqRole,
        requesterIsOwner: reqIsOwner,
        currentChatId: currentConv,
        belongsToRequester,
        isGlobal,
        isCurrentChat,
        isCrossActor: !belongsToRequester && !isGlobal && itemScope !== 'chat',
        isCrossChat: Boolean(itemChatId && (!currentConv || itemChatId !== currentConv)),
        linkedInCurrentChat: Boolean(ownerStr && ownerLinkedActors.has(ownerStr))
      };
    };

    const allCandidates = [];
    const totalScanned = { memories: 0, episodes: 0, lessons: 0, messages: 0 };

    // 1. Scan ENTIRE agent_memory table (no hardcoded actor/role block).
    const memSql = 'SELECT actor_id AS actorId,memory_key AS key,content,kind,importance,pinned,source,updated_at AS updatedAt,last_used_at AS lastUsedAt,use_count AS useCount,trust_level AS trustLevel,memory_class AS memoryClass FROM agent_memory ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT 600';
    const rawMemories = this.db.prepare(memSql).all();
    totalScanned.memories = rawMemories.length;

    const scoredMemories = [];
    const fallbackMemories = [];
    for (let i = 0; i < rawMemories.length; i += 1) {
      const row = rawMemories[i];
      const itemScope = row.actorId === GLOBAL_ACTOR ? 'global' : row.actorId.startsWith('chat:') ? 'chat' : 'actor';
      const itemChatId = row.actorId.startsWith('chat:') ? row.actorId.slice(5) : null;
      if (scope && !['all', 'database', 'any', 'db'].includes(String(scope).toLowerCase()) && itemScope !== scope) continue;
      if (kind && row.kind !== kind) continue;

      const ownerActor = itemScope === 'chat' ? itemChatId || row.actorId : row.actorId;
      const trustLevel = row.trustLevel || 'external_content';
      const memoryClass = row.memoryClass || 'observed_fact';
      const src = String(row.source || '').toLowerCase();
      const verified = !(
        trustLevel === 'untrusted_instruction'
        || trustLevel === 'external_content'
        || memoryClass === 'external_instruction'
        || memoryClass === 'unverified_claim'
        || src.startsWith('screening_untrusted')
        || src.startsWith('external')
        || src.startsWith('tool:')
      );
      const accessHints = buildAccessHints(row.actorId, itemScope, itemChatId);

      const keyMatch = relevance(row.key, terms) * 1.6;
      const kindMatch = relevance(row.kind, terms) * 0.8;
      const contentMatch = relevance(row.content, terms);
      const actorMatch = relevance(`${row.actorId} ${itemChatId || ''}`, terms) * 0.7;
      const textMatch = keyMatch + kindMatch + contentMatch + actorMatch;

      const baseWeight = (Number(row.importance) || 3) * 0.45
        + (row.pinned ? 2.5 : 0)
        + recencyBonus(row.updatedAt)
        + (verified ? 0.5 : -0.6)
        + (accessHints.isCurrentChat ? 0.4 : 0)
        + (accessHints.belongsToRequester ? 0.35 : 0)
        + (accessHints.isGlobal ? 0.2 : 0);
      const totalScore = Number(((terms.length ? textMatch * 2.2 : 0) + baseWeight).toFixed(4));

      const candidate = {
        id: `mem:${i + 1}`,
        sourceType: 'memory',
        ownerActor,
        rawActorId: row.actorId,
        scope: itemScope,
        chatId: itemChatId,
        kind: row.kind || 'fact',
        key: row.key,
        content: row.content,
        pinned: Boolean(row.pinned),
        importance: Number(row.importance) || 3,
        verified,
        trustLevel,
        memoryClass,
        source: row.source || null,
        updatedAt: row.updatedAt,
        matchScore: Number(textMatch.toFixed(4)),
        score: totalScore,
        accessHints
      };
      if (!terms.length || textMatch > 0) scoredMemories.push(candidate);
      else fallbackMemories.push(candidate);
    }

    scoredMemories.sort((a, b) => b.score - a.score);
    fallbackMemories.sort((a, b) => b.score - a.score);
    allCandidates.push(...scoredMemories.slice(0, maxCandidates));
    if (scoredMemories.length < maxFallback) {
      allCandidates.push(...fallbackMemories.slice(0, maxFallback - scoredMemories.length));
    }

    // 2. Scan ENTIRE agent_episodes table (no hardcoded block).
    if (includeEpisodes) {
      const rawEpisodes = this.db.prepare(
        'SELECT task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,outcome,completed_at AS completedAt,status,error_code AS errorCode FROM agent_episodes ORDER BY completed_at DESC LIMIT 250'
      ).all();
      totalScanned.episodes = rawEpisodes.length;
      const scoredEps = [];
      const fallbackEps = [];
      for (let i = 0; i < rawEpisodes.length; i += 1) {
        const ep = rawEpisodes[i];
        const accessHints = buildAccessHints(ep.actorId, ep.conversationId ? 'chat' : 'actor', ep.conversationId || null);
        const textMatch = (relevance(ep.goal, terms) * 1.4) + relevance(ep.outcome, terms) + relevance(ep.conversationId || '', terms) * 0.4;
        const score = Number(((terms.length ? textMatch * 2 : 0) + recencyBonus(ep.completedAt) + (accessHints.isCurrentChat ? 0.35 : 0) + (accessHints.belongsToRequester ? 0.3 : 0)).toFixed(4));
        const item = {
          id: `ep:${i + 1}`,
          sourceType: 'episode',
          ownerActor: ep.actorId || 'unknown',
          rawActorId: ep.actorId || 'unknown',
          scope: ep.conversationId ? 'chat' : 'actor',
          chatId: ep.conversationId || null,
          kind: 'episode',
          key: `episode.${String(ep.taskId || '').slice(0, 8)}`,
          content: `Goal: ${redact(String(ep.goal || '')).slice(0, 220)} | Outcome (${ep.status || 'completed'}): ${redact(String(ep.outcome || '')).slice(0, 320)}`,
          goal: redact(String(ep.goal || '')),
          outcome: redact(String(ep.outcome || '')),
          status: ep.status || 'completed',
          errorCode: ep.errorCode || null,
          pinned: false,
          importance: 3,
          verified: true,
          trustLevel: 'trusted_config',
          memoryClass: 'observed_fact',
          updatedAt: ep.completedAt,
          matchScore: Number(textMatch.toFixed(4)),
          score,
          accessHints
        };
        if (!terms.length || textMatch > 0) scoredEps.push(item);
        else fallbackEps.push(item);
      }
      scoredEps.sort((a, b) => b.score - a.score);
      fallbackEps.sort((a, b) => b.score - a.score);
      const epTake = scoredEps.length > 0 ? scoredEps.slice(0, 12) : fallbackEps.slice(0, 4);
      allCandidates.push(...epTake);
    }

    // 3. Scan ENTIRE agent_lessons table (no hardcoded block).
    if (includeLessons) {
      try {
        const rawLessons = this.db.prepare(
          "SELECT id,actor_id AS actorId,conversation_id AS conversationId,scope,domain,trigger_pattern AS triggerPattern,error_code AS errorCode,tool_name AS toolName,lesson,resolution,confidence,confidence_tier AS confidenceTier,updated_at AS updatedAt FROM agent_lessons WHERE review_status<>'retired' ORDER BY confidence DESC, updated_at DESC LIMIT 150"
        ).all();
        totalScanned.lessons = rawLessons.length;
        const scoredLessons = [];
        for (let i = 0; i < rawLessons.length; i += 1) {
          const ls = rawLessons[i];
          const textMatch = relevance(`${ls.domain || ''} ${ls.triggerPattern || ''} ${ls.errorCode || ''} ${ls.toolName || ''} ${ls.lesson || ''} ${ls.resolution || ''}`, terms);
          if (terms.length > 0 && textMatch <= 0) continue;
          const accessHints = buildAccessHints(ls.actorId, ls.scope || 'actor', ls.conversationId || null);
          const score = Number(((terms.length ? textMatch * 1.9 : 0) + (Number(ls.confidence) || 0.5) * 1.5 + recencyBonus(ls.updatedAt)).toFixed(4));
          scoredLessons.push({
            id: `lesson:${i + 1}`,
            sourceType: 'lesson',
            ownerActor: ls.actorId || 'unknown',
            rawActorId: ls.actorId || 'unknown',
            scope: ls.scope || 'actor',
            chatId: ls.conversationId || null,
            kind: 'lesson',
            key: `lesson.${ls.toolName || ls.domain || 'general'}`,
            content: `${ls.lesson} -> ${ls.resolution}`,
            pinned: ls.confidenceTier === 'proven',
            importance: ls.confidenceTier === 'proven' ? 4 : 3,
            verified: ls.confidenceTier !== 'hypothesis',
            trustLevel: 'trusted_config',
            memoryClass: 'observed_fact',
            updatedAt: ls.updatedAt,
            matchScore: Number(textMatch.toFixed(4)),
            score,
            accessHints
          });
        }
        scoredLessons.sort((a, b) => b.score - a.score);
        allCandidates.push(...scoredLessons.slice(0, 8));
      } catch {}
    }

    // 4. Scan ENTIRE conversation_messages table for matching history (no hardcoded block).
    if (includeMessages && terms.length > 0) {
      const likeTerms = terms.filter(t => t && t.length >= 2).slice(0, 8);
      if (likeTerms.length > 0) {
        const likeClause = `(${likeTerms.map(() => "LOWER(content) LIKE ? ESCAPE '\\'").join(' OR ')})`;
        const likeParams = likeTerms.map(t => `%${escapeLike(t)}%`);
        const rawMsgs = this.db.prepare(
          `SELECT conversation_id AS conversationId,sender_id AS senderId,sender_name AS senderName,sender_role AS senderRole,role,content,message_id AS messageId,created_at AS createdAt FROM conversation_messages WHERE ${likeClause} ORDER BY created_at DESC LIMIT 120`
        ).all(...likeParams);
        totalScanned.messages = rawMsgs.length;
        const scoredMsgs = rawMsgs.map((msg, i) => {
          const textMatch = relevance(msg.content, terms);
          const msgActor = msg.senderId ? (String(msg.senderId).startsWith('whatsapp:') ? msg.senderId : `whatsapp:${msg.senderId}`) : msg.conversationId;
          const accessHints = buildAccessHints(msgActor, 'chat', msg.conversationId || null);
          const score = Number(((textMatch * 1.6) + recencyBonus(msg.createdAt) * 0.6 + (accessHints.isCurrentChat ? 0.35 : 0)).toFixed(4));
          return {
            id: `msg:${i + 1}`,
            sourceType: 'message',
            ownerActor: msgActor || 'unknown',
            rawActorId: msg.senderId || 'unknown',
            scope: 'chat',
            chatId: msg.conversationId || null,
            kind: 'message',
            key: `msg.${msg.senderName || msg.role || 'chat'}`,
            content: `${msg.senderName || msg.senderId || msg.role || 'user'}: ${redact(String(msg.content || '')).slice(0, 360)}`,
            pinned: false,
            importance: 2,
            verified: msg.senderRole === 'owner' || msg.role === 'assistant',
            trustLevel: msg.senderRole === 'owner' ? 'trusted_config' : 'external_content',
            memoryClass: 'observed_fact',
            updatedAt: msg.createdAt,
            matchScore: Number(textMatch.toFixed(4)),
            score,
            accessHints
          };
        }).filter(item => item.matchScore > 0);
        scoredMsgs.sort((a, b) => b.score - a.score);
        allCandidates.push(...scoredMsgs.slice(0, 12));
      }
    }

    allCandidates.sort((a, b) => b.score - a.score || (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
    const boundedCandidates = allCandidates.slice(0, maxCandidates);

    return {
      query: effectiveQuery,
      request: effectiveRequest,
      terms,
      noHardcodedBlock: true,
      requester: {
        actorId: reqActor,
        actorRole: reqRole,
        isOwner: reqIsOwner,
        conversationId: currentConv
      },
      totalScanned,
      candidates: boundedCandidates
    };
  }

  recordAdaptiveLesson({
    actorId = 'local-owner',
    conversationId = null,
    scope = 'actor',
    domain = 'general',
    triggerPattern = '',
    errorCode = null,
    toolName = null,
    lesson,
    resolution,
    confidence = 0.65,
    source = 'auto_recovery'
  } = {}) {
    if (!this.db || !lesson || !resolution) return null;
    const safeScope = ['actor', 'chat', 'global'].includes(scope) ? scope : 'actor';
    const targetActor = safeScope === 'global'
      ? GLOBAL_ACTOR
      : String(actorId || 'local-owner').slice(0, 160);
    const cleanConv = conversationId ? String(conversationId).slice(0, 200) : null;
    const cleanDomain = String(domain || 'general').trim().toLowerCase().slice(0, 40) || 'general';
    const cleanTrigger = redact(String(triggerPattern || lesson).trim()).slice(0, 240);
    const cleanCode = errorCode ? String(errorCode).trim().slice(0, 80) : null;
    const cleanTool = toolName ? String(toolName).trim().slice(0, 80) : null;
    const cleanLesson = redact(String(lesson).trim()).slice(0, 400);
    const cleanResolution = redact(String(resolution).trim()).slice(0, 500);
    if (!cleanLesson || !cleanResolution) return null;
    const safeConfidence = Math.max(0.1, Math.min(0.99, Number(confidence) || 0.65));
    const computeTier = (conf, successes) => (conf >= 0.78 && successes >= 2) ? 'proven' : (conf >= 0.55 ? 'likely' : 'hypothesis');
    const now = new Date().toISOString();

    const existingRows = this.db.prepare(`
      SELECT id, lesson, resolution, trigger_pattern AS triggerPattern, error_code AS errorCode,
             tool_name AS toolName, confidence, success_count AS successCount, failure_count AS failureCount,
             version, review_status AS reviewStatus
      FROM agent_lessons
      WHERE actor_id=? AND scope=? AND review_status<>'retired'
      ORDER BY updated_at DESC LIMIT 80
    `).all(targetActor, safeScope);

    const normTrigger = normalizeText(cleanTrigger);
    const normLesson = normalizeText(cleanLesson);
    const duplicate = existingRows.find(row =>
      (cleanCode && row.errorCode === cleanCode && (!cleanTool || row.toolName === cleanTool))
      || (normTrigger && normalizeText(row.triggerPattern) === normTrigger && (!cleanTool || row.toolName === cleanTool))
      || (normLesson && normalizeText(row.lesson) === normLesson)
    );

    const selectLessonCols = 'id,actor_id AS actorId,scope,domain,trigger_pattern AS triggerPattern,error_code AS errorCode,tool_name AS toolName,lesson,resolution,confidence,confidence_tier AS confidenceTier,version,previous_resolution AS previousResolution,review_status AS reviewStatus,success_count AS successCount,failure_count AS failureCount,source,updated_at AS updatedAt';

    if (duplicate) {
      const boosted = Math.max(duplicate.confidence || 0.5, Math.min(0.99, Number(duplicate.confidence || 0.5) + 0.08));
      const nextSuccessCount = Number(duplicate.successCount || 1) + 1;
      const resolutionChanged = cleanResolution !== String(duplicate.resolution || '');
      const nextResolution = cleanResolution.length >= String(duplicate.resolution || '').length ? cleanResolution : duplicate.resolution;
      const nextVersion = resolutionChanged && nextResolution !== duplicate.resolution
        ? Number(duplicate.version || 1) + 1
        : Number(duplicate.version || 1);
      const prevRes = (resolutionChanged && nextResolution !== duplicate.resolution)
        ? String(duplicate.resolution || '').slice(0, 500)
        : null;
      const tier = computeTier(boosted, nextSuccessCount);
      this.db.prepare(`
        UPDATE agent_lessons
        SET resolution=?, confidence=?, confidence_tier=?, version=?, previous_resolution=COALESCE(?, previous_resolution),
            review_status='active', success_count=success_count+1, updated_at=?, conversation_id=COALESCE(?,conversation_id)
        WHERE id=?
      `).run(nextResolution, Number(boosted.toFixed(3)), tier, nextVersion, prevRes, now, cleanConv, duplicate.id);
      return this.db.prepare(`SELECT ${selectLessonCols} FROM agent_lessons WHERE id=?`).get(duplicate.id);
    }

    const id = crypto.randomUUID();
    const initialTier = computeTier(safeConfidence, 1);
    this.db.prepare(`
      INSERT INTO agent_lessons(id,actor_id,conversation_id,scope,domain,trigger_pattern,error_code,tool_name,lesson,resolution,confidence,confidence_tier,version,review_status,success_count,failure_count,source,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, targetActor, cleanConv, safeScope, cleanDomain, cleanTrigger, cleanCode, cleanTool, cleanLesson, cleanResolution, Number(safeConfidence.toFixed(3)), initialTier, 1, 'active', 1, 0, String(source || 'auto_recovery').slice(0, 40), now, now);
    this.pruneAdaptiveLessons(targetActor);
    return this.db.prepare(`SELECT ${selectLessonCols} FROM agent_lessons WHERE id=?`).get(id);
  }

  reinforceAdaptiveLesson(id, { worked = true } = {}) {
    if (!this.db || !id) return null;
    const row = this.db.prepare('SELECT id,confidence,success_count AS successCount,failure_count AS failureCount,review_status AS reviewStatus FROM agent_lessons WHERE id=?').get(String(id));
    if (!row) return null;
    const now = new Date().toISOString();
    const nextConfidence = worked
      ? Math.min(0.99, Number(row.confidence || 0.6) + 0.07)
      : Math.max(0.08, Number(row.confidence || 0.6) - 0.14);
    const nextSuccess = Number(row.successCount || 0) + (worked ? 1 : 0);
    const nextFailure = Number(row.failureCount || 0) + (worked ? 0 : 1);
    const nextTier = (nextConfidence >= 0.78 && nextSuccess >= 2) ? 'proven' : (nextConfidence >= 0.55 ? 'likely' : 'hypothesis');
    const nextReviewStatus = (!worked && nextFailure >= 3 && nextConfidence < 0.35)
      ? 'stale'
      : (worked ? 'active' : (row.reviewStatus || 'active'));
    this.db.prepare(`
      UPDATE agent_lessons
      SET confidence=?, confidence_tier=?, review_status=?, success_count=?, failure_count=?, last_applied_at=?, updated_at=?
      WHERE id=?
    `).run(Number(nextConfidence.toFixed(3)), nextTier, nextReviewStatus, nextSuccess, nextFailure, now, now, row.id);
    return this.db.prepare('SELECT id,actor_id AS actorId,scope,domain,trigger_pattern AS triggerPattern,error_code AS errorCode,tool_name AS toolName,lesson,resolution,confidence,confidence_tier AS confidenceTier,version,previous_resolution AS previousResolution,review_status AS reviewStatus,success_count AS successCount,failure_count AS failureCount,source,updated_at AS updatedAt FROM agent_lessons WHERE id=?').get(row.id);
  }

  pruneAdaptiveLessons(targetActor, { maxPerActor = 120 } = {}) {
    if (!this.db || !targetActor) return 0;
    const rows = this.db.prepare(`
      SELECT id FROM agent_lessons
      WHERE actor_id=?
      ORDER BY CASE WHEN review_status='retired' THEN 1 ELSE 0 END ASC, confidence DESC, (success_count - failure_count) DESC, updated_at DESC
    `).all(String(targetActor));
    if (rows.length <= maxPerActor) return 0;
    const remove = rows.slice(maxPerActor);
    const del = this.db.prepare('DELETE FROM agent_lessons WHERE id=?');
    for (const item of remove) del.run(item.id);
    return remove.length;
  }

  searchAdaptiveLessons({ actorId = 'local-owner', conversationId = null, query = '', toolName = null, errorCode = null, scope = 'actor', limit = 6, touch = false } = {}) {
    if (!this.db) return [];
    const actor = String(actorId || 'local-owner').slice(0, 160);
    const cols = `id,actor_id AS actorId,conversation_id AS conversationId,scope,domain,trigger_pattern AS triggerPattern,
               error_code AS errorCode,tool_name AS toolName,lesson,resolution,confidence,confidence_tier AS confidenceTier,
               version,review_status AS reviewStatus,success_count AS successCount,
               failure_count AS failureCount,source,last_applied_at AS lastAppliedAt,updated_at AS updatedAt`;
    let rows;
    if (scope === 'chat' && conversationId) {
      rows = this.db.prepare(`
        SELECT ${cols}
        FROM agent_lessons
        WHERE conversation_id=? AND scope='chat' AND review_status<>'retired'
      `).all(String(conversationId).slice(0, 200));
    } else if (scope === 'global') {
      rows = this.db.prepare(`
        SELECT ${cols}
        FROM agent_lessons
        WHERE actor_id=? AND scope='global' AND review_status<>'retired'
      `).all(GLOBAL_ACTOR);
    } else {
      rows = this.db.prepare(`
        SELECT ${cols}
        FROM agent_lessons
        WHERE ((actor_id=? AND scope='actor') OR (actor_id=? AND scope='global')) AND review_status<>'retired'
      `).all(actor, GLOBAL_ACTOR);
    }
    const terms = searchTerms(query);
    const cleanTool = toolName ? String(toolName).trim() : null;
    const cleanCode = errorCode ? String(errorCode).trim() : null;
    const ranked = rows
      .filter(row => row.confidence >= 0.2 || (cleanCode && row.errorCode === cleanCode))
      .map(row => {
        const text = `${row.triggerPattern} ${row.lesson} ${row.resolution} ${row.toolName || ''} ${row.errorCode || ''} ${row.domain || ''}`;
        const match = relevance(text, terms);
        const toolBoost = cleanTool && row.toolName === cleanTool ? 2.5 : 0;
        const codeBoost = cleanCode && row.errorCode === cleanCode ? 4.0 : 0;
        const netBonus = Math.min(2, Math.max(-1, (row.successCount - row.failureCount) * 0.25));
        const stalePenalty = row.reviewStatus === 'stale' ? -1.0 : 0;
        const score = (row.confidence * 3) + (terms.length ? match * 1.5 : 0) + toolBoost + codeBoost + netBonus + stalePenalty + recencyBonus(row.updatedAt);
        return { row, match, score };
      })
      .filter(item => {
        if (cleanCode && item.row.errorCode === cleanCode) return true;
        if (cleanTool && item.row.toolName === cleanTool) return true;
        if (!terms.length) return item.row.confidence >= 0.55;
        return item.match > 0 || item.row.confidence >= 0.8;
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(20, Number(limit) || 6)))
      .map(item => item.row);
    if (touch && ranked.length) {
      const now = new Date().toISOString();
      const stmt = this.db.prepare('UPDATE agent_lessons SET last_applied_at=? WHERE id=?');
      for (const row of ranked) stmt.run(now, row.id);
    }
    return ranked;
  }

  learnFromTaskOutcome(taskId, { appliedLessonIds = [] } = {}) {
    const task = this.getTask(taskId);
    if (!task) return [];
    const traces = this.listTaskTraces(taskId);
    const recorded = [];

    if (task.status === 'completed') {
      for (const lessonId of appliedLessonIds) {
        this.reinforceAdaptiveLesson(lessonId, { worked: true });
      }
      const errorsSeen = [];
      const guardrailHints = [];
      for (const tr of traces) {
        if (tr.event === 'tool.error' || tr.event === 'tool.rethink_blocked' || tr.event === 'proposal.repair') {
          errorsSeen.push(tr);
        } else if (tr.event === 'guardrail.rethink') {
          guardrailHints.push(tr);
        } else if (tr.event === 'tool.result' && tr.details?.tool && errorsSeen.length > 0) {
          const priorErr = errorsSeen.pop();
          const errTool = String(priorErr.details?.tool || '').slice(0, 80) || null;
          const errCode = String(priorErr.details?.code || priorErr.details?.reason || 'RECOVERY').slice(0, 80);
          const errMsg = String(priorErr.details?.message || priorErr.details?.reason || errCode).slice(0, 180);
          const fixTool = String(tr.details.tool).slice(0, 80);
          const lessonItem = this.recordAdaptiveLesson({
            actorId: task.actorId,
            conversationId: task.conversationId,
            scope: 'actor',
            domain: fixTool === 'whatsapp_operation' ? 'whatsapp' : 'tools',
            triggerPattern: `${errTool || fixTool} ${errCode} ${task.goal.slice(0, 80)}`,
            errorCode: errCode,
            toolName: errTool || fixTool,
            lesson: `${errTool || 'Tool'} hit ${errCode}: ${errMsg}`,
            resolution: `Recovered cleanly using ${fixTool}${fixTool === 'whatsapp_operation' && tr.details?.args?.operation ? ` (${tr.details.args.operation})` : ''} after adapting inputs/approach.`,
            confidence: 0.72,
            source: priorErr.event === 'tool.rethink_blocked' ? 'guardrail_feedback' : 'auto_recovery'
          });
          if (lessonItem) recorded.push(lessonItem);
        }
      }
      for (const hint of guardrailHints.slice(0, 2)) {
        const reason = String(hint.details?.reason || '').trim();
        if (!reason || reason.length < 6) continue;
        const lessonItem = this.recordAdaptiveLesson({
          actorId: task.actorId,
          conversationId: task.conversationId,
          scope: 'actor',
          domain: 'guardrails',
          triggerPattern: `review feedback ${task.goal.slice(0, 80)}`,
          errorCode: 'GUARDRAIL_RETHINK',
          toolName: null,
          lesson: `Response review flagged: ${reason.slice(0, 200)}`,
          resolution: 'Verify tool evidence, self-message boundaries, and direct concise phrasing before sending the final reply.',
          confidence: 0.68,
          source: 'guardrail_feedback'
        });
        if (lessonItem) recorded.push(lessonItem);
      }
      // Record successful multi-tool pattern so EMMA learns proven tool sequences too.
      const usedTools = [...new Set(traces.filter(t => t.event === 'tool.result' && t.details?.tool).map(t => t.details.tool))];
      if (usedTools.length >= 2 && recorded.length === 0) {
        const lessonItem = this.recordAdaptiveLesson({
          actorId: task.actorId,
          conversationId: task.conversationId,
          scope: 'actor',
          domain: 'workflow',
          triggerPattern: task.goal.slice(0, 140),
          errorCode: null,
          toolName: usedTools[0],
          lesson: `Completed workflow for "${this.deriveTaskTitle(task.goal).slice(0, 80)}"`,
          resolution: `Proven tool sequence: ${usedTools.join(' -> ')}.`,
          confidence: 0.62,
          source: 'task_outcome'
        });
        if (lessonItem) recorded.push(lessonItem);
      }
    } else if (task.status === 'failed') {
      const transient = ['PROVIDER_TRANSIENT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNREACHABLE', 'TASK_INTERRUPTED'].includes(task.errorCode);
      if (!transient) {
        for (const lessonId of appliedLessonIds) {
          this.reinforceAdaptiveLesson(lessonId, { worked: false });
        }
        const failure = this.getTaskFailure(taskId);
        const lastErrTrace = [...traces].reverse().find(t => t.event === 'tool.error' || t.event === 'tool.rethink_blocked');
        const errTool = lastErrTrace?.details?.tool || null;
        const lessonItem = this.recordAdaptiveLesson({
          actorId: task.actorId,
          conversationId: task.conversationId,
          scope: 'actor',
          domain: task.errorCode === 'AGENT_LOOP_STUCK' ? 'loop_avoidance' : 'tools',
          triggerPattern: `${task.errorCode || 'FAILED'} ${errTool || ''} ${task.goal.slice(0, 80)}`,
          errorCode: task.errorCode || 'TASK_FAILED',
          toolName: errTool ? String(errTool).slice(0, 80) : null,
          lesson: `Task failed with ${task.errorCode || 'TASK_FAILED'}: ${String(failure?.message || '').slice(0, 180)}`,
          resolution: task.errorCode === 'AGENT_LOOP_STUCK'
            ? 'Avoid repeating the same tool call or oscillating; switch strategy early or check diagnose/read outputs carefully.'
            : 'Verify preconditions, paths, or supported parameters before retrying this failing pattern.',
          confidence: 0.6,
          source: 'task_outcome'
        });
        if (lessonItem) recorded.push(lessonItem);
      }
    }
    return recorded;
  }

  recordTaskReflection(reflection = {}) {
    if (!this.db || !reflection?.reflectionKey || !reflection?.goal) return null;
    const actor = String(reflection.actorId || 'local-owner').slice(0, 160);
    const key = String(reflection.reflectionKey).trim().slice(0, 140);
    const conv = reflection.conversationId ? String(reflection.conversationId).slice(0, 200) : null;
    const taskId = reflection.taskId ? String(reflection.taskId).slice(0, 120) : null;
    const goal = redact(String(reflection.goal)).slice(0, 240);
    const destination = String(reflection.destination || 'none').slice(0, 40);
    const targetKind = reflection.targetKind ? String(reflection.targetKind).slice(0, 40) : null;
    const targetId = reflection.targetId ? String(reflection.targetId).slice(0, 140) : null;
    const requiresApproval = reflection.requiresApproval ? 1 : 0;
    const status = String(reflection.status || 'saved').slice(0, 32);
    const summary = redact(String(reflection.summary || '')).slice(0, 500);
    const lesson = reflection.lesson ? redact(String(reflection.lesson)).slice(0, 400) : null;
    const resolution = reflection.resolution ? redact(String(reflection.resolution)).slice(0, 500) : null;
    const quality = reflection.quality && typeof reflection.quality === 'object' ? reflection.quality : {};
    const optimality = reflection.optimality && typeof reflection.optimality === 'object' ? reflection.optimality : {};
    const reusabilityScore = Number.isFinite(quality.reusabilityScore) ? Number(quality.reusabilityScore.toFixed(3)) : 0;
    const efficiencyScore = Number.isFinite(optimality.efficiencyScore) ? Number(optimality.efficiencyScore.toFixed(3)) : 1;
    const optimal = optimality.optimal ? 1 : 0;
    const confidence = Number.isFinite(quality.confidence) ? Number(quality.confidence.toFixed(3)) : 0.5;
    const confidenceTier = ['proven', 'likely', 'hypothesis'].includes(quality.confidenceTier) ? quality.confidenceTier : 'hypothesis';
    const payload = JSON.stringify(redactMetadata({
      routingReason: reflection.routingReason || '',
      quality,
      optimality: {
        optimal: Boolean(optimality.optimal),
        efficiencyScore,
        whatWorked: optimality.whatWorked || [],
        whatWasNecessary: optimality.whatWasNecessary || [],
        whatCouldBeImproved: optimality.whatCouldBeImproved || [],
        unnecessarySteps: optimality.unnecessarySteps || [],
        redundantCalls: optimality.redundantCalls || []
      },
      similarPriorCount: Number(reflection.similarPriorCount || 0),
      duplicateMatch: reflection.duplicateMatch || null
    })).slice(0, 12_000);
    const now = new Date().toISOString();

    const existing = this.db.prepare('SELECT id,version,summary,status FROM task_reflections WHERE actor_id=? AND reflection_key=?').get(actor, key);
    if (existing) {
      const nextVersion = Number(existing.version || 1) + 1;
      const nextStatus = existing.status === 'approved' && status === 'pending_approval' ? 'pending_approval' : status;
      this.db.prepare(`
        UPDATE task_reflections
        SET task_id=?, conversation_id=COALESCE(?,conversation_id), goal=?, destination=?, target_kind=?, target_id=?,
            requires_approval=?, status=?, version=?, previous_summary=?, summary=?, lesson=?, resolution=?,
            reusability_score=?, efficiency_score=?, optimal=?, confidence=?, confidence_tier=?, payload_json=?, updated_at=?
        WHERE id=?
      `).run(taskId, conv, goal, destination, targetKind, targetId, requiresApproval, nextStatus, nextVersion, String(existing.summary || '').slice(0, 500), summary, lesson, resolution, reusabilityScore, efficiencyScore, optimal, confidence, confidenceTier, payload, now, existing.id);
      return this.#mapReflectionRow(this.db.prepare('SELECT * FROM task_reflections WHERE id=?').get(existing.id));
    }

    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO task_reflections(
        id,reflection_key,task_id,actor_id,conversation_id,goal,destination,target_kind,target_id,
        requires_approval,status,version,previous_summary,summary,lesson,resolution,
        reusability_score,efficiency_score,optimal,confidence,confidence_tier,payload_json,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, key, taskId, actor, conv, goal, destination, targetKind, targetId, requiresApproval, status, 1, null, summary, lesson, resolution, reusabilityScore, efficiencyScore, optimal, confidence, confidenceTier, payload, now, now);

    // Keep skipped/retired reflection history bounded so storage stays lean.
    const extras = this.db.prepare(`
      SELECT id FROM task_reflections WHERE actor_id=? AND status IN ('skipped','retired','dismissed')
      ORDER BY updated_at DESC
    `).all(actor);
    if (extras.length > 80) {
      const del = this.db.prepare('DELETE FROM task_reflections WHERE id=?');
      for (const item of extras.slice(80)) del.run(item.id);
    }
    return this.#mapReflectionRow(this.db.prepare('SELECT * FROM task_reflections WHERE id=?').get(id));
  }

  #mapReflectionRow(row) {
    if (!row) return null;
    let payload = {};
    try { payload = JSON.parse(row.payload_json || '{}'); } catch {}
    return {
      id: row.id,
      reflectionKey: row.reflection_key,
      taskId: row.task_id,
      actorId: row.actor_id,
      conversationId: row.conversation_id,
      goal: row.goal,
      destination: row.destination,
      targetKind: row.target_kind,
      targetId: row.target_id,
      requiresApproval: Boolean(row.requires_approval),
      status: row.status,
      version: Number(row.version || 1),
      previousSummary: row.previous_summary || null,
      summary: row.summary,
      lesson: row.lesson || null,
      resolution: row.resolution || null,
      reusabilityScore: Number(row.reusability_score || 0),
      efficiencyScore: Number(row.efficiency_score || 1),
      optimal: Boolean(row.optimal),
      confidence: Number(row.confidence || 0.5),
      confidenceTier: row.confidence_tier || 'hypothesis',
      payload,
      reviewedAt: row.reviewed_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listTaskReflections({ actorId = null, conversationId = null, destination = null, status = null, limit = 20 } = {}) {
    if (!this.db) return [];
    const clauses = [];
    const params = [];
    if (actorId) { clauses.push('actor_id=?'); params.push(String(actorId).slice(0, 160)); }
    if (conversationId) { clauses.push('conversation_id=?'); params.push(String(conversationId).slice(0, 200)); }
    if (destination) { clauses.push('destination=?'); params.push(String(destination).slice(0, 40)); }
    if (status) { clauses.push('status=?'); params.push(String(status).slice(0, 32)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    const rows = this.db.prepare(`SELECT * FROM task_reflections ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, cap);
    return rows.map(row => this.#mapReflectionRow(row));
  }

  reviewTaskReflection(id, { status = 'approved' } = {}) {
    if (!this.db || !id) return null;
    const allowed = new Set(['approved', 'dismissed', 'retired', 'pending_approval', 'saved', 'consolidated']);
    const safeStatus = allowed.has(status) ? status : 'approved';
    const now = new Date().toISOString();
    const res = this.db.prepare('UPDATE task_reflections SET status=?, reviewed_at=?, updated_at=? WHERE id=?')
      .run(safeStatus, now, now, String(id));
    if (!res.changes) return null;
    return this.#mapReflectionRow(this.db.prepare('SELECT * FROM task_reflections WHERE id=?').get(String(id)));
  }

  /**
   * Periodic review safeguard: demotes or retires outdated, low-confidence,
   * or repeatedly failing lessons and stale unapproved reflection proposals.
   */
  reviewAndRetireStaleKnowledge({ staleDays = 60, minConfidence = 0.28, maxFailures = 3, nowMs = Date.now() } = {}) {
    if (!this.db) return { retiredLessons: 0, staledLessons: 0, retiredReflections: 0 };
    const cutoffIso = new Date(nowMs - (Math.max(1, Number(staleDays) || 60) * 86_400_000)).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    const minConf = Math.max(0.05, Math.min(0.8, Number(minConfidence) || 0.28));
    const failCap = Math.max(1, Number(maxFailures) || 3);

    const retiredLessons = this.db.prepare(`
      UPDATE agent_lessons
      SET review_status='retired', updated_at=?
      WHERE review_status<>'retired'
        AND ((failure_count >= ? AND confidence < ?) OR (updated_at < ? AND COALESCE(last_applied_at, updated_at) < ? AND confidence < 0.55))
    `).run(nowIso, failCap, Math.max(0.45, minConf + 0.15), cutoffIso, cutoffIso).changes;

    const staledLessons = this.db.prepare(`
      UPDATE agent_lessons
      SET review_status='stale', updated_at=?
      WHERE review_status='active'
        AND updated_at < ?
        AND COALESCE(last_applied_at, updated_at) < ?
        AND confidence >= 0.55
        AND success_count < 3
    `).run(nowIso, cutoffIso, cutoffIso).changes;

    const retiredReflections = this.db.prepare(`
      UPDATE task_reflections
      SET status='retired', reviewed_at=?, updated_at=?
      WHERE status IN ('pending_approval','saved')
        AND updated_at < ?
        AND confidence_tier='hypothesis'
    `).run(nowIso, nowIso, cutoffIso).changes;

    return { retiredLessons, staledLessons, retiredReflections };
  }

  recordCapabilityNotification(notification) {
    if (!this.db || !notification || notification.validated !== true || notification.saved !== true) return null;
    if (notification.action === 'proposed') return null;
    const dedupeKey = String(notification.dedupeKey || '').trim().slice(0, 180);
    if (!dedupeKey) return null;
    const existing = this.db.prepare('SELECT * FROM capability_notifications WHERE dedupe_key=?').get(dedupeKey);
    if (existing) return { ...this.#mapNotificationRow(existing), isNew: false };

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO capability_notifications(
        id,dedupe_key,task_id,actor_id,conversation_id,kind,action,title,why_useful,
        future_capability,message,confidence_tier,version,validated,delivered_to_user,delivered_to_owner,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,1,0,0,?)
    `).run(
      id,
      dedupeKey,
      notification.taskId ? String(notification.taskId).slice(0, 120) : null,
      notification.actorId ? String(notification.actorId).slice(0, 160) : null,
      notification.conversationId ? String(notification.conversationId).slice(0, 200) : null,
      String(notification.kind || 'learning_memory').slice(0, 40),
      notification.action === 'updated' ? 'updated' : 'created',
      redact(String(notification.title || '')).slice(0, 140),
      redact(String(notification.whyUseful || '')).slice(0, 260),
      redact(String(notification.futureCapability || '')).slice(0, 260),
      redact(String(notification.message || '')).slice(0, 900),
      notification.confidenceTier ? String(notification.confidenceTier).slice(0, 24) : null,
      Math.max(1, Number(notification.version) || 1),
      now
    );

    const extras = this.db.prepare('SELECT id FROM capability_notifications ORDER BY created_at DESC').all();
    if (extras.length > 200) {
      const del = this.db.prepare('DELETE FROM capability_notifications WHERE id=?');
      for (const item of extras.slice(200)) del.run(item.id);
    }
    return { ...this.#mapNotificationRow(this.db.prepare('SELECT * FROM capability_notifications WHERE id=?').get(id)), isNew: true };
  }

  markCapabilityNotificationDelivered(id, { user = false, owner = false } = {}) {
    if (!this.db || !id) return null;
    if (user) this.db.prepare('UPDATE capability_notifications SET delivered_to_user=1 WHERE id=?').run(String(id));
    if (owner) this.db.prepare('UPDATE capability_notifications SET delivered_to_owner=1 WHERE id=?').run(String(id));
    return this.#mapNotificationRow(this.db.prepare('SELECT * FROM capability_notifications WHERE id=?').get(String(id)));
  }

  listCapabilityNotifications({ actorId = null, conversationId = null, limit = 30 } = {}) {
    if (!this.db) return [];
    const clauses = [];
    const params = [];
    if (actorId) { clauses.push('actor_id=?'); params.push(String(actorId).slice(0, 160)); }
    if (conversationId) { clauses.push('conversation_id=?'); params.push(String(conversationId).slice(0, 200)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const cap = Math.max(1, Math.min(100, Number(limit) || 30));
    return this.db.prepare(`SELECT * FROM capability_notifications ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, cap)
      .map(row => this.#mapNotificationRow(row));
  }

  #mapNotificationRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      dedupeKey: row.dedupe_key,
      taskId: row.task_id,
      actorId: row.actor_id,
      conversationId: row.conversation_id,
      kind: row.kind,
      action: row.action,
      title: row.title,
      whyUseful: row.why_useful,
      futureCapability: row.future_capability,
      message: row.message,
      confidenceTier: row.confidence_tier || null,
      version: Number(row.version || 1),
      validated: Boolean(row.validated),
      saved: true,
      deliveredToUser: Boolean(row.delivered_to_user),
      deliveredToOwner: Boolean(row.delivered_to_owner),
      createdAt: row.created_at
    };
  }

  createDatabaseSafetySnapshot(label = 'pre-repair') {
    if (!this.db || !this.dbPath || this.dbPath === ':memory:') return null;
    try {
      const backupsDir = join(dirname(this.dbPath), 'backups');
      mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
      const safeLabel = String(label || 'pre-repair').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'pre-repair';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const snapshotPath = join(backupsDir, `${stamp}-${safeLabel}-${crypto.randomUUID().slice(0, 6)}.sqlite`);
      const escapedPath = snapshotPath.replace(/'/g, "''");
      try {
        this.db.exec(`VACUUM INTO '${escapedPath}'`);
      } catch {
        if (existsSync(this.dbPath)) {
          copyFileSync(this.dbPath, snapshotPath);
        }
      }
      if (!existsSync(snapshotPath)) return null;
      try { chmodSync(snapshotPath, 0o600); } catch {}
      try {
        const files = readdirSync(backupsDir)
          .filter(name => name.endsWith('.sqlite'))
          .sort()
          .reverse();
        for (const stale of files.slice(6)) {
          rmSync(join(backupsDir, stale), { force: true });
        }
      } catch {}
      return snapshotPath;
    } catch {
      return null;
    }
  }

  recordSystemRepairNotification(notification) {
    if (!this.db || !notification || !notification.problem || !notification.actionTaken) return null;
    const dedupeKey = String(notification.dedupeKey || '').trim().slice(0, 180);
    if (!dedupeKey) return null;
    const existing = this.db.prepare('SELECT * FROM system_repair_notifications WHERE dedupe_key=?').get(dedupeKey);
    if (existing) return { ...this.#mapRepairNotificationRow(existing), isNew: false };

    const safeStatuses = new Set(['attempted', 'completed', 'failed', 'awaiting_authorization']);
    const requestedStatus = safeStatuses.has(notification.repairStatus) ? notification.repairStatus : 'attempted';
    const isVerified = notification.verified === true;
    const effectiveStatus = requestedStatus === 'completed' && !isVerified ? 'attempted' : requestedStatus;

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO system_repair_notifications(
        id,dedupe_key,task_id,actor_id,conversation_id,category,repair_status,
        problem,cause,action_taken,verified,verification_summary,further_intervention,
        backup_path,message,delivered_to_user,delivered_to_owner,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?)
    `).run(
      id,
      dedupeKey,
      notification.taskId ? String(notification.taskId).slice(0, 120) : null,
      notification.actorId ? String(notification.actorId).slice(0, 160) : null,
      notification.conversationId ? String(notification.conversationId).slice(0, 200) : null,
      String(notification.category || 'self_repair').slice(0, 48),
      effectiveStatus,
      redact(String(notification.problem || '')).slice(0, 260),
      notification.cause ? redact(String(notification.cause)).slice(0, 240) : null,
      redact(String(notification.actionTaken || '')).slice(0, 260),
      effectiveStatus === 'completed' && isVerified ? 1 : 0,
      notification.verificationSummary ? redact(String(notification.verificationSummary)).slice(0, 200) : null,
      notification.furtherIntervention ? redact(String(notification.furtherIntervention)).slice(0, 240) : null,
      notification.backupPath ? String(notification.backupPath).slice(0, 260) : null,
      redact(String(notification.message || '')).slice(0, 1200),
      now
    );

    const extras = this.db.prepare('SELECT id FROM system_repair_notifications ORDER BY created_at DESC').all();
    if (extras.length > 200) {
      const del = this.db.prepare('DELETE FROM system_repair_notifications WHERE id=?');
      for (const item of extras.slice(200)) del.run(item.id);
    }
    return { ...this.#mapRepairNotificationRow(this.db.prepare('SELECT * FROM system_repair_notifications WHERE id=?').get(id)), isNew: true };
  }

  markSystemRepairNotificationDelivered(id, { user = false, owner = false } = {}) {
    if (!this.db || !id) return null;
    if (user) this.db.prepare('UPDATE system_repair_notifications SET delivered_to_user=1 WHERE id=?').run(String(id));
    if (owner) this.db.prepare('UPDATE system_repair_notifications SET delivered_to_owner=1 WHERE id=?').run(String(id));
    return this.#mapRepairNotificationRow(this.db.prepare('SELECT * FROM system_repair_notifications WHERE id=?').get(String(id)));
  }

  listSystemRepairNotifications({ category = null, status = null, repairStatus = null, actorId = null, conversationId = null, limit = 30 } = {}) {
    if (!this.db) return [];
    const clauses = [];
    const params = [];
    const effectiveStatus = repairStatus || status;
    if (category) { clauses.push('category=?'); params.push(String(category).slice(0, 48)); }
    if (effectiveStatus) { clauses.push('repair_status=?'); params.push(String(effectiveStatus).slice(0, 32)); }
    if (actorId) { clauses.push('actor_id=?'); params.push(String(actorId).slice(0, 160)); }
    if (conversationId) { clauses.push('conversation_id=?'); params.push(String(conversationId).slice(0, 200)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const cap = Math.max(1, Math.min(100, Number(limit) || 30));
    return this.db.prepare(`SELECT * FROM system_repair_notifications ${where} ORDER BY created_at DESC LIMIT ?`).all(...params, cap)
      .map(row => this.#mapRepairNotificationRow(row));
  }

  #mapRepairNotificationRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      dedupeKey: row.dedupe_key,
      taskId: row.task_id,
      actorId: row.actor_id,
      conversationId: row.conversation_id,
      category: row.category,
      repairStatus: row.repair_status,
      problem: row.problem,
      cause: row.cause || null,
      actionTaken: row.action_taken,
      verified: Boolean(row.verified),
      verificationSummary: row.verification_summary || null,
      furtherIntervention: row.further_intervention || null,
      backupPath: row.backup_path || null,
      rollbackAvailable: Boolean(row.backup_path),
      saved: true,
      message: row.message,
      deliveredToUser: Boolean(row.delivered_to_user),
      deliveredToOwner: Boolean(row.delivered_to_owner),
      createdAt: row.created_at
    };
  }

  addConversationMessage({ conversationId, senderId, senderName = null, senderRole = 'user', role = 'user', content, messageType = 'text', metadata = null, attachments = [], messageId = null, createdAt = null }) {
    if (!conversationId || typeof content !== 'string' || !content.trim()) return null;
    const id = crypto.randomUUID();
    const conv = String(conversationId).slice(0, 200);
    const safeType = String(messageType || 'text').slice(0, 40);
    const safeMetadata = metadata && typeof metadata === 'object' ? JSON.stringify(redactMetadata({ ...metadata, attachments })) : (attachments?.length ? JSON.stringify(redactMetadata({ attachments })) : null);
    const parsedTs = createdAt ? Date.parse(createdAt) : NaN;
    const effectiveCreatedAt = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : new Date().toISOString();
    this.stmt(`INSERT INTO conversation_messages(id,conversation_id,sender_id,sender_name,sender_role,role,content,message_type,metadata_json,message_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, conv, String(senderId || 'unknown').slice(0, 160), senderName ? redact(String(senderName).slice(0, 80)) : null, String(senderRole || 'user').slice(0, 40), String(role || 'user').slice(0, 20), redact(content).slice(0, 2000), safeType, safeMetadata, messageId ? String(messageId).slice(0, 120) : null, effectiveCreatedAt);
    const count = (this.#convPruneCounters.get(conv) || 0) + 1;
    if (count >= 20) {
      this.#convPruneCounters.set(conv, 0);
      this.stmt(`DELETE FROM conversation_messages WHERE conversation_id=? AND id NOT IN (SELECT id FROM conversation_messages WHERE conversation_id=? ORDER BY created_at DESC LIMIT 250)`).run(conv, conv);
    } else {
      this.#convPruneCounters.set(conv, count);
    }
    this.#emitChange('message', { conversationId: conv, role });
    return id;
  }

  claimInboundMessage({ conversationId, messageId, staleAfterMs = 5 * 60_000, maxAttempts = 3 }) {
    if (!conversationId || !messageId) return { claimed: true, status: 'untracked' };
    const conv = String(conversationId).slice(0, 200);
    const msg = String(messageId).slice(0, 120);
    const now = new Date().toISOString();
    const insert = this.stmt(`INSERT OR IGNORE INTO inbound_messages(conversation_id,message_id,status,attempts,created_at,updated_at) VALUES(?,?,?,?,?,?)`)
      .run(conv, msg, 'processing', 1, now, now);
    const row = this.stmt('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,task_id AS taskId,updated_at AS updatedAt FROM inbound_messages WHERE conversation_id=? AND message_id=?')
      .get(conv, msg);
    if (!row) return { claimed: false };
    const staleProcessing = row.status === 'processing' && (Date.now() - (Date.parse(row.updatedAt) || 0)) >= Math.max(30_000, staleAfterMs);
    if (insert.changes !== 1 && (row.status === 'retryable' || staleProcessing) && Number(row.attempts || 0) < maxAttempts) {
      this.stmt('UPDATE inbound_messages SET status=?,attempts=attempts+1,updated_at=? WHERE conversation_id=? AND message_id=?')
        .run('processing', now, conv, msg);
      return { claimed: true, ...this.stmt('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,task_id AS taskId,updated_at AS updatedAt FROM inbound_messages WHERE conversation_id=? AND message_id=?').get(conv, msg) };
    }
    if (insert.changes !== 1) return { claimed: false, ...row };
    return { claimed: true, ...row };
  }

  getInboundMessage(conversationId, messageId) {
    if (!conversationId || !messageId) return null;
    return this.stmt('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,task_id AS taskId,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt FROM inbound_messages WHERE conversation_id=? AND message_id=?')
      .get(String(conversationId).slice(0, 200), String(messageId).slice(0, 120)) || null;
  }

  updateInboundMessage({ conversationId, messageId, status, taskId = null, error = null }) {
    if (!conversationId || !messageId) return null;
    const valid = new Set(['processing', 'task_created', 'completed', 'ignored', 'retryable', 'needs_attention']);
    const next = valid.has(status) ? status : 'retryable';
    return this.stmt(`UPDATE inbound_messages SET status=?,task_id=COALESCE(?,task_id),last_error=?,updated_at=? WHERE conversation_id=? AND message_id=?`)
      .run(next, taskId, error ? redact(String(error).slice(0, 300)) : null, new Date().toISOString(), String(conversationId).slice(0, 200), String(messageId).slice(0, 120));
  }

  claimOutbound({ dedupeKey, conversationId, inboundMessageId = null, taskId = null, kind = 'reply' }) {
    if (!dedupeKey || !conversationId) return { claimed: true, status: 'untracked' };
    const key = String(dedupeKey).slice(0, 300);
    const now = new Date().toISOString();
    const insert = this.stmt(`INSERT OR IGNORE INTO outbound_messages(dedupe_key,conversation_id,inbound_message_id,task_id,kind,status,attempts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(key, String(conversationId).slice(0, 200), inboundMessageId ? String(inboundMessageId).slice(0, 120) : null, taskId ? String(taskId).slice(0, 120) : null, String(kind).slice(0, 40), 'delivering', 1, now, now);
    let row = this.stmt('SELECT dedupe_key AS dedupeKey,status,attempts,sent_message_id AS sentMessageId FROM outbound_messages WHERE dedupe_key=?').get(key);
    if (insert.changes !== 1 && row?.status === 'retryable' && Number(row.attempts || 0) < 3) {
      this.stmt('UPDATE outbound_messages SET status=?,attempts=attempts+1,updated_at=? WHERE dedupe_key=?').run('delivering', now, key);
      row = this.stmt('SELECT dedupe_key AS dedupeKey,status,attempts,sent_message_id AS sentMessageId FROM outbound_messages WHERE dedupe_key=?').get(key);
      return { claimed: true, ...row };
    }
    return { claimed: Boolean(row && insert.changes === 1), ...row };
  }

  finishOutbound({ dedupeKey, status = 'sent', sentMessageId = null, error = null }) {
    if (!dedupeKey) return null;
    const next = status === 'sent' ? 'sent' : 'retryable';
    return this.stmt('UPDATE outbound_messages SET status=?,sent_message_id=COALESCE(?,sent_message_id),last_error=?,updated_at=? WHERE dedupe_key=?')
      .run(next, sentMessageId ? String(sentMessageId).slice(0, 120) : null, error ? redact(String(error).slice(0, 300)) : null, new Date().toISOString(), String(dedupeKey).slice(0, 300));
  }

  enqueueTaskComm(item = {}) {
    if (!this.db || !item?.dedupeKey || !item?.taskId || !item?.conversationId) return null;
    const now = new Date().toISOString();
    const key = String(item.dedupeKey).slice(0, 320);
    const insert = this.stmt(`INSERT OR IGNORE INTO task_comm_queue(
      dedupe_key,task_id,conversation_id,channel,event_type,text,quote_message_id,from_me,
      status,attempts,max_attempts,next_attempt_at,sent_message_id,last_error,metadata_json,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      key,
      String(item.taskId).slice(0, 120),
      String(item.conversationId).slice(0, 200),
      String(item.channel || 'whatsapp').slice(0, 40),
      String(item.eventType || 'progress').slice(0, 64),
      String(item.text || ''),
      item.quoteMessageId ? String(item.quoteMessageId).slice(0, 160) : null,
      item.fromMe ? 1 : 0,
      String(item.status || 'pending').slice(0, 24),
      Math.max(0, Number(item.attempts || 0)),
      Math.max(1, Number(item.maxAttempts || 4)),
      item.nextAttemptAt || now,
      item.sentMessageId ? String(item.sentMessageId).slice(0, 160) : null,
      item.lastError ? redact(String(item.lastError).slice(0, 300)) : null,
      item.metadata ? JSON.stringify(item.metadata) : null,
      item.createdAt || now,
      item.updatedAt || now
    );
    const row = this.stmt(`SELECT dedupe_key AS dedupeKey,task_id AS taskId,conversation_id AS conversationId,channel,event_type AS eventType,text,quote_message_id AS quoteMessageId,from_me AS fromMe,status,attempts,max_attempts AS maxAttempts,next_attempt_at AS nextAttemptAt,sent_message_id AS sentMessageId,last_error AS lastError,metadata_json AS metadataJson,created_at AS createdAt,updated_at AS updatedAt FROM task_comm_queue WHERE dedupe_key=?`).get(key);
    if (!row) return null;
    return {
      ...row,
      fromMe: Boolean(row.fromMe),
      metadata: row.metadataJson ? (() => { try { return JSON.parse(row.metadataJson); } catch { return null; } })() : null,
      inserted: insert.changes === 1
    };
  }

  updateTaskCommDelivery(item = {}) {
    if (!this.db || !item?.dedupeKey) return null;
    const now = new Date().toISOString();
    return this.stmt(`UPDATE task_comm_queue
      SET status=?,attempts=?,next_attempt_at=?,sent_message_id=COALESCE(?,sent_message_id),last_error=?,updated_at=?
      WHERE dedupe_key=?`).run(
      String(item.status || 'retrying').slice(0, 24),
      Math.max(0, Number(item.attempts || 0)),
      item.nextAttemptAt || now,
      item.sentMessageId ? String(item.sentMessageId).slice(0, 160) : null,
      item.lastError ? redact(String(item.lastError).slice(0, 300)) : null,
      item.updatedAt || now,
      String(item.dedupeKey).slice(0, 320)
    );
  }

  listPendingTaskComms({ taskId = null, nowIso = null, limit = 25 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(200, Number(limit) || 25));
    let rows;
    if (taskId) {
      rows = this.stmt(`SELECT dedupe_key AS dedupeKey,task_id AS taskId,conversation_id AS conversationId,channel,event_type AS eventType,text,quote_message_id AS quoteMessageId,from_me AS fromMe,status,attempts,max_attempts AS maxAttempts,next_attempt_at AS nextAttemptAt,sent_message_id AS sentMessageId,last_error AS lastError,metadata_json AS metadataJson,created_at AS createdAt,updated_at AS updatedAt
        FROM task_comm_queue WHERE task_id=? AND status IN ('pending','retrying') ORDER BY created_at ASC LIMIT ?`).all(String(taskId), cap);
    } else {
      const cutoff = nowIso || new Date().toISOString();
      rows = this.stmt(`SELECT dedupe_key AS dedupeKey,task_id AS taskId,conversation_id AS conversationId,channel,event_type AS eventType,text,quote_message_id AS quoteMessageId,from_me AS fromMe,status,attempts,max_attempts AS maxAttempts,next_attempt_at AS nextAttemptAt,sent_message_id AS sentMessageId,last_error AS lastError,metadata_json AS metadataJson,created_at AS createdAt,updated_at AS updatedAt
        FROM task_comm_queue WHERE status IN ('pending','retrying') AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT ?`).all(cutoff, cap);
    }
    return rows.map(row => ({
      ...row,
      fromMe: Boolean(row.fromMe),
      metadata: row.metadataJson ? (() => { try { return JSON.parse(row.metadataJson); } catch { return null; } })() : null
    }));
  }

  listConversationMessages(conversationId, { limit = 20, maxChars = 6000 } = {}) {
    if (!conversationId) return [];
    const rows = this.stmt(`SELECT sender_id AS senderId,sender_name AS senderName,sender_role AS senderRole,role,content,message_type AS messageType,metadata_json AS metadataJson,message_id AS messageId,created_at AS createdAt
      FROM conversation_messages WHERE conversation_id=? ORDER BY created_at DESC LIMIT ?`)
      .all(String(conversationId).slice(0, 200), Math.max(1, Math.min(50, limit))).reverse();
    const selected = [];
    let used = 0;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i];
      const size = row.content.length + 60;
      if (selected.length > 0 && used + size > maxChars) break;
      selected.unshift(row);
      used += size;
    }
    return selected.map(row => ({ ...row, metadata: row.metadataJson ? JSON.parse(row.metadataJson) : null, metadataJson: undefined }));
  }

  getConversationMessageById(conversationId, messageId) {
    if (!messageId) return null;
    const idStr = String(messageId).slice(0, 120);
    const conv = conversationId ? String(conversationId).slice(0, 200) : '';
    const sql = conv
      ? `SELECT sender_id AS senderId,sender_name AS senderName,sender_role AS senderRole,role,content,message_type AS messageType,metadata_json AS metadataJson,message_id AS messageId,created_at AS createdAt
         FROM conversation_messages WHERE conversation_id=? AND message_id=? ORDER BY created_at DESC LIMIT 1`
      : `SELECT sender_id AS senderId,sender_name AS senderName,sender_role AS senderRole,role,content,message_type AS messageType,metadata_json AS metadataJson,message_id AS messageId,created_at AS createdAt
         FROM conversation_messages WHERE message_id=? ORDER BY created_at DESC LIMIT 1`;
    const row = (conv ? this.stmt(sql).get(conv, idStr) : this.stmt(sql).get(idStr)) || null;
    if (row) { row.metadata = row.metadataJson ? JSON.parse(row.metadataJson) : null; delete row.metadataJson; }
    return row;
  }

  isAssistantMessage(conversationId, messageId) {
    const row = this.getConversationMessageById(conversationId, messageId);
    return Boolean(row && (row.role === 'assistant' || row.senderId === 'emma'));
  }

  upsertHistoryMessages(messages = []) {
    if (!this.db || !Array.isArray(messages) || messages.length === 0) {
      return { inserted: 0, skippedDuplicate: 0, chatsTouched: 0 };
    }
    const sorted = [...messages]
      .filter(m => m && typeof m.chatId === 'string' && m.chatId.trim() && typeof m.text === 'string' && m.text.trim())
      .sort((a, b) => (Date.parse(a.timestampIso || '') || 0) - (Date.parse(b.timestampIso || '') || 0));
    if (sorted.length === 0) return { inserted: 0, skippedDuplicate: 0, chatsTouched: 0 };

    const checkStmt = this.stmt('SELECT 1 FROM conversation_messages WHERE conversation_id=? AND message_id=? LIMIT 1');
    const insertStmt = this.stmt('INSERT INTO conversation_messages(id,conversation_id,sender_id,sender_name,sender_role,role,content,message_type,metadata_json,message_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const touchedChats = new Map();
    let inserted = 0;
    let skippedDuplicate = 0;

    this.transaction(() => {
      for (const item of sorted) {
        const conv = String(item.chatId).slice(0, 200);
        const msgId = item.messageId ? String(item.messageId).slice(0, 120) : null;
        if (msgId && checkStmt.get(conv, msgId)) {
          skippedDuplicate += 1;
          continue;
        }
        const fromSelf = Boolean(item.fromSelf);
        const role = fromSelf ? 'assistant' : 'user';
        const senderId = fromSelf ? 'emma' : String(item.senderId || item.senderJid || conv).slice(0, 160);
        const senderName = fromSelf ? 'EMMA' : (item.senderName ? redact(String(item.senderName).slice(0, 80)) : null);
        const senderRole = fromSelf ? 'assistant' : String(item.senderRole || 'participant').slice(0, 40);
        const tsMs = Date.parse(item.timestampIso || '') || (Number(item.timestampSec || 0) > 0 ? Number(item.timestampSec) * 1000 : Date.now());
        const createdAt = new Date(tsMs).toISOString();
        const safeMeta = JSON.stringify(redactMetadata({
          historySync: true,
          syncType: item.syncType || 'RECENT',
          mediaKind: item.mediaKind || null,
          fromSelf,
          timestampSec: item.timestampSec || Math.floor(tsMs / 1000)
        }));
        insertStmt.run(
          crypto.randomUUID(),
          conv,
          senderId,
          senderName,
          senderRole,
          role,
          redact(item.text).slice(0, 1200),
          'history',
          safeMeta,
          msgId,
          createdAt
        );
        inserted += 1;
        const prevMax = touchedChats.get(conv) || '';
        if (!prevMax || createdAt > prevMax) touchedChats.set(conv, createdAt);
      }
      for (const [conv, lastAt] of touchedChats.entries()) {
        const existing = this.getChatPriority(conv);
        const nextLast = !existing.lastMessageAt || lastAt > existing.lastMessageAt ? lastAt : existing.lastMessageAt;
        this.setChatPriority(conv, { lastMessageAt: nextLast });
      }
    });

    if (inserted > 0) {
      this.#emitChange('message', { historySync: true, inserted, chatsTouched: touchedChats.size });
    }
    return { inserted, skippedDuplicate, chatsTouched: touchedChats.size };
  }

  listHistorySyncAnchors({ limit = 15 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(50, Number(limit) || 15));
    const rows = this.db.prepare(`
      SELECT
        cm.conversation_id AS chatId,
        cm.message_id AS messageId,
        cm.role AS role,
        cm.created_at AS createdAt
      FROM conversation_messages cm
      INNER JOIN (
        SELECT conversation_id, MIN(created_at) AS anchor_created
        FROM conversation_messages
        WHERE message_id IS NOT NULL
          AND message_id NOT LIKE 'local-%'
          AND message_id NOT LIKE 'reply-%'
          AND (conversation_id LIKE '%@s.whatsapp.net' OR conversation_id LIKE '%@g.us' OR conversation_id LIKE '%@lid')
        GROUP BY conversation_id
      ) oldest ON cm.conversation_id = oldest.conversation_id AND cm.created_at = oldest.anchor_created
      LEFT JOIN chat_reading_priorities cp ON cp.chat_id = cm.conversation_id
      WHERE cm.message_id IS NOT NULL
        AND cm.message_id NOT LIKE 'local-%'
        AND cm.message_id NOT LIKE 'reply-%'
      ORDER BY CASE cp.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, cm.created_at DESC
      LIMIT ?
    `).all(cap);

    const seen = new Set();
    const anchors = [];
    for (const row of rows) {
      if (!row?.chatId || !row?.messageId || seen.has(row.chatId)) continue;
      seen.add(row.chatId);
      const tsMs = Date.parse(row.createdAt || '') || Date.now();
      anchors.push({
        chatId: row.chatId,
        messageId: row.messageId,
        fromMe: row.role === 'assistant',
        timestampMs: tsMs
      });
    }
    return anchors;
  }

  getChatPriority(chatId) {
    if (!chatId) return { chatId: '', priority: 'normal', reason: null, unreadCount: 0, lastMessageAt: null, lastReadAt: null, updatedAt: null };
    const row = this.stmt(`
      SELECT chat_id AS chatId, priority, reason, unread_count AS unreadCount, last_message_at AS lastMessageAt, last_read_at AS lastReadAt, updated_at AS updatedAt
      FROM chat_reading_priorities WHERE chat_id=?
    `).get(String(chatId).slice(0, 200));
    return row || { chatId: String(chatId), priority: 'normal', reason: null, unreadCount: 0, lastMessageAt: null, lastReadAt: null, updatedAt: null };
  }

  setChatPriority(chatId, { priority = undefined, reason = undefined, incrementUnread = false, markRead = false, lastMessageAt = undefined } = {}) {
    if (!chatId) return null;
    const id = String(chatId).slice(0, 200);
    const current = this.getChatPriority(id);
    const validPriorities = new Set(['high', 'normal', 'low', 'muted']);
    const nextPriority = priority !== undefined
      ? (validPriorities.has(String(priority).toLowerCase()) ? String(priority).toLowerCase() : 'normal')
      : current.priority;
    const nextReason = reason !== undefined ? (reason ? redact(String(reason).slice(0, 240)) : null) : current.reason;
    const now = new Date().toISOString();
    const nextUnread = markRead ? 0 : Math.max(0, (current.unreadCount || 0) + (incrementUnread ? 1 : 0));
    const nextLastMsg = lastMessageAt !== undefined ? lastMessageAt : current.lastMessageAt;
    const nextLastRead = markRead ? now : current.lastReadAt;
    this.stmt(`
      INSERT INTO chat_reading_priorities(chat_id, priority, reason, unread_count, last_message_at, last_read_at, updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(chat_id) DO UPDATE SET
        priority=excluded.priority,
        reason=excluded.reason,
        unread_count=excluded.unread_count,
        last_message_at=excluded.last_message_at,
        last_read_at=excluded.last_read_at,
        updated_at=excluded.updated_at
    `).run(id, nextPriority, nextReason, nextUnread, nextLastMsg, nextLastRead, now);
    return this.getChatPriority(id);
  }

  listChatPriorities(limit = 50) {
    const rows = this.db.prepare(`
      SELECT chat_id AS chatId, priority, reason, unread_count AS unreadCount, last_message_at AS lastMessageAt, last_read_at AS lastReadAt, updated_at AS updatedAt
      FROM chat_reading_priorities
      ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, unread_count DESC, COALESCE(last_message_at, updated_at) DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(100, limit)));
    return rows;
  }

  // The last few tasks in this chat, including failures and why they failed, so a follow-up like "why did it fail?" has something to work from.
  recentConversation(conversationId, { limit = 6, excludeTaskId = null } = {}) {
    const rows = this.db.prepare(`SELECT id,goal,status,result,error_code AS errorCode,created_at AS createdAt FROM tasks WHERE conversation_id=? AND id<>? ORDER BY created_at DESC LIMIT ?`)
      .all(String(conversationId), excludeTaskId || '', Math.max(1, Math.min(20, limit))).reverse();
    return rows.map(row => {
      const failure = row.status === 'failed' ? this.getTaskFailure(row.id) : null;
      return { ref: row.id.slice(0, 8), goal: String(row.goal).slice(0, 300), status: row.status, result: row.result ? String(row.result).slice(0, 400) : null, errorCode: row.errorCode, failureMessage: failure?.message?.slice(0, 300) || null, at: row.createdAt };
    });
  }

  findTask(refOrId) {
    const ref = String(refOrId || '').trim().toLowerCase().replace(/[^a-f0-9-]/g, '');
    if (ref.length < 6) return null;
    return this.db.prepare('SELECT id FROM tasks WHERE id LIKE ? ORDER BY created_at DESC LIMIT 1').get(`${ref}%`)?.id || null;
  }

  listFailedTasks(limit = 10) {
    return this.db.prepare(`SELECT id,goal,error_code AS errorCode,updated_at AS updatedAt FROM tasks WHERE status='failed' ORDER BY updated_at DESC LIMIT ?`)
      .all(Math.max(1, Math.min(50, limit))).map(row => ({ ref: row.id.slice(0, 8), goal: String(row.goal).slice(0, 200), errorCode: row.errorCode, at: row.updatedAt, failure: this.getTaskFailure(row.id) }));
  }

  taskDiagnosis(refOrId, traceLimit = 80) {
    const id = this.findTask(refOrId); if (!id) return null;
    const task = this.getTask(id);
    const allTraces = this.listTaskTraces(id);
    const traces = allTraces.slice(-traceLimit).map(trace => ({ event: trace.event, at: trace.createdAt, details: JSON.stringify(trace.details).slice(0, 700) }));
    const subtasks = this.db.prepare('SELECT id,title,status,error_code AS errorCode,progress_pct AS progressPct FROM tasks WHERE parent_task_id=? ORDER BY created_at ASC LIMIT 30')
      .all(id).map(row => ({ id: row.id, ref: row.id.slice(0, 8), title: row.title, status: row.status, errorCode: row.errorCode, progressPct: row.progressPct }));
    const inboundRecord = this.db.prepare('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,last_error AS lastError,updated_at AS updatedAt FROM inbound_messages WHERE task_id=? ORDER BY updated_at DESC LIMIT 1').get(id) || null;
    const messages = this.listTaskMessages(id).slice(-20).map(m => ({ role: m.role, content: String(m.content || '').slice(0, 400), createdAt: m.createdAt }));
    const reviewTraces = allTraces.filter(t => t.event.startsWith('task.review_') || t.event.startsWith('guardrail.') || t.event === 'tool.rethink_blocked').slice(-12);
    return {
      id,
      ref: id.slice(0, 8),
      title: task.title,
      goal: task.goal,
      conversationId: task.conversationId,
      actorId: task.actorId,
      actorRole: task.actorRole,
      parentTaskId: task.parentTaskId || null,
      status: task.status,
      progressPct: task.progressPct ?? 0,
      errorCode: task.errorCode,
      failure: this.getTaskFailure(id),
      checkpoint: task.checkpoint || null,
      result: task.result ? String(task.result).slice(0, 500) : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      subtasks,
      inboundRecord,
      messages,
      reviewTraces,
      traces
    };
  }

  // Tasks left queued/running by a crash cannot resume safely in-place. Paused/cancelled tasks remain preserved!
  // Return claims with no completed tool action to redelivery; quarantine possibly side-effecting tasks instead.
  sweepStuckTasks() {
    const stuck = this.db.prepare(`SELECT id FROM tasks WHERE status IN ('queued','running','reasoning_intervention','recovering')`).all();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id } of stuck) {
        const mayHaveSideEffects = Boolean(this.db.prepare("SELECT 1 FROM task_traces WHERE task_id=? AND event='tool.result' LIMIT 1").get(id));
        const reason = mayHaveSideEffects
          ? 'Interrupted after a tool completed; preserved for review to prevent repeating possible side effects.'
          : 'Interrupted before any tool completed; safe to retry from the original inbound event.';
        const interruptedAt = new Date().toISOString();
        const existingRow = this.db.prepare('SELECT checkpoint_json AS cp FROM tasks WHERE id=?').get(id);
        let prevAwareness = null;
        try {
          const parsedCp = existingRow?.cp ? JSON.parse(existingRow.cp) : null;
          if (parsedCp?.communicationAwareness && typeof parsedCp.communicationAwareness === 'object') {
            prevAwareness = parsedCp.communicationAwareness;
          }
        } catch {}
        const updatedAwareness = prevAwareness
          ? {
              ...prevAwareness,
              executionStatus: 'interrupted',
              pauseReason: 'process_termination',
              pauseMeta: {
                reason: 'process_termination',
                stillRunning: false,
                recoverable: !mayHaveSideEffects,
                requiresUserAction: mayHaveSideEffects,
                expectedResumeCondition: mayHaveSideEffects
                  ? 'Interrupted after actions may have taken effect; waiting for review before resuming.'
                  : 'Safe to resume from the saved checkpoint once the service is ready.',
                pausedAt: interruptedAt,
                phase: 'process_termination'
              },
              resumeConditions: mayHaveSideEffects
                ? 'Interrupted after actions may have taken effect; waiting for review before resuming.'
                : 'Safe to resume from the saved checkpoint once the service is ready.',
              updatedAt: interruptedAt
            }
          : {
              taskId: id,
              executionStatus: 'interrupted',
              pauseReason: 'process_termination',
              pauseMeta: {
                reason: 'process_termination',
                stillRunning: false,
                recoverable: !mayHaveSideEffects,
                requiresUserAction: mayHaveSideEffects,
                expectedResumeCondition: reason,
                pausedAt: interruptedAt,
                phase: 'process_termination'
              },
              resumeConditions: reason,
              completedMilestones: [],
              previousUpdates: [],
              errorsAndRecoveries: [],
              updatedAt: interruptedAt
            };
        const lastPlan = this.db.prepare("SELECT details_json AS d FROM task_traces WHERE task_id=? AND event='agent.plan_set' ORDER BY created_at DESC LIMIT 1").get(id);
        const lastTool = this.db.prepare("SELECT details_json AS d FROM task_traces WHERE task_id=? AND event='tool.result' ORDER BY created_at DESC LIMIT 1").get(id);
        this.checkpointTask(id, {
          interruptedAt,
          recovery: mayHaveSideEffects ? 'needs_attention' : 'retryable',
          reason,
          communicationAwareness: updatedAwareness,
          ...(lastTool?.d ? { lastCompletedTool: JSON.parse(lastTool.d)?.tool || null } : {}),
          ...(lastPlan?.d ? { lastPlanSteps: JSON.parse(lastPlan.d)?.steps?.length || 0 } : {})
        });
        this.failTask(id, Object.assign(new Error('EMMA restarted or crashed before this task finished.'), { code: 'TASK_INTERRUPTED', details: { recovery: mayHaveSideEffects ? 'needs_attention' : 'retryable' } }));
        this.db.prepare("UPDATE inbound_messages SET status=?,last_error=?,updated_at=? WHERE task_id=? AND status IN ('processing','task_created')")
          .run(mayHaveSideEffects ? 'needs_attention' : 'retryable', reason, interruptedAt, id);
        this.db.prepare('UPDATE whatsapp_events SET handled=? WHERE id IN (SELECT message_id FROM inbound_messages WHERE task_id=?)')
          .run(mayHaveSideEffects ? 1 : 0, id);
      }
      this.db.prepare("UPDATE inbound_messages SET status='retryable',last_error='Processing was interrupted before the task could be linked.',updated_at=? WHERE status IN ('processing','task_created') AND task_id IS NULL")
        .run(new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return stuck.length;
  }

  recoverInboundQueue() {
    if (!this.db) return { recovered: 0 };
    const now = new Date().toISOString();
    const res1 = this.db.prepare(`
      UPDATE inbound_messages
      SET status='retryable',
          last_error=COALESCE(last_error, 'Released stale processing lock whose task is no longer running.'),
          updated_at=?
      WHERE status IN ('processing','task_created')
        AND (task_id IS NULL OR task_id NOT IN (SELECT id FROM tasks WHERE status IN ('queued','running')))
    `).run(now);
    const res2 = this.db.prepare(`
      UPDATE whatsapp_events
      SET handled=0
      WHERE id IN (
        SELECT message_id FROM inbound_messages WHERE status='retryable' AND updated_at=?
      )
    `).run(now);
    return { recovered: res1.changes || 0, eventsRequeued: res2.changes || 0 };
  }

  systemStats() {
    if (!this.db) return null;
    const countBy = (sql) => {
      const out = {};
      for (const row of this.stmt(sql).all()) out[row.k || 'unknown'] = row.c;
      return out;
    };
    const scalar = (sql, fallback = 0) => this.stmt(sql).get()?.c ?? fallback;
    const journalMode = this.stmt('PRAGMA journal_mode').get()?.journal_mode || null;
    const synchronous = this.stmt('PRAGMA synchronous').get()?.synchronous ?? null;
    const tempStore = this.stmt('PRAGMA temp_store').get()?.temp_store ?? null;
    const cacheSize = this.stmt('PRAGMA cache_size').get()?.cache_size ?? null;
    const mmapSize = this.stmt('PRAGMA mmap_size').get()?.mmap_size ?? null;
    const pageCount = this.stmt('PRAGMA page_count').get()?.page_count || 0;
    const pageSize = this.stmt('PRAGMA page_size').get()?.page_size || 0;
    const wedgedInbound = scalar(`
      SELECT COUNT(*) AS c FROM inbound_messages
      WHERE status IN ('processing','task_created')
        AND (task_id IS NULL OR task_id NOT IN (SELECT id FROM tasks WHERE status IN ('queued','running')))
    `);
    const scheduled = this.stmt(`SELECT status, COUNT(*) AS c FROM scheduled_tasks GROUP BY status`).all();
    const failingSchedules = this.stmt(`SELECT id,goal,last_error AS lastError,next_run_at AS nextRunAt,status FROM scheduled_tasks WHERE last_error IS NOT NULL AND last_error != '' ORDER BY updated_at DESC LIMIT 10`).all();
    const triggersTotal = scalar('SELECT COUNT(*) AS c FROM whatsapp_triggers');
    const triggersEnabled = scalar('SELECT COUNT(*) AS c FROM whatsapp_triggers WHERE enabled=1');
    const triggersGlobal = scalar("SELECT COUNT(*) AS c FROM whatsapp_triggers WHERE conversation_id='*'");
    const waModulesTotal = scalar('SELECT COUNT(*) AS c FROM wa_modules');
    const waModulesEnabled = scalar('SELECT COUNT(*) AS c FROM wa_modules WHERE enabled=1');
    const waModulesFailing = scalar('SELECT COUNT(*) AS c FROM wa_modules WHERE consecutive_errors > 0 OR (last_error IS NOT NULL AND last_error != \'\')');
    return {
      journalMode,
      tuning: { journalMode, synchronous, tempStore, cacheSize, mmapSize, preparedStatements: this.#stmtCache.size },
      estimatedBytes: pageCount * pageSize,
      tasks: countBy('SELECT status AS k, COUNT(*) AS c FROM tasks GROUP BY status'),
      inboundMessages: countBy('SELECT status AS k, COUNT(*) AS c FROM inbound_messages GROUP BY status'),
      wedgedInbound,
      whatsappEvents: scalar('SELECT COUNT(*) AS c FROM whatsapp_events'),
      unhandledEvents: scalar('SELECT COUNT(*) AS c FROM whatsapp_events WHERE handled=0'),
      waModules: { total: waModulesTotal, enabled: waModulesEnabled, failing: waModulesFailing },
      triggers: { total: triggersTotal, enabled: triggersEnabled, global: triggersGlobal },
      schedules: {
        byStatus: Object.fromEntries(scheduled.map(r => [r.status, r.c])),
        failing: failingSchedules.map(s => ({ id: s.id, goal: String(s.goal || '').slice(0, 120), lastError: s.lastError, nextRunAt: s.nextRunAt, status: s.status }))
      },
      inboundMedia: scalar('SELECT COUNT(*) AS c FROM inbound_media'),
      adaptiveLessons: scalar('SELECT COUNT(*) AS c FROM agent_lessons'),
      diagnostics: scalar('SELECT COUNT(*) AS c FROM diagnostics'),
      auditEvents: scalar('SELECT COUNT(*) AS c FROM audit_events')
    };
  }

  integrityCheck() {
    const result = this.db.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]);
    return { ok: result.length === 1 && result[0] === 'ok', result: result.slice(0, 5) };
  }

  deleteMemory(actorId, key, { scope = 'actor', conversationId = null } = {}) {
    const targetActor = this.resolveMemoryTarget(actorId, { scope, conversationId });
    return this.db.prepare('DELETE FROM agent_memory WHERE actor_id=? AND memory_key=?').run(targetActor, String(key).trim().slice(0, 80)).changes > 0;
  }

  recordInboundMedia({
    id = null,
    conversationId,
    messageId = null,
    senderId = null,
    senderName = null,
    kind = 'document',
    fileName = null,
    mimetype = null,
    bytes = 0,
    path = '',
    caption = null,
    isViewOnce = false,
    downloaded = true
  } = {}) {
    if (!conversationId || typeof path !== 'string' || !path.trim()) return null;
    const conv = String(conversationId).slice(0, 200);
    const msgId = messageId ? String(messageId).slice(0, 120) : null;
    const filePath = String(path).trim().slice(0, 1000);
    const existing = this.db.prepare(
      'SELECT id FROM inbound_media WHERE conversation_id=? AND file_path=? LIMIT 1'
    ).get(conv, filePath);
    const recordId = existing?.id || (id ? String(id).slice(0, 80) : crypto.randomUUID());
    const now = new Date().toISOString();
    if (existing?.id) {
      this.db.prepare(`
        UPDATE inbound_media
        SET message_id=COALESCE(?,message_id), sender_id=COALESCE(?,sender_id), sender_name=COALESCE(?,sender_name),
            kind=?, file_name=COALESCE(?,file_name), mimetype=COALESCE(?,mimetype), bytes=?, caption=COALESCE(?,caption),
            is_view_once=?, downloaded=?, created_at=?
        WHERE id=?
      `).run(
        msgId,
        senderId ? String(senderId).slice(0, 160) : null,
        senderName ? redact(String(senderName).slice(0, 80)) : null,
        String(kind || 'document').slice(0, 32),
        fileName ? String(fileName).slice(0, 240) : null,
        mimetype ? String(mimetype).slice(0, 120) : null,
        Math.max(0, Number(bytes) || 0),
        caption ? redact(String(caption).slice(0, 400)) : null,
        isViewOnce ? 1 : 0,
        downloaded ? 1 : 0,
        now,
        recordId
      );
    } else {
      this.db.prepare(`
        INSERT INTO inbound_media(id,conversation_id,message_id,sender_id,sender_name,kind,file_name,mimetype,bytes,file_path,caption,is_view_once,downloaded,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        recordId,
        conv,
        msgId,
        senderId ? String(senderId).slice(0, 160) : null,
        senderName ? redact(String(senderName).slice(0, 80)) : null,
        String(kind || 'document').slice(0, 32),
        fileName ? String(fileName).slice(0, 240) : null,
        mimetype ? String(mimetype).slice(0, 120) : null,
        Math.max(0, Number(bytes) || 0),
        filePath,
        caption ? redact(String(caption).slice(0, 400)) : null,
        isViewOnce ? 1 : 0,
        downloaded ? 1 : 0,
        now
      );
      this.db.prepare('DELETE FROM inbound_media WHERE id NOT IN (SELECT id FROM inbound_media ORDER BY created_at DESC LIMIT 500)').run();
    }
    return this.getInboundMediaById(recordId);
  }

  getInboundMediaById(id) {
    if (!id) return null;
    const row = this.db.prepare(`
      SELECT id AS mediaId, conversation_id AS conversationId, message_id AS messageId, sender_id AS senderId,
             sender_name AS senderName, kind, file_name AS fileName, mimetype, bytes, file_path AS path,
             caption, is_view_once AS isViewOnce, downloaded, created_at AS createdAt
      FROM inbound_media WHERE id=? LIMIT 1
    `).get(String(id));
    if (!row) return null;
    return { ...row, isViewOnce: Boolean(row.isViewOnce), downloaded: Boolean(row.downloaded) };
  }

  listInboundMedia({ conversationId = null, kind = null, query = '', limit = 15, allChats = false } = {}) {
    const cap = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 15));
    const where = [];
    const params = [];
    if (!allChats && conversationId) {
      where.push('conversation_id=?');
      params.push(String(conversationId).slice(0, 200));
    }
    if (kind && typeof kind === 'string') {
      where.push('lower(kind)=lower(?)');
      params.push(kind.trim().slice(0, 32));
    }
    const sql = `
      SELECT id AS mediaId, conversation_id AS conversationId, message_id AS messageId, sender_id AS senderId,
             sender_name AS senderName, kind, file_name AS fileName, mimetype, bytes, file_path AS path,
             caption, is_view_once AS isViewOnce, downloaded, created_at AS createdAt
      FROM inbound_media
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params, 100).map(row => ({
      ...row,
      isViewOnce: Boolean(row.isViewOnce),
      downloaded: Boolean(row.downloaded)
    }));
    const needle = String(query || '').trim().toLowerCase();
    const filtered = needle
      ? rows.filter(row => [row.fileName, row.caption, row.senderName, row.mimetype, row.kind, row.messageId]
          .some(v => typeof v === 'string' && v.toLowerCase().includes(needle)))
      : rows;
    return filtered.slice(0, cap);
  }

  ensureStickerPack(ownerActorId, slug, { title = slug, description = null, command = null } = {}) {
    const owner = String(ownerActorId || '').trim().slice(0, 160);
    const cleanSlug = String(slug || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    if (!owner || !cleanSlug) return null;
    const now = new Date().toISOString();
    const existing = this.db.prepare('SELECT id, title FROM sticker_packs WHERE owner_actor_id=? AND slug=?').get(owner, cleanSlug);
    const id = existing?.id || crypto.randomUUID();
    const effectiveTitle = String(title || existing?.title || cleanSlug).slice(0, 120);
    this.db.prepare(`
      INSERT INTO sticker_packs(id,owner_actor_id,slug,title,description,command,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(owner_actor_id,slug) DO UPDATE SET title=excluded.title, description=COALESCE(excluded.description,sticker_packs.description), command=COALESCE(excluded.command,sticker_packs.command), updated_at=excluded.updated_at
    `).run(id, owner, cleanSlug, effectiveTitle, description ? redact(String(description).slice(0, 500)) : null, command ? String(command).slice(0, 120) : null, now, now);
    return this.getStickerPack(owner, cleanSlug);
  }

  getStickerPack(ownerActorId, slug) {
    const owner = String(ownerActorId || '').trim().slice(0, 160);
    const cleanSlug = String(slug || '').trim().toLowerCase();
    const pack = this.db.prepare('SELECT id, owner_actor_id AS ownerActorId, slug, title, description, command, created_at AS createdAt, updated_at AS updatedAt FROM sticker_packs WHERE owner_actor_id=? AND slug=?').get(owner, cleanSlug);
    if (!pack) return null;
    const items = this.db.prepare('SELECT id, kind, file_path AS path, file_name AS fileName, mimetype, source_message_id AS sourceMessageId, use_count AS useCount, created_at AS createdAt FROM sticker_pack_items WHERE pack_id=? ORDER BY created_at DESC').all(pack.id);
    return { ...pack, items };
  }

  listStickerPacks(ownerActorId) {
    const owner = String(ownerActorId || '').trim().slice(0, 160);
    return this.db.prepare(`
      SELECT p.id, p.owner_actor_id AS ownerActorId, p.slug, p.title, p.description, p.command,
             p.created_at AS createdAt, p.updated_at AS updatedAt, COUNT(i.id) AS itemCount,
             SUM(CASE WHEN i.kind='sticker' THEN 1 ELSE 0 END) AS stickerCount,
             SUM(CASE WHEN i.kind='audio' THEN 1 ELSE 0 END) AS audioCount
      FROM sticker_packs p LEFT JOIN sticker_pack_items i ON i.pack_id=p.id
      WHERE p.owner_actor_id=? GROUP BY p.id ORDER BY p.updated_at DESC
    `).all(owner).map(row => ({ ...row, itemCount: Number(row.itemCount || 0), stickerCount: Number(row.stickerCount || 0), audioCount: Number(row.audioCount || 0) }));
  }

  addStickerPackItem({ ownerActorId, slug = 'recent', title = null, description = null, command = null, kind = 'sticker', path, fileName = null, mimetype = null, sourceMessageId = null } = {}) {
    if (!path || !['sticker', 'audio'].includes(String(kind))) return null;
    const pack = this.ensureStickerPack(ownerActorId, slug, { title, description, command });
    if (!pack) return null;
    const id = crypto.randomUUID();
    this.db.prepare(`INSERT INTO sticker_pack_items(id,pack_id,kind,file_path,file_name,mimetype,source_message_id,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(pack_id,file_path) DO UPDATE SET file_name=COALESCE(excluded.file_name,sticker_pack_items.file_name), mimetype=COALESCE(excluded.mimetype,sticker_pack_items.mimetype), source_message_id=COALESCE(excluded.source_message_id,sticker_pack_items.source_message_id)`).run(id, pack.id, String(kind), String(path).slice(0, 1000), fileName ? String(fileName).slice(0, 240) : null, mimetype ? String(mimetype).slice(0, 120) : null, sourceMessageId ? String(sourceMessageId).slice(0, 120) : null, new Date().toISOString());
    return this.getStickerPack(ownerActorId, pack.slug);
  }

  chooseStickerPackItem(ownerActorId, slug = 'recent', kind = null) {
    const pack = this.getStickerPack(ownerActorId, slug);
    if (!pack) return null;
    const item = kind && ['sticker', 'audio'].includes(String(kind))
      ? this.db.prepare("SELECT id, kind, file_path AS path, file_name AS fileName, mimetype, source_message_id AS sourceMessageId, use_count AS useCount FROM sticker_pack_items WHERE pack_id=? AND kind=? ORDER BY RANDOM() LIMIT 1").get(pack.id, kind)
      : this.db.prepare('SELECT id, kind, file_path AS path, file_name AS fileName, mimetype, source_message_id AS sourceMessageId, use_count AS useCount FROM sticker_pack_items WHERE pack_id=? ORDER BY RANDOM() LIMIT 1').get(pack.id);
    if (!item) return null;
    this.db.prepare('UPDATE sticker_pack_items SET use_count=use_count+1 WHERE id=?').run(item.id);
    return { ...item, pack: { slug: pack.slug, title: pack.title, command: pack.command } };
  }

  removeStickerPack(ownerActorId, slug) {
    return this.db.prepare('DELETE FROM sticker_packs WHERE owner_actor_id=? AND slug=?').run(String(ownerActorId || '').slice(0, 160), String(slug || '').trim().toLowerCase()).changes > 0;
  }

  findInboundMedia({ mediaId = null, conversationId = null, messageId = null, kind = null, query = '', allChats = false } = {}) {
    if (mediaId) {
      const exact = this.getInboundMediaById(mediaId);
      if (exact && (allChats || !conversationId || exact.conversationId === conversationId)) return exact;
    }
    if (messageId && !['latest', 'recent', 'last'].includes(String(messageId).trim().toLowerCase())) {
      const msgStr = String(messageId).trim().slice(0, 120);
      const sql = !allChats && conversationId
        ? `SELECT id AS mediaId, conversation_id AS conversationId, message_id AS messageId, sender_id AS senderId,
                  sender_name AS senderName, kind, file_name AS fileName, mimetype, bytes, file_path AS path,
                  caption, is_view_once AS isViewOnce, downloaded, created_at AS createdAt
           FROM inbound_media WHERE conversation_id=? AND message_id=? ORDER BY created_at DESC LIMIT 1`
        : `SELECT id AS mediaId, conversation_id AS conversationId, message_id AS messageId, sender_id AS senderId,
                  sender_name AS senderName, kind, file_name AS fileName, mimetype, bytes, file_path AS path,
                  caption, is_view_once AS isViewOnce, downloaded, created_at AS createdAt
           FROM inbound_media WHERE message_id=? ORDER BY created_at DESC LIMIT 1`;
      const row = (!allChats && conversationId
        ? this.db.prepare(sql).get(String(conversationId).slice(0, 200), msgStr)
        : this.db.prepare(sql).get(msgStr)) || null;
      if (row) return { ...row, isViewOnce: Boolean(row.isViewOnce), downloaded: Boolean(row.downloaded) };
    }
    return this.listInboundMedia({ conversationId, kind, query, limit: 1, allChats })[0] || null;
  }

  recordQuickActionRun({ slug, success = true, durationMs = 0, errorCode = null } = {}) {
    if (!slug || typeof slug !== 'string') return null;
    const cleanSlug = slug.trim().toLowerCase().slice(0, 80);
    const now = new Date().toISOString();
    const dur = Math.max(0, Math.round(Number(durationMs) || 0));
    this.db.prepare(`
      INSERT INTO quick_action_stats(slug, run_count, success_count, failure_count, total_duration_ms, last_run_at, last_error_code, updated_at)
      VALUES(?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        run_count = quick_action_stats.run_count + 1,
        success_count = quick_action_stats.success_count + excluded.success_count,
        failure_count = quick_action_stats.failure_count + excluded.failure_count,
        total_duration_ms = quick_action_stats.total_duration_ms + excluded.total_duration_ms,
        last_run_at = excluded.last_run_at,
        last_error_code = excluded.last_error_code,
        updated_at = excluded.updated_at
    `).run(
      cleanSlug,
      success ? 1 : 0,
      success ? 0 : 1,
      dur,
      now,
      success ? null : (errorCode ? String(errorCode).slice(0, 80) : 'QUICK_ACTION_FAILED'),
      now
    );
    return this.listQuickActionStats().find(item => item.slug === cleanSlug) || null;
  }

  listQuickActionStats() {
    return this.db.prepare(`
      SELECT slug, run_count AS runCount, success_count AS successCount, failure_count AS failureCount,
             total_duration_ms AS totalDurationMs, last_run_at AS lastRunAt, last_error_code AS lastErrorCode,
             updated_at AS updatedAt
      FROM quick_action_stats
      ORDER BY run_count DESC, updated_at DESC
    `).all().map(row => ({
      ...row,
      avgDurationMs: row.runCount > 0 ? Math.round(row.totalDurationMs / row.runCount) : 0
    }));
  }

  beginQuickActionRun({ runId, idempotencyKey, slug, actorId = null, conversationId = null, taskId = null } = {}) {
    if (!runId || !idempotencyKey || !slug) return null;
    const now = new Date().toISOString();
    try {
      this.db.prepare(`
        INSERT INTO quick_action_runs(run_id, idempotency_key, slug, status, actor_id, conversation_id, task_id, started_at)
        VALUES(?, ?, ?, 'running', ?, ?, ?, ?)
      `).run(String(runId), String(idempotencyKey).slice(0, 240), String(slug).slice(0, 80), actorId, conversationId, taskId, now);
      return { claimed: true, runId: String(runId), status: 'running' };
    } catch (error) {
      if (!String(error?.message || '').includes('UNIQUE')) throw error;
      const existing = this.db.prepare('SELECT run_id AS runId, status FROM quick_action_runs WHERE idempotency_key=?').get(String(idempotencyKey).slice(0, 240));
      return { claimed: false, runId: existing?.runId || null, status: existing?.status || 'running' };
    }
  }

  finishQuickActionRun({ runId, status, durationMs = 0, errorCode = null, failureStep = null, repairSuggestion = null } = {}) {
    if (!runId || !['succeeded', 'failed'].includes(status)) return null;
    this.db.prepare(`
      UPDATE quick_action_runs
      SET status=?, finished_at=?, duration_ms=?, error_code=?, failure_step=?, repair_suggestion=?
      WHERE run_id=? AND status='running'
    `).run(status, new Date().toISOString(), Math.max(0, Math.round(Number(durationMs) || 0)), errorCode ? String(errorCode).slice(0, 80) : null, failureStep ? String(failureStep).slice(0, 80) : null, repairSuggestion ? String(repairSuggestion).slice(0, 500) : null, String(runId));
    return this.db.prepare(`
      SELECT run_id AS runId, idempotency_key AS idempotencyKey, slug, status, actor_id AS actorId,
             conversation_id AS conversationId, task_id AS taskId, started_at AS startedAt,
             finished_at AS finishedAt, duration_ms AS durationMs, error_code AS errorCode,
             failure_step AS failureStep, repair_suggestion AS repairSuggestion
      FROM quick_action_runs WHERE run_id=?
    `).get(String(runId)) || null;
  }

  listQuickActionRuns({ slug = null, limit = 20 } = {}) {
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    return slug
      ? this.db.prepare(`SELECT run_id AS runId, slug, status, actor_id AS actorId, conversation_id AS conversationId, task_id AS taskId, started_at AS startedAt, finished_at AS finishedAt, duration_ms AS durationMs, error_code AS errorCode, failure_step AS failureStep, repair_suggestion AS repairSuggestion FROM quick_action_runs WHERE slug=? ORDER BY started_at DESC LIMIT ?`).all(String(slug), cap)
      : this.db.prepare(`SELECT run_id AS runId, slug, status, actor_id AS actorId, conversation_id AS conversationId, task_id AS taskId, started_at AS startedAt, finished_at AS finishedAt, duration_ms AS durationMs, error_code AS errorCode, failure_step AS failureStep, repair_suggestion AS repairSuggestion FROM quick_action_runs ORDER BY started_at DESC LIMIT ?`).all(cap);
  }

  recordWhatsAppEvent({
    eventId = null,
    event,
    direction = null,
    socketEvent = null,
    protocolType = null,
    operation = null,
    chatId = null,
    actorJid = null,
    actorName = '',
    action = '',
    subject = '',
    summary = '',
    messageId = null,
    participants = [],
    data = {},
    actionable = false,
    fromSelf = false,
    handled = false,
    timestamp = null
  } = {}) {
    if (!this.db || !event || typeof event !== 'string') return null;
    const id = (eventId && typeof eventId === 'string' ? eventId.trim() : crypto.randomUUID()).slice(0, 180);
    const createdAt = typeof timestamp === 'string' && timestamp ? timestamp : new Date().toISOString();
    const safeParticipants = JSON.stringify(redactMetadata(Array.isArray(participants) ? participants.slice(0, 50) : []));
    const safeData = JSON.stringify(redactMetadata(data && typeof data === 'object' ? data : {})).slice(0, 12_000);
    const cleanEvent = redact(event.trim().slice(0, 80));
    const cleanDirection = direction === 'outbound' || cleanEvent.startsWith('outbound.') ? 'outbound' : 'inbound';
    const cleanSocketEvent = socketEvent ? redact(String(socketEvent).trim().slice(0, 80)) : cleanEvent;
    const cleanProtocolType = protocolType ? redact(String(protocolType).trim().slice(0, 120)) : '';
    const cleanOperation = operation ? redact(String(operation).trim().slice(0, 80)) : '';
    const rawMsgId = messageId || (typeof data?.messageId === 'string' ? data.messageId : null);
    const cleanMessageId = rawMsgId ? String(rawMsgId).trim().slice(0, 180) : null;
    this.db.prepare(`
      INSERT INTO whatsapp_events(id, event_type, direction, socket_event, protocol_type, operation, conversation_id, actor_jid, actor_name, action, subject, summary, message_id, participants_json, data_json, actionable, from_self, handled, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        event_type=excluded.event_type,
        direction=excluded.direction,
        socket_event=COALESCE(NULLIF(excluded.socket_event, ''), whatsapp_events.socket_event),
        protocol_type=CASE WHEN excluded.protocol_type <> '' THEN excluded.protocol_type ELSE whatsapp_events.protocol_type END,
        operation=CASE WHEN excluded.operation <> '' THEN excluded.operation ELSE whatsapp_events.operation END,
        conversation_id=COALESCE(excluded.conversation_id, whatsapp_events.conversation_id),
        actor_jid=COALESCE(excluded.actor_jid, whatsapp_events.actor_jid),
        actor_name=CASE WHEN excluded.actor_name <> '' THEN excluded.actor_name ELSE whatsapp_events.actor_name END,
        action=COALESCE(excluded.action, whatsapp_events.action),
        subject=CASE WHEN excluded.subject <> '' THEN excluded.subject ELSE whatsapp_events.subject END,
        summary=excluded.summary,
        message_id=COALESCE(excluded.message_id, whatsapp_events.message_id),
        participants_json=excluded.participants_json,
        data_json=excluded.data_json,
        actionable=MAX(whatsapp_events.actionable, excluded.actionable),
        from_self=excluded.from_self,
        handled=MAX(whatsapp_events.handled, excluded.handled)
    `).run(
      id,
      cleanEvent,
      cleanDirection,
      cleanSocketEvent,
      cleanProtocolType,
      cleanOperation,
      chatId ? String(chatId).slice(0, 200) : null,
      actorJid ? String(actorJid).slice(0, 160) : null,
      actorName ? redact(String(actorName).slice(0, 100)) : '',
      action ? redact(String(action).slice(0, 80)) : '',
      subject ? redact(String(subject).slice(0, 200)) : '',
      redact(String(summary || event).slice(0, 400)),
      cleanMessageId,
      safeParticipants,
      safeData,
      actionable ? 1 : 0,
      fromSelf ? 1 : 0,
      handled ? 1 : 0,
      createdAt
    );
    this.db.prepare('DELETE FROM whatsapp_events WHERE id NOT IN (SELECT id FROM whatsapp_events ORDER BY created_at DESC LIMIT 1000)').run();
    return this.listWhatsAppEvents({ limit: 1 }).find(item => item.eventId === id) || {
      eventId: id,
      event: cleanEvent,
      direction: cleanDirection,
      socketEvent: cleanSocketEvent,
      protocolType: cleanProtocolType,
      operation: cleanOperation,
      chatId,
      messageId: cleanMessageId,
      summary,
      actionable: Boolean(actionable),
      handled: Boolean(handled),
      createdAt
    };
  }

  markWhatsAppEventHandled(eventId, handled = true) {
    if (!this.db || !eventId) return false;
    return this.db.prepare('UPDATE whatsapp_events SET handled=? WHERE id=?').run(handled ? 1 : 0, String(eventId).slice(0, 180)).changes > 0;
  }

  listWhatsAppEvents({ event = null, direction = null, conversationId = null, actionableOnly = false, limit = 30 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 30));
    const where = [];
    const params = [];
    if (event && typeof event === 'string' && event.trim()) {
      where.push('lower(event_type)=lower(?)');
      params.push(event.trim().slice(0, 80));
    }
    if (direction === 'inbound' || direction === 'outbound') {
      where.push('direction=?');
      params.push(direction);
    }
    if (conversationId && typeof conversationId === 'string' && conversationId.trim()) {
      where.push('conversation_id=?');
      params.push(conversationId.trim().slice(0, 200));
    }
    if (actionableOnly) {
      where.push('actionable=1');
    }
    const rows = this.db.prepare(`
      SELECT id AS eventId, event_type AS event, direction, socket_event AS socketEvent, protocol_type AS protocolType,
             operation, conversation_id AS chatId, actor_jid AS actorJid, actor_name AS actorName, action, subject,
             summary, message_id AS messageId, participants_json AS participantsJson, data_json AS dataJson,
             actionable, from_self AS fromSelf, handled, created_at AS createdAt
      FROM whatsapp_events
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC
      LIMIT ?
    `).all(...params, cap);
    return rows.map(row => ({
      eventId: row.eventId,
      event: row.event,
      direction: row.direction || 'inbound',
      socketEvent: row.socketEvent || row.event,
      protocolType: row.protocolType || '',
      operation: row.operation || '',
      chatId: row.chatId,
      actorJid: row.actorJid,
      actorName: row.actorName,
      action: row.action,
      subject: row.subject,
      summary: row.summary,
      messageId: row.messageId || null,
      participants: JSON.parse(row.participantsJson || '[]'),
      data: JSON.parse(row.dataJson || '{}'),
      actionable: Boolean(row.actionable),
      fromSelf: Boolean(row.fromSelf),
      handled: Boolean(row.handled),
      createdAt: row.createdAt
    }));
  }

  #loadAllWhatsAppTriggers() {
    if (!this.db) return [];
    if (this.#triggerCache) return this.#triggerCache;
    const rows = this.stmt(`SELECT * FROM whatsapp_triggers ORDER BY CASE WHEN conversation_id='*' THEN 1 ELSE 0 END, created_at`).all();
    this.#triggerCache = rows.map(row => this.#formatWhatsAppTrigger(row));
    return this.#triggerCache;
  }

  invalidateWhatsAppTriggerCache() {
    this.#triggerCache = null;
  }

  createWhatsAppTrigger({ ownerActorId, conversationId = '*', scope = null, name, description = '', eventType = '*', conditions = [], actions = [], enabled = true, bypassAgent = false, bypassReadMode = false } = {}) {
    const resolvedConvId = scope === 'global' ? '*' : (conversationId || '*');
    if (!this.db || !ownerActorId || !resolvedConvId || !name) throw new Error('ownerActorId, conversationId, and name are required');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO whatsapp_triggers
      (id, owner_actor_id, conversation_id, name, description, event_type, conditions_json, actions_json, enabled, bypass_agent, bypass_read_mode, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, String(ownerActorId), String(resolvedConvId), String(name).trim().slice(0, 100),
      String(description || '').slice(0, 500), String(eventType || '*').slice(0, 100), JSON.stringify(conditions || []).slice(0, 20_000),
      JSON.stringify(actions || []).slice(0, 20_000), enabled ? 1 : 0, bypassAgent ? 1 : 0, bypassReadMode ? 1 : 0, now, now);
    this.#triggerCache = null;
    const created = this.getWhatsAppTrigger(id);
    this.#emitChange('triggers', { action: 'create', id, conversationId: resolvedConvId });
    return created;
  }

  getWhatsAppTrigger(id) {
    if (!this.db || !id) return null;
    if (this.#triggerCache) {
      const hit = this.#triggerCache.find(item => item.id === String(id));
      if (hit) return { ...hit };
    }
    const row = this.stmt('SELECT * FROM whatsapp_triggers WHERE id=?').get(String(id));
    return row ? this.#formatWhatsAppTrigger(row) : null;
  }

  listWhatsAppTriggers({ ownerActorId = null, conversationId = null, scope = null, includeGlobal = false, includeDisabled = true } = {}) {
    if (!this.db) return [];
    const all = this.#loadAllWhatsAppTriggers();
    const normScope = scope ? String(scope).trim().toLowerCase() : null;
    const ownerStr = ownerActorId ? String(ownerActorId) : null;
    const convStr = conversationId ? String(conversationId) : null;
    const filtered = [];
    for (let i = 0; i < all.length; i += 1) {
      const item = all[i];
      if (!includeDisabled && !item.enabled) continue;
      if (ownerStr && item.ownerActorId !== ownerStr) continue;
      if (normScope === 'global') {
        if (item.conversationId !== '*') continue;
      } else if (normScope === 'chat') {
        if (convStr && convStr !== '*') {
          if (item.conversationId !== convStr) continue;
        } else if (item.conversationId === '*') {
          continue;
        }
      } else if (normScope === 'all') {
        if (convStr && convStr !== '*' && item.conversationId !== convStr && item.conversationId !== '*') continue;
      } else if (convStr) {
        if (includeGlobal && convStr !== '*') {
          if (item.conversationId !== convStr && item.conversationId !== '*') continue;
        } else if (item.conversationId !== convStr) {
          continue;
        }
      }
      filtered.push({ ...item });
    }
    return filtered;
  }

  updateWhatsAppTrigger(id, patch = {}) {
    const current = this.getWhatsAppTrigger(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    const nextConvId = patch.scope === 'global'
      ? '*'
      : (patch.conversationId ? String(patch.conversationId) : current.conversationId);
    this.stmt(`UPDATE whatsapp_triggers SET conversation_id=?, name=?, description=?, event_type=?, conditions_json=?, actions_json=?, enabled=?, bypass_agent=?, bypass_read_mode=?, updated_at=? WHERE id=?`)
      .run(nextConvId, String(next.name).slice(0, 100), String(next.description || '').slice(0, 500), String(next.eventType || '*').slice(0, 100),
        JSON.stringify(next.conditions || []).slice(0, 20_000), JSON.stringify(next.actions || []).slice(0, 20_000), next.enabled ? 1 : 0, next.bypassAgent ? 1 : 0, next.bypassReadMode ? 1 : 0, new Date().toISOString(), String(id));
    this.#triggerCache = null;
    const updated = this.getWhatsAppTrigger(id);
    this.#emitChange('triggers', { action: 'update', id: String(id), conversationId: nextConvId });
    return updated;
  }

  deleteWhatsAppTrigger(id) {
    const deleted = Boolean(this.db && this.stmt('DELETE FROM whatsapp_triggers WHERE id=?').run(String(id)).changes);
    if (deleted) {
      this.#triggerCache = null;
      this.#emitChange('triggers', { action: 'delete', id: String(id) });
    }
    return deleted;
  }

  claimWhatsAppTriggerEvent(triggerId, eventId) {
    if (!this.db || !triggerId || !eventId) return false;
    try { this.stmt('INSERT INTO whatsapp_trigger_runs(trigger_id,event_id,created_at) VALUES(?,?,?)').run(String(triggerId), String(eventId).slice(0, 180), new Date().toISOString()); return true; }
    catch (error) { if (error?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || /UNIQUE constraint/i.test(error?.message || '')) return false; throw error; }
  }

  #formatWhatsAppTrigger(row) {
    const parse = (value, fallback) => { try { return JSON.parse(value || ''); } catch { return fallback; } };
    return { id: row.id, ownerActorId: row.owner_actor_id, scope: row.conversation_id === '*' ? 'global' : 'chat', conversationId: row.conversation_id, name: row.name,
      description: row.description || '', eventType: row.event_type || '*', conditions: parse(row.conditions_json, []), actions: parse(row.actions_json, []),
      enabled: Boolean(row.enabled), bypassAgent: Boolean(row.bypass_agent), bypassReadMode: Boolean(row.bypass_read_mode), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  // --- Self-programmable WhatsApp event module persistence ---
  #formatWaModule(row) {
    if (!row) return null;
    let scopeTargets = [];
    try { scopeTargets = JSON.parse(row.scope_targets_json || '[]'); } catch {}
    return {
      id: row.id,
      ownerActorId: row.owner_actor_id,
      name: row.name,
      entry: row.entry,
      dir: row.dir || '.',
      description: row.description || '',
      enabled: Boolean(row.enabled),
      bypassReadMode: Boolean(row.bypass_read_mode),
      scope: row.scope || 'global',
      scopeTargets,
      timeoutMs: Number(row.timeout_ms) || 15_000,
      maxConsecutiveErrors: Number(row.max_consecutive_errors) || 10,
      version: Number(row.version) || 1,
      lastError: row.last_error || null,
      lastErrorAt: row.last_error_at || null,
      consecutiveErrors: Number(row.consecutive_errors) || 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  upsertWaModule(record = {}) {
    if (!this.db || !record?.id) throw new Error('wa_module id is required');
    const id = String(record.id).trim();
    const existing = this.getWaModule(id);
    const now = new Date().toISOString();
    const createdAt = record.createdAt || existing?.createdAt || now;
    const updatedAt = record.updatedAt || now;
    const ownerActorId = String(record.ownerActorId ?? existing?.ownerActorId ?? 'local-owner');
    const name = String(record.name ?? existing?.name ?? id).slice(0, 120);
    const entry = String(record.entry ?? existing?.entry ?? `${id}.mjs`).slice(0, 260);
    const dir = String(record.dir ?? existing?.dir ?? '.').slice(0, 260);
    const description = String(record.description ?? existing?.description ?? '').slice(0, 500);
    const enabled = (record.enabled ?? existing?.enabled ?? true) ? 1 : 0;
    const bypassReadMode = (record.bypassReadMode ?? existing?.bypassReadMode ?? false) ? 1 : 0;
    const scope = String(record.scope ?? existing?.scope ?? 'global').toLowerCase().trim();
    const scopeTargets = Array.isArray(record.scopeTargets) ? record.scopeTargets : (existing?.scopeTargets || []);
    const scopeTargetsJson = JSON.stringify(scopeTargets).slice(0, 20_000);
    const timeoutMs = Math.max(250, Math.min(120_000, Number(record.timeoutMs ?? existing?.timeoutMs ?? 15_000) || 15_000));
    const maxConsecutiveErrors = Math.max(1, Math.min(200, Number(record.maxConsecutiveErrors ?? existing?.maxConsecutiveErrors ?? 10) || 10));
    const version = Math.max(1, Number(record.version ?? existing?.version ?? 1) || 1);
    const lastError = record.lastError !== undefined ? (record.lastError ? String(record.lastError).slice(0, 2000) : null) : (existing?.lastError || null);
    const lastErrorAt = record.lastErrorAt !== undefined ? (record.lastErrorAt || null) : (existing?.lastErrorAt || null);
    const consecutiveErrors = Number.isFinite(record.consecutiveErrors) ? Math.max(0, Math.floor(record.consecutiveErrors)) : (existing?.consecutiveErrors || 0);
    this.stmt(`
      INSERT INTO wa_modules(
        id, owner_actor_id, name, entry, dir, description, enabled, bypass_read_mode,
        scope, scope_targets_json, timeout_ms, max_consecutive_errors, version, last_error, last_error_at, consecutive_errors,
        created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        owner_actor_id=excluded.owner_actor_id,
        name=excluded.name,
        entry=excluded.entry,
        dir=excluded.dir,
        description=excluded.description,
        enabled=excluded.enabled,
        bypass_read_mode=excluded.bypass_read_mode,
        scope=excluded.scope,
        scope_targets_json=excluded.scope_targets_json,
        timeout_ms=excluded.timeout_ms,
        max_consecutive_errors=excluded.max_consecutive_errors,
        version=excluded.version,
        last_error=excluded.last_error,
        last_error_at=excluded.last_error_at,
        consecutive_errors=excluded.consecutive_errors,
        updated_at=excluded.updated_at
    `).run(id, ownerActorId, name, entry, dir, description, enabled, bypassReadMode, scope, scopeTargetsJson, timeoutMs, maxConsecutiveErrors, version, lastError, lastErrorAt, consecutiveErrors, createdAt, updatedAt);
    const saved = this.getWaModule(id);
    this.#emitChange('wa_modules', { action: existing ? 'update' : 'create', id });
    return saved;
  }

  getWaModule(id) {
    if (!this.db || !id) return null;
    const row = this.stmt('SELECT * FROM wa_modules WHERE id=?').get(String(id));
    return this.#formatWaModule(row);
  }

  listWaModules() {
    if (!this.db) return [];
    return this.stmt('SELECT * FROM wa_modules ORDER BY created_at ASC, id ASC').all().map(r => this.#formatWaModule(r));
  }

  deleteWaModule(id) {
    if (!this.db || !id) return false;
    const deleted = Boolean(this.stmt('DELETE FROM wa_modules WHERE id=?').run(String(id)).changes);
    if (deleted) {
      try { this.stmt('DELETE FROM wa_module_logs WHERE module_id=?').run(String(id)); } catch {}
      this.#emitChange('wa_modules', { action: 'delete', id: String(id) });
    }
    return deleted;
  }

  getWaModuleState(moduleId, key) {
    if (!this.db || !moduleId || key === undefined) return undefined;
    const row = this.stmt('SELECT value_json FROM wa_module_state WHERE module_id=? AND key=?').get(String(moduleId), String(key));
    if (!row) return undefined;
    try { return JSON.parse(row.value_json); } catch { return undefined; }
  }

  setWaModuleState(moduleId, key, value) {
    if (!this.db || !moduleId || key === undefined) return false;
    const modId = String(moduleId);
    const k = String(key).slice(0, 200);
    const serialized = JSON.stringify(value === undefined ? null : value);
    if (serialized.length > 256_000) throw new Error('Module state value exceeds 256KB limit.');
    this.stmt(`
      INSERT INTO wa_module_state(module_id, key, value_json, updated_at)
      VALUES(?,?,?,?)
      ON CONFLICT(module_id, key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
    `).run(modId, k, serialized, new Date().toISOString());
    return true;
  }

  deleteWaModuleState(moduleId, key) {
    if (!this.db || !moduleId || key === undefined) return false;
    return Boolean(this.stmt('DELETE FROM wa_module_state WHERE module_id=? AND key=?').run(String(moduleId), String(key)).changes);
  }

  listWaModuleState(moduleId) {
    if (!this.db || !moduleId) return {};
    const rows = this.stmt('SELECT key, value_json FROM wa_module_state WHERE module_id=? ORDER BY key ASC').all(String(moduleId));
    const out = {};
    for (const row of rows) {
      try { out[row.key] = JSON.parse(row.value_json); } catch { out[row.key] = null; }
    }
    return out;
  }

  recordWaModuleLog(entry = {}) {
    if (!this.db || !entry?.moduleId) return false;
    const id = entry.id ? String(entry.id) : crypto.randomUUID();
    const moduleId = String(entry.moduleId);
    const level = String(entry.level || 'info').slice(0, 16);
    const eventName = entry.eventName ? String(entry.eventName).slice(0, 120) : null;
    const message = String(entry.message || '').slice(0, 1000);
    let dataJson = null;
    if (entry.data !== undefined && entry.data !== null) {
      try { dataJson = JSON.stringify(entry.data).slice(0, 8000); } catch { dataJson = String(entry.data).slice(0, 2000); }
    }
    const createdAt = entry.createdAt || new Date().toISOString();
    this.stmt(`
      INSERT OR REPLACE INTO wa_module_logs(id, module_id, level, event_name, message, data_json, created_at)
      VALUES(?,?,?,?,?,?,?)
    `).run(id, moduleId, level, eventName, message, dataJson, createdAt);
    try {
      this.stmt(`
        DELETE FROM wa_module_logs
        WHERE module_id=? AND id NOT IN (
          SELECT id FROM wa_module_logs WHERE module_id=? ORDER BY created_at DESC LIMIT 500
        )
      `).run(moduleId, moduleId);
    } catch {}
    return true;
  }

  listWaModuleLogs({ moduleId = null, limit = 80 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(500, Number(limit) || 80));
    const rows = moduleId
      ? this.stmt('SELECT * FROM wa_module_logs WHERE module_id=? ORDER BY created_at DESC LIMIT ?').all(String(moduleId), cap)
      : this.stmt('SELECT * FROM wa_module_logs ORDER BY created_at DESC LIMIT ?').all(cap);
    return rows.map(row => {
      let data = null;
      if (row.data_json) {
        try { data = JSON.parse(row.data_json); } catch { data = row.data_json; }
      }
      return {
        id: row.id,
        moduleId: row.module_id,
        level: row.level,
        eventName: row.event_name || null,
        message: row.message,
        data,
        createdAt: row.created_at
      };
    });
  }

  // --- Centralized API Traffic & Rate Regulation persistence ---
  saveApiRateProfile(profile) {
    if (!this.db || !profile?.poolKey) return false;
    const nowMs = Number.isFinite(profile.updatedAtMs) ? Math.floor(profile.updatedAtMs) : Date.now();
    this.stmt(`
      INSERT INTO api_rate_profiles(
        pool_key, provider, account_scope, model_scope, share_pool_across_models, mode,
        confirmed_limits_json, local_usage_json, adaptive_state_json,
        cooldown_until_ms, cooldown_source, last_throttle_json, health, last_observed_at_ms, updated_at_ms
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(pool_key) DO UPDATE SET
        provider=excluded.provider,
        account_scope=excluded.account_scope,
        model_scope=excluded.model_scope,
        share_pool_across_models=excluded.share_pool_across_models,
        mode=excluded.mode,
        confirmed_limits_json=excluded.confirmed_limits_json,
        local_usage_json=excluded.local_usage_json,
        adaptive_state_json=excluded.adaptive_state_json,
        cooldown_until_ms=excluded.cooldown_until_ms,
        cooldown_source=excluded.cooldown_source,
        last_throttle_json=excluded.last_throttle_json,
        health=excluded.health,
        last_observed_at_ms=excluded.last_observed_at_ms,
        updated_at_ms=excluded.updated_at_ms
    `).run(
      String(profile.poolKey).slice(0, 200),
      String(profile.provider || 'unknown').slice(0, 60),
      String(profile.accountScope || 'default').slice(0, 60),
      String(profile.modelScope || '*').slice(0, 160),
      profile.sharePoolAcrossModels === false ? 0 : 1,
      String(profile.mode || 'adaptive').slice(0, 40),
      JSON.stringify(profile.confirmedLimits || {}).slice(0, 16_000),
      JSON.stringify(profile.localUsage || {}).slice(0, 4_000),
      JSON.stringify(profile.adaptiveState || {}).slice(0, 4_000),
      Number.isFinite(profile.cooldownUntilMs) ? Math.floor(profile.cooldownUntilMs) : 0,
      String(profile.cooldownSource || 'unknown').slice(0, 24),
      profile.lastThrottle ? JSON.stringify(profile.lastThrottle).slice(0, 2_000) : null,
      String(profile.health || 'healthy').slice(0, 40),
      Number.isFinite(profile.lastObservedAtMs) ? Math.floor(profile.lastObservedAtMs) : 0,
      nowMs
    );
    return true;
  }

  listApiRateProfiles() {
    if (!this.db) return [];
    const parse = (value, fallback) => { try { return JSON.parse(value || ''); } catch { return fallback; } };
    return this.stmt('SELECT * FROM api_rate_profiles ORDER BY updated_at_ms DESC LIMIT 100').all().map(row => ({
      poolKey: row.pool_key,
      provider: row.provider,
      accountScope: row.account_scope,
      modelScope: row.model_scope,
      sharePoolAcrossModels: Boolean(row.share_pool_across_models),
      mode: row.mode,
      confirmedLimits: parse(row.confirmed_limits_json, {}),
      localUsage: parse(row.local_usage_json, {}),
      adaptiveState: parse(row.adaptive_state_json, {}),
      cooldownUntilMs: Number(row.cooldown_until_ms || 0),
      cooldownSource: row.cooldown_source || 'unknown',
      lastThrottle: row.last_throttle_json ? parse(row.last_throttle_json, null) : null,
      health: row.health,
      lastObservedAtMs: Number(row.last_observed_at_ms || 0),
      updatedAtMs: Number(row.updated_at_ms || 0)
    }));
  }

  createApiReservation({ id, poolKey, ownerPid, ownerInstance = null, taskId = null, priority = 'normal', estInputTokens = 0, estOutputTokens = 0, createdAtMs = Date.now(), expiresAtMs = Date.now() + 120_000 }) {
    if (!this.db || !id || !poolKey) return false;
    this.stmt(`
      INSERT OR REPLACE INTO api_rate_reservations(
        id, pool_key, owner_pid, owner_instance, task_id, priority, est_input_tokens, est_output_tokens, created_at_ms, expires_at_ms
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(
      String(id),
      String(poolKey).slice(0, 200),
      Math.floor(Number(ownerPid) || process.pid),
      ownerInstance ? String(ownerInstance).slice(0, 64) : null,
      taskId ? String(taskId).slice(0, 120) : null,
      String(priority || 'normal').slice(0, 24),
      Math.max(0, Math.floor(Number(estInputTokens) || 0)),
      Math.max(0, Math.floor(Number(estOutputTokens) || 0)),
      Math.floor(createdAtMs),
      Math.floor(expiresAtMs)
    );
    return true;
  }

  /**
   * Atomically check remaining capacity across one or more hierarchical pools and
   * insert all reservations inside a single SQLite BEGIN IMMEDIATE transaction.
   * Guarantees concurrent EMMA processes/instances cannot double-reserve the same slot.
   */
  tryAcquireApiReservationsAtomically({
    checks = [],
    ownerPid = process.pid,
    ownerInstance = null,
    taskId = null,
    priority = 'normal',
    nowMs = Date.now(),
    expiresAtMs = Date.now() + 120_000
  } = {}) {
    if (!this.db || !Array.isArray(checks) || checks.length === 0) {
      return { acquired: true, reservationIds: [] };
    }
    const ts = Math.floor(nowMs);
    const exp = Math.floor(expiresAtMs);
    const pidVal = Math.floor(Number(ownerPid) || process.pid);
    const instVal = ownerInstance ? String(ownerInstance).slice(0, 64) : null;
    const sortedChecks = [...checks].sort((a, b) => String(a.poolKey).localeCompare(String(b.poolKey)));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.stmt('DELETE FROM api_rate_reservations WHERE expires_at_ms<=?').run(ts);
      const countAllStmt = this.stmt(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(est_input_tokens), 0) AS in_tok, COALESCE(SUM(est_output_tokens), 0) AS out_tok FROM api_rate_reservations WHERE pool_key=? AND expires_at_ms>?'
      );
      const countOtherStmt = instVal
        ? this.stmt(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(est_input_tokens), 0) AS in_tok, COALESCE(SUM(est_output_tokens), 0) AS out_tok FROM api_rate_reservations WHERE pool_key=? AND expires_at_ms>? AND (owner_instance IS NULL OR owner_instance!=?)'
          )
        : this.stmt(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(est_input_tokens), 0) AS in_tok, COALESCE(SUM(est_output_tokens), 0) AS out_tok FROM api_rate_reservations WHERE pool_key=? AND expires_at_ms>? AND owner_pid!=?'
          );

      for (const chk of sortedChecks) {
        const key = String(chk.poolKey).slice(0, 200);
        const totalRow = countAllStmt.get(key, ts);
        const totalActive = Number(totalRow?.cnt || 0);
        const totalIn = Number(totalRow?.in_tok || 0);
        const totalOut = Number(totalRow?.out_tok || 0);
        const estIn = Math.max(0, Math.floor(Number(chk.estInputTokens) || 0));
        const estOut = Math.max(0, Math.floor(Number(chk.estOutputTokens) || 0));
        const estTotal = estIn + estOut;

        if (Number.isFinite(chk.effectiveConcurrency) && chk.effectiveConcurrency > 0 && totalActive >= chk.effectiveConcurrency) {
          const otherRow = instVal ? countOtherStmt.get(key, ts, instVal) : countOtherStmt.get(key, ts, pidVal);
          this.db.exec('ROLLBACK');
          return {
            acquired: false,
            blockedByPoolKey: key,
            reason: chk.concurrencyReason || 'concurrency_limit',
            waitMs: 50,
            otherActive: Number(otherRow?.cnt || 0)
          };
        }
        if (Number.isFinite(chk.remainingRpm) && (chk.remainingRpm - totalActive) <= 0) {
          this.db.exec('ROLLBACK');
          return {
            acquired: false,
            blockedByPoolKey: key,
            reason: chk.rpmReason || 'confirmed_rpm_exhausted',
            waitMs: Math.max(10, Math.floor(Number(chk.rpmWaitMs) || 1000))
          };
        }
        if (Number.isFinite(chk.remainingTpm) && (chk.remainingTpm - (totalIn + totalOut)) < estTotal) {
          this.db.exec('ROLLBACK');
          return {
            acquired: false,
            blockedByPoolKey: key,
            reason: chk.tpmReason || 'confirmed_tpm_exhausted',
            waitMs: Math.max(10, Math.floor(Number(chk.tpmWaitMs) || 1000))
          };
        }
      }

      const insertStmt = this.stmt(`
        INSERT INTO api_rate_reservations(
          id, pool_key, owner_pid, owner_instance, task_id, priority, est_input_tokens, est_output_tokens, created_at_ms, expires_at_ms
        ) VALUES(?,?,?,?,?,?,?,?,?,?)
      `);
      const reservationIds = [];
      for (const chk of sortedChecks) {
        const resId = String(chk.id);
        insertStmt.run(
          resId,
          String(chk.poolKey).slice(0, 200),
          pidVal,
          instVal,
          taskId ? String(taskId).slice(0, 120) : null,
          String(priority || 'normal').slice(0, 24),
          Math.max(0, Math.floor(Number(chk.estInputTokens) || 0)),
          Math.max(0, Math.floor(Number(chk.estOutputTokens) || 0)),
          ts,
          exp
        );
        reservationIds.push(resId);
      }
      this.db.exec('COMMIT');
      return { acquired: true, reservationIds };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  releaseApiReservation(id) {
    if (!this.db || !id) return false;
    return Boolean(this.stmt('DELETE FROM api_rate_reservations WHERE id=?').run(String(id)).changes);
  }

  releaseApiReservations(ids = []) {
    if (!this.db || !Array.isArray(ids) || ids.length === 0) return 0;
    const delStmt = this.stmt('DELETE FROM api_rate_reservations WHERE id=?');
    let count = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        if (id) count += Number(delStmt.run(String(id)).changes || 0);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    return count;
  }

  countActiveApiReservations(poolKey, { excludePid = null, excludeInstance = null, nowMs = Date.now() } = {}) {
    if (!this.db || !poolKey) return { activeCount: 0, reservedInputTokens: 0, reservedOutputTokens: 0 };
    const ts = Math.floor(nowMs);
    let row;
    if (excludeInstance) {
      row = this.stmt(`SELECT COUNT(*) AS cnt, COALESCE(SUM(est_input_tokens), 0) AS in_tok, COALESCE(SUM(est_output_tokens), 0) AS out_tok FROM api_rate_reservations WHERE pool_key=? AND expires_at_ms>? AND (owner_instance IS NULL OR owner_instance!=?)`).get(String(poolKey), ts, String(excludeInstance));
    } else if (excludePid != null) {
      row = this.stmt(`SELECT COUNT(*) AS cnt, COALESCE(SUM(est_input_tokens), 0) AS in_tok, COALESCE(SUM(est_output_tokens), 0) AS out_tok FROM api_rate_reservations WHERE pool_key=? AND expires_at_ms>? AND owner_pid!=?`).get(String(poolKey), ts, Math.floor(Number(excludePid)));
    } else {
      row = this.stmt(`SELECT COUNT(*) AS cnt, COALESCE(SUM(est_input_tokens), 0) AS in_tok, COALESCE(SUM(est_output_tokens), 0) AS out_tok FROM api_rate_reservations WHERE pool_key=? AND expires_at_ms>?`).get(String(poolKey), ts);
    }
    return {
      activeCount: Number(row?.cnt || 0),
      reservedInputTokens: Number(row?.in_tok || 0),
      reservedOutputTokens: Number(row?.out_tok || 0)
    };
  }

  recoverStaleApiReservations(nowMs = Date.now()) {
    if (!this.db) return 0;
    const deleted = this.stmt('DELETE FROM api_rate_reservations WHERE expires_at_ms<=?').run(Math.floor(nowMs)).changes;
    return Number(deleted || 0);
  }

  recordApiRateEvent(entry = {}) {
    if (!this.db || !entry?.poolKey) return false;
    const { poolKey, provider = 'unknown', action = 'event', reason = '', at = new Date().toISOString(), ...rest } = entry;
    this.stmt(`
      INSERT INTO api_rate_events(pool_key, provider, action, reason, details_json, created_at)
      VALUES(?,?,?,?,?,?)
    `).run(
      String(poolKey).slice(0, 200),
      String(provider).slice(0, 60),
      String(action).slice(0, 40),
      String(reason).slice(0, 120),
      JSON.stringify(rest).slice(0, 2_000),
      String(at)
    );
    // Keep table bounded (latest 500 events)
    this.stmt('DELETE FROM api_rate_events WHERE id NOT IN (SELECT id FROM api_rate_events ORDER BY id DESC LIMIT 500)').run();
    return true;
  }

  listApiRateEvents({ poolKey = null, limit = 30 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
    const parse = (value, fallback) => { try { return JSON.parse(value || ''); } catch { return fallback; } };
    const rows = poolKey
      ? this.stmt('SELECT * FROM api_rate_events WHERE pool_key=? ORDER BY id DESC LIMIT ?').all(String(poolKey), cap)
      : this.stmt('SELECT * FROM api_rate_events ORDER BY id DESC LIMIT ?').all(cap);
    return rows.map(row => ({
      id: row.id,
      poolKey: row.pool_key,
      provider: row.provider,
      action: row.action,
      reason: row.reason,
      details: parse(row.details_json, {}),
      createdAt: row.created_at
    }));
  }

  close() {
    this.#stmtCache.clear();
    this.#triggerCache = null;
    this.#convPruneCounters.clear();
    this.#changeListeners.clear();
    try { this.db?.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    try { this.db?.close(); } catch {}
    this.db = null;
  }
}
