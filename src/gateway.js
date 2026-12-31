// ── Model Gateway client (browser side) ─────────────────────────────────────
// Agents and the Testing Centre share this one gateway. Every provider call
// goes through the same-origin Worker routes (/api/providers, /api/models,
// /api/chat); API keys live only in Cloudflare Worker secrets and never reach
// this file, localStorage, sessionStorage or the bundle.
//
// If the live catalogue cannot be loaded (e.g. the Freecode preview has no
// outbound network), a clearly-labelled dated snapshot is used instead — the
// UI always shows where the list came from.

import { SNAPSHOT_MODELS, SNAPSHOT_AT } from './model-snapshot.js';

async function requestJson(path, opts = {}, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(path, { ...opts, headers: { Accept: 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) }, signal: ctrl.signal });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, ok: res.ok, body };
  } finally { clearTimeout(timer); }
}

// Who can the gateway talk to, and which providers are already connected?
export async function fetchProviders() {
  try {
    const r = await requestJson('/api/providers');
    if (r.ok && r.body?.ok && Array.isArray(r.body.providers)) return { ok: true, providers: r.body.providers, gateway: true };
    return { ok: false, providers: [], gateway: false, error: r.body?.message || `Provider list failed (${r.status}).` };
  } catch {
    return { ok: false, providers: [], gateway: false, error: 'Model Gateway unreachable — open the published site (the Freecode preview cannot reach it).' };
  }
}

// Live provider catalogue, with a labelled offline snapshot fallback.
export async function fetchModels(providerId = 'openrouter', { fresh = false } = {}) {
  try {
    const r = await requestJson(`/api/models?provider=${encodeURIComponent(providerId)}${fresh ? '&fresh=1' : ''}`, {}, 30000);
    if (r.ok && r.body?.ok && Array.isArray(r.body.models) && r.body.models.length) {
      return { ok: true, models: r.body.models, source: 'live', fetchedAt: r.body.fetchedAt || Date.now(), error: null };
    }
    return { ok: true, models: SNAPSHOT_MODELS, source: 'snapshot', fetchedAt: Date.parse(SNAPSHOT_AT), error: r.body?.message || `Live catalogue unavailable (${r.status}).` };
  } catch {
    return { ok: true, models: SNAPSHOT_MODELS, source: 'snapshot', fetchedAt: Date.parse(SNAPSHOT_AT), error: 'Model Gateway unreachable, so an offline snapshot is shown.' };
  }
}

// One chat completion through the gateway. Never carries a key.
// Returns { ok:true, data, ms } or { ok:false, error:{ code, message, status, retryAfter } }.
export async function gatewayChat({ provider = 'openrouter', ...payload }) {
  try {
    const r = await requestJson('/api/chat', { method: 'POST', body: JSON.stringify({ provider, ...payload }) }, 65000);
    const b = r.body;
    if (r.ok && b?.ok) return { ok: true, data: b.data, ms: Number.isFinite(b.ms) ? b.ms : null, provider: b.provider || provider };
    return {
      ok: false,
      error: {
        code: b?.error || `http_${r.status}`,
        message: b?.message || `The gateway returned ${r.status}.`,
        status: r.status,
        retryAfter: Number.isFinite(b?.retryAfter) ? b.retryAfter : null,
        keyEnv: b?.keyEnv || null,
      },
    };
  } catch {
    return { ok: false, error: { code: 'network', message: 'Could not reach the Model Gateway (offline or the request was aborted).', status: 0, retryAfter: null } };
  }
}

// ── small shared formatters ──────────────────────────────────────────────────
export function fmtUsd(n) {
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '$0.00';
  if (n < 0.0001) return `$${n.toFixed(8).replace(/0+$/, '')}`;
  if (n < 1) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}
export const fmtTokens = (n) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('en-US') : '—');
export function fmtMs(n) {
  if (!Number.isFinite(n)) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}
export function fmtContext(n) {
  if (!Number.isFinite(n) || !n) return '—';
  return n >= 1000000 ? `${(n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1)}M` : `${Math.round(n / 1000)}k`;
}
export function pricePerMillion(pricing) {
  const p = Number(pricing?.prompt) || 0, c = Number(pricing?.completion) || 0;
  if (p === 0 && c === 0) return 'Free';
  return `$${(p * 1e6).toFixed(2)} / $${(c * 1e6).toFixed(2)} per 1M tok`;
}
export function fmtWhen(ts) {
  if (!ts) return '—';
  try { return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return '—'; }
}

// Estimated cost of one call in USD. Uses the provider-reported cost when the
// gateway returned it, otherwise token counts × the provider's published price.
export function estimateCost(model, usage) {
  const u = usage || {};
  if (Number.isFinite(u.cost) && u.cost >= 0) return { usd: u.cost, estimated: false };
  const p = Number(model?.pricing?.prompt) || 0, c = Number(model?.pricing?.completion) || 0;
  return { usd: (Number(u.prompt_tokens) || 0) * p + (Number(u.completion_tokens) || 0) * c, estimated: true };
}
