// ── Tool Runner (Phase 3, step 1) ────────────────────────────────────────────
// Server-side execution for runner tools. Lives in the same Worker as the
// Model Gateway, behind the same-origin routes /api/tools (catalog) and
// /api/tools/run (execute). The browser never picks a URL, a header or a tool
// that is not in the server-side catalog below.
//
//   runner-http  Fetch an https:// URL on an allowlisted host. The allowlist
//                comes from the RUNNER_HTTP_ALLOW Worker variable, e.g.
//                "api.open-meteo.com, *.wikipedia.org". No hosts = tool hidden.
//   mcp          Call a tool on an MCP server (Streamable HTTP transport).
//                Servers come from the RUNNER_MCP_SERVERS Worker secret/variable,
//                a JSON list like:
//                [{ "id": "weather", "label": "Weather MCP",
//                   "url": "https://mcp.example.com/mcp",
//                   "authEnv": "RUNNER_MCP_WEATHER_TOKEN" }]
//                The token itself stays in the Worker secret named by authEnv
//                (names must start with RUNNER_MCP_ so the gateway key can
//                never be borrowed). Tools are discovered with tools/list and
//                called with tools/call; nothing is cached on the client.
//
//   runner-python / runner-ffmpeg (Phase 3B, M3)
//                Python script and FFmpeg jobs run on the separate runner host
//                (runner/), which the Worker reaches through runner-host.js with
//                signed requests. RUNNER_HOST_URL + RUNNER_HOST_SECRET configure
//                it; the host's /v1/manifest supplies the py.* / ffmpeg.* tools.
//                No host configured = those ids answer 503 runner_host_not_configured.

import { listHostTools, getHostToolState, callHostTool, readRunnerHostConfig, RunnerHostError, HOST_MANIFEST_TIMEOUT_MS } from './runner-host.js';

export const HTTP_FETCH_ID = 'http.fetch';
export const MCP_PROTOCOL = '2025-03-26';

const TOOL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,48}$/;
const MAX_TOOLS = 80;
const MAX_SERVERS = 8;
const HTTP_TIMEOUT_MS = 15000;
const MCP_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 200 * 1024;
const MAX_RESULT_CHARS = 12000;
const MAX_BODY_CHARS = 8000;
const MCP_CACHE_TTL_MS = 5 * 60 * 1000;

const mcpCache = new Map(); // server id -> { at, tools: [{ id, remote, manifest }] }

export function resetRunnerCache() { mcpCache.clear(); }

export class RunnerError extends Error {
  constructor(code, message, status = 502) { super(message); this.name = 'RunnerError'; this.code = code; this.status = status; }
}

// ── RUNNER_HTTP_ALLOW: comma/space separated hosts ("api.example.com, *.example.org") ──
export function readHttpAllow(env) {
  const raw = typeof env?.RUNNER_HTTP_ALLOW === 'string' ? env.RUNNER_HTTP_ALLOW : '';
  const out = [];
  for (const part of raw.split(/[\s,]+/)) {
    const h = part.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
    // Public hostnames only: at least two labels (single-label LAN names are never useful here)
    if (h && h.length <= 200 && /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(h) && !out.includes(h)) out.push(h);
    if (out.length >= 50) break;
  }
  return out;
}

export function hostAllowed(hostname, patterns) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  return (patterns || []).some((p) => (p.startsWith('*.') ? h.length > p.length - 1 && h.endsWith(p.slice(1)) : h === p));
}

