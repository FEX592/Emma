import { mkdir, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './security.mjs';

function searchTerms(query) {
  return [...new Set(String(query || '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) || [])]
    .filter(term => !['the','and','for','with','that','this','from','into','then','please','emma','about','what','when','where','how','can','could','would','should','have','has','was','are','you','your'].includes(term));
}
function relevance(text, terms) {
  if (!terms.length) return 0;
  const value = text.toLowerCase();
  return terms.reduce((score, term) => score + (value.includes(term) ? Math.min(5, 1 + term.length / 8) : 0), 0);
}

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
      CREATE INDEX IF NOT EXISTS agent_episodes_actor_completed ON agent_episodes(actor_id, completed_at DESC);
      INSERT OR IGNORE INTO pairing_state(singleton,state,mode,updated_at,session_hint,last_error_code)
      VALUES (1,'unpaired','baileys',datetime('now'),'No WhatsApp session is paired.',NULL);
    `);
    await chmod(this.dbPath, 0o600).catch(() => {});
    return this;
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
    const row = this.db.prepare(`SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,checkpoint_json AS checkpointJson,approved_plan_hash AS approvedPlanHash,result,error_code AS errorCode,created_at AS createdAt,updated_at AS updatedAt FROM tasks WHERE id=?`).get(id);
    if (!row) return null; row.checkpoint = row.checkpointJson ? JSON.parse(row.checkpointJson) : null; delete row.checkpointJson; return row;
  }

  listTasks(limit = 50) {
    return this.db.prepare(`SELECT id,conversation_id AS conversationId,actor_id AS actorId,actor_role AS actorRole,goal,status,result,error_code AS errorCode,created_at AS createdAt,updated_at AS updatedAt FROM tasks ORDER BY updated_at DESC LIMIT ?`).all(Math.max(1, Math.min(100, limit)));
  }

  updateTask(id, patch) {
    const fields = []; const values = [];
    const map = { status: 'status', checkpoint: 'checkpoint_json', approvedPlanHash: 'approved_plan_hash', result: 'result', errorCode: 'error_code' };
    for (const [key, column] of Object.entries(map)) if (Object.hasOwn(patch, key)) { fields.push(`${column}=?`); values.push(key === 'checkpoint' ? JSON.stringify(patch[key]) : patch[key]); }
    if (!fields.length) return this.getTask(id); fields.push('updated_at=?'); values.push(new Date().toISOString()); values.push(id);
    this.db.prepare(`UPDATE tasks SET ${fields.join(',')} WHERE id=?`).run(...values); return this.getTask(id);
  }

  completeTask(id, result, status = 'final') { return this.updateTask(id, { status: 'completed', result: String(result), errorCode: null }); }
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

  saveMemory(actorId, key, content) {
    this.db.prepare(`INSERT INTO agent_memory(actor_id,memory_key,content,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(actor_id,memory_key) DO UPDATE SET content=excluded.content,updated_at=excluded.updated_at`)
      .run(String(actorId).slice(0, 160), String(key).trim().slice(0, 80), redact(content), new Date().toISOString());
  }

  searchMemory(actorId, query = '') {
    const rows = this.db.prepare('SELECT memory_key AS key,content,updated_at AS updatedAt FROM agent_memory WHERE actor_id=?').all(String(actorId).slice(0, 160));
    const terms = searchTerms(query);
    return rows.map(row => ({ row, score: relevance(`${row.key} ${row.content}`, terms), time: Date.parse(row.updatedAt) || 0 }))
      .filter(item => !terms.length || item.score > 0).sort((a, b) => b.score - a.score || b.time - a.time)
      .slice(0, 20).map(item => item.row);
  }

  recordEpisode({ actorId, taskId, goal, outcome }) {
    this.db.prepare(`INSERT INTO agent_episodes(id,actor_id,task_id,goal,outcome,completed_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET actor_id=excluded.actor_id,goal=excluded.goal,outcome=excluded.outcome,completed_at=excluded.completed_at`)
      .run(crypto.randomUUID(), String(actorId).slice(0, 160), taskId, redact(goal), redact(outcome), new Date().toISOString());
  }

  searchEpisodes(actorId, query = '', limit = 8) {
    const rows = this.db.prepare('SELECT task_id AS taskId,goal,outcome,completed_at AS completedAt FROM agent_episodes WHERE actor_id=?')
      .all(String(actorId).slice(0, 160));
    const terms = searchTerms(query);
    return rows.map(row => ({ row, score: relevance(`${row.goal} ${row.outcome}`, terms), time: Date.parse(row.completedAt) || 0 }))
      .filter(item => !terms.length || item.score > 0).sort((a, b) => b.score - a.score || b.time - a.time)
      .slice(0, Math.max(1, Math.min(20, limit))).map(item => item.row);
  }

  deleteMemory(actorId, key) {
    return this.db.prepare('DELETE FROM agent_memory WHERE actor_id=? AND memory_key=?').run(String(actorId).slice(0, 160), String(key).trim().slice(0, 80)).changes > 0;
  }

  close() { this.db?.close(); }
}
