// Side Hustle crew tests — Manager, Researcher, Editor, Poster (separate from the village).
//   node scripts/hustle-tests.mjs
// Pure checks + mocked HTTP only: no network, no real YouTube/Buffer calls.
import assert from 'node:assert/strict';
import * as H from '../src/hustle.js';
import * as Y from '../src/youtube.js';
import worker from '../src/worker.js';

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

const CAND = {
  videoId: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  title: 'Surah Ar-Rahman recitation', channelTitle: 'Example Recitation', channelId: 'UCexample',
  durationSec: 240, license: 'creativeCommon', attribution: 'Example Recitation — https://www.youtube.com/watch?v=dQw4w9WgXcQ (YouTube Creative Commons licence)',
};
const CLIP = { mime: 'video/mp4', bytes: 4_000_000, width: 1080, height: 1920, durationSec: 45, hasAudio: true, sourceVideoId: CAND.videoId, base64: Buffer.alloc(4_000_000, 1).toString('base64') };
const CAPTION = { text: 'Listen to Surah Ar-Rahman 55:1–13. A reminder for every heart. #Quran #Recitation', reference: 'Ar-Rahman 55:1–13', translation: '', translationSource: '', hashtags: '#Quran #Recitation' };
const CHANNELS = { instagram: 'ch-ig', tiktok: 'ch-tt', pinterest: 'ch-pin' };

function fresh() {
  let r = H.addTask(H.emptyHustleState(), { title: 'First clip' });
  assert.equal(r.ok, true);
  return { state: r.state, id: r.item.id };
}
function toClipReady() {
  let { state, id } = fresh();
  let r = H.startResearch(state, id); assert.equal(r.ok, true); state = r.state;
  r = H.recordCandidate(state, id, CAND); assert.equal(r.ok, true, r.error); state = r.state;
  r = H.startEdit(state, id, { startSec: 10, durationSec: 45 }); assert.equal(r.ok, true, r.error); state = r.state;
  r = H.recordClip(state, id, CLIP); assert.equal(r.ok, true, r.error); state = r.state;
  r = H.setChannels(state, CHANNELS); assert.equal(r.ok, true, r.error); state = r.state;
  r = H.setCaption(state, id, CAPTION); assert.equal(r.ok, true, r.error); state = r.state;
  return { state, id };
}
function toApproved() {
  let { state, id } = toClipReady();
  let r = H.submitForApproval(state, id); assert.equal(r.ok, true, r.error); state = r.state;
  r = H.decideApproval(state, id, 'approved'); assert.equal(r.ok, true, r.error); state = r.state;
  return { state, id };
}

// ── crew roster ──────────────────────────────────────────────────────────────
t('crew is a Manager plus three sub-agents, separate from the village', () => {
  assert.deepEqual(H.CREW.map(c => c.id), ['manager', 'researcher', 'editor', 'poster']);
  for (const c of H.CREW) { assert.ok(c.name && c.duty && c.may.length && c.mustNot.length, c.id); }
  assert.match(H.crewMember('poster').mustNot.join(' '), /unapproved/i);
  assert.match(H.crewMember('researcher').mustNot.join(' '), /Creative Commons/);
  assert.equal(H.crewMember('nobody'), null);
  // The module has no link to the village store or town state.
  assert.equal(H.emptyHustleState().items.length, 0);
  assert.equal('townName' in H.emptyHustleState(), false);
});

// ── Manager queue ────────────────────────────────────────────────────────────
t('Manager queues tasks with daily task ids and picks research first', () => {
  const { state, id } = fresh();
  const item = H.findItem(state, id);
  assert.match(item.taskId, /^SH-\d{8}-01$/);
  assert.equal(item.stage, 'queued');
  const act = H.nextAction(state);
  assert.equal(act.type, 'research'); assert.equal(act.itemId, id);
  const r2 = H.addTask(state, {});
  assert.equal(r2.ok, true);
  assert.match(r2.item.taskId, /-02$/);
  assert.equal(H.nextAction(r2.state).itemId, id); // first queued item stays first
});

t('queue is capped', () => {
  let st = H.emptyHustleState();
  for (let i = 0; i < H.MAX_ITEMS; i++) { const r = H.addTask(st, {}); assert.equal(r.ok, true); st = r.state; }
  const r = H.addTask(st, {});
  assert.equal(r.ok, false);
});