// Private / loopback / link-local / LAN destinations are never called, even if
// someone allowlists them: the runner only talks to public internet hosts.
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
export function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (!h.includes('.') && !h.includes(':')) return true; // bare single-label names only resolve on internal networks
  if (IPV4_RE.test(h)) {
    const o = h.split('.').map(Number);
    if (o.some((n) => n > 255)) return true;
    const [a, b] = o;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;            // this-network, private, loopback, multicast/reserved
    if (a === 100 && b >= 64 && b <= 127) return true;                        // carrier-grade NAT
    if (a === 169 && b === 254) return true;                                  // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;                         // private
    if (a === 192 && b === 168) return true;                                  // private
    if (a === 192 && b === 0 && o[2] === 0) return true;                      // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true;                     // benchmarking
    return false;
  }
  if (h.includes(':')) { // IPv6 literal
    if (h === '::1' || h === '::' || /^(0:){7}0?1$/.test(h) || /^(0:){7}0$/.test(h)) return true;
    if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true; // unique-local / link-local
    if (h.startsWith('::ffff:')) return isPrivateHost(h.slice(7));            // IPv4-mapped IPv6
    return false;
  }
  return false;
}

// Returns { url } or { error }. Only https, no embedded credentials, public host on the allowlist.
export function checkHttpUrl(raw, patterns) {
  let u;
  try { u = new URL(String(raw || '')); } catch { return { error: 'That is not a valid URL.' }; }
  if (u.protocol !== 'https:') return { error: 'Only https:// URLs can be fetched by the tool runner.' };
  if (u.username || u.password) return { error: 'URLs with embedded credentials are not allowed.' };
  if (isPrivateHost(u.hostname)) return { error: `Host "${u.hostname}" is a private or internal address; the tool runner never calls those.` };
  if (!hostAllowed(u.hostname, patterns)) return { error: `Host "${u.hostname}" is not on the runner's allowlist (RUNNER_HTTP_ALLOW).` };
  return { url: u };
}

// ── rate limit: one bucket per Worker isolate (30 runner calls per minute) ──
export const RATE_WINDOW_MS = 60 * 1000;
export const RATE_MAX_RUNS = 30;
let rateBucket = { start: 0, count: 0 };
export function resetRunnerRateLimit() { rateBucket = { start: 0, count: 0 }; }
export function checkRunnerRateLimit(now = Date.now()) {
  if (!Number.isFinite(rateBucket.start) || now - rateBucket.start >= RATE_WINDOW_MS || now < rateBucket.start) rateBucket = { start: now, count: 0 };
  if (rateBucket.count >= RATE_MAX_RUNS) {
    const retryAfter = Math.max(1, Math.ceil((rateBucket.start + RATE_WINDOW_MS - now) / 1000));
    return { ok: false, code: 'rate_limited', message: `The tool runner is rate limited (${RATE_MAX_RUNS} runs per minute). Try again in ${retryAfter}s.`, retryAfter };
  }
  rateBucket.count += 1;
  return { ok: true, remaining: RATE_MAX_RUNS - rateBucket.count };
}

// ── argument validation (same JSON-schema subset as the browser gate) ──────
export function validateRunnerArgs(schema, args) {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['Arguments must be a JSON object, e.g. { "url": "https://…" }'];
  for (const key of schema.required || []) {
    const v = args[key];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) errors.push(`Missing required field "${key}"`);
  }
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    if (prop.type === 'string' && typeof v !== 'string') { errors.push(`"${key}" must be text`); continue; }
    if ((prop.type === 'number' || prop.type === 'integer') && (typeof v !== 'number' || !Number.isFinite(v))) { errors.push(`"${key}" must be a number`); continue; }
    if (prop.type === 'integer' && !Number.isInteger(v)) errors.push(`"${key}" must be a whole number`);
    if (prop.type === 'boolean' && typeof v !== 'boolean') { errors.push(`"${key}" must be true or false`); continue; }
    if (prop.type === 'array' && !Array.isArray(v)) { errors.push(`"${key}" must be a list`); continue; }
    if (prop.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) { errors.push(`"${key}" must be an object`); continue; }
    if (prop.enum && !prop.enum.includes(v)) errors.push(`"${key}" must be one of: ${prop.enum.join(', ')}`);
    if (typeof v === 'number') {
      if (prop.minimum !== undefined && v < prop.minimum) errors.push(`"${key}" must be at least ${prop.minimum}`);
      if (prop.maximum !== undefined && v > prop.maximum) errors.push(`"${key}" must be at most ${prop.maximum}`);
    }
  }
  return errors;
}

