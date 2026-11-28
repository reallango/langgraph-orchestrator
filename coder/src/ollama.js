// Ollama helpers: health, model list and the context-sized model variant the engine uses.
// Ollama's OpenAI endpoint ignores num_ctx, so every machine gets a `from` model copy with num_ctx/num_predict set.
import { config } from './config.js';

export function base(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function sanitizeModel(model) {
  return String(model || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function variantName(model, numCtx) {
  const k = Math.max(1, Math.round(Number(numCtx) / 1024));
  return `lc-${sanitizeModel(model)}-${k}k`;
}

export function numPredict(capabilities) {
  return Array.isArray(capabilities) && capabilities.includes('thinking') ? 8192 : 4096;
}

async function request(url, { method = 'GET', body, timeoutMs = config.ollamaTimeoutMs } = {}) {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}: ${text.slice(0, 300)}`);
  try { return text ? JSON.parse(text) : {}; } catch { return { raw: text }; }
}

export async function tags(baseUrl) {
  const data = await request(`${base(baseUrl)}/api/tags`);
  return (data.models || []).map(m => m.name || m.model).filter(Boolean);
}

export async function show(baseUrl, model) {
  return request(`${base(baseUrl)}/api/show`, { method: 'POST', body: { model } });
}

export async function createVariant(baseUrl, { model, from, numCtx, predict }) {
  return request(`${base(baseUrl)}/api/create`, {
    method: 'POST',
    body: { model, from, parameters: { num_ctx: Number(numCtx), num_predict: Number(predict) }, stream: false },
    timeoutMs: Math.max(config.ollamaTimeoutMs, 120_000),
  });
}

// Creates (or recreates) the variant and returns { variant, numPredict, capabilities }.
export async function ensureVariant(machine, numCtx) {
  if (!machine?.model) throw new Error('no model selected for this machine');
  const name = variantName(machine.model, numCtx);
  const info = await show(machine.base_url, machine.model);
  const capabilities = Array.isArray(info.capabilities) ? info.capabilities : [];
  const predict = numPredict(capabilities);
  await createVariant(machine.base_url, { model: name, from: machine.model, numCtx, predict });
  return { variant: name, numPredict: predict, capabilities };
}

export async function pollHealth(machine) {
  try {
    const models = await tags(machine.base_url);
    return { healthy: true, error: null, models };
  } catch (e) {
    const msg = e?.name === 'TimeoutError' ? `no answer within ${config.ollamaTimeoutMs} ms` : String(e.message || e);
    return { healthy: false, error: msg.slice(0, 300), models: [] };
  }
}