// ── Researcher ───────────────────────────────────────────────────────────────
t('Researcher only starts queued items and increments attempts', () => {
  let { state, id } = fresh();
  assert.equal(H.startResearch(state, 'nope').ok, false);
  let r = H.startResearch(state, id); assert.equal(r.ok, true); state = r.state;
  assert.equal(H.findItem(state, id).stage, 'researching');
  assert.equal(H.nextAction(state).type, 'wait');
  assert.equal(H.startResearch(state, id).ok, false); // already researching
});

t('Researcher rejects non-Creative-Commons, malformed, short and duplicate candidates', () => {
  let { state, id } = fresh();
  state = H.startResearch(state, id).state;
  for (const [label, patch] of [
    ['standard licence', { license: 'youtube' }],
    ['missing licence', { license: '' }],
    ['bad id', { videoId: 'short', url: 'https://www.youtube.com/watch?v=short' }],
    ['wrong url', { url: 'https://youtu.be/dQw4w9WgXcQ' }],
    ['under 30s', { durationSec: 29 }],
    ['no title', { title: '' }],
    ['no channel', { channelTitle: '' }],
    ['no attribution', { attribution: '' }],
  ]) {
    const r = H.recordCandidate(state, id, { ...CAND, ...patch });
    assert.equal(r.ok, false, label);
    assert.equal(H.findItem(r.state, id).stage, 'researching', label);
  }
  // duplicate of an already-seen video on a second item
  let s = H.recordCandidate(state, id, CAND); assert.equal(s.ok, true, s.error); state = s.state;
  assert.ok(state.seenVideoIds.includes(CAND.videoId));
  const b = H.addTask(state, {}); state = H.startResearch(b.state, b.item.id).state;
  const dup = H.recordCandidate(state, b.item.id, CAND);
  assert.equal(dup.ok, false); assert.match(dup.error, /already/);
});

t('Researcher moves a valid candidate forward and the Manager asks the Editor next', () => {
  let { state, id } = fresh();
  state = H.startResearch(state, id).state;
  const r = H.recordCandidate(state, id, CAND); assert.equal(r.ok, true, r.error); state = r.state;
  assert.equal(H.findItem(state, id).stage, 'candidate_ready');
  assert.equal(H.findItem(state, id).candidate.license, 'creativeCommon');
  assert.equal(H.nextAction(state).type, 'edit');
});

t('failed research goes back to the queue, then stops after the attempt limit', () => {
  let { state, id } = fresh();
  for (let i = 1; i <= 3; i++) {
    const s = H.startResearch(state, id); assert.equal(s.ok, true); state = s.state;
    const f = H.failResearch(state, id, 'yt-dlp blocked'); state = f.state;
    assert.equal(f.exhausted, i === 3);
    assert.equal(H.findItem(state, id).stage, i === 3 ? 'failed' : 'queued');
  }
  assert.equal(H.startResearch(state, id).ok, false);
});

// ── Editor ───────────────────────────────────────────────────────────────────
t('Editor requires a candidate-ready item and a legal 30–60 s window', () => {
  let { state, id } = fresh();
  assert.equal(H.startEdit(state, id, { startSec: 0, durationSec: 45 }).ok, false); // queued
  state = H.startResearch(state, id).state;
  state = H.recordCandidate(state, id, CAND).state;
  for (const [label, args] of [
    ['29s', { startSec: 0, durationSec: 29 }], ['61s', { startSec: 0, durationSec: 61 }],
    ['fractional start', { startSec: 1.5, durationSec: 45 }], ['negative start', { startSec: -1, durationSec: 40 }],
    ['runs past end', { startSec: 200, durationSec: 45 }],
  ]) {
    const r = H.startEdit(state, id, args);
    assert.equal(r.ok, false, label); state = r.state; // state unchanged
  }
  const ok = H.startEdit(state, id, { startSec: 10, durationSec: 60 });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(H.findItem(ok.state, id).stage, 'editing');
  assert.deepEqual(ok.edit, { startSec: 10, durationSec: 60, videoId: CAND.videoId });
});