// ── the built-in HTTP tool (only listed when RUNNER_HTTP_ALLOW has hosts) ───
const HTTP_FETCH_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'https:// URL on a host the village owner allowlisted.' },
    method: { type: 'string', enum: ['GET', 'POST'], description: 'GET (default) or POST.' },
    body: { type: 'string', description: 'Optional request body text for POST (max 8000 characters).' },
  },
  required: ['url'],
};

function httpFetchManifest() {
  return {
    id: HTTP_FETCH_ID, name: 'Fetch URL (runner)', icon: '🌐', category: 'Runner · HTTP',
    runtime: 'runner-http', approval: 'ask', timeoutMs: 30000,
    description: 'Fetch an https:// URL on the allowlisted host list, server-side through the village Worker. No keys are sent from the browser; only allowlisted hosts are reachable.',
    inputSchema: HTTP_FETCH_SCHEMA,
  };
}

async function readCapped(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
  }
  const reader = res.body.getReader();
  const chunks = []; let size = 0; let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.length;
      if (size > maxBytes) { chunks.push(value.subarray(0, value.length - (size - maxBytes))); truncated = true; try { await reader.cancel(); } catch {} break; }
      chunks.push(value);
    }
  } finally { try { reader.releaseLock(); } catch {} }
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0; for (const c of chunks) { all.set(c, off); off += c.length; }
  return { text: new TextDecoder().decode(all), truncated };
}

const clampMs = (v, fallback) => { const n = Number(v); return Number.isFinite(n) ? Math.max(10, Math.min(180000, n)) : fallback; };

