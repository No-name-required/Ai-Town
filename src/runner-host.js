// ── Runner host client (Phase 3B, M3) ───────────────────────────────────────
// The Worker's client for the separate Python/FFmpeg runner host (runner/).
// The host lives on its own machine/container (Fly.io, Render, Railway, …) and
// runs fixed, reviewed jobs only. The Worker never sends code, paths, URLs or
// shell arguments — just a registered tool id (py.script, ffmpeg.probe,
// ffmpeg.transcode) and validated JSON arguments.
//
// Configuration (Worker variables / secrets, set by the owner in Cloudflare):
//   RUNNER_HOST_URL     https://runner.example.com   (public host; plain http
//                       is accepted only for loopback addresses in local tests)
//   RUNNER_HOST_SECRET  shared secret, at least 32 characters
// No host URL or secret is ever returned to the browser, logged or put in an
// error message.
//
// Every request is signed exactly like runner/auth.mjs verifies it:
//   X-Runner-Timestamp: unix seconds
//   X-Runner-Nonce:     32 hex chars (128 bits), single use
//   X-Runner-Signature: hex(HMAC-SHA256(secret, ts + "\n" + nonce + "\n" + sha256hex(body)))
//
// Routes used: GET /v1/manifest (cached 5 min) and POST /v1/run.

export const HOST_TOOL_ID_RE = /^(?:py|ffmpeg|clip)\.[a-z0-9][a-z0-9._-]{0,40}$/;
export const HOST_RUNTIMES = ['runner-python', 'runner-ffmpeg', 'runner-clip'];
export const MIN_HOST_SECRET_LENGTH = 32;
export const HOST_CACHE_TTL_MS = 5 * 60 * 1000;
export const HOST_TIMEOUT_MS = 25000;
export const HOST_MAX_TIMEOUT_MS = 180000; // the clip.youtube job downloads and encodes for longer
export const HOST_MANIFEST_TIMEOUT_MS = 6000;
// Phase 4 Stage 2: the 9:16 render preset returns up to 1.2 MB of video as
// base64 (~1.6 M chars). The Side Hustle clip job returns up to 12 MB of video
// (~16 M chars), so the cap covers that plus the JSON envelope.
export const MAX_HOST_RESPONSE_CHARS = 18 * 1024 * 1024;
export const MAX_HOST_BODY_CHARS = 24 * 1024;
const MAX_HOST_TOOLS = 12;
const MAX_SCHEMA_PROPS = 20;

export class RunnerHostError extends Error {
  constructor(code, message, status = 502) { super(message); this.name = 'RunnerHostError'; this.code = code; this.status = status; }
}

// ── Web Crypto helpers (Workers + modern browsers + Node 18+) ───────────────
function webCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new RunnerHostError('runner_host_unreachable', 'Web Crypto is not available in this runtime.', 502);
  return c;
}