t('Editor rejects bad clips: wrong ratio, wrong length, oversized, silent, wrong source, bad bytes', () => {
  let { state, id } = fresh();
  state = H.startResearch(state, id).state;
  state = H.recordCandidate(state, id, CAND).state;
  state = H.startEdit(state, id, { startSec: 10, durationSec: 45 }).state;
  const cases = [
    ['ratio 16:9', { width: 1920, height: 1080 }], ['29s', { durationSec: 29 }], ['61s', { durationSec: 61 }],
    ['no audio', { hasAudio: false }], ['over 100MB', { bytes: 100 * 1024 * 1024 + 1, base64: Buffer.alloc(100 * 1024 * 1024 + 1, 1).toString('base64') }],
    ['wrong source', { sourceVideoId: 'AAAAAAAAAAA' }], ['not mp4', { mime: 'video/webm' }],
    ['bytes mismatch', { bytes: 1234 }],
  ];
  for (const [label, patch] of cases) {
    const r = H.recordClip(state, id, { ...CLIP, ...patch });
    assert.equal(r.ok, false, label);
    assert.equal(H.findItem(r.state, id).stage, 'editing', label);
  }
  const good = H.recordClip(state, id, CLIP);
  assert.equal(good.ok, true, good.error);
  assert.equal(H.findItem(good.state, id).stage, 'clip_ready');
});

t('failed edits return to candidate_ready and stop after three attempts', () => {
  let { state, id } = fresh();
  state = H.startResearch(state, id).state;
  state = H.recordCandidate(state, id, CAND).state;
  for (let i = 1; i <= 3; i++) {
    state = H.startEdit(state, id, { startSec: 0, durationSec: 30 }).state;
    const f = H.failEdit(state, id, 'download blocked'); state = f.state;
    assert.equal(f.exhausted, i === 3);
    assert.equal(H.findItem(state, id).stage, i === 3 ? 'failed' : 'candidate_ready');
  }
});

// ── captions ─────────────────────────────────────────────────────────────────
t('caption rules: real surah/ayah reference, no Arabic, named translation source, fits all channels', () => {
  assert.equal(H.checkCaption(CAPTION).ok, true);
  const cases = [
    ['no reference', { ...CAPTION, reference: '' }],
    ['wrong surah name', { ...CAPTION, reference: 'Al-Baqarah 55:1–13', text: 'Surah Al-Baqarah 55:1–13 reminder' }],
    ['surah out of range', { ...CAPTION, reference: 'Ar-Rahman 115:1–13', text: 'Ar-Rahman 115:1–13' }],
    ['ayah out of range', { ...CAPTION, reference: 'Ar-Rahman 55:1–79', text: 'Ar-Rahman 55:1–79' }],
    ['ayah reversed', { ...CAPTION, reference: 'Ar-Rahman 55:13–1', text: 'Ar-Rahman 55:13–1' }],
    ['reference missing from text', { ...CAPTION, reference: 'Al-Ikhlas 112:1', text: 'A short reminder for every heart.' }],
    ['Arabic script in text', { ...CAPTION, text: 'بِسْمِ اللَّهِ Surah Ar-Rahman 55:1–13 reminder' }],
    ['too long', { ...CAPTION, text: ('Ar-Rahman 55:1–13 ' + 'x'.repeat(520)) }],
    ['translation without source', { ...CAPTION, translation: 'The Most Merciful', translationSource: '' }],
    ['translation not in text', { ...CAPTION, translation: 'The Most Merciful', translationSource: 'Saheeh International' }],
    ['too many hashtags', { ...CAPTION, hashtags: '#a #b #c #d #e #f' }],
  ];
  for (const [label, cap] of cases) assert.equal(H.checkCaption(cap).ok, false, label);
  const withTranslation = { text: 'Surah Ar-Rahman 55:1–13 — “The Most Merciful”. #Quran', reference: 'Ar-Rahman 55:1–13', translation: 'The Most Merciful', translationSource: 'Saheeh International', hashtags: '#Quran' };
  assert.equal(H.checkCaption(withTranslation).ok, true, H.checkCaption(withTranslation).errors.join(' '));
  assert.equal(H.checkCaption({ ...withTranslation, translation: 'الرحمن' }).ok, false);
});

