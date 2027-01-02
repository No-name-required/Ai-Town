// ── AI Village Worker: static assets + Model Gateway ─────────────────────────
// The Model Gateway keeps provider API keys server-side (Cloudflare Worker
// secrets). The browser only ever calls same-origin /api/* routes — it never
// talks to a provider directly and never sees a key.
//
// Intended flow: Provider → Model Gateway → Agent → Approved Tools → Results → Town Hall
// Adding another provider later = add an entry to PROVIDERS (and a normaliser
// if its catalogue uses a different shape). Agent logic stays untouched.
//
// Phase 3A adds the Tool Runner on the same Worker (src/runner.js):
//   GET  /api/tools      catalog of server-side runner tools + connection status
//   POST /api/tools/run  run one catalog tool (same-origin, allowlisted hosts,
//                        rate limited, validated args, structured errors)
// Phase 3B (M3) adds Python / FFmpeg tools from the separate runner host
// (src/runner-host.js): RUNNER_HOST_URL + RUNNER_HOST_SECRET, signed requests.
// The existing gateway routes above are unchanged.

import { listRunnerTools, runRunnerTool, checkRunnerRateLimit, RunnerError } from './runner.js';
import {
  BufferError, readBufferConfig, listBufferOrganizations, resolveBufferOrgId, listBufferChannels,
  listBufferScheduledPosts, createBufferPost, uploadBufferAsset, SCHEDULED_CAP,
} from './buffer.js';
import { YoutubeError, youtubeConfigured, searchReusableRecitations } from './youtube.js';
import { SourcesError, searchSource, SOURCES } from './sources.js';

const PROVIDERS = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyEnv: 'OPENROUTER_API_KEY',
    keyUrl: 'https://openrouter.ai/keys',
    note: 'One key, many developers’ models. Key stays in Cloudflare as a Worker secret.',
  },
};

const MAX_BODY_BYTES = 128 * 1024;
const UPSTREAM_TIMEOUT_MS = 55000;
const MODELS_TTL_MS = 10 * 60 * 1000;
const modelCache = new Map(); // provider id -> { at, payload }

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
});
const fail = (status, error, message, more = {}) => json({ ok: false, error, message, ...more }, status);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function keyOf(env, p) {
  const k = env ? env[p.keyEnv] : '';
  return typeof k === 'string' ? k.trim() : '';
}

// ── catalogue normalisation (never hardcodes models; whatever the provider
//    currently lists is what the Testing Centre sees) ────────────────────────
function normalizeModel(m, providerId) {
  const p = m?.pricing || {};
  const sp = Array.isArray(m?.supported_parameters) ? m.supported_parameters : [];
  const mods = Array.isArray(m?.architecture?.input_modalities) ? m.architecture.input_modalities : [];
  const prompt = num(p.prompt), completion = num(p.completion);
  const name = String(m?.name || m?.id || '');
  return {
    provider: providerId,
    id: String(m?.id || ''),
    name,
    vendor: name.includes(':') ? name.split(':')[0].trim() : String(m?.id || '').split('/')[0],
    free: prompt === 0 && completion === 0,
    pricing: { prompt, completion, request: num(p.request), image: num(p.image) },
    contextLength: num(m?.context_length) || null,
    maxCompletionTokens: num(m?.top_provider?.max_completion_tokens) || null,
    tools: sp.includes('tools'),
    structured: sp.includes('structured_outputs') || sp.includes('response_format'),
    reasoning: sp.includes('reasoning') || sp.includes('include_reasoning') || !!m?.reasoning,
    vision: mods.includes('image'), audio: mods.includes('audio'), video: mods.includes('video'),
    created: num(m?.created) || null,
    description: String(m?.description || '').slice(0, 240),
  };
}

function upstreamHeaders(env, p, url, withKey) {
  const h = { 'HTTP-Referer': url.origin, 'X-Title': 'AI Village Model Gateway' };
  if (withKey) h.Authorization = `Bearer ${keyOf(env, p)}`;
  return h;
}