export async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  const digest = await webCrypto().subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await webCrypto().subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await webCrypto().subtle.sign('HMAC', key, enc.encode(String(message)));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomNonce() {
  const buf = new Uint8Array(16);
  webCrypto().getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Same string the host signs: timestamp + "\n" + nonce + "\n" + sha256hex(body).
export async function hostSignature(secret, timestamp, nonce, body = '') {
  return hmacHex(secret, `${timestamp}\n${nonce}\n${await sha256Hex(body)}`);
}

// Build the three signing headers. timestamp/nonce are injectable for tests.
export async function signHostRequest({ secret, body = '', timestamp = Math.floor(Date.now() / 1000), nonce = randomNonce() }) {
  const ts = String(timestamp);
  return {
    'x-runner-timestamp': ts,
    'x-runner-nonce': nonce,
    'x-runner-signature': await hostSignature(secret, ts, nonce, body),
  };
}

// ── configuration guard ──────────────────────────────────────────────────────
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Local copy of the private-destination guard from runner.js (kept here to
// avoid a circular import; runner.js re-exports its own isPrivateHost).
function hostIsPrivate(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (!h.includes('.') && !h.includes(':')) return true;
  if (IPV4_RE.test(h)) {
    const o = h.split('.').map(Number);
    if (o.some((n) => n > 255)) return true;
    const [a, b] = o;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && o[2] === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || /^(0:){7}0?1$/.test(h) || /^(0:){7}0$/.test(h)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
    if (h.startsWith('::ffff:')) return hostIsPrivate(h.slice(7));
    return false;
  }
  return false;
}

// Read RUNNER_HOST_URL + RUNNER_HOST_SECRET. Returns { configured, problem, base, secret }.
// `problem` is for Worker-side diagnostics only and never contains the secret or
// the configured URL; callers surface a fixed generic message to clients.
export function readRunnerHostConfig(env) {
  const rawUrl = typeof env?.RUNNER_HOST_URL === 'string' ? env.RUNNER_HOST_URL.trim() : '';
  const secret = typeof env?.RUNNER_HOST_SECRET === 'string' ? env.RUNNER_HOST_SECRET.trim() : '';
  if (!rawUrl && !secret) return { configured: false, problem: 'RUNNER_HOST_URL and RUNNER_HOST_SECRET are not set.', base: '', secret: '' };
  if (!rawUrl) return { configured: false, problem: 'RUNNER_HOST_URL is not set.', base: '', secret: '' };
  if (!secret) return { configured: false, problem: 'RUNNER_HOST_SECRET is not set.', base: '', secret: '' };
  if (secret.length < MIN_HOST_SECRET_LENGTH) return { configured: false, problem: `RUNNER_HOST_SECRET is shorter than ${MIN_HOST_SECRET_LENGTH} characters.`, base: '', secret: '' };
  let u;
  try { u = new URL(rawUrl); } catch { return { configured: false, problem: 'RUNNER_HOST_URL is not a valid URL.', base: '', secret: '' }; }
  if (u.username || u.password) return { configured: false, problem: 'RUNNER_HOST_URL must not contain credentials.', base: '', secret: '' };
  if (u.search || u.hash || (u.pathname && u.pathname !== '/')) return { configured: false, problem: 'RUNNER_HOST_URL must be just the origin (scheme + host + optional port), with no path, query or hash.', base: '', secret: '' };
  const loop = LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  if (u.protocol === 'https:') {
    if (hostIsPrivate(u.hostname)) return { configured: false, problem: 'RUNNER_HOST_URL must point to a public host, not a private or internal address.', base: '', secret: '' };
  } else if (u.protocol === 'http:') {
    // Plain http is only for local development against a loopback runner host.
    if (!loop) return { configured: false, problem: 'RUNNER_HOST_URL must use https:// (plain http is allowed only for loopback hosts in local tests).', base: '', secret: '' };
  } else {
    return { configured: false, problem: 'RUNNER_HOST_URL must use https://.', base: '', secret: '' };
  }
  return { configured: true, problem: '', base: u.origin, secret };
}

// ── manifest cache ───────────────────────────────────────────────────────────
const hostCache = new Map(); // base URL -> { at, tools, version }
export function resetRunnerHostCache() { hostCache.clear(); }

const clampMs = (v, fallback) => { const n = Number(v); return Number.isFinite(n) ? Math.max(50, Math.min(HOST_MAX_TIMEOUT_MS, n)) : fallback; };

// Host messages are shown to users: strip control characters, hide any links
// the host might have echoed and clip to a sane length.
export function maskHostMessage(text, max = 300) {
  let s = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/https?:\/\/\S+/gi, '[link]').replace(/\s+/g, ' ').trim();
  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s;
}

function isRedirect(status) { return status >= 300 && status < 400; }

function mapHostError(status, json, toolId) {
  const err = typeof json?.error === 'string' ? json.error : '';
  const msg = maskHostMessage(json?.message || '');
  if (status === 401 || err === 'unauthorized' || err === 'forbidden') {
    return new RunnerHostError('runner_host_unauthorized', 'The runner host rejected the Worker’s signature. Check that RUNNER_HOST_SECRET matches the runner host secret.', 502);
  }
  if (status === 400 || err === 'invalid_args' || err === 'bad_json' || err === 'bad_request') {
    return new RunnerHostError('invalid_args', msg || 'The runner host rejected the arguments.', 400);
  }
  if (status === 404 || err === 'not_found') {
    return new RunnerHostError('unknown_tool', `The runner host does not offer “${toolId}” right now.`, 404);
  }
  if (status === 413 || err === 'too_large') {
    return new RunnerHostError('too_large', msg || 'The result is too large to return (over the runner host’s limit).', 413);
  }
  if (status === 429 || err === 'rate_limited') {
    return new RunnerHostError('rate_limited', msg || 'The runner host is rate limited; wait a moment and retry.', 429);
  }
  if (status === 503 || err === 'runner_busy') {
    return new RunnerHostError('runner_busy', msg || 'The runner host is busy; try again shortly.', 503);
  }
  if (status === 504 || err === 'runner_timeout') {
    return new RunnerHostError('runner_timeout', msg || 'The runner job took too long and was stopped.', 504);
  }
  if (err === 'runner_job_error') {
    return new RunnerHostError('runner_job_error', msg || 'The runner job failed on the host.', 502);
  }
  return new RunnerHostError('runner_host_unreachable', msg && status >= 400 && status < 500 ? msg : `The runner host returned an unexpected reply (${status}).`, 502);
}

// ── manifest sanitising ──────────────────────────────────────────────────────
function sanitizeHostSchema(schema) {
  const out = { type: 'object', properties: {}, required: [] };
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return out;
  const src = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties : {};
  const keys = Object.keys(src).slice(0, MAX_SCHEMA_PROPS);
  for (const key of keys) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/.test(key)) continue;
    const p = src[key];
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const type = ['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(p.type) ? p.type : 'string';
    const clean = { type };
    if (typeof p.description === 'string' && p.description.trim()) clean.description = p.description.slice(0, 200);
    if (Array.isArray(p.enum)) {
      const vals = p.enum.filter((v) => typeof v === 'string' && v.length <= 80).slice(0, 30);
      if (vals.length) clean.enum = vals;
    }
    if (Number.isFinite(p.minimum)) clean.minimum = p.minimum;
    if (Number.isFinite(p.maximum)) clean.maximum = p.maximum;
    out.properties[key] = clean;
  }
  if (Array.isArray(schema.required)) {
    const req = [];
    for (const k of schema.required) {
      if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(out.properties, k) && !req.includes(k)) req.push(k);
      if (req.length >= MAX_SCHEMA_PROPS) break;
    }
    out.required = req;
  }
  return out;
}

