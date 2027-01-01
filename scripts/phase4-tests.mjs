// Phase 4 tests — Islamic Channel Studio (Stage 1: Discovery + Buffer).
//   node scripts/phase4-tests.mjs
// Unit + mocked tests run by default. Real Buffer API checks run ONLY when
// BUFFER_LIVE=1 and BUFFER_API_KEY are set, and they never create or schedule
// a post. Every result line is labelled real/mock.
import assert from 'node:assert/strict';
import * as C from '../src/channel.js';
import * as B from '../src/buffer.js';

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

// ── 1. Qur'an metadata & validation ─────────────────────────────────────────
t('surah metadata: 114 surahs, ayah counts for well-known surahs', () => {
  assert.equal(C.SURAH_COUNTS.length, 114);
  assert.equal(C.SURAH_NAMES.length, 114);
  assert.equal(C.surahAyahs(1), 7);
  assert.equal(C.surahAyahs(2), 286);
  assert.equal(C.surahAyahs(112), 4);
  assert.equal(C.surahAyahs(114), 6);
  assert.equal(C.surahAyahs(115), null);
  assert.equal(C.surahName(18), 'Al-Kahf');
  assert.equal(C.referenceOf({ surah: 55, ayahFrom: 1, ayahTo: 13 }), 'Ar-Rahman 55:1–13');
  assert.equal(C.referenceOf({ surah: 112, ayahFrom: 1, ayahTo: 1 }), 'Al-Ikhlas 112:1');
  assert.equal(C.referenceOf({ surah: 200, ayahFrom: 1, ayahTo: 1 }), '');
});

const goodSource = { title: 'Ar-Rahman opening', reciter: 'Test Reciter', url: 'https://media.example.org/rahman.mp4', surah: 55, ayahFrom: 1, ayahTo: 13, permission: 'pending', permissionNote: '', attribution: 'Reciter: Test Reciter' };

t('validateSource accepts a well-formed https source', () => { const v = C.validateSource(goodSource); assert.equal(v.ok, true, v.errors.join()); });
t('validateSource rejects http, impossible ayah, and allowed without a note', () => {
  assert.equal(C.validateSource({ ...goodSource, url: 'http://x/a.mp3' }).ok, false);
  assert.equal(C.validateSource({ ...goodSource, surah: 55, ayahTo: 99 }).ok, false);
  assert.equal(C.validateSource({ ...goodSource, permission: 'allowed', permissionNote: '' }).ok, false);
  assert.equal(C.validateSource({ ...goodSource, reciter: '' }).ok, false);
});
t('validatePassage rejects reversed or out-of-range ayahs', () => {
  assert.equal(C.validatePassage({ surah: 55, ayahFrom: 13, ayahTo: 1 }).ok, false);
  assert.equal(C.validatePassage({ surah: 112, ayahFrom: 1, ayahTo: 5 }).ok, false);
  assert.equal(C.validatePassage({ surah: 112, ayahFrom: 1, ayahTo: 4 }).ok, true);
});

