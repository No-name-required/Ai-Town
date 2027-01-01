// Phase 4 Stage 2 tests — Production House drives the FFmpeg runner for real 9:16 clips.
//   node scripts/phase4-stage2-tests.mjs
// Unit checks + REAL LOCAL FFmpeg checks (this machine's ffmpeg, no network) + one
// Worker-side reply-cap check with a mocked host. Nothing here posts anywhere.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as C from '../src/channel.js';
import { runFfmpegProbe, runFfmpegTranscode, parseMediaAllow, MEDIA_PRESETS } from '../runner/media.mjs';
import { runProcess } from '../runner/process.mjs';
import { callHostTool, MAX_HOST_RESPONSE_CHARS } from '../src/runner-host.js';

let passed = 0, failed = 0;
const failures = [];
function t(name, fn) {
  try { fn(); passed++; }
  catch (e) { failed++; failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name} — ${e.message}`); }
}
async function ta(name, fn) {
  try { await fn(); passed++; }
  catch (e) { failed++; failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name} — ${e.message}`); }
}

const goodSource = { title: 'Ar-Rahman opening', reciter: 'Test Reciter', url: 'https://media.example.org/rahman.mp4', surah: 55, ayahFrom: 1, ayahTo: 13, permission: 'allowed', permissionNote: 'Written permission from the reciter 2027-01-01', attribution: 'Reciter: Test Reciter' };
function readyProject() {
  let st = C.emptyChannelState();
  const r = C.newProject(st, { title: 'Ar-Rahman clip', source: goodSource });
  assert.equal(r.ok, true, (r.errors || []).join());
  st = r.state;
  const id = r.project.id;
  st = C.setSourcePermission(st, r.project.source.id, 'allowed', goodSource.permissionNote);
  const cp = C.confirmPassage(st, id, { surah: 55, ayahFrom: 1, ayahTo: 13 });
  assert.equal(cp.ok, true, (cp.errors || []).join());
  st = cp.state;
  return { state: st, project: st.projects.find(p => p.id === id) };
}

// ── 1. pure rules: render planning and probe checks ──────────────────────────
t('RENDER_PRESET is the fixed vertical-9x16 spec', () => {
  assert.equal(C.RENDER_PRESET.id, 'vertical-9x16');
  assert.equal(C.RENDER_PRESET.width, 720);
  assert.equal(C.RENDER_PRESET.height, 1280);
  assert.equal(C.RENDER_PRESET.mime, 'video/mp4');
  assert.equal(Math.abs(C.RENDER_PRESET.width / C.RENDER_PRESET.height - 9 / 16) < 0.02, true);
  assert.equal(MEDIA_PRESETS['vertical-9x16'].width, C.RENDER_PRESET.width);
  assert.equal(MEDIA_PRESETS['vertical-9x16'].height, C.RENDER_PRESET.height);
  assert.equal(MEDIA_PRESETS['vertical-9x16'].maxSeconds, C.RENDER_PRESET.maxSeconds);
});

t('planRender blocks pending permission, unconfirmed passage, bad media id and bad start', () => {
  const { project } = readyProject();
  assert.equal(C.planRender(project, 'rahman', 0).ok, true);
  const pending = { ...project, source: { ...project.source, permission: 'pending' } };
  assert.match(C.planRender(pending, 'rahman', 0).errors.join(), /permission/i);
  const noNote = { ...project, source: { ...project.source, permissionNote: '' } };
  assert.match(C.planRender(noNote, 'rahman', 0).errors.join(), /note/i);
  const unconfirmed = { ...project, passage: { ...project.passage, approved: false } };
  assert.match(C.planRender(unconfirmed, 'rahman', 0).errors.join(), /confirmed/i);
  assert.match(C.planRender(project, 'https://media.example.org/rahman.mp4', 0).errors.join(), /media id/i);
  assert.match(C.planRender(project, 'rahman', -1).errors.join(), /start offset/i);
  assert.match(C.planRender(project, 'rahman', 1.5).errors.join(), /start offset/i);
  assert.match(C.planRender(project, 'rahman', 4000).errors.join(), /start offset/i);
});

const probeOk = { media: 'rahman', format: { formatName: 'mov,mp4', durationSec: 30, sizeBytes: 9000000 }, streams: [{ index: 0, codecType: 'video', codecName: 'h264', width: 1280, height: 720, frameRate: '30/1' }, { index: 1, codecType: 'audio', codecName: 'aac', sampleRate: 44100, channels: 2 }] };