export function sanitizeHostTool(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const id = typeof d.id === 'string' ? d.id.trim() : '';
  if (!HOST_TOOL_ID_RE.test(id)) return null;
  const family = id.startsWith('py.') ? 'runner-python' : id.startsWith('clip.') ? 'runner-clip' : 'runner-ffmpeg';
  const runtime = HOST_RUNTIMES.includes(d.runtime) ? d.runtime : null;
  if (!runtime || runtime !== family) return null; // a host manifest cannot claim the wrong runtime family
  return {
    id,
    name: String(d.name || id).slice(0, 60),
    icon: String(d.icon || '🐍').slice(0, 4),
    category: String(d.category || 'Runner').slice(0, 30),
    runtime,
    approval: 'ask', // Python/FFmpeg jobs always ask the owner by default; the owner can change it in the Tool Library
    timeoutMs: Number.isFinite(d.timeoutMs) ? Math.max(1000, Math.min(HOST_MAX_TIMEOUT_MS, d.timeoutMs)) : HOST_TIMEOUT_MS,
    description: String(d.description || '').slice(0, 400),
    inputSchema: sanitizeHostSchema(d.inputSchema),
  };
}

// ── host requests ────────────────────────────────────────────────────────────
async function hostFetch(cfg, method, route, body, fetchImpl, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const signed = await signHostRequest({ secret: cfg.secret, body: method === 'POST' ? body : '' });
    const headers = { Accept: 'application/json', ...signed };
    if (method === 'POST') headers['Content-Type'] = 'application/json';
    return await fetchImpl(cfg.base + route, { method, headers, body: method === 'POST' ? body : undefined, redirect: 'manual', signal: ctrl.signal });
  } finally { clearTimeout(timer); }
}