t('caption can be set only on a clip-ready item, and editing the caption resets approval', () => {
  let { state, id } = toClipReady();
  assert.equal(H.findItem(state, id).caption.reference, 'Ar-Rahman 55:1–13');
  let s = H.submitForApproval(state, id).state;
  s = H.setCaption(s, id, { ...CAPTION, text: 'Surah Ar-Rahman 55:1–13 — take a moment to listen. #Quran' }).state;
  assert.equal(H.findItem(s, id).stage, 'clip_ready');
  assert.equal(H.findItem(s, id).approval.status, 'requested'); // must be re-submitted
});

// ── checks + approval gate ───────────────────────────────────────────────────
t('checks fail without channels, and approval is refused until everything passes', () => {
  let { state, id } = fresh();
  state = H.startResearch(state, id).state;
  state = H.recordCandidate(state, id, CAND).state;
  state = H.startEdit(state, id, { startSec: 0, durationSec: 45 }).state;
  state = H.recordClip(state, id, CLIP).state;
  state = H.setCaption(state, id, CAPTION).state;
  const chk = H.clipChecks(H.findItem(state, id));
  assert.equal(chk.passed, false);
  assert.match(chk.failed.join(' '), /channels/i);
  assert.equal(H.submitForApproval(state, id).ok, false);
  state = H.setChannels(state, CHANNELS).state;
  assert.equal(H.clipChecks(H.findItem(state, id)).passed, true);
});

t('approval flow: submit → awaiting → user approves once → approved; skip is refused', () => {
  let { state, id } = toClipReady();
  assert.equal(H.decideApproval(state, id, 'approved').ok, false); // not requested yet
  state = H.submitForApproval(state, id).state;
  assert.equal(H.findItem(state, id).stage, 'awaiting_approval');
  assert.equal(H.nextAction(state).type, 'await_approval');
  assert.equal(H.decideApproval(state, id, 'maybe').ok, false);
  const ok = H.decideApproval(state, id, 'approved', '', 'user');
  assert.equal(ok.ok, true, ok.error);
  const item = H.findItem(ok.state, id);
  assert.equal(item.stage, 'approved');
  assert.equal(item.approval.status, 'approved');
  assert.equal(item.approval.by, 'user');
  assert.equal(H.decideApproval(ok.state, id, 'approved').ok, false); // cannot double-approve
});

t('rejection is terminal and cannot be posted', () => {
  let { state, id } = toClipReady();
  state = H.submitForApproval(state, id).state;
  const r = H.decideApproval(state, id, 'rejected', 'wrong reciter');
  assert.equal(r.ok, true);
  assert.equal(H.findItem(r.state, id).stage, 'rejected');
  assert.equal(H.postingPlan(r.state, id).ok, false);
  assert.equal(H.beginPosting(r.state, id).ok, false);
});

// ── Poster ───────────────────────────────────────────────────────────────────
t('Poster refuses items that are not approved', () => {
  let { state, id } = toClipReady();
  assert.equal(H.beginPosting(state, id).ok, false); // clip_ready, not approved
  assert.equal(H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'x' }).ok, false);
});

t('Poster full run: 3 platforms scheduled with Buffer ids → posted', () => {
  let { state, id } = toApproved();
  assert.equal(H.nextAction(state).type, 'post');
  let r = H.beginPosting(state, id); assert.equal(r.ok, true, r.error); state = r.state;
  assert.equal(r.pending.length, 3);
  assert.equal(H.findItem(state, id).stage, 'posting');
  r = H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'bp-1', status: 'scheduled' }); assert.equal(r.ok, true, r.error); state = r.state;
  assert.equal(H.findItem(state, id).stage, 'posting');
  assert.equal(H.nextAction(state).itemId, id); // Manager keeps posting the rest
  r = H.recordPost(state, id, { platform: 'instagram', channelId: 'ch-ig', postId: 'bp-2', status: 'scheduled' }); state = r.state;
  r = H.recordPost(state, id, { platform: 'pinterest', channelId: 'ch-pin', postId: 'bp-3', status: 'scheduled' }); state = r.state;
  const item = H.findItem(state, id);
  assert.equal(item.stage, 'posted');
  assert.equal(item.posts.length, 3);
  assert.equal(H.postingPlan(state, id).pending.length, 0);
});

