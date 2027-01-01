// ── Buffer API client (Phase 4 — runs ONLY inside the Cloudflare Worker) ─────
// Buffer's current GraphQL API: https://api.buffer.com, Bearer API key, media
// uploaded to https://uploads.buffer.com (tus, one request up to 100 MB).
//
// The API key is a Worker secret (BUFFER_API_KEY) and never leaves the Worker:
// every function here returns only sanitised data or a fixed error code.
// Docs: https://developers.buffer.com/ (Quick Start, Hosting Media, Posts & Scheduling).

export const BUFFER_API_URL = 'https://api.buffer.com';
export const BUFFER_UPLOADS_URL = 'https://uploads.buffer.com/uploads';
export const BUFFER_TIMEOUT_MS = 15000;
export const BUFFER_UPLOAD_TIMEOUT_MS = 30000;
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024; // Buffer allows 100 MB; our clips cap at 12 MB
export const MAX_CAPTION_CHARS = 2200;
export const SUPPORTED_SERVICES = ['instagram', 'tiktok', 'pinterest'];
export const SCHEDULED_CAP = 10; // Buffer Free: 10 scheduled posts per channel at a time.

export class BufferError extends Error {
  constructor(code, message, status = 502, extra = {}) {
    super(message);
    this.name = 'BufferError';
    this.code = code;
    this.status = status;
    this.extra = extra;
    this.expose = true;
  }
}

export function readBufferConfig(env) {
  const key = String(env?.BUFFER_API_KEY || '').trim();
  const orgId = String(env?.BUFFER_ORG_ID || '').trim();
  return { key, orgId, configured: key.length >= 16 };
}

// Fixed, leak-free messages. Never echo the key or raw upstream headers.
function messageForCode(code) {
  switch (code) {
    case 'UNAUTHORIZED': return ['buffer_unauthorized', 'Buffer rejected the API key. Check the BUFFER_API_KEY Worker secret.'];
    case 'FORBIDDEN': return ['buffer_unauthorized', 'Buffer rejected the API key or its scope.'];
    case 'NOT_FOUND': return ['buffer_not_found', 'Buffer could not find that resource (check the channel or post id).'];
    case 'RATE_LIMIT_EXCEEDED': return ['buffer_rate_limited', 'Buffer’s API rate limit was reached — wait a moment and retry.'];
    case 'UNEXPECTED': return ['buffer_upstream', 'Buffer reported an internal error — retry shortly.'];
    default: return ['buffer_error', 'Buffer returned an error.'];
  }
}