async function fetchHostManifest(cfg, fetchImpl, timeoutMs) {
  let res;
  try { res = await hostFetch(cfg, 'GET', '/v1/manifest', '', fetchImpl, timeoutMs); }
  catch (err) {
    if (err && err.name === 'AbortError') throw new RunnerHostError('runner_host_unreachable', `The runner host did not answer the manifest request within ${Math.round(timeoutMs / 1000)}s.`, 502);
    throw new RunnerHostError('runner_host_unreachable', 'Could not reach the runner host.', 502);
  }
  if (isRedirect(res.status)) { try { await res.body?.cancel?.(); } catch {} throw new RunnerHostError('runner_host_unreachable', 'The runner host answered with a redirect, which is not allowed.', 502); }
  let text;
  try { text = await res.text(); } catch { throw new RunnerHostError('runner_host_unreachable', 'Could not read the runner host manifest reply.', 502); }
  if (text.length > MAX_HOST_RESPONSE_CHARS) throw new RunnerHostError('runner_host_unreachable', 'The runner host sent too large a manifest reply.', 502);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (res.status === 401) throw mapHostError(401, json, '');
  if (!res.ok || !json || json.ok !== true) throw mapHostError(res.status, json, '');
  if (!Array.isArray(json.tools)) throw new RunnerHostError('runner_host_unreachable', 'The runner host sent an unexpected manifest reply.', 502);
  const tools = []; const seen = new Set();
  for (const raw of json.tools.slice(0, MAX_HOST_TOOLS)) {
    const t = sanitizeHostTool(raw);
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    tools.push(t);
  }
  return { tools, version: typeof json.version === 'string' ? json.version.slice(0, 20) : '' };
}

// Cached list of host tools. Never throws: { configured, online, tools, version }.
// `opts.fresh` skips a fresh cache entry (used after a miss, to pick up a newly
// allowlisted media source). On failure the last good list is kept (TTL dropped
// so the next load retries) with online:false.
export async function listHostTools(env, fetchImpl = fetch, opts = {}) {
  const cfg = readRunnerHostConfig(env);
  if (!cfg.configured) return { configured: false, online: false, tools: [], version: '', error: 'runner_host_not_configured', message: 'The Python/FFmpeg runner host is not connected: RUNNER_HOST_URL and RUNNER_HOST_SECRET are not set on this Worker.' };
  const timeoutMs = clampMs(opts.timeoutMs, HOST_MANIFEST_TIMEOUT_MS);
  const cached = hostCache.get(cfg.base);
  if (!opts.fresh && cached && cached.at > 0 && Date.now() - cached.at < HOST_CACHE_TTL_MS) {
    return { configured: true, online: true, tools: cached.tools, version: cached.version, error: '', message: '' };
  }
  try {
    const out = await fetchHostManifest(cfg, fetchImpl, timeoutMs);
    hostCache.set(cfg.base, { at: Date.now(), tools: out.tools, version: out.version });
    return { configured: true, online: true, tools: out.tools, version: out.version, error: '', message: '' };
  } catch (err) {
    // Keep the failure reason (already a fixed, scrubbed message) so a run can
    // report runner_host_unreachable / runner_host_unauthorized instead of
    // pretending the tool does not exist.
    const code = err instanceof RunnerHostError ? err.code : 'runner_host_unreachable';
    const message = err instanceof RunnerHostError ? err.message : 'Could not reach the runner host.';
    if (cached) { cached.at = 0; return { configured: true, online: false, tools: cached.tools, version: cached.version, error: code, message }; }
    return { configured: true, online: false, tools: [], version: '', error: code, message };
  }
}

