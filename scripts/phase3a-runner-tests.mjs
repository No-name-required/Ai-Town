// ── Phase 3A tests: Worker Tool Runner (HTTP + catalogued MCP) ───────────────
// Run: node scripts/phase3a-runner-tests.mjs
//
// Every test is labelled:
//   MOCK  — uses a fake fetch / local data; no network, no real model, no real
//           MCP server and no credentials.
//   REAL  — makes one real outbound HTTP request to a harmless public endpoint
//           (httpbin.org) through the runner; no model is called.
// The suite never touches saved village data (all towns are built in memory).

import * as runner from '../src/runner.js';
import worker from '../src/worker.js';
import * as tools from '../src/tools.js';
import * as store from '../src/store.js';
import { makeAgents, FULL_ROLE_COUNTS, buildAreas } from '../src/data.js';
import { normModelAssignment } from '../src/bench.js';
import { runAgentTask, applyRuntimeChanges, makeMockAgentCallChat, runRuntimeSelfTests } from '../src/agent-runtime.js';

const {
  readHttpAllow, hostAllowed, isPrivateHost, checkHttpUrl, validateRunnerArgs,
  runHttpFetch, runRunnerTool, listRunnerTools, readMcpServers, parseMcpBody,
  mcpToolId, checkRunnerRateLimit, resetRunnerRateLimit, resetRunnerCache, RunnerError, HTTP_FETCH_ID,
} = runner;

