import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const requests = [];
const api = http.createServer((req, res) => {
  requests.push({ url: req.url, authorization: req.headers.authorization });
  let body = '';
  req.on('data', chunk => { body += chunk.toString(); });
  req.on('end', () => {
    if (req.url === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ login: 'me' }));
    } else if (req.url.startsWith('/user/repos')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { full_name: 'me/alpha' },
        { full_name: 'acme/widget' },
        { full_name: 'me/Beta' },
        { full_name: 'acme/gadget' },
      ]));
    } else if (req.url.startsWith('/contoso/_apis/projects')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        value: [
          { name: 'Web' }
        ]
      }));
    } else if (req.url.startsWith('/contoso/Web/_apis/git/repositories')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        value: [
          { name: 'site' }
        ]
      }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    }
  });
});
await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-scan-'));
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');
process.env.GITHUB_API_BASE = `http://127.0.0.1:${api.address().port}`;
process.env.AZURE_BASE = `http://127.0.0.1:${api.address().port}`;

const { scanToken } = await import('../src/providers.js');

test('github scan', async () => {
  const result = await scanToken('github', 'pat-1');
  assert.equal(result.account, 'me');
  assert.deepEqual(result.suggestions, [
    { pattern: 'me/*', label: 'all 2 repositories of me' },
    { pattern: 'acme/*', label: 'all 2 repositories of acme' },
    { pattern: 'acme/gadget', label: 'acme/gadget' },
    { pattern: 'acme/widget', label: 'acme/widget' },
    { pattern: 'me/alpha', label: 'me/alpha' },
    { pattern: 'me/Beta', label: 'me/Beta' }
  ]);
  assert.equal(requests[0].authorization, 'Bearer pat-1');
});

test('azure scan', async () => {
  const result = await scanToken('azure', 'pat-2', { org: 'contoso' });
  assert.equal(result.account, 'contoso');
  assert.deepEqual(result.suggestions, [
    { pattern: 'contoso/*', label: 'all projects of contoso' },
    { pattern: 'contoso/Web/*', label: 'all repositories of contoso/Web' },
    { pattern: 'contoso/Web/site', label: 'contoso/Web/site' }
  ]);
});

test('azure scan without org rejects', async () => {
  try {
    await scanToken('azure', 'pat-2');
    assert.fail('Should have thrown');
  } catch (e) {
    assert.match(e.message, /organization/);
  }
});

test('cleanup', async () => {
  await new Promise(resolve => api.close(resolve));
});
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const requests = [];
const api = http.createServer((req, res) => {
  requests.push({ url: req.url, authorization: req.headers.authorization });
  let body = '';
  req.on('data', chunk => { body += chunk.toString(); });
  req.on('end', () => {
    if (req.url === '/user') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ login: 'me' }));
    } else if (req.url.startsWith('/user/repos')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { full_name: 'me/alpha' },
        { full_name: 'acme/widget' },
        { full_name: 'me/Beta' },
        { full_name: 'acme/gadget' },
      ]));
    } else if (req.url.startsWith('/contoso/_apis/projects')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        value: [
          { name: 'Web' }
        ]
      }));
    } else if (req.url.startsWith('/contoso/Web/_apis/git/repositories')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        value: [
          { name: 'site' }
        ]
      }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    }
  });
});
await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-scan-'));
process.env.MASTER_KEY = 'test-master-key-'.padEnd(48, 'x');
process.env.GITHUB_API_BASE = `http://127.0.0.1:${api.address().port}`;
process.env.AZURE_BASE = `http://127.0.0.1:${api.address().port}`;

const { scanToken } = await import('../src/providers.js');

test('github scan', async () => {
  const result = await scanToken('github', 'pat-1');
  assert.equal(result.account, 'me');
  assert.deepEqual(result.suggestions, [
    { pattern: 'me/*', label: 'all 2 repositories of me' },
    { pattern: 'acme/*', label: 'all 2 repositories of acme' },
    { pattern: 'acme/gadget', label: 'acme/gadget' },
    { pattern: 'acme/widget', label: 'acme/widget' },
    { pattern: 'me/alpha', label: 'me/alpha' },
    { pattern: 'me/Beta', label: 'me/Beta' }
  ]);
  assert.equal(requests[0].authorization, 'Bearer pat-1');
});

test('azure scan', async () => {
  const result = await scanToken('azure', 'pat-2', { org: 'contoso' });
  assert.equal(result.account, 'contoso');
  assert.deepEqual(result.suggestions, [
    { pattern: 'contoso/*', label: 'all projects of contoso' },
    { pattern: 'contoso/Web/*', label: 'all repositories of contoso/Web' },
    { pattern: 'contoso/Web/site', label: 'contoso/Web/site' }
  ]);
});

test('azure scan without org rejects', async () => {
  try {
    await scanToken('azure', 'pat-2');
    assert.fail('Should have thrown');
  } catch (e) {
    assert.match(e.message, /organization/);
  }
});

test('cleanup', async () => {
  await new Promise(resolve => api.close(resolve));
});