// ── 2. project lifecycle and gates ──────────────────────────────────────────
let state = C.emptyChannelState();
let proj;
t('newProject opens a discovery project with a task id', () => {
  const r = C.newProject(state, { title: 'Ar-Rahman clip', source: goodSource }, new Date('2027-01-01T10:00:00Z'));
  assert.equal(r.ok, true, (r.errors || []).join());
  proj = r.project; state = r.state;
  assert.equal(proj.taskId, 'ICH-20270101-01');
  assert.equal(proj.stage, 'discovery');
  assert.equal(proj.approval.status, 'not_requested');
  assert.equal(proj.posts.length, 0);
});
t('second project the same day gets the next id', () => {
  const r = C.newProject(state, { title: 'Second', source: { ...goodSource, surah: 112, ayahFrom: 1, ayahTo: 4 } }, new Date('2027-01-01T11:00:00Z'));
  assert.equal(r.project.taskId, 'ICH-20270101-02');
});
t('production is blocked while permission is pending', () => {
  assert.deepEqual(C.advanceProject(state, proj.id, 'passage').ok, true);
  const cp = C.confirmPassage(state, proj.id, proj.passage);
  assert.equal(cp.ok, true);
  state = cp.state;
  const r = C.advanceProject(state, proj.id, 'production');
  assert.equal(r.ok, false);
  assert.match(r.errors.join(), /permission/i);
});
t('source marked allowed with a note unlocks production', () => {
  state = C.setSourcePermission(state, proj.source.id, 'allowed', 'Reciter gave written permission on 2027-01-01');
  assert.equal(state.projects.find(p => p.id === proj.id).source.permission, 'allowed');
  assert.equal(C.advanceProject(state, proj.id, 'production').ok, true);
});
t('production cannot be marked ready without an asset for writing gates', () => {
  state = C.setProduction(state, proj.id, { status: 'ready' });
  const r = C.advanceProject(state, proj.id, 'writing');
  assert.equal(r.ok, false);
});
t('attachAsset validates dimensions/mime and attaches a 9:16 asset', () => {
  const badDim = C.attachAsset(state, proj.id, { mimeType: 'video/mp4', bytes: 1000, width: 0, height: 1920, durationSec: 20, sourceRef: 'x' });
  assert.equal(badDim.ok, false);
  const badMime = C.attachAsset(state, proj.id, { mimeType: 'application/zip', bytes: 1000, width: 1080, height: 1920, durationSec: 20, sourceRef: 'x' });
  assert.equal(badMime.ok, false);
  const r = C.attachAsset(state, proj.id, { mimeType: 'video/mp4', bytes: 120000, width: 1080, height: 1920, durationSec: 42, hasAudio: true, sourceRef: goodSource.url, base64: 'AAAA' });
  assert.equal(r.ok, true, (r.errors || []).join());
  state = r.state;
  assert.equal(state.projects.find(p => p.id === proj.id).production.asset.width, 1080);
});
t('writing rules: reference required, Arabic needs trusted copy, translation needs a source, hashtag limits', () => {
  state = C.setDraft(state, proj.id, 'instagram', { caption: 'Listen to this beautiful recitation' });
  let w = C.checkWriting(state.projects.find(p => p.id === proj.id));
  assert.equal(w.ok, false);
  assert.match(w.errors.join(), /exact reference/);
  state = C.setDraft(state, proj.id, 'instagram', { caption: 'بِسْمِ اللَّهِ Ar-Rahman 55:1–13', arabicSource: '' });
  w = C.checkWriting(state.projects.find(p => p.id === proj.id));
  assert.match(w.errors.join(), /Arabic/);
  state = C.setDraft(state, proj.id, 'instagram', { caption: 'Ar-Rahman 55:1–13 — a recitation to reflect on. #Quran #ArRahman', arabicSource: 'trusted-copy', translation: 'The Most Merciful', translationSource: '' });
  w = C.checkWriting(state.projects.find(p => p.id === proj.id));
  assert.match(w.errors.join(), /translation needs its source/);
  state = C.setDraft(state, proj.id, 'instagram', { translationSource: 'Sahih International' });
  state = C.setDraft(state, proj.id, 'tiktok', { caption: 'Ar-Rahman 55:1–13 #quran #recitation #islam #fyp #viral #extra' });
  w = C.checkWriting(state.projects.find(p => p.id === proj.id));
  assert.match(w.errors.join(), /hashtags/);
  state = C.setDraft(state, proj.id, 'tiktok', { caption: 'Ar-Rahman 55:1–13 #quran #recitation' });
  w = C.checkWriting(state.projects.find(p => p.id === proj.id));
  assert.equal(w.ok, true, w.errors.join());
});
t('QC auto checks fail until manual items are ticked; approval cannot be requested early', () => {
  const p = state.projects.find(x => x.id === proj.id);
  const auto = C.runAutoQc(p);
  assert.equal(auto.autoPass, true, auto.failedDetails.join('; '));
  const r0 = C.requestApproval(state, proj.id);
  assert.equal(r0.ok, false);
  for (const item of C.QC_ITEMS) state = C.setQcManual(state, proj.id, item.id, true);
  const qc = C.recordQc(state, proj.id);
  assert.equal(qc.passed, true);
  state = qc.state;
  const r1 = C.requestApproval(state, proj.id);
  assert.equal(r1.ok, true, (r1.errors || []).join());
  state = r1.state;
  assert.equal(state.projects.find(x => x.id === proj.id).approval.status, 'requested');
});
t('nothing can be published before approval; approval unlocks it', () => {
  assert.equal(C.canSchedule(state, proj.id, 'chan-ig', 'Ar-Rahman 55:1–13', '').ok, false);
  const bad = C.recordPost(state, proj.id, { channelId: 'chan-ig', platform: 'instagram', status: 'draft', caption: 'x' });
  assert.equal(bad.ok, false);
  const r = C.decideApproval(state, proj.id, 'approved', 'looks good');
  assert.equal(r.ok, true);
  state = r.state;
  assert.equal(state.projects.find(x => x.id === proj.id).approval.status, 'approved');
  assert.equal(C.canSchedule(state, proj.id, 'chan-ig', 'Ar-Rahman 55:1–13', '').ok, true);
});
t('duplicate posts are refused (same channel + media + caption + slot)', () => {
  const caption = 'Ar-Rahman 55:1–13 — reflect. #Quran';
  const chk = C.canSchedule(state, proj.id, 'chan-ig', caption, '');
  assert.equal(chk.ok, true);
  const rec = C.recordPost(state, proj.id, { channelId: 'chan-ig', platform: 'instagram', service: 'instagram', postId: 'buf-1', status: 'scheduled', caption, dedupeKey: chk.dedupeKey });
  assert.equal(rec.ok, true);
  state = rec.state;
  const dup = C.canSchedule(state, proj.id, 'chan-ig', caption, '');
  assert.equal(dup.ok, false);
  assert.match(dup.error, /Duplicate/);
  const dup2 = C.recordPost(state, proj.id, { channelId: 'chan-ig', platform: 'instagram', status: 'scheduled', caption, dedupeKey: chk.dedupeKey });
  assert.equal(dup2.ok, false);
  // a different caption or channel is a different post
  assert.equal(C.canSchedule(state, proj.id, 'chan-ig', caption + ' (again)', '').ok, true);
  assert.equal(C.canSchedule(state, proj.id, 'chan-tt', caption, '').ok, true);
});
t('Buffer Free cap: 10 scheduled posts per channel, then blocked', () => {
  for (let i = 0; i < 10; i++) {
    const cap = `Ar-Rahman 55:1–13 post ${i}`;
    const chk = C.canSchedule(state, proj.id, 'chan-tt', cap, '');
    assert.equal(chk.ok, true, chk.error);
    const r = C.recordPost(state, proj.id, { channelId: 'chan-tt', platform: 'tiktok', status: 'scheduled', caption: cap, dedupeKey: chk.dedupeKey });
    state = r.state;
  }
  assert.equal(C.scheduledCount(state, 'chan-tt'), 10);
  const over = C.canSchedule(state, proj.id, 'chan-tt', 'one too many', '');
  assert.equal(over.ok, false);
  assert.match(over.error, /10 scheduled/);
});
t('drafts do not count against the scheduled cap', () => {
  const chk = C.canSchedule(state, proj.id, 'chan-pin', 'Ar-Rahman 55:1–13 pin', '');
  state = C.recordPost(state, proj.id, { channelId: 'chan-pin', platform: 'pinterest', status: 'draft', caption: 'Ar-Rahman 55:1–13 pin', dedupeKey: chk.dedupeKey }).state;
  assert.equal(C.scheduledCount(state, 'chan-pin'), 0);
});
t('normChannelState keeps a saved state and survives junk', () => {
  const back = C.normChannelState(JSON.parse(JSON.stringify(state)));
  assert.equal(back.projects.length, state.projects.length);
  assert.equal(back.projects[0].approval.status, 'approved');
  assert.equal(back.projects[0].production.asset.width, 1080);
  const junk = C.normChannelState({ projects: [{ id: 'x', stage: 'nonsense', writing: null }, null, 42], buffer: 'bad' });
  assert.equal(junk.projects.length, 1);
  assert.equal(junk.projects[0].stage, 'discovery');
  assert.deepEqual(C.normChannelState(undefined), C.emptyChannelState());
});

