// Local SQLite store (Node's built-in node:sqlite, no extra dependency).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });
try { fs.chmodSync(config.dataDir, 0o711); } catch { /* best effort */ }
// The database holds encrypted PATs and token hashes. Keep it root-only; workers only need to traverse /data.
process.umask(0o077);
const dbPath = path.join(config.dataDir, 'coder.db');
export const db = new DatabaseSync(dbPath);
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.chmodSync(dbPath + suffix, 0o600); } catch { /* not created yet */ }
}

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  model TEXT,
  variant TEXT,
  healthy INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_seen TEXT,
  created TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created TEXT NOT NULL,
  last_used TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  secret TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS token_credentials (
  token_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  PRIMARY KEY (token_id, credential_id)
);

CREATE TABLE IF NOT EXISTS profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern TEXT NOT NULL UNIQUE,
  base_branch TEXT NOT NULL DEFAULT 'main',
  setup TEXT NOT NULL DEFAULT '[]',
  checks TEXT NOT NULL DEFAULT '[]',
  created TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  token_id TEXT,
  credential_id TEXT,
  repo TEXT NOT NULL,
  provider TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  checks TEXT NOT NULL DEFAULT '[]',
  setup TEXT NOT NULL DEFAULT '[]',
  files TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',
  machine_id INTEGER,
  model TEXT,
  run_id TEXT,
  branch TEXT,
  pr_url TEXT,
  reason TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks (status, created_at);
CREATE INDEX IF NOT EXISTS tasks_token ON tasks (token_id);

