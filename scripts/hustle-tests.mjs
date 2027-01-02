// Side Hustle crew tests — Manager, Researcher, Editor, Poster (separate from the village).
//   node scripts/hustle-tests.mjs
// Pure checks + mocked HTTP only: no network, no real YouTube/Buffer calls.
import assert from 'node:assert/strict';
import * as H from '../src/hustle.js';
import * as Y from '../src/youtube.js';
import worker from '../src/worker.js';
import { stepHustle, runHustle } from '../src/hustle-loop.js';
import * as ClipJob from '../runner/clip.mjs';
import * as Host from '../src/runner-host.js';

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

t('queue: Buffer’s live count overrides our own records; a sent post frees its slot', () => {
  let { state, id } = toApproved();
  const other = H.addTask(state, {}); state = other.state;
  const many = Array.from({ length: 10 }, (_, i) => ({ platform: 'tiktok', channelId: 'ch-tt', postId: `old-${i}`, status: 'scheduled' }));
  const full = { ...state, items: state.items.map(x => x.id === other.item.id ? { ...x, posts: many } : x) };
  assert.equal(H.postingPlan(full, id).blocked.find(b => b.platform === 'tiktok').queueFull, true);
  // published ('sent') posts no longer hold a queue slot
  const sent = { ...full, items: full.items.map(x => x.id === other.item.id ? { ...x, posts: many.map(p => ({ ...p, status: 'sent' })) } : x) };
  assert.equal(H.scheduledCount(sent, 'ch-tt'), 0);
  assert.equal(H.postingPlan(sent, id).pending.some(p => p.platform === 'tiktok'), true);
  // Buffer says TikTok has 9/10 and Pinterest 4/10 → slots are free; Instagram is still full
  const checked = H.recordQueueCheck(full, { perChannel: { 'ch-tt': 9, 'ch-ig': 10, 'ch-pin': 4 }, cap: 10 }, new Date('2026-01-01T10:00:00Z'));
  assert.equal(checked.ok, true);
  assert.equal(H.channelScheduled(checked.state, 'ch-tt'), 9);
  assert.equal(H.channelScheduled(checked.state, 'ch-ig'), 10);
  assert.equal(H.channelScheduled(checked.state, 'ch-none'), 0); // live check ran: a channel not listed has nothing scheduled
  const plan = H.postingPlan(checked.state, id);
  assert.equal(plan.pending.some(p => p.platform === 'tiktok'), true);
  assert.equal(plan.pending.some(p => p.platform === 'pinterest'), true);
  assert.equal(plan.pending.some(p => p.platform === 'instagram'), false);
  assert.equal(plan.blocked.find(b => b.platform === 'instagram').queueFull, true);
  assert.deepEqual(checked.free, ['ch-tt', 'ch-pin']);
  assert.deepEqual(checked.full, ['ch-ig']);
  assert.match(checked.note, /free slot/i);
});

