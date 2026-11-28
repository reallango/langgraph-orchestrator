// Task domain: validation, defaults from repo profiles, credential resolution, text views, long polling.
import crypto from 'node:crypto';
import { config } from './config.js';
import { q } from './db.js';
import { bus } from './bus.js';
import { UserError } from './errors.js';
import { addStep, nowIso, recordChange } from './state.js';
import { bestCredential, bestProfile, parseScopes, repoInfo, scopeMatches, validScope } from './scopes.js';
import { listRepos } from './providers.js';
import { decrypt } from './secrets.js';

export const ACTIVE = new Set(['queued', 'running']);
export const ALERT = new Set(['passed', 'failed', 'error', 'cancelled']);

const parseList = value => {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.map(v => String(v).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
};

const shortList = (values, max = 200) => (Array.isArray(values) ? values : parseList(values))
  .map(v => String(v).trim()).filter(Boolean).slice(0, max);

export function newTaskId() {
  return crypto.randomBytes(6).toString('hex');
}

export function slugify(text, max = 40) {
  return String(text || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max).replace(/-+$/g, '') || 'task';
}

export function taskView(row) {
  if (!row) return null;
  const machine = row.machine_id ? q.machine.get(row.machine_id) : null;
  const token = row.token_id ? q.token.get(row.token_id) : null;
  return {
    id: row.id,
    token_id: row.token_id,
    token_name: row.token_id ? (token?.name || '(deleted token)') : 'admin',
    repo: row.repo,
    provider: row.provider,
    base_branch: row.base_branch,
    title: row.title,
    brief: row.brief,
    checks: parseList(row.checks),
    setup: parseList(row.setup),
    files: parseList(row.files),
    status: row.status,
    machine_id: row.machine_id,
    machine_name: machine?.name || null,
    model: row.model,
    run_id: row.run_id,
    branch: row.branch,
    pr_url: row.pr_url,
    reason: row.reason,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at,
    latest_step: q.lastStep.get(row.id)?.text || '',
  };
}

function parseTs(t) {
  const v = Date.parse(t || '');
  return Number.isFinite(v) ? v : NaN;
}

export function ago(t) {
  const v = parseTs(t);
  if (!Number.isFinite(v)) return '-';
  const s = Math.max(0, Math.round((Date.now() - v) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export function line(view) {
  const age = ago(view.finished_at || view.started_at || view.created_at);
  const where = `${view.repo}@${view.base_branch}`;
  const machine = view.machine_name ? `${view.machine_name}/${view.model || '?'}` : '-';
  const last = view.latest_step ? ` — ${String(view.latest_step).replace(/\s+/g, ' ').slice(0, 300)}` : '';
  const title = String(view.title || '').replace(/\s+/g, ' ');
  return `${view.id} ${view.status} ${age} ${where} ${machine} ${view.pr_url || '-'} "${title}"${last}`;
}

export function visibleTasks(token) {
  return token ? q.tasksByToken.all(token.id) : q.tasks.all();
}

export function resolveTask(token, raw) {
  const id = String(raw || '').trim();
  if (!id) return null;
  const rows = visibleTasks(token);
  return rows.find(t => t.id === id) || (id.length >= 4 ? rows.find(t => t.id.startsWith(id)) : null) || null;
}

// ---------- creation ----------
function credentialFor(actor, info, input) {
  let credentials;
  let tokenId = null;
  if (actor.kind === 'token') {
    tokenId = actor.token.id;
    credentials = q.tokenCreds.all(tokenId);
  } else {
    tokenId = input.tokenId || null;
    if (tokenId) {
      const token = q.token.get(tokenId);
      if (!token || token.revoked) throw new UserError('the selected token does not exist or is revoked', 400);
    }
    if (input.credentialId) {
      const credential = q.credential.get(input.credentialId);
      if (!credential) throw new UserError('unknown credential', 400);
      credentials = [credential];
    } else if (tokenId) {
      credentials = q.tokenCreds.all(tokenId);
    } else {
      credentials = q.credentials.all();
    }
  }
  const best = bestCredential(credentials, info.segs.join('/'));
  if (!best) {
    throw new UserError(`no ${info.provider} credential with a matching scope for ${info.segs.join('/')}`, 403);
  }
  return { credential: best.credential, tokenId };
}

export function createTask(input, actor) {
  const repo = String(input.repo || '').trim();
  const info = repoInfo(repo);
  if (!info) throw new UserError('repo must be owner/name (GitHub) or org/project/repo (Azure DevOps)');
  const normalized = info.segs.join('/');
  const brief = String(input.brief || input.task || '').trim();
  if (!brief) throw new UserError('brief is required');
  if (brief.length > 200_000) throw new UserError('brief is too long (max 200000 characters)');
  const title = String(input.title || brief.split('\n')[0]).replace(/\s+/g, ' ').trim().slice(0, 200) || 'task';
  const { credential, tokenId } = credentialFor(actor, info, input);

  const profiles = q.profiles.all();
  const profile = bestProfile(profiles, normalized)?.profile;
  const branch = String(input.branch || profile?.base_branch || 'main').trim();
  if (!/^[\w./-]{1,200}$/.test(branch) || branch.startsWith('-') || branch.includes('..')
      || branch.includes('//') || branch.endsWith('/') || branch.endsWith('.lock')) {
    throw new UserError('branch is not valid');
  }

  const checks = shortList(input.checks).length ? shortList(input.checks) : parseList(profile?.checks);
  const setup = shortList(input.setup).length ? shortList(input.setup) : parseList(profile?.setup);
  const files = shortList(input.files);

  const id = newTaskId();
  q.insertTask.run(id, tokenId, credential.id, normalized, info.provider, branch, title, brief,
    JSON.stringify(checks), JSON.stringify(setup), JSON.stringify(files), nowIso());
  addStep(id, 'queued', `queued by ${actor.kind === 'token' ? actor.token.name : 'admin'}`);
  recordChange(id, 'status', null, 'queued');
  const queue = q.queuedTasks.all();
  const position = queue.findIndex(t => t.id === id) + 1;
  return { id, queue_position: position || queue.length + 1, repo: normalized, base_branch: branch, credential: credential.name };
}

// ---------- MCP/HTTP text views ----------
export function summaryText(token, { all = false } = {}) {
  const cutoff = Date.now() - config.recentHours * 3_600_000;
  const items = visibleTasks(token).filter(t => all || ACTIVE.has(t.status) || (parseTs(t.finished_at || t.created_at) || 0) > cutoff)
    .map(taskView);
  const cursor = q.maxChange.get().seq;
  const text = `${items.length ? items.map(line).join('\n') : 'no active or recent tasks'}\ncursor=${cursor}`;
  return { cursor, items, text };
}

export function describeChange(change) {
  const task = q.task.get(change.task_id);
  const title = task ? String(task.title).slice(0, 70) : change.task_id;
  if (change.what === 'pr') return `${change.task_id} PR opened ${change.new} "${title}"`;
  return `${change.task_id} ${change.old || 'new'} -> ${change.new} "${title}"`;
}

function alertChange(change, watching, token) {
  if (watching) {
    if (!watching.has(change.task_id)) return false;
  } else if (token) {
    const task = q.task.get(change.task_id);
    if (!task || task.token_id !== token.id) return false;
  }
  if (change.what === 'pr') return true;
  return change.what === 'status' && ALERT.has(change.new);
}

export function waitFor({ token, ids = [], timeoutSec = 600, since } = {}, signal) {
  const asked = ids.map(id => String(id).trim()).filter(Boolean);
  const refs = asked.map(id => resolveTask(token, id)).filter(Boolean).map(t => t.id);
  const timeout = Math.min(Math.max(Number(timeoutSec) || 600, 1), 1800) * 1000;
  const hasSince = since != null && since !== '';
  const from = hasSince ? Number(since) || 0 : q.maxChange.get().seq;
  // With ids, watch only those tasks. Without, watch every task this token owns (checked on each change, so a task
  // created while waiting is included). Never fall back to all tasks: that would report another token's changes.
  const watching = refs.length ? new Set(refs) : asked.length ? new Set() : null;

  const result = (reason, changes) => {
    const cursor = q.maxChange.get().seq;
    const views = refs.map(id => taskView(q.task.get(id))).filter(Boolean);
    const head = reason === 'timeout' ? 'timeout (no change)'
      : reason === 'aborted' ? 'aborted'
        : reason === 'not found' ? `no tasks matched ${asked.join(',')}`
          : changes.length ? changes.map(c => `changed: ${describeChange(c)}`).join('\n')
            : `already ${reason}`;
    return {
      reason,
      cursor,
      changes: changes.map(describeChange),
      tasks: views,
      text: `${head}\ncursor=${cursor}${views.length ? `\n${views.map(line).join('\n')}` : ''}`,
    };
  };

  if (asked.length && !refs.length) return Promise.resolve(result('not found', []));
  if (!hasSince && refs.length) {
    const done = refs.map(id => taskView(q.task.get(id))).filter(v => v && (ALERT.has(v.status) || v.pr_url));
    if (done.length) return Promise.resolve(result(done.map(v => v.status).join(','), []));
  }
  const now = q.changesSince.all(from).filter(c => alertChange(c, watching, token));
  if (now.length) return Promise.resolve(result('changed', now));

  return new Promise(resolve => {
    let finished = false;
    const finish = (reason, changes) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      bus.off('change', check);
      signal?.removeEventListener('abort', onAbort);
      resolve(result(reason, changes));
    };
    const check = () => {
      const changes = q.changesSince.all(from).filter(c => alertChange(c, watching, token));
      if (changes.length) finish('changed', changes);
    };
    const onAbort = () => finish('aborted', []);
    const timer = setTimeout(() => finish('timeout', []), timeout);
    bus.on('change', check);
    signal?.addEventListener('abort', onAbort);
  });
}

export function stepsData(token, rawId, { since, limit = 200, full = false } = {}) {
  const task = resolveTask(token, rawId);
  if (!task) throw new UserError('unknown task', 404);
  const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const hasSince = since != null && since !== '';
  const rows = hasSince ? q.stepsSince.all(task.id, Number(since) || 0, n) : q.stepsTail.all(task.id, n);
  const cursor = rows.length ? rows[rows.length - 1].seq : Number(since) || 0;
  const view = taskView(task);
  const out = rows.map(r => {
    const time = String(r.t || '').slice(11, 19);
    const body = full ? r.text : String(r.text || '').slice(0, 300).replace(/\s+/g, ' ');
    return `#${r.seq} ${time} ${body}`;
  });
  return { task: view, cursor, items: rows, text: `${line(view)}\n${out.join('\n') || '(no steps yet)'}\ncursor=${cursor}` };
}

export async function cancelTaskFor(token, rawId) {
  const task = resolveTask(token, rawId);
  if (!task) throw new UserError('unknown task', 404);
  const { cancelTask } = await import('./runner.js');
  return cancelTask(task.id, 'cancelled by request');
}

export async function listReposFor(token, filter = '', credentialId = '') {
  let credentials;
  if (credentialId) {
    const credential = q.credential.get(credentialId);
    if (!credential) throw new UserError('unknown credential', 404);
    credentials = [credential];
  } else {
    credentials = token ? q.tokenCreds.all(token.id) : q.credentials.all();
  }
  const seen = new Set();
  const out = [];
  for (const credential of credentials) {
    let secret;
    try { secret = decrypt(credential.secret); } catch { throw new UserError('Could not decrypt a stored token (wrong MASTER_KEY?)', 500); }
    for (const repo of await listRepos({ ...credential, secret }, filter)) {
      if (seen.has(repo.toLowerCase())) continue;
      seen.add(repo.toLowerCase());
      out.push(repo);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function profileForRepo(repo) {
  return bestProfile(q.profiles.all(), repo)?.profile || null;
}

export function scopesForCredential(credential) {
  return parseScopes(credential.scopes).filter(validScope);
}

export function repoMatchesCredential(repo, credential) {
  return parseScopes(credential.scopes).some(pattern => scopeMatches(pattern, repo));
}