CREATE TABLE IF NOT EXISTS steps (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  t TEXT,
  kind TEXT,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS steps_task ON steps (task_id, seq);

CREATE TABLE IF NOT EXISTS changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  at INTEGER NOT NULL,
  what TEXT NOT NULL,
  old TEXT,
  new TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  created INTEGER NOT NULL
);
`);

const stmt = sql => db.prepare(sql);

export const q = {
  // machines
  machines: stmt('SELECT * FROM machines ORDER BY id'),
  machine: stmt('SELECT * FROM machines WHERE id = ?'),
  insertMachine: stmt('INSERT INTO machines (name, base_url, enabled, created) VALUES (?, ?, ?, ?)'),
  updateMachine: stmt(`UPDATE machines SET name = ?, base_url = ?, enabled = ?, model = ?, variant = ?, healthy = ?,
    last_error = ?, last_seen = ? WHERE id = ?`),
  machineHealth: stmt('UPDATE machines SET healthy = ?, last_error = ?, last_seen = ? WHERE id = ?'),
  machineVariant: stmt('UPDATE machines SET variant = ? WHERE id = ?'),
  machineModel: stmt('UPDATE machines SET model = ?, variant = ? WHERE id = ?'),
  deleteMachine: stmt('DELETE FROM machines WHERE id = ?'),

  // ai tokens
  tokens: stmt('SELECT * FROM ai_tokens ORDER BY created DESC'),
  token: stmt('SELECT * FROM ai_tokens WHERE id = ?'),
  tokenByHash: stmt('SELECT * FROM ai_tokens WHERE hash = ? AND revoked = 0'),
  insertToken: stmt('INSERT INTO ai_tokens (id, name, hash, prefix, created) VALUES (?, ?, ?, ?, ?)'),
  touchToken: stmt('UPDATE ai_tokens SET last_used = ? WHERE id = ?'),
  revokeToken: stmt('UPDATE ai_tokens SET revoked = 1 WHERE id = ?'),
  deleteToken: stmt('DELETE FROM ai_tokens WHERE id = ?'),
  tokenCreds: stmt(`SELECT c.* FROM credentials c JOIN token_credentials tc ON tc.credential_id = c.id
    WHERE tc.token_id = ? ORDER BY c.created`),
  tokenCredIds: stmt('SELECT credential_id FROM token_credentials WHERE token_id = ?'),
  clearTokenCreds: stmt('DELETE FROM token_credentials WHERE token_id = ?'),
  addTokenCred: stmt('INSERT OR IGNORE INTO token_credentials (token_id, credential_id) VALUES (?, ?)'),
  deleteTokenCreds: stmt('DELETE FROM token_credentials WHERE credential_id = ?'),

  // credentials
  credentials: stmt('SELECT * FROM credentials ORDER BY created DESC'),
  credential: stmt('SELECT * FROM credentials WHERE id = ?'),
  insertCredential: stmt('INSERT INTO credentials (id, name, kind, secret, scopes, created) VALUES (?, ?, ?, ?, ?, ?)'),
  updateCredential: stmt('UPDATE credentials SET name = ?, kind = ?, secret = ?, scopes = ? WHERE id = ?'),
  deleteCredential: stmt('DELETE FROM credentials WHERE id = ?'),

  // profiles
  profiles: stmt('SELECT * FROM profiles ORDER BY pattern'),
  profile: stmt('SELECT * FROM profiles WHERE id = ?'),
  insertProfile: stmt('INSERT INTO profiles (pattern, base_branch, setup, checks, created) VALUES (?, ?, ?, ?, ?)'),
  updateProfile: stmt('UPDATE profiles SET pattern = ?, base_branch = ?, setup = ?, checks = ? WHERE id = ?'),
  deleteProfile: stmt('DELETE FROM profiles WHERE id = ?'),

  // settings
  settings: stmt('SELECT key, value FROM settings'),
  setSetting: stmt('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  deleteSetting: stmt('DELETE FROM settings WHERE key = ?'),

  // tasks
  task: stmt('SELECT * FROM tasks WHERE id = ?'),
  tasks: stmt('SELECT * FROM tasks ORDER BY created_at DESC'),
  tasksByToken: stmt('SELECT * FROM tasks WHERE token_id = ? ORDER BY created_at DESC'),
  queuedTasks: stmt("SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at, rowid"),
  runningTasks: stmt("SELECT * FROM tasks WHERE status = 'running'"),
  tasksOnMachine: stmt("SELECT * FROM tasks WHERE machine_id = ? AND status = 'running'"),
  insertTask: stmt(`INSERT INTO tasks (id, token_id, credential_id, repo, provider, base_branch, title, brief, checks,
    setup, files, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`),
  updateTask: stmt(`UPDATE tasks SET status = ?, machine_id = ?, model = ?, run_id = ?, branch = ?, pr_url = ?, reason = ?,
    started_at = ?, finished_at = ? WHERE id = ?`),
  deleteTask: stmt('DELETE FROM tasks WHERE id = ?'),

  // steps
  insertStep: stmt('INSERT INTO steps (task_id, t, kind, text) VALUES (?, ?, ?, ?)'),
  stepsSince: stmt('SELECT * FROM steps WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?'),
  stepsTail: stmt('SELECT * FROM (SELECT * FROM steps WHERE task_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq'),
  lastStep: stmt('SELECT text FROM steps WHERE task_id = ? ORDER BY seq DESC LIMIT 1'),
  stepCount: stmt('SELECT COUNT(*) AS n FROM steps WHERE task_id = ?'),

  // changes
  addChange: stmt('INSERT INTO changes (task_id, at, what, old, new) VALUES (?, ?, ?, ?, ?)'),
  maxChange: stmt('SELECT COALESCE(MAX(seq), 0) AS seq FROM changes'),
  changesSince: stmt('SELECT * FROM changes WHERE seq > ? ORDER BY seq'),

  // sessions / admin
  getSession: stmt('SELECT * FROM sessions WHERE id = ? AND expires_at > ?'),
  addSession: stmt('INSERT INTO sessions (id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  delSession: stmt('DELETE FROM sessions WHERE id = ?'),
  pruneSessions: stmt('DELETE FROM sessions WHERE expires_at <= ?'),
  getAdmin: stmt('SELECT * FROM admin WHERE id = 1'),
  setAdmin: stmt('INSERT INTO admin (id, password_hash, created) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash'),
  getSetting: stmt('SELECT value FROM settings WHERE key = ?'),
};