t('queue: a full queue is checked again only after 24 h; a failed check retries after 1 h', () => {
  const { state } = toApproved();
  assert.equal(H.queueRecheckDue(state, new Date('2026-01-01T10:00:00Z')), true); // never checked
  const checked = H.recordQueueCheck(state, { perChannel: { 'ch-tt': 10, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10 }, new Date('2026-01-01T10:00:00Z')).state;
  assert.equal(H.queueRecheckDue(checked, new Date('2026-01-02T09:59:59Z')), false);
  assert.equal(H.queueRecheckDue(checked, new Date('2026-01-02T10:00:00Z')), true);
  assert.equal(H.queueNextCheckAt(checked), '2026-01-02T10:00:00.000Z');
  const fail = H.failQueueCheck(checked, 'network down', new Date('2026-01-02T10:00:00Z'));
  assert.equal(fail.ok, false);
  assert.equal(H.queueRecheckDue(fail.state, new Date('2026-01-02T10:59:59Z')), false);
  assert.equal(H.queueRecheckDue(fail.state, new Date('2026-01-02T11:00:00Z')), true);
  assert.equal(H.queueNextCheckAt(fail.state), '2026-01-02T11:00:00.000Z');
  assert.equal(fail.state.bufferQueue.error, 'network down');
  // the saved state keeps the queue record; junk is dropped
  const round = H.normHustleState(JSON.parse(JSON.stringify(fail.state)));
  assert.equal(round.bufferQueue.error, 'network down');
  assert.equal(round.bufferQueue.perChannel['ch-tt'], 10);
  const junk = H.normHustleState({ bufferQueue: { checkedAt: 'nope', perChannel: { 'ch-x': 'many', '': 3 }, cap: -5 } });
  assert.equal(junk.bufferQueue.checkedAt, null);
  assert.deepEqual(junk.bufferQueue.perChannel, {});
  assert.equal(junk.bufferQueue.cap, 10);
});

t('queue: an approved clip waiting for a slot asks for a check when due, else waits with the next check time', () => {
  const { state, id } = toApproved();
  const fullQ = H.recordQueueCheck(state, { perChannel: { 'ch-tt': 10, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10 }, new Date('2026-01-01T10:00:00Z')).state;
  const w = H.nextAction(fullQ, new Date('2026-01-01T12:00:00Z'));
  assert.equal(w.type, 'wait');
  assert.equal(w.queueFull, true);
  assert.equal(w.itemId, id);
  assert.equal(w.nextCheckAt, '2026-01-02T10:00:00.000Z');
  assert.match(w.detail, /Next check/);
  const due = H.nextAction(fullQ, new Date('2026-01-02T10:00:01Z'));
  assert.equal(due.type, 'check_queue');
  assert.equal(due.itemId, id);
  // a full queue does not stop the crew from preparing the next clip
  const withNext = H.addTask(fullQ, { title: 'Next clip' }).state;
  assert.equal(H.nextAction(withNext, new Date('2026-01-01T12:00:00Z')).type, 'research');
  // ten of our own scheduled posts per channel (no live check yet) also trigger the check
  const localFull = { ...state, items: [{ ...state.items[0], stage: 'posting', posts: [] }, ...['ch-tt', 'ch-ig', 'ch-pin'].map(ch => ({ id: `x-${ch}`, taskId: 'SH-X', stage: 'posted', posts: Array.from({ length: 10 }, (_, i) => ({ platform: 'tiktok', channelId: ch, postId: `${ch}-${i}`, status: 'scheduled' })) }))] };
  const lf = H.nextAction(localFull, new Date('2026-01-01T10:00:00Z'));
  assert.equal(lf.type, 'check_queue');
  assert.equal(lf.queueFull, true);
  // once a slot is known to be free, the Poster can post again
  const freed = H.recordQueueCheck(fullQ, { perChannel: { 'ch-tt': 9, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10 }, new Date('2026-01-02T10:00:01Z')).state;
  const post = H.nextAction(freed, new Date('2026-01-02T10:00:01Z'));
  assert.equal(post.type, 'post');
  assert.deepEqual(post.platforms.map(p => p.platform), ['tiktok']);
  assert.equal(post.blocked.every(b => b.queueFull), true);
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


// ── Captions from the candidate's own title/description ─────────────────────
const REF = (title, description = '') => H.findSurahReference(`${title}\n${description}`);
t('caption: reads “Surah Ar-Rahman 55:1-13” as Ar-Rahman 55:1–13', () => {
  const r = REF('Surah Ar-Rahman 55:1-13 | Beautiful Recitation');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'Ar-Rahman 55:1–13');
  assert.equal(r.surah, 55); assert.equal(r.ayahFrom, 1); assert.equal(r.ayahTo, 13);
});
t('caption: reads a single ayah and other spellings', () => {
  assert.equal(REF('Surah Al-Baqarah 2:255 (Ayatul Kursi)').text, 'Al-Baqarah 2:255');
  assert.equal(REF('Surah Yasin 36:1-12').text, 'Ya-Sin 36:1–12');
  assert.equal(REF('Surah 36:1-12').text, 'Ya-Sin 36:1–12');
  assert.equal(REF('Al-Mulk 67:1 – 5').text, 'Al-Mulk 67:1–5');
  assert.equal(REF('Surah Ar-Rahman 55:1–13').text, 'Ar-Rahman 55:1–13');
});
t('caption: a named surah alone becomes the full surah range', () => {
  const r = REF('Surah Al-Mulk — full surah');
  assert.equal(r.ok, true, r.error);
  assert.equal(r.text, 'Al-Mulk 67:1–30');
});
t('caption: refuses to guess — no reference, timestamps, reciter names, conflicts, bad ranges', () => {
  for (const title of ['Relaxing Quran recitation', 'Beautiful Quran recitation 1:05', 'Recited by Abdul Rahman', 'Recited by Muhammad | Relaxing']) {
    assert.equal(REF(title).ok, false, title);
  }
  assert.equal(REF('Surah Al-Baqarah 55:1-13').ok, false); // name says 2, number says 55
  assert.equal(REF('Surah Ar-Rahman 55:1-99').ok, false); // Ar-Rahman has 78 ayahs
  assert.equal(REF('Surah Ar-Rahman 99:1-5').ok, false);
  assert.equal(REF('').ok, false);
});
t('caption: draft carries exact reference, attribution, link, no Arabic, passes the caption rules', () => {
  const r = H.captionFromCandidate({ ...CAND, title: 'Surah Ar-Rahman 55:1-13', description: '', channelTitle: 'Example Recitation' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.caption.reference, 'Ar-Rahman 55:1–13');
  assert.ok(r.caption.text.includes('Ar-Rahman 55:1–13'));
  assert.ok(r.caption.text.includes('Example Recitation'));
  assert.ok(r.caption.text.includes(CAND.url));
  assert.equal(/[\u0600-\u06FF]/.test(r.caption.text), false);
  assert.equal(H.checkCaption(r.caption).ok, true);
  assert.ok(r.caption.text.length <= H.CAPTION_MAX);
  assert.equal(H.captionFromCandidate({ ...CAND, title: 'Beautiful recitation', description: '' }).ok, false);
});
t('caption: planCut picks a 30–60 s whole-second cut inside the video', () => {
  assert.deepEqual(H.planCut({ durationSec: 35.4 }), { startSec: 0, durationSec: 35 });
  assert.deepEqual(H.planCut({ durationSec: 400 }), { startSec: 0, durationSec: 60 });
  assert.equal(H.planCut({ durationSec: 20 }), null);
});

// ── Manager loop with mocked io ─────────────────────────────────────────────
const cand2 = { ...CAND, title: 'Surah Ar-Rahman 55:1-13', description: 'Surah Ar-Rahman 55:1-13 recited beautifully.' };
const loopBase = () => H.setChannels(H.addTask(H.emptyHustleState(), { title: 'Loop clip' }).state, CHANNELS).state;
function mockIo(over = {}) {
  const calls = { search: 0, clip: 0, upload: 0, queue: 0, post: [], saves: [] };
  const store = new Map();
  const io = {
    calls,
    search: async () => ({ ok: true, candidates: [cand2] }),
    clip: async (a) => ({ ok: true, clip: { mime: 'video/mp4', bytes: 2_000_000, width: 720, height: 1280, durationSec: a.durationSec, hasAudio: true, base64: CLIP_BYTES2, filename: `clip-${a.videoId}.mp4` } }),
    saveClip: async (id, b64) => { calls.saves.push([id, b64.length]); store.set(id, b64); },
    loadClip: async (id) => store.get(id) || null,
    upload: async () => ({ ok: true, assetId: 'asset-1' }),
    createPost: async ({ platform, channelId }) => ({ ok: true, post: { id: `post-${platform}`, status: 'scheduled', dueAt: null, channelId } }),
    queueStatus: async () => ({ ok: true, perChannel: {}, cap: 10 }),
  };
  const wrapped = { ...io };
  for (const k of ['search', 'clip', 'upload']) {
    wrapped[k] = async (a) => { calls[k]++; return (over[k] || io[k])(a); };
  }
  if (over.createPost) wrapped.createPost = async (a) => { calls.post.push(a.platform); return over.createPost(a, calls.post.length); };
  else wrapped.createPost = async (a) => { calls.post.push(a.platform); return io.createPost(a); };
  if (over.queueStatus) wrapped.queueStatus = async (a) => { calls.queue++; return over.queueStatus(a, calls.queue); };
  else wrapped.queueStatus = async (a) => { calls.queue++; return io.queueStatus(a); };
  if (over.loadClip) wrapped.loadClip = over.loadClip;
  if (over.noStore) { wrapped.loadClip = async () => null; wrapped.saveClip = async () => {}; }
  return wrapped;
}
const CLIP_BYTES2 = Buffer.alloc(2_000_000, 2).toString('base64');

await ta('loop: research → edit → caption → approval request, then waits for the user', async () => {
  const io = mockIo();
  const r = await runHustle(loopBase(), io);
  const item = r.state.items[0];
  assert.equal(item.stage, 'awaiting_approval');
  assert.equal(item.candidate.videoId, cand2.videoId);
  assert.equal(item.caption.reference, 'Ar-Rahman 55:1–13');
  assert.equal(item.clip.base64, undefined); // bytes are never kept in stored state
  assert.equal(io.calls.search, 1); assert.equal(io.calls.clip, 1);
  assert.equal(io.calls.saves.length, 1);
  assert.equal(io.calls.upload + io.calls.post.length, 0);
  const again = await stepHustle(r.state, io);
  assert.equal(again.action, 'await_approval'); assert.equal(again.done, true);
  assert.equal(io.calls.clip, 1);
});
await ta('loop: after one approval the Poster uploads once and schedules all three channels', async () => {
  const io = mockIo();
  const r1 = await runHustle(loopBase(), io);
  const id = r1.state.items[0].id;
  const ap = H.decideApproval(r1.state, id, 'approved');
  assert.equal(ap.ok, true, ap.error);
  const r2 = await runHustle(ap.state, io);
  const item = r2.state.items[0];
  assert.equal(item.stage, 'posted');
  assert.equal(item.posts.length, 3);
  assert.deepEqual(item.posts.map((p) => p.platform).sort(), ['instagram', 'pinterest', 'tiktok']);
  assert.ok(item.posts.every((p) => p.status === 'scheduled' && p.postId));
  assert.equal(io.calls.upload, 1);
  assert.equal(io.calls.post.length, 3);
  assert.equal(item.assetId, 'asset-1');
});
await ta('loop: every Buffer post fails → failed, Manager retries and recovers without re-uploading', async () => {
  const io = mockIo({ createPost: (a, n) => (n <= 3 ? { ok: false, error: 'buffer_rate_limited' } : { ok: true, post: { id: `post-${a.platform}`, status: 'scheduled' } }) });
  const r1 = await runHustle(loopBase(), io);
  const id = r1.state.items[0].id;
  const ap = H.decideApproval(r1.state, id, 'approved');
  const r2 = await stepHustle(ap.state, io); // one posting attempt: all three channels fail
  assert.equal(r2.ok, false);
  assert.equal(r2.state.items[0].stage, 'failed');
  assert.equal(r2.state.items[0].posts.every((p) => p.status === 'failed'), true);
  const r3 = await runHustle(r2.state, io); // Manager retries the failed channels
  assert.equal(r3.state.items[0].stage, 'posted');
  assert.equal(io.calls.upload, 1); // asset reused
  assert.equal(io.calls.post.length, 6);
});
await ta('loop: a blocked Researcher search stops after the allowed attempts', async () => {
  const io = mockIo({ search: () => ({ ok: false, error: 'youtube_not_configured' }) });
  let s = loopBase();
  for (let i = 0; i < 3; i++) s = (await stepHustle(s, io)).state;
  const item = s.items[0];
  assert.equal(item.stage, 'failed');
  assert.match(item.error, /youtube_not_configured/);
  const r = await stepHustle(s, io);
  assert.equal(r.action, 'idle');
  assert.equal(io.calls.search, 3);
});
await ta('loop: a caption that cannot be drafted stops honestly and waits for a human caption', async () => {
  const io = mockIo({ search: async () => ({ ok: true, candidates: [{ ...CAND, title: 'Beautiful Quran recitation', description: '' }] }) });
  const r = await runHustle(loopBase(), io);
  const item = r.state.items[0];
  assert.equal(item.stage, 'clip_ready');
  assert.match(r.steps[r.steps.length - 1].error, /No surah\/ayah reference/);
  assert.ok(item.clip && !item.clip.base64);
  const again = await stepHustle(r.state, io);
  assert.equal(again.stuck, true); // does not spin
  // a human caption unlocks it
  const set = H.setCaption(r.state, item.id, CAPTION);
  assert.equal(set.ok, true, set.error);
  const r3 = await runHustle(set.state, io);
  assert.equal(r3.state.items[0].stage, 'awaiting_approval');
});
await ta('loop: after a reload (no clip bytes) posting asks for a re-edit instead of uploading nothing', async () => {
  const io = mockIo({ noStore: true });
  const r1 = await runHustle(loopBase(), io);
  const id = r1.state.items[0].id;
  const ap = H.decideApproval(r1.state, id, 'approved');
  const r2 = await stepHustle(ap.state, io); // loadClip returns null
  assert.equal(r2.ok, false); assert.equal(r2.needsReedit, true);
  assert.equal(r2.state.items[0].stage, 'approved');
  assert.equal(io.calls.upload, 0);
  const re = H.reopenForEdit(r2.state, id);
  assert.equal(re.ok, true, re.error);
  assert.equal(re.state.items[0].stage, 'candidate_ready');
  const r3 = await runHustle(re.state, io);
  assert.equal(r3.state.items[0].stage, 'awaiting_approval');
  assert.equal(io.calls.clip, 2);
});
await ta('loop: stored clip bytes (from the clip store) are used after a reload', async () => {
  const io0 = mockIo();
  const r0 = await runHustle(loopBase(), io0);
  const io = mockIo({ loadClip: async () => CLIP_BYTES2 });
  const r1 = r0;
  const ap = H.decideApproval(r1.state, r1.state.items[0].id, 'approved');
  const r2 = await runHustle(ap.state, io);
  assert.equal(r2.state.items[0].stage, 'posted');
  assert.equal(io.calls.upload, 1);
});
await ta('loop: the Manager never posts without the user’s approval', async () => {
  const io = mockIo();
  const r1 = await runHustle(loopBase(), io);
  for (let i = 0; i < 3; i++) await runHustle(r1.state, io);
  assert.equal(io.calls.upload, 0); assert.equal(io.calls.post.length, 0);
});

await ta('loop: a full Buffer queue is checked once, waits 24 h, then fills the freed slot', async () => {
  const io = mockIo();
  const r1 = await runHustle(loopBase(), io);
  const id = r1.state.items[0].id;
  const ap = H.decideApproval(r1.state, id, 'approved');
  const t0 = new Date('2026-01-01T10:00:00Z');
  // Yesterday's check found 10/10 on every channel, so the 24 h wait is over and a check is due.
  const full = { ...ap.state, bufferQueue: { checkedAt: '2025-12-31T10:00:00.000Z', failedAt: null, perChannel: { 'ch-tt': 10, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10, error: null } };
  // First check: Buffer still shows 10/10 on every channel → no post, wait for tomorrow.
  const ioFull = mockIo({ queueStatus: () => ({ ok: true, perChannel: { 'ch-tt': 10, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10 }) });
  const r2 = await runHustle(full, ioFull, { now: t0 });
  assert.equal(ioFull.calls.queue, 1);
  assert.equal(ioFull.calls.post.length, 0);
  assert.equal(ioFull.calls.upload, 0);
  assert.equal(r2.state.items[0].stage, 'approved');
  assert.equal(r2.state.bufferQueue.checkedAt, '2026-01-01T10:00:00.000Z');
  assert.match(r2.steps[0].note, /still full/i);
  // Within the 24 h: no Buffer call at all, just a wait note with the next check time.
  const ioWait = mockIo();
  const wait = await stepHustle(r2.state, ioWait, new Date('2026-01-01T23:59:00Z'));
  assert.equal(wait.action, 'wait');
  assert.equal(wait.queueFull, true);
  assert.equal(wait.done, true);
  assert.equal(ioWait.calls.queue, 0);
  assert.equal(wait.note, H.nextAction(r2.state, new Date('2026-01-01T23:59:00Z')).detail);
  // 24 h later: a slot has freed on TikTok (9/10) → the Poster fills it; the other channels are still full.
  const ioFree = mockIo({ loadClip: io.loadClip, queueStatus: () => ({ ok: true, perChannel: { 'ch-tt': 9, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10 }) });
  const r3 = await runHustle(r2.state, ioFree, { now: new Date('2026-01-02T10:00:01Z') });
  assert.equal(ioFree.calls.queue, 1);
  assert.equal(ioFree.calls.upload, 1);
  assert.deepEqual(ioFree.calls.post, ['tiktok']);
  const item3 = r3.state.items[0];
  assert.equal(item3.stage, 'posting'); // Instagram + Pinterest are still full
  assert.equal(item3.posts.length, 1);
  assert.equal(item3.posts[0].platform, 'tiktok');
  assert.equal(item3.posts[0].status, 'scheduled');
  assert.equal(r3.state.bufferQueue.perChannel['ch-tt'], 10);
  // No further Buffer call until the next 24 h window.
  const ioAgain = mockIo();
  const again = await stepHustle(r3.state, ioAgain, new Date('2026-01-03T09:00:00Z'));
  assert.equal(again.action, 'wait');
  assert.equal(ioAgain.calls.queue, 0);
  // Next day: free slots on Instagram and Pinterest → the rest is posted, no second upload, item done.
  const ioResume = mockIo({ loadClip: io.loadClip, queueStatus: () => ({ ok: true, perChannel: { 'ch-tt': 10, 'ch-ig': 8, 'ch-pin': 7 }, cap: 10 }) });
  const r4 = await runHustle(r3.state, ioResume, { now: new Date('2026-01-03T10:00:02Z') });
  assert.equal(ioResume.calls.queue, 1);
  assert.equal(ioResume.calls.upload, 0); // the Buffer asset id from the first post is reused
  assert.deepEqual(ioResume.calls.post.slice().sort(), ['instagram', 'pinterest']);
  assert.equal(r4.state.items[0].stage, 'posted');
  assert.equal(r4.state.items[0].posts.length, 3);
  assert.equal(r4.state.bufferQueue.perChannel['ch-ig'], 9);
  assert.equal(r4.state.bufferQueue.perChannel['ch-pin'], 8);
});

await ta('loop: Buffer 409 “scheduled limit” is a queue wait, not a failed post', async () => {
  const io = mockIo();
  const r1 = await runHustle(loopBase(), io);
  const ap = H.decideApproval(r1.state, r1.state.items[0].id, 'approved');
  const t0 = new Date('2026-01-01T10:00:00Z');
  // Our records think the channels are free, but Buffer refuses with the 10-slot limit.
  const ioLimit = mockIo({ loadClip: io.loadClip, createPost: () => ({ ok: false, error: 'This channel already has 10 scheduled posts (Buffer Free limit).', code: 'buffer_scheduled_limit' }) });
  const r2 = await runHustle(ap.state, ioLimit, { now: t0 });
  assert.equal(r2.state.items[0].stage, 'posting');
  assert.equal(r2.state.items[0].posts.length, 0); // nothing recorded as failed
  assert.equal(r2.state.items[0].attempts.post, 1);
  assert.equal(r2.state.bufferQueue.perChannel['ch-tt'], 10);
  assert.equal(r2.steps[0].action, 'post');
  assert.equal(r2.steps[0].ok, false);
  assert.match(r2.steps[0].error, /queue is full/i);
  assert.equal(r2.steps[r2.steps.length - 1].action, 'wait'); // then the 24 h wait starts
  assert.equal(r2.state.bufferQueue.checkedAt, '2026-01-01T10:00:00.000Z');
  // Within 24 h: waits, no Buffer call, not treated as a failure.
  const ioWait = mockIo();
  const wait = await stepHustle(r2.state, ioWait, new Date('2026-01-02T09:00:00Z'));
  assert.equal(wait.action, 'wait');
  assert.equal(wait.queueFull, true);
  assert.equal(ioWait.calls.queue, 0);
  // A day later Buffer has room again → posted into the free slot, no re-upload of the already-uploaded asset.
  const ioFree = mockIo({ loadClip: io.loadClip, queueStatus: () => ({ ok: true, perChannel: { 'ch-tt': 9, 'ch-ig': 9, 'ch-pin': 9 }, cap: 10 }) });
  const r3 = await runHustle(r2.state, ioFree, { now: new Date('2026-01-02T10:00:01Z') });
  assert.equal(ioFree.calls.queue, 1);
  assert.equal(ioFree.calls.upload, 0);
  assert.equal(ioFree.calls.post.length, 3);
  assert.equal(r3.state.items[0].stage, 'posted');
});

await ta('loop: a queue check that fails retries after an hour and is not treated as a post failure', async () => {
  const io = mockIo();
  const r1 = await runHustle(loopBase(), io);
  const ap = H.decideApproval(r1.state, r1.state.items[0].id, 'approved');
  const t0 = new Date('2026-01-01T10:00:00Z');
  const full = { ...ap.state, bufferQueue: { checkedAt: '2025-12-31T10:00:00.000Z', failedAt: null, perChannel: { 'ch-tt': 10, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10, error: null } };
  const ioErr = mockIo({ queueStatus: () => ({ ok: false, error: 'network_error' }) });
  const r2 = await runHustle(full, ioErr, { now: t0 });
  assert.equal(ioErr.calls.queue, 1);
  assert.equal(r2.steps[0].ok, false);
  assert.equal(r2.state.items[0].stage, 'approved');
  assert.equal(r2.state.bufferQueue.failedAt, '2026-01-01T10:00:00.000Z');
  assert.equal(r2.state.bufferQueue.error, 'network_error');
  // Not retried 20 s later — only after an hour.
  const ioEarly = mockIo();
  const early = await stepHustle(r2.state, ioEarly, new Date('2026-01-01T10:20:00Z'));
  assert.equal(early.action, 'wait');
  assert.equal(ioEarly.calls.queue, 0);
  const ioLater = mockIo({ queueStatus: () => ({ ok: true, perChannel: { 'ch-tt': 10, 'ch-ig': 10, 'ch-pin': 10 }, cap: 10 }) });
  const later = await stepHustle(r2.state, ioLater, new Date('2026-01-01T11:00:01Z'));
  assert.equal(later.action, 'check_queue');
  assert.equal(ioLater.calls.queue, 1);
  assert.equal(later.state.bufferQueue.failedAt, null);
  assert.equal(later.state.bufferQueue.error, null);
});

// ── Runner clip job (validation / manifest only; no download here) ──────────
t('clip job: validates video id, start and 30–60 s duration', () => {
  assert.deepEqual(ClipJob.validateClipArgs({ videoId: 'dQw4w9WgXcQ', startSec: 0, durationSec: 45 }), []);
  assert.ok(ClipJob.validateClipArgs({ videoId: 'not a url', startSec: 0, durationSec: 45 }).length);
  assert.ok(ClipJob.validateClipArgs({ videoId: 'dQw4w9WgXcQ', startSec: 0, durationSec: 20 }).length);
  assert.ok(ClipJob.validateClipArgs({ videoId: 'dQw4w9WgXcQ', startSec: 0, durationSec: 61 }).length);
  assert.ok(ClipJob.validateClipArgs({ videoId: 'dQw4w9WgXcQ', startSec: -1, durationSec: 45 }).length);
  assert.ok(ClipJob.validateClipArgs({ videoId: 'dQw4w9WgXcQ', startSec: 0, durationSec: 45, url: 'https://evil' }).length);
  assert.ok(ClipJob.validateClipArgs(null).length);
});
t('clip job: manifest fits the Worker host rules (clip prefix, runner-clip runtime, 720×1280, 12 MB)', () => {
  const m = ClipJob.clipManifest();
  assert.equal(m.id, 'clip.youtube');
  assert.equal(m.runtime, 'runner-clip');
  assert.equal(Host.HOST_TOOL_ID_RE.test(m.id), true);
  assert.ok(Host.HOST_RUNTIMES.includes(m.runtime));
  const clean = Host.sanitizeHostTool({ ...m, timeoutMs: 999999 });
  assert.ok(clean, 'manifest sanitized');
  assert.equal(clean.runtime, 'runner-clip');
  assert.ok(clean.timeoutMs <= Host.HOST_MAX_TIMEOUT_MS);
  assert.equal(clean.inputSchema.required.join(','), 'videoId,startSec,durationSec');
  assert.equal(ClipJob.CLIP_SPEC.width, 720); assert.equal(ClipJob.CLIP_SPEC.height, 1280);
  assert.equal(ClipJob.CLIP_SPEC.maxBytes, 12 * 1024 * 1024);
});
t('clip job: YOUTUBE_COOKIES accepts Netscape text or base64 and rejects junk (never logged)', () => {
  const nc = ClipJob.normalizeCookies;
  assert.equal(nc(''), ''); assert.equal(nc(undefined), ''); assert.equal(nc('hello world'), '');
  assert.equal(nc('a=b; c=d'), '', 'plain cookie header is not a Netscape file');
  const line = '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tsecret-value';
  const raw = nc(line);
  assert.ok(raw.startsWith('# Netscape HTTP Cookie File\n') && raw.includes('\tSID\tsecret-value'));
  const b64 = Buffer.from(line, 'utf8').toString('base64');
  assert.equal(nc(b64), raw, 'base64 form decodes to the same cookie file');
  assert.equal(nc(`"${b64}"`), raw, 'quotes are stripped');
  assert.equal(nc('# Netscape HTTP Cookie File\n' + line + '\n'), raw, 'already-normalised text unchanged');
  assert.ok(!JSON.stringify(ClipJob.clipManifest()).includes('secret-value'));
});

t('clip job: host keeps rejecting unknown ids and the reply cap covers a 12 MB clip', () => {
  assert.equal(Host.HOST_TOOL_ID_RE.test('clip.runscript'), true); // id shape only; the host's fixed catalogue decides
  assert.equal(Host.HOST_TOOL_ID_RE.test('shell.exec'), false);
  assert.ok(Host.MAX_HOST_RESPONSE_CHARS >= 16 * 1024 * 1024);
  assert.equal(Host.HOST_MAX_TIMEOUT_MS, 180000);
});

// ── summary ──────────────────────────────────────────────────────────────────
console.log(`\n${passed}/${passed + failed} Side Hustle crew checks passed.`);
if (failed) { console.log('Failures:'); for (const f of failures) console.log(' - ' + f); process.exitCode = 1; }
