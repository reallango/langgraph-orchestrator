// Encryption of stored secrets (repository tokens) with AES-256-GCM. The key is derived from MASTER_KEY, which is
// only ever held by this process. Ciphertext format: v1.<iv>.<tag>.<data>, each part base64url.
import crypto from 'node:crypto';

let key = null;
export function setMasterKey(master) {
  key = crypto.createHash('sha256').update(`local-coder:${master}`).digest();
}

export function encrypt(plain) {
  if (!key) throw new Error('master key not set');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv, c.getAuthTag(), data].map(x => (typeof x === 'string' ? x : x.toString('base64url'))).join('.');
}

export function decrypt(stored) {
  if (!key) throw new Error('master key not set');
  const [v, iv, tag, data] = String(stored).split('.');
  if (v !== 'v1' || !iv || !tag || data === undefined) throw new Error('unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
}

export const sha256hex = s => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (prefix = 'lc_') => prefix + crypto.randomBytes(24).toString('base64url');
