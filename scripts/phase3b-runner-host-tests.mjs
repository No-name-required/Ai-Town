// Phase 3B runner host tests — M0 (auth + manifest + health) and M1 (Python jobs).
// Runs with plain Node:  node scripts/phase3b-runner-host-tests.mjs
//
// Labels: [UNIT] pure functions; [REAL LOCAL] an actual runner host process, actual Python child
// processes and real HTTP on 127.0.0.1. Nothing here touches the internet or any deployment.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signHeaders, signatureFor, verifyRequest } from '../runner/auth.mjs';
import { runProcess } from '../runner/process.mjs';
import { manifest, validateScriptArgs, runPythonJob, PY_SCRIPTS, runJob } from '../runner/jobs.mjs';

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
      env: { ...process.env, RUNNER_HOST_SECRET: SECRET, RUNNER_HOST_PORT: '0', RUNNER_HOST_BIND: '127.0.0.1', RUNNER_HOST_RATE_MAX: '500', ...extraEnv },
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
  const tool = m.tools?.[0];
  check('UNIT', 'manifest lists py.script with runtime runner-python', tool?.id === 'py.script' && tool?.runtime === 'runner-python', tool?.id);
  check('UNIT', 'script enum is exactly json_stats, csv_summary, regex_extract', JSON.stringify(tool?.inputSchema?.properties?.script?.enum) === JSON.stringify(PY_SCRIPTS) && PY_SCRIPTS.join(',') === 'json_stats,csv_summary,regex_extract', (PY_SCRIPTS || []).join(','));
  check('UNIT', 'manifest schema requires script + args (compatible with Worker validateRunnerArgs)', Array.isArray(tool?.inputSchema?.required) && tool.inputSchema.required.includes('script') && tool.inputSchema.required.includes('args') && tool.inputSchema.properties.args.type === 'object');
  check('UNIT', 'M1 manifest has no FFmpeg job yet', !JSON.stringify(m).includes('ffmpeg'), '');
  check('UNIT', 'manifest leaks no URL, secret or host path', !/https?:\/\/|secret|password|\/app|\/home/i.test(JSON.stringify(m)));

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
  check('REAL LOCAL', 'unregistered job ffmpeg.probe (M2) → 404 unknown_tool', r.status === 404 && r.json?.error === 'unknown_tool', `${r.status} ${r.json?.error}`);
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

// ── summary ────────────────────────────────────────────────────────────────
console.log(`\n════ Phase 3B runner host tests (M0/M1): ${passed}/${passed + failed} passed (${realCount} real-local, ${unitCount} unit) ════`);
if (failed) {
  console.log('FAILED:');
  for (const f of failedList) console.log('  - ' + f);
  process.exit(1);
}
