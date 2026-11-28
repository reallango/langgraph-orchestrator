// local-coder: HTTP server, web UI and the token-protected MCP endpoint.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config, checkConfig, ensureMasterKey, DEFAULT_SETTINGS } from './config.js';
import { q } from './db.js';
import { setMasterKey, encrypt, decrypt, randomToken, sha256hex } from './secrets.js';
import {
  COOKIE, adminPasswordHash, checkSetupCode, clearSetupCode, createSession, createSetupCode, destroySession,
  getSession, loginBlockedFor, needsSetup, noteLoginFailure, noteLoginSuccess, parseCookies, safeEqual,
  sessionCookie, setAdminPassword, tokenFor, verifyPassword,
} from './auth.js';
import { UserError } from './errors.js';
import { getSettings, setSettings } from './settings.js';
import { parseScopes, validScope } from './scopes.js';
import { createMcp } from './mcp.js';
import {
  cancelTaskFor, createTask, describeChange, listReposFor, resolveTask, stepsData, summaryText, taskView, waitFor,
} from './tasks.js';
import { abortTask, ensureMachineVariant, startRunner } from './runner.js';
import * as ollama from './ollama.js';
import { testCredential, scanToken } from './providers.js';

if (config.masterKey) setMasterKey(config.masterKey);

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = {
  '/login': ['login.html', 'text/html; charset=utf-8'],
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(data);
}
const text = (res, status, body) => send(res, status, body.endsWith('\n') ? body : `${body}\n`, 'text/plain; charset=utf-8');
const fail = (res, status, msg) => send(res, status, { error: msg });

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function identify(req) {
  const auth = req.headers.authorization || '';
  if (/^Bearer\s+/i.test(auth)) {
    const token = tokenFor(auth.replace(/^Bearer\s+/i, '').trim());
    return token ? { kind: 'token', token } : { kind: 'bad-token' };
  }
  const token = parseCookies(req.headers.cookie)[COOKIE];
  const session = getSession(token);
  return session ? { kind: 'session', session, token } : null;
}

const parseJsonBody = async req => {
  try { return JSON.parse(await readBody(req)); } catch (e) {
    if (e.status) throw new UserError(e.message, e.status);
    throw new UserError('Body must be JSON', 400);
  }
};

// ---------- views ----------
function machineView(machine) {
  const current = machine ? q.tasksOnMachine.get(machine.id) : null;
  return {
    ...machine,
    enabled: !!machine.enabled,
    healthy: !!machine.healthy,
    current_task: current ? { id: current.id, title: current.title } : null,
  };
}

function tokenView(token) {
  return {
    id: token.id,
    name: token.name,
    prefix: token.prefix,
    created: token.created,
    last_used: token.last_used,
    revoked: !!token.revoked,
    credential_ids: q.tokenCredIds.all(token.id).map(r => r.credential_id),
  };
}

function credentialView(credential) {
  return {
    id: credential.id,
    name: credential.name,
    kind: credential.kind,
    scopes: parseScopes(credential.scopes),
    created: credential.created,
    set: true,
  };
}

function profileView(profile) {
  return {
    ...profile,
    setup: parseScopes(profile.setup),
    checks: parseScopes(profile.checks),
  };
}

async function pollMachine(machine) {
  const r = await ollama.pollHealth(machine);
  q.machineHealth.run(r.healthy ? 1 : 0, r.error, new Date().toISOString(), machine.id);
  const fresh = q.machine.get(machine.id);
  if (r.healthy && fresh.model) {
    ensureMachineVariant(fresh).catch(e => {
      q.machineVariant.run(null, fresh.id);
      q.machineHealth.run(1, `variant: ${String(e.message || e).slice(0, 300)}`, new Date().toISOString(), fresh.id);
    });
  }
  return q.machine.get(machine.id);
}