const results = [];
let currentGroup = '';
function group(name) { currentGroup = name; console.log(`\n── ${name} ──`); }
function check(name, ok, detail = '', kind = 'MOCK') {
  results.push({ group: currentGroup, name, ok: !!ok, kind });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${kind}] ${name}${detail ? ` — ${String(detail).slice(0, 220)}` : ''}`);
  return !!ok;
}
async function expectError(fn, code, status) {
  try { const v = await fn(); return { ok: false, detail: `did not throw (returned ${JSON.stringify(v)?.slice(0, 80)})` }; }
  catch (e) {
    const ok = e && e.code === code && (status === undefined || e.status === status);
    return { ok, detail: `${e?.name || 'Error'} ${e?.code}/${e?.status}: ${String(e?.message || e).slice(0, 110)}` };
  }
}
const jsonRes = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
const realFetch = globalThis.fetch;

// ── 1. allowlist + URL guard ────────────────────────────────────────────────
group('1. HTTP destination guards');
{
  const allow = readHttpAllow({ RUNNER_HTTP_ALLOW: 'api.example.com, *.example.org, http://Foo.COM/x, bad host!, *.example.org' });
  check('allowlist parses hosts, wildcards and ignores junk', JSON.stringify(allow) === JSON.stringify(['api.example.com', '*.example.org', 'foo.com']), allow.join(' | '));
  check('host match: exact + wildcard subdomain, not apex or lookalike', hostAllowed('api.example.com', allow) && hostAllowed('a.b.example.org', allow) && !hostAllowed('example.org', allow) && !hostAllowed('badexample.org', allow), 'api.example.com ✓, a.b.example.org ✓, example.org ✗, badexample.org ✗');
  const priv = ['localhost', 'app.localhost', 'intranet', 'printer.local', 'db.internal', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[::1]', '[fd00::1]', '[fe80::1]', '[::ffff:127.0.0.1]'];
  const bad = priv.filter((h) => !isPrivateHost(h));
  check('private/internal/loopback/metadata hosts are blocked', bad.length === 0, bad.length ? `missed: ${bad.join(', ')}` : `${priv.length} host forms blocked`);
  const pub = ['example.com', 'api.example.com', 'sub.example.org', '93.184.216.34'];
  check('public hosts are not flagged private', pub.every((h) => !isPrivateHost(h)), pub.join(', '));
  const urlTests = [
    ['http://api.example.com/x', 'Only https'],
    ['https://user:pass@api.example.com/x', 'credentials'],
    ['https://127.0.0.1/x', 'private'],
    ['https://api.example.com.evil.test/x', 'not on the runner'],
    ['https://evil.test/x', 'not on the runner'],
    ['not a url', 'not a valid URL'],
  ];
  let ok = true; const misses = [];
  for (const [u, frag] of urlTests) { const r = checkHttpUrl(u, ['api.example.com', '127.0.0.1']); if (!r.error || !r.error.includes(frag)) { ok = false; misses.push(`${u} → ${r.error || 'ALLOWED'}`); } }
  check('URL guard rejects http, credentials, private, lookalike and junk URLs', ok, misses.join(' ; ') || `${urlTests.length} rejected as expected`);
  const good = checkHttpUrl('https://api.example.com/v1/data?q=1', allow);
  check('URL guard accepts an allowlisted https URL', !!good.url && good.url.hostname === 'api.example.com', good.url?.href || good.error);
  // URL parser normalises numeric/hex IPv4 forms before our check
  const num = checkHttpUrl('https://2130706433/', ['2130706433']);
  check('numeric IPv4 trick (https://2130706433/) is blocked as private', !!num.error, num.error || 'ALLOWED');
}

// ── 2. argument validation (server side) ────────────────────────────────────
group('2. Server-side argument validation');
{
  const schema = { type: 'object', properties: { url: { type: 'string' }, method: { type: 'string', enum: ['GET', 'POST'] }, body: { type: 'string' } }, required: ['url'] };
  check('missing required field rejected', validateRunnerArgs(schema, {}).length === 1, validateRunnerArgs(schema, {}).join('; '));
  check('wrong type rejected', validateRunnerArgs(schema, { url: 42 }).length === 1, validateRunnerArgs(schema, { url: 42 }).join('; '));
  check('enum violation rejected', validateRunnerArgs(schema, { url: 'https://a.test', method: 'DELETE' }).length === 1, validateRunnerArgs(schema, { url: 'https://a.test', method: 'DELETE' }).join('; '));
  check('non-object args rejected', validateRunnerArgs(schema, ['x']).length === 1, validateRunnerArgs(schema, ['x']).join('; '));
  check('valid args pass', validateRunnerArgs(schema, { url: 'https://a.test', method: 'GET' }).length === 0, 'no errors');
}

// ── 3. HTTP runner with a mock upstream ─────────────────────────────────────
group('3. HTTP runner — success, redirects, limits (MOCK upstream)');
const ENV_HTTP = { RUNNER_HTTP_ALLOW: 'api.example.com, example.com' };
{
  let seen = null;
  const okFetch = async (url, init) => { seen = { url, init }; return jsonRes({ hello: 'world', n: 3 }); };
  const out = await runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/data' }, okFetch);
  check('allowlisted GET returns structured result', out.status === 200 && out.body?.hello === 'world' && out.body?.n === 3 && out.contentType === 'application/json', `status=${out.status} body=${JSON.stringify(out.body)}`);
  check('request sent server-side with GET + no auth headers', seen.init.method === 'GET' && !Object.keys(seen.init.headers).some((h) => /authorization|key|token/i.test(h)), Object.keys(seen.init.headers).join(', '));

  // redirects
  let hopCount = 0;
  const redirToEvil = async () => { hopCount += 1; return new Response(null, { status: 302, headers: { location: 'https://evil.test/steal' } }); };
  let r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/r' }, redirToEvil), 'redirect_not_allowed', 403);
  check('redirect to a non-allowlisted host is blocked', r.ok && hopCount === 1, r.detail);
  let hop2 = 0;
  const redirToHttp = async () => { hop2 += 1; return new Response(null, { status: 301, headers: { location: 'http://api.example.com/r' } }); };
  r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/r' }, redirToHttp), 'redirect_not_allowed', 403);
  check('redirect downgrade to http:// is blocked', r.ok && hop2 === 1, r.detail);
  let loopN = 0;
  const loopFetch = async (url) => { loopN += 1; return new Response(null, { status: 302, headers: { location: 'https://api.example.com/again' } }); };
  r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/again' }, loopFetch), 'too_many_redirects', 502);
  check('redirect loops stop after 3 hops', r.ok && loopN === 4, `${r.detail} (hops=${loopN})`);
  let hopN = 0;
  const goodRedir = async (url) => { hopN += 1; if (hopN === 1) return new Response(null, { status: 302, headers: { location: '/v2/final' } }); return jsonRes({ final: true }); };
  const followed = await runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/start' }, goodRedir);
  check('redirect staying on an allowlisted host is followed', followed.status === 200 && followed.body?.final === true && followed.url === 'https://api.example.com/v2/final' && hopN === 2, `final url=${followed.url}`);

  // request validation
  r = await expectError(() => runHttpFetch(ENV_HTTP, {}, okFetch), 'invalid_args', 400);
  check('missing url → invalid_args 400', r.ok, r.detail);
  r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/', method: 'POST', body: 'x'.repeat(8001) }, okFetch), 'invalid_args', 400);
  check('oversized POST body → invalid_args 400', r.ok, r.detail);
  r = await expectError(() => runHttpFetch({}, { url: 'https://api.example.com/' }, okFetch), 'runner_not_configured', 503);
  check('runner without RUNNER_HTTP_ALLOW → runner_not_configured 503', r.ok, r.detail);
  r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://evil.test/' }, okFetch), 'host_not_allowed', 403);
  check('unapproved destination → host_not_allowed 403 (fetch never called)', r.ok, r.detail);
  let privateCalls = 0;
  const privFetch = async () => { privateCalls += 1; return jsonRes({}); };
  r = await expectError(() => runHttpFetch({ RUNNER_HTTP_ALLOW: '127.0.0.1, localhost, 169.254.169.254' }, { url: 'https://169.254.169.254/latest/meta-data' }, privFetch), 'host_not_allowed', 403);
  check('private destination blocked even when allowlisted', r.ok && privateCalls === 0, r.detail);

  // timeout (short, injected for the test)
  const neverFetch = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  });
  r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/slow' }, neverFetch, { timeoutMs: 30 }), 'timeout', 504);
  check('slow upstream → timeout 504', r.ok && /timed out/i.test(r.detail), r.detail);

  // oversized response
  const bigFetch = async () => new Response('A'.repeat(40000), { status: 200, headers: { 'content-type': 'text/plain' } });
  const big = await runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/big' }, bigFetch);
  check('oversized text response is clipped + flagged truncated', big.truncated === true && big.body.length <= 12100 && big.body.includes('(+'), `len=${big.body.length} truncated=${big.truncated}`);
  // streamed body cap (200 KB) on a very large response
  const huge = new Response('B'.repeat(400 * 1024), { status: 200, headers: { 'content-type': 'text/plain' } });
  const hugeOut = await runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/huge' }, async () => huge);
  check('response reader stops at the byte cap', hugeOut.truncated === true && hugeOut.body.length <= 12100, `len=${hugeOut.body.length}`);
  const failFetch = async () => { throw new Error('connection refused'); };
  r = await expectError(() => runHttpFetch(ENV_HTTP, { url: 'https://api.example.com/x' }, failFetch), 'upstream_unreachable', 502);
  check('network failure → structured upstream_unreachable 502', r.ok, r.detail);
}

// ── 4. REAL outbound HTTP test (harmless public endpoint, no model) ─────────
group('4. HTTP runner — real outbound request');
{
  let out = null; let err = null;
  try { out = await runRunnerTool({ RUNNER_HTTP_ALLOW: 'httpbin.org' }, HTTP_FETCH_ID, { url: 'https://httpbin.org/json' }); } catch (e) { err = e; }
  check('REAL: runner fetches https://httpbin.org/json and parses JSON', !err && out?.result?.status === 200 && typeof out?.result?.body === 'object' && out?.result?.body?.slideshow !== undefined, err ? `${err.code}: ${err.message}` : `status=${out?.result?.status} keys=${Object.keys(out?.result?.body || {}).join(',')}`, 'REAL');
}

// ── 5. MCP runner with a mock MCP server ────────────────────────────────────
group('5. MCP runner — catalog, auth, calls (MOCK MCP server)');
const MCP_TOOLS = [
  { name: 'get_weather', title: 'Get weather', description: 'Current weather for a city.', inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  { name: 'delete_everything', description: 'Not on this server\'s allowlist.', inputSchema: { type: 'object', properties: {} } },
];
function mcpMock({ tools: toolList = MCP_TOOLS, sse = false, isError = false, reject = null, silent = false } = {}) {
  const seen = [];
  const f = async (url, init) => {
    if (reject) throw reject;
    if (silent) return new Promise((_, rej) => init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }));
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), headers: init.headers, body });
    if (body.method === 'initialize') return jsonRes({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-mcp', version: '1' } } }, 200, { 'mcp-session-id': 'sess-1' });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body.method === 'tools/list') return jsonRes({ jsonrpc: '2.0', id: body.id, result: { tools: toolList } });
    if (body.method === 'tools/call') {
      const t = toolList.find((x) => x.name === body.params.name);
      const result = isError ? { isError: true, content: [{ type: 'text', text: 'city not found' }] } : { content: [{ type: 'text', text: `weather for ${body.params.arguments.city || '?'}: sunny` }] };
      for (const tc of t ? [t] : []) { if (tc.inputSchema?.required?.some((k) => body.params.arguments[k] === undefined)) return jsonRes({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Missing required argument' } }); }
      if (!t) return jsonRes({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Unknown tool' } });
      if (sse) {
        const msg = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
        return new Response(`event: message\ndata: ${msg}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return jsonRes({ jsonrpc: '2.0', id: body.id, result });
    }
    return new Response('bad request', { status: 400 });
  };
  return { f, seen };
}
const SERVER_WEATHER = { id: 'weather', label: 'Weather', url: 'https://mcp.example.com/mcp', approved: true, authEnv: 'RUNNER_MCP_WEATHER_TOKEN', tools: ['get_weather'] };
const mcpEnv = (servers, extra = {}) => ({ RUNNER_MCP_SERVERS: JSON.stringify(servers), RUNNER_MCP_WEATHER_TOKEN: 'tok-secret-123', OPENROUTER_API_KEY: 'sk-or-do-not-leak', ...extra });
{
  // configuration rules
  const noApprove = readMcpServers({ RUNNER_MCP_SERVERS: JSON.stringify([{ ...SERVER_WEATHER, approved: false }, { ...SERVER_WEATHER, id: 'x', approved: undefined }]) });
  check('MCP servers without explicit "approved": true are ignored', noApprove.length === 0, `configured=${noApprove.length}`);
  const borrow = readMcpServers({ RUNNER_MCP_SERVERS: JSON.stringify([{ ...SERVER_WEATHER, id: 'steal', authEnv: 'OPENROUTER_API_KEY' }]) });
  check('authEnv may only be a RUNNER_MCP_* secret (gateway key can never be borrowed)', borrow.length === 1 && borrow[0].authEnv === '', `authEnv="${borrow[0]?.authEnv}"`);
  const badCfg = readMcpServers({ RUNNER_MCP_SERVERS: JSON.stringify([{ ...SERVER_WEATHER, id: 'a', url: 'http://mcp.example.com/mcp' }, { ...SERVER_WEATHER, id: 'b', url: 'https://127.0.0.1/mcp' }, { ...SERVER_WEATHER, id: 'Bad Id!' }]) });
  check('http://, private and malformed MCP servers are ignored', badCfg.length === 0, `configured=${badCfg.length}`);
  const hdr = readMcpServers({ RUNNER_MCP_SERVERS: JSON.stringify([{ ...SERVER_WEATHER, id: 'h', headers: { Authorization: 'Bearer evil', 'X-Team': 'village', Host: 'x' } }]) });
  check('configured headers cannot override Authorization/Host', hdr.length === 1 && hdr[0].headers['X-Team'] === 'village' && !hdr[0].headers.Authorization && !hdr[0].headers.Host, JSON.stringify(hdr[0]?.headers));
  check('mcp tool id is namespaced + sanitised', mcpToolId('weather', 'Get Weather!') === 'mcp.weather.get_weather' && mcpToolId('weather', 'x') !== '', mcpToolId('weather', 'Get Weather!'));

  // discovery + catalog
  resetRunnerCache();
  const mock = mcpMock();
  const env = mcpEnv([{ ...SERVER_WEATHER, id: 'weather-live', label: 'Weather', tools: ['get_weather'] }].map((s) => s)).RUNNER_MCP_SERVERS
    ? { RUNNER_MCP_SERVERS: JSON.stringify([{ ...SERVER_WEATHER, tools: ['get_weather'] }]), RUNNER_MCP_WEATHER_TOKEN: 'tok-secret-123', OPENROUTER_API_KEY: 'sk-or-do-not-leak' }
    : {};
  const cat = await listRunnerTools(env, mock.f);
  const listed = cat.tools.map((t) => t.id);
  check('MCP catalog lists only the allowlisted, approved tool', listed.length === 1 && listed[0] === 'mcp.weather.get_weather', listed.join(', ') || 'none');
  const initCall = mock.seen.find((s) => s.body.method === 'initialize');
  const listCall = mock.seen.find((s) => s.body.method === 'tools/list');
  check('MCP handshake: initialize → initialized → tools/list with Bearer token + session id', !!initCall && initCall.headers.Authorization === 'Bearer tok-secret-123' && !!listCall && listCall.headers['Mcp-Session-Id'] === 'sess-1' && mock.seen.some((s) => s.body.method === 'notifications/initialized'), `requests=${mock.seen.map((s) => s.body.method).join(' → ')}`);
  check('catalog exposes no URL, no token and no gateway key', !JSON.stringify(cat).includes('mcp.example.com') && !JSON.stringify(cat).includes('tok-secret-123') && !JSON.stringify(cat).includes('sk-or-do-not-leak'), 'clean');

  // tools/call (JSON and SSE)
  resetRunnerCache();
  const m2 = mcpMock();
  const called = await runRunnerTool(env, 'mcp.weather.get_weather', { city: 'Oslo' }, m2.f);
  const callReq = m2.seen.find((s) => s.body.method === 'tools/call');
  check('MCP tool call returns structured text result', called.runtime === 'mcp' && called.result.text === 'weather for Oslo: sunny' && called.result.tool === 'get_weather' && callReq.body.params.arguments.city === 'Oslo', `text="${called.result.text}"`);
  check('MCP session id is reused on tools/call', callReq.headers['Mcp-Session-Id'] === 'sess-1', String(callReq.headers['Mcp-Session-Id']));
  const sseMsg = parseMcpBody('event: message\ndata: {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"from sse"}]}}\n\n', 'text/event-stream', 3);
  check('SSE (text/event-stream) MCP replies are parsed', sseMsg?.result?.content?.[0]?.text === 'from sse', JSON.stringify(sseMsg?.result)?.slice(0, 60));
  resetRunnerCache();
  const m3 = mcpMock({ sse: true });
  const sseOut = await runRunnerTool(env, 'mcp.weather.get_weather', { city: 'Bergen' }, m3.f, { mcpTimeoutMs: 2000 });
  check('end-to-end call over an SSE MCP reply works', sseOut.result.text === 'weather for Bergen: sunny', sseOut.result.text);

  // approval, argument, error and failure paths
  let r = await expectError(() => runRunnerTool(env, 'mcp.weather.delete_everything', {}, m2.f), 'unknown_tool', 404);
  check('MCP tool outside the server allowlist is refused', r.ok, r.detail);
  r = await expectError(() => runRunnerTool(env, 'mcp.weather.get_weather', {}, m2.f), 'invalid_args', 400);
  check('MCP tool arguments are validated against its schema', r.ok, r.detail);
  resetRunnerCache();
  const mErr = mcpMock({ isError: true });
  r = await expectError(() => runRunnerTool(env, 'mcp.weather.get_weather', { city: 'Nowhere' }, mErr.f), 'tool_error', 502);
  check('MCP isError result becomes a structured tool_error', r.ok && r.detail.includes('city not found'), r.detail);
  resetRunnerCache();
  const mNoTok = mcpMock();
  r = await expectError(() => runRunnerTool({ RUNNER_MCP_SERVERS: JSON.stringify([SERVER_WEATHER]) }, 'mcp.weather.get_weather', { city: 'Oslo' }, mNoTok.f), 'missing_credentials', 503);
  check('missing Worker secret for an authEnv server → missing_credentials 503, nothing sent', r.ok && mNoTok.seen.length === 0, r.detail);
  resetRunnerCache();
  const mNoTokCat = await listRunnerTools({ RUNNER_MCP_SERVERS: JSON.stringify([SERVER_WEATHER]) }, mNoTok.f);
  check('server with missing credentials contributes no tools', mNoTokCat.tools.length === 0 && mNoTokCat.info.mcpServers === 1, `tools=${mNoTokCat.tools.length}`);
  resetRunnerCache();
  const mDown = mcpMock({ reject: new Error('getaddrinfo ENOTFOUND') });
  const downCat = await listRunnerTools(env, mDown.f);
  check('MCP connection failure → server contributes no tools, catalog still answers', downCat.tools.length === 0 && downCat.info.mcpServers === 1, `tools=${downCat.tools.length}`);
  r = await expectError(() => runRunnerTool(env, 'mcp.weather.get_weather', { city: 'Oslo' }, mDown.f), 'mcp_unreachable', 502);
  check('calling a tool while its MCP server is unreachable → mcp_unreachable 502', r.ok, r.detail);
  resetRunnerCache();
  const mSilent = mcpMock({ silent: true });
  r = await expectError(() => runRunnerTool(env, 'mcp.weather.get_weather', { city: 'Oslo' }, mSilent.f, { mcpTimeoutMs: 30 }), 'timeout', 504);
  check('silent MCP server → timeout 504', r.ok && /timed out/i.test(r.detail), r.detail);
  // agent-supplied server addresses are impossible: tool ids only, no URL args
  r = await expectError(() => runRunnerTool(env, 'mcp.https://evil.test/x', {}, m2.f), 'unknown_tool', 404);
  check('arbitrary MCP addresses as tool ids are refused', r.ok, r.detail);
  // Python / FFmpeg ids belong to the separate runner host (Phase 3B). Without
  // RUNNER_HOST_URL + RUNNER_HOST_SECRET they answer runner_host_not_configured,
  // never unknown_tool and never by touching the network.
  r = await expectError(() => runRunnerTool(env, 'py.run', {}, m2.f), 'runner_host_not_configured', 503);
  check('python id without a runner host → 503 runner_host_not_configured', r.ok, r.detail);
  r = await expectError(() => runRunnerTool(env, 'ffmpeg.probe', { media: 'clip' }, m2.f), 'runner_host_not_configured', 503);
  check('ffmpeg id without a runner host → 503 runner_host_not_configured', r.ok, r.detail);
  r = await expectError(() => runRunnerTool(env, 'zz.unknown', {}, m2.f), 'unknown_tool', 404);
  check('unrelated unknown runner ids still → 404 unknown_tool', r.ok, r.detail);
}

