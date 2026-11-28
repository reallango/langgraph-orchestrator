import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const { setMasterKey, encrypt, decrypt, sha256hex, randomToken } = await import('../src/secrets.js');

setMasterKey('test-master-key-'.padEnd(48, 'x'));

test('secrets round trip', () => {
  const secret = 'ghp_example_personal_access_token';
  const stored = encrypt(secret);
  assert.match(stored, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.notEqual(stored, secret);
  assert.equal(decrypt(stored), secret);
  assert.notEqual(encrypt(secret), stored); // fresh IV each time
});

test('tampered ciphertext is rejected', () => {
  const stored = encrypt('hello');
  const parts = stored.split('.');
  const data = Buffer.from(parts[3], 'base64url');
  data[0] ^= 1;
  parts[3] = data.toString('base64url');
  assert.throws(() => decrypt(parts.join('.')));
});

test('hashes and tokens', () => {
  assert.equal(sha256hex('abc'), crypto.createHash('sha256').update('abc').digest('hex'));
  const token = randomToken();
  assert.ok(token.startsWith('lc_'));
  assert.ok(token.length > 20);
  assert.notEqual(token, randomToken());
});
