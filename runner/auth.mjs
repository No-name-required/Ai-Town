// HMAC request signing for Worker → runner host calls (Phase 3B, §5 of PHASE3B_SCOPE.md).
//
//   X-Runner-Timestamp: unix seconds
//   X-Runner-Nonce:     32 hex chars (128 bits), single use
//   X-Runner-Signature: hex(HMAC-SHA256(secret, timestamp + "\n" + nonce + "\n" + sha256hex(body)))
//
// The Worker implements the same algorithm in src/runner-host.js (Web Crypto) for M3.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SKEW_SECONDS = 60;
export const NONCE_WINDOW_MS = 120 * 1000;
export const MIN_SECRET_LENGTH = 32;

export function sha256hex(input) {
  return createHash('sha256').update(input ?? '').digest('hex');
}

export function signatureFor(secret, timestamp, nonce, body = '') {
  return createHmac('sha256', String(secret)).update(`${timestamp}\n${nonce}\n${sha256hex(body)}`).digest('hex');
}

// Build the three headers for an outgoing request. `nonce`/`timestamp` are injectable for tests.
export function signHeaders({ secret, body = '', timestamp = Math.floor(Date.now() / 1000), nonce = randomBytes(16).toString('hex') }) {
  const ts = String(timestamp);
  return {
    'x-runner-timestamp': ts,
    'x-runner-nonce': nonce,
    'x-runner-signature': signatureFor(secret, ts, nonce, body),
  };
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '');
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? String(headers[key] ?? '') : '';
}

// Verify an incoming request. `nonces` is a Map<nonce, seenAtMs> owned by the server (in-memory
// replay cache). Returns { ok: true } or { ok: false, reason } — reasons are for host-side logs only.
export function verifyRequest({ secret, headers, body = '', now = Date.now(), nonces = new Map() }) {
  if (!secret || String(secret).length < MIN_SECRET_LENGTH) return { ok: false, reason: 'not_configured' };
  const tsRaw = headerValue(headers, 'x-runner-timestamp').trim();
  const nonce = headerValue(headers, 'x-runner-nonce').trim();
  const sig = headerValue(headers, 'x-runner-signature').trim().toLowerCase();
  if (!tsRaw || !nonce || !sig) return { ok: false, reason: 'missing_headers' };
  if (!/^\d{1,12}$/.test(tsRaw)) return { ok: false, reason: 'bad_timestamp' };
  const ts = Number(tsRaw);
  if (Math.abs(Math.floor(now / 1000) - ts) > SKEW_SECONDS) return { ok: false, reason: 'stale_timestamp' };
  if (!/^[0-9a-f]{32}$/.test(nonce)) return { ok: false, reason: 'bad_nonce' };

  // prune old nonces, then reject replays inside the window
  for (const [n, at] of nonces) if (now - at > NONCE_WINDOW_MS) nonces.delete(n);
  if (nonces.has(nonce)) return { ok: false, reason: 'replayed_nonce' };

  const expected = signatureFor(secret, tsRaw, nonce, body);
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };

  nonces.set(nonce, now);
  return { ok: true };
}
