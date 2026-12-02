import { mkdir, chmod } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './security.mjs';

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
      INSERT OR IGNORE INTO pairing_state(singleton,state,mode,updated_at,session_hint,last_error_code)
      VALUES (1,'unpaired','simulator',datetime('now'),'No session is paired.',NULL);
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

  setPairing({ state, mode = 'simulator', sessionHint = null, lastErrorCode = null }) {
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

  close() { this.db?.close(); }
}
