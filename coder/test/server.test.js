import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 128 * 32768 * 8 * 2 });
  return `scrypt:32768:8:1:${salt.toString('base64url')}:${hash.toString('base64url')}`;
}

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-server-'));
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');
process.env.ADMIN_PASSWORD_HASH = hashPassword('correct horse battery');
process.env.ADMIN_USER = 'admin';

const { createServer } = await import('../src/server.js');

const server = createServer();
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const json = body => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('first visit is not in setup mode when ADMIN_PASSWORD_HASH is set', async () => {
  const r = await fetch(`${base}/api/state`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { setup: false, user: 'admin' });
});

test('login rejects a wrong password and accepts the right one', async () => {
  const bad = await fetch(`${base}/login`, { method: 'POST', ...json({ user: 'admin', password: 'wrong' }) });
  assert.equal(bad.status, 401);

  const good = await fetch(`${base}/login`, { method: 'POST', ...json({ user: 'admin', password: 'correct horse battery' }) });
  assert.equal(good.status, 200);
  const cookie = good.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^lc_session=/);
  assert.ok(cookie.length > 30);
});

let cookie = '';
let csrf = '';

test('the session exposes a CSRF token', async () => {
  const login = await fetch(`${base}/login`, { method: 'POST', ...json({ user: 'admin', password: 'correct horse battery' }) });
  cookie = login.headers.get('set-cookie').split(';')[0];
  const me = await fetch(`${base}/api/me`, { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  const body = await me.json();
  assert.equal(body.user, 'admin');
  assert.ok(body.csrf);
  csrf = body.csrf;
});

test('mutating requests need the CSRF header and a same-origin request', async () => {
  const body = JSON.stringify({ pattern: 'acme/*', base_branch: 'main', setup: [], checks: [] });

  const noToken = await fetch(`${base}/api/profiles`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body,
  });
  assert.equal(noToken.status, 403);

  const badOrigin = await fetch(`${base}/api/profiles`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Origin: 'http://evil.example' },
    body,
  });
  assert.equal(badOrigin.status, 403);

  const good = await fetch(`${base}/api/profiles`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Origin: base },
    body,
  });
  assert.equal(good.status, 200);
  assert.equal((await good.json()).pattern, 'acme/*');

  const list = await fetch(`${base}/api/profiles`, { headers: { Cookie: cookie } });
  const items = (await list.json()).items;
  assert.ok(items.some(p => p.pattern === 'acme/*'));
});

test('the MCP endpoint requires a valid AI token', async () => {
  const none = await fetch(`${base}/mcp`, { method: 'POST', ...json({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('www-authenticate'), 'Bearer');

  const unknown = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(unknown.status, 401);
});

test('the UI redirects anonymous visitors to the login page', async () => {
  const r = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/login');
});

test('cleanup', () => {
  server.close();
});
