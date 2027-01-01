// Phase 3B live check — M4 verification against the deployed Worker.
//   node scripts/phase3b-live-check.mjs
//   node scripts/phase3b-live-check.mjs https://your-worker.example.workers.dev
//
// Read-only: it never sends a secret. It reports whether the Python/FFmpeg runner
// host is connected and, when it is, runs the registered tools through
// POST /api/tools/run and checks the failure modes. Nothing is written anywhere.

const BASE = (process.argv[2] || 'https://ai-town.poopypantz52.workers.dev').replace(/\/+$/, '');
const ORIGIN = BASE;
const TIMEOUT_MS = 30000;

let passed = 0;
let failed = 0;
let skipped = 0;
const failures = [];

function ok(label, detail = '') { passed++; console.log(`PASS ${label}${detail ? ' — ' + detail : ''}`); }
function bad(label, detail = '') { failed++; failures.push(label); console.log(`FAIL ${label}${detail ? ' — ' + detail : ''}`); }
function skip(label, detail = '') { skipped++; console.log(`SKIP ${label}${detail ? ' — ' + detail : ''}`); }
function check(label, cond, detail = '') { cond ? ok(label, detail) : bad(label, detail); }

async function request(path, init = {}) {
  const res = await fetch(BASE + path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

const run = (toolId, args) => request('/api/tools/run', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
  body: JSON.stringify({ toolId, args }),
});

// Never let a credential or the host origin reach the page: these would be symptoms.
function leaks(text) {
  return /RUNNER_HOST_SECRET|x-runner-signature|pixelton-runner/i.test(text);
}

console.log(`── Phase 3B live check — M4 (runner host connected?) ──\nworker: ${BASE}\n`);

const cat = await request('/api/tools');
check('GET /api/tools → 200 JSON', cat.status === 200 && cat.json !== null, `${cat.status}`);
if (cat.status !== 200 || !cat.json) {
  console.log('\nThe Worker did not answer; nothing else can be checked.');
  process.exit(1);
}

const info = cat.json.info || {};
const tools = Array.isArray(cat.json.tools) ? cat.json.tools : [];
console.log(`\nrunnerHostConfigured=${info.runnerHostConfigured} runnerHostOnline=${info.runnerHostOnline} runnerHostTools=${info.runnerHostTools}`);
console.log(`httpAllowConfigured=${info.httpAllowConfigured} httpHosts=${info.httpHosts} mcpServers=${info.mcpServers}`);
check('the catalog does not leak the runner secret or host name', !leaks(cat.text), '');

if (!info.runnerHostConfigured) {
  console.log('\n⏸ M4 is not done yet: RUNNER_HOST_URL and RUNNER_HOST_SECRET are not set on this Worker,');
  console.log('  so the Python/FFmpeg tools are listed as unavailable. Set both, then rerun this script.');
  const r = await run('py.script', { script: 'json_stats', args: { data: { a: 1 } } });
  check('before M4, py.script answers 503 runner_host_not_configured', r.status === 503 && r.json?.error === 'runner_host_not_configured', `${r.status} ${r.json?.error || ''}`);
  const u = await run('zz.unknown', {});
  check('an unknown tool id still answers 404 unknown_tool', u.status === 404 && u.json?.error === 'unknown_tool', `${u.status} ${u.json?.error || ''}`);
  console.log(`\n════ Phase 3B live check: M4 pending — ${passed} checks passed, ${failed} failed ════`);
  process.exit(failed ? 1 : 0);
}

if (!info.runnerHostOnline) {
  bad('the host is configured but not answering (check the deploy, URL and secret)',
    `runnerHostOnline=false runnerHostTools=${info.runnerHostTools} — run a tool to see the error code below`);
  const r = await run('py.script', { script: 'json_stats', args: { data: { a: 1 } } });
  console.log(`     run result: ${r.status} ${r.json?.error || ''} ${r.json?.message || ''}`);
  if (r.json?.error === 'runner_host_unauthorized') {
    console.log('     → the host rejected the signature: RUNNER_HOST_SECRET on the Worker differs from the host secret.');
  } else if (r.json?.error === 'runner_host_unreachable') {
    console.log('     → the Worker could not reach the host: check RUNNER_HOST_URL (origin only, https) and that the service is up.');
  }
  console.log(`\n════ Phase 3B live check: M4 FAILED — ${passed} passed, ${failed} failed ════`);
  process.exit(1);
}

ok('the runner host is online', `${info.runnerHostTools} tools offered`);
const hostTools = tools.filter((t) => /^(py|ffmpeg)\./.test(t.id || ''));
check('py.script is in the catalog', hostTools.some((t) => t.id === 'py.script'), hostTools.map((t) => t.id).join(', '));
check('host tools are marked ask-approval and carry their runtime',
  hostTools.every((t) => t.approval === 'ask' && (t.runtime === 'runner-python' || t.runtime === 'runner-ffmpeg')),
  hostTools.map((t) => `${t.id}:${t.runtime}`).join(' '));

// ── real Python runs ──
let r = await run('py.script', { script: 'json_stats', args: { data: { a: 1, b: [1, 2, 3], c: 'hello', d: true } } });
check('py.script json_stats → 200 with real Python stats',
  r.status === 200 && r.json?.ok === true && r.json?.runtime === 'runner-python' && r.json?.result?.result?.nodes === 8 && r.json?.result?.result?.keys === 4,
  `${r.status} nodes=${r.json?.result?.result?.nodes}`);
check('the run response carries no secret and no host URL', !leaks(r.text), '');

r = await run('py.script', { script: 'regex_extract', args: { text: 'id=1 and id=22', pattern: 'id=(\\d+)', flags: '' } });
check('py.script regex_extract → 200 with the two matches',
  r.status === 200 && JSON.stringify(r.json?.result?.result?.matches) === '["id=1","id=22"]', `${r.status}`);

r = await run('py.script', { script: 'csv_summary', args: { csv: 'name,score\nann,80\nbob,90\ncid,84.25\n' } });
check('py.script csv_summary → 200 with 3 rows and 2 columns',
  r.status === 200 && r.json?.result?.result?.rows === 3 && r.json?.result?.result?.columns === 2, `${r.status}`);

r = await run('py.script', { script: 'no_such_script', args: {} });
check('an unregistered script → 400 invalid_args (rejected by the Worker/host schema)',
  r.status === 400 && r.json?.error === 'invalid_args', `${r.status} ${r.json?.error || ''}`);

r = await run('py.script', { script: 'json_stats', args: { data: { a: 1 }, extra: 1 } });
check('an extra argument → 400 invalid_args', r.status === 400 && r.json?.error === 'invalid_args', `${r.status} ${r.json?.error || ''}`);

// ── FFmpeg (only offered when the host allowlists media) ──
const probe = hostTools.find((t) => t.id === 'ffmpeg.probe');
const transcode = hostTools.find((t) => t.id === 'ffmpeg.transcode');
if (!probe) {
  skip('ffmpeg.probe not offered — set RUNNER_MEDIA_ALLOW on the host to enable media tools');
} else {
  const mediaIds = probe.inputSchema?.properties?.media?.enum || [];
  const media = mediaIds[0];
  if (!media) {
    skip('ffmpeg.probe has no allowlisted media id in its schema');
  } else {
    r = await run('ffmpeg.probe', { media });
    const streams = r.json?.result?.streams;
    check('ffmpeg.probe → 200 with real stream facts',
      r.status === 200 && Array.isArray(streams) && streams.length > 0 && typeof r.json?.result?.format?.durationSec === 'number',
      `${r.status} streams=${streams?.length} duration=${r.json?.result?.format?.durationSec}s media="${media}"`);
    check('the probe result carries no media URL or host path', !/https?:\/\//.test(JSON.stringify(r.json?.result || {})), '');

    r = await run('ffmpeg.probe', { media: 'https://example.com/a.mp4' });
    check('a URL sent as media → 400 invalid_args (only ids are accepted)', r.status === 400 && r.json?.error === 'invalid_args', `${r.status}`);
  }

  if (transcode) {
    const presets = transcode.inputSchema?.properties?.preset?.enum || [];
    const preset = presets.find((p) => p === 'gif-480') || presets[0];
    if (media && preset) {
      r = await run('ffmpeg.transcode', { media, preset });
      const b64 = r.json?.result?.base64 || '';
      const bytes = r.json?.result?.bytes || 0;
      check(`ffmpeg.transcode ${preset} → 200 with base64 that matches its declared size`,
        r.status === 200 && b64.length > 0 && Buffer.from(b64, 'base64').length === bytes && bytes > 0 && bytes < 256 * 1024,
        `${r.status} ${bytes} bytes (${b64.length} base64 chars)`);
      check('the transcode payload stays under the 256 KB reply cap', r.text.length < 300 * 1024, `${Math.round(r.text.length / 1024)} KB reply`);
    } else {
      skip('no media id or preset available for a transcode check');
    }
  } else {
    skip('ffmpeg.transcode not offered by this host');
  }
}

// ── boundary checks ──
const foreign = await request('/api/tools/run', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
  body: JSON.stringify({ toolId: 'py.script', args: { script: 'json_stats', args: {} } }),
});
check('a cross-origin run is refused with 403 forbidden_origin', foreign.status === 403 && foreign.json?.error === 'forbidden_origin', `${foreign.status}`);

const unknown = await run('zz.unknown', {});
check('an unrelated unknown id → 404 unknown_tool', unknown.status === 404 && unknown.json?.error === 'unknown_tool', `${unknown.status}`);

const big = await run('py.script', { script: 'json_stats', args: { data: Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`k${i}`, 'x'.repeat(20)])) } });
check('an oversized request body is refused (413/400, never executed)',
  big.status === 400 || big.status === 413, `${big.status} ${big.json?.error || ''}`);

console.log(`\n════ Phase 3B live check: M4 ${failed ? 'FAILED' : 'PASSED'} — ${passed} passed, ${failed} failed, ${skipped} skipped ════`);
if (failed) { console.log('FAILED:'); for (const f of failures) console.log('  - ' + f); }
process.exit(failed ? 1 : 0);