// ── 6. Worker routes (mock fetch) ───────────────────────────────────────────
group('6. Worker /api/tools + /api/tools/run routes');
{
  resetRunnerRateLimit();
  const call = (path, init, env = {}) => worker.fetch(new Request('https://village.test' + path, init), env);
  const post = (body, headers = {}, env = {}) => call('/api/tools/run', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }, env);

  let res = await call('/api/tools', {}, {});
  let data = await res.json();
  check('GET /api/tools (unconfigured) → ok, no tools, status flags', res.status === 200 && data.ok === true && data.tools.length === 0 && data.info.httpAllowConfigured === false && data.info.httpHosts === 0 && data.info.mcpServers === 0 && data.info.runnerHostConfigured === false && data.info.runnerHostOnline === false && data.info.runnerHostTools === 0, JSON.stringify(data.info));

  res = await call('/api/tools', {}, ENV_HTTP);
  data = await res.json();
  const m = data.tools.find((t) => t.id === HTTP_FETCH_ID);
  check('GET /api/tools (HTTP allowlist set) offers http.fetch manifest', data.tools.length === 1 && m?.runtime === 'runner-http' && m?.approval === 'ask' && !!m?.inputSchema?.required?.includes('url'), `id=${m?.id} runtime=${m?.runtime}`);
  check('manifest does not leak header names or config internals', !JSON.stringify(data).includes('RUNNER_HTTP_ALLOW'), 'clean');

  res = await call('/api/tools/run', {}, ENV_HTTP);
  check('GET /api/tools/run → 405 method_not_allowed', res.status === 405, `${res.status}`);
  res = await post({ toolId: HTTP_FETCH_ID, args: { url: 'https://api.example.com/x' } }, { Origin: 'https://evil.test' }, ENV_HTTP);
  data = await res.json();
  check('cross-origin POST /api/tools/run → 403 forbidden_origin', res.status === 403 && data.error === 'forbidden_origin', JSON.stringify(data));
  res = await post('{not json', {}, ENV_HTTP);
  check('bad JSON → 400 bad_json', res.status === 400 && (await res.json()).error === 'bad_json', `${res.status}`);
  res = await post({ toolId: HTTP_FETCH_ID, args: [1, 2] }, {}, ENV_HTTP);
  check('non-object args → 400 bad_request', res.status === 400 && (await res.json()).error === 'bad_request', `${res.status}`);
  res = await post({ args: {} }, {}, ENV_HTTP);
  check('missing toolId → 400 bad_request', res.status === 400 && (await res.json()).error === 'bad_request', `${res.status}`);
  res = await post('x'.repeat(26000), {}, ENV_HTTP);
  check('oversized body → 413 too_large', res.status === 413 && (await res.json()).error === 'too_large', `${res.status}`);
  res = await post({ toolId: 'nope.tool', args: {} }, {}, ENV_HTTP);
  data = await res.json();
  check('unknown/unapproved tool → 404 unknown_tool (structured)', res.status === 404 && data.ok === false && data.error === 'unknown_tool' && typeof data.message === 'string', JSON.stringify(data).slice(0, 120));
  res = await post({ toolId: 'py.analyze', args: {} }, {}, ENV_HTTP);
  data = await res.json();
  check('python tool id without a runner host → 503 runner_host_not_configured', res.status === 503 && data.error === 'runner_host_not_configured' && /RUNNER_HOST_URL/.test(data.message), `${res.status} ${data.error}`);
  res = await post({ toolId: HTTP_FETCH_ID, args: { url: 'https://api.example.com/x' } }, {}, {});
  data = await res.json();
  check('http.fetch without allowlist config → 503 runner_not_configured', res.status === 503 && data.error === 'runner_not_configured', JSON.stringify(data).slice(0, 120));

  // success through the route with a stubbed upstream
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonRes({ answer: 42 });
  try {
    res = await post({ toolId: HTTP_FETCH_ID, args: { url: 'https://api.example.com/x' } }, {}, ENV_HTTP);
    data = await res.json();
    check('POST /api/tools/run executes an allowlisted HTTP tool → structured success', res.status === 200 && data.ok === true && data.toolId === HTTP_FETCH_ID && data.runtime === 'runner-http' && data.result?.body?.answer === 42 && typeof data.ms === 'number', JSON.stringify(data).slice(0, 150));
    res = await post({ toolId: HTTP_FETCH_ID, args: { url: 'https://evil.test/x' } }, {}, ENV_HTTP);
    data = await res.json();
    check('POST /api/tools/run blocks an unapproved destination → 403 host_not_allowed', res.status === 403 && data.ok === false && data.error === 'host_not_allowed', JSON.stringify(data).slice(0, 130));
    res = await post({ toolId: HTTP_FETCH_ID, args: {} }, {}, ENV_HTTP);
    data = await res.json();
    check('POST /api/tools/run rejects invalid args → 400 invalid_args', res.status === 400 && data.error === 'invalid_args', JSON.stringify(data).slice(0, 130));
  } finally { globalThis.fetch = savedFetch; }

  // MCP catalog + run through the routes
  resetRunnerCache();
  const mm = mcpMock();
  const savedFetch2 = globalThis.fetch;
  globalThis.fetch = (url, init) => mm.f(url, init);
  try {
    res = await call('/api/tools', {}, mcpEnv([SERVER_WEATHER]));
    const txt = await res.text();
    data = JSON.parse(txt);
    const mt = data.tools.find((t) => t.id === 'mcp.weather.get_weather');
    check('GET /api/tools lists the approved MCP tool', res.status === 200 && mt?.runtime === 'mcp' && mt?.icon === '🔌' && data.info.mcpServers === 1, `id=${mt?.id}`);
    check('GET /api/tools leaks no MCP URL, bearer token or gateway key', !txt.includes('mcp.example.com') && !txt.includes('tok-secret-123') && !txt.includes('sk-or-do-not-leak'), 'clean');
    res = await post({ toolId: 'mcp.weather.get_weather', args: { city: 'Oslo' } }, {}, mcpEnv([SERVER_WEATHER]));
    data = await res.json();
    check('POST /api/tools/run calls the MCP tool → structured result', res.status === 200 && data.ok === true && data.runtime === 'mcp' && data.result?.text === 'weather for Oslo: sunny', JSON.stringify(data).slice(0, 150));
    res = await post({ toolId: 'mcp.weather.get_weather', args: {} }, {}, mcpEnv([SERVER_WEATHER]));
    data = await res.json();
    check('POST /api/tools/run validates MCP args → 400 invalid_args', res.status === 400 && data.error === 'invalid_args', JSON.stringify(data).slice(0, 130));
    res = await post({ toolId: 'mcp.weather.get_weather', args: { city: 'Oslo' } }, {}, { RUNNER_MCP_SERVERS: JSON.stringify([SERVER_WEATHER]) });
    data = await res.json();
    check('POST /api/tools/run with a missing secret → 503 missing_credentials (no secret echoed)', res.status === 503 && data.error === 'missing_credentials' && !JSON.stringify(data).includes('sk-or-do-not-leak'), JSON.stringify(data).slice(0, 130));
  } finally { globalThis.fetch = savedFetch2; resetRunnerCache(); }

  // rate limit through the route
  resetRunnerRateLimit();
  let firstLimited = 0; let lastData = null;
  for (let i = 1; i <= 31; i += 1) {
    res = await post({ toolId: 'nope.tool', args: {} }, {}, ENV_HTTP);
    if (res.status === 429) { firstLimited = i; lastData = await res.json(); check('rate-limited response carries Retry-After', Number(res.headers.get('Retry-After')) >= 1, `Retry-After=${res.headers.get('Retry-After')}`); break; }
  }
  check('rate limit stops the 31st run in a minute → 429 rate_limited', firstLimited === 31 && lastData?.error === 'rate_limited' && lastData?.retryAfter >= 1, `first 429 at request ${firstLimited}: ${JSON.stringify(lastData)}`);
  resetRunnerRateLimit();
  const rl = checkRunnerRateLimit(1000); for (let i = 0; i < 29; i += 1) checkRunnerRateLimit(1000);
  const rl2 = checkRunnerRateLimit(1001); const rl3 = checkRunnerRateLimit(1000 + 60000);
  check('rate bucket resets after 60s', rl.ok && rl2.ok === false && rl3.ok === true, `first=${rl.ok} 31st=${rl2.ok} next-window=${rl3.ok}`);
  resetRunnerRateLimit();

  // existing gateway routes untouched
  res = await call('/api/health', {}, {});
  data = await res.json();
  check('existing /api/health unchanged', res.status === 200 && data.ok === true && data.gateway === true, JSON.stringify(data).slice(0, 90));
  res = await call('/api/providers', {}, {});
  data = await res.json();
  check('existing /api/providers unchanged', res.status === 200 && data.ok === true && data.providers[0].id === 'openrouter' && data.providers[0].configured === false, `providers=${data.providers?.length}`);
  res = await call('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.test' }, body: '{}' }, {});
  data = await res.json();
  check('existing /api/chat still rejects cross-origin → 403 forbidden_origin', res.status === 403 && data.error === 'forbidden_origin', JSON.stringify(data));
  res = await call('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' }, {});
  check('existing /api/chat still validates JSON → 400 bad_json', res.status === 400 && (await res.json()).error === 'bad_json', `${res.status}`);
  res = await call('/api/nope', {}, {});
  check('unknown /api/* route still 404 not_found', res.status === 404 && (await res.json()).error === 'not_found', `${res.status}`);
}