export async function runHttpFetch(env, args, fetchImpl = fetch, opts = {}) {
  const timeoutMs = clampMs(opts.timeoutMs, HTTP_TIMEOUT_MS);
  const allow = readHttpAllow(env);
  if (!allow.length) throw new RunnerError('runner_not_configured', 'The HTTP runner is not configured: add RUNNER_HTTP_ALLOW to the Worker with the hostnames agents may fetch.', 503);
  const errors = validateRunnerArgs(HTTP_FETCH_SCHEMA, args ?? {});
  if (errors.length) throw new RunnerError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  let method = String(args.method || 'GET').toUpperCase();
  if (!['GET', 'POST'].includes(method)) throw new RunnerError('invalid_args', 'method must be GET or POST.', 400);
  let body = method === 'POST' && args.body != null ? String(args.body) : undefined;
  if (body !== undefined && body.length > MAX_BODY_CHARS) throw new RunnerError('invalid_args', `body is too long (max ${MAX_BODY_CHARS} characters).`, 400);
  const headers = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.5', 'User-Agent': 'AI-Village-Tool-Runner/1.0' };
  if (body !== undefined) {
    let isJson = false; try { JSON.parse(body); isJson = true; } catch {}
    headers['Content-Type'] = isJson ? 'application/json' : 'text/plain; charset=utf-8';
  }

  let current = checkHttpUrl(args.url, allow);
  if (current.error) throw new RunnerError('host_not_allowed', current.error, 403);
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    let res;
    for (let hop = 0; ; hop += 1) {
      res = await fetchImpl(current.url.href, { method, headers, body: method === 'POST' ? body : undefined, redirect: 'manual', signal: ctrl.signal });
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!loc) break;
      if (hop >= MAX_REDIRECTS) throw new RunnerError('too_many_redirects', `The URL redirected more than ${MAX_REDIRECTS} times.`, 502);
      let next;
      try { next = new URL(loc, current.url); } catch { throw new RunnerError('bad_redirect', 'The server sent an invalid redirect location.', 502); }
      current = checkHttpUrl(next.href, allow);
      if (current.error) throw new RunnerError('redirect_not_allowed', `The URL redirected to a host that is not allowed: ${current.error}`, 403);
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; delete headers['Content-Type']; }
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch {}
    }
    const { text, truncated } = await readCapped(res, MAX_RESPONSE_BYTES);
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    let payload = text; let parsed = false;
    if (ct.includes('json')) { try { payload = JSON.parse(text); parsed = true; } catch {} }
    const clipped = !parsed && payload.length > MAX_RESULT_CHARS;
    return {
      status: res.status, url: current.url.href, contentType: ct.split(';')[0] || 'application/octet-stream',
      body: clipped ? payload.slice(0, MAX_RESULT_CHARS) + `… (+${payload.length - MAX_RESULT_CHARS} chars)` : payload,
      truncated: truncated || clipped, ms: Date.now() - started,
    };
  } catch (err) {
    if (err instanceof RunnerError) throw err;
    if (err && err.name === 'AbortError') throw new RunnerError('timeout', `The request timed out after ${timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`}.`, 504);
    throw new RunnerError('upstream_unreachable', `Could not fetch the URL. (${String(err?.message || err).slice(0, 200)})`, 502);
  } finally { clearTimeout(timer); }
}

// ── MCP servers from RUNNER_MCP_SERVERS ─────────────────────────────────────
export function readMcpServers(env) {
  let raw = env?.RUNNER_MCP_SERVERS;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return []; } }
  if (!Array.isArray(raw)) return [];
  const out = []; const seen = new Set();
  for (const s of raw.slice(0, MAX_SERVERS)) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    if (s.approved !== true) continue; // every server must be explicitly approved: { "approved": true }
    const id = String(s.id || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(id) || seen.has(id)) continue;
    let u; try { u = new URL(String(s.url || '')); } catch { continue; }
    if (u.protocol !== 'https:' || u.username || u.password || isPrivateHost(u.hostname)) continue;
    // Optional per-server tool allowlist (remote tool names). Empty = every tool the server lists.
    const allowTools = Array.isArray(s.tools) ? s.tools.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 128)).slice(0, 60) : [];
    // Only RUNNER_MCP_* secrets may be used as bearer tokens — the gateway key
    // (OPENROUTER_API_KEY) can never be pointed at an MCP server by accident.
    const authEnv = typeof s.authEnv === 'string' && /^RUNNER_MCP_[A-Z0-9_]{1,40}$/.test(s.authEnv) ? s.authEnv : '';
    const headers = {};
    if (s.headers && typeof s.headers === 'object' && !Array.isArray(s.headers)) {
      for (const [k, v] of Object.entries(s.headers).slice(0, 10)) {
        if (/^[A-Za-z0-9-]{1,40}$/.test(k) && typeof v === 'string' && v.length <= 500 && !/^(host|content-length|connection|mcp-session-id|mcp-protocol-version|authorization)$/i.test(k)) headers[k] = v;
      }
    }
    seen.add(id);
    out.push({ id, label: String(s.label || s.id || id).slice(0, 40), url: u.href, authEnv, headers, allowTools });
  }
  return out;
}

export function mcpToolId(serverId, remoteName) {
  const name = String(remoteName || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28) || 'tool';
  const id = `mcp.${serverId}.${name}`;
  return TOOL_ID_RE.test(id) ? id : '';
}

// Minimal JSON-RPC response reader for MCP Streamable HTTP (JSON or SSE body).
export function parseMcpBody(text, contentType, id) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const events = []; let data = [];
    for (const line of String(text).split(/\r?\n/)) {
      if (line === '') { if (data.length) { events.push(data.join('\n')); data = []; } continue; }
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) events.push(data.join('\n'));
    for (const ev of events) {
      try { const j = JSON.parse(ev); for (const m of (Array.isArray(j) ? j : [j])) if (m && m.id === id) return m; } catch {}
    }
    return null;
  }
  try { const j = JSON.parse(text); return (Array.isArray(j) ? j : [j]).find((m) => m && m.id === id) || null; } catch { return null; }
}

async function mcpPost(server, token, payload, fetchImpl, sessionId, timeoutMs = MCP_TIMEOUT_MS) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...server.headers };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) { headers['Mcp-Session-Id'] = sessionId; headers['MCP-Protocol-Version'] = MCP_PROTOCOL; }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(server.url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal, redirect: 'error' });
    const sid = res.headers.get('mcp-session-id') || sessionId || '';
    if (payload.id === undefined) { // notification — no JSON-RPC reply expected
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch {}
      if (res.status >= 400 && res.status !== 405) throw new RunnerError('mcp_error', `MCP server "${server.id}" refused the ${payload.method} notification (${res.status}).`, 502);
      return { sid, result: null };
    }
    const text = await res.text();
    if (!res.ok) throw new RunnerError('mcp_error', `MCP server "${server.id}" returned ${res.status}.`, 502);
    if (text.length > MAX_RESPONSE_BYTES) throw new RunnerError('mcp_error', `MCP server "${server.id}" sent too large a reply.`, 502);
    const msg = parseMcpBody(text, res.headers.get('content-type'), payload.id);
    if (!msg) throw new RunnerError('mcp_error', `MCP server "${server.id}" sent no response for ${payload.method}.`, 502);
    if (msg.error) throw new RunnerError('mcp_error', `MCP server "${server.id}" error: ${String(msg.error?.message || msg.error?.code || 'unknown error').slice(0, 300)}`, 502);
    return { sid, result: msg.result };
  } catch (err) {
    if (err instanceof RunnerError) throw err;
    if (err && err.name === 'AbortError') throw new RunnerError('timeout', `MCP server "${server.id}" timed out after ${timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`}.`, 504);
    throw new RunnerError('mcp_unreachable', `Could not reach MCP server "${server.id}". (${String(err?.message || err).slice(0, 160)})`, 502);
  } finally { clearTimeout(timer); }
}