t('probeFacts reads video/audio facts from a probe result', () => {
  const f = C.probeFacts(probeOk);
  assert.equal(f.ok, true);
  assert.equal(f.durationSec, 30);
  assert.equal(f.width, 1280); assert.equal(f.height, 720);
  assert.equal(f.hasAudio, true); assert.equal(f.hasVideo, true);
  assert.equal(f.videoCodec, 'h264');
  assert.equal(C.probeFacts(null).ok, false);
});

t('checkRenderProbe requires audio, video and at least 5 seconds after the start offset', () => {
  const f = C.probeFacts(probeOk);
  assert.equal(C.checkRenderProbe(f, 0).ok, true);
  assert.equal(C.checkRenderProbe(f, 0).expectedDurationSec, 12);
  assert.equal(C.checkRenderProbe(f, 20).expectedDurationSec, 10);
  assert.equal(C.checkRenderProbe(f, 26).ok, false);
  const noAudio = C.probeFacts({ ...probeOk, streams: [probeOk.streams[0]] });
  assert.match(C.checkRenderProbe(noAudio, 0).errors.join(), /audio/i);
  const noVideo = C.probeFacts({ ...probeOk, streams: [probeOk.streams[1]] });
  assert.match(C.checkRenderProbe(noVideo, 0).errors.join(), /video/i);
  const short = C.probeFacts({ ...probeOk, format: { ...probeOk.format, durationSec: 4 } });
  assert.match(C.checkRenderProbe(short, 0).errors.join(), /at least 5s/i);
  const noDuration = C.probeFacts({ ...probeOk, format: { ...probeOk.format, durationSec: null } });
  assert.equal(C.checkRenderProbe(noDuration, 0).ok, false);
});

const b64 = (n) => Buffer.alloc(n, 7).toString('base64');

t('assetFromRender accepts a real vertical-9x16 result and records honest metadata', () => {
  const { project } = readyProject();
  const f = C.probeFacts(probeOk);
  const result = { media: 'rahman', preset: 'vertical-9x16', mime: 'video/mp4', bytes: 4000, base64: b64(4000), width: 720, height: 1280, startSec: 5 };
  const made = C.assetFromRender({ project, mediaId: 'rahman', startSec: 5, facts: f, result });
  assert.equal(made.ok, true, (made.errors || []).join());
  assert.equal(made.asset.width, 720); assert.equal(made.asset.height, 1280);
  assert.equal(made.asset.bytes, 4000); assert.equal(made.asset.durationSec, 12);
  assert.equal(made.asset.hasAudio, true);
  assert.equal(made.asset.base64, result.base64);
  assert.match(made.asset.sourceRef, /media:rahman · https:\/\/media\.example\.org\/rahman\.mp4/);
  assert.equal(made.asset.filename, `${project.taskId}-vertical-9x16.mp4`);
});

t('assetFromRender refuses wrong preset, wrong size, >cap, mismatched bytes and a different media id', () => {
  const { project } = readyProject();
  const f = C.probeFacts(probeOk);
  const base = { media: 'rahman', preset: 'vertical-9x16', mime: 'video/mp4', bytes: 4000, base64: b64(4000), width: 720, height: 1280, startSec: 0 };
  assert.match(C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts: f, result: { ...base, preset: 'mp4-720p' } }).errors.join(), /preset/);
  assert.match(C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts: f, result: { ...base, width: 1280, height: 720 } }).errors.join(), /720×1280/);
  assert.match(C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts: f, result: { ...base, bytes: 5000 } }).errors.join(), /match/);
  assert.match(C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts: f, result: { ...base, bytes: C.RENDER_PRESET.maxBytes + 1, base64: b64(C.RENDER_PRESET.maxBytes + 1) } }).errors.join(), /over the/);
  assert.match(C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts: f, result: { ...base, media: 'other' } }).errors.join(), /different media id/);
  assert.match(C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts: f, result: { ...base, base64: 'not base64!!' } }).errors.join(), /base64/);
  assert.equal(C.base64Bytes(b64(4000)), 4000);
  assert.equal(C.base64Bytes(''), -1);
});