// ── 3. Buffer client (MOCKED fetch — no network) ─────────────────────────────
const KEY = 'test-buffer-key-0123456789';
function mockFetch(handler) { const calls = []; const fn = async (url, init = {}) => { calls.push({ url: String(url), init }); return handler(String(url), init); }; fn.calls = calls; return fn; }
const resp = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const noKey = 'test-buffer-key-0123456789';

await ta('buffer: not configured → buffer_not_configured (503), no network call', async () => {
  const f = mockFetch(() => { throw new Error('should not be called'); });
  await assert.rejects(() => B.bufferGraphQL({}, '{ account { id } }', {}, f), (e) => e.code === 'buffer_not_configured' && e.status === 503);
  assert.equal(f.calls.length, 0);
  assert.equal(B.readBufferConfig({}).configured, false);
});
await ta('buffer: organizations query sends Bearer key to api.buffer.com', async () => {
  const f = mockFetch(() => resp(200, { data: { account: { organizations: [{ id: 'org-1', name: 'My Org' }] } } }));
  const orgs = await B.listBufferOrganizations({ BUFFER_API_KEY: KEY }, f);
  assert.deepEqual(orgs, [{ id: 'org-1', name: 'My Org' }]);
  assert.equal(f.calls[0].url, 'https://api.buffer.com');
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.match(JSON.parse(f.calls[0].init.body).query, /organizations/);
});
await ta('buffer: 401 and 403 map to buffer_unauthorized without leaking the key', async () => {
  for (const status of [401, 403]) {
    const f = mockFetch(() => resp(status, { errors: [{ message: 'Not authorized' }] }));
    await assert.rejects(() => B.bufferGraphQL({ BUFFER_API_KEY: KEY }, '{ x }', {}, f), (e) => e.code === 'buffer_unauthorized' && !String(e.message).includes(KEY));
  }
});
await ta('buffer: 429 maps to buffer_rate_limited with retryAfter', async () => {
  const f = mockFetch(() => resp(429, { errors: [{ extensions: { code: 'RATE_LIMIT_EXCEEDED' } }] }, { 'Retry-After': '30' }));
  await assert.rejects(() => B.bufferGraphQL({ BUFFER_API_KEY: KEY }, '{ x }', {}, f), (e) => e.code === 'buffer_rate_limited' && e.extra.retryAfter === 30);
});
await ta('buffer: GraphQL errors array maps by code', async () => {
  const f = mockFetch(() => resp(200, { data: null, errors: [{ message: 'nope', extensions: { code: 'NOT_FOUND' } }] }));
  await assert.rejects(() => B.bufferGraphQL({ BUFFER_API_KEY: KEY }, '{ x }', {}, f), (e) => e.code === 'buffer_not_found');
});
await ta('buffer: network failure → buffer_unreachable, abort → buffer_timeout', async () => {
  const down = mockFetch(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(() => B.bufferGraphQL({ BUFFER_API_KEY: KEY }, '{ x }', {}, down), (e) => e.code === 'buffer_unreachable');
  const slow = mockFetch(() => { const err = new Error('aborted'); err.name = 'AbortError'; throw err; });
  await assert.rejects(() => B.bufferGraphQL({ BUFFER_API_KEY: KEY }, '{ x }', {}, slow), (e) => e.code === 'buffer_timeout');
});
await ta('buffer: multiple organizations without BUFFER_ORG_ID asks the user to choose', async () => {
  const f = mockFetch(() => resp(200, { data: { account: { organizations: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] } } }));
  await assert.rejects(() => B.resolveBufferOrgId({ BUFFER_API_KEY: KEY }, f), (e) => e.code === 'buffer_org_required' && e.extra.organizations.length === 2);
});
await ta('buffer: channels list is sanitised and marks Instagram/TikTok/Pinterest supported', async () => {
  const f = mockFetch(() => resp(200, { data: { channels: [
    { id: 'c1', name: 'ig', displayName: 'My IG', service: 'instagram', avatar: 'https://a', isQueuePaused: false, secretField: 'x' },
    { id: 'c2', name: 'tt', displayName: 'My TikTok', service: 'tiktok', avatar: null, isQueuePaused: true },
    { id: 'c3', name: 'pin', displayName: 'My Pinterest', service: 'pinterest', avatar: null, isQueuePaused: false },
    { id: 'c4', name: 'li', displayName: 'My LinkedIn', service: 'linkedin', avatar: null, isQueuePaused: false },
  ] } }));
  const r = await B.listBufferChannels({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'org-1' }, {}, f);
  assert.equal(r.organizationId, 'org-1');
  assert.deepEqual(r.channels.map(c => c.supported), [true, true, true, false]);
  assert.equal(r.channels[0].secretField, undefined);
});
await ta('buffer: createPost draft uses addToQueue + saveToDraft and never shareNow', async () => {
  const f = mockFetch(() => resp(200, { data: { createPost: { post: { id: 'p-1', text: 'hello', channelId: 'c1', dueAt: null, status: 'draft' } } } }));
  const r = await B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 'Ar-Rahman 55:1–13', mode: 'draft' }, f);
  assert.equal(r.ok, true); assert.equal(r.post.id, 'p-1'); assert.equal(r.mode, 'draft');
  const sent = JSON.parse(f.calls[0].init.body);
  assert.equal(sent.variables.input.mode, 'addToQueue');
  assert.equal(sent.variables.input.saveToDraft, true);
  assert.equal(sent.variables.input.channelId, 'c1');
  assert.equal(sent.variables.input.schedulingType, 'automatic');
  assert.ok(!('dueAt' in sent.variables.input));
  assert.ok(!/shareNow/i.test(JSON.stringify(sent)));
});
await ta('buffer: custom schedule requires a future ISO dueAt; queue mode sends addToQueue without draft flag', async () => {
  const f = mockFetch(() => resp(200, { data: { createPost: { post: { id: 'p-2', text: 't', channelId: 'c1', dueAt: '2027-06-01T10:00:00.000Z', status: 'scheduled' } } } }));
  const future = new Date(Date.now() + 86400000).toISOString();
  const r = await B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 't', mode: 'custom', dueAt: future, assets: [{ kind: 'video', id: 'asset-1', thumbnailOffset: 2000 }] }, f);
  assert.equal(r.ok, true);
  const input = JSON.parse(f.calls[0].init.body).variables.input;
  assert.equal(input.mode, 'customScheduled');
  assert.equal(input.dueAt, new Date(future).toISOString());
  assert.deepEqual(input.assets, [{ video: { id: 'asset-1', metadata: { thumbnailOffset: 2000 } } }]);
  await assert.rejects(() => B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 't', mode: 'custom', dueAt: '2020-01-01T00:00:00Z' }, f), (e) => e.code === 'buffer_invalid_input');
  await assert.rejects(() => B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 't', mode: 'custom', dueAt: 'tomorrow' }, f), (e) => e.code === 'buffer_invalid_input');
  const q = mockFetch(() => resp(200, { data: { createPost: { post: { id: 'p-3', text: 't', channelId: 'c1', dueAt: null, status: 'scheduled' } } } }));
  await B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 't', mode: 'queue' }, q);
  const qi = JSON.parse(q.calls[0].init.body).variables.input;
  assert.equal(qi.mode, 'addToQueue'); assert.ok(!('saveToDraft' in qi));
});
await ta('buffer: typed mutation errors become buffer_post_refused / buffer_scheduled_limit', async () => {
  const refused = mockFetch(() => resp(200, { data: { createPost: { message: 'Channel is disconnected' } } }));
  await assert.rejects(() => B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 't' }, refused), (e) => e.code === 'buffer_post_refused' && /disconnected/.test(e.message));
  const limit = mockFetch(() => resp(200, { data: { createPost: { message: 'Limit reached: scheduled posts' } } }));
  await assert.rejects(() => B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 't', mode: 'queue' }, limit), (e) => e.code === 'buffer_scheduled_limit' && e.status === 409);
});
await ta('buffer: empty/too-long text rejected before any request', async () => {
  const f = mockFetch(() => { throw new Error('should not be called'); });
  await assert.rejects(() => B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: '   ' }, f), (e) => e.code === 'buffer_invalid_input');
  await assert.rejects(() => B.createBufferPost({ BUFFER_API_KEY: KEY }, { channelId: 'c1', text: 'x'.repeat(2201) }, f), (e) => e.code === 'buffer_invalid_input');
  assert.equal(f.calls.length, 0);
});
await ta('buffer: upload sends a single tus request with base64 metadata and returns the asset id', async () => {
  const bytes = Buffer.from('fake mp4 bytes');
  const f = mockFetch(() => resp(201, { id: 'asset-9', type: 'video', mimeType: 'video/mp4', size: bytes.length, status: 'ready' }));
  const r = await B.uploadBufferAsset({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'org-1' }, { filename: 'clip.mp4', base64: bytes.toString('base64') }, f);
  assert.equal(r.ok, true); assert.equal(r.asset.id, 'asset-9'); assert.equal(r.asset.status, 'ready');
  const c = f.calls[0];
  assert.equal(c.url, 'https://uploads.buffer.com/uploads');
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(c.init.headers['Tus-Resumable'], '1.0.0');
  assert.equal(c.init.headers['Upload-Length'], String(bytes.length));
  const meta = Object.fromEntries(c.init.headers['Upload-Metadata'].split(',').map(p => { const [k, v] = p.trim().split(' '); return [k, Buffer.from(v, 'base64').toString()]; }));
  assert.equal(meta.filename, 'clip.mp4'); assert.equal(meta.organizationId, 'org-1');
  assert.ok(c.init.body instanceof Uint8Array); assert.equal(c.init.body.length, bytes.length);
});
await ta('buffer: upload rejects bad extension, bad base64, oversize, and non-201 (needs assets:write)', async () => {
  const f = mockFetch(() => resp(201, { id: 'a' }));
  await assert.rejects(() => B.uploadBufferAsset({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'o' }, { filename: 'evil.exe', base64: 'AAAA' }, f), (e) => e.code === 'buffer_invalid_input');
  await assert.rejects(() => B.uploadBufferAsset({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'o' }, { filename: 'a.mp4', base64: 'not base64!!' }, f), (e) => e.code === 'buffer_invalid_input');
  await assert.rejects(() => B.uploadBufferAsset({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'o' }, { filename: 'a.mp4', base64: Buffer.alloc(B.MAX_UPLOAD_BYTES + 10).toString('base64') }, f), (e) => e.code === 'buffer_invalid_input');
  assert.equal(f.calls.length, 0);
  const forbid = mockFetch(() => resp(403, { message: 'missing scope' }));
  await assert.rejects(() => B.uploadBufferAsset({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'o' }, { filename: 'a.png', base64: 'AAAA' }, forbid), (e) => e.code === 'buffer_unauthorized');
  const fail500 = mockFetch(() => resp(500, 'oops'));
  await assert.rejects(() => B.uploadBufferAsset({ BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'o' }, { filename: 'a.png', base64: 'AAAA' }, fail500), (e) => e.code === 'buffer_upload_failed');
});

