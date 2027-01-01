// Pixelton runner host — Phase 3B (M0/M1/M2). Zero dependencies; Node 22+.
//
//   GET  /v1/health    unauthenticated, {ok:true} only
//   GET  /v1/manifest  signed → registered job manifests
//   POST /v1/run       signed {toolId, args} → run one registered job
//
// Env: RUNNER_HOST_SECRET (required, ≥32 chars), RUNNER_HOST_PORT (default 8788),
//      RUNNER_HOST_BIND (default 127.0.0.1), RUNNER_JOB_TIMEOUT_MS (default 20000),
//      RUNNER_HOST_RATE_MAX (requests per minute, default 120), RUNNER_MAX_CONCURRENT (default 2),
//      RUNNER_PYTHON (python binary, default python3),
//      RUNNER_MEDIA_ALLOW (media id=url list for the FFmpeg jobs), RUNNER_FFMPEG / RUNNER_FFPROBE
//      (binaries, default ffmpeg / ffprobe).
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { MIN_SECRET_LENGTH, verifyRequest } from './auth.mjs';
import { RunnerHostError } from './errors.mjs';
import { JOB_TIMEOUT_MS, SERVICE, VERSION, manifest, runJob } from './jobs.mjs';
import { parseMediaAllow } from './media.mjs';

export const MAX_BODY_BYTES = 16 * 1024;
export const RATE_WINDOW_MS = 60 * 1000;

function send(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      len += chunk.length;
      if (len > maxBytes) {
        done = true;
        reject(new RunnerHostError('too_large', `Request body is larger than ${Math.round(maxBytes / 1024)} KB.`, 413));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', () => { if (!done) { done = true; reject(new RunnerHostError('bad_request', 'The request could not be read.', 400)); } });
  });
}

export function createRunnerServer({
  secret,
  jobTimeoutMs = JOB_TIMEOUT_MS,
  rateMax = 120,
  maxConcurrent = 2,
  mediaAllowText = process.env.RUNNER_MEDIA_ALLOW || '',
  log = () => {},
} = {}) {
  const nonces = new Map();
  const mediaAllow = parseMediaAllow(mediaAllowText);
  if (mediaAllow.errors.length) log(`RUNNER_MEDIA_ALLOW: ignored ${mediaAllow.errors.length} invalid entr${mediaAllow.errors.length === 1 ? 'y' : 'ies'}`);
  let rate = { start: 0, count: 0 };
  let active = 0;

  return http.createServer(async (req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://runner.local').pathname; } catch { return send(res, 400, { ok: false, error: 'bad_request', message: 'Bad request.' }); }

    if (pathname === '/v1/health') {
      if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method_not_allowed', message: 'Use GET.' });
      return send(res, 200, { ok: true, service: SERVICE, version: VERSION });
    }

    // Every other route needs a valid signature over the exact request body.
    let body = '';
    if (req.method === 'POST') {
      try { body = await readBody(req, MAX_BODY_BYTES); }
      catch (err) {
        log(`body rejected: ${err.code || 'bad_request'}`);
        return send(res, err.status || 400, { ok: false, error: err.code || 'bad_request', message: err.message });
      }
    }
    const auth = verifyRequest({ secret, headers: req.headers, body, nonces });
    if (!auth.ok) {
      log(`auth rejected: ${auth.reason}`);
      return send(res, 401, { ok: false, error: 'unauthorized', message: 'Missing or invalid runner signature.' });
    }

    if (pathname === '/v1/manifest') {
      if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'method_not_allowed', message: 'Use GET.' });
      return send(res, 200, manifest({ mediaAllow }));
    }
    if (pathname !== '/v1/run') return send(res, 404, { ok: false, error: 'not_found', message: 'Unknown runner route.' });
    if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method_not_allowed', message: 'Use POST.' });

    const now = Date.now();
    if (now - rate.start >= RATE_WINDOW_MS) rate = { start: now, count: 0 };
    rate.count += 1;
    if (rate.count > rateMax) {
      const retryAfter = Math.max(1, Math.ceil((rate.start + RATE_WINDOW_MS - now) / 1000));
      return send(res, 429, { ok: false, error: 'rate_limited', message: `Too many runner requests; try again in ${retryAfter} s.`, retryAfter }, { 'retry-after': String(retryAfter) });
    }
    if (active >= maxConcurrent) return send(res, 503, { ok: false, error: 'runner_busy', message: 'The runner is busy; try again shortly.' });

    let payload;
    try { payload = JSON.parse(body); } catch { return send(res, 400, { ok: false, error: 'bad_json', message: 'Request body must be valid JSON.' }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return send(res, 400, { ok: false, error: 'bad_request', message: 'Body must be a JSON object like { "toolId": "py.script", "args": { … } }.' });
    const toolId = typeof payload.toolId === 'string' ? payload.toolId.trim() : '';
    if (!toolId || toolId.length > 64) return send(res, 400, { ok: false, error: 'bad_request', message: 'toolId is required.' });
    const args = payload.args ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return send(res, 400, { ok: false, error: 'bad_request', message: 'args must be a JSON object.' });

    active += 1;
    const started = Date.now();
    try {
      const out = await runJob(toolId, args, { timeoutMs: jobTimeoutMs, mediaAllow });
      log(`run ok tool=${toolId} ms=${Date.now() - started}`);
      return send(res, 200, { ok: true, toolId, runtime: out.runtime, ms: Date.now() - started, result: out.result });
    } catch (err) {
      if (err instanceof RunnerHostError) {
        log(`run error tool=${toolId} code=${err.code}`);
        return send(res, err.status || 502, { ok: false, error: err.code, message: err.message });
      }
      log(`run error tool=${toolId} code=runner_job_error`);
      return send(res, 502, { ok: false, error: 'runner_job_error', message: 'The job failed unexpectedly.' });
    } finally {
      active -= 1;
    }
  });
}

function numberEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const secret = process.env.RUNNER_HOST_SECRET || '';
  if (secret.length < MIN_SECRET_LENGTH) {
    console.error(`[runner] RUNNER_HOST_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters. Generate one with: openssl rand -hex 32`);
    process.exit(1);
  }
  // RUNNER_HOST_PORT wins; then Render's PORT (default 10000 on Render); then 8788.
  const port = Number.isFinite(Number(process.env.RUNNER_HOST_PORT)) ? Number(process.env.RUNNER_HOST_PORT)
    : Number.isFinite(Number(process.env.PORT)) ? Number(process.env.PORT) : 8788;
  const bind = process.env.RUNNER_HOST_BIND || '127.0.0.1';
  const jobTimeoutMs = Math.min(JOB_TIMEOUT_MS, numberEnv('RUNNER_JOB_TIMEOUT_MS', JOB_TIMEOUT_MS));
  const server = createRunnerServer({
    secret,
    jobTimeoutMs,
    rateMax: numberEnv('RUNNER_HOST_RATE_MAX', 120),
    maxConcurrent: numberEnv('RUNNER_MAX_CONCURRENT', 2),
    log: (line) => console.log(`[runner] ${line}`),
  });
  server.listen(port, bind, () => {
    const addr = server.address();
    const allowed = parseMediaAllow(process.env.RUNNER_MEDIA_ALLOW || '').entries.size;
    console.log(`[runner] listening on http://${bind}:${addr.port} (${SERVICE} ${VERSION}); media sources allowlisted: ${allowed}`);
  });
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