// ── 2. REAL LOCAL: FFmpeg runner makes a real 9:16 clip ──────────────────────
let workdir, server, mediaBase, allow;
let srcProbe, srcTranscode, outBuf;
await ta('REAL LOCAL: generate an 8 s 1280×720 source, serve it on loopback and probe it with the runner', async () => {
  workdir = await mkdtemp(path.join(tmpdir(), 'p4s2-'));
  const src = path.join(workdir, 'src.mp4');
  const gen = await runProcess({ cmd: 'ffmpeg', args: ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-shortest', src], timeoutMs: 30000 });
  assert.equal(gen.code, 0, gen.stderr.slice(0, 300));
  server = http.createServer(async (req, res) => {
    if (req.url !== '/src.mp4') { res.writeHead(404); res.end(); return; }
    const buf = await readFile(src);
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m) { // ffmpeg's HTTP reader asks for byte ranges
      const start = m[1] === '' ? Math.max(0, buf.length - Number(m[2] || 0)) : Number(m[1]);
      const end = m[1] !== '' && m[2] !== '' ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
      if (start > end || start >= buf.length) { res.writeHead(416, { 'content-range': `bytes */${buf.length}` }); res.end(); return; }
      res.writeHead(206, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${buf.length}`, 'content-length': end - start + 1 });
      res.end(buf.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': buf.length });
    res.end(buf);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  mediaBase = `http://127.0.0.1:${server.address().port}`;
  allow = parseMediaAllow(`rahman=${mediaBase}/src.mp4`);
  assert.equal(allow.entries.size, 1, allow.errors.join());
  const p = await runFfmpegProbe({ media: 'rahman' }, { mediaAllow: allow });
  srcProbe = p.result;
  assert.equal(srcProbe.media, 'rahman');
  assert.equal(srcProbe.format.durationSec > 7.5 && srcProbe.format.durationSec < 8.6, true, `duration ${srcProbe.format.durationSec}`);
  const v = srcProbe.streams.find(s => s.codecType === 'video');
  assert.equal(v.width, 1280); assert.equal(v.height, 720);
  assert.equal(srcProbe.streams.some(s => s.codecType === 'audio'), true);
});

await ta('REAL LOCAL: ffmpeg.transcode vertical-9x16 produces a real 720×1280 MP4 under the preset cap', async () => {
  const tr = await runFfmpegTranscode({ media: 'rahman', preset: 'vertical-9x16', startSec: 0 }, { mediaAllow: allow, timeoutMs: 30000 });
  srcTranscode = tr.result;
  assert.equal(srcTranscode.preset, 'vertical-9x16');
  assert.equal(srcTranscode.mime, 'video/mp4');
  assert.equal(srcTranscode.width, 720); assert.equal(srcTranscode.height, 1280);
  assert.equal(srcTranscode.bytes > 1000, true, `bytes ${srcTranscode.bytes}`);
  assert.equal(srcTranscode.bytes <= C.RENDER_PRESET.maxBytes, true, `bytes ${srcTranscode.bytes}`);
  outBuf = Buffer.from(srcTranscode.base64, 'base64');
  assert.equal(outBuf.length, srcTranscode.bytes);
  const outPath = path.join(workdir, 'out.mp4');
  await writeFile(outPath, outBuf);
  const fp = await runProcess({ cmd: 'ffprobe', args: ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', outPath], timeoutMs: 15000 });
  assert.equal(fp.code, 0, fp.stderr.slice(0, 200));
  const info = JSON.parse(fp.stdout);
  const v = info.streams.find(s => s.codec_type === 'video');
  const a = info.streams.find(s => s.codec_type === 'audio');
  assert.equal(v.width, 720); assert.equal(v.height, 1280);
  assert.equal(v.codec_name, 'h264');
  assert.ok(a, 'rendered clip must keep an audio stream');
  assert.equal(a.codec_name, 'aac');
  const dur = Number(info.format.duration);
  assert.equal(dur > 7 && dur < 8.6, true, `out duration ${dur}`);
});

await ta('REAL LOCAL: startSec trims the clip (start 2 s on an 8 s source → about 6 s)', async () => {
  const tr = await runFfmpegTranscode({ media: 'rahman', preset: 'vertical-9x16', startSec: 2 }, { mediaAllow: allow, timeoutMs: 30000 });
  assert.equal(tr.result.startSec, 2);
  const outPath = path.join(workdir, 'out2.mp4');
  await writeFile(outPath, Buffer.from(tr.result.base64, 'base64'));
  const fp = await runProcess({ cmd: 'ffprobe', args: ['-v', 'error', '-print_format', 'json', '-show_format', outPath], timeoutMs: 15000 });
  const dur = Number(JSON.parse(fp.stdout).format.duration);
  assert.equal(dur > 5 && dur < 6.8, true, `trimmed duration ${dur}`);
});

await ta('REAL LOCAL: probe → assetFromRender → attachAsset → auto QC passes the 9:16 asset checks', async () => {
  const { state, project } = readyProject();
  const facts = C.probeFacts(srcProbe);
  const made = C.assetFromRender({ project, mediaId: 'rahman', startSec: 0, facts, result: srcTranscode });
  assert.equal(made.ok, true, (made.errors || []).join());
  const att = C.attachAsset(state, project.id, made.asset);
  assert.equal(att.ok, true, (att.errors || []).join());
  const after = att.state.projects.find(p => p.id === project.id);
  assert.equal(after.production.status, 'ready');
  assert.equal(after.production.asset.width, 720);
  assert.equal(after.production.asset.preset, 'vertical-9x16');
  assert.equal(after.production.asset.mediaId, 'rahman');
  assert.equal(after.production.asset.bytes, srcTranscode.bytes);
  assert.equal(after.production.asset.base64, srcTranscode.base64);
  const qc = C.runAutoQc(after);
  const byId = Object.fromEntries(qc.checks.map(a => [a.id, a.pass]));
  assert.equal(byId.asset_exported, true);
  assert.equal(byId.asset_vertical, true);
  assert.equal(byId.asset_duration, true);
  assert.equal(byId.asset_audio, true);
  assert.equal(byId.asset_source, true);
  const adv = C.advanceProject(att.state, project.id, 'writing');
  assert.equal(adv.ok, true, (adv.errors || []).join());
});

await ta('REAL LOCAL: the runner still refuses startSec on presets that do not allow it, and unknown media ids', async () => {
  let e1 = null, e2 = null;
  try { await runFfmpegTranscode({ media: 'rahman', preset: 'mp4-720p', startSec: 2 }, { mediaAllow: allow }); } catch (e) { e1 = e; }
  try { await runFfmpegTranscode({ media: 'nope', preset: 'vertical-9x16' }, { mediaAllow: allow }); } catch (e) { e2 = e; }
  assert.ok(e1 && e1.status === 400 && /Unknown argument "startSec"/.test(e1.message), String(e1 && e1.message));
  assert.ok(e2 && e2.status === 400 && /must be one of/.test(e2.message), String(e2 && e2.message));
});

await ta('cleanup local server and temp files', async () => {
  if (server) await new Promise(r => server.close(r));
  if (workdir) await rm(workdir, { recursive: true, force: true });
});

// ── 3. Worker reply cap (mocked host — no network) ───────────────────────────
const fakeEnv = { RUNNER_HOST_URL: 'https://runner.example', RUNNER_HOST_SECRET: 's'.repeat(40) };

await ta('worker callHostTool accepts a ~1.6 MB base64 render reply from the host', async () => {
  const payload = { ok: true, toolId: 'ffmpeg.transcode', runtime: 'runner-ffmpeg', result: { media: 'rahman', preset: 'vertical-9x16', mime: 'video/mp4', bytes: 1200000, base64: 'A'.repeat(1600000), width: 720, height: 1280 } };
  const text = JSON.stringify(payload);
  assert.ok(text.length < MAX_HOST_RESPONSE_CHARS);
  const out = await callHostTool(fakeEnv, 'ffmpeg.transcode', { media: 'rahman', preset: 'vertical-9x16' }, async () => new Response(text, { status: 200 }));
  assert.equal(out.runtime, 'runner-ffmpeg');
  assert.equal(out.result.bytes, 1200000);
});

await ta('worker callHostTool still refuses a reply larger than the cap', async () => {
  const huge = JSON.stringify({ ok: true, toolId: 'ffmpeg.transcode', runtime: 'runner-ffmpeg', result: { base64: 'A'.repeat(MAX_HOST_RESPONSE_CHARS + 10) } });
  let err = null;
  try { await callHostTool(fakeEnv, 'ffmpeg.transcode', { media: 'rahman', preset: 'vertical-9x16' }, async () => new Response(huge, { status: 200 })); } catch (e) { err = e; }
  assert.ok(err && /larger than the Worker accepts/.test(err.message), String(err && err.message));
});

console.log(`\n════ Phase 4 Stage 2 tests (production / 9:16 render): ${passed} passed, ${failed} failed (${passed + failed} total; real local FFmpeg) ════`);
if (failed) { console.log('FAILED:'); for (const f of failures) console.log('  - ' + f); process.exit(1); }