t('Poster refuses wrong channel, duplicate platform, and missing post id', () => {
  let { state, id } = toApproved();
  state = H.beginPosting(state, id).state;
  assert.equal(H.recordPost(state, id, { platform: 'tiktok', channelId: 'other', postId: 'x' }).ok, false);
  assert.equal(H.recordPost(state, id, { platform: 'facebook', channelId: 'ch-tt', postId: 'x' }).ok, false);
  assert.equal(H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', status: 'scheduled' }).ok, false);
  state = H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'bp-1' }).state;
  assert.equal(H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'bp-9' }).ok, false);
  assert.equal(H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'bp-9', status: 'failed' }).ok, false);
});

t('Buffer Free cap: the 10th scheduled post per channel blocks the 11th', () => {
  let { state, id } = toApproved();
  state = H.beginPosting(state, id).state;
  // add 10 scheduled posts on ch-tt from another item's record
  const other = H.addTask(state, {}); state = other.state;
  const base = { ...state, items: state.items.map(x => x.id === other.item.id ? { ...x, posts: [{ platform: 'tiktok', channelId: 'ch-tt', postId: 'old', status: 'scheduled' }] } : x) };
  assert.equal(H.scheduledCount(base, 'ch-tt'), 1);
  const many = Array.from({ length: 10 }, (_, i) => ({ platform: 'tiktok', channelId: 'ch-tt', postId: `old-${i}`, status: 'scheduled' }));
  const full = { ...base, items: base.items.map(x => x.id === other.item.id ? { ...x, posts: many } : x) };
  assert.equal(H.scheduledCount(full, 'ch-tt'), 10);
  const plan = H.postingPlan(full, id);
  assert.equal(plan.pending.some(p => p.platform === 'tiktok'), false);
  assert.match(plan.blocked.find(b => b.platform === 'tiktok').error, /10 scheduled/);
  const r = H.recordPost(full, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'bp-new' });
  assert.equal(r.ok, false); assert.match(r.error, /10 scheduled/);
  // instagram and pinterest still allowed
  assert.equal(plan.pending.some(p => p.platform === 'instagram'), true);
  assert.equal(plan.pending.some(p => p.platform === 'pinterest'), true);
});

t('posting failure: all channels fail → failed; Manager retries and can recover', () => {
  let { state, id } = toApproved();
  state = H.beginPosting(state, id).state;
  for (const [p, ch] of [['tiktok', 'ch-tt'], ['instagram', 'ch-ig'], ['pinterest', 'ch-pin']]) {
    state = H.recordPost(state, id, { platform: p, channelId: ch, status: 'failed', error: 'Buffer refused' }).state;
  }
  assert.equal(H.findItem(state, id).stage, 'failed');
  assert.equal(H.nextAction(state).type, 'retry_posts');
  const r = H.retryFailedPosts(state, id); assert.equal(r.ok, true, r.error); state = r.state;
  assert.equal(H.findItem(state, id).stage, 'approved');
  assert.equal(H.findItem(state, id).posts.filter(p => p.status === 'failed').length, 0);
  // retry again: partial success keeps item alive and only missing platforms remain
  state = H.beginPosting(state, id).state;
  state = H.recordPost(state, id, { platform: 'tiktok', channelId: 'ch-tt', postId: 'bp-1' }).state;
  const plan = H.postingPlan(state, id);
  assert.deepEqual(plan.pending.map(p => p.platform).sort(), ['instagram', 'pinterest']);
});

// ── Manager reporting / normalisation ────────────────────────────────────────
t('crewStatus and managerReport describe what every agent is doing', () => {
  let { state, id } = toClipReady();
  const cs = H.crewStatus(state);
  assert.equal(cs.manager.counts.waiting, 0);
  assert.equal(cs.editor.state, 'idle');
  assert.equal(cs.manager.current.type, 'submit_approval');
  state = H.submitForApproval(state, id).state;
  assert.equal(H.crewStatus(state).manager.counts.waiting, 1);
  const rep = H.managerReport(state);
  assert.equal(rep.awaitingApproval, 1);
  assert.match(rep.summary, /awaiting approval/);
  assert.equal(rep.at.startsWith('20'), true);
});

