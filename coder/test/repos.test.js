import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const requests = [];
const api = http.createServer((req, res) => {
  requests.push({ url: req.url, authorization: req.headers.authorization });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify([
    { full_name: 'acme/widget' },
    { full_name: 'other/secret' },
  ]));
});
await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-repos-'));
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');
process.env.GITHUB_API_BASE = `http://127.0.0.1:${api.address().port}`;

const { db, q } = await import('../src/db.js');
const { setMasterKey, encrypt, sha256hex } = await import('../src/secrets.js');
const { listReposFor } = await import('../src/tasks.js');

setMasterKey(process.env.MASTER_KEY);
const iso = () => new Date().toISOString();
db.exec('DELETE FROM credentials; DELETE FROM ai_tokens; DELETE FROM token_credentials;');
q.insertCredential.run('c-gh', 'github', 'github', encrypt('pat-gh'), JSON.stringify(['acme/*']), iso());
q.insertToken.run('tok-1', 'one', sha256hex('token-one'), 'token-one'.slice(0, 8), iso());
q.addTokenCred.run('tok-1', 'c-gh');
const token = q.token.get('tok-1');

test('list_repos decrypts the stored credential and filters by scope', async () => {
  const repos = await listReposFor(token, '');
  assert.deepEqual(repos, ['acme/widget']);
  assert.equal(requests[0].authorization, 'Bearer pat-gh');
  assert.match(requests[0].url, /^\/user\/repos\?/);
});

test('an admin listing uses every credential', async () => {
  const repos = await listReposFor(null, 'widget');
  assert.deepEqual(repos, ['acme/widget']);
});

test('cleanup', async () => {
  await new Promise(resolve => api.close(resolve));
  db.close();
});
