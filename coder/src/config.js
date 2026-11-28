// Configuration from the environment. Secrets can come from a variable or from a file (<NAME>_FILE), for example a
// Docker secret. Secret values are never logged. Everything else (machines, models, tokens, repo credentials, task
// defaults) is managed in the web UI and kept in the database.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function secret(name) {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { throw new Error(`${name}_FILE could not be read: ${e.code || e.message}`); }
  }
  return (process.env[name] || '').trim();
}

const num = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};

export const config = {
  port: num('PORT', 3078),
  dataDir: process.env.DATA_DIR || '/data',
  masterKey: secret('MASTER_KEY'), // optional: generated into keyFile on first start (ensureMasterKey)
  keyFile: process.env.KEY_FILE || '/keys/master.key',
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPasswordHash: secret('ADMIN_PASSWORD_HASH'), // optional: without it the first visit sets the password
  cookieSecure: /^(1|true|yes)$/i.test(process.env.COOKIE_SECURE || ''),
  sessionDays: num('SESSION_DAYS', 14),
  // The coding engine (Python, orch package). It runs as WORKER_UID so the code it works on cannot read the
  // repository tokens or the master key, which live only in this process.
  engineCmd: (process.env.ENGINE_CMD || 'python -m orch').split(/\s+/).filter(Boolean),
  engineCwd: process.env.ENGINE_CWD || '/opt/orch',
  workerUid: process.env.WORKER_UID === undefined ? 1001 : Number(process.env.WORKER_UID),
  workerGid: process.env.WORKER_GID === undefined ? 1001 : Number(process.env.WORKER_GID),
  workerSlots: num('WORKER_SLOTS', 16), // distinct uids: WORKER_UID .. WORKER_UID + workerSlots - 1
  healthSec: num('HEALTH_POLL_SEC', 15),
  scheduleSec: num('SCHEDULE_SEC', 2),
  recentHours: num('RECENT_HOURS', 24),
  // Hosts and API endpoints. Overridable so tests can point at local bare repositories and fake APIs.
  gitBaseUrl: (process.env.GIT_BASE_URL || '').replace(/\/+$/, ''),
  githubApiBase: (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, ''),
  azureBase: (process.env.AZURE_BASE || 'https://dev.azure.com').replace(/\/+$/, ''),
  gitTimeoutSec: num('GIT_TIMEOUT_SEC', 300),
  ollamaTimeoutMs: num('OLLAMA_TIMEOUT_MS', 3000),
};

// Without MASTER_KEY / MASTER_KEY_FILE the key is generated on first start and kept in KEY_FILE (default
// /keys/master.key, its own volume so a backup of /data alone cannot decrypt the tokens). Root-only, never
// overwritten: if the file exists it is used as is.
export function ensureMasterKey() {
  if (config.masterKey) return 'env';
  const file = config.keyFile;
  try {
    config.masterKey = fs.readFileSync(file, 'utf8').trim();
    return 'file';
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${file} could not be read: ${e.code || e.message}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(36).toString('base64url');
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  config.masterKey = key;
  return 'generated';
}

export function checkConfig() {
  const missing = [];
  if (!config.masterKey) missing.push('MASTER_KEY (or MASTER_KEY_FILE): encrypts the stored repository tokens');
  else if (config.masterKey.length < 32) missing.push('MASTER_KEY must be at least 32 characters');
  return missing;
}

// Task defaults the admin can change in the UI (Settings). Values here are the first-run defaults.
export const DEFAULT_SETTINGS = {
  max_repairs: 2,          // repair rounds after failing checks
  max_files: 8,            // files one task may edit; larger plans are refused (status failed)
  num_ctx: 32768,          // context window of the model variants created on each machine
  task_timeout_min: 90,    // a task running longer than this is stopped
  aider_timeout_sec: 900,
  check_timeout_sec: 900,
  llm_timeout_sec: 900,
  open_pr: true,           // open a pull request when the checks pass
  branch_prefix: 'local/',
  keep_workdirs: 3,        // finished task checkouts kept for inspection (older ones are deleted)
};