async function listModels(env, p, url, { fresh = false } = {}) {
  const cached = modelCache.get(p.id);
  if (!fresh && cached && Date.now() - cached.at < MODELS_TTL_MS) return { ...cached.payload, cached: true };
  const key = keyOf(env, p);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(`${p.baseUrl}/models`, { headers: upstreamHeaders(env, p, url, !!key), signal: ctrl.signal });
    if (!res.ok) throw new Error(`catalogue request returned ${res.status}`);
    const data = await res.json();
    const models = (Array.isArray(data?.data) ? data.data : [])
      .map((m) => normalizeModel(m, p.id)).filter((m) => m.id)
      .sort((a, b) => Number(b.free) - Number(a.free) || a.name.localeCompare(b.name));
    const payload = { ok: true, provider: p.id, source: p.id, fetchedAt: Date.now(), count: models.length, models };
    modelCache.set(p.id, { at: Date.now(), payload });
    return payload;
  } finally { clearTimeout(timer); }
}

// ── chat request validation: whitelist only harmless generation params ───────
const CHAT_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function cleanMessages(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 24) return null;
  const out = [];
  for (const m of input) {
    if (!m || typeof m !== 'object' || !CHAT_ROLES.has(m.role)) return null;
    if (Array.isArray(m.content)) {
      const parts = m.content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => ({ type: 'text', text: c.text.slice(0, 20000) }));
      if (!parts.length) return null;
      out.push({ role: m.role, content: parts });
      continue;
    }
    if (m.content != null && typeof m.content !== 'string') return null;
    const msg = { role: m.role, content: String(m.content ?? '').slice(0, 20000) };
    if (m.role === 'tool') {
      if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) return null;
      msg.tool_call_id = m.tool_call_id.slice(0, 200);
    }
    if (Array.isArray(m.tool_calls)) {
      const calls = m.tool_calls.slice(0, 8).filter((c) => c && c.id && c.function && typeof c.function.name === 'string');
      if (calls.length) msg.tool_calls = calls.map((c) => ({ id: String(c.id).slice(0, 200), type: 'function', function: { name: String(c.function.name).slice(0, 80), arguments: typeof c.function.arguments === 'string' ? c.function.arguments.slice(0, 8000) : JSON.stringify(c.function.arguments || {}) } }));
    }
    out.push(msg);
  }
  return out;
}

function cleanTools(input) {
  if (input == null) return undefined;
  if (!Array.isArray(input) || input.length > 16) return null;
  const out = [];
  for (const t of input) {
    const f = t && t.function;
    if (!t || t.type !== 'function' || !f || typeof f.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(f.name)) return null;
    out.push({ type: 'function', function: { name: f.name, description: String(f.description || '').slice(0, 1000), parameters: f.parameters && typeof f.parameters === 'object' ? f.parameters : { type: 'object', properties: {} } } });
  }
  return out;
}

function cleanChatBody(body) {
  if (!body || typeof body !== 'object') return { error: 'Body must be a JSON object.' };
  const provider = String(body.provider || 'openrouter');
  const p = PROVIDERS[provider];
  if (!p) return { error: `Unknown provider "${provider}".` };
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!model || model.length > 200) return { error: 'A model ID is required.' };
  const messages = cleanMessages(body.messages);
  if (!messages) return { error: 'messages must be a non-empty list of chat messages (max 24).' };
  const tools = cleanTools(body.tools);
  if (tools === null) return { error: 'tools must be a list of function definitions (max 16).' };
  const payload = { model, messages, usage: { include: true } };
  if (tools && tools.length) payload.tools = tools;
  if (typeof body.tool_choice === 'string' && ['auto', 'none', 'required'].includes(body.tool_choice)) payload.tool_choice = body.tool_choice;
  if (Number.isFinite(Number(body.temperature))) payload.temperature = Math.max(0, Math.min(2, Number(body.temperature)));
  if (Number.isFinite(Number(body.top_p))) payload.top_p = Math.max(0, Math.min(1, Number(body.top_p)));
  if (Number.isFinite(Number(body.max_tokens))) payload.max_tokens = Math.max(1, Math.min(4096, Math.round(Number(body.max_tokens))));
  const rf = body.response_format;
  if (rf && typeof rf === 'object') {
    if (rf.type === 'json_object') payload.response_format = { type: 'json_object' };
    else if (rf.type === 'json_schema' && rf.json_schema && typeof rf.json_schema === 'object') {
      payload.response_format = { type: 'json_schema', json_schema: { name: String(rf.json_schema.name || 'result').slice(0, 64), strict: !!rf.json_schema.strict, schema: rf.json_schema.schema && typeof rf.json_schema.schema === 'object' ? rf.json_schema.schema : { type: 'object' } } };
    }
  }
  if (Number.isInteger(body.seed)) payload.seed = body.seed;
  return { provider, p, payload };
}