async function mcpSession(server, token, fetchImpl, timeoutMs = MCP_TIMEOUT_MS) {
  const init = await mcpPost(server, token, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: MCP_PROTOCOL, capabilities: {}, clientInfo: { name: 'ai-village-tool-runner', version: '1.0.0' } },
  }, fetchImpl, '', timeoutMs);
  await mcpPost(server, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, fetchImpl, init.sid, timeoutMs);
  return init.sid;
}

// A server with authEnv must have its Worker secret set — otherwise the call
// is refused as missing_credentials rather than silently sent unauthenticated.
function mcpToken(env, server) {
  if (!server.authEnv) return '';
  const t = env?.[server.authEnv];
  const v = typeof t === 'string' ? t.trim() : '';
  if (!v) throw new RunnerError('missing_credentials', `MCP server "${server.id}" needs the Worker secret ${server.authEnv}, which is not set on this Worker.`, 503);
  return v;
}

function summarizeMcpResult(result) {
  if (!result || typeof result !== 'object') return result ?? null;
  const parts = [];
  for (const c of (Array.isArray(result.content) ? result.content.slice(0, 20) : [])) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'resource' && c.resource && typeof c.resource.text === 'string') parts.push(c.resource.text);
    else parts.push(`[${String(c.type || 'content')}]`);
  }
  let out = parts.join('\n').trim();
  if (!out && result.structuredContent !== undefined) { try { out = JSON.stringify(result.structuredContent); } catch { out = String(result.structuredContent); } }
  if (!out) { try { out = JSON.stringify(result); } catch { out = String(result); } }
  const text = out.slice(0, MAX_RESULT_CHARS) + (out.length > MAX_RESULT_CHARS ? `… (+${out.length - MAX_RESULT_CHARS} chars)` : '');
  return { text, isError: result.isError === true };
}

