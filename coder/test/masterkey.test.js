import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-key-'));
delete process.env.MASTER_KEY;
delete process.env.MASTER_KEY_FILE;
const { config, ensureMasterKey, checkConfig } = await import('../src/config.js');

test('without MASTER_KEY a key is generated once into the key file and reused after a restart', () => {
  config.masterKey = '';
  config.keyFile = path.join(root, 'keys', 'master.key');
  assert.equal(ensureMasterKey(), 'generated');
  const first = config.masterKey;
  assert.ok(first.length >= 32);
  assert.deepEqual(checkConfig(), []);
  assert.equal(fs.readFileSync(config.keyFile, 'utf8').trim(), first);
  if (process.platform !== 'win32') assert.equal(fs.statSync(config.keyFile).mode & 0o777, 0o600);

  config.masterKey = ''; // a restart
  assert.equal(ensureMasterKey(), 'file');
  assert.equal(config.masterKey, first);
});

test('MASTER_KEY from the environment wins and no file is written', () => {
  config.masterKey = 'from-env-'.padEnd(40, 'k');
  config.keyFile = path.join(root, 'other', 'master.key');
  assert.equal(ensureMasterKey(), 'env');
  assert.equal(fs.existsSync(config.keyFile), false);
});

test('cleanup', () => fs.rmSync(root, { recursive: true, force: true }));