async function bufferFetch(config, url, { method = 'POST', headers = {}, body, timeoutMs = BUFFER_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  let timer;
  const ctrl = new AbortController();
  timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${config.key}`, ...headers },
      body,
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw new BufferError('buffer_timeout', 'Buffer took too long to answer.', 504);
    throw new BufferError('buffer_unreachable', 'Could not reach Buffer.', 502);
  }
  clearTimeout(timer);
  return res;
}

// One GraphQL request. Handles HTTP 200-with-errors, 401/403 and 429 (plan
// rate limit) and maps them to stable error codes.
export async function bufferGraphQL(env, query, variables = {}, fetchImpl = fetch, timeoutMs = BUFFER_TIMEOUT_MS) {
  const config = readBufferConfig(env);
  if (!config.configured) throw new BufferError('buffer_not_configured', 'Buffer is not connected yet: set the BUFFER_API_KEY Worker secret.', 503);
  if (typeof query !== 'string' || !query.trim()) throw new BufferError('buffer_bad_request', 'A GraphQL query is required.', 500);
  const res = await bufferFetch(config, BUFFER_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
    fetchImpl,
    timeoutMs,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (res.status === 429) {
    const retry = Number(res.headers.get('Retry-After') || 0) || null;
    throw new BufferError('buffer_rate_limited', 'Buffer’s API rate limit was reached — wait a moment and retry.', 429, { retryAfter: retry });
  }
  if (res.status === 401 || res.status === 403) {
    // Wrong key, revoked key, or a key without the needed scope: one fixed code.
    throw new BufferError('buffer_unauthorized', 'Buffer rejected the API key or its scope. Check the BUFFER_API_KEY Worker secret.', 502);
  }
  if (!res.ok) throw new BufferError('buffer_upstream', `Buffer returned HTTP ${res.status}.`, 502, { upstreamStatus: res.status });
  if (!data || typeof data !== 'object') throw new BufferError('buffer_bad_json', 'Buffer returned a response that was not JSON.', 502);
  if (Array.isArray(data.errors) && data.errors.length) {
    const first = data.errors[0] || {};
    const code = first.extensions?.code || 'UNEXPECTED';
    const [c, m] = messageForCode(code);
    throw new BufferError(c, m, c === 'buffer_rate_limited' ? 429 : 502);
  }
  if (!data.data || typeof data.data !== 'object') throw new BufferError('buffer_error', 'Buffer returned an empty response.', 502);
  return data.data;
}

// ── organizations & channels ─────────────────────────────────────────────────
export async function listBufferOrganizations(env, fetchImpl = fetch) {
  const data = await bufferGraphQL(env, 'query GetOrganizations { account { organizations { id name } } }', {}, fetchImpl);
  const orgs = (data.account?.organizations || []).filter(o => o && typeof o.id === 'string').map(o => ({ id: o.id, name: String(o.name || 'Organization') }));
  return orgs;
}

// Uses BUFFER_ORG_ID when set; otherwise the account's single organization;
// when there are several, the caller must name one (never guess).
export async function resolveBufferOrgId(env, fetchImpl = fetch) {
  const config = readBufferConfig(env);
  if (config.orgId) return { organizationId: config.orgId, organizations: [] };
  const organizations = await listBufferOrganizations(env, fetchImpl);
  if (!organizations.length) throw new BufferError('buffer_no_organization', 'This Buffer account has no organization with channels.', 400);
  if (organizations.length > 1) throw new BufferError('buffer_org_required', 'This Buffer account has several organizations — set BUFFER_ORG_ID (or pick one) to choose.', 400, { organizations });
  return { organizationId: organizations[0].id, organizations };
}

// Buffer's docs pass organizationId as an inline GraphQL literal rather than a
// variable, so we validate it strictly and inline it (never interpolate raw input).
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function orgIdLiteral(organizationId) {
  const id = String(organizationId || '');
  if (!ORG_ID_RE.test(id)) throw new BufferError('buffer_bad_request', 'The Buffer organization id is not valid.', 400);
  return `"${id}"`;
}

export async function listBufferChannels(env, { organizationId } = {}, fetchImpl = fetch) {
  const org = organizationId || (await resolveBufferOrgId(env, fetchImpl)).organizationId;
  const query = `query GetChannels {
  channels(input: { organizationId: ${orgIdLiteral(org)} }) {
    id name displayName service avatar isQueuePaused
  }
}`;
  const data = await bufferGraphQL(env, query, {}, fetchImpl);
  const channels = (data.channels || []).filter(c => c && typeof c.id === 'string').map(c => ({
    id: c.id,
    name: String(c.name || c.displayName || c.id),
    displayName: String(c.displayName || c.name || c.id),
    service: String(c.service || '').toLowerCase(),
    avatar: typeof c.avatar === 'string' ? c.avatar : null,
    isQueuePaused: !!c.isQueuePaused,
    supported: SUPPORTED_SERVICES.includes(String(c.service || '').toLowerCase()),
  }));
  return { organizationId: org, channels };
}

// ── scheduled posts (also the source of truth for the 10-per-channel cap) ───
export async function listBufferScheduledPosts(env, { organizationId } = {}, fetchImpl = fetch) {
  const org = organizationId || (await resolveBufferOrgId(env, fetchImpl)).organizationId;
  const query = `query GetScheduledPosts {
  posts(input: { organizationId: ${orgIdLiteral(org)}, sort: [{ field: dueAt, direction: asc }, { field: createdAt, direction: desc }], filter: { status: [scheduled] } }) {
    edges { node { id text channelId dueAt status createdAt } }
  }
}`;
  const data = await bufferGraphQL(env, query, {}, fetchImpl);
  const edges = data.posts?.edges || [];
  const posts = edges.map(e => e?.node).filter(n => n && n.id).map(n => ({
    id: String(n.id), channelId: String(n.channelId || ''), text: String(n.text || '').slice(0, 200),
    dueAt: n.dueAt || null, status: String(n.status || 'scheduled'), createdAt: n.createdAt || null,
  }));
  const perChannel = {};
  for (const p of posts) perChannel[p.channelId] = (perChannel[p.channelId] || 0) + 1;
  return { organizationId: org, posts, perChannel };
}

// ── create a draft or a scheduled post ───────────────────────────────────────
// mode: 'draft' (saveToDraft), 'queue' (addToQueue — next free slot) or
// 'custom' (customScheduled with dueAt). Nothing is ever shared immediately.
const CREATE_POST = `mutation CreatePost($input: CreatePostInput!) {
  createPost(input: $input) {
    ... on PostActionSuccess { post { id text channelId dueAt status } }
    ... on LimitReachedError { message }
    ... on InvalidInputError { message }
    ... on MutationError { message }
  }
}`;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

export function buildCreatePostInput(input) {
  const errors = [];
  const channelId = String(input?.channelId || '').trim();
  if (!channelId || channelId.length > 128) errors.push('channelId is required.');
  const text = String(input?.text || '').trim();
  if (!text) errors.push('Text is required.');
  if (text.length > MAX_CAPTION_CHARS) errors.push(`Text is too long (${text.length} > ${MAX_CAPTION_CHARS}).`);
  const mode = ['draft', 'queue', 'custom'].includes(input?.mode) ? input.mode : 'draft';
  const schedulingType = input?.schedulingType === 'notification' ? 'notification' : 'automatic';
  let dueAt = null;
  if (mode === 'custom') {
    dueAt = String(input?.dueAt || '');
    if (!ISO_RE.test(dueAt) || Number.isNaN(Date.parse(dueAt))) errors.push('dueAt must be an ISO 8601 timestamp with a timezone.');
    else if (Date.parse(dueAt) <= Date.now()) errors.push('dueAt must be in the future.');
  }
  const assets = [];
  for (const a of Array.isArray(input?.assets) ? input.assets.slice(0, 10) : []) {
    const id = String(a?.id || '').trim();
    if (!id || id.length > 128) { errors.push('Each asset needs an id returned by the upload.'); continue; }
    if (a.kind === 'video') {
      const v = { video: { id } };
      const off = Number(a.thumbnailOffset);
      if (Number.isFinite(off) && off >= 0 && Number.isInteger(off)) v.video.metadata = { thumbnailOffset: off };
      assets.push(v);
    } else if (a.kind === 'image') assets.push({ image: { id } });
    else errors.push('Asset kind must be video or image.');
  }
  if (input?.assets && !assets.length && !errors.length) errors.push('No usable assets were provided.');
  if (errors.length) return { ok: false, errors };
  // draft → addToQueue + saveToDraft (Buffer requires a mode even for drafts)
  const graphqlMode = mode === 'custom' ? 'customScheduled' : 'addToQueue';
  const gqlInput = { text, channelId, schedulingType, mode: graphqlMode };
  if (mode === 'custom') gqlInput.dueAt = new Date(dueAt).toISOString();
  if (mode === 'draft') gqlInput.saveToDraft = true;
  if (assets.length) gqlInput.assets = assets;
  return { ok: true, input: gqlInput, mode, assetsCount: assets.length };
}

export async function createBufferPost(env, input, fetchImpl = fetch) {
  const built = buildCreatePostInput(input);
  if (!built.ok) throw new BufferError('buffer_invalid_input', built.errors.join(' '), 400, { errors: built.errors });
  const data = await bufferGraphQL(env, CREATE_POST, { input: built.input }, fetchImpl);
  const out = data.createPost;
  if (!out || typeof out !== 'object') throw new BufferError('buffer_error', 'Buffer returned an unexpected response.', 502);
  if (out.post && typeof out.post === 'object' && out.post.id) {
    return {
      ok: true, mode: built.mode,
      post: { id: String(out.post.id), text: String(out.post.text || ''), channelId: String(out.post.channelId || built.input.channelId), dueAt: out.post.dueAt || null, status: String(out.post.status || (built.mode === 'draft' ? 'draft' : 'scheduled')) },
    };
  }
  // Typed mutation errors arrive as HTTP 200 with { message }.
  const message = String(out.message || 'Buffer refused the post.').slice(0, 240);
  const limit = /limit/i.test(message);
  throw new BufferError(limit ? 'buffer_scheduled_limit' : 'buffer_post_refused', message, limit ? 409 : 400);
}

// ── media upload (tus, single request; Buffer stores the file and returns an asset id) ──
const UPLOAD_TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
const b64 = (s) => btoa(unescape(encodeURIComponent(String(s))));

export function decodeBase64(value, maxBytes = MAX_UPLOAD_BYTES) {
  const clean = String(value || '').replace(/^data:[^,]+,/, '').replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) return { ok: false, error: 'base64 payload is invalid.' };
  const approx = Math.floor(clean.length * 3 / 4);
  if (approx > maxBytes) return { ok: false, error: `file is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB upload limit.` };
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { ok: true, bytes };
}

export async function uploadBufferAsset(env, { organizationId, filename, base64 }, fetchImpl = fetch) {
  const config = readBufferConfig(env);
  if (!config.configured) throw new BufferError('buffer_not_configured', 'Buffer is not connected yet: set the BUFFER_API_KEY Worker secret.', 503);
  const name = String(filename || '').trim().slice(0, 80);
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (!name || !UPLOAD_TYPES[ext]) throw new BufferError('buffer_invalid_input', 'filename must end in .mp4, .mov, .webm, .jpg, .jpeg, .png, .gif or .webp.', 400);
  const decoded = decodeBase64(base64);
  if (!decoded.ok) throw new BufferError('buffer_invalid_input', decoded.error, 400);
  if (!decoded.bytes.length) throw new BufferError('buffer_invalid_input', 'The file is empty.', 400);
  const org = organizationId || config.orgId;
  if (!org) throw new BufferError('buffer_org_required', 'An organization id is needed for uploads.', 400);
  const res = await bufferFetch(config, BUFFER_UPLOADS_URL, {
    method: 'POST',
    headers: {
      'Tus-Resumable': '1.0.0',
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Length': String(decoded.bytes.length),
      'Upload-Metadata': `filename ${b64(name)},organizationId ${b64(org)}`,
    },
    body: decoded.bytes,
    timeoutMs: BUFFER_UPLOAD_TIMEOUT_MS,
    fetchImpl,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (res.status === 401 || res.status === 403) throw new BufferError('buffer_unauthorized', 'Buffer rejected the upload (the API key needs the assets:write scope).', 502);
  if (res.status === 429) throw new BufferError('buffer_rate_limited', 'Buffer’s API rate limit was reached — wait a moment and retry.', 429);
  if (res.status !== 201 || !data || !data.id) throw new BufferError('buffer_upload_failed', `Buffer did not accept the upload (HTTP ${res.status}).`, 502);
  return { ok: true, asset: { id: String(data.id), type: String(data.type || (ext === 'gif' ? 'image' : 'video')), mimeType: String(data.mimeType || UPLOAD_TYPES[ext] || ''), size: Number(data.size) || decoded.bytes.length, status: String(data.status || 'ready') } };
}