async function handleChat(request, env, url) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return fail(403, 'forbidden_origin', 'Cross-origin requests are not allowed.');
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) return fail(413, 'too_large', 'Request body is too large.');
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, 'too_large', 'Request body is too large.');
  let body;
  try { body = JSON.parse(raw); } catch { return fail(400, 'bad_json', 'Request body must be valid JSON.'); }
  const parsed = cleanChatBody(body);
  if (parsed.error) return fail(400, 'bad_request', parsed.error);
  const { p, payload } = parsed;
  if (!keyOf(env, p)) return fail(503, 'not_configured', `${p.label} is not connected yet: add the ${p.keyEnv} secret to this Worker in Cloudflare (Settings → Variables and Secrets), then redeploy.`, { provider: p.id, keyEnv: p.keyEnv });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(`${p.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...upstreamHeaders(env, p, url, true) },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const ms = Date.now() - started;
    const text = await res.text();
    if (!res.ok) {
      let message = ''; let retryAfter = null;
      try { const j = JSON.parse(text); message = String(j?.error?.message || j?.message || '').slice(0, 400); } catch { message = text.slice(0, 200); }
      const ra = Number(res.headers.get('Retry-After'));
      if (Number.isFinite(ra) && ra > 0) retryAfter = ra;
      if (res.status === 401 || res.status === 403) return fail(502, 'provider_auth', `${p.label} rejected the Worker secret ${p.keyEnv} (${res.status}). Check the key in Cloudflare.`);
      if (res.status === 402) return fail(502, 'provider_credit', `${p.label} says the account has insufficient credits (402).`);
      if (res.status === 429) return fail(429, 'rate_limited', message || `${p.label} rate limit reached — wait a moment and retry.`, { retryAfter, provider: p.id });
      return fail(502, 'upstream_error', message || `${p.label} returned ${res.status}.`, { upstreamStatus: res.status, provider: p.id });
    }
    let data;
    try { data = JSON.parse(text); } catch { return fail(502, 'upstream_bad_json', `${p.label} returned a response that was not JSON.`); }
    return json({ ok: true, provider: p.id, model: payload.model, ms, data });
  } catch (err) {
    if (err && err.name === 'AbortError') return fail(504, 'upstream_timeout', `${p.label} took too long to answer (${Math.round(UPSTREAM_TIMEOUT_MS / 1000)}s).`);
    return fail(502, 'upstream_unreachable', `Could not reach ${p.label}. (${String(err?.message || err).slice(0, 200)})`);
  } finally { clearTimeout(timer); }
}

// ── Tool Runner (Phase 3A): catalog + same-origin execution ─────────────────
const RUN_BODY_BYTES = 24 * 1024;

async function handleToolCatalog(env, url) {
  try {
    const { tools, info } = await listRunnerTools(env);
    return json({
      ok: true, tools,
      info: {
        httpAllowConfigured: info.httpAllowConfigured, httpHosts: info.httpHosts, mcpServers: info.mcpServers,
        runnerHostConfigured: info.runnerHostConfigured === true, runnerHostOnline: info.runnerHostOnline === true, runnerHostTools: info.runnerHostTools || 0,
      },
    });
  } catch (err) {
    return fail(502, 'runner_error', `Could not build the tool catalog. (${String(err?.message || err).slice(0, 200)})`);
  }
}

async function handleToolRun(request, env, url) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return fail(403, 'forbidden_origin', 'Cross-origin requests are not allowed.');
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > RUN_BODY_BYTES) return fail(413, 'too_large', 'Request body is too large.');
  const raw = await request.text();
  if (raw.length > RUN_BODY_BYTES) return fail(413, 'too_large', 'Request body is too large.');
  let body;
  try { body = JSON.parse(raw); } catch { return fail(400, 'bad_json', 'Request body must be valid JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'bad_request', 'Body must be a JSON object like { "toolId": "http.fetch", "args": { … } }.');
  const toolId = typeof body.toolId === 'string' ? body.toolId.trim() : '';
  if (!toolId || toolId.length > 64) return fail(400, 'bad_request', 'toolId is required.');
  const args = body.args ?? {};
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return fail(400, 'bad_request', 'args must be a JSON object.');
  const limited = checkRunnerRateLimit();
  if (!limited.ok) return json({ ok: false, error: limited.code, message: limited.message, retryAfter: limited.retryAfter }, 429, { 'Retry-After': String(limited.retryAfter) });
  const started = Date.now();
  try {
    const out = await runRunnerTool(env, toolId, args);
    return json({ ok: true, toolId, runtime: out.runtime, ms: Date.now() - started, result: out.result });
  } catch (err) {
    if (err instanceof RunnerError) return fail(err.status || 502, err.code, err.message);
    return fail(502, 'runner_error', `The tool runner failed. (${String(err?.message || err).slice(0, 200)})`);
  }
}

// ── Buffer (Phase 4): publishing house, server-side only ────────────────────
// The Buffer API key is a Worker secret (BUFFER_API_KEY, optional BUFFER_ORG_ID).
// Nothing here ever returns the key; errors are fixed codes and messages.
const BUFFER_POST_BYTES = 64 * 1024;
const BUFFER_UPLOAD_BYTES = 17 * 1024 * 1024; // request JSON cap around a 12 MB file (base64)
const bufferCalls = []; // tiny in-isolate rate window: 40 Buffer calls/minute
function bufferRateOk(now = Date.now()) {
  while (bufferCalls.length && now - bufferCalls[0] > 60000) bufferCalls.shift();
  if (bufferCalls.length >= 40) return { ok: false, retryAfter: Math.max(1, Math.ceil((60000 - (now - bufferCalls[0])) / 1000)) };
  bufferCalls.push(now);
  return { ok: true };
}
function bufferFail(err) {
  if (err instanceof BufferError) return json({ ok: false, error: err.code, message: err.message, ...(err.extra || {}) }, err.status || 502);
  return fail(502, 'buffer_error', `The Buffer integration failed. (${String(err?.message || err).slice(0, 200)})`);
}
async function readJsonBody(request, cap) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > cap) return { error: fail(413, 'too_large', 'Request body is too large.') };
  const raw = await request.text();
  if (raw.length > cap) return { error: fail(413, 'too_large', 'Request body is too large.') };
  try { const body = JSON.parse(raw || '{}'); if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: fail(400, 'bad_request', 'Body must be a JSON object.') }; return { body }; }
  catch { return { error: fail(400, 'bad_json', 'Request body must be valid JSON.') }; }
}
async function handleBuffer(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  if (path === '/api/buffer/status') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    const cfg = readBufferConfig(env);
    if (!cfg.configured) return json({ ok: true, configured: false, orgConfigured: false, organizations: [], scheduledCap: SCHEDULED_CAP });
    try {
      const organizations = cfg.orgId ? [] : await listBufferOrganizations(env);
      return json({ ok: true, configured: true, orgConfigured: !!cfg.orgId, organizations, scheduledCap: SCHEDULED_CAP });
    } catch (err) { return bufferFail(err); }
  }
  if (path === '/api/buffer/channels' || path === '/api/buffer/scheduled') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    const lim = bufferRateOk();
    if (!lim.ok) return json({ ok: false, error: 'rate_limited', message: 'Too many Buffer calls — wait a moment.' }, 429, { 'Retry-After': String(lim.retryAfter) });
    const organizationId = url.searchParams.get('organizationId') || undefined;
    try {
      if (path === '/api/buffer/channels') {
        const r = await listBufferChannels(env, { organizationId });
        return json({ ok: true, organizationId: r.organizationId, channels: r.channels, scheduledCap: SCHEDULED_CAP });
      }
      const r = await listBufferScheduledPosts(env, { organizationId });
      return json({ ok: true, organizationId: r.organizationId, posts: r.posts, perChannel: r.perChannel, scheduledCap: SCHEDULED_CAP });
    } catch (err) { return bufferFail(err); }
  }
  // Mutations require a same-origin POST.
  if (path === '/api/buffer/posts' || path === '/api/buffer/upload') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, 'forbidden_origin', 'Cross-origin requests are not allowed.');
    const lim = bufferRateOk();
    if (!lim.ok) return json({ ok: false, error: 'rate_limited', message: 'Too many Buffer calls — wait a moment.' }, 429, { 'Retry-After': String(lim.retryAfter) });
    const { body, error } = await readJsonBody(request, path === '/api/buffer/upload' ? BUFFER_UPLOAD_BYTES : BUFFER_POST_BYTES);
    if (error) return error;
    try {
      if (path === '/api/buffer/upload') {
        const org = body.organizationId || (await resolveBufferOrgId(env)).organizationId;
        const r = await uploadBufferAsset(env, { organizationId: org, filename: body.filename, base64: body.base64 });
        return json(r);
      }
      const mode = ['draft', 'queue', 'custom'].includes(body.mode) ? body.mode : 'draft';
      // Scheduled posts count against Buffer Free's 10-per-channel cap.
      if (mode !== 'draft') {
        const org = body.organizationId || (await resolveBufferOrgId(env)).organizationId;
        const sched = await listBufferScheduledPosts(env, { organizationId: org });
        if ((sched.perChannel[String(body.channelId || '')] || 0) >= SCHEDULED_CAP) {
          return json({ ok: false, error: 'buffer_scheduled_limit', message: `This channel already has ${SCHEDULED_CAP} scheduled posts (Buffer Free limit).`, scheduledCap: SCHEDULED_CAP }, 409);
        }
      }
      const r = await createBufferPost(env, { ...body, mode });
      return json(r);
    } catch (err) { return bufferFail(err); }
  }
  return fail(404, 'not_found', 'Unknown API route.');
}

// ── YouTube research (Side Hustle Researcher): key stays in the Worker ───────
function youtubeFail(err) {
  if (err instanceof YoutubeError) return json({ ok: false, error: err.code, message: err.message }, err.status || 502);
  return fail(502, 'youtube_error', `The YouTube lookup failed. (${String(err?.message || err).slice(0, 160)})`);
}
const YOUTUBE_BODY_BYTES = 4 * 1024;
async function handleYoutube(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  if (path === '/api/youtube/status') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    return json({ ok: true, configured: youtubeConfigured(env) });
  }
  if (path === '/api/youtube/search') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, 'forbidden_origin', 'Cross-origin requests are not allowed.');
    const { body, error } = await readJsonBody(request, YOUTUBE_BODY_BYTES);
    if (error) return error;
    const lim = bufferRateOk();
    if (!lim.ok) return json({ ok: false, error: 'rate_limited', message: 'Too many searches — wait a moment.' }, 429, { 'Retry-After': String(lim.retryAfter) });
    try {
      const r = await searchReusableRecitations(env, { query: body.query, maxResults: body.maxResults });
      return json({ ok: true, configured: true, query: r.query, candidates: r.candidates });
    } catch (err) { return youtubeFail(err); }
  }
  return fail(404, 'not_found', 'Unknown YouTube route.');
}

// ── Side Hustle sources (Researcher): quran-karim.org video + haramain.info audio ──
// Both are public pages fetched server-side; no key or cookie is involved.
const SOURCE_BODY_BYTES = 12 * 1024;
const sourceCalls = [];
function sourceRateOk() {
  const now = Date.now();
  while (sourceCalls.length && now - sourceCalls[0] > 60000) sourceCalls.shift();
  if (sourceCalls.length >= 20) return { ok: false, retryAfter: Math.max(1, Math.ceil((60000 - (now - sourceCalls[0])) / 1000)) };
  sourceCalls.push(now);
  return { ok: true };
}
function sourceFail(err) {
  if (err instanceof SourcesError) return json({ ok: false, error: err.code, message: err.message }, err.status || 502);
  return fail(502, 'source_error', `The source lookup failed. (${String(err?.message || err).slice(0, 160)})`);
}
async function handleSources(request, env, url) {
  const path = url.pathname;
  const method = request.method.toUpperCase();
  if (path === '/api/sources/status') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    return json({ ok: true, configured: true, sources: SOURCES, kinds: ['mix', 'video', 'audio', 'oncam', 'haram'] });
  }
  if (path === '/api/sources/search') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, 'forbidden_origin', 'Cross-origin requests are not allowed.');
    const { body, error } = await readJsonBody(request, SOURCE_BODY_BYTES);
    if (error) return error;
    const kind = ['audio', 'video', 'oncam', 'haram'].includes(body.kind) ? body.kind : body.kind === 'auto' || body.kind === undefined ? 'video' : null;
    if (!kind) return fail(400, 'bad_kind', 'kind must be one of "video", "audio", "oncam" or "haram".');
    const exclude = (Array.isArray(body.exclude) ? body.exclude : []).filter((x) => typeof x === 'string' && x.length <= 96).slice(-200);
    const limit = Math.max(1, Math.min(12, Math.floor(Number(body.limit) || 6)));
    const lim = sourceRateOk();
    if (!lim.ok) return json({ ok: false, error: 'rate_limited', message: 'Too many source searches — wait a moment.' }, 429, { 'Retry-After': String(lim.retryAfter) });
    try {
      const r = await searchSource(kind, { exclude, limit });
      return json({ ok: true, kind: r.kind, source: r.source, candidates: r.candidates });
    } catch (err) { return sourceFail(err); }
  }
  return fail(404, 'not_found', 'Unknown sources route.');
}

async function handleApi(request, env, url) {
  const path = url.pathname;
  if (path.startsWith('/api/sources/')) return handleSources(request, env, url);
  if (path.startsWith('/api/buffer/')) return handleBuffer(request, env, url);
  if (path.startsWith('/api/youtube/')) return handleYoutube(request, env, url);
  const method = request.method.toUpperCase();
  if (path === '/api/health') {
    return json({ ok: true, note: 'Village simulation runs in the browser; this endpoint is a placeholder for future agent API keys.', gateway: true });
  }
  if (path === '/api/providers') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    const providers = Object.values(PROVIDERS).map((p) => ({
      id: p.id, label: p.label, kind: p.kind, keyEnv: p.keyEnv, keyUrl: p.keyUrl, note: p.note,
      configured: !!keyOf(env, p),
      // Catalogue discovery works without a key when the provider allows it.
      catalogue: true,
    }));
    return json({ ok: true, providers });
  }
  if (path === '/api/models') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    const p = PROVIDERS[url.searchParams.get('provider') || 'openrouter'];
    if (!p) return fail(400, 'unknown_provider', 'Unknown provider.');
    try {
      const payload = await listModels(env, p, url, { fresh: url.searchParams.get('fresh') === '1' });
      return json(payload);
    } catch (err) {
      return fail(502, 'catalogue_unavailable', `Could not load the ${p.label} model catalogue (${String(err?.message || err).slice(0, 160)}).`);
    }
  }
  if (path === '/api/chat') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
    return handleChat(request, env, url);
  }
  if (path === '/api/tools') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.');
    return handleToolCatalog(env, url);
  }
  if (path === '/api/tools/run') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.');
    return handleToolRun(request, env, url);
  }
  return fail(404, 'not_found', 'Unknown API route.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404) {
      const idx = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin)));
      return idx;
    }
    return res;
  },
};

// Exported for local tests only (the Worker entry ignores these).
export const __test = { normalizeModel, cleanChatBody, cleanMessages, cleanTools, PROVIDERS };
