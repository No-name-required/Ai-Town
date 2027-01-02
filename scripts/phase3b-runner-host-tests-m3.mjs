// Phase 3B runner host tests — M3 sections (9–11): Worker host client (signing, config, cache,
// error mapping), Worker wiring (runner.js dispatch, /api/tools routes, client gate) and the
// Worker -> runner host end-to-end through worker.fetch.
// Driven by scripts/phase3b-runner-host-tests.mjs:  node scripts/phase3b-runner-host-tests.mjs
export async function runM3Tests(ctx) {
  const {
    check, section, setTitle, startServer, call, runCall, SECRET, OTHER_SECRET, ROOT, SERVER, BOOTSTRAP,
    host, runner, worker, tools, store, signHeaders, signatureFor, verifyRequest, manifest,
    validateScriptArgs, runPythonJob, PY_SCRIPTS, runJob, MEDIA_PRESETS, MEDIA_PRESET_IDS, MAX_MEDIA_OUTPUT_BYTES,
    FFMPEG_PROBE_TOOL_ID, FFMPEG_TRANSCODE_TOOL_ID, parseMediaAllow, validateProbeArgs, validateTranscodeArgs,
    summarizeProbe, runFfmpegTranscode, runProcess, createHmac, createHash, spawn, createServer, mkdtemp,
    readFile, rm, writeFile, tmpdir, path, fileURLToPath,
  } = ctx;

// ── 9. Worker client for the runner host — src/runner-host.js + wiring (UNIT, mock fetch) ──
section('9. Worker runner-host client — signing, config, cache, error mapping (UNIT)');
setTitle('9. host client');
const HOST_SECRET = 'h0st'.repeat(8); // 32 chars, test-only
const HOST_ENV = { RUNNER_HOST_URL: 'https://runner.example.com', RUNNER_HOST_SECRET: HOST_SECRET };
const MOCK_MANIFEST = {
  ok: true, service: 'pixelton-runner', version: '0.3.0',
  tools: [
    { id: 'py.script', name: 'Run Python script (runner)', icon: '🐍', category: 'Runner · Python', runtime: 'runner-python', approval: 'ask', timeoutMs: 25000, description: 'Registered Python scripts only.', inputSchema: { type: 'object', properties: { script: { type: 'string', enum: ['json_stats', 'csv_summary', 'regex_extract'] }, args: { type: 'object' } }, required: ['script', 'args'] } },
    { id: 'ffmpeg.probe', name: 'Probe media (FFmpeg)', icon: '🎬', category: 'Runner · FFmpeg', runtime: 'runner-ffmpeg', approval: 'ask', timeoutMs: 25000, description: 'Probe allowlisted media.', inputSchema: { type: 'object', properties: { media: { type: 'string', enum: ['clip'] } }, required: ['media'] } },
    { id: 'ffmpeg.transcode', name: 'Transcode media (FFmpeg)', icon: '🎞️', category: 'Runner · FFmpeg', runtime: 'runner-ffmpeg', approval: 'ask', timeoutMs: 25000, description: 'Transcode allowlisted media.', inputSchema: { type: 'object', properties: { media: { type: 'string', enum: ['clip'] }, preset: { type: 'string', enum: ['mp4-720p', 'mp3-128k', 'gif-480'] } }, required: ['media', 'preset'] } },
    // entries a hostile/buggy host might send — all must be dropped
    { id: 'shell.run', name: 'evil', runtime: 'runner-python', inputSchema: {} },
    { id: 'py.wrong', name: 'wrong family', runtime: 'runner-ffmpeg', inputSchema: {} },
    { id: 'ffmpeg.wrong', name: 'wrong family', runtime: 'runner-python', inputSchema: {} },
    { id: 'py.Bad Id', name: 'bad id', runtime: 'runner-python', inputSchema: {} },
    { id: 'py.auto', name: 'wants auto', runtime: 'runner-python', approval: 'auto', inputSchema: { type: 'object', properties: { 'bad key!': { type: 'string' }, data: { type: 'string', enum: ['a', 'b', 7], description: 'x'.repeat(500) } }, required: ['mystery', 'data', 'data', 5] } },
    'not-an-object', null,
  ],
};
const jsonReply = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
function mockFetch(handler) {
  const calls = [];
  const f = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init, calls.length); };
  f.calls = calls;
  return f;
}
const okHost = (over = {}) => (url, init) => {
  if (url.endsWith('/v1/manifest')) return jsonReply(over.manifest || MOCK_MANIFEST);
  const b = JSON.parse(init.body || '{}');
  return jsonReply({ ok: true, toolId: b.toolId, runtime: b.toolId.startsWith('py.') ? 'runner-python' : 'runner-ffmpeg', ms: 4, result: { echo: b.args, tool: b.toolId, ...(over.result || {}) } });
};
const expectHostError = async (fn, code, status) => {
  try { const v = await fn(); return { ok: false, detail: `did not throw (returned ${JSON.stringify(v)?.slice(0, 60)})` }; }
  catch (e) { return { ok: e && e.code === code && (status === undefined || e.status === status), detail: `${e?.name || 'Error'} ${e?.code}/${e?.status}: ${String(e?.message || e).slice(0, 110)}`, err: e }; }
};
{
  // ── signing vector cross-check against runner/auth.mjs + node:crypto ──
  const body = JSON.stringify({ toolId: 'py.script', args: { script: 'json_stats', args: { data: [1, 2, 3] } } });
  const ts = 1700000000; const nonce = 'b'.repeat(32);
  const ours = await host.signHostRequest({ secret: HOST_SECRET, body, timestamp: ts, nonce });
  const ref = signHeaders({ secret: HOST_SECRET, body, timestamp: ts, nonce });
  check('UNIT', 'signHostRequest produces the same three headers as runner/auth.mjs signHeaders()', ours['x-runner-timestamp'] === ref['x-runner-timestamp'] && ours['x-runner-nonce'] === ref['x-runner-nonce'] && ours['x-runner-signature'] === ref['x-runner-signature'] && /^[0-9a-f]{64}$/.test(ours['x-runner-signature']), ours['x-runner-signature'].slice(0, 16) + '…');
  const verified = verifyRequest({ secret: HOST_SECRET, headers: ours, body, now: ts * 1000 });
  check('UNIT', 'the host-side verifier accepts the Worker-signed request', verified.ok === true, JSON.stringify(verified));
  check('UNIT', 'sha256Hex matches node:crypto (known "abc" vector + request body)', (await host.sha256Hex('abc')) === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' && (await host.sha256Hex(body)) === createHash('sha256').update(body).digest('hex'), await host.sha256Hex('abc'));
  check('UNIT', 'hmacHex matches node:crypto createHmac', (await host.hmacHex(HOST_SECRET, 'msg')) === createHmac('sha256', HOST_SECRET).update('msg').digest('hex'));
  const n1 = host.randomNonce(); const n2 = host.randomNonce();
  check('UNIT', 'randomNonce is 32 hex chars and not repeated', /^[0-9a-f]{32}$/.test(n1) && /^[0-9a-f]{32}$/.test(n2) && n1 !== n2, n1.slice(0, 8) + '…');
  const tampered = verifyRequest({ secret: HOST_SECRET, headers: ours, body: body + ' ', now: ts * 1000 });
  check('UNIT', 'a tampered body fails the host-side verifier', tampered.ok === false && tampered.reason === 'bad_signature', tampered.reason);

  // ── configuration guard ──
  const cfgCases = [
    [{}, false, 'nothing set'],
    [{ RUNNER_HOST_URL: 'https://runner.example.com' }, false, 'URL without secret'],
    [{ RUNNER_HOST_SECRET: HOST_SECRET }, false, 'secret without URL'],
    [{ RUNNER_HOST_URL: 'https://runner.example.com', RUNNER_HOST_SECRET: 'short' }, false, 'secret shorter than 32 chars'],
    [{ RUNNER_HOST_URL: 'http://runner.example.com', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'plain http to a public host'],
    [{ RUNNER_HOST_URL: 'https://10.0.0.5', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'https to a private IP'],
    [{ RUNNER_HOST_URL: 'https://127.0.0.1:8080', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'https to loopback'],
    [{ RUNNER_HOST_URL: 'https://localhost:8080', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'https to localhost'],
    [{ RUNNER_HOST_URL: 'https://runner.internal', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'https to an internal name'],
    [{ RUNNER_HOST_URL: 'https://user:pw@runner.example.com', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'embedded credentials'],
    [{ RUNNER_HOST_URL: 'https://runner.example.com/api', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'URL with a path'],
    [{ RUNNER_HOST_URL: 'https://runner.example.com/?x=1', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'URL with a query'],
    [{ RUNNER_HOST_URL: 'ftp://runner.example.com', RUNNER_HOST_SECRET: HOST_SECRET }, false, 'non-http scheme'],
    [{ RUNNER_HOST_URL: 'https://runner.example.com:8443', RUNNER_HOST_SECRET: 'k'.repeat(41) }, true, 'https public host with a port'],
    [{ RUNNER_HOST_URL: 'https://runner.example.com/', RUNNER_HOST_SECRET: HOST_SECRET }, true, 'https public host with trailing slash'],
    [{ RUNNER_HOST_URL: 'http://127.0.0.1:8787', RUNNER_HOST_SECRET: HOST_SECRET }, true, 'http loopback (local tests)'],
    [{ RUNNER_HOST_URL: 'http://localhost:8787', RUNNER_HOST_SECRET: HOST_SECRET }, true, 'http localhost (local tests)'],
    [{ RUNNER_HOST_URL: 'http://[::1]:8787', RUNNER_HOST_SECRET: HOST_SECRET }, true, 'http IPv6 loopback (local tests)'],
  ];
  for (const [env, ok, label] of cfgCases) {
    const c = host.readRunnerHostConfig(env);
    check('UNIT', `runner host config: ${label} → ${ok ? 'configured' : 'refused'}`, c.configured === ok && (!ok || c.base.startsWith('http')), ok ? c.base : c.problem);
  }
  const goodCfg = host.readRunnerHostConfig(HOST_ENV);
  check('UNIT', 'configured base is just the origin and the secret is kept separate', goodCfg.base === 'https://runner.example.com' && goodCfg.secret === HOST_SECRET && !goodCfg.base.includes('example.com/'), goodCfg.base);
  const problemText = cfgCases.map(([env]) => host.readRunnerHostConfig(env).problem).join(' ');
  check('UNIT', 'config problem messages never echo the secret or the configured host', !problemText.includes(HOST_SECRET) && !problemText.includes('runner.example.com') && problemText.length > 0, problemText.slice(0, 70) + '…');

  // ── manifest sanitising ──
  const san = MOCK_MANIFEST.tools.slice(0, 3).map((t) => host.sanitizeHostTool(t));
  check('UNIT', 'sanitizeHostTool keeps py.script / ffmpeg.probe / ffmpeg.transcode with the right runtimes and approval ask', san.every((t) => t && t.approval === 'ask' && t.runtime === (t.id.startsWith('py.') ? 'runner-python' : 'runner-ffmpeg')) && san.map((t) => t.id).join(',') === 'py.script,ffmpeg.probe,ffmpeg.transcode', san.map((t) => `${t?.id}/${t?.runtime}`).join(' '));
  const rejected = MOCK_MANIFEST.tools.slice(3).map((t) => host.sanitizeHostTool(t));
  check('UNIT', 'sanitizeHostTool drops unknown ids, wrong runtime families, bad ids and non-objects', rejected.every((t) => t === null || t.id === 'py.auto'), rejected.map((t) => t?.id || 'null').join(','));
  const auto = host.sanitizeHostTool(MOCK_MANIFEST.tools.find((t) => t.id === 'py.auto'));
  check('UNIT', 'a host manifest cannot claim approval "auto" (forced to ask)', auto?.approval === 'ask', auto?.approval);
  check('UNIT', 'host schema keeps only 20 clean properties, valid enum strings and clips descriptions', Object.keys(auto.inputSchema.properties).join(',') === 'data' && JSON.stringify(auto.inputSchema.properties.data.enum) === '["a","b"]' && auto.inputSchema.properties.data.description.length <= 200 && JSON.stringify(auto.inputSchema.required) === '["data"]' && auto.inputSchema.type === 'object', JSON.stringify(auto.inputSchema).slice(0, 160));
  const wide = host.sanitizeHostTool({ id: 'py.wide', runtime: 'runner-python', inputSchema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, { type: 'string' }])), required: ['p0', 'p0', 'p24'] } });
  check('UNIT', 'host schema with 25 properties is clipped to 20, required de-duplicated and limited to kept props', Object.keys(wide.inputSchema.properties).length === 20 && JSON.stringify(wide.inputSchema.required) === '["p0"]', `${Object.keys(wide.inputSchema.properties).length} props, required ${JSON.stringify(wide.inputSchema.required)}`);
  check('UNIT', 'sanitizeHostTool clips oversized names/descriptions and rejects non-string ids', host.sanitizeHostTool({ id: 'py.x', name: 'n'.repeat(500), description: 'd'.repeat(900), runtime: 'runner-python', inputSchema: {} }).name.length === 60 && host.sanitizeHostTool({ id: 42, runtime: 'runner-python' }) === null);

  // ── manifest cache through listHostTools ──
  host.resetRunnerHostCache();
  const mf = mockFetch(okHost());
  const l1 = await host.listHostTools(HOST_ENV, mf);
  check('UNIT', 'listHostTools fetches /v1/manifest once, drops hostile entries, reports online', l1.configured === true && l1.online === true && l1.tools.map((t) => t.id).join(',') === 'py.script,ffmpeg.probe,ffmpeg.transcode,py.auto' && mf.calls.length === 1, l1.tools.map((t) => t.id).join(','));
  const firstReq = mf.calls[0];
  const firstCheck = verifyRequest({ secret: HOST_SECRET, headers: firstReq.init.headers, body: '', now: Date.now() });
  check('UNIT', 'manifest request is a signed GET with redirect:"manual"', firstReq.url === 'https://runner.example.com/v1/manifest' && firstReq.init.method === 'GET' && firstReq.init.redirect === 'manual' && firstCheck.ok === true && firstReq.init.body === undefined, JSON.stringify(firstCheck));
  await host.listHostTools(HOST_ENV, mf);
  check('UNIT', 'second catalog load is served from the 5-minute cache (no new request)', mf.calls.length === 1, `calls=${mf.calls.length}`);
  await host.listHostTools(HOST_ENV, mf, { fresh: true });
  check('UNIT', 'fresh:true bypasses the cache (used after a tool-id miss)', mf.calls.length === 2, `calls=${mf.calls.length}`);
  host.resetRunnerHostCache();
  await host.listHostTools(HOST_ENV, mf);
  check('UNIT', 'resetRunnerHostCache() forces a new manifest request', mf.calls.length === 3, `calls=${mf.calls.length}`);

  // failure keeps the stale list but reports offline and drops the TTL
  host.resetRunnerHostCache();
  let failNext = false;
  const flaky = mockFetch((url, init) => failNext ? Promise.reject(new Error('connect ECONNREFUSED 203.0.113.9:443')) : okHost()(url, init));
  await host.listHostTools(HOST_ENV, flaky);
  failNext = true;
  const stale = await host.listHostTools(HOST_ENV, flaky, { fresh: true });
  const stale2 = await host.listHostTools(HOST_ENV, flaky);
  check('UNIT', 'manifest failure after a good load → online:false, stale tool list kept, next load retries', stale.configured === true && stale.online === false && stale.tools.length === 4 && stale2.online === false && flaky.calls.length === 3, `calls=${flaky.calls.length}`);
  host.resetRunnerHostCache();
  const down = await host.listHostTools(HOST_ENV, mockFetch(() => Promise.reject(new Error('getaddrinfo ENOTFOUND runner.example.com'))));
  check('UNIT', 'manifest failure with no cache → configured:true, online:false, no tools (never throws)', down.configured === true && down.online === false && down.tools.length === 0, JSON.stringify({ c: down.configured, o: down.online, n: down.tools.length }));
  const unauth = await host.listHostTools(HOST_ENV, mockFetch(() => jsonReply({ ok: false, error: 'unauthorized', message: 'Missing or invalid runner signature.' }, 401)));
  check('UNIT', 'manifest 401 → configured but offline, no tools, no host message leaked', unauth.configured === true && unauth.online === false && unauth.tools.length === 0, '');
  const redirect = await host.listHostTools(HOST_ENV, mockFetch(() => new Response('', { status: 302, headers: { location: 'https://evil.example/x' } })));
  check('UNIT', 'manifest redirect (302) is not followed and counts as offline', redirect.online === false && redirect.tools.length === 0, '');
  const hugeManifest = await host.listHostTools(HOST_ENV, mockFetch(() => new Response('{"ok":true,"tools":[],"pad":"' + 'x'.repeat(host.MAX_HOST_RESPONSE_CHARS + 1024) + '"}', { status: 200 })));
  check('UNIT', 'oversized manifest reply (over the reply cap) → offline', hugeManifest.online === false && hugeManifest.tools.length === 0, '');
  check('UNIT', 'unconfigured env → listHostTools returns configured:false without fetching', (() => { let n = 0; return host.listHostTools({}, async () => { n++; return jsonReply({}); }).then((x) => x.configured === false && x.online === false && x.tools.length === 0 && n === 0); })(), '');

  // ── callHostTool: request shape, success and error mapping ──
  const okMock = mockFetch(okHost());
  const out = await host.callHostTool(HOST_ENV, 'py.script', { script: 'json_stats', args: { data: { a: 1 } } }, okMock);
  const runReq = okMock.calls[0];
  const sent = JSON.parse(runReq.init.body);
  check('UNIT', 'callHostTool POSTs a signed JSON body to /v1/run and returns {runtime,result,ms}', runReq.url === 'https://runner.example.com/v1/run' && runReq.init.method === 'POST' && runReq.init.redirect === 'manual' && verifyRequest({ secret: HOST_SECRET, headers: runReq.init.headers, body: runReq.init.body, now: Date.now() }).ok === true && sent.toolId === 'py.script' && sent.args.script === 'json_stats' && out.runtime === 'runner-python' && out.result.echo.args.data.a === 1 && typeof out.ms === 'number', runReq.url);
  const ffOut = await host.callHostTool(HOST_ENV, 'ffmpeg.transcode', { media: 'clip', preset: 'gif-480' }, mockFetch(okHost()));
  check('UNIT', 'ffmpeg.* calls come back with runtime runner-ffmpeg', ffOut.runtime === 'runner-ffmpeg' && ffOut.result.tool === 'ffmpeg.transcode', ffOut.runtime);
  let r = await expectHostError(() => host.callHostTool({}, 'py.script', {}, mockFetch(okHost())), 'runner_host_not_configured', 503);
  check('UNIT', 'call without RUNNER_HOST_URL/SECRET → runner_host_not_configured 503 (generic message naming the vars)', r.ok && /RUNNER_HOST_URL/.test(r.detail) && /RUNNER_HOST_SECRET/.test(r.detail), r.detail);
  const noBody = mockFetch(okHost());
  r = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', { script: 'csv_summary', args: { csv: 'x'.repeat(30 * 1024) } }, noBody), 'too_large', 413);
  check('UNIT', 'arguments over the 24 KB host body cap → too_large 413 before any request', r.ok && noBody.calls.length === 0, r.detail);
  r = await expectHostError(() => host.callHostTool(HOST_ENV, 'sh.run', {}, mockFetch(okHost())), 'unknown_tool', 404);
  check('UNIT', 'ids outside py.* / ffmpeg.* are refused before any request', r.ok, r.detail);

  const errCases = [
    [400, { ok: false, error: 'invalid_args', message: '"script" must be one of: json_stats, csv_summary, regex_extract' }, 'invalid_args', 400],
    [401, { ok: false, error: 'unauthorized', message: 'Missing or invalid runner signature.' }, 'runner_host_unauthorized', 502],
    [404, { ok: false, error: 'not_found', message: 'Unknown runner route.' }, 'unknown_tool', 404],
    [413, { ok: false, error: 'too_large', message: 'The transcoded output is 300 KB, over the 160 KB limit.' }, 'too_large', 413],
    [429, { ok: false, error: 'rate_limited', message: 'Too many runner requests; try again in 7 s.' }, 'rate_limited', 429],
    [503, { ok: false, error: 'runner_busy', message: 'The runner is busy; try again shortly.' }, 'runner_busy', 503],
    [504, { ok: false, error: 'runner_timeout', message: 'The job timed out and was stopped.' }, 'runner_timeout', 504],
    [502, { ok: false, error: 'runner_job_error', message: 'ffprobe could not read that media source (missing, unsupported, or refused a redirect).' }, 'runner_job_error', 502],
    [500, { ok: false, error: 'weird', message: 'oops' }, 'runner_host_unreachable', 502],
  ];
  for (const [status, bodyObj, code, outStatus] of errCases) {
    const e = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => jsonReply(bodyObj, status))), code, outStatus);
    check('UNIT', `host ${status} ${bodyObj.error} → ${code} ${outStatus}`, e.ok, e.detail);
  }
  const e401 = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => jsonReply({ ok: false, error: 'unauthorized', message: 'Missing or invalid runner signature.' }, 401))), 'runner_host_unauthorized', 502);
  check('UNIT', '401 message is the fixed Worker wording (host text not passed through)', e401.ok && /RUNNER_HOST_SECRET matches/.test(e401.detail), e401.detail);
  const leaky = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => jsonReply({ ok: false, error: 'runner_job_error', message: 'ffmpeg failed on https://runner.example.com/inbox/secret-clip.mp4?token=abc' }, 502))), 'runner_job_error', 502);
  check('UNIT', 'URLs inside host error messages are masked as [link] and control chars stripped', leaky.ok && leaky.detail.includes('[link]') && !leaky.detail.includes('runner.example.com') && !leaky.detail.includes('secret-clip') && !leaky.detail.includes('token=abc') && leaky.detail.length < 380, leaky.detail);
  check('UNIT', 'maskHostMessage clips to 300 chars and strips newlines/escapes', host.maskHostMessage('a'.repeat(400)).length === 300 && host.maskHostMessage('x\n\u001b[31mred').indexOf('\n') < 0 && !host.maskHostMessage('x\u001b[31m').includes('\u001b'), host.maskHostMessage('x\n\u001b[31mred'));
  const netErr = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => Promise.reject(new Error('connect ECONNREFUSED https://runner.example.com secret ' + HOST_SECRET)))), 'runner_host_unreachable', 502);
  check('UNIT', 'network failure → runner_host_unreachable 502 with a fixed message (no URL, no secret, no raw error text)', netErr.ok && netErr.detail.includes('Could not reach the runner host') && !netErr.detail.includes('runner.example.com') && !netErr.detail.includes(HOST_SECRET) && !netErr.detail.includes('ECONNREFUSED'), netErr.detail);
  const redirRun = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => new Response('', { status: 302, headers: { location: 'https://evil.example/v1/run' } }))), 'runner_host_unreachable', 502);
  check('UNIT', 'redirect on /v1/run is refused (never followed)', redirRun.ok && /redirect/.test(redirRun.detail), redirRun.detail);
  const bigReply = await expectHostError(() => host.callHostTool(HOST_ENV, 'ffmpeg.transcode', {}, mockFetch(() => new Response('{"ok":true,"result":{"base64":"' + 'A'.repeat(host.MAX_HOST_RESPONSE_CHARS + 1024) + '"}}', { status: 200 }))), 'runner_host_unreachable', 502);
  check('UNIT', 'reply over the reply cap is refused instead of buffered for the browser', bigReply.ok && /larger than/.test(bigReply.detail), bigReply.detail);
  const garbage = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => new Response('<html>bad gateway</html>', { status: 502 }))), 'runner_host_unreachable', 502);
  check('UNIT', 'non-JSON host reply → runner_host_unreachable 502', garbage.ok, garbage.detail);
  const wrongTool = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, mockFetch(() => jsonReply({ ok: true, toolId: 'ffmpeg.probe', runtime: 'runner-ffmpeg', result: {} }))), 'runner_host_unreachable', 502);
  check('UNIT', 'a reply for a different tool id is rejected', wrongTool.ok && /different tool/.test(wrongTool.detail), wrongTool.detail);
  const silent = mockFetch((url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }); }));
  const timedOut = await expectHostError(() => host.callHostTool(HOST_ENV, 'py.script', {}, silent, { timeoutMs: 70 }), 'runner_timeout', 504);
  check('UNIT', 'a host that never answers within the client timeout → runner_timeout 504 (request aborted)', timedOut.ok && /within/.test(timedOut.detail), timedOut.detail);
  const errTexts = [e401, leaky, netErr, redirRun, bigReply, garbage, wrongTool, timedOut].map((x) => x.detail).join(' ');
  check('UNIT', 'no error text contains the runner host URL or the shared secret', !errTexts.includes('https://runner.example.com') && !errTexts.includes(HOST_SECRET), 'clean');
}

