// Phase 3B runner host tests — M0 (auth + manifest + health), M1 (Python jobs) and M2 (FFmpeg jobs).
// Runs with plain Node:  node scripts/phase3b-runner-host-tests.mjs
// (sections 9-11 live in scripts/phase3b-runner-host-tests-m3.mjs)
//
// Labels: [UNIT] pure functions; [REAL LOCAL] an actual runner host process, actual Python/FFmpeg
// child processes, a throwaway media HTTP server and real HTTP on 127.0.0.1. Nothing here touches
// the internet or any deployment.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHeaders, signatureFor, verifyRequest } from '../runner/auth.mjs';
import { runProcess } from '../runner/process.mjs';
import { manifest, validateScriptArgs, runPythonJob, PY_SCRIPTS, runJob } from '../runner/jobs.mjs';
import {
  MEDIA_PRESETS, MEDIA_PRESET_IDS, MAX_MEDIA_OUTPUT_BYTES, FFMPEG_PROBE_TOOL_ID, FFMPEG_TRANSCODE_TOOL_ID,
  parseMediaAllow, validateProbeArgs, validateTranscodeArgs, summarizeProbe, runFfmpegTranscode,
} from '../runner/media.mjs';
import * as host from '../src/runner-host.js';
import * as runner from '../src/runner.js';
import worker from '../src/worker.js';
import * as tools from '../src/tools.js';
import * as store from '../src/store.js';
import { createHmac, createHash } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'runner', 'server.mjs');
const BOOTSTRAP = path.join(ROOT, 'runner', 'scripts', '_bootstrap.py');
const SECRET = 'a3f1'.repeat(8); // 32 chars, test-only
const OTHER_SECRET = 'b7c2'.repeat(8);

let passed = 0;
let failed = 0;
let unitCount = 0;
let realCount = 0;
const failedList = [];

function section(title) { console.log(`\n── ${title} ──`); }
function check(kind, label, cond, detail = '') {
  if (kind === 'UNIT') unitCount++; else realCount++;
  if (cond) { passed++; console.log(`PASS [${kind}] ${label}${detail ? ' — ' + detail : ''}`); }
  else { failed++; failedList.push(`[${titleNow}] ${label}`); console.log(`FAIL [${kind}] ${label}${detail ? ' — ' + detail : ''}`); }
}
let titleNow = '';

