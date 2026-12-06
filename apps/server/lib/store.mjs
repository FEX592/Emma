import { mkdir, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './security.mjs';

const STOP_WORDS = new Set(['the','and','for','with','that','this','from','into','then','please','emma','about','what','when','where','how','can','could','would','should','have','has','was','are','you','your','why','did','does','not','but','all','any','get','got','just','also']);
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
function relevance(text, terms) {
  if (!terms.length) return 0;
  const value = text.toLowerCase();
  return terms.reduce((score, term) => score + (value.includes(term) ? Math.min(5, 1 + term.length / 8) : 0), 0);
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
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
  }

  async open() {
    await mkdir(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');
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
      CREATE TABLE IF NOT EXISTS agent_memory (
        actor_id TEXT NOT NULL,
        memory_key TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL,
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
      use_count: 'INTEGER NOT NULL DEFAULT 0'
    });
    this.db.exec("UPDATE agent_memory SET created_at = updated_at WHERE created_at IS NULL");
    this.ensureColumns('tasks', { result_type: "TEXT DEFAULT 'final'" });
    this.ensureColumns('agent_episodes', { status: "TEXT NOT NULL DEFAULT 'completed'", error_code: 'TEXT', conversation_id: 'TEXT' });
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
      CREATE INDEX IF NOT EXISTS agent_memory_actor_kind ON agent_memory(actor_id, kind);
      CREATE INDEX IF NOT EXISTS agent_episodes_conv_completed ON agent_episodes(conversation_id, completed_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_conversation_created ON tasks(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS task_traces_task_created ON task_traces(task_id, created_at);
      CREATE INDEX IF NOT EXISTS chat_reading_priorities_rank ON chat_reading_priorities(priority, unread_count DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS inbound_media_conv_created ON inbound_media(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS inbound_media_msg_id ON inbound_media(message_id);
      CREATE INDEX IF NOT EXISTS whatsapp_events_created ON whatsapp_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS whatsapp_events_conv_created ON whatsapp_events(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS whatsapp_events_type_created ON whatsapp_events(event_type, created_at DESC);
    `);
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
    this.db.exec('CREATE INDEX IF NOT EXISTS whatsapp_events_dir_created ON whatsapp_events(direction, created_at DESC);');
  }

  getSetting(key) {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? JSON.parse(row.value_json) : undefined;
  }

  setSetting(key, value) {
    this.db.prepare(`INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  getSettings() {
    return Object.fromEntries(this.db.prepare('SELECT key,value_json FROM settings ORDER BY key').all()
      .map(row => [row.key, JSON.parse(row.value_json)]));
  }

  getPairing() {
    return this.db.prepare('SELECT state,mode,updated_at AS updatedAt,session_hint AS sessionHint,last_error_code AS lastErrorCode FROM pairing_state WHERE singleton=1').get();
  }

  setPairing({ state, mode = 'baileys', sessionHint = null, lastErrorCode = null }) {
    this.db.prepare(`UPDATE pairing_state SET state=?,mode=?,updated_at=?,session_hint=?,last_error_code=? WHERE singleton=1`)
      .run(state, mode, new Date().toISOString(), sessionHint ? redact(sessionHint) : null, lastErrorCode);
  }

  diagnostic({ level = 'info', code, summary, correlationId = null, details = {} }) {
    const id = crypto.randomUUID();
    const safeDetails = Object.fromEntries(Object.entries(details).map(([k, v]) => [redact(k), redact(v)]));
    this.db.prepare(`INSERT INTO diagnostics(id,created_at,level,code,summary,correlation_id,details_json) VALUES(?,?,?,?,?,?,?)`)
      .run(id, new Date().toISOString(), level, redact(code), redact(summary), correlationId, JSON.stringify(safeDetails));
    this.db.prepare(`DELETE FROM diagnostics WHERE id NOT IN (SELECT id FROM diagnostics ORDER BY created_at DESC LIMIT 300)`).run();
    return id;
  }

  listDiagnostics(limit = 100) {
    return this.db.prepare('SELECT id,created_at AS createdAt,level,code,summary,correlation_id AS correlationId,details_json AS detailsJson FROM diagnostics ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(300, limit))).map(row => ({ ...row, details: JSON.parse(row.detailsJson), detailsJson: undefined }));
  }

  audit({ action, outcome = 'success', correlationId = null, details = {} }) {
    this.db.prepare(`INSERT INTO audit_events(id,created_at,action,outcome,correlation_id,details_json) VALUES(?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), new Date().toISOString(), redact(action), redact(outcome), correlationId,
        JSON.stringify(Object.fromEntries(Object.entries(details).map(([k, v]) => [redact(k), redact(v)]))));
  }

  createTask({ goal, actorId, actorRole, conversationId }) {
    const id = crypto.randomUUID(); const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO tasks(id,conversation_id,actor_id,actor_role,goal,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(id, conversationId, actorId, actorRole, goal, 'queued', now, now);
    this.audit({ action: 'agent.task.create', correlationId: id, details: { actorId, actorRole, goalLength: goal.length } });
    return this.getTask(id);
  }

  getTask(id) {
    const row = this.db.prepare(`SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,checkpoint_json AS checkpointJson,approved_plan_hash AS approvedPlanHash,result,result_type AS resultType,error_code AS errorCode,created_at AS createdAt,updated_at AS updatedAt FROM tasks WHERE id=?`).get(id);
    if (!row) return null; row.checkpoint = row.checkpointJson ? JSON.parse(row.checkpointJson) : null; delete row.checkpointJson; return row;
  }

  listTasks(limit = 50) {
    return this.db.prepare(`SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,result,result_type AS resultType,error_code AS errorCode,created_at AS createdAt,updated_at AS updatedAt FROM tasks ORDER BY updated_at DESC LIMIT ?`).all(Math.max(1, Math.min(100, limit)));
  }

  createScheduledTask({ ownerActorId, conversationId, goal, cronExpression = null, timezone = 'UTC', nextRunAt }) {
    const id = crypto.randomUUID(); const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO scheduled_tasks(id,owner_actor_id,conversation_id,goal,cron_expression,timezone,next_run_at,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'active',?,?)`).run(id, ownerActorId, conversationId, goal, cronExpression, timezone, nextRunAt, now, now);
    this.audit({ action: 'agent.schedule.create', correlationId: id, details: { ownerActorId, conversationId, goalLength: goal.length, recurring: Boolean(cronExpression) } });
    return this.getScheduledTask(id, ownerActorId);
  }

  getScheduledTask(id, ownerActorId) {
    const row = this.db.prepare(`SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt,status,last_run_at AS lastRunAt,last_task_id AS lastTaskId,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt FROM scheduled_tasks WHERE id=? AND owner_actor_id=?`).get(id, ownerActorId);
    return row || null;
  }

  listScheduledTasks(ownerActorId, limit = 50) {
    return this.db.prepare(`SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt,status,last_run_at AS lastRunAt,last_task_id AS lastTaskId,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt FROM scheduled_tasks WHERE owner_actor_id=? ORDER BY next_run_at LIMIT ?`).all(ownerActorId, Math.max(1, Math.min(100, limit)));
  }

  updateScheduledTask(id, ownerActorId, patch = {}) {
    const map = { status: 'status', nextRunAt: 'next_run_at', lastRunAt: 'last_run_at', lastTaskId: 'last_task_id', lastError: 'last_error' };
    const fields = []; const values = [];
    for (const [key, column] of Object.entries(map)) if (Object.hasOwn(patch, key)) { fields.push(`${column}=?`); values.push(patch[key]); }
    if (!fields.length) return this.getScheduledTask(id, ownerActorId);
    fields.push('updated_at=?'); values.push(new Date().toISOString(), id, ownerActorId);
    this.db.prepare(`UPDATE scheduled_tasks SET ${fields.join(',')} WHERE id=? AND owner_actor_id=?`).run(...values);
    return this.getScheduledTask(id, ownerActorId);
  }

  claimDueScheduledTasks(now = new Date().toISOString(), limit = 10) {
    const due = this.db.prepare(`SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt FROM scheduled_tasks WHERE status='active' AND next_run_at<=? ORDER BY next_run_at LIMIT ?`).all(now, Math.max(1, Math.min(50, limit)));
    const claim = this.db.prepare(`UPDATE scheduled_tasks SET status='running',updated_at=? WHERE id=? AND status='active' AND next_run_at<=?`);
    return due.filter(row => claim.run(now, row.id, now).changes === 1);
  }

  listRunningScheduledTasks() {
    return this.db.prepare(`SELECT id,owner_actor_id AS ownerActorId,cron_expression AS cronExpression,timezone,next_run_at AS nextRunAt FROM scheduled_tasks WHERE status='running'`).all();
  }

  recoverScheduledTask(id, ownerActorId, { status, nextRunAt = null, error = 'EMMA restarted during the previous scheduled run; the occurrence was skipped to avoid duplicate actions.' }) {
    this.db.prepare(`UPDATE scheduled_tasks SET status=?,next_run_at=COALESCE(?,next_run_at),last_error=?,updated_at=? WHERE id=? AND owner_actor_id=? AND status='running'`)
      .run(status, nextRunAt, error, new Date().toISOString(), id, ownerActorId);
    return this.getScheduledTask(id, ownerActorId);
  }

  finishScheduledTask(id, ownerActorId, { status, nextRunAt = null, taskId = null, error = null, ranAt = new Date().toISOString() }) {
    this.db.prepare(`UPDATE scheduled_tasks SET status=?,next_run_at=COALESCE(?,next_run_at),last_run_at=?,last_task_id=?,last_error=?,updated_at=? WHERE id=? AND owner_actor_id=? AND status='running'`)
      .run(status, nextRunAt, ranAt, taskId, error ? String(error).slice(0, 500) : null, new Date().toISOString(), id, ownerActorId);
    return this.getScheduledTask(id, ownerActorId);
  }

  updateTask(id, patch) {
    const fields = []; const values = [];
    const map = { status: 'status', checkpoint: 'checkpoint_json', approvedPlanHash: 'approved_plan_hash', result: 'result', resultType: 'result_type', errorCode: 'error_code' };
    for (const [key, column] of Object.entries(map)) if (Object.hasOwn(patch, key)) { fields.push(`${column}=?`); values.push(key === 'checkpoint' ? JSON.stringify(patch[key]) : patch[key]); }
    if (!fields.length) return this.getTask(id); fields.push('updated_at=?'); values.push(new Date().toISOString()); values.push(id);
    this.db.prepare(`UPDATE tasks SET ${fields.join(',')} WHERE id=?`).run(...values); return this.getTask(id);
  }

  completeTask(id, result, resultType = 'final') { return this.updateTask(id, { status: 'completed', result: String(result), resultType, errorCode: null }); }
  failTask(id, error) {
    const task = this.updateTask(id, { status: 'failed', errorCode: error.code || 'TASK_FAILED', result: null });
    // Keep the human-readable cause and structured facts (status, endpoint, model...) for diagnostics; values are redacted by addTaskTrace.
    this.addTaskTrace({ taskId: id, event: 'task.failed', details: { code: error.code || 'TASK_FAILED', message: error.message || '', ...(error.details || {}) } });
    return task;
  }

  getTaskFailure(id) {
    const row = this.db.prepare(`SELECT details_json AS detailsJson FROM task_traces WHERE task_id=? AND event='task.failed' ORDER BY created_at DESC LIMIT 1`).get(id);
    if (!row) return null;
    const { code, message, ...details } = JSON.parse(row.detailsJson);
    return { code, message, details };
  }

  addTaskMessage({ taskId, role, content }) { this.db.prepare(`INSERT INTO task_messages(id,task_id,role,content,created_at) VALUES(?,?,?,?,?)`).run(crypto.randomUUID(), taskId, role, String(content), new Date().toISOString()); }
  listTaskMessages(taskId) { return this.db.prepare(`SELECT role,content,created_at AS createdAt FROM task_messages WHERE task_id=? ORDER BY created_at ASC LIMIT 100`).all(taskId); }
  addTaskTrace({ taskId, stepId = null, event, details = {} }) { this.db.prepare(`INSERT INTO task_traces(id,task_id,step_id,event,details_json,created_at) VALUES(?,?,?,?,?,?)`).run(crypto.randomUUID(), taskId, stepId, event, JSON.stringify(Object.fromEntries(Object.entries(details).map(([k, v]) => [redact(k), redact(v)]))), new Date().toISOString()); }
  listTaskTraces(taskId) { return this.db.prepare(`SELECT id,step_id AS stepId,event,details_json AS detailsJson,created_at AS createdAt FROM task_traces WHERE task_id=? ORDER BY created_at ASC LIMIT 200`).all(taskId).map(row => ({ ...row, details: JSON.parse(row.detailsJson), detailsJson: undefined })); }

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

  saveMemory(actorId, key, content, { kind = 'fact', importance = 3, pinned = false, source = 'agent', scope = 'actor', conversationId = null } = {}) {
    const targetActor = this.resolveMemoryTarget(actorId, { scope, conversationId });
    const cleanKey = String(key).trim().slice(0, 80); const text = redact(content);
    const safeKind = MEMORY_KINDS.includes(kind) ? kind : 'fact';
    const safeImportance = Math.max(1, Math.min(5, Number.isInteger(importance) ? importance : 3));
    const now = new Date().toISOString();
    // Same fact under a different key in the same scope: update that record instead of storing a near-duplicate.
    const duplicate = this.db.prepare('SELECT memory_key AS key FROM agent_memory WHERE actor_id=? AND memory_key<>?').all(targetActor, cleanKey)
      .find(row => normalizeText(this.db.prepare('SELECT content FROM agent_memory WHERE actor_id=? AND memory_key=?').get(targetActor, row.key)?.content) === normalizeText(text));
    const targetKey = duplicate?.key || cleanKey;
    this.db.prepare(`INSERT INTO agent_memory(actor_id,memory_key,content,updated_at,kind,importance,pinned,source,created_at) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(actor_id,memory_key) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at,kind=excluded.kind,importance=excluded.importance,pinned=excluded.pinned,source=excluded.source`)
      .run(targetActor, targetKey, text, now, safeKind, safeImportance, pinned ? 1 : 0, source, now);
    const pruned = this.pruneMemories(targetActor);
    const resolvedScope = targetActor === GLOBAL_ACTOR ? 'global' : targetActor.startsWith('chat:') ? 'chat' : 'actor';
    return { key: targetKey, scope: resolvedScope, merged: Boolean(duplicate), pruned, kind: safeKind, importance: safeImportance, pinned: Boolean(pinned) };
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

  memoryRows(actorId, conversationId = null, { scope = null } = {}) {
    const actor = String(actorId || 'local-owner').slice(0, 160);
    const chatActor = conversationId ? `chat:${String(conversationId).slice(0, 150)}` : null;
    const columns = 'SELECT actor_id AS actorId,memory_key AS key,content,kind,importance,pinned,source,updated_at AS updatedAt,last_used_at AS lastUsedAt,use_count AS useCount FROM agent_memory WHERE actor_id=?';
    let rows;
    if (scope === 'chat') rows = chatActor ? this.db.prepare(columns).all(chatActor) : [];
    else if (scope === 'actor') rows = this.db.prepare(columns).all(actor);
    else if (scope === 'global') rows = this.db.prepare(columns).all(GLOBAL_ACTOR);
    else rows = this.db.prepare(`${columns.slice(0, columns.lastIndexOf(' WHERE'))} WHERE actor_id IN (?,?)`).all(actor, GLOBAL_ACTOR);
    return rows.map(row => ({
      ...row,
      pinned: Boolean(row.pinned),
      scope: row.actorId === GLOBAL_ACTOR ? 'global' : row.actorId.startsWith('chat:') ? 'chat' : 'actor'
    }));
  }

  // Standing preferences, rules, pinned items and important lessons: injected into every task whether or not the words overlap the request.
  coreMemories(actorId, limit = 16, conversationId = null) {
    return this.memoryRows(actorId, conversationId)
      .filter(row => row.pinned || row.kind === 'preference' || row.kind === 'rule' || (row.kind === 'lesson' && row.importance >= 4))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .slice(0, limit);
  }

  searchMemory(actorId, query = '', { limit = 20, kind = null, touch = false, conversationId = null, scope = null, about = null, linkOwnerActorId = null } = {}) {
    if (about) {
      const label = normalizeText(about);
      if (!label || !String(query || '').trim()) return [];
      const link = this.listMemoryPersonLinks(linkOwnerActorId || actorId, conversationId).find(item => normalizeText(item.label) === label);
      if (!link) return [];
      return this.searchMemory(link.personActorId, query, { limit: Math.min(8, limit), kind, touch, scope: 'actor' });
    }
    const terms = searchTerms(query);
    const ranked = this.memoryRows(actorId, conversationId, { scope })
      .filter(row => (!kind || row.kind === kind))
      .map(row => {
        const match = relevance(`${row.key} ${row.content} ${row.kind}`, terms);
        const scopeBoost = row.scope === 'chat' ? 0.5 : row.scope === 'global' ? 0.25 : 0;
        const weight = row.importance * 0.4 + (row.pinned ? 3 : 0) + recencyBonus(row.updatedAt) + Math.min(1, row.useCount / 10) + scopeBoost;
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

  // Memory the task should start with: standing core memories first (global + actor only), then relevant actor/global memories, bounded stably.
  memoryContext(actorIdOrOpts, maybeGoal = '') {
    const opts = actorIdOrOpts && typeof actorIdOrOpts === 'object'
      ? actorIdOrOpts
      : { actorId: actorIdOrOpts, goal: maybeGoal, conversationId: null };
    const { actorId, conversationId = null, goal = '', maxChars = 8000 } = opts;
    const core = this.coreMemories(actorId, 16, conversationId);
    const seen = new Set(core.map(row => `${row.actorId}:${row.key}`));
    const relevant = this.searchMemory(actorId, goal, { limit: 16, conversationId }).filter(row => !seen.has(`${row.actorId}:${row.key}`));
    const selected = [];
    let usedChars = 0;
    for (const row of [...core, ...relevant]) {
      const size = String(row.key).length + String(row.content).length + 40;
      if (selected.length > 0 && usedChars + size > maxChars) continue;
      selected.push(row);
      usedChars += size;
    }
    this.touchMemories(selected);
    return selected.map(({ key, content, kind, importance, pinned, scope, updatedAt }) => ({ key, content, kind, importance, pinned, scope, updatedAt }));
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
    if (actorIdOrOpts && typeof actorIdOrOpts === 'object') {
      actorId = actorIdOrOpts.actorId;
      query = actorIdOrOpts.query ?? '';
      limit = actorIdOrOpts.limit ?? 8;
      conversationId = actorIdOrOpts.conversationId ?? null;
      scope = actorIdOrOpts.scope ?? 'actor';
    }
    const actor = String(actorId || '').slice(0, 160);
    // A chat scope must be requested explicitly in object form; retain the
    // legacy positional fourth argument as an explicit shared-chat request.
    const shared = Boolean(conversationId && (scope === 'chat' || (scope === null && arguments.length >= 4)));
    const rows = shared
      ? this.db.prepare('SELECT task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,outcome,completed_at AS completedAt,status,error_code AS errorCode FROM agent_episodes WHERE conversation_id=?')
          .all(String(conversationId).slice(0, 200))
      : this.db.prepare('SELECT task_id AS taskId,actor_id AS actorId,conversation_id AS conversationId,goal,outcome,completed_at AS completedAt,status,error_code AS errorCode FROM agent_episodes WHERE actor_id=?')
          .all(actor);
    const terms = searchTerms(query);
    return rows.map(row => ({ row, score: relevance(`${row.goal} ${row.outcome}`, terms) + (shared && row.conversationId === conversationId ? 0.5 : 0), time: Date.parse(row.completedAt) || 0 }))
      .filter(item => !terms.length || item.score > 0).sort((a, b) => b.score - a.score || b.time - a.time)
      .slice(0, Math.max(1, Math.min(20, limit))).map(({ row }) => {
        const traces = this.listTaskTraces(row.taskId);
        const successfulTools = [...new Set(traces.filter(trace => trace.event === 'tool.result' && trace.details?.tool).map(trace => String(trace.details.tool).slice(0, 80)))].slice(0, 12);
        const failedTools = [...new Map(traces.filter(trace => trace.event === 'tool.error' && trace.details?.tool).map(trace => [String(trace.details.tool).slice(0, 80), String(trace.details.code || 'TOOL_ERROR').slice(0, 80)])).entries()]
          .slice(0, 12).map(([tool, code]) => ({ tool, code }));
        const plannedTools = [...new Set(traces.filter(trace => trace.event === 'agent.plan_set').flatMap(trace => Array.isArray(trace.details?.steps) ? trace.details.steps : []).map(step => String(step?.tool || '').slice(0, 80)).filter(Boolean))].slice(0, 12);
        return { ...row, learning: { successfulTools, failedTools, plannedTools } };
      });
  }

  addConversationMessage({ conversationId, senderId, senderName = null, senderRole = 'user', role = 'user', content, messageType = 'text', metadata = null, attachments = [], messageId = null }) {
    if (!conversationId || typeof content !== 'string' || !content.trim()) return null;
    const id = crypto.randomUUID();
    const conv = String(conversationId).slice(0, 200);
    const safeType = String(messageType || 'text').slice(0, 40);
    const safeMetadata = metadata && typeof metadata === 'object' ? JSON.stringify(redactMetadata({ ...metadata, attachments })) : (attachments?.length ? JSON.stringify(redactMetadata({ attachments })) : null);
    this.db.prepare(`INSERT INTO conversation_messages(id,conversation_id,sender_id,sender_name,sender_role,role,content,message_type,metadata_json,message_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, conv, String(senderId || 'unknown').slice(0, 160), senderName ? redact(String(senderName).slice(0, 80)) : null, String(senderRole || 'user').slice(0, 40), String(role || 'user').slice(0, 20), redact(content).slice(0, 2000), safeType, safeMetadata, messageId ? String(messageId).slice(0, 120) : null, new Date().toISOString());
    this.db.prepare(`DELETE FROM conversation_messages WHERE conversation_id=? AND id NOT IN (SELECT id FROM conversation_messages WHERE conversation_id=? ORDER BY created_at DESC LIMIT 250)`).run(conv, conv);
    return id;
  }

  claimInboundMessage({ conversationId, messageId, staleAfterMs = 5 * 60_000, maxAttempts = 3 }) {
    if (!conversationId || !messageId) return { claimed: true, status: 'untracked' };
    const conv = String(conversationId).slice(0, 200);
    const msg = String(messageId).slice(0, 120);
    const now = new Date().toISOString();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO inbound_messages(conversation_id,message_id,status,attempts,created_at,updated_at) VALUES(?,?,?,?,?,?)`)
      .run(conv, msg, 'processing', 1, now, now);
    const row = this.db.prepare('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,task_id AS taskId,updated_at AS updatedAt FROM inbound_messages WHERE conversation_id=? AND message_id=?')
      .get(conv, msg);
    if (!row) return { claimed: false };
    const staleProcessing = row.status === 'processing' && (Date.now() - (Date.parse(row.updatedAt) || 0)) >= Math.max(30_000, staleAfterMs);
    if (insert.changes !== 1 && (row.status === 'retryable' || staleProcessing) && Number(row.attempts || 0) < maxAttempts) {
      this.db.prepare('UPDATE inbound_messages SET status=?,attempts=attempts+1,updated_at=? WHERE conversation_id=? AND message_id=?')
        .run('processing', now, conv, msg);
        return { claimed: true, ...this.db.prepare('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,task_id AS taskId,updated_at AS updatedAt FROM inbound_messages WHERE conversation_id=? AND message_id=?').get(conv, msg) };
    }
    if (insert.changes !== 1) return { claimed: false, ...row };
    return { claimed: true, ...row };
  }

  getInboundMessage(conversationId, messageId) {
    if (!conversationId || !messageId) return null;
    return this.db.prepare('SELECT conversation_id AS conversationId,message_id AS messageId,status,attempts,task_id AS taskId,last_error AS lastError,created_at AS createdAt,updated_at AS updatedAt FROM inbound_messages WHERE conversation_id=? AND message_id=?')
      .get(String(conversationId).slice(0, 200), String(messageId).slice(0, 120)) || null;
  }

  updateInboundMessage({ conversationId, messageId, status, taskId = null, error = null }) {
    if (!conversationId || !messageId) return null;
    const valid = new Set(['processing', 'task_created', 'completed', 'ignored', 'retryable', 'needs_attention']);
    const next = valid.has(status) ? status : 'retryable';
    return this.db.prepare(`UPDATE inbound_messages SET status=?,task_id=COALESCE(?,task_id),last_error=?,updated_at=? WHERE conversation_id=? AND message_id=?`)
      .run(next, taskId, error ? redact(String(error).slice(0, 300)) : null, new Date().toISOString(), String(conversationId).slice(0, 200), String(messageId).slice(0, 120));
  }

  claimOutbound({ dedupeKey, conversationId, inboundMessageId = null, taskId = null, kind = 'reply' }) {
    if (!dedupeKey || !conversationId) return { claimed: true, status: 'untracked' };
    const key = String(dedupeKey).slice(0, 300);
    const now = new Date().toISOString();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO outbound_messages(dedupe_key,conversation_id,inbound_message_id,task_id,kind,status,attempts,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(key, String(conversationId).slice(0, 200), inboundMessageId ? String(inboundMessageId).slice(0, 120) : null, taskId ? String(taskId).slice(0, 120) : null, String(kind).slice(0, 40), 'delivering', 1, now, now);
    let row = this.db.prepare('SELECT dedupe_key AS dedupeKey,status,attempts,sent_message_id AS sentMessageId FROM outbound_messages WHERE dedupe_key=?').get(key);
    if (insert.changes !== 1 && row?.status === 'retryable' && Number(row.attempts || 0) < 3) {
      this.db.prepare('UPDATE outbound_messages SET status=?,attempts=attempts+1,updated_at=? WHERE dedupe_key=?').run('delivering', now, key);
      row = this.db.prepare('SELECT dedupe_key AS dedupeKey,status,attempts,sent_message_id AS sentMessageId FROM outbound_messages WHERE dedupe_key=?').get(key);
      return { claimed: true, ...row };
    }
    return { claimed: Boolean(row && insert.changes === 1), ...row };
  }

  finishOutbound({ dedupeKey, status = 'sent', sentMessageId = null, error = null }) {
    if (!dedupeKey) return null;
    const next = status === 'sent' ? 'sent' : 'retryable';
    return this.db.prepare('UPDATE outbound_messages SET status=?,sent_message_id=COALESCE(?,sent_message_id),last_error=?,updated_at=? WHERE dedupe_key=?')
      .run(next, sentMessageId ? String(sentMessageId).slice(0, 120) : null, error ? redact(String(error).slice(0, 300)) : null, new Date().toISOString(), String(dedupeKey).slice(0, 300));
  }

  listConversationMessages(conversationId, { limit = 20, maxChars = 6000 } = {}) {
    if (!conversationId) return [];
    const rows = this.db.prepare(`SELECT sender_id AS senderId,sender_name AS senderName,sender_role AS senderRole,role,content,message_type AS messageType,metadata_json AS metadataJson,message_id AS messageId,created_at AS createdAt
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
    const row = (conv ? this.db.prepare(sql).get(conv, idStr) : this.db.prepare(sql).get(idStr)) || null;
    if (row) { row.metadata = row.metadataJson ? JSON.parse(row.metadataJson) : null; delete row.metadataJson; }
    return row;
  }

  isAssistantMessage(conversationId, messageId) {
    const row = this.getConversationMessageById(conversationId, messageId);
    return Boolean(row && (row.role === 'assistant' || row.senderId === 'emma'));
  }

  getChatPriority(chatId) {
    if (!chatId) return { chatId: '', priority: 'normal', reason: null, unreadCount: 0, lastMessageAt: null, lastReadAt: null, updatedAt: null };
    const row = this.db.prepare(`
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
    this.db.prepare(`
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

  taskDiagnosis(refOrId, traceLimit = 40) {
    const id = this.findTask(refOrId); if (!id) return null;
    const task = this.getTask(id);
    const traces = this.listTaskTraces(id).slice(-traceLimit).map(trace => ({ event: trace.event, at: trace.createdAt, details: JSON.stringify(trace.details).slice(0, 500) }));
    return { ref: id.slice(0, 8), goal: task.goal, status: task.status, errorCode: task.errorCode, failure: this.getTaskFailure(id), result: task.result ? String(task.result).slice(0, 500) : null, traces };
  }

  // Tasks left queued/running by a crash cannot resume safely in-place. Return claims with no completed tool action to redelivery; quarantine possibly side-effecting tasks instead.
  sweepStuckTasks() {
    const stuck = this.db.prepare(`SELECT id FROM tasks WHERE status IN ('queued','running')`).all();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id } of stuck) {
        const mayHaveSideEffects = Boolean(this.db.prepare("SELECT 1 FROM task_traces WHERE task_id=? AND event='tool.result' LIMIT 1").get(id));
        const reason = mayHaveSideEffects
          ? 'Interrupted after a tool completed; preserved for review to prevent repeating possible side effects.'
          : 'Interrupted before any tool completed; safe to retry from the original inbound event.';
        this.failTask(id, Object.assign(new Error('EMMA restarted or crashed before this task finished.'), { code: 'TASK_INTERRUPTED', details: { recovery: mayHaveSideEffects ? 'needs_attention' : 'retryable' } }));
        this.db.prepare("UPDATE inbound_messages SET status=?,last_error=?,updated_at=? WHERE task_id=? AND status IN ('processing','task_created')")
          .run(mayHaveSideEffects ? 'needs_attention' : 'retryable', reason, new Date().toISOString(), id);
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

  close() {
    try { this.db?.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    try { this.db?.close(); } catch {}
    this.db = null;
  }
}