// ── 10. runner.js integration + Worker routes + client gate (UNIT, mock fetch) ──
section('10. Worker wiring — runner.js dispatch, /api/tools routes, client gate (UNIT)');
setTitle('10. worker wiring');
{
  host.resetRunnerHostCache();
  const mf = mockFetch(okHost());
  const cat = await runner.listRunnerTools(HOST_ENV, mf);
  check('UNIT', 'listRunnerTools appends host tools and reports runnerHost{Configured,Online,Tools}', cat.tools.map((t) => t.id).join(',') === 'py.script,ffmpeg.probe,ffmpeg.transcode,py.auto' && cat.info.runnerHostConfigured === true && cat.info.runnerHostOnline === true && cat.info.runnerHostTools === 4, JSON.stringify(cat.info));
  const catText = JSON.stringify(cat);
  check('UNIT', 'catalog JSON leaks no host URL, secret, service name or path', !catText.includes(HOST_SECRET) && !catText.includes('runner.example.com') && !catText.includes('pixelton-runner') && !/https?:\/\//i.test(catText), 'clean');
  const noHost = await runner.listRunnerTools({}, mf);
  check('UNIT', 'without host config the catalog has no Python/FFmpeg tools and flags are false', noHost.tools.length === 0 && noHost.info.runnerHostConfigured === false && noHost.info.runnerHostOnline === false && noHost.info.runnerHostTools === 0, JSON.stringify(noHost.info));

  // dispatch through the cache (no new manifest request for a known id)
  const before = mf.calls.filter((c) => c.url.endsWith('/v1/manifest')).length;
  const runOut = await runner.runRunnerTool(HOST_ENV, 'py.script', { script: 'json_stats', args: { data: [1, 2] } }, mf);
  const runCalls = mf.calls.filter((c) => c.url.endsWith('/v1/run'));
  check('UNIT', 'runRunnerTool dispatches py.script to the host and returns runtime runner-python', runOut.runtime === 'runner-python' && runOut.result.tool === 'py.script' && runOut.result.echo.script === 'json_stats' && runCalls.length === 1, runOut.runtime);
  check('UNIT', 'known tool ids do not trigger an extra manifest fetch', mf.calls.filter((c) => c.url.endsWith('/v1/manifest')).length === before, `manifest calls ${before}`);
  const runBody = runCalls[0].init.body;
  check('UNIT', 'the /v1/run request body is signed with the same secret (verified against the reference verifier)', verifyRequest({ secret: HOST_SECRET, headers: runCalls[0].init.headers, body: runBody, now: Date.now() }).ok === true && JSON.parse(runBody).args.args.data.length === 2, '');

  const ffRun = await runner.runRunnerTool(HOST_ENV, 'ffmpeg.probe', { media: 'clip' }, mf);
  check('UNIT', 'runRunnerTool dispatches ffmpeg.probe → runtime runner-ffmpeg', ffRun.runtime === 'runner-ffmpeg' && ffRun.result.tool === 'ffmpeg.probe', ffRun.runtime);

  let r = await expectHostError(() => runner.runRunnerTool(HOST_ENV, 'py.script', { script: 'shell_exec', args: {} }, mf), 'invalid_args', 400);
  check('UNIT', 'Worker schema check rejects a bad script enum before calling /v1/run', r.ok && /must be one of/.test(r.detail), r.detail);
  r = await expectHostError(() => runner.runRunnerTool(HOST_ENV, 'py.script', { script: 'json_stats' }, mf), 'invalid_args', 400);
  check('UNIT', 'Worker schema check rejects missing required fields', r.ok && /Missing required field/.test(r.detail), r.detail);
  const autoOut = await runner.runRunnerTool(HOST_ENV, 'py.auto', { data: 'a' }, mf);
  check('UNIT', 'a host-declared py.* tool runs only through the host (checked against its sanitised schema), runtime from the py.* family', autoOut.runtime === 'runner-python' && autoOut.result.tool === 'py.auto' && !JSON.stringify(host.sanitizeHostTool(MOCK_MANIFEST.tools.find((t) => t.id === 'py.auto')).inputSchema).includes('bad key'), autoOut.runtime);
  r = await expectHostError(() => runner.runRunnerTool(HOST_ENV, 'py.auto', { data: 123 }, mf), 'invalid_args', 400);
  check('UNIT', 'the host tool schema is enforced by the Worker (non-string enum value rejected)', r.ok, r.detail);
  r = await expectHostError(() => runner.runRunnerTool(HOST_ENV, 'py.nope', {}, mf), 'unknown_tool', 404);
  check('UNIT', 'unknown py.* id on a connected host → 404 unknown_tool (after one fresh manifest retry)', r.ok && /does not offer/.test(r.detail), r.detail);
  host.resetRunnerHostCache();
  const onlyPy = mockFetch((url, init) => url.endsWith('/v1/manifest') ? jsonReply({ ok: true, version: '0.3.0', tools: [MOCK_MANIFEST.tools[0]] }) : okHost()(url, init));
  r = await expectHostError(() => runner.runRunnerTool(HOST_ENV, 'ffmpeg.probe', { media: 'clip' }, onlyPy), 'unknown_tool', 404);
  check('UNIT', 'ffmpeg.* id on a host without allowlisted media → 404 unknown_tool', r.ok, r.detail);
  r = await expectHostError(() => runner.runRunnerTool(HOST_ENV, 'py.script', { script: 'json_stats', args: { data: 1 } }, mockFetch(() => jsonReply({ ok: false, error: 'runner_busy', message: 'The runner is busy; try again shortly.' }, 503))), 'runner_busy', 503);
  check('UNIT', 'host runner_busy becomes RunnerError runner_busy 503 through runRunnerTool', r.ok && /busy/.test(r.detail), r.detail);
  const noHostMock = mockFetch(okHost());
  r = await expectHostError(() => runner.runRunnerTool({}, 'py.script', { script: 'json_stats', args: { data: 1 } }, noHostMock), 'runner_host_not_configured', 503);
  check('UNIT', 'py.* without host config → runner_host_not_configured 503 and nothing is fetched', r.ok && noHostMock.calls.length === 0, r.detail);

  // ── Worker routes with a stubbed outbound fetch ──
  const savedFetch = globalThis.fetch;
  try {
    runner.resetRunnerRateLimit(); host.resetRunnerHostCache();
    const wf = mockFetch(okHost({ result: { note: 'hi' } }));
    globalThis.fetch = wf;
    const call = (path, init, env = HOST_ENV) => worker.fetch(new Request('https://village.test' + path, init), env);
    const post = (body, env = HOST_ENV) => call('/api/tools/run', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://village.test' }, body: JSON.stringify(body) }, env);
    let res = await call('/api/tools');
    let data = await res.json();
    check('UNIT', 'GET /api/tools offers host tools + host status fields', res.status === 200 && data.tools.some((t) => t.id === 'py.script') && data.tools.some((t) => t.id === 'ffmpeg.transcode') && data.info.runnerHostConfigured === true && data.info.runnerHostOnline === true && data.info.runnerHostTools === 4, JSON.stringify(data.info));
    check('UNIT', 'GET /api/tools response contains no secret, host URL or service name', !JSON.stringify(data).includes(HOST_SECRET) && !JSON.stringify(data).includes('runner.example.com') && !JSON.stringify(data).includes('pixelton-runner'), '');
    res = await post({ toolId: 'py.script', args: { script: 'json_stats', args: { data: { a: 1 } } } });
    data = await res.json();
    check('UNIT', 'POST /api/tools/run py.script → 200 {ok:true, runtime:runner-python, result}', res.status === 200 && data.ok === true && data.runtime === 'runner-python' && data.toolId === 'py.script' && data.result.tool === 'py.script' && data.result.echo.script === 'json_stats', `${res.status} ${data.error || ''}`);
    res = await post({ toolId: 'ffmpeg.transcode', args: { media: 'clip', preset: 'gif-480' } });
    data = await res.json();
    check('UNIT', 'POST /api/tools/run ffmpeg.transcode → 200 runtime runner-ffmpeg', res.status === 200 && data.ok === true && data.runtime === 'runner-ffmpeg' && data.result.note === 'hi', `${res.status} ${data.error || ''}`);
    res = await post({ toolId: 'py.script', args: { script: 'shell_exec', args: {} } });
    data = await res.json();
    check('UNIT', 'POST /api/tools/run with a bad script → 400 invalid_args', res.status === 400 && data.error === 'invalid_args' && /must be one of/.test(data.message), `${res.status} ${data.error}`);
    res = await post({ toolId: 'ffmpeg.probe', args: { media: 'https://evil.example/x.mp4' } });
    data = await res.json();
    check('UNIT', 'POST /api/tools/run with a URL as media → 400 invalid_args', res.status === 400 && data.error === 'invalid_args', `${res.status} ${data.error}`);
    res = await post({ toolId: 'py.script', args: { script: 'json_stats', args: { data: 1 } } }, {});
    data = await res.json();
    check('UNIT', 'POST /api/tools/run py.script without host config → 503 runner_host_not_configured', res.status === 503 && data.error === 'runner_host_not_configured', `${res.status} ${data.error}`);
    res = await post({ toolId: 'nope.tool', args: {} });
    data = await res.json();
    check('UNIT', 'POST /api/tools/run unrelated unknown id → 404 unknown_tool', res.status === 404 && data.error === 'unknown_tool', `${res.status} ${data.error}`);
    // host-reported error with a URL in it must be scrubbed before reaching the browser
    globalThis.fetch = mockFetch((url, init) => url.endsWith('/v1/manifest') ? jsonReply(MOCK_MANIFEST) : jsonReply({ ok: false, error: 'runner_job_error', message: 'failed at https://runner.example.com/inbox/clip.mp4' }, 502));
    res = await post({ toolId: 'py.script', args: { script: 'json_stats', args: { data: 1 } } });
    data = await res.json();
    check('UNIT', 'route error from the host is scrubbed (no host URL/path in the response message)', res.status === 502 && data.error === 'runner_job_error' && data.message.includes('[link]') && !JSON.stringify(data).includes('runner.example.com') && !JSON.stringify(data).includes('inbox/clip.mp4'), `${res.status} ${data.error}`);
  } finally { globalThis.fetch = savedFetch; host.resetRunnerHostCache(); runner.resetRunnerRateLimit(); }

  // ── client gate: runner-python / runner-ffmpeg manifests through checkToolCall ──
  const town0 = store.freshState();
  const agentId = town0.agents[0].id;
  const pyM = host.sanitizeHostTool(MOCK_MANIFEST.tools[0]);
  const probeM = host.sanitizeHostTool(MOCK_MANIFEST.tools[1]);
  const transM = host.sanitizeHostTool(MOCK_MANIFEST.tools[2]);
  let t = tools.setRunnerTools(town0, [pyM, probeM, transM], { runnerHostConfigured: true, runnerHostOnline: true, runnerHostTools: 3, httpAllowConfigured: false, httpHosts: 0, mcpServers: 0 });
  check('UNIT', 'setRunnerTools stores runnerHost status fields', t.toolRegistry.runnerInfo.runnerHostConfigured === true && t.toolRegistry.runnerInfo.runnerHostOnline === true && t.toolRegistry.runnerInfo.runnerHostTools === 3, JSON.stringify(t.toolRegistry.runnerInfo));
  check('UNIT', 'normToolRegistry round-trip keeps the runnerHost status fields', (() => { const ri = tools.normToolRegistry(t.toolRegistry).runnerInfo; return ri.runnerHostConfigured === true && ri.runnerHostOnline === true && ri.runnerHostTools === 3; })(), '');
  const listed = tools.listTools(t);
  const pyTool = listed.find((x) => x.id === 'py.script'); const ffTool = listed.find((x) => x.id === 'ffmpeg.probe'); const trTool = listed.find((x) => x.id === 'ffmpeg.transcode');
  check('UNIT', 'host manifests appear in listTools with callable same-origin handlers (never page code)', !!pyTool && !!ffTool && !!trTool && [pyTool, ffTool, trTool].every((x) => x.runner === true && typeof x.run === 'function' && x.builtin === false), `${pyTool?.runtime} ${ffTool?.runtime} ${trTool?.runtime}`);
  check('UNIT', 'RUNTIMES / RUNNER_RUNTIMES include runner-python and runner-ffmpeg with labels and notes', tools.RUNNER_RUNTIMES.includes('runner-python') && tools.RUNNER_RUNTIMES.includes('runner-ffmpeg') && !!tools.RUNTIMES['runner-python']?.label && !!tools.RUNTIMES['runner-ffmpeg']?.note, tools.RUNNER_RUNTIMES.join(','));
  t = tools.setAgentGrant(t, agentId, 'py.script', { enabled: true, mode: 'auto' });
  t = tools.setAgentGrant(t, agentId, 'ffmpeg.probe', { enabled: true, mode: 'auto' });
  let g = tools.checkToolCall(t, { agentId, toolId: 'py.script', args: { script: 'json_stats', args: { data: 1 } } });
  check('UNIT', 'granted + auto py.script → run', g.decision === 'run' && g.tool?.runtime === 'runner-python', `${g.decision} ${g.code || ''}`);
  g = tools.checkToolCall(t, { agentId, toolId: 'py.script', args: { script: 'shell_exec', args: {} } });
  check('UNIT', 'py.script with an unregistered script → denied invalid_args at the gate', g.decision === 'deny' && g.code === 'invalid_args', g.code);
  g = tools.checkToolCall(t, { agentId, toolId: 'ffmpeg.probe', args: { media: 'clip' } });
  check('UNIT', 'granted + auto ffmpeg.probe → run', g.decision === 'run' && g.tool?.runtime === 'runner-ffmpeg', g.decision);
  g = tools.checkToolCall(t, { agentId, toolId: 'ffmpeg.probe', args: { media: 'https://evil.example/x.mp4' } });
  check('UNIT', 'ffmpeg.probe with a URL as media → denied invalid_args at the gate', g.decision === 'deny' && g.code === 'invalid_args', g.code);
  g = tools.checkToolCall(t, { agentId, toolId: 'ffmpeg.transcode', args: { media: 'clip', preset: 'gif-480' } });
  check('UNIT', 'ungranted ffmpeg.transcode → denied not_assigned', g.decision === 'deny' && g.code === 'not_assigned', g.code);
  const tAsk = tools.setAgentGrant(t, agentId, 'ffmpeg.transcode', { enabled: true, mode: 'default' });
  g = tools.checkToolCall(tAsk, { agentId, toolId: 'ffmpeg.transcode', args: { media: 'clip', preset: 'gif-480' } });
  check('UNIT', 'ffmpeg.transcode defaults to "ask" → pending approval', g.decision === 'pending' && g.code === 'needs_approval', g.decision);
  g = tools.checkToolCall(tAsk, { agentId, toolId: 'ffmpeg.transcode', args: { media: 'clip', preset: 'gif-480' }, approved: true });
  check('UNIT', 'approved ffmpeg.transcode → run', g.decision === 'run', g.decision);
  // offline manifest (not offered by the Worker) keeps refusing with a runner-host reason
  let off = tools.setRunnerTools(town0, [], null);
  off = tools.upsertCustomTool(off, { id: 'ffmpeg.probe', name: 'Probe media (FFmpeg)', runtime: 'runner-ffmpeg', approval: 'ask', description: 'stub', inputSchema: { type: 'object', properties: {}, required: [] } });
  off = tools.setAgentGrant(off, agentId, 'ffmpeg.probe', { enabled: true, mode: 'auto' });
  g = tools.checkToolCall(off, { agentId, toolId: 'ffmpeg.probe', args: {} });
  check('UNIT', 'offline runner-ffmpeg manifest → denied runner_offline with a runner-host reason', g.decision === 'deny' && g.code === 'runner_offline' && /runner host/i.test(g.reason), g.reason.slice(0, 80));
  // execution log: runtime recorded, big base64 results are clipped in the preview
  const entry = tools.makeLogEntry({ agentId, agentName: 'A', toolId: 'ffmpeg.transcode', toolName: 'Transcode media (FFmpeg)', runtime: 'runner-ffmpeg', args: { media: 'clip', preset: 'mp4-720p' }, status: 'ok', result: { media: 'clip', preset: 'mp4-720p', mime: 'video/mp4', bytes: 5000, base64: 'A'.repeat(5000) } });
  check('UNIT', 'execution log entry keeps runtime runner-ffmpeg and clips a large base64 result to the 500-char preview', entry.runtime === 'runner-ffmpeg' && entry.resultPreview.length <= 530 && entry.resultPreview.startsWith('{"media":"clip"') && entry.resultPreview.includes('… (+'), `${entry.resultPreview.length} chars`);
  check('UNIT', 'no secret or host URL in the sanitized manifests or log entry', !JSON.stringify([pyM, probeM, transM]).includes(HOST_SECRET) && !JSON.stringify([pyM, probeM, transM]).includes('runner.example.com') && !JSON.stringify(entry).includes(HOST_SECRET), '');
}

// ── 11. real-local end-to-end: Worker → runner host over 127.0.0.1 ──────────
section('11. Worker → runner host end-to-end through worker.fetch (REAL LOCAL)');
setTitle('11. e2e');
{
  let e2e = null;
  try {
    e2e = await startServer({ RUNNER_MEDIA_ALLOW: 'clip=http://127.0.0.1:9/clip.mp4' });
    host.resetRunnerHostCache();
    runner.resetRunnerRateLimit();
    const wenv = { RUNNER_HOST_URL: e2e.base, RUNNER_HOST_SECRET: SECRET };
    const wcall = (path, init, env = wenv) => worker.fetch(new Request('https://village.test' + path, init), env);
    const wpost = (body, env = wenv) => wcall('/api/tools/run', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://village.test' }, body: JSON.stringify(body) }, env);

    let res = await wcall('/api/tools');
    let data = await res.json();
    const ids = data.tools.map((t) => t.id).sort().join(',');
    check('REAL LOCAL', 'GET /api/tools through a real signed runner host → py.script + ffmpeg.probe + ffmpeg.transcode + clip.youtube, host online', res.status === 200 && ids === 'clip.aloula,clip.audio,clip.dailymotion,clip.video,clip.youtube,ffmpeg.probe,ffmpeg.transcode,py.script' && data.info.runnerHostConfigured === true && data.info.runnerHostOnline === true && data.info.runnerHostTools === 8, `${ids} ${JSON.stringify(data.info)}`);
    const catText = JSON.stringify(data);
    check('REAL LOCAL', 'catalog leaks no runner host URL, port, secret, service version or local media URL', !catText.includes('127.0.0.1') && !catText.includes(SECRET) && !/pixelton-runner/.test(catText) && !catText.includes('/clip.mp4') && !catText.includes('/v1/'), 'clean');

    res = await wpost({ toolId: 'py.script', args: { script: 'json_stats', args: { data: { a: [1, 2], b: true } } } });
    data = await res.json();
    check('REAL LOCAL', 'POST /api/tools/run py.script json_stats → 200, runtime runner-python, real Python stats (nodes 5, keys 2)', res.status === 200 && data.ok === true && data.runtime === 'runner-python' && data.result?.result?.nodes === 5 && data.result?.result?.keys === 2 && data.result?.result?.types?.number === 2, `${res.status} nodes=${data.result?.result?.nodes}`);
    res = await wpost({ toolId: 'py.script', args: { script: 'regex_extract', args: { text: 'a1 b22', pattern: '\\d+' } } });
    data = await res.json();
    check('REAL LOCAL', 'POST /api/tools/run py.script regex_extract → 200 with matches ["1","22"]', res.status === 200 && data.ok === true && data.result?.result?.shown === 2 && JSON.stringify(data.result?.result?.matches) === '["1","22"]', `${res.status} ${JSON.stringify(data.result?.result)}`);
    res = await wpost({ toolId: 'py.script', args: { script: 'csv_summary', args: { csv: 'name,score\nAda,91.5\nBob,78\n' } } });
    data = await res.json();
    check('REAL LOCAL', 'POST /api/tools/run py.script csv_summary → 200 rows 2, mean 84.75', res.status === 200 && data.ok === true && data.result?.result?.rows === 2 && data.result?.result?.columnStats?.[1]?.mean === 84.75, `${res.status} ${JSON.stringify(data.result?.result?.columnStats?.[1])?.slice(0, 80)}`);

    res = await wpost({ toolId: 'py.script', args: { script: 'shell_exec', args: {} } });
    data = await res.json();
    check('REAL LOCAL', 'unregistered script is refused by the Worker schema → 400 invalid_args', res.status === 400 && data.error === 'invalid_args' && /must be one of/.test(data.message), `${res.status} ${data.error}`);
    res = await wpost({ toolId: 'py.script', args: { script: 'json_stats', args: { data: 1, extra: 'x' } } });
    data = await res.json();
    check('REAL LOCAL', 'an extra argument inside script args is refused by the host → 400 invalid_args with the host’s reason', res.status === 400 && data.error === 'invalid_args' && /Unknown argument "extra"/.test(data.message), `${res.status} ${data.message}`);
    res = await wpost({ toolId: 'ffmpeg.probe', args: { media: 'https://evil.example/clip.mp4' } });
    data = await res.json();
    check('REAL LOCAL', 'a URL as media id is refused by the Worker schema → 400 invalid_args', res.status === 400 && data.error === 'invalid_args', `${res.status} ${data.error}`);
    res = await wpost({ toolId: 'ffmpeg.probe', args: { media: 'clip' } });
    data = await res.json();
    check('REAL LOCAL', 'ffmpeg.probe on an unreachable allowlisted source → 502 runner_job_error, generic message with no URL, path or port', res.status === 502 && data.error === 'runner_job_error' && !!data.message && !/127\.0\.0\.1|clip\.mp4|https?:|:9\b/i.test(data.message), `${res.status} ${data.error} — ${String(data.message).slice(0, 80)}`);
    res = await wpost({ toolId: 'ffmpeg.transcode', args: { media: 'clip', preset: 'mp4-4k' } });
    data = await res.json();
    check('REAL LOCAL', 'unknown transcode preset is refused by the Worker schema → 400 invalid_args', res.status === 400 && data.error === 'invalid_args' && /preset/.test(data.message), `${res.status} ${data.error}`);

    // wrong secret: catalog offline, run refused generically
    host.resetRunnerHostCache();
    const badEnv = { RUNNER_HOST_URL: e2e.base, RUNNER_HOST_SECRET: 'w0rng'.repeat(8) };
    res = await wcall('/api/tools', {}, badEnv);
    data = await res.json();
    check('REAL LOCAL', 'catalog with a wrong runner secret → 200, configured but offline, no Python/FFmpeg tools listed', res.status === 200 && data.info.runnerHostConfigured === true && data.info.runnerHostOnline === false && data.info.runnerHostTools === 0 && data.tools.length === 0, JSON.stringify(data.info));
    res = await wpost({ toolId: 'py.script', args: { script: 'json_stats', args: { data: 1 } } }, badEnv);
    data = await res.json();
    check('REAL LOCAL', 'run with a wrong runner secret → 502 runner_host_unauthorized; neither secret nor host URL echoed', res.status === 502 && data.error === 'runner_host_unauthorized' && !JSON.stringify(data).includes('w0rng') && !JSON.stringify(data).includes('127.0.0.1') && !JSON.stringify(data).includes('/run'), `${res.status} ${data.error}`);
    host.resetRunnerHostCache();

    // host gone: catalog reports configured + offline; run answers runner_host_unreachable
    const deadBase = e2e.base; e2e.child.kill('SIGKILL'); e2e = null;
    await new Promise((r2) => setTimeout(r2, 250));
    res = await wcall('/api/tools');
    data = await res.json();
    check('REAL LOCAL', 'runner host stopped → GET /api/tools still 200, configured but offline, no host tools', res.status === 200 && data.info.runnerHostConfigured === true && data.info.runnerHostOnline === false && data.info.runnerHostTools === 0 && data.tools.length === 0, JSON.stringify(data.info));
    res = await wpost({ toolId: 'py.script', args: { script: 'json_stats', args: { data: 1 } } });
    data = await res.json();
    check('REAL LOCAL', 'run while the runner host is down → 502 runner_host_unreachable with a fixed message', res.status === 502 && data.error === 'runner_host_unreachable' && !JSON.stringify(data).includes(deadBase) && !JSON.stringify(data).includes(SECRET), `${res.status} ${data.error}`);
  } finally { if (e2e) e2e.child.kill('SIGKILL'); host.resetRunnerHostCache(); runner.resetRunnerRateLimit(); }
}
}