// Like getHostTool, but also says whether the host answered at all and why not.
// Returns { configured, online, error, message, tool }.
export async function getHostToolState(env, toolId, fetchImpl = fetch, opts = {}) {
  const id = String(toolId || '');
  const out = await listHostTools(env, fetchImpl, opts);
  const tool = HOST_TOOL_ID_RE.test(id) ? out.tools.find((t) => t.id === id) || null : null;
  return { configured: out.configured, online: out.online, error: out.error || '', message: out.message || '', tool };
}

export async function getHostTool(env, toolId, fetchImpl = fetch, opts = {}) {
  return (await getHostToolState(env, toolId, fetchImpl, opts)).tool;
}

// Call one registered job on the runner host. Throws RunnerHostError with the
// agreed codes: runner_host_not_configured 503, unknown_tool 404, invalid_args
// 400, runner_host_unauthorized/runner_host_unreachable 502, rate_limited 429,
// runner_busy 503, runner_timeout 504, runner_job_error 502, too_large 413.
export async function callHostTool(env, toolId, args, fetchImpl = fetch, opts = {}) {
  const cfg = readRunnerHostConfig(env);
  if (!cfg.configured) throw new RunnerHostError('runner_host_not_configured', 'The Python/FFmpeg runner host is not connected: RUNNER_HOST_URL and RUNNER_HOST_SECRET are not set on this Worker.', 503);
  const id = String(toolId || '');
  if (!HOST_TOOL_ID_RE.test(id)) throw new RunnerHostError('unknown_tool', `Unknown runner host tool “${id}”.`, 404);
  let body;
  try { body = JSON.stringify({ toolId: id, args: args && typeof args === 'object' && !Array.isArray(args) ? args : {} }); }
  catch { throw new RunnerHostError('invalid_args', 'The arguments could not be serialised as JSON.', 400); }
  if (body.length > MAX_HOST_BODY_CHARS) throw new RunnerHostError('too_large', `The arguments are too large for the runner host (max ${Math.floor(MAX_HOST_BODY_CHARS / 1024)} KB).`, 413);
  const timeoutMs = clampMs(opts.timeoutMs, HOST_TIMEOUT_MS);
  const started = Date.now();
  let res;
  try { res = await hostFetch(cfg, 'POST', '/v1/run', body, fetchImpl, timeoutMs); }
  catch (err) {
    if (err && err.name === 'AbortError') throw new RunnerHostError('runner_timeout', `The runner host did not answer within ${Math.round(timeoutMs / 1000)}s. The job may still be running on the host — wait a moment before retrying.`, 504);
    throw new RunnerHostError('runner_host_unreachable', 'Could not reach the runner host.', 502);
  }
  if (isRedirect(res.status)) { try { await res.body?.cancel?.(); } catch {} throw new RunnerHostError('runner_host_unreachable', 'The runner host answered with a redirect, which is not allowed.', 502); }
  let text;
  try { text = await res.text(); } catch { throw new RunnerHostError('runner_host_unreachable', 'Could not read the runner host reply.', 502); }
  if (text.length > MAX_HOST_RESPONSE_CHARS) throw new RunnerHostError('runner_host_unreachable', 'The runner host reply is larger than the Worker accepts.', 502);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok || !json || json.ok !== true) throw mapHostError(res.status, json, id);
  if (json.toolId !== undefined && json.toolId !== id) throw new RunnerHostError('runner_host_unreachable', 'The runner host replied for a different tool.', 502);
  const runtime = HOST_RUNTIMES.includes(json.runtime) ? json.runtime : (id.startsWith('py.') ? 'runner-python' : id.startsWith('clip.') ? 'runner-clip' : 'runner-ffmpeg');
  return { runtime, result: json.result ?? null, ms: Date.now() - started };
}