// ── helpers ────────────────────────────────────────────────────────────────
function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      env: { ...process.env, RUNNER_HOST_SECRET: SECRET, RUNNER_HOST_PORT: '0', RUNNER_HOST_BIND: '127.0.0.1', RUNNER_HOST_RATE_MAX: '500', RUNNER_MEDIA_ALLOW: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('server did not start: ' + buf)); }, 8000);
    child.stdout.on('data', (c) => {
      buf += c.toString();
      const m = buf.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(timer); resolve({ child, base: `http://127.0.0.1:${m[1]}`, logs: () => buf }); }
    });
    child.stderr.on('data', (c) => { buf += c.toString(); });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited (${code}): ${buf}`)); });
  });
}

async function call(base, method, route, { secret = SECRET, body = '', headers = {}, nonce, timestamp } = {}) {
  const signed = signHeaders({ secret, body: method === 'POST' ? body : '', nonce, timestamp });
  const res = await fetch(base + route, {
    method,
    headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...signed, ...headers },
    body: method === 'POST' ? body : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

const runCall = (base, toolId, args, maybeArgs) => {
  // convenience: runCall(base, 'py.script', 'json_stats', {data: 1})  →  args = {script, args}
  const payloadArgs = maybeArgs === undefined ? args : { script: args, args: maybeArgs };
  return call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId, args: payloadArgs }) });
};

// ── 1. auth unit tests ─────────────────────────────────────────────────────
section('1. HMAC signing and verification (UNIT)');
titleNow = '1. auth';
{
  const body = '{"a":1}';
  const h1 = signHeaders({ secret: SECRET, body, timestamp: 1700000000, nonce: '0'.repeat(32) });
  const h2 = signHeaders({ secret: SECRET, body, timestamp: 1700000000, nonce: '0'.repeat(32) });
  check('UNIT', 'signature is deterministic (fixed ts/nonce/body)', h1['x-runner-signature'] === h2['x-runner-signature'] && /^[0-9a-f]{64}$/.test(h1['x-runner-signature']), h1['x-runner-signature'].slice(0, 16) + '…');
  check('UNIT', 'signature matches signatureFor()', h1['x-runner-signature'] === signatureFor(SECRET, '1700000000', '0'.repeat(32), body));

  const now = 1700000000 * 1000;
  const ok = verifyRequest({ secret: SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000 }), body, now });
  check('UNIT', 'valid signed request accepted', ok.ok === true, JSON.stringify(ok));

  const tampered = verifyRequest({ secret: SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000 }), body: '{"a":2}', now });
  check('UNIT', 'tampered body rejected (bad_signature)', !tampered.ok && tampered.reason === 'bad_signature', tampered.reason);

  const wrong = verifyRequest({ secret: OTHER_SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000 }), body, now });
  check('UNIT', 'wrong secret rejected (bad_signature)', !wrong.ok && wrong.reason === 'bad_signature', wrong.reason);

  const old = verifyRequest({ secret: SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000 - 61 }), body, now });
  check('UNIT', 'timestamp 61 s in the past rejected (stale_timestamp)', !old.ok && old.reason === 'stale_timestamp', old.reason);
  const future = verifyRequest({ secret: SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000 + 61 }), body, now });
  check('UNIT', 'timestamp 61 s in the future rejected (stale_timestamp)', !future.ok && future.reason === 'stale_timestamp', future.reason);
  const edge = verifyRequest({ secret: SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000 - 59 }), body, now });
  check('UNIT', 'timestamp 59 s old accepted (±60 s window)', edge.ok === true, JSON.stringify(edge));

  const nonces = new Map();
  const headers = signHeaders({ secret: SECRET, body, timestamp: 1700000000, nonce: 'a'.repeat(32) });
  const first = verifyRequest({ secret: SECRET, headers, body, now, nonces });
  const replay = verifyRequest({ secret: SECRET, headers, body, now: now + 1000, nonces });
  check('UNIT', 'fresh nonce accepted, replay of same nonce rejected', first.ok === true && !replay.ok && replay.reason === 'replayed_nonce', replay.reason || 'replay accepted');

  const missing = verifyRequest({ secret: SECRET, headers: { 'x-runner-timestamp': '1700000000' }, body, now });
  check('UNIT', 'missing headers rejected (missing_headers)', !missing.ok && missing.reason === 'missing_headers', missing.reason);
  const badNonce = verifyRequest({ secret: SECRET, headers: signHeaders({ secret: SECRET, body, timestamp: 1700000000, nonce: 'not-hex' }), body, now });
  check('UNIT', 'malformed nonce rejected (bad_nonce)', !badNonce.ok && badNonce.reason === 'bad_nonce', badNonce.reason);
  const badTs = verifyRequest({ secret: SECRET, headers: { ...headers, 'x-runner-timestamp': 'soon' }, body, now });
  check('UNIT', 'non-numeric timestamp rejected (bad_timestamp)', !badTs.ok && badTs.reason === 'bad_timestamp', badTs.reason);
  const shortSecret = verifyRequest({ secret: 'abc', headers, body, now });
  check('UNIT', 'server with a too-short secret never verifies (not_configured)', !shortSecret.ok && shortSecret.reason === 'not_configured', shortSecret.reason);
}

// ── 2. manifest and argument schemas ───────────────────────────────────────
section('2. Manifest and host-side argument validation (UNIT)');
titleNow = '2. manifest';
{
  const m = manifest();
  const mm0Has = (s) => m.tools.some((t) => t.id.includes(s));
  const tool = m.tools?.[0];
  check('UNIT', 'manifest lists py.script with runtime runner-python', tool?.id === 'py.script' && tool?.runtime === 'runner-python', tool?.id);
  check('UNIT', 'script enum is exactly json_stats, csv_summary, regex_extract', JSON.stringify(tool?.inputSchema?.properties?.script?.enum) === JSON.stringify(PY_SCRIPTS) && PY_SCRIPTS.join(',') === 'json_stats,csv_summary,regex_extract', (PY_SCRIPTS || []).join(','));
  check('UNIT', 'manifest schema requires script + args (compatible with Worker validateRunnerArgs)', Array.isArray(tool?.inputSchema?.required) && tool.inputSchema.required.includes('script') && tool.inputSchema.required.includes('args') && tool.inputSchema.properties.args.type === 'object');
  check('UNIT', 'with no allowlisted media the manifest lists py.script + clip.youtube (no FFmpeg tools)', JSON.stringify(m.tools?.map((t) => t.id)) === JSON.stringify(['py.script', 'clip.youtube', 'clip.video', 'clip.audio', 'clip.dailymotion', 'clip.aloula']) && !mm0Has('ffmpeg'), m.tools?.map((t) => t.id).join(','));
  check('UNIT', 'manifest leaks no URL, secret or host path', !/https?:\/\/|secret|password|\/app|\/home/i.test(JSON.stringify(m)));

  // ── M2 unit: media allowlist, FFmpeg manifests, arg validation, probe summary ──
  const allowText = 'clip=https://media.example/clip.mp4, tone=https://media.example/tone.mp3';
  const allow = parseMediaAllow(allowText);
  check('UNIT', 'parseMediaAllow accepts https "id=url" entries (comma separated)', allow.errors.length === 0 && allow.entries.size === 2 && allow.entries.get('clip') === 'https://media.example/clip.mp4' && allow.entries.get('tone') === 'https://media.example/tone.mp3', JSON.stringify([...allow.entries.keys()]));
  check('UNIT', 'parseMediaAllow accepts plain http for loopback hosts only', (() => { const a = parseMediaAllow('local=http://127.0.0.1:8799/a.mp4'); return a.entries.size === 1 && a.errors.length === 0; })(), '');
  const badAllows = [
    ['insecure=http://media.example/a.mp4', 'must use https', 0],
    ['creds=https://user:pw@media.example/a.mp4', 'must not contain credentials', 0],
    ['Bad Id=https://media.example/a.mp4', 'invalid media id', 0],
    ['nourl', 'without "id=url"', 0],
    ['a=https://media.example/a.mp4,a=https://media.example/b.mp4', 'duplicate media id', 1], // first kept, duplicate dropped
  ];
  for (const [text, needle, kept] of badAllows) {
    const a = parseMediaAllow(text);
    check('UNIT', `parseMediaAllow rejects bad entry (${needle})`, a.entries.size === kept && a.errors.some((e) => e.includes(needle)), `${a.entries.size} kept; ${a.errors.join('; ') || 'accepted'}`);
  }
  const dup = parseMediaAllow('a=https://media.example/a.mp4,a=https://media.example/b.mp4');
  check('UNIT', 'duplicate media id keeps the first URL, not the later one', dup.entries.get('a') === 'https://media.example/a.mp4', dup.entries.get('a') || '');
  check('UNIT', 'parseMediaAllow error reasons never include the URL', parseMediaAllow('bad=http://media.example/secret-path.mp4').errors.every((e) => !e.includes('secret-path') && !e.includes('media.example')));
  check('UNIT', 'parseMediaAllow rejects non-http(s) URLs', parseMediaAllow('x=ftp://media.example/a.mp4').entries.size === 0, '');

  const mm = manifest({ mediaAllow: allow });
  const probe = mm.tools?.find((t) => t.id === FFMPEG_PROBE_TOOL_ID);
  const transcode = mm.tools?.find((t) => t.id === FFMPEG_TRANSCODE_TOOL_ID);
  check('UNIT', 'manifest with media lists py.script + ffmpeg.probe + ffmpeg.transcode + clip.youtube', JSON.stringify(mm.tools?.map((t) => t.id)) === JSON.stringify(['py.script', 'ffmpeg.probe', 'ffmpeg.transcode', 'clip.youtube', 'clip.video', 'clip.audio', 'clip.dailymotion', 'clip.aloula']) && !!probe && !!transcode, mm.tools?.map((t) => t.id).join(','));
  check('UNIT', 'FFmpeg tools declare runtime runner-ffmpeg, approval ask, and a Worker-compatible schema', [probe, transcode].every((t) => t?.runtime === 'runner-ffmpeg' && t?.approval === 'ask' && t?.inputSchema?.type === 'object' && Array.isArray(t?.inputSchema?.required)) && JSON.stringify(probe?.inputSchema?.required) === JSON.stringify(['media']) && JSON.stringify(transcode?.inputSchema?.required) === JSON.stringify(['media', 'preset']), JSON.stringify(probe?.inputSchema?.required));
  check('UNIT', 'ffmpeg.probe media enum contains only the allowlisted ids', JSON.stringify(probe?.inputSchema?.properties?.media?.enum) === JSON.stringify(['clip', 'tone']), JSON.stringify(probe?.inputSchema?.properties?.media?.enum));
  check('UNIT', 'ffmpeg.transcode presets are exactly mp4-720p, mp3-128k, gif-480, vertical-9x16', JSON.stringify(transcode?.inputSchema?.properties?.preset?.enum) === JSON.stringify(MEDIA_PRESET_IDS) && MEDIA_PRESET_IDS.join(',') === 'mp4-720p,mp3-128k,gif-480,vertical-9x16', MEDIA_PRESET_IDS.join(','));
  check('UNIT', 'FFmpeg manifest leaks no media URL, secret or host path', !/https?:\/\/|media\.example|secret|password|\/app|\/home|\/tmp/i.test(JSON.stringify(mm)), '');
  check('UNIT', 'transcode output cap keeps base64 + envelope under the 256 KB stdout cap', Math.ceil(MAX_MEDIA_OUTPUT_BYTES / 3) * 4 + 2048 < 256 * 1024 && MAX_MEDIA_OUTPUT_BYTES === 160 * 1024, `${MAX_MEDIA_OUTPUT_BYTES} B binary → ${Math.ceil(MAX_MEDIA_OUTPUT_BYTES / 3) * 4} B base64`);

  check('UNIT', 'valid ffmpeg.probe args accepted', validateProbeArgs({ media: 'clip' }, allow).length === 0);
  check('UNIT', 'valid ffmpeg.transcode args accepted for every preset', MEDIA_PRESET_IDS.every((preset) => validateTranscodeArgs({ media: 'tone', preset }, allow).length === 0));
  const badProbe = [
    [{}, 'Missing required field "media"'],
    [{ media: 'nope' }, 'must be one of: clip, tone'],
    [{ media: 'https://media.example/clip.mp4' }, 'must be one of'],
    [{ media: 42 }, 'must be text'],
    [{ media: 'clip', extra: 1 }, 'Unknown argument "extra"'],
  ];
  for (const [args, needle] of badProbe) {
    const e = validateProbeArgs(args, allow);
    check('UNIT', `invalid ffmpeg.probe args rejected (${needle})`, e.length > 0 && e.join('; ').includes(needle), e.join('; ') || 'accepted');
  }
  check('UNIT', 'ffmpeg.probe rejects a non-object args value', validateProbeArgs([1], allow).some((x) => x.includes('JSON object')));
  const empty = parseMediaAllow('');
  check('UNIT', 'ffmpeg.probe with no allowlist explains that no media is configured', validateProbeArgs({ media: 'clip' }, empty).some((x) => x.includes('no media sources are configured')) && JSON.stringify(manifest({ mediaAllow: empty }).tools?.map((t) => t.id)) === JSON.stringify(['py.script', 'clip.youtube', 'clip.video', 'clip.audio', 'clip.dailymotion', 'clip.aloula']), '');
  const badTranscode = [
    [{ media: 'clip' }, 'Missing required field "preset"'],
    [{ preset: 'mp4-720p' }, 'Missing required field "media"'],
    [{ media: 'nope', preset: 'mp4-720p' }, 'must be one of: clip, tone'],
    [{ media: 'clip', preset: 'mp4-4k' }, `"preset" must be one of: ${MEDIA_PRESET_IDS.join(', ')}`],
    [{ media: 'clip', preset: 'mp4-720p', filter: '-vf x' }, 'Unknown argument "filter"'],
    [{ media: 'clip', preset: 1080 }, 'must be text'],
    [{ media: 'clip', preset: 'mp4-720p', startSec: 5 }, 'Unknown argument \"startSec\"'],
  ];
  check('UNIT', 'vertical-9x16 accepts a whole-second startSec and rejects bad offsets', validateTranscodeArgs({ media: 'clip', preset: 'vertical-9x16', startSec: 0 }, allow).length === 0 && validateTranscodeArgs({ media: 'clip', preset: 'vertical-9x16', startSec: 90 }, allow).length === 0 && validateTranscodeArgs({ media: 'clip', preset: 'vertical-9x16', startSec: 1.5 }, allow).some((x) => x.includes('whole number')) && validateTranscodeArgs({ media: 'clip', preset: 'vertical-9x16', startSec: -1 }, allow).some((x) => x.includes('between 0 and')) && validateTranscodeArgs({ media: 'clip', preset: 'vertical-9x16', startSec: 4000 }, allow).some((x) => x.includes('between 0 and')) && validateTranscodeArgs({ media: 'clip', preset: 'vertical-9x16', startSec: '5' }, allow).some((x) => x.includes('whole number')), '');
  for (const [args, needle] of badTranscode) {
    const e = validateTranscodeArgs(args, allow);
    check('UNIT', `invalid ffmpeg.transcode args rejected (${needle})`, e.length > 0 && e.join('; ').includes(needle), e.join('; ') || 'accepted');
  }

  const fakeProbe = {
    format: { format_name: 'mov,mp4', format_long_name: 'secret https://media.example/x.mp4', duration: '2.0', size: '44375', bit_rate: '177500', filename: 'https://media.example/clip.mp4', tags: { title: '/home/runner/secret', comment: 'http://internal' } },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', codec_long_name: 'long', width: 160, height: 120, r_frame_rate: '10/1', duration: '2.0', bit_rate: '100000', tags: { filename: '/srv/secret' } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 1, channel_layout: 'mono', duration: '2.0' },
    ],
  };
  const sum = summarizeProbe(fakeProbe, 'clip');
  const sumText = JSON.stringify(sum);
  check('UNIT', 'summarizeProbe keeps format and stream facts', sum.media === 'clip' && sum.format.durationSec === 2 && sum.format.sizeBytes === 44375 && sum.format.bitRate === 177500 && sum.streams.length === 2 && sum.streams[0].width === 160 && sum.streams[0].frameRate === '10/1' && sum.streams[1].sampleRate === 44100 && sum.streams[1].channels === 1, sumText.slice(0, 120) + '…');
  check('UNIT', 'summarizeProbe drops filename, tags and every URL/path from raw ffprobe output', !/secret|media\.example|internal|http|filename|tags|\/home|\/srv/i.test(sumText) && sum.format.formatName === 'mov,mp4', sumText.includes('secret') ? sumText.slice(0, 200) : 'clean');
  const many = summarizeProbe({ format: {}, streams: Array.from({ length: 25 }, (_, i) => ({ index: i, codec_type: 'data' })) }, 'clip');
  check('UNIT', 'summarizeProbe lists at most 20 streams and flags truncation', many.streams.length === 20 && many.streamCount === 25 && many.truncated === true, `${many.streams.length}/${many.streamCount}`);
  check('UNIT', 'summarizeProbe tolerates empty/garbage ffprobe objects', JSON.stringify(summarizeProbe({}, 'm').streams) === '[]' && summarizeProbe({}, 'm').format.durationSec === null, '');

  const valid = [
    ['json_stats', { data: { a: 1 } }],
    ['json_stats', { data: null }],
    ['csv_summary', { csv: 'a,b\n1,2' }],
    ['csv_summary', { csv: 'a;b', delimiter: ';', has_header: false }],
    ['regex_extract', { text: 'abc', pattern: 'b' }],
    ['regex_extract', { text: 'abc', pattern: 'b', flags: 'ims', maxMatches: 50, group: 0 }],
  ];
  for (const [script, args] of valid) {
    const e = validateScriptArgs(script, args);
    check('UNIT', `valid ${script} args accepted (${Object.keys(args).join(', ')})`, e.length === 0, e.join('; '));
  }
  const invalid = [
    ['json_stats', {}, 'Missing required field "data"'],
    ['json_stats', { data: 1, extra: true }, 'Unknown argument "extra"'],
    ['csv_summary', { csv: '' }, 'at least 1 character'],
    ['csv_summary', { csv: 'x'.repeat(12001) }, 'longer than 12000'],
    ['csv_summary', { csv: 'a,b', delimiter: 'x' }, 'must be one of'],
    ['csv_summary', { csv: 'a,b', has_header: 'yes' }, 'must be true or false'],
    ['csv_summary', { csv: 'a,b', delimiter: ';' }, null],
    ['regex_extract', { text: 'abc', pattern: 'b', flags: 'g' }, 'invalid format'],
    ['regex_extract', { text: 'abc', pattern: 'b', flags: 'ii' }, 'invalid format'],
    ['regex_extract', { text: 'abc', pattern: 'b', maxMatches: 0 }, 'at least 1'],
    ['regex_extract', { text: 'abc', pattern: 'b', maxMatches: 51 }, 'at most 50'],
    ['regex_extract', { text: 'abc', pattern: 'b', group: 10 }, 'at most 9'],
    ['regex_extract', { text: 'x'.repeat(12001), pattern: 'b' }, 'longer than 12000'],
    ['regex_extract', { text: 'abc', pattern: 'p'.repeat(201) }, 'longer than 200'],
    ['regex_extract', { text: 'abc' }, 'Missing required field "pattern"'],
  ];
  for (const [script, args, needle] of invalid) {
    if (needle === null) continue;
    const e = validateScriptArgs(script, args);
    check('UNIT', `invalid ${script} args rejected (${needle})`, e.length > 0 && e.join('; ').includes(needle), e.join('; ') || 'accepted');
  }
  check('UNIT', 'unknown script name rejected by validator', validateScriptArgs('shell_exec', {}).some((x) => x.includes('Unknown script')));
  check('UNIT', 'non-object script args rejected', validateScriptArgs('json_stats', [1, 2]).some((x) => x.includes('JSON object')));
}

// ── 3. real server process: M0 skeleton ────────────────────────────────────
section('3. Runner host process — health, manifest, auth over real HTTP (REAL LOCAL)');
titleNow = '3. server M0';
let srv = null;
try {
  srv = await startServer();
  const base = srv.base;

  let r = await fetch(base + '/v1/health');
  let j = await r.json();
  check('REAL LOCAL', 'GET /v1/health unauthenticated → 200 {ok:true}', r.status === 200 && j.ok === true && j.service === 'pixelton-runner', `${r.status} ${JSON.stringify(j)}`);
  check('REAL LOCAL', 'health leaks no config or paths', Object.keys(j).sort().join(',') === 'ok,service,version' && !JSON.stringify(j).includes('/'), Object.keys(j).join(','));

  r = await fetch(base + '/v1/manifest');
  j = await r.json();
  check('REAL LOCAL', 'unsigned GET /v1/manifest → 401 unauthorized', r.status === 401 && j.error === 'unauthorized', `${r.status} ${j.error}`);

  const wrong = await call(base, 'GET', '/v1/manifest', { secret: OTHER_SECRET });
  check('REAL LOCAL', 'manifest signed with the wrong secret → 401', wrong.status === 401 && wrong.json?.error === 'unauthorized', `${wrong.status}`);

  const stale = await call(base, 'GET', '/v1/manifest', { timestamp: Math.floor(Date.now() / 1000) - 300 });
  check('REAL LOCAL', 'manifest with a 5-minute-old timestamp → 401', stale.status === 401, `${stale.status}`);

  const fixed = signHeaders({ secret: SECRET, body: '', timestamp: Math.floor(Date.now() / 1000), nonce: 'c'.repeat(32) });
  const m1 = await fetch(base + '/v1/manifest', { headers: fixed });
  const mj = await m1.json();
  check('REAL LOCAL', 'signed GET /v1/manifest → 200 with py.script', m1.status === 200 && mj.ok === true && mj.tools?.[0]?.id === 'py.script', `${m1.status}`);
  const m2 = await fetch(base + '/v1/manifest', { headers: fixed });
  check('REAL LOCAL', 'replaying the same signed manifest request → 401 (nonce seen)', m2.status === 401, `${m2.status}`);

  const unknown = await call(base, 'GET', '/v1/unknown');
  check('REAL LOCAL', 'signed unknown route → 404 not_found', unknown.status === 404 && unknown.json?.error === 'not_found', `${unknown.status}`);
  const wrongMethod = await call(base, 'GET', '/v1/run');
  check('REAL LOCAL', 'GET /v1/run → 405 method_not_allowed', wrongMethod.status === 405, `${wrongMethod.status}`);
  const badJson = await call(base, 'POST', '/v1/run', { body: '{' });
  check('REAL LOCAL', 'signed malformed JSON body → 400 bad_json', badJson.status === 400 && badJson.json?.error === 'bad_json', `${badJson.status} ${badJson.json?.error}`);
  const tamperHeaders = signHeaders({ secret: SECRET, body: '{"toolId":"nope","args":{}}' });
  const tamp = await fetch(base + '/v1/run', { method: 'POST', headers: { 'content-type': 'application/json', ...tamperHeaders }, body: '{"toolId":"py.script","args":{}}' });
  check('REAL LOCAL', 'body swapped after signing → 401', tamp.status === 401, `${tamp.status}`);

  const bigBody = JSON.stringify({ toolId: 'py.script', args: { script: 'json_stats', args: { data: 'x'.repeat(17000) } } });
  const big = await call(base, 'POST', '/v1/run', { body: bigBody });
  check('REAL LOCAL', 'body larger than 16 KB → 413 too_large', big.status === 413 && big.json?.error === 'too_large', `${big.status} ${big.json?.error}`);
  const badToolBody = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'x'.repeat(70), args: {} }) });
  check('REAL LOCAL', 'toolId longer than 64 chars → 400 bad_request', badToolBody.status === 400 && badToolBody.json?.error === 'bad_request', `${badToolBody.status}`);
  const badArgsShape = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'py.script', args: [1] }) });
  check('REAL LOCAL', 'args as an array → 400 bad_request', badArgsShape.status === 400 && badArgsShape.json?.error === 'bad_request', `${badArgsShape.status}`);

  // ── 4. real Python jobs through the server ───────────────────────────────
  section('4. Python jobs — json_stats, csv_summary, regex_extract (REAL LOCAL)');
  titleNow = '4. python jobs';

  r = await runCall(base, 'py.script', 'json_stats', { data: { a: [1, 2, { b: 'x' }], c: true } });
  j = r.json;
  const s = j?.result?.result;
  check('REAL LOCAL', 'json_stats → 200 with structure stats', r.status === 200 && j.ok === true && j.runtime === 'runner-python' && j.toolId === 'py.script', `${r.status} ${j?.error || ''}`);
  check('REAL LOCAL', 'json_stats counts nodes=7, keys=3, maxDepth=3', s?.nodes === 7 && s?.keys === 3 && s?.maxDepth === 3, JSON.stringify(s && { nodes: s.nodes, keys: s.keys, maxDepth: s.maxDepth }));
  check('REAL LOCAL', 'json_stats type counts are right', s?.types?.object === 2 && s?.types?.array === 1 && s?.types?.string === 1 && s?.types?.number === 2 && s?.types?.boolean === 1 && s?.types?.null === 0, JSON.stringify(s?.types));
  check('REAL LOCAL', 'json_stats reports the root type + timing', s?.type === 'object' && typeof j.ms === 'number' && typeof j.result.ms === 'number', `${s?.type} ${j.ms}ms`);

  r = await runCall(base, 'py.script', 'json_stats', { data: null });
  check('REAL LOCAL', 'json_stats on null → type null, nodes 1', r.status === 200 && r.json?.result?.result?.type === 'null' && r.json?.result?.result?.nodes === 1, JSON.stringify(r.json?.result?.result));

  const deep = []; let cur = deep; for (let i = 0; i < 80; i++) { const next = []; cur.push(next); cur = next; }
  r = await runCall(base, 'py.script', 'json_stats', { data: deep });
  check('REAL LOCAL', 'json_stats rejects data nested deeper than 64 levels → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args' && /nested deeper/.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);

  r = await runCall(base, 'py.script', 'csv_summary', { csv: 'name,score\nAda,91.5\nBob,78\nCy,\n' });
  const c = r.json?.result?.result;
  check('REAL LOCAL', 'csv_summary → rows 3, columns 2, headers name/score', r.status === 200 && c?.rows === 3 && c?.columns === 2 && JSON.stringify(c?.headers) === JSON.stringify(['name', 'score']), JSON.stringify(c && { rows: c.rows, columns: c.columns, headers: c.headers }));
  check('REAL LOCAL', 'csv_summary text column is non-numeric, score column has min/max/mean', c?.columnStats?.[0]?.numeric === false && c?.columnStats?.[1]?.numeric === true && c?.columnStats?.[1]?.min === 78 && c?.columnStats?.[1]?.max === 91.5 && c?.columnStats?.[1]?.mean === 84.75 && c?.columnStats?.[1]?.empty === 1 && c?.columnStats?.[1]?.filled === 2, JSON.stringify(c?.columnStats?.[1]));

  r = await runCall(base, 'py.script', 'csv_summary', { csv: 'a;1\nb;2\n', delimiter: ';', has_header: false });
  const c2 = r.json?.result?.result;
  check('REAL LOCAL', 'csv_summary honours delimiter ";" and has_header:false', r.status === 200 && c2?.rows === 2 && JSON.stringify(c2?.headers) === JSON.stringify(['column_1', 'column_2']) && c2?.columnStats?.[1]?.mean === 1.5, JSON.stringify(c2 && { rows: c2.rows, headers: c2.headers, mean: c2.columnStats?.[1]?.mean }));

  r = await runCall(base, 'py.script', 'csv_summary', { csv: 'a,b\n"1,5",2\n' });
  const cq = r.json?.result?.result;
  check('REAL LOCAL', 'csv_summary keeps a quoted comma inside one field', r.status === 200 && cq?.rows === 1 && cq?.columns === 2 && cq?.columnStats?.[0]?.filled === 1 && cq?.columnStats?.[0]?.numeric === false, JSON.stringify(cq?.columnStats?.[0]));
  r = await runCall(base, 'py.script', 'csv_summary', { csv: 'a,b\n"1.5",2\n3,4\n' });
  check('REAL LOCAL', 'csv_summary parses quoted numbers for column stats', r.status === 200 && r.json?.result?.result?.columnStats?.[0]?.numeric === true && r.json?.result?.result?.columnStats?.[0]?.min === 1.5 && r.json?.result?.result?.columnStats?.[0]?.max === 3, JSON.stringify(r.json?.result?.result?.columnStats?.[0]));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'Order 12-A and 34-B', pattern: '(\\d+)-([A-Z])' });
  const x1 = r.json?.result?.result;
  check('REAL LOCAL', 'regex_extract group 0 (default) → full matches ["12-A","34-B"]', r.status === 200 && JSON.stringify(x1?.matches) === JSON.stringify(['12-A', '34-B']) && x1?.shown === 2 && x1?.truncated === false, JSON.stringify(x1));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'Order 12-A and 34-B', pattern: '(\\d+)-([A-Z])', group: 1 });
  check('REAL LOCAL', 'regex_extract group 1 → ["12","34"]', r.status === 200 && JSON.stringify(r.json?.result?.result?.matches) === JSON.stringify(['12', '34']), JSON.stringify(r.json?.result?.result?.matches));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'Order 12-A and 34-B', pattern: '(\\d+)-([A-Z])', group: 2 });
  check('REAL LOCAL', 'regex_extract honours group 2 → ["A","B"]', r.status === 200 && JSON.stringify(r.json?.result?.result?.matches) === JSON.stringify(['A', 'B']), JSON.stringify(r.json?.result?.result?.matches));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'Order 12-A and 34-B', pattern: '(\\d+)-([A-Z])', maxMatches: 1 });
  check('REAL LOCAL', 'regex_extract maxMatches 1 → one match, truncated true', r.status === 200 && r.json?.result?.result?.shown === 1 && r.json?.result?.result?.truncated === true, JSON.stringify(r.json?.result?.result));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'Order order ORDER', pattern: 'order', flags: 'i' });
  check('REAL LOCAL', 'regex_extract flag i → 3 case-insensitive matches', r.status === 200 && r.json?.result?.result?.shown === 3, JSON.stringify(r.json?.result?.result?.matches));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'nothing here', pattern: 'z+' });
  check('REAL LOCAL', 'regex_extract with no matches → shown 0', r.status === 200 && r.json?.result?.result?.shown === 0 && r.json?.result?.result?.truncated === false, JSON.stringify(r.json?.result?.result));

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'abc', pattern: '(' });
  check('REAL LOCAL', 'invalid regex → 400 invalid_args with a clear message', r.status === 400 && r.json?.error === 'invalid_args' && /Invalid regular expression/.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);

  r = await runCall(base, 'py.script', 'regex_extract', { text: 'abc', pattern: 'b', group: 5 });
  check('REAL LOCAL', 'group that does not exist → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args' && /group 5/.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);

  section('5. Bad tool ids and bad arguments through the server (REAL LOCAL)');
  titleNow = '5. bad input';
  r = await runCall(base, 'py.script', 'json_stats', {});
  check('REAL LOCAL', 'json_stats missing data → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args' && /data/.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);
  r = await runCall(base, 'py.script', 'rm_rf', {});
  check('REAL LOCAL', 'unknown script name → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args', `${r.status} ${r.json?.message}`);
  r = await runCall(base, 'py.script', 'json_stats', { data: 1, extra: 2 });
  check('REAL LOCAL', 'unknown script argument → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args' && /Unknown argument/.test(r.json?.message || ''), `${r.status}`);
  r = await runCall(base, 'py.script', 'regex_extract', { text: 'x'.repeat(12001), pattern: 'x' });
  check('REAL LOCAL', 'text over 12000 chars → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args' && /12000/.test(r.json?.message || ''), `${r.status}`);
  r = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'ffmpeg.probe', args: {} }) });
  check('REAL LOCAL', 'ffmpeg.probe on a host without media sources → 400 invalid_args (not 404)', r.status === 400 && r.json?.error === 'invalid_args' && /no media sources/.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);
  r = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'ffmpeg.transcode', args: { media: 'clip', preset: 'mp4-720p' } }) });
  check('REAL LOCAL', 'ffmpeg.transcode on a host without media sources → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args' && /no media sources/.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);
  r = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'ffprobe.raw', args: {} }) });
  check('REAL LOCAL', 'unregistered ffmpeg.* job id → 404 unknown_tool', r.status === 404 && r.json?.error === 'unknown_tool', `${r.status} ${r.json?.error}`);
  r = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'http.fetch', args: {} }) });
  check('REAL LOCAL', 'Worker-side tool id sent to the host → 404 unknown_tool', r.status === 404 && r.json?.error === 'unknown_tool', `${r.status}`);
  r = await call(base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'py.script', args: { script: 'json_stats', args: 'nope' } }) });
  check('REAL LOCAL', 'script args that are not an object → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args', `${r.status} ${r.json?.message}`);
} finally {
  if (srv) srv.child.kill('SIGKILL');
}

// ── 6. child process limits and bootstrap safety ───────────────────────────
section('6. Child process limits and bootstrap safety (REAL LOCAL)');
titleNow = '6. process limits';
{
  let t0 = Date.now();
  let err = null;
  try { await runProcess({ cmd: 'python3', args: ['-I', '-c', 'import time; time.sleep(3)'], timeoutMs: 150 }); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  check('REAL LOCAL', 'child that overruns its wall clock is killed → runner_timeout 504', err?.code === 'runner_timeout' && err?.status === 504 && elapsed < 2500, `${err?.code} after ${elapsed} ms`);

  err = null;
  try { await runProcess({ cmd: 'python3', args: ['-I', '-c', 'print("x" * 100000)'], maxStdoutBytes: 1024, timeoutMs: 5000 }); } catch (e) { err = e; }
  check('REAL LOCAL', 'child producing too much stdout is killed → too_large 413', err?.code === 'too_large' && err?.status === 413, `${err?.code}`);

  const echo = await runProcess({ cmd: 'python3', args: ['-I', '-c', 'import sys; sys.stdout.write(sys.stdin.read().upper())'], input: 'hi there', timeoutMs: 5000 });
  check('REAL LOCAL', 'normal child gets JSON on stdin and returns stdout', echo.code === 0 && echo.stdout === 'HI THERE', JSON.stringify(echo.stdout));

  err = null;
  try { await runPythonJob('json_stats', { data: { a: 'x'.repeat(500) } }, { maxStdoutBytes: 40 }); } catch (e) { err = e; }
  check('REAL LOCAL', 'job whose output exceeds the cap → too_large 413', err?.code === 'too_large' && err?.status === 413, `${err?.code} ${err?.message || ''}`);

  err = null;
  try { await runPythonJob('json_stats', { data: 1 }, { timeoutMs: 12 }); } catch (e) { err = e; }
  check('REAL LOCAL', 'job that cannot finish inside its time budget → runner_timeout 504', err?.code === 'runner_timeout' && err?.status === 504, `${err?.code}`);

  const escape = await runProcess({ cmd: 'python3', args: ['-I', '-B', BOOTSTRAP], input: JSON.stringify({ script: '../server', args: {} }), timeoutMs: 5000 });
  let ej = null; try { ej = JSON.parse(escape.stdout); } catch {}
  check('REAL LOCAL', 'bootstrap refuses a path-traversal script name', ej?.ok === false && ej?.error === 'invalid_args' && /Unknown script/.test(ej?.message || ''), JSON.stringify(ej));

  const dunder = await runProcess({ cmd: 'python3', args: ['-I', '-B', BOOTSTRAP], input: JSON.stringify({ script: '__import__', args: {} }), timeoutMs: 5000 });
  let dj = null; try { dj = JSON.parse(dunder.stdout); } catch {}
  check('REAL LOCAL', 'bootstrap refuses a Python dunder name', dj?.ok === false && dj?.error === 'invalid_args', JSON.stringify(dj));

  const badIn = await runProcess({ cmd: 'python3', args: ['-I', '-B', BOOTSTRAP], input: 'not json', timeoutMs: 5000 });
  let bj = null; try { bj = JSON.parse(badIn.stdout); } catch {}
  check('REAL LOCAL', 'bootstrap answers non-JSON input with a structured invalid_args error', bj?.ok === false && bj?.error === 'invalid_args', JSON.stringify(bj));

  err = null;
  try { await runJob('py.script', { script: 'json_stats', args: { data: 1 } }, { timeoutMs: 20000 }).then((out) => { if (!out) throw new Error('empty'); }); } catch (e) { err = e; }
  check('REAL LOCAL', 'runJob() dispatches py.script directly', err === null, err?.message || 'ok');
}

// ── 7. rate limit, busy state, startup guards ─────────────────────────────
section('7. Host rate limit and startup guards (REAL LOCAL)');
titleNow = '7. rate limit';
{
  const limited = await startServer({ RUNNER_HOST_RATE_MAX: '3' });
  try {
    const codes = [];
    let last = null;
    for (let i = 0; i < 4; i++) {
      last = await call(limited.base, 'POST', '/v1/run', { body: JSON.stringify({ toolId: 'nope', args: {} }) });
      codes.push(last.status);
    }
    check('REAL LOCAL', 'requests 1–3 pass auth/limit (404 unknown job), 4th → 429 rate_limited', JSON.stringify(codes) === JSON.stringify([404, 404, 404, 429]) && last.json?.error === 'rate_limited' && Number(last.headers.get('retry-after')) >= 1, JSON.stringify(codes) + ' retry-after=' + last.headers.get('retry-after'));
  } finally {
    limited.child.kill('SIGKILL');
  }

  const noSecret = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { cwd: ROOT, env: { ...process.env, RUNNER_HOST_SECRET: '', RUNNER_HOST_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', out }); }, 5000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
  check('REAL LOCAL', 'server refuses to start without RUNNER_HOST_SECRET (exit 1 + hint)', noSecret.code === 1 && /RUNNER_HOST_SECRET/.test(noSecret.out), `exit=${noSecret.code}`);

  const shortSecret = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { cwd: ROOT, env: { ...process.env, RUNNER_HOST_SECRET: 'too-short', RUNNER_HOST_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', out }); }, 5000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
  check('REAL LOCAL', 'server refuses a secret shorter than 32 characters', shortSecret.code === 1, `exit=${shortSecret.code}`);
}

// ── 8. FFmpeg jobs — real ffmpeg/ffprobe against a throwaway local media server ──
section('8. FFmpeg jobs — probe and registered transcode presets (REAL LOCAL)');
titleNow = '8. ffmpeg jobs';
let ffSrv = null;
let mediaServer = null;
let sampleDir = null;
try {
  sampleDir = await mkdtemp(path.join(tmpdir(), 'runner-media-test-'));
  const clipPath = path.join(sampleDir, 'sample.mp4');
  const tonePath = path.join(sampleDir, 'tone.mp3');
  const mk1 = await runProcess({ cmd: 'ffmpeg', args: ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-shortest', clipPath], timeoutMs: 20000 });
  const mk2 = await runProcess({ cmd: 'ffmpeg', args: ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=3', '-c:a', 'libmp3lame', '-b:a', '96k', tonePath], timeoutMs: 20000 });
  check('REAL LOCAL', 'test fixture: generated a 2 s MP4 (testsrc + sine) and a 3 s MP3 locally', mk1.code === 0 && mk2.code === 0, `exit ${mk1.code}/${mk2.code}`);
  const clipBytes = await readFile(clipPath);
  const toneBytes = await readFile(tonePath);

  let clipHits = 0;
  mediaServer = createServer((req, res) => {
    const sendBuf = (buf, type) => { res.writeHead(200, { 'content-type': type, 'content-length': String(buf.length) }); res.end(buf); };
    if (req.url === '/sample.mp4') { clipHits++; sendBuf(clipBytes, 'video/mp4'); }
    else if (req.url === '/tone.mp3') sendBuf(toneBytes, 'audio/mpeg');
    else if (req.url === '/redir') { res.writeHead(302, { location: '/sample.mp4' }); res.end(); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve, reject) => { mediaServer.once('error', reject); mediaServer.listen(0, '127.0.0.1', resolve); });
  const mediaBase = `http://127.0.0.1:${mediaServer.address().port}`;
  const allowText = `clip=${mediaBase}/sample.mp4,tone=${mediaBase}/tone.mp3,redir=${mediaBase}/redir,gone=${mediaBase}/missing.mp4,insecure=http://media.example/x.mp4`;
  const allow = parseMediaAllow(allowText);
  ffSrv = await startServer({ RUNNER_MEDIA_ALLOW: allowText });
  const fbase = ffSrv.base;
  const runMedia = (toolId, args) => call(fbase, 'POST', '/v1/run', { body: JSON.stringify({ toolId, args }) });

  // media-less host behaviour is also covered here (manifest + errors)
  const bare = await startServer({ RUNNER_MEDIA_ALLOW: '' });
  try {
    const bm = await call(bare.base, 'GET', '/v1/manifest');
    check('REAL LOCAL', 'host with no RUNNER_MEDIA_ALLOW publishes py.script + clip.youtube', bm.status === 200 && JSON.stringify(bm.json?.tools?.map((t) => t.id)) === JSON.stringify(['py.script', 'clip.youtube', 'clip.video', 'clip.audio', 'clip.dailymotion', 'clip.aloula']), bm.json?.tools?.map((t) => t.id).join(','));
    const bt = await runCall(bare.base, 'ffmpeg.transcode', { media: 'clip', preset: 'mp4-720p' });
    check('REAL LOCAL', 'ffmpeg.transcode on the media-less host → 400 invalid_args', bt.status === 400 && bt.json?.error === 'invalid_args' && /no media sources are configured/.test(bt.json?.message || ''), `${bt.status} ${bt.json?.message}`);
  } finally {
    bare.child.kill('SIGKILL');
  }

  let r = await call(fbase, 'GET', '/v1/manifest');
  let mj = r.json;
  check('REAL LOCAL', 'manifest lists py.script + ffmpeg.probe + ffmpeg.transcode + clip.youtube with the 4 valid media ids', r.status === 200 && JSON.stringify(mj?.tools?.map((t) => t.id)) === JSON.stringify(['py.script', 'ffmpeg.probe', 'ffmpeg.transcode', 'clip.youtube', 'clip.video', 'clip.audio', 'clip.dailymotion', 'clip.aloula']) && JSON.stringify(mj.tools[1]?.inputSchema?.properties?.media?.enum) === JSON.stringify(['clip', 'tone', 'redir', 'gone']), JSON.stringify(mj?.tools?.[1]?.inputSchema?.properties?.media?.enum));
  check('REAL LOCAL', 'manifest never contains a media URL', !r.text.includes(mediaBase) && !r.text.includes('media.example') && !r.text.includes('sample.mp4'), '');
  check('REAL LOCAL', 'startup log reports the ignored insecure entry without printing URLs', /ignored 1 invalid entry/.test(ffSrv.logs()) && /media sources allowlisted: 4/.test(ffSrv.logs()) && !ffSrv.logs().includes('media.example') && !ffSrv.logs().includes('/sample.mp4'), ffSrv.logs().split('\n').filter((l) => l.includes('media')).join(' | ').slice(0, 160));

  // ── ffmpeg.probe ──
  r = await runMedia('ffmpeg.probe', { media: 'clip' });
  const p = r.json?.result;
  const pv = p?.streams?.find((s) => s.codecType === 'video');
  const pa = p?.streams?.find((s) => s.codecType === 'audio');
  check('REAL LOCAL', 'ffmpeg.probe clip → 200, runtime runner-ffmpeg, media clip', r.status === 200 && r.json.ok === true && r.json.runtime === 'runner-ffmpeg' && r.json.toolId === 'ffmpeg.probe' && p?.media === 'clip', `${r.status} ${r.json?.error || ''}`);
  check('REAL LOCAL', 'probe reports an MP4 container, duration ≈ 2 s, two streams', /mp4|mov/.test(p?.format?.formatName || '') && p?.format?.durationSec >= 1.9 && p?.format?.durationSec <= 2.3 && p?.streamCount === 2 && p?.truncated === false, JSON.stringify(p?.format));
  check('REAL LOCAL', 'probe video stream is h264 160x120 at 10 fps', pv?.codecName === 'h264' && pv?.width === 160 && pv?.height === 120 && pv?.frameRate === '10/1', JSON.stringify(pv));
  check('REAL LOCAL', 'probe audio stream is aac 44100 Hz mono', pa?.codecName === 'aac' && pa?.sampleRate === 44100 && pa?.channels === 1, JSON.stringify(pa));
  check('REAL LOCAL', 'probe result never contains the media URL, file name or a scratch path', !/127\.0\.0\.1|https?:|sample\.mp4|runner-media|\/tmp|\/home/i.test(r.text), r.text.match(/127\.0\.0\.1|https?:|sample\.mp4|runner-media|\/tmp/)?.[0] || 'clean');

  r = await runMedia('ffmpeg.probe', { media: 'tone' });
  const tp = r.json?.result;
  check('REAL LOCAL', 'ffmpeg.probe tone → 200, one mp3 audio stream, no video, ≈ 3 s', r.status === 200 && tp?.streamCount === 1 && tp?.streams?.[0]?.codecName === 'mp3' && tp?.streams?.[0]?.codecType === 'audio' && tp?.streams?.[0]?.sampleRate === 44100 && tp?.format?.durationSec >= 2.8 && tp?.format?.durationSec <= 3.4, JSON.stringify({ c: tp?.streams?.[0]?.codecName, sr: tp?.streams?.[0]?.sampleRate, dur: tp?.format?.durationSec, sc: tp?.streamCount }));

  const hitsBefore = clipHits;
  r = await runMedia('ffmpeg.probe', { media: 'redir' });
  check('REAL LOCAL', 'ffmpeg.probe on a redirecting source → 502 runner_job_error', r.status === 502 && r.json?.error === 'runner_job_error' && r.json?.ok === false, `${r.status} ${r.json?.error}`);
  await new Promise((res) => setTimeout(res, 150));
  check('REAL LOCAL', 'the redirect was not followed (no extra request reached the target media)', clipHits === hitsBefore && hitsBefore >= 1, `target hits ${hitsBefore} → ${clipHits}`);
  check('REAL LOCAL', 'redirect failure message leaks no URL, path or host name', !/127\.0\.0\.1|https?:|sample\.mp4|runner-media|\/tmp/i.test(r.json?.message || ''), r.json?.message);

  r = await runMedia('ffmpeg.probe', { media: 'gone' });
  check('REAL LOCAL', 'ffmpeg.probe on a 404 source → 502 runner_job_error with a generic message', r.status === 502 && r.json?.error === 'runner_job_error' && !/127\.0\.0\.1|missing\.mp4|https?:|runner-media|\/tmp/i.test(r.json?.message || ''), `${r.status} ${r.json?.message}`);

  for (const [label, args, needle] of [
    ['missing media', {}, 'Missing required field "media"'],
    ['unknown media id', { media: 'other' }, 'must be one of: clip, tone, redir, gone'],
    ['a URL sent as media', { media: `${mediaBase}/sample.mp4` }, 'must be one of: clip, tone, redir, gone'],
    ['an extra argument', { media: 'clip', input: 'https://evil.example/x.mp4' }, 'Unknown argument "input"'],
  ]) {
    r = await runMedia('ffmpeg.probe', args);
    check('REAL LOCAL', `ffmpeg.probe rejects ${label} → 400 invalid_args`, r.status === 400 && r.json?.error === 'invalid_args' && (r.json?.message || '').includes(needle), `${r.status} ${r.json?.message}`);
  }

  // ── ffmpeg.transcode ──
  const probeOut = async (buf, ext) => {
    const f = path.join(sampleDir, `out-${Math.random().toString(36).slice(2)}.${ext}`);
    await writeFile(f, buf);
    const res = await runProcess({ cmd: 'ffprobe', args: ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f], timeoutMs: 10000 });
    try { return JSON.parse(res.stdout); } catch { return null; }
  };

  r = await runMedia('ffmpeg.transcode', { media: 'clip', preset: 'mp4-720p' });
  const mp4 = r.json?.result;
  const mp4Buf = Buffer.from(mp4?.base64 || '', 'base64');
  check('REAL LOCAL', 'ffmpeg.transcode clip/mp4-720p → 200, runtime runner-ffmpeg, mime video/mp4', r.status === 200 && r.json.ok === true && r.json.runtime === 'runner-ffmpeg' && r.json.toolId === 'ffmpeg.transcode' && mp4?.preset === 'mp4-720p' && mp4?.mime === 'video/mp4' && mp4?.media === 'clip', `${r.status} ${r.json?.error || ''}`);
  check('REAL LOCAL', 'mp4 result: base64 decodes to the reported byte count, under the 160 KB cap and 256 KB cap', mp4Buf.length === mp4?.bytes && mp4Buf.length > 500 && mp4Buf.length <= MAX_MEDIA_OUTPUT_BYTES && r.text.length < 256 * 1024, `${mp4?.bytes} B, response ${r.text.length} chars`);
  check('REAL LOCAL', 'mp4 output has an ISO-BMFF ftyp header', mp4Buf.subarray(4, 8).toString('latin1') === 'ftyp', mp4Buf.subarray(4, 12).toString('latin1'));
  const mp4Info = await probeOut(mp4Buf, 'mp4');
  const mv = mp4Info?.streams?.find((s) => s.codec_type === 'video');
  const ma = mp4Info?.streams?.find((s) => s.codec_type === 'audio');
  check('REAL LOCAL', 'the mp4 output really is H.264 scaled to fit 1280x720 (960x720, even dims) + AAC audio', mv?.codec_name === 'h264' && mv?.width === 960 && mv?.height === 720 && mv?.width % 2 === 0 && mv?.height % 2 === 0 && ma?.codec_name === 'aac', JSON.stringify(mv && { w: mv.width, h: mv.height, c: mv.codec_name }));
  check('REAL LOCAL', 'transcode result metadata leaks no URL or path (base64 excluded)', !/127\.0\.0\.1|https?:|sample\.mp4|runner-media|\/tmp/i.test(JSON.stringify({ ...mp4, base64: '' })), '');

  r = await runMedia('ffmpeg.transcode', { media: 'tone', preset: 'mp3-128k' });
  const mp3 = r.json?.result;
  const mp3Buf = Buffer.from(mp3?.base64 || '', 'base64');
  check('REAL LOCAL', 'ffmpeg.transcode tone/mp3-128k → 200 audio/mpeg, base64 decodes to the reported bytes', r.status === 200 && mp3?.mime === 'audio/mpeg' && mp3?.preset === 'mp3-128k' && mp3Buf.length === mp3?.bytes && mp3Buf.length > 1000 && mp3Buf.length <= MAX_MEDIA_OUTPUT_BYTES, `${r.status} ${mp3?.bytes} B`);
  check('REAL LOCAL', 'mp3 output starts with an ID3 tag or an MPEG audio frame', mp3Buf.subarray(0, 3).toString('latin1') === 'ID3' || mp3Buf[0] === 0xff, mp3Buf.subarray(0, 4).toString('hex'));
  const mp3Info = await probeOut(mp3Buf, 'mp3');
  const ms = mp3Info?.streams?.[0];
  check('REAL LOCAL', 'the mp3 output really is mp3 audio, 44100 Hz, ~128 kbps, ≈ 3 s, single stream', ms?.codec_name === 'mp3' && Number(ms?.sample_rate) === 44100 && Number(mp3Info?.format?.bit_rate) >= 120000 && Number(mp3Info?.format?.bit_rate) <= 136000 && Number(mp3Info?.format?.duration) >= 2.8 && mp3Info?.streams?.length === 1, JSON.stringify({ c: ms?.codec_name, sr: ms?.sample_rate, br: mp3Info?.format?.bit_rate, d: mp3Info?.format?.duration }));

  r = await runMedia('ffmpeg.transcode', { media: 'clip', preset: 'gif-480' });
  const gif = r.json?.result;
  const gifBuf = Buffer.from(gif?.base64 || '', 'base64');
  check('REAL LOCAL', 'ffmpeg.transcode clip/gif-480 → 200 image/gif, base64 decodes to the reported bytes', r.status === 200 && gif?.mime === 'image/gif' && gif?.preset === 'gif-480' && gifBuf.length === gif?.bytes && gifBuf.length > 200 && gifBuf.length <= MAX_MEDIA_OUTPUT_BYTES, `${r.status} ${gif?.bytes} B`);
  check('REAL LOCAL', 'gif output starts with the GIF89a signature', gifBuf.subarray(0, 6).toString('latin1') === 'GIF89a', gifBuf.subarray(0, 6).toString('latin1'));
  const gifInfo = await probeOut(gifBuf, 'gif');
  const gs = gifInfo?.streams?.[0];
  check('REAL LOCAL', 'the gif output really is a 480x360 animated GIF (160x120 scaled 3x) with no audio', gs?.codec_name === 'gif' && gs?.width === 480 && gs?.height === 360 && gifInfo?.streams?.length === 1, JSON.stringify(gs && { c: gs.codec_name, w: gs.width, h: gs.height }));

  for (const [label, args, needle] of [
    ['missing preset', { media: 'clip' }, 'Missing required field "preset"'],
    ['missing media', { preset: 'gif-480' }, 'Missing required field "media"'],
    ['unknown preset', { media: 'clip', preset: 'mp4-4k' }, '"preset" must be one of: mp4-720p, mp3-128k, gif-480'],
    ['unknown media id', { media: 'https://evil.example/x.mp4', preset: 'gif-480' }, 'must be one of: clip, tone, redir, gone'],
    ['an extra filter argument', { media: 'clip', preset: 'gif-480', vf: 'scale=1:1' }, 'Unknown argument "vf"'],
    ['a numeric preset', { media: 'clip', preset: 720 }, 'must be text'],
  ]) {
    r = await runMedia('ffmpeg.transcode', args);
    check('REAL LOCAL', `ffmpeg.transcode rejects ${label} → 400 invalid_args`, r.status === 400 && r.json?.error === 'invalid_args' && (r.json?.message || '').includes(needle), `${r.status} ${r.json?.message}`);
  }

  // output cap enforced on a real transcode (290 KB source video + tiny 2 KB cap)
  let capErr = null;
  try { await runFfmpegTranscode({ media: 'clip', preset: 'mp4-720p' }, { mediaAllow: allow, outputCapBytes: 2000 }); } catch (e) { capErr = e; }
  check('REAL LOCAL', 'transcode output over the cap → too_large 413 (real ffmpeg)', capErr?.code === 'too_large' && capErr?.status === 413 && /over the 1 KB limit/.test(capErr?.message || ''), `${capErr?.code} ${capErr?.message || 'accepted'}`);
  check('REAL LOCAL', 'output-cap error message leaks no URL, path or host detail', !/127\.0\.0\.1|https?:|sample\.mp4|runner-media|\/tmp/i.test(capErr?.message || ''), capErr?.message || '');

  // runJob() dispatch for FFmpeg jobs
  const direct = await runJob(FFMPEG_PROBE_TOOL_ID, { media: 'tone' }, { mediaAllow: allow });
  check('REAL LOCAL', 'runJob() dispatches ffmpeg.probe directly', direct.runtime === 'runner-ffmpeg' && direct.result?.media === 'tone' && direct.result?.streams?.[0]?.codecName === 'mp3', `${direct.runtime} ${direct.result?.streams?.[0]?.codecName}`);

  check('REAL LOCAL', 'server log of job runs contains tool ids and timings only (no URLs or file names)', /run ok tool=ffmpeg\.probe/.test(ffSrv.logs()) && /run ok tool=ffmpeg\.transcode/.test(ffSrv.logs()) && /run error tool=ffmpeg\.probe code=runner_job_error/.test(ffSrv.logs()) && !ffSrv.logs().includes('/sample.mp4') && !ffSrv.logs().includes('/tone.mp3') && !ffSrv.logs().includes('/redir'), '');
} finally {
  if (ffSrv) ffSrv.child.kill('SIGKILL');
  if (mediaServer) await new Promise((resolve) => mediaServer.close(() => resolve()));
  if (sampleDir) { try { await rm(sampleDir, { recursive: true, force: true }); } catch {} }
}