// ── 4. Worker routes (real local Worker, MOCKED Buffer upstream) ─────────────
const worker = (await import('../src/worker.js')).default;
const realFetch = globalThis.fetch;
try {
  await ta('worker /api/buffer/status → configured:false without BUFFER_API_KEY', async () => {
    const res = await worker.fetch(new Request('https://ai-town.example/api/buffer/status'), {});
    const j = await res.json();
    assert.equal(res.status, 200); assert.equal(j.configured, false); assert.equal(j.scheduledCap, 10);
  });
  await ta('worker /api/buffer/* with a mocked Buffer upstream serves channels, scheduled cap, drafts and uploads', async () => {
    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      seen.push(String(url));
      if (String(url) === 'https://uploads.buffer.com/uploads') return new Response(JSON.stringify({ id: 'asset-1', type: 'video', mimeType: 'video/mp4', size: 4, status: 'ready' }), { status: 201 });
      const q = JSON.parse(init.body || '{}').query || '';
      if (/GetOrganizations/.test(q)) return Response.json({ data: { account: { organizations: [{ id: 'org-1', name: 'Org' }] } } });
      if (/GetChannels/.test(q)) return Response.json({ data: { channels: [{ id: 'c1', name: 'ig', displayName: 'IG', service: 'instagram', avatar: null, isQueuePaused: false }] } });
      if (/GetScheduledPosts/.test(q)) return Response.json({ data: { posts: { edges: Array.from({ length: 10 }, (_, i) => ({ node: { id: `s${i}`, text: 'x', channelId: 'c1', dueAt: null, status: 'scheduled', createdAt: null } })) } } });
      if (/CreatePost/.test(q)) return Response.json({ data: { createPost: { post: { id: 'new-1', text: 'quote', channelId: 'c1', dueAt: null, status: 'draft' } } } });
      return Response.json({ errors: [{ message: 'unexpected' }] });
    };
    const env = { BUFFER_API_KEY: KEY };
    let res = await worker.fetch(new Request('https://ai-town.example/api/buffer/status'), env);
    let j = await res.json();
    assert.equal(j.configured, true); assert.deepEqual(j.organizations, [{ id: 'org-1', name: 'Org' }]);
    res = await worker.fetch(new Request('https://ai-town.example/api/buffer/channels'), env);
    j = await res.json();
    assert.equal(j.channels[0].id, 'c1'); assert.equal(j.channels[0].supported, true);
    res = await worker.fetch(new Request('https://ai-town.example/api/buffer/scheduled'), env);
    j = await res.json();
    assert.equal(j.perChannel.c1, 10);
    const post = (body, origin = 'https://ai-town.example') => worker.fetch(new Request('https://ai-town.example/api/buffer/posts', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) }), env);
    res = await post({ channelId: 'c1', text: 'Ar-Rahman 55:1–13', mode: 'draft' });
    j = await res.json();
    assert.equal(res.status, 200); assert.equal(j.ok, true); assert.equal(j.post.id, 'new-1');
    assert.ok(!JSON.stringify(j).includes(KEY));
    res = await post({ channelId: 'c1', text: 'x', mode: 'draft' }, 'https://evil.example');
    assert.equal(res.status, 403);
    res = await post({ channelId: 'c1', text: 'x'.repeat(200), mode: 'queue' });
    assert.equal(res.status, 409); j = await res.json(); assert.equal(j.error, 'buffer_scheduled_limit');
    res = await post({ channelId: 'c1', text: '' });
    assert.equal(res.status, 400); j = await res.json(); assert.equal(j.error, 'buffer_invalid_input');
    res = await worker.fetch(new Request('https://ai-town.example/api/buffer/upload', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://ai-town.example' }, body: JSON.stringify({ filename: 'clip.mp4', base64: Buffer.from('data').toString('base64') }) }), env);
    j = await res.json();
    assert.equal(j.ok, true); assert.equal(j.asset.id, 'asset-1');
    res = await worker.fetch(new Request('https://ai-town.example/api/buffer/upload', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://ai-town.example' }, body: JSON.stringify({ filename: 'clip.exe', base64: 'AAAA' }) }), env);
    assert.equal(res.status, 400);
  });
  await ta('worker /api/buffer/channels maps an upstream 401 to buffer_unauthorized and leaks nothing', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ errors: [{ message: 'Not authorized', extensions: { code: 'UNAUTHORIZED' } }] }), { status: 401 });
    const res = await worker.fetch(new Request('https://ai-town.example/api/buffer/channels'), { BUFFER_API_KEY: KEY, BUFFER_ORG_ID: 'org-1' });
    const j = await res.json();
    assert.equal(res.status, 502); assert.equal(j.error, 'buffer_unauthorized');
    assert.ok(!JSON.stringify(j).includes(KEY));
  });
} finally { globalThis.fetch = realFetch; }