async function discoverMcpTools(server, env, fetchImpl, timeoutMs = MCP_TIMEOUT_MS) {
  const token = mcpToken(env, server);
  const sid = await mcpSession(server, token, fetchImpl, timeoutMs);
  const out = await mcpPost(server, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, fetchImpl, sid, timeoutMs);
  if (!out.result || typeof out.result !== 'object') throw new RunnerError('mcp_error', `MCP server "${server.id}" sent an unexpected tools/list reply.`, 502);
  const tools = []; const seen = new Set();
  for (const t of (Array.isArray(out.result?.tools) ? out.result.tools : []).slice(0, 60)) {
    const remote = typeof t?.name === 'string' ? t.name.trim() : '';
    if (!remote || remote.length > 128) continue;
    if (server.allowTools.length && !server.allowTools.includes(remote)) continue; // only approved tools from this server
    const id = mcpToolId(server.id, remote);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const inputSchema = t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema) ? t.inputSchema : { type: 'object', properties: {} };
    tools.push({
      id, remote,
      manifest: {
        id, name: String(t.title || t.annotations?.title || remote).slice(0, 60), icon: '🔌',
        category: `MCP · ${server.label}`, runtime: 'mcp', approval: 'ask', timeoutMs: 30000,
        description: String(t.description || '').slice(0, 400), inputSchema,
      },
    });
  }
  return tools;
}

// ── catalog + execution entry points ────────────────────────────────────────
export async function listRunnerTools(env, fetchImpl = fetch, opts = {}) {
  const timeoutMs = clampMs(opts.mcpTimeoutMs, MCP_TIMEOUT_MS);
  const allow = readHttpAllow(env);
  const tools = [];
  if (allow.length) tools.push(httpFetchManifest());
  const servers = readMcpServers(env);
  for (const server of servers) {
    const cached = mcpCache.get(server.id);
    let list;
    if (cached && Date.now() - cached.at < MCP_CACHE_TTL_MS) list = cached.tools;
    else {
      try { list = await discoverMcpTools(server, env, fetchImpl, timeoutMs); mcpCache.set(server.id, { at: Date.now(), tools: list }); }
      catch { list = cached ? cached.tools : []; } // keep a stale list over showing nothing; drop the TTL so the next load retries
    }
    for (const t of list) if (tools.length < MAX_TOOLS && !tools.some((x) => x.id === t.id)) tools.push(t.manifest);
  }
  // Python / FFmpeg tools come from the runner host manifest (cached 5 min; never throws).
  let hostInfo = { configured: false, online: false, tools: [] };
  try { hostInfo = await listHostTools(env, fetchImpl, { timeoutMs: clampMs(opts.hostManifestTimeoutMs, HOST_MANIFEST_TIMEOUT_MS), fresh: opts.fresh === true }); }
  catch { hostInfo = { configured: readRunnerHostConfig(env).configured, online: false, tools: [] }; }
  const hostTools = Array.isArray(hostInfo.tools) ? hostInfo.tools : [];
  for (const t of hostTools) if (tools.length < MAX_TOOLS && !tools.some((x) => x.id === t.id)) tools.push(t);
  return {
    tools,
    info: {
      httpAllowConfigured: allow.length > 0, httpHosts: allow.length, mcpServers: servers.length,
      runnerHostConfigured: hostInfo.configured === true, runnerHostOnline: hostInfo.online === true, runnerHostTools: hostTools.length,
    },
  };
}

async function findMcpTarget(env, toolId, fetchImpl, timeoutMs) {
  const server = readMcpServers(env).find((s) => toolId.startsWith(`mcp.${s.id}.`));
  if (!server) return null;
  const cached = mcpCache.get(server.id);
  let list = cached && Date.now() - cached.at < MCP_CACHE_TTL_MS ? cached.tools : null;
  if (!list) {
    try { list = await discoverMcpTools(server, env, fetchImpl, timeoutMs); mcpCache.set(server.id, { at: Date.now(), tools: list }); }
    catch (err) {
      if (err instanceof RunnerError) throw err; // missing credentials, timeout, unreachable, bad reply — report the real reason on a call
      list = cached ? cached.tools : [];
    }
  }
  const hit = list.find((t) => t.id === toolId);
  return hit ? { server, entry: hit } : null;
}