t('normHustleState keeps valid data and drops junk', () => {
  const { state } = toClipReady();
  const round = H.normHustleState(JSON.parse(JSON.stringify(state)));
  assert.equal(round.items.length, 1);
  assert.equal(round.items[0].stage, 'clip_ready');
  assert.deepEqual(round.channels, CHANNELS);
  const junk = H.normHustleState({ items: [{ id: 'x', stage: 'not-a-stage' }, null, { id: 'y', stage: 'queued', posts: [{ platform: 'facebook', status: 'x' }] }], channels: { tiktok: 5 }, seenVideoIds: ['bad', CAND.videoId] });
  assert.equal(junk.items.length, 1);
  assert.equal(junk.items[0].posts.length, 0);
  assert.equal(junk.channels.tiktok, null);
  assert.deepEqual(junk.seenVideoIds, [CAND.videoId]);
  assert.equal(H.normHustleState(null).items.length, 0);
});

// ── YouTube client (mocked) ──────────────────────────────────────────────────
t('YouTube helpers parse ISO durations and only accept truly Creative-Commons public videos', () => {
  assert.equal(Y.parseIsoDuration('PT4M13S'), 253);
  assert.equal(Y.parseIsoDuration('PT1H2M3S'), 3723);
  assert.equal(Y.parseIsoDuration('PT45S'), 45);
  assert.equal(Y.parseIsoDuration('garbage'), 0);
  assert.equal(Y.isReusable({ license: 'creativeCommon', privacyStatus: 'public', embeddable: true, durationSec: 200 }), true);
  assert.equal(Y.isReusable({ license: 'youtube', privacyStatus: 'public', embeddable: true, durationSec: 200 }), false);
  assert.equal(Y.isReusable({ license: 'creativeCommon', privacyStatus: 'private', embeddable: true, durationSec: 200 }), false);
  assert.equal(Y.isReusable({ license: 'creativeCommon', privacyStatus: 'public', embeddable: false, durationSec: 200 }), false);
  assert.equal(Y.isReusable({ license: 'creativeCommon', privacyStatus: 'public', embeddable: true, durationSec: 0 }), false);
});