// ── 5. real Buffer API (opt-in, read-only; never creates a post) ─────────────
if (process.env.BUFFER_LIVE === '1' && process.env.BUFFER_API_KEY) {
  console.log('REAL  Buffer live check enabled (read-only: status + channels + scheduled count).');
  await ta('REAL buffer: status, channels and scheduled count load with the real API key', async () => {
    const env = { BUFFER_API_KEY: process.env.BUFFER_API_KEY, ...(process.env.BUFFER_ORG_ID ? { BUFFER_ORG_ID: process.env.BUFFER_ORG_ID } : {}) };
    const res = await worker.fetch(new Request('https://ai-town.example/api/buffer/status'), env);
    const st = await res.json();
    assert.equal(st.configured, true, JSON.stringify(st));
    const ch = await (await worker.fetch(new Request('https://ai-town.example/api/buffer/channels'), env)).json();
    assert.equal(ch.ok, true, JSON.stringify(ch));
    console.log(`REAL  channels: ${(ch.channels || []).map(c => `${c.service}:${c.displayName}`).join(', ') || 'none'}`);
    const sc = await (await worker.fetch(new Request('https://ai-town.example/api/buffer/scheduled'), env)).json();
    assert.equal(sc.ok, true, JSON.stringify(sc));
    console.log(`REAL  scheduled per channel: ${JSON.stringify(sc.perChannel)}`);
  });
} else {
  console.log('SKIP  Real Buffer API tests (set BUFFER_LIVE=1 and BUFFER_API_KEY to enable; they never post).');
}

console.log(`\n════ Phase 4 tests (Stage 1): ${passed} passed, ${failed} failed (${passed + failed - 0} total; mocked Buffer) ════`);
if (failed) { console.log('FAILED:'); for (const f of failures) console.log('  - ' + f); process.exit(1); }