// Run one runner tool. Throws RunnerError (with .code/.status) on any failure.
export async function runRunnerTool(env, toolId, args, fetchImpl = fetch, opts = {}) {
  const mcpTimeoutMs = clampMs(opts.mcpTimeoutMs, MCP_TIMEOUT_MS);
  const id = String(toolId || '');
  if (!TOOL_ID_RE.test(id)) throw new RunnerError('unknown_tool', `Unknown runner tool "${id}".`, 404);
  if (id === HTTP_FETCH_ID) {
    const result = await runHttpFetch(env, args, fetchImpl, opts);
    return { runtime: 'runner-http', result };
  }
  if (id.startsWith('mcp.')) {
    const target = await findMcpTarget(env, id, fetchImpl, mcpTimeoutMs);
    if (!target) throw new RunnerError('unknown_tool', `MCP tool "${id}" is not offered by the configured servers right now.`, 404);
    const schema = target.entry.manifest.inputSchema;
    const errors = validateRunnerArgs(schema, args ?? {});
    if (errors.length) throw new RunnerError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
    const token = mcpToken(env, target.server);
    const started = Date.now();
    const sid = await mcpSession(target.server, token, fetchImpl, mcpTimeoutMs);
    const out = await mcpPost(target.server, token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: target.entry.remote, arguments: args ?? {} } }, fetchImpl, sid, mcpTimeoutMs);
    const summarized = summarizeMcpResult(out.result);
    if (summarized && summarized.isError) throw new RunnerError('tool_error', String(summarized.text || 'The MCP tool reported an error.').slice(0, 500), 502);
    return { runtime: 'mcp', result: { server: target.server.id, tool: target.entry.remote, text: summarized?.text ?? '', ms: Date.now() - started } };
  }
  if (id.startsWith('py.') || id.startsWith('ffmpeg.') || id.startsWith('clip.')) {
    // Python / FFmpeg: only registered jobs on the separate runner host. The
    // Worker validates arguments against the host's own manifest schema first,
    // then the host validates them again before running a fixed script/preset.
    const hostOpts = { timeoutMs: clampMs(opts.hostManifestTimeoutMs, HOST_MANIFEST_TIMEOUT_MS) };
    let state = await getHostToolState(env, id, fetchImpl, hostOpts);
    if (!state.tool) state = await getHostToolState(env, id, fetchImpl, { ...hostOpts, fresh: true }); // pick up a newly allowlisted media id
    if (!state.tool) {
      if (!state.configured) throw new RunnerError('runner_host_not_configured', state.message || 'The Python/FFmpeg runner host is not connected: RUNNER_HOST_URL and RUNNER_HOST_SECRET are not set on this Worker.', 503);
      // The host did not answer (or rejected the Worker's signature), so the tool
      // list could not be confirmed — report that, not "unknown tool".
      if (state.online === false) throw new RunnerError(state.error || 'runner_host_unreachable', state.message || 'Could not reach the runner host.', 502);
      throw new RunnerError('unknown_tool', `The runner host does not offer "${id}" right now.`, 404);
    }
    const target = state.tool;
    const errors = validateRunnerArgs(target.inputSchema, args ?? {});
    if (errors.length) throw new RunnerError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
    try {
      const callOpts = opts.timeoutMs ? opts : { ...opts, timeoutMs: target.timeoutMs };
      const out = await callHostTool(env, id, args ?? {}, fetchImpl, callOpts);
      return { runtime: out.runtime, result: out.result };
    } catch (err) {
      if (err instanceof RunnerHostError) throw new RunnerError(err.code, err.message, err.status);
      throw err;
    }
  }
  throw new RunnerError('unknown_tool', `No runner handles "${id}".`, 404);
}