const YT_ENV = { YOUTUBE_API_KEY: 'AIzaTESTKEY_0123456789abcdef' };
function mockYtFetch(calls) {
  return async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + '?' + [...u.searchParams.keys()].filter(k => k !== 'key').join('&'));
    if (u.pathname.endsWith('/search')) {
      return new Response(JSON.stringify({ items: [
        { id: { videoId: 'AAAAAAAAAAA' }, snippet: { title: 'CC recitation', channelTitle: 'CC Channel', channelId: 'UC1', publishedAt: '2026-01-01T00:00:00Z', description: '' } },
        { id: { videoId: 'BBBBBBBBBBB' }, snippet: { title: 'Standard recitation', channelTitle: 'Std Channel', channelId: 'UC2', publishedAt: '2026-01-02T00:00:00Z', description: '' } },
        { id: { videoId: 'CCCCCCCCCCC' }, snippet: { title: 'Short CC', channelTitle: 'CC Channel', channelId: 'UC1', publishedAt: '2026-01-03T00:00:00Z', description: '' } },
      ] }), { status: 200 });
    }
    if (u.pathname.endsWith('/videos')) {
      return new Response(JSON.stringify({ items: [
        { id: 'AAAAAAAAAAA', status: { license: 'creativeCommon', privacyStatus: 'public', embeddable: true }, contentDetails: { duration: 'PT4M13S' }, snippet: { title: 'CC recitation', channelTitle: 'CC Channel', channelId: 'UC1' } },
        { id: 'BBBBBBBBBBB', status: { license: 'youtube', privacyStatus: 'public', embeddable: true }, contentDetails: { duration: 'PT5M0S' }, snippet: { title: 'Standard recitation', channelTitle: 'Std Channel', channelId: 'UC2' } },
        { id: 'CCCCCCCCCCC', status: { license: 'creativeCommon', privacyStatus: 'public', embeddable: true }, contentDetails: { duration: 'PT20S' }, snippet: { title: 'Short CC', channelTitle: 'CC Channel', channelId: 'UC1' } },
      ] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
}

await ta('Researcher search: asks YouTube for Creative Commons, re-checks licence, filters short videos', async () => {
  const calls = [];
  const r = await Y.searchReusableRecitations(YT_ENV, { query: '  ar rahman   recitation ' }, mockYtFetch(calls));
  assert.equal(calls[0].includes('videoLicense'), true);
  assert.equal(calls[0].includes('type'), true);
  assert.equal(r.query, 'ar rahman recitation');
  assert.equal(r.candidates.length, 1);
  const c = r.candidates[0];
  assert.equal(c.videoId, 'AAAAAAAAAAA');
  assert.equal(c.license, 'creativeCommon');
  assert.equal(c.durationSec, 253);
  assert.equal(c.url, 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  assert.match(c.attribution, /CC Channel/);
  assert.match(c.attribution, /AAAAAAAAAAA/);
  // follows the crew's own candidate check
  assert.equal(H.checkCandidate(c, []).ok, true, H.checkCandidate(c, []).errors.join(' '));
  // the key is sent to YouTube only, never returned in the result
  assert.equal(JSON.stringify(r).includes(YT_ENV.YOUTUBE_API_KEY), false);
});

await ta('Researcher search without a key fails with a clear, honest error', async () => {
  await assert.rejects(() => Y.searchReusableRecitations({}, { query: 'quran' }), (e) => e.code === 'youtube_not_configured' && /YOUTUBE_API_KEY/.test(e.message));
  await assert.rejects(() => Y.searchReusableRecitations({ YOUTUBE_API_KEY: 'short' }, { query: 'quran' }), (e) => e.code === 'youtube_not_configured');
});

await ta('Researcher search maps quota and forbidden errors without leaking the key', async () => {
  const quota = async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 });
  await assert.rejects(() => Y.searchReusableRecitations(YT_ENV, { query: 'q' }, quota), (e) => e.code === 'youtube_quota_exceeded' && !e.message.includes(YT_ENV.YOUTUBE_API_KEY));
  const forbidden = async () => new Response(JSON.stringify({ error: { errors: [{ reason: 'keyInvalid' }] } }), { status: 403 });
  await assert.rejects(() => Y.searchReusableRecitations(YT_ENV, { query: 'q' }, forbidden), (e) => e.code === 'youtube_forbidden' && !e.message.includes(YT_ENV.YOUTUBE_API_KEY));
});

// ── Worker routes (mocked YouTube) ───────────────────────────────────────────
await ta('Worker: /api/youtube/status reports whether the key is configured', async () => {
  const r1 = await worker.fetch(new Request('https://x.test/api/youtube/status'), {});
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.configured, false);
  const r2 = await worker.fetch(new Request('https://x.test/api/youtube/status'), YT_ENV);
  const j2 = await r2.json();
  assert.equal(j2.configured, true);
});

await ta('Worker: /api/youtube/search returns 503 with guidance before the key is added', async () => {
  const res = await worker.fetch(new Request('https://x.test/api/youtube/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'quran' }) }), {});
  assert.equal(res.status, 503);
  const j = await res.json();
  assert.equal(j.error, 'youtube_not_configured');
  assert.match(j.message, /YOUTUBE_API_KEY/);
});

await ta('Worker: /api/youtube/search returns verified candidates, rejects cross-origin', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mockYtFetch(calls);
  try {
    const xo = await worker.fetch(new Request('https://x.test/api/youtube/search', { method: 'POST', headers: { Origin: 'https://evil.test', 'Content-Type': 'application/json' }, body: '{"query":"q"}' }), YT_ENV);
    assert.equal(xo.status, 403);
    const res = await worker.fetch(new Request('https://x.test/api/youtube/search', { method: 'POST', headers: { Origin: 'https://x.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'quran' }) }), YT_ENV);
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.equal(j.candidates.length, 1);
    assert.equal(j.candidates[0].videoId, 'AAAAAAAAAAA');
    assert.equal(JSON.stringify(j).includes(YT_ENV.YOUTUBE_API_KEY), false);
  } finally { globalThis.fetch = realFetch; }
});

// ── summary ──────────────────────────────────────────────────────────────────
console.log(`\n${passed}/${passed + failed} Side Hustle crew checks passed.`);
if (failed) { console.log('Failures:'); for (const f of failures) console.log(' - ' + f); process.exitCode = 1; }