// ---------- MCP ----------
const mcp = createMcp({
  listTasks: (token, args) => summaryText(token, args),
  waitTasks: (token, args, signal) => waitFor({ token, ...args }, signal),
  getSteps: (token, args) => stepsData(token, args.id, args),
  startTask: (token, args) => createTask(args, { kind: 'token', token }),
  cancelTask: async (token, args) => {
    const row = await cancelTaskFor(token, args.id);
    const what = row.status === 'running' ? 'cancelling'
      : row.status === 'cancelled' ? 'cancelled'
        : `not cancelled (already ${row.status})`;
    return { text: `${what}: ${row.id} status=${row.status}` };
  },
  listRepos: (token, args) => listReposFor(token, args.filter),
});

async function mcpEndpoint(req, res, who) {
  if (!sameOrigin(req)) return fail(res, 403, 'Cross-origin request refused');
  if (who?.kind !== 'token') {
    return send(res, 401, { error: who?.kind === 'bad-token' ? 'Invalid AI token' : 'Authorization: Bearer <AI token> required' },
      undefined, { 'WWW-Authenticate': 'Bearer' });
  }
  if (req.method !== 'POST') {
    return send(res, 405, { error: 'This MCP endpoint only takes POST (no server-sent event stream)' }, undefined, { Allow: 'POST' });
  }
  let raw;
  try { raw = await readBody(req, 1024 * 1024); } catch (e) { return fail(res, e.status || 400, e.message); }
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const sseOk = String(req.headers.accept || '').includes('text/event-stream');
  const openStream = sseOk ? () => {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    return { send: obj => { if (!res.destroyed) res.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`); } };
  } : undefined;
  q.touchToken.run(new Date().toISOString(), who.token.id);
  const { status, body, stream } = await mcp.handlePost(raw, who.token, ac.signal, { openStream });
  if (res.destroyed) return;
  if (stream) { if (body) stream.send(body); return res.end(); }
  if (!body) { res.writeHead(202, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }); return res.end(); }
  send(res, status, body);
}

// ---------- login / setup ----------
async function login(req, res) {
  if (!sameOrigin(req)) return fail(res, 403, 'Cross-origin request refused');
  if (needsSetup()) return fail(res, 409, 'First-run setup is not complete');
  const ip = req.socket.remoteAddress || '?';
  const blocked = loginBlockedFor(ip);
  if (blocked) return fail(res, 429, `Too many failed attempts. Try again in ${Math.ceil(blocked / 1000)} s.`);
  let raw;
  try { raw = await readBody(req, 16 * 1024); } catch (e) { return fail(res, e.status || 400, e.message); }
  let user; let password;
  if ((req.headers['content-type'] || '').includes('application/json')) {
    try { ({ user, password } = JSON.parse(raw)); } catch { return fail(res, 400, 'Bad JSON'); }
  } else {
    const p = new URLSearchParams(raw);
    user = p.get('user');
    password = p.get('password');
  }
  const ok = safeEqual(String(user || ''), config.adminUser) & verifyPassword(String(password || ''), adminPasswordHash());
  if (!ok) {
    noteLoginFailure(ip);
    console.warn(`[auth] failed login from ${ip}`);
    return fail(res, 401, 'Wrong user name or password');
  }
  noteLoginSuccess(ip);
  const s = createSession();
  send(res, 200, { ok: true }, undefined, { 'Set-Cookie': sessionCookie(s.token, config.sessionDays * 86400) });
}

async function setup(req, res) {
  if (!sameOrigin(req)) return fail(res, 403, 'Cross-origin request refused');
  if (!needsSetup()) return fail(res, 400, 'Already configured');
  let body;
  try { body = await parseJsonBody(req); } catch (e) { return fail(res, e.status || 400, e.message); }
  if (!checkSetupCode(String(body.code || '').trim())) return fail(res, 403, 'Wrong setup code (see the container log)');
  const password = String(body.password || '');
  if (password.length < 10) return fail(res, 400, 'Use at least 10 characters');
  setAdminPassword(password);
  clearSetupCode();
  const s = createSession();
  send(res, 200, { ok: true }, undefined, { 'Set-Cookie': sessionCookie(s.token, config.sessionDays * 86400) });
}

// ---------- router ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const p = url.pathname;
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  if (p === '/healthz') return text(res, 200, 'ok');
  if (p.startsWith('/.well-known/')) return fail(res, 404, 'Not found');
  if (method === 'GET' && STATIC[p] && p !== '/') {
    const [file, type] = STATIC[p];
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), type);
  }
  if (method === 'POST' && p === '/login') return login(req, res);
  if (method === 'POST' && p === '/api/setup') return setup(req, res);
  if (method === 'GET' && p === '/api/state') return send(res, 200, { setup: needsSetup(), user: config.adminUser });

  const who = identify(req);
  if (p === '/mcp') return mcpEndpoint(req, res, who);
  if (who?.kind === 'bad-token') return fail(res, 401, 'Invalid AI token');
  if (!who) {
    if (p.startsWith('/api/')) return fail(res, 401, 'Login required');
    res.writeHead(302, { ...SECURITY_HEADERS, Location: '/login', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (who.kind !== 'session') return fail(res, 403, 'The AI token only works for /mcp');

  if (!['GET', 'HEAD'].includes(method)) {
    const header = req.headers['x-csrf-token'];
    if (!sameOrigin(req) || !header || !safeEqual(header, who.session.csrf)) return fail(res, 403, 'CSRF check failed');
  }

  if (method === 'GET' && p === '/') return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), 'text/html; charset=utf-8');
  if (method === 'POST' && p === '/logout') {
    destroySession(who.token);
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (method === 'GET' && p === '/api/me') {
    return send(res, 200, {
      user: config.adminUser,
      csrf: who.session.csrf,
      defaults: { branch_prefix: getSettings().branch_prefix },
    });
  }

  try {
    return await adminApi(req, res, url, method);
  } catch (e) {
    if (e instanceof UserError) return fail(res, e.status, e.message);
    throw e;
  }
}

async function adminApi(req, res, url, method) {
  const p = url.pathname;

  if (method === 'GET' && p === '/api/tasks') {
    const since = Number(url.searchParams.get('since')) || 0;
    const cursor = q.maxChange.get().seq;
    const items = q.tasks.all().map(taskView);
    const alerts = since
      ? q.changesSince.all(since).filter(c => c.what === 'pr' || (c.what === 'status' && c.new)).map(c => ({
        seq: c.seq, id: c.task_id, what: c.what, status: c.new, text: describeChange(c),
      }))
      : [];
    return send(res, 200, { cursor, items, alerts, settings: getSettings() });
  }
  if (method === 'POST' && p === '/api/tasks') {
    const body = await parseJsonBody(req);
    const r = createTask(body, { kind: 'admin' });
    return send(res, 200, r);
  }
  let m = p.match(/^\/api\/tasks\/([\w-]+)\/steps$/);
  if (m && method === 'GET') {
    const r = stepsData(null, m[1], {
      since: url.searchParams.get('since'),
      limit: url.searchParams.get('limit'),
      full: url.searchParams.get('full') === '1',
    });
    const { text: body, ...json } = r;
    return url.searchParams.get('format') === 'json' ? send(res, 200, json) : text(res, 200, body);
  }
  m = p.match(/^\/api\/tasks\/([\w-]+)\/cancel$/);
  if (m && method === 'POST') {
    const row = await cancelTaskFor(null, m[1]);
    return send(res, 200, taskView(row));
  }
  m = p.match(/^\/api\/tasks\/([\w-]+)$/);
  if (m && method === 'GET') {
    const row = resolveTask(null, m[1]);
    return row ? send(res, 200, taskView(row)) : fail(res, 404, 'Unknown task');
  }

  // machines
  if (method === 'GET' && p === '/api/machines') {
    return send(res, 200, { items: q.machines.all().map(machineView) });
  }
  if (method === 'POST' && p === '/api/machines') {
    const body = await parseJsonBody(req);
    const name = String(body.name || '').trim();
    const baseUrl = String(body.base_url || '').trim().replace(/\/+$/, '');
    if (!name) throw new UserError('name is required');
    if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) throw new UserError('base_url must be an http(s) URL, e.g. http://192.168.1.131:11434');
    const enabled = body.enabled === undefined ? 1 : (body.enabled ? 1 : 0);
    const r = q.insertMachine.run(name, baseUrl, enabled, new Date().toISOString());
    const machine = q.machine.get(Number(r.lastInsertRowid));
    await pollMachine(machine).catch(() => {});
    return send(res, 200, machineView(q.machine.get(machine.id)));
  }
  m = p.match(/^\/api\/machines\/(\d+)$/);
  if (m) {
    const id = Number(m[1]);
    const machine = q.machine.get(id);
    if (!machine) return fail(res, 404, 'Unknown machine');
    if (method === 'PATCH') {
      const body = await parseJsonBody(req);
      const name = body.name !== undefined ? String(body.name).trim() : machine.name;
      const baseUrl = body.base_url !== undefined ? String(body.base_url).trim().replace(/\/+$/, '') : machine.base_url;
      if (!name) throw new UserError('name is required');
      if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) throw new UserError('base_url must be an http(s) URL');
      const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : machine.enabled;
      const model = body.model !== undefined ? (String(body.model).trim() || null) : machine.model;
      const modelChanged = model !== machine.model || baseUrl !== machine.base_url;
      q.updateMachine.run(name, baseUrl, enabled, model, modelChanged ? null : machine.variant,
        modelChanged ? 0 : machine.healthy, modelChanged ? null : machine.last_error, machine.last_seen, id);
      const fresh = q.machine.get(id);
      if (model) await pollMachine(fresh).catch(() => {});
      return send(res, 200, machineView(q.machine.get(id)));
    }
    if (method === 'DELETE') {
      for (const task of q.tasksOnMachine.all(id)) abortTask(task.id, 'error', `machine ${machine.name} was removed`);
      q.deleteMachine.run(id);
      return send(res, 200, { ok: true });
    }
  }
  m = p.match(/^\/api\/machines\/(\d+)\/models$/);
  if (m && method === 'GET') {
    const machine = q.machine.get(Number(m[1]));
    if (!machine) return fail(res, 404, 'Unknown machine');
    try {
      return send(res, 200, { models: await ollama.tags(machine.base_url) });
    } catch (e) {
      return fail(res, 502, `Could not read /api/tags: ${e.message}`);
    }
  }
  m = p.match(/^\/api\/machines\/(\d+)\/refresh$/);
  if (m && method === 'POST') {
    const machine = q.machine.get(Number(m[1]));
    if (!machine) return fail(res, 404, 'Unknown machine');
    await pollMachine(machine);
    return send(res, 200, machineView(q.machine.get(machine.id)));
  }

  // AI tokens
  if (method === 'GET' && p === '/api/tokens') {
    return send(res, 200, { items: q.tokens.all().map(tokenView) });
  }
  if (method === 'POST' && p === '/api/tokens') {
    const body = await parseJsonBody(req);
    const name = String(body.name || '').trim();
    if (!name) throw new UserError('name is required');
    const plaintext = randomToken('lc_');
    const id = crypto.randomBytes(8).toString('hex');
    q.insertToken.run(id, name, sha256hex(plaintext), plaintext.slice(0, 10), new Date().toISOString());
    for (const credentialId of Array.isArray(body.credential_ids) ? body.credential_ids : []) {
      if (q.credential.get(credentialId)) q.addTokenCred.run(id, credentialId);
    }
    return send(res, 200, { ...tokenView(q.token.get(id)), token: plaintext });
  }
  m = p.match(/^\/api\/tokens\/([\w-]+)\/revoke$/);
  if (m && method === 'POST') {
    q.revokeToken.run(m[1]);
    const token = q.token.get(m[1]);
    return token ? send(res, 200, tokenView(token)) : fail(res, 404, 'Unknown token');
  }
  m = p.match(/^\/api\/tokens\/([\w-]+)\/credentials$/);
  if (m && method === 'PUT') {
    const token = q.token.get(m[1]);
    if (!token) return fail(res, 404, 'Unknown token');
    const body = await parseJsonBody(req);
    q.clearTokenCreds.run(token.id);
    for (const credentialId of Array.isArray(body.credential_ids) ? body.credential_ids : []) {
      if (q.credential.get(credentialId)) q.addTokenCred.run(token.id, credentialId);
    }
    return send(res, 200, tokenView(q.token.get(token.id)));
  }
  m = p.match(/^\/api\/tokens\/([\w-]+)$/);
  if (m && method === 'DELETE') {
    q.clearTokenCreds.run(m[1]);
    q.deleteToken.run(m[1]);
    return send(res, 200, { ok: true });
  }

  // repository credentials
  if (method === 'GET' && p === '/api/credentials') {
    return send(res, 200, { items: q.credentials.all().map(credentialView) });
  }
  if (method === 'POST' && p === '/api/credentials') {
    const body = await parseJsonBody(req);
    const name = String(body.name || '').trim();
    const kind = String(body.kind || '').trim();
    const secret = String(body.secret || '').trim();
    const scopes = parseScopes(body.scopes);
    if (!name) throw new UserError('name is required');
    if (!['github', 'azure'].includes(kind)) throw new UserError('kind must be github or azure');
    if (!secret) throw new UserError('the token is required');
    if (!scopes.length || !scopes.every(validScope)) throw new UserError('give at least one valid scope, e.g. owner/* or org/project/*');
    const id = crypto.randomBytes(8).toString('hex');
    q.insertCredential.run(id, name, kind, encrypt(secret), JSON.stringify(scopes), new Date().toISOString());
    return send(res, 200, credentialView(q.credential.get(id)));
  }
  m = p.match(/^\/api\/credentials\/([\w-]+)\/test$/);
  if (m && method === 'POST') {
    const credential = q.credential.get(m[1]);
    if (!credential) return fail(res, 404, 'Unknown credential');
    let secret;
    try { secret = decrypt(credential.secret); } catch { return fail(res, 500, 'Could not decrypt the stored token (wrong MASTER_KEY?)'); }
    const result = await testCredential({ ...credential, secret });
    return send(res, 200, result);
  }
  if (method === 'POST' && p === '/api/credentials/scan') {
    const body = await parseJsonBody(req);
    let kind;
    let secret;
    
    if (body.credential_id) {
      const credential = q.credential.get(body.credential_id);
      if (!credential) return fail(res, 404, 'Unknown credential');
      try { secret = decrypt(credential.secret); } catch { return fail(res, 500, 'Could not decrypt the stored token (wrong MASTER_KEY?)'); }
      kind = credential.kind;
    } else {
      kind = String(body.kind || '').trim();
      secret = String(body.secret || '').trim();
      if (!secret) throw new UserError('the token is required');
    }
    
    try {
      const result = await scanToken(kind, secret, { org: String(body.org || '').trim() });
      return send(res, 200, result);
    } catch (e) {
      return fail(res, 400, String(e.message || e).slice(0, 300));
    }
  }
  m = p.match(/^\/api\/credentials\/([\w-]+)$/);
  if (m) {
    const credential = q.credential.get(m[1]);
    if (!credential) return fail(res, 404, 'Unknown credential');
    if (method === 'PATCH') {
      const body = await parseJsonBody(req);
      const name = body.name !== undefined ? String(body.name).trim() : credential.name;
      const kind = body.kind !== undefined ? String(body.kind).trim() : credential.kind;
      const scopes = body.scopes !== undefined ? parseScopes(body.scopes) : parseScopes(credential.scopes);
      if (!name) throw new UserError('name is required');
      if (!['github', 'azure'].includes(kind)) throw new UserError('kind must be github or azure');
      if (!scopes.length || !scopes.every(validScope)) throw new UserError('give at least one valid scope');
      if (body.secret !== undefined && !String(body.secret).trim()) throw new UserError('the token cannot be empty');
      const secret = body.secret ? encrypt(String(body.secret).trim()) : credential.secret;
      q.updateCredential.run(name, kind, secret, JSON.stringify(scopes), credential.id);
      return send(res, 200, credentialView(q.credential.get(credential.id)));
    }
    if (method === 'DELETE') {
      q.deleteTokenCreds.run(credential.id);
      q.deleteCredential.run(credential.id);
      return send(res, 200, { ok: true });
    }
  }

  // repository profiles
  if (method === 'GET' && p === '/api/profiles') {
    return send(res, 200, { items: q.profiles.all().map(profileView) });
  }
  if (method === 'POST' && p === '/api/profiles') {
    const body = await parseJsonBody(req);
    const pattern = String(body.pattern || '').trim();
    if (!validScope(pattern)) throw new UserError('pattern must be owner/*, owner/name, org/*, org/project/* or org/project/repo');
    const branch = String(body.base_branch || 'main').trim();
    if (!/^[\w./-]{1,200}$/.test(branch)) throw new UserError('base_branch is not valid');
    const r = q.insertProfile.run(pattern, branch, JSON.stringify(parseScopes(body.setup)),
      JSON.stringify(parseScopes(body.checks)), new Date().toISOString());
    return send(res, 200, profileView(q.profile.get(Number(r.lastInsertRowid))));
  }
  m = p.match(/^\/api\/profiles\/(\d+)$/);
  if (m) {
    const profile = q.profile.get(Number(m[1]));
    if (!profile) return fail(res, 404, 'Unknown profile');
    if (method === 'PATCH') {
      const body = await parseJsonBody(req);
      const pattern = body.pattern !== undefined ? String(body.pattern).trim() : profile.pattern;
      if (!validScope(pattern)) throw new UserError('pattern is not valid');
      const branch = body.base_branch !== undefined ? String(body.base_branch).trim() : profile.base_branch;
      if (!/^[\w./-]{1,200}$/.test(branch)) throw new UserError('base_branch is not valid');
      q.updateProfile.run(pattern, branch,
        JSON.stringify(body.setup !== undefined ? parseScopes(body.setup) : parseScopes(profile.setup)),
        JSON.stringify(body.checks !== undefined ? parseScopes(body.checks) : parseScopes(profile.checks)), profile.id);
      return send(res, 200, profileView(q.profile.get(profile.id)));
    }
    if (method === 'DELETE') {
      q.deleteProfile.run(profile.id);
      return send(res, 200, { ok: true });
    }
  }

  // settings
  if (method === 'GET' && p === '/api/settings') {
    return send(res, 200, { defaults: DEFAULT_SETTINGS, values: getSettings() });
  }
  if (method === 'PUT' && p === '/api/settings') {
    const body = await parseJsonBody(req);
    return send(res, 200, { values: setSettings(body) });
  }

  // repositories visible to a credential (or to all)
  if (method === 'GET' && p === '/api/repos') {
    const repos = await listReposFor(null, url.searchParams.get('filter') || '', url.searchParams.get('credential_id') || '');
    return send(res, 200, { items: repos });
  }

  if (method === 'GET' && p === '/api/health') {
    return send(res, 200, {
      machines: q.machines.all().map(m => ({ id: m.id, name: m.name, healthy: !!m.healthy, enabled: !!m.enabled })),
      queued: q.queuedTasks.all().length,
      running: q.runningTasks.all().length,
    });
  }

  return fail(res, 404, 'Not found');
}

export function createServer() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      console.error(`[http] ${req.method} ${req.url.split('?')[0]}: ${e.stack || e.message}`);
      if (!res.headersSent) fail(res, 500, 'Internal error');
      else res.end();
    });
  });
  server.requestTimeout = 60_000;
  return server;
}

export function start() {
  let keySource;
  try { keySource = ensureMasterKey(); } catch (e) { console.error(e.message); process.exit(1); }
  if (keySource === 'generated') console.log(`Generated a new master key in ${config.keyFile} (keep that volume).`);
  setMasterKey(config.masterKey);
  const missing = checkConfig();
  if (missing.length) {
    console.error(`Missing or invalid configuration:\n  - ${missing.join('\n  - ')}\nSee .env.example and the README.`);
    process.exit(1);
  }
  if (needsSetup()) {
    const code = createSetupCode();
    console.log(`local-coder first-run setup code: ${code}`);
    console.log('Open the web UI and use this code once to set the admin password.');
  }
  const server = createServer();
  server.listen(config.port, () => {
    console.log(`local-coder listening on port ${config.port} (data in ${config.dataDir})`);
    startRunner().catch(e => console.error(`[runner] ${e.message}`));
  });
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); process.exit(0); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) start();