// ── 9-11. Worker host client, Worker wiring, Worker → runner host e2e (second module keeps each file manageable) ──
const { runM3Tests } = await import('./phase3b-runner-host-tests-m3.mjs');
await runM3Tests({
  check, section,
  setTitle: (t) => { titleNow = t; },
  startServer, call, runCall, SECRET, OTHER_SECRET, ROOT, SERVER, BOOTSTRAP,
  host, runner, worker, tools, store,
  signHeaders, signatureFor, verifyRequest, manifest, validateScriptArgs, runPythonJob, PY_SCRIPTS, runJob,
  MEDIA_PRESETS, MEDIA_PRESET_IDS, MAX_MEDIA_OUTPUT_BYTES, FFMPEG_PROBE_TOOL_ID, FFMPEG_TRANSCODE_TOOL_ID,
  parseMediaAllow, validateProbeArgs, validateTranscodeArgs, summarizeProbe, runFfmpegTranscode,
  runProcess, createHmac, createHash, spawn, createServer, mkdtemp, readFile, rm, writeFile, tmpdir, path, fileURLToPath,
});

// ── summary ────────────────────────────────────────────────────────────────
console.log(`\n════ Phase 3B runner host tests (M0–M3): ${passed}/${passed + failed} passed (${realCount} real-local, ${unitCount} unit) ════`);
if (failed) {
  console.log('FAILED:');
  for (const f of failedList) console.log('  - ' + f);
  process.exit(1);
}