// ── 7. Client gate + registry (runner tools through checkToolCall) ──────────
group('7. Client gate — permission modes, grants, logs');
const HTTP_MANIFEST = { id: HTTP_FETCH_ID, name: 'Fetch URL (runner)', icon: '🌐', category: 'Runner · HTTP', runtime: 'runner-http', approval: 'ask', timeoutMs: 30000, description: 'Fetch an allowlisted URL server-side.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, method: { type: 'string', enum: ['GET', 'POST'] }, body: { type: 'string' } }, required: ['url'] } };
const RUNNER_INFO = { httpAllowConfigured: true, httpHosts: 1 };\nlet baseTown = null; let runnerAgentId = '';\n{\n  baseTown = store.freshState();\n  check('starter village is the crew: 4 houses (bigger Manager + Researcher, Editor, Poster) in Side Hustle HQ', baseTown.agents.length === 4 && baseTown.areas.length === 1 && baseTown.areas[0].memberIds.length === 4 && baseTown.areas[0].memberIds.join(',') === 'crew-manager,crew-researcher,crew-editor,crew-poster' && baseTown.areas[0].leaderId === 'crew-manager' && baseTown.agents.filter((a) => store.crewHomeOf(a)?.big).length === 1 && store.crewHomeOf(baseTown.agents.find((a) => a.id === 'crew-manager')).big === true, `${baseTown.agents.length} houses · ${baseTown.areas.map((a) => `${a.name}:${a.memberIds.length}`).join('/')}`);\n  // 4 houses in one area: anchors far enough apart that the bigger Manager house does not overlap the others\n  { const laid = store.relayout(baseTown); const [mgr, ...subs] = laid.agents; const AX = (a) => [a.x, a.y * 0.78 + 8];\n    const gaps = subs.map((b) => { const [ax, ay] = AX(mgr), [bx, by] = AX(b); return Math.hypot(ax - bx, ay - by); });\n    const subGaps = subs.flatMap((b, i) => subs.slice(i + 1).map((c) => { const [ax, ay] = AX(b), [bx, by] = AX(c); return Math.hypot(ax - bx, ay - by); }));\n    check('crew houses are spaced apart (bigger Manager house clear of the sub-agent houses)', gaps.every((g) => g >= 6.2) && subGaps.every((g) => g >= 5), `manager gaps ${gaps.map((g) => g.toFixed(1)).join('/')} · sub gaps ${subGaps.map((g) => g.toFixed(1)).join('/')}`); }\n  runnerAgentId = baseTown.agents[0].id;\n  const withRunner = tools.setRunnerTools(baseTown, [HTTP_MANIFEST, { ...HTTP_MANIFEST, id: 'py.tool', runtime: 'runner-python' }, { ...HTTP_MANIFEST, id: 'ffmpeg.tool', runtime: 'runner-ffmpeg' }, { ...HTTP_MANIFEST, id: 'zz.tool', runtime: 'shell' }, { ...HTTP_MANIFEST, id: 'Bad Id' }], RUNNER_INFO);\n  const list = tools.listTools(withRunner);\n  const ht = list.find((t) => t.id === HTTP_FETCH_ID);\n  check('runner catalog merged into listTools with a callable handler', !!ht && ht.runner === true && typeof ht.run === 'function' && ht.approval === 'ask', `runtime=${ht?.runtime} approval=${ht?.approval}`);\n  check('server manifests for runner-python / runner-ffmpeg are accepted with a handler', ['py.tool', 'ffmpeg.tool'].every((id) => { const t = list.find((x) => x.id === id); return !!t && typeof t.run === 'function' && (t.runtime === 'runner-python' || t.runtime === 'runner-ffmpeg'); }), `tools=${list.length}`);\n  check('server manifests for unknown runtimes / bad ids are rejected', !list.some((t) => t.id === 'zz.tool' || t.id === 'Bad Id'), `tools=${list.length}`);\n  check('runner status stored (connected, hosts, servers)', withRunner.toolRegistry.runnerInfo.connected === true && withRunner.toolRegistry.runnerInfo.httpHosts === 1, JSON.stringify(withRunner.toolRegistry.runnerInfo));\n  check('offline catalog keeps browser-JS tools and shows offline status', tools.listTools(tools.setRunnerTools(baseTown, [], null)).length === 6 && tools.setRunnerTools(baseTown, [], null).toolRegistry.runnerInfo.connected === false, 'connected=false');\n\n  const grant = (mode, town = withRunner, toolId = HTTP_FETCH_ID) => {\n    let t = tools.setAgentGrant(town, runnerAgentId, toolId, { enabled: true, mode });\n    if (toolId === HTTP_FETCH_ID) t = tools.setRunnerTools(t, [HTTP_MANIFEST], RUNNER_INFO);\n    return t;\n  };\n  // NOTE: setAgentGrant/setToolOverride go through normRegistry, which must keep the runner catalog\n  const grantedAuto = grant('auto');\n  check('registry transitions keep runner tools + status', tools.listTools(grantedAuto).some((t) => t.id === HTTP_FETCH_ID) && grantedAuto.toolRegistry.runnerInfo?.connected === true, 'kept');\n  const args = { url: 'https://api.example.com/x' };\n  let g = tools.checkToolCall(withRunner, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args });\n  check('ungranted runner tool → denied not_assigned', g.decision === 'deny' && g.code === 'not_assigned', g.code);\n  g = tools.checkToolCall(grantedAuto, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args });\n  check('granted + auto → run', g.decision === 'run' && g.tool?.runtime === 'runner-http', g.decision);\n  const grantedAsk = grant('ask');\n  g = tools.checkToolCall(grantedAsk, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args });\n  check('granted + ask → pending (needs_approval)', g.decision === 'pending' && g.code === 'needs_approval', g.code);\n  g = tools.checkToolCall(grantedAsk, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args, approved: true });\n  check('approved ask-mode call → run', g.decision === 'run', g.decision);\n  const grantedDeny = grant('deny');\n  g = tools.checkToolCall(grantedDeny, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args });\n  check('granted + deny → denied mode_deny', g.decision === 'deny' && g.code === 'mode_deny', g.code);\n  g = tools.checkToolCall(grantedAuto, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args: { method: 'GET' } });\n  check('invalid args → denied invalid_args before any network call', g.decision === 'deny' && g.code === 'invalid_args', g.code);\n  const disabled = tools.setToolOverride(grantedAuto, HTTP_FETCH_ID, { enabled: false });\n  g = tools.checkToolCall(disabled, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args });\n  check('disabled tool → denied tool_disabled', g.decision === 'deny' && g.code === 'tool_disabled', g.code);\n\n  // manifests without a handler (python / custom runner stubs) stay offline\n  let stubTown = tools.setRunnerTools(baseTown, [], null);\n  stubTown = tools.upsertCustomTool(stubTown, { id: 'py.analyze', name: 'Python analyse', runtime: 'runner-python', approval: 'auto', description: 'stub', inputSchema: { type: 'object', properties: {} } });\n  stubTown = tools.setAgentGrant(stubTown, runnerAgentId, 'py.analyze', { enabled: true, mode: 'auto' });\n  const pyTool = tools.listTools(stubTown).find((t) => t.id === 'py.analyze');\n  check('custom python manifest gets no browser handler', !!pyTool && typeof pyTool.run !== 'function' && pyTool.runtime === 'runner-python', `run=${typeof pyTool?.run}`);\n  g = tools.checkToolCall(stubTown, { agentId: runnerAgentId, toolId: 'py.analyze', args: {} });\n  check('python manifest without runner host → denied runner_offline', g.decision === 'deny' && g.code === 'runner_offline' && /runner host/i.test(g.reason), g.reason.slice(0, 90));\n\n  // browser-JS tools keep working exactly as before\n  const logTown = tools.appendToolLog(baseTown, tools.makeLogEntry({ agentId: runnerAgentId, agentName: baseTown.agents[0].name, toolId: 'text.stats', toolName: 'Text statistics', runtime: 'browser-js', args: { text: 'a b c' }, status: 'ok', result: { words: 3 } }));\n  check('browser-JS log append still works', logTown.toolLog.length === 1 && baseTown.toolLog.length === 0, 'pure append');\n  g = tools.checkToolCall(baseTown, { agentId: runnerAgentId, toolId: 'text.stats', args: { text: 'hello world' } });\n  check('browser-JS builtin still requires a grant (gate unchanged)', g.decision === 'deny' && g.code === 'not_assigned', g.code);\n  const jsTown = tools.setAgentGrant(baseTown, runnerAgentId, 'text.stats', { enabled: true, mode: 'auto' });\n  g = tools.checkToolCall(jsTown, { agentId: runnerAgentId, toolId: 'text.stats', args: { text: 'hello world' } });\n  check('browser-JS builtin still passes the gate once granted', g.decision === 'run' && g.tool?.runtime === 'browser-js', g.decision);\n  if (g.decision === 'run') {\n    const ex = await tools.executeToolCall(g.tool, { text: 'hello world' }, {});\n    check('browser-JS builtin still executes in the page', ex.result?.words === 2 && ex.result?.characters === 11, JSON.stringify(ex.result).slice(0, 80));\n  }\n}\n\n// ── 8. Runner round-trip from the page (mock /api/tools/run) ────────────────\ngroup('8. Client → /api/tools/run round-trip (MOCK Worker)');\n{\n  const savedFetch = globalThis.fetch; const savedLoc = globalThis.location;\n  const calls = [];\n  try { globalThis.location = { href: 'https://village.test/' }; } catch { /* ignore */ }\n  let reply = { ok: true, toolId: HTTP_FETCH_ID, runtime: 'runner-http', ms: 12, result: { status: 200, body: { hello: 'world' } } };\n  let status = 200;\n  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return jsonRes(reply, status); };\n  const town = tools.setAgentGrant(tools.setRunnerTools(baseTown, [HTTP_MANIFEST], RUNNER_INFO), runnerAgentId, HTTP_FETCH_ID, { enabled: true, mode: 'auto' });\n  const gate = tools.checkToolCall(town, { agentId: runnerAgentId, toolId: HTTP_FETCH_ID, args: { url: 'https://api.example.com/x' } });\n  const out = await tools.executeToolCall(gate.tool, { url: 'https://api.example.com/x' }, {});\n  check('client handler POSTs {toolId, args} to the same-origin runner', calls.length === 1 && calls[0].url === 'https://village.test/api/tools/run' && calls[0].init.method === 'POST' && JSON.parse(calls[0].init.body).toolId === HTTP_FETCH_ID && JSON.parse(calls[0].init.body).args.url === 'https://api.example.com/x', calls[0]?.url || 'no call');\n  check('runner result comes back through executeToolCall', out.result?.body?.hello === 'world' && out.ms >= 0, JSON.stringify(out.result));\n  reply = { ok: false, error: 'host_not_allowed', message: 'Host \"evil.test\" is not on the runner\'s allowlist (RUNNER_HTTP_ALLOW).' }; status = 403;\n  let msg = '';\n  try { await tools.executeToolCall(gate.tool, { url: 'https://evil.test/x' }, {}); } catch (e) { msg = e.message; }\n  check('runner error message surfaces clearly to the caller', /not on the runner's allowlist/.test(msg), msg.slice(0, 80));\n  reply = { ok: false, error: 'runner_error', message: 'The tool runner returned 500.' }; status = 500;\n  globalThis.fetch = async () => new Response('<html>bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });\n  msg = '';\n  try { await tools.executeToolCall(gate.tool, { url: 'https://api.example.com/x' }, {}); } catch (e) { msg = e.message; }\n  check('non-JSON runner failure surfaces as an error, not a crash', /500/.test(msg), msg);\n  globalThis.fetch = savedFetch;\n  try { if (savedLoc === undefined) delete globalThis.location; else globalThis.location = savedLoc; } catch { /* ignore */ }\n}\n\n// ── 9. Agent runtime: runner tool offered + executed / pending, budgets ─────\ngroup('9. Agent runtime integration (MOCK model + MOCK runner)');\n{\n  const savedFetch = globalThis.fetch; const savedLoc = globalThis.location;\n  try { globalThis.location = { href: 'https://village.test/' }; } catch { /* ignore */ }\n  let runnerCalls = 0;\n  globalThis.fetch = async (url, init) => {\n    const body = JSON.parse(init.body || '{}');\n    if (String(url) === 'https://village.test/api/tools/run' && body.toolId === HTTP_FETCH_ID) {\n      runnerCalls += 1;\n      return jsonRes({ ok: true, toolId: HTTP_FETCH_ID, runtime: 'runner-http', ms: 9, result: { status: 200, body: { hello: 'world' } } });\n    }\n    return new Response('unexpected fetch ' + url, { status: 500 });\n  };\n  const mkAgent = (t, id, assignment) => { t.agents = t.agents.map((a) => (a.id === id ? { ...a, modelAssignment: assignment } : a)); return t; };\n  const assign = normModelAssignment({ primary: { provider: 'mockprov', modelId: 'p/one', name: 'p/one' }, backup: null, approved: true, approvedAt: 1, updatedAt: 1 });\n  const aid = runnerAgentId;\n\n  // auto mode: runner tool offered to the model, call executes through the gate and the Worker\n  let t = mkAgent(tools.setAgentGrant(tools.setRunnerTools(store.freshState(), [HTTP_MANIFEST], RUNNER_INFO), aid, HTTP_FETCH_ID, { enabled: true, mode: 'auto' }), aid, assign);\n  let lastPayload = null;\n  const mockAuto = makeMockAgentCallChat({ name: t.agents.find((a) => a.id === aid).name, modelAssignment: assign }, { callFirstTool: true });\n  const res = await runAgentTask({ town: t, agentId: aid, task: 'Fetch https://api.example.com/x and summarise.', callChat: async (p) => { lastPayload = p; return mockAuto(p); }, source: 'mock', maxSteps: 4 });\n  const tc = res.toolCalls[0];\n  // (create an auto-mode town for this test; the ask/deny cases follow below)\n  check('runtime offers the granted runner tool to the model', Array.isArray(lastPayload?.tools) && lastPayload.tools.some((x) => x.function?.name === 'http_fetch'), (lastPayload?.tools || []).map((x) => x.function?.name).join(',') || 'none');\n  check('model tool call runs through the runner and is logged as runner-http', res.status === 'done' && res.toolCalls.length === 1 && tc?.toolId === HTTP_FETCH_ID && tc?.status === 'ok' && res.logEntries[0]?.runtime === 'runner-http' && res.logEntries[0]?.status === 'ok' && res.logEntries[0]?.resultPreview.includes('hello') && runnerCalls === 1, `status=${res.status} tool=${tc?.status}/${tc?.toolId} log=${res.logEntries[0]?.runtime}/${res.logEntries[0]?.status} calls=${runnerCalls}`);\n  const applied = applyRuntimeChanges(t, res);\n  check('runner call merges into the town tool log + usage tracking', applied.toolLog[0]?.runtime === 'runner-http' && applied.toolLog[0]?.status === 'ok' && applied.toolLog[0]?.toolId === HTTP_FETCH_ID && typeof applied.toolLog[0]?.args?.url === 'string' && applied.modelUsage.totals.mock.runs === 1 && applied.toolLog.length === 1, `log=${JSON.stringify(applied.toolLog[0]?.args)} mockRuns=${applied.modelUsage.totals.mock.runs}`);\n\n  // ask mode: pending, runner NOT called, approval queue filled\n  runnerCalls = 0;\n  let tAsk = mkAgent(tools.setAgentGrant(tools.setRunnerTools(store.freshState(), [HTTP_MANIFEST], RUNNER_INFO), aid, HTTP_FETCH_ID, { enabled: true, mode: 'ask' }), aid, assign);\n  const mockAsk = makeMockAgentCallChat({ name: tAsk.agents.find((a) => a.id === aid).name, modelAssignment: assign }, { callFirstTool: true });\n  const resAsk = await runAgentTask({ town: tAsk, agentId: aid, task: 'Fetch https://api.example.com/x.', callChat: mockAsk, source: 'mock', maxSteps: 4 });\n  check('ask-mode runner call waits for approval and is NOT run', resAsk.toolCalls[0]?.status === 'pending' && resAsk.pendingCalls.length === 1 && runnerCalls === 0, `tool=${resAsk.toolCalls[0]?.status} pending=${resAsk.pendingCalls.length} runnerCalls=${runnerCalls}`);\n\n  // denied mode: refused + logged, runner NOT called\n  runnerCalls = 0;\n  let tDeny = mkAgent(tools.setAgentGrant(tools.setRunnerTools(store.freshState(), [HTTP_MANIFEST], RUNNER_INFO), aid, HTTP_FETCH_ID, { enabled: true, mode: 'deny' }), aid, assign);\n  const mockDeny = makeMockAgentCallChat({ name: tDeny.agents.find((a) => a.id === aid).name, modelAssignment: assign }, { callFirstTool: false });\n  const denyPayloads = [];\n  const resDeny = await runAgentTask({ town: tDeny, agentId: aid, task: 'Fetch something.', callChat: async (p) => { denyPayloads.push(p); return mockDeny(p); }, source: 'mock', maxSteps: 4 });\n  check('deny-mode runner tool is hidden from the model entirely', denyPayloads.every((p) => !(p.tools || []).some((x) => x.function?.name === 'http_fetch')) && resDeny.status === 'done' && runnerCalls === 0, `offered=${(denyPayloads[0]?.tools || []).length} tools`);\n\n  // python manifest is never offered to a model even when granted + auto\n  let tPy = tools.setRunnerTools(store.freshState(), [], null);\n  tPy = tools.upsertCustomTool(tPy, { id: 'py.analyze', name: 'Python analyse', runtime: 'runner-python', approval: 'auto', description: 'stub', inputSchema: { type: 'object', properties: {} } });\n  tPy = mkAgent(tools.setAgentGrant(tPy, aid, 'py.analyze', { enabled: true, mode: 'auto' }), aid, assign);\n  const pyPayloads = [];\n  const resPy = await runAgentTask({ town: tPy, agentId: aid, task: 'Analyse this.', callChat: async (p) => { pyPayloads.push(p); return { ok: true, ms: 3, data: { choices: [{ message: { role: 'assistant', content: 'No tool used.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } }; }, source: 'mock', maxSteps: 4 });\n  check('python/FFmpeg tools are never offered to a model', resPy.status === 'done' && resPy.toolCalls.length === 0 && !pyPayloads.some((p) => Array.isArray(p.tools) && p.tools.length > 0), `tools offered=${pyPayloads.map((p) => (p.tools || []).length).join(',')}`);\n\n  // budget enforcement still applies to runs that may call runner tools (real source, mock gateway)\n  const budgetAssign = normModelAssignment({ primary: { provider: 'mockprov', modelId: 'p/one', name: 'p/one' }, backup: null, approved: true, approvedAt: 1, updatedAt: 1, usageBudgetTokens: 50 });\n  const tBudget = mkAgent(tools.setAgentGrant(tools.setRunnerTools(store.freshState(), [HTTP_MANIFEST], RUNNER_INFO), aid, HTTP_FETCH_ID, { enabled: true, mode: 'auto' }), aid, budgetAssign);\n  tBudget.modelUsage.agents[aid] = { cycle: { promptTokens: 40, completionTokens: 15, totalTokens: 55, calls: 1, okCalls: 1, failedCalls: 0, costUsd: 0, costKnown: true }, cycleSince: 1, lifetime: { promptTokens: 40, completionTokens: 15, totalTokens: 55, calls: 1, okCalls: 1, failedCalls: 0, costUsd: 0, costKnown: true }, mock: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0, okCalls: 0, failedCalls: 0, costUsd: 0, costKnown: true }, byModel: {}, lastRunAt: 1, lastStatus: 'done', lastSource: 'real' };\n  let realCalls = 0; runnerCalls = 0;\n  const resBudget = await runAgentTask({ town: tBudget, agentId: aid, task: 'Fetch something.', callChat: async () => { realCalls += 1; return { ok: true, ms: 3, data: { choices: [{ message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } }; }, source: 'real', maxSteps: 4 });\n  check('budget already exhausted blocks the run before any model or runner call', resBudget.status === 'budget_exhausted' && realCalls === 0 && runnerCalls === 0, `status=${resBudget.status} modelCalls=${realCalls} runnerCalls=${runnerCalls}`);\n  globalThis.fetch = savedFetch;\n  try { if (savedLoc === undefined) delete globalThis.location; else globalThis.location = savedLoc; } catch { /* ignore */ }\n}\n\n// ── 10. Runtime self-tests (budgets, fallback, tool loop) ───────────────────\ngroup('10. Existing runtime self-tests (mock)');\n{\n  const st = await runRuntimeSelfTests();\n  const cases = st.cases || st;\n  const failed = cases.filter((c) => !c.ok);\n  check(`runtime self-tests all pass (${cases.length - failed.length}/${cases.length})`, failed.length === 0, failed.map((c) => c.id).join(', '));\n  for (const id of ['budget_exhausted', 'budget_cap', 'tool_loop']) {\n    const c = cases.find((x) => x.id === id);\n    if (c) check(`self-test: ${id}`, c.ok, c.detail || c.label);\n  }\n}\n\n// ── 11. Saved village data is untouched ─────────────────────────────────────\ngroup('11. Saved village data preserved');\n{\n  const mem = new Map();\n  globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => { mem.set(k, String(v)); }, removeItem: (k) => { mem.delete(k); } };\n  globalThis.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };\n  const full = makeAgents(FULL_ROLE_COUNTS);\n  const { areas, agentArea } = buildAreas(full);\n  const saved = { ...store.freshState(), agents: full.map((a) => ({ ...a, areaId: agentArea[a.id] })), areas, townName: 'My Old Town', balance: 123, day: 7, toolRegistry: { overrides: {}, custom: [], runner: [HTTP_MANIFEST], runnerInfo: { connected: true, httpHosts: 1, mcpServers: 0, at: 1 } }, toolLog: [{ id: 'run-1', at: 1, toolId: 'text.stats', status: 'ok', args: {}, resultPreview: 'x' }] };\n  mem.set(store.LS_KEY, JSON.stringify(saved));\n  const loaded = store.loadState();\n  check('saved 32-villager town (12 areas, name, balance, day) reopens untouched', loaded.agents.length === 32 && loaded.areas.length === 12 && loaded.townName === 'My Old Town' && loaded.balance === 123 && loaded.day === 7 && loaded.toolLog.length === 1, `${loaded.agents.length} agents · ${loaded.areas.length} areas · ${loaded.townName}`);\n  check('persisted runner catalog is stripped on load and re-fetched fresh', Array.isArray(loaded.toolRegistry.runner) && loaded.toolRegistry.runner.length === 0 && loaded.toolRegistry.runnerInfo === null, `runner=${loaded.toolRegistry.runner?.length} info=${JSON.stringify(loaded.toolRegistry.runnerInfo)}`);\n  check('no saved town → fresh 4-house crew starter', (mem.clear(), store.loadState().agents.length === 4 && store.loadState().areas.length === 1), 'fresh');\n  // a save from the 3-house crew starter (before the Manager's house existed) gains the Manager house once\n  const threeHouse = { ...store.freshState(), crewManagerHome: undefined, agents: store.freshState().agents.filter((a) => a.id !== 'crew-manager'), areas: [{ ...store.freshState().areas[0], memberIds: ['crew-researcher', 'crew-editor', 'crew-poster'], leaderId: 'crew-researcher' }] };\n  mem.set(store.LS_KEY, JSON.stringify(threeHouse));\n  const upgraded = store.loadState();\n  check('3-house crew save gets the bigger Manager house once (as area leader)', upgraded.agents.length === 4 && upgraded.agents[0].id === 'crew-manager' && upgraded.areas[0].memberIds[0] === 'crew-manager' && upgraded.areas[0].leaderId === 'crew-manager', `${upgraded.agents.map((a) => a.id).join(',')} · leader ${upgraded.areas[0].leaderId}`);\n  // reloading does not add the Manager house twice, and a deleted Manager house stays deleted\n  mem.set(store.LS_KEY, JSON.stringify(upgraded));\n  const again = store.loadState(); mem.set(store.LS_KEY, JSON.stringify(again));\n  check('Manager house is added only once across reloads', again.agents.filter((a) => a.id === 'crew-manager').length === 1 && again.agents.length === 4 && store.loadState().agents.length === 4 && again.crewManagerHome === true, `${again.agents.length} houses · flag ${again.crewManagerHome}`);\n  mem.set(store.LS_KEY, JSON.stringify({ ...again, agents: again.agents.filter((a) => a.id !== 'crew-manager'), areas: [{ ...again.areas[0], memberIds: again.areas[0].memberIds.filter((id) => id !== 'crew-manager') }] }));\n  check('a town where the user removed the Manager house is not re-upgraded', store.loadState().agents.length === 3 && !store.loadState().agents.some((a) => a.id === 'crew-manager'), `${store.loadState().agents.length} houses`);\n  // real clock stamps: feed + reports use real date-time, old simulated stamps become “earlier”\n  { const rs = store.realStamp(Date.UTC(2027, 0, 2, 15, 7)); const now = Date.now(); const rs2 = store.realStamp(now);\n    const d = new Date(now), p2 = (n) => String(n).padStart(2, '0');\n    const expect = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;\n    check('realStamp gives real YYYY-MM-DD HH:MM local time', /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$/.test(rs) && rs2 === expect, `${rs} / ${rs2}`); }\n  mem.set(store.LS_KEY, JSON.stringify({ ...saved, crewHomes: true, crewManagerHome: true, agents: store.freshState().agents, areas: store.freshState().areas, feed: [{ id: 1, t: 'Day 3 · 18:00', text: 'old fake', kind: 'info' }, { id: 2, t: '2027-01-02 11:42', text: 'real', kind: 'info' }], ledger: [{ id: 1, text: 'x', amt: 1, stamp: 'Day 3 · 18:00' }] }));\n  { const ld = store.loadState(); check('old simulated feed/ledger stamps are relabelled “earlier”, real ones kept', ld.feed[0].t === 'earlier' && ld.feed[1].t === '2027-01-02 11:42' && ld.ledger[0].stamp === 'earlier', `${ld.feed.map((f) => f.t).join(' | ')} · ledger ${ld.ledger[0].stamp}`); }\n  // the old untouched 9-villager starter moves over to the crew houses once\n  const legacyAgents = ['creator-0', 'creator-1', 'creator-2', 'writer-0', 'writer-1', 'writer-2', 'merch-0', 'merch-1', 'merch-2'].map((id) => ({ id, name: id, roleId: id.split('-')[0], areaId: null }));\n  mem.set(store.LS_KEY, JSON.stringify({ ...saved, crewHomes: undefined, agents: legacyAgents, areas: [], townName: 'Old Starter' }));\n  const migrated = store.loadState();\n  check('old 8–9 house starter save is replaced by the 4 crew houses (rest of town kept)', migrated.agents.length === 4 && migrated.agents.every((a) => a.crewId) && migrated.areas.length === 1 && migrated.areas[0].name === 'Side Hustle HQ' && migrated.townName === 'Old Starter' && migrated.balance === 123, `${migrated.agents.length} houses · ${migrated.areas.map((a) => a.name).join(',')}`);\n  // a customised old save (user-added house) is left alone\n  mem.set(store.LS_KEY, JSON.stringify({ ...saved, crewHomes: undefined, agents: [...legacyAgents.slice(0, 8), { id: 'mine-1', name: 'Mine', roleId: 'creator' }], areas: [] }));\n  check('customised old save with a user-added house is not force-migrated', store.loadState().agents.length === 9 && store.loadState().agents.some((a) => a.id === 'mine-1'), `${store.loadState().agents.length} houses`);\n  // Add Area: new empty area persists through save/load and stays on the map inside the circle\n  mem.set(store.LS_KEY, JSON.stringify(store.freshState()));\n  const fresh0 = store.loadState();\n  const added = store.addArea(fresh0, 'Ideas Yard');\n  mem.set(store.LS_KEY, JSON.stringify(added.town));\n  const reloaded = store.loadState();\n  check('Add Area creates an empty area that survives reload', reloaded.areas.length === 2 && reloaded.areas.some((ar) => ar.id === added.areaId && ar.name === 'Ideas Yard' && ar.memberIds.length === 0), `${reloaded.areas.map((ar) => `${ar.name}:${ar.memberIds.length}`).join(' / ')}`);\n  const C = store.MAP_CIRCLE;\n  const out = [];\n  const towns = [added.town, ...Array.from({ length: 6 }, (_, i) => store.addArea(added.town, 'Extra ' + i).town)];\n  towns.forEach((tw, k) => {\n    tw.agents.forEach((a) => { const d = Math.hypot(a.x - C.cx, a.y * 0.78 + 8 - C.cy); if (d > C.r - 3) out.push(`area${k + 1}/house ${a.id} d=${d.toFixed(1)}`); });\n    tw.areas.forEach((ar) => { const d = Math.hypot(ar.cx - C.cx, ar.cy - C.cy) + 7.6; if (d > C.r) out.push(`area${k + 1}/${ar.name} edge d=${d.toFixed(1)}`); });\n  });\n  check('every house and area cluster stays inside the grey dotted circle (1–7 areas)', out.length === 0, out.length ? out.slice(0, 4).join('; ') : `circle r=${C.r}`);\n  delete globalThis.localStorage; delete globalThis.sessionStorage;\n}\n\n// ── summary ─────────────────────────────────────────────────────────────────\nconst failed = results.filter((r) => !r.ok);\nconst mockCount = results.filter((r) => r.kind === 'MOCK').length;\nconst realCount = results.filter((r) => r.kind === 'REAL').length;\nconsole.log(`\\n════ Phase 3A runner tests: ${results.length - failed.length}/${results.length} passed (${mockCount} mock, ${realCount} real outbound) ════`);\nif (failed.length) { for (const f of failed) console.log(`FAILED [${f.group}] ${f.name}`); process.exitCode = 1; }\n