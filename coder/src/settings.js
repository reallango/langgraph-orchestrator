// Task defaults: DEFAULT_SETTINGS overridden by rows in the settings table.
import { DEFAULT_SETTINGS } from './config.js';
import { q } from './db.js';

const BOOL_KEYS = new Set(['open_pr']);
const MINIMUMS = { max_files: 1, num_ctx: 512, task_timeout_min: 1 };

function coerce(key, raw) {
  const def = DEFAULT_SETTINGS[key];
  if (typeof def === 'boolean' || BOOL_KEYS.has(key)) {
    return /^(1|true|yes|on)$/i.test(String(raw)) ? 1 : 0;
  }
  if (typeof def === 'number') {
    const n = Math.floor(Number(raw));
    const min = MINIMUMS[key] ?? 0;
    return Number.isFinite(n) && n >= min ? n : def;
  }
  if (key === 'branch_prefix') {
    const value = String(raw);
    return /^[\w./-]{0,100}$/.test(value) && !value.startsWith('-') && !value.includes('..') && !value.includes('//')
      ? value : def;
  }
  return String(raw);
}

export function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of q.settings.all()) {
    if (row.key in DEFAULT_SETTINGS) out[row.key] = coerce(row.key, row.value);
  }
  return out;
}

export function setSettings(values) {
  for (const [key, raw] of Object.entries(values || {})) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    q.setSetting.run(key, String(coerce(key, raw)));
  }
  return getSettings();
}
