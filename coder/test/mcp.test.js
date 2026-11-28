import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-mcp-'));
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');

const { db, q } = await import('../src/db.js');
const { setMasterKey, encrypt, sha256hex } = await import('../src/secrets.js');
const { tokenFor } = await import('../src/auth.js');
const { createTask, summaryText, stepsData, waitFor } = await import('../src/tasks.js');
const { patchTask } = await import('../src/state.js');
const { createMcp } = await import('../src/mcp.js');

setMasterKey(process.env.MASTER_KEY);

const iso = () => new Date().toISOString();
db.exec('DELETE FROM tasks; DELETE FROM credentials; DELETE FROM ai_tokens; DELETE FROM token_credentials; DELETE FROM steps; DELETE FROM changes;');

q.insertCredential.run('c-gh', 'github', 'github', encrypt('pat-gh'), JSON.stringify(['acme/*']), iso());
q.insertCredential.run('c-az', 'azure', 'azure', encrypt('pat-az'), JSON.stringify(['contoso/*']), iso());
q.insertToken.run('tok-1', 'one', sha256hex('token-one'), 'token-one'.slice(0, 8), iso());
q.insertToken.run('tok-2', 'two', sha256hex('token-two'), 'token-two'.slice(0, 8), iso());
q.addTokenCred.run('tok-1', 'c-gh');
q.addTokenCred.run('tok-2', 'c-az');
const one = q.token.get('tok-1');
const two = q.token.get('tok-2');

const first = createTask({ repo: 'acme/widget', brief: 'fix the widget', title: 'widget' }, { kind: 'token', token: one });
const second = createTask({ repo: 'contoso/proj/app', brief: 'fix the app', title: 'app' }, { kind: 'token', token: two });

const mcp = createMcp({
  listTasks: (token, args) => summaryText(token, args),
  waitTasks: (token, args, signal) => waitFor({ token, ...args }, signal),
  getSteps: (token, args) => stepsData(token, args.id, args),
  startTask: (token, args) => createTask(args, { kind: 'token', token }),
  cancelTask: async () => ({ text: 'not used' }),
  listRepos: async () => [],
});

async function call(token, name, args = {}) {
  const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const r = await mcp.handlePost(raw, token, new AbortController().signal, {});
  assert.equal(r.status, 200);
  return r.body.result;
}

test('token lookup accepts live tokens and rejects unknown or revoked ones', () => {
  assert.equal(tokenFor('token-one').id, 'tok-1');
  assert.equal(tokenFor('nope'), null);
  q.revokeToken.run('tok-2');
  assert.equal(tokenFor('token-two'), null);
  db.prepare('UPDATE ai_tokens SET revoked = 0 WHERE id = ?').run('tok-2');
});

test('list_tasks shows only the calling token\'s tasks', async () => {
  const mine = await call(one, 'list_tasks', { all: true });
  assert.match(mine.content[0].text, new RegExp(first.id));
  assert.match(mine.content[0].text, /acme\/widget/);
  assert.doesNotMatch(mine.content[0].text, /contoso\/proj\/app/);
  assert.doesNotMatch(mine.content[0].text, new RegExp(second.id));
  assert.match(mine.content[0].text, /cursor=\d+/);

  const theirs = await call(two, 'list_tasks', { all: true });
  assert.match(theirs.content[0].text, /contoso\/proj\/app/);
  assert.doesNotMatch(theirs.content[0].text, /acme\/widget/);
});

test('start_task refuses a repository outside the token\'s scopes', async () => {
  const r = await call(one, 'start_task', { repo: 'contoso/proj/app', brief: 'do it' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /no azure credential with a matching scope/);
});

test('start_task queues inside the scope and reports the queue position', async () => {
  const r = await call(one, 'start_task', { repo: 'acme/other', brief: 'add a flag', title: 'flag' });
  assert.ok(!r.isError, r.content?.[0]?.text);
  assert.match(r.content[0].text, /queued: id=[0-9a-f]+ position=\d+/);
  assert.match(r.content[0].text, /acme\/other@main/);
});

test('get_steps is scoped to the token', async () => {
  const ok = await call(one, 'get_steps', { id: first.id });
  assert.match(ok.content[0].text, /queued by one/);
  const bad = await call(one, 'get_steps', { id: second.id });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /unknown task/);
});

test('wait_for_tasks answers at once for an already finished task', async () => {
  patchTask(first.id, { status: 'passed', finished_at: iso() });
  const r = await call(one, 'wait_for_tasks', { ids: [first.id], timeout_sec: 5 });
  assert.match(r.content[0].text, /already passed/);
  assert.match(r.content[0].text, /acme\/widget@main/);
});

test('wait_for_tasks does not report another token\'s task', async () => {
  const foreign = await call(one, 'wait_for_tasks', { ids: [second.id], timeout_sec: 5 });
  assert.match(foreign.content[0].text, /no tasks matched/);
  assert.doesNotMatch(foreign.content[0].text, /contoso/);

  const since = q.maxChange.get().seq;
  patchTask(second.id, { status: 'failed', reason: 'not yours', finished_at: iso() });
  const all = await call(one, 'wait_for_tasks', { since, timeout_sec: 1 });
  assert.match(all.content[0].text, /timeout/);
  assert.doesNotMatch(all.content[0].text, /contoso|not yours/);

  const ownSince = q.maxChange.get().seq;
  patchTask(first.id, { status: 'failed', reason: 'mine', finished_at: iso() });
  const own = await call(one, 'wait_for_tasks', { since: ownSince, timeout_sec: 1 });
  assert.match(own.content[0].text, new RegExp(`changed: ${first.id}`));
});
