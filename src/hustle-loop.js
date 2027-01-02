// Side Hustle Manager loop — the runtime that turns the Manager's next action
// into real work. Everything that touches the outside world is injected as
// `io` (search, clip, upload, createPost) so the loop itself stays pure and
// testable; the app wires those to the Worker routes.
//
//   stepHustle(state, io, now)  → { state, action, itemId, ok, done, error, note, clipBase64? }
//
// One call performs ONE Manager action (search, clip, caption, submit, post,
// retry). `runHustle` repeats it until the crew needs the user (approval) or
// the queue is empty.
import * as H from './hustle.js';

export const SCHEDULE_MODE = 'queue'; // Buffer: add to the channel's next free queue slot
export const MAX_STEPS_PER_RUN = 8;

function errText(err) {
  return String(err?.message || err || 'Unknown error').slice(0, 300);
}

async function call(fn, name, args) {
  if (typeof fn !== 'function') return { ok: false, error: `The app did not provide the ${name} step yet.` };
  try {
    const res = await fn(args);
    return res && typeof res === 'object' ? res : { ok: false, error: `The ${name} step returned nothing.` };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
}

// Remove the heavy base64 from the stored state (it lives in the clip store).
function withoutBytes(state) {
  return {
    ...state,
    items: (state.items || []).map((it) => {
      if (!it.clip || it.clip.base64 === undefined) return it;
      const clip = { ...it.clip };
      delete clip.base64;
      return { ...it, clip };
    }),
  };
}

function withClipSource(clip, item, startSec) {
  const c = clip && typeof clip === 'object' ? clip : {};
  return {
    mime: c.mime, bytes: Number(c.bytes), width: Number(c.width), height: Number(c.height),
    durationSec: Number(c.durationSec), hasAudio: c.hasAudio === true,
    base64: typeof c.base64 === 'string' ? c.base64 : '',
    filename: c.filename, sourceVideoId: item.candidate?.videoId, startSec,
  };
}

export async function stepHustle(state, io = {}, now = new Date()) {
  let s = H.normHustleState(state);
  const action = H.nextAction(s, now);
  const type = action.type;
  const itemId = action.itemId || null;
  const done = (extra) => ({ state: s, action: type, itemId, ok: true, ...extra });
  const stop = (error, extra = {}) => ({ state: s, action: type, itemId, ok: false, done: true, error, ...extra });

  // ── Researcher: ask for the next kind (video / audio / oncam / haram) and pick the
  //    first valid candidate from that source that has not been used yet.
  if (type === 'research') {
    const kind = H.nextKind(s);
    const started = H.startResearch(s, itemId, now);
    s = started.state;
    if (!started.ok) return stop(started.error);
    const item = H.findItem(s, itemId);
    const seen = [...(s.seenVideoIds || []), ...s.items.filter((x) => x.id !== item.id && x.candidate).map((x) => x.candidate.videoId)];
    const res = await call(io.search, 'search', { kind, exclude: seen.slice(-200), query: s.query });
    if (!res.ok) {
      const f = H.failResearch(s, itemId, res.error || res.message || 'The source search failed.', now);
      return { state: f.state, action: type, itemId, ok: false, error: f.error, retry: !f.exhausted };
    }
    const candidates = Array.isArray(res.candidates) ? res.candidates : [];
    let picked = null, reason = `No matching recording was found: ${H.KIND_LABEL[kind] || H.KIND_LABEL.video}.`;
    for (const c of candidates) {
      const chk = H.checkCandidate(c, seen);
      if (chk.ok) { picked = c; break; }
      reason = chk.errors.join(' ');
    }
    if (!picked) {
      const f = H.failResearch(s, itemId, reason, now);
      return { state: f.state, action: type, itemId, ok: false, error: f.error, retry: !f.exhausted };
    }
    const rec = H.recordCandidate(s, itemId, picked, now);
    if (!rec.ok) {
      const f = H.failResearch(s, itemId, rec.error, now);
      return { state: f.state, action: type, itemId, ok: false, error: f.error, retry: !f.exhausted };
    }
    return { state: rec.state, action: type, itemId, ok: true, note: `Found “${rec.candidate.title}” by ${rec.candidate.channelTitle}.` };
  }

  // ── Editor: ask the runner to download + cut the clip, then verify it
  if (type === 'edit') {
    const item = H.findItem(s, itemId);
    const cut = H.planCut(item?.candidate);
    if (!cut) {
      const f = H.failEdit(s, itemId, 'The source video is too short for a 30 s clip.', now);
      return { state: f.state, action: type, itemId, ok: false, error: f.error, retry: !f.exhausted };
    }
    const started = H.startEdit(s, itemId, cut, now);
    s = started.state;
    if (!started.ok) return stop(started.error);
    // Dispatch by source: YouTube keeps its optional clip.youtube tool; quran-karim.org
    // videos go to clip.video, haramain.info audio to clip.audio (gradient + factual
    // caption lines), Dailymotion to clip.dailymotion and Aloula to clip.aloula (the
    // Aloula window always starts at its segment boundary, so startSec is 0 there).
    const cand = item?.candidate || {};
    const source = cand.source || 'youtube';
    const pathArgs = { source, mediaPath: cand.mediaPath, startSec: source === 'aloula' ? 0 : started.edit.startSec, durationSec: started.edit.durationSec };
    const clipArgs = source === 'qurankarim'
      ? { ...pathArgs, kind: 'video' }
      : source === 'haramain'
        ? { ...pathArgs, kind: 'audio', lines: H.audioLines(cand) }
        : source === 'dailymotion'
          ? { ...pathArgs, kind: 'oncam' }
          : source === 'aloula'
            ? { ...pathArgs, kind: 'haram' }
            : { source: 'youtube', videoId: started.edit.videoId, startSec: started.edit.startSec, durationSec: started.edit.durationSec };
    const res = await call(io.clip, 'clip', clipArgs);
    if (!res.ok || !res.clip) {
      const f = H.failEdit(s, itemId, res.error || res.message || 'The clip job failed.', now);
      return { state: f.state, action: type, itemId, ok: false, error: f.error, retry: !f.exhausted };
    }
    const rec = H.recordClip(s, itemId, withClipSource(res.clip, item, started.edit.startSec), now);
    if (!rec.ok) {
      const f = H.failEdit(s, itemId, rec.error, now);
      return { state: f.state, action: type, itemId, ok: false, error: f.error, retry: !f.exhausted };
    }
    const base64 = rec.clip.base64;
    s = withoutBytes(rec.state);
    if (base64 && typeof io.saveClip === 'function') {
      try { await io.saveClip(itemId, base64, rec.clip.filename); } catch { /* clip store is best-effort; memory copy still returned */ }
    }
    return { state: s, action: type, itemId, ok: true, clipBase64: base64, note: `Clip ready (${rec.clip.durationSec}s, ${rec.clip.width}×${rec.clip.height}).` };
  }

  // ── Caption: draft from the candidate's own title/description
  if (type === 'caption') {
    const item = H.findItem(s, itemId);
    if (item?.error && !item.caption) return stop(item.error, { stuck: true });
    const draft = H.captionFromCandidate(item?.candidate || {});
    if (!draft.ok) {
      const noted = H.noteCaptionProblem(s, itemId, draft.error, now);
      return { state: noted.state, action: type, itemId, ok: false, done: true, error: draft.error, stuck: true };
    }
    const set = H.setCaption(s, itemId, draft.caption, now);
    s = set.state;
    if (!set.ok) return stop(set.error);
    return { state: s, action: type, itemId, ok: true, note: `Caption drafted (${draft.caption.reference || 'factual audio caption'}).` };
  }

  // ── Manager: everything passed → ask the user for their one approval
  if (type === 'submit_approval') {
    const sub = H.submitForApproval(s, itemId, now);
    s = sub.state;
    if (!sub.ok) return stop(sub.error);
    return { state: s, action: type, itemId, ok: true, done: true, note: 'Ready for your approval.' };
  }

  // ── Manager: clear failed Buffer posts so the Poster can retry those only
  if (type === 'retry_posts') {
    const r = H.retryFailedPosts(s, itemId, now);
    s = r.state;
    if (!r.ok) return stop(r.error);
    return { state: s, action: type, itemId, ok: true, note: 'Retrying the channels that failed.' };
  }

  // ── Poster: Buffer's 10 slots per channel are full → ask Buffer once every
  //    24 h whether a slot has freed up; when one is, the Poster fills it next.
  if (type === 'check_queue') {
    if (!H.queueRecheckDue(s, now)) {
      const a = H.nextAction(s, now);
      return { state: s, action: type, itemId, ok: true, done: true, note: a.detail || '' };
    }
    const res = await call(io.queueStatus, 'queueStatus', {});
    if (!res.ok) {
      const f = H.failQueueCheck(s, res.error || res.message || 'The Buffer queue check failed.', now);
      return { state: f.state, action: type, itemId, ok: false, done: true, error: f.error, retry: true, note: `Could not check Buffer’s queue: ${f.error} — trying again in 1 h.` };
    }
    const rec = H.recordQueueCheck(s, res, now);
    return { state: rec.state, action: type, itemId, ok: true, note: rec.note, free: rec.free };
  }

  // ── Poster: upload the clip once, then schedule one post per channel
  if (type === 'post') {
    const item = H.findItem(s, itemId);
    if (!item) return stop('Unknown item.');
    let assetId = item.assetId || null;
    if (!assetId) {
      let base64 = item.clip?.base64 || '';
      if (!base64 && typeof io.loadClip === 'function') {
        try { const stored = await io.loadClip(itemId); base64 = typeof stored === 'string' ? stored : (stored?.base64 || ''); } catch { base64 = ''; }
      }
      if (!base64) {
        return stop('The clip file is not available in this browser any more (a page reload clears it). Use “Re-make clip” — nothing has been posted yet.', { needsReedit: true });
      }
      const up = await call(io.upload, 'upload', { filename: item.clip.filename, base64 });
      if (!up.ok || !up.assetId) {
        // Upload failed: record the failure on every pending channel so the Manager can retry.
        const began0 = H.beginPosting(s, itemId, now);
        s = began0.state;
        const msg = up.error || up.message || 'Upload to Buffer failed.';
        for (const p of began0.pending || []) {
          s = H.recordPost(s, itemId, { platform: p.platform, channelId: p.channelId, status: 'failed', error: msg }, now).state;
        }
        return { state: s, action: type, itemId, ok: false, error: msg };
      }
      assetId = String(up.assetId);
      const rec = H.recordAsset(s, itemId, assetId, now);
      s = rec.state;
      if (!rec.ok) return stop(rec.error);
    }
    const began = H.beginPosting(s, itemId, now);
    s = began.state;
    if (!began.ok) return stop(began.error);
    const live = H.findItem(s, itemId);
    const text = live.caption.text;
    const results = [];
    for (const p of began.pending) {
      const r = await call(io.createPost, 'createPost', { platform: p.platform, channelId: p.channelId, assetId, text, mode: SCHEDULE_MODE });
      const ok = r.ok === true && r.post && r.post.id;
      // Buffer said the channel's 10 slots are full: this is not a failure — the
      // Manager waits 24 h and checks for a free slot before filling it.
      const limit = !ok && (r.code === 'buffer_scheduled_limit' || r.queueFull === true);
      if (limit) {
        s = H.recordChannelLimit(s, p.channelId, now).state;
        results.push({ platform: p.platform, ok: false, queueFull: true });
        continue;
      }
      const rec = H.recordPost(s, itemId, ok
        ? { platform: p.platform, channelId: p.channelId, postId: r.post.id, status: r.post.status || 'scheduled', dueAt: r.post.dueAt || null }
        : { platform: p.platform, channelId: p.channelId, status: 'failed', error: r.error || r.message || 'Buffer refused the post.' }, now);
      s = rec.state;
      results.push({ platform: p.platform, ok: !!ok });
      if (!rec.ok) { /* state kept the previous posts; record the reason and continue to other channels */ results[results.length - 1].error = rec.error; }
    }
    const after = H.findItem(s, itemId);
    const okCount = results.filter((x) => x.ok).length;
    const fullCount = results.filter((x) => x.queueFull).length;
    if (okCount === 0 && fullCount > 0) {
      return {
        state: s, action: type, itemId, ok: false, queueFull: true, retry: true, results,
        error: `Buffer’s queue is full (${H.SCHEDULED_CAP} scheduled posts per channel) — the crew will check again in 24 h and fill the next free slot.`,
        note: `Buffer queue full on ${fullCount} channel(s) — waiting for a free slot.`,
      };
    }
    return {
      state: s, action: type, itemId, ok: okCount > 0, results,
      error: okCount === began.pending.length ? null : results.filter((x) => !x.ok).map((x) => `${x.platform}: ${x.error || 'failed'}`).join('; '),
      note: `Scheduled on ${okCount}/${began.pending.length} channel(s)${after?.stage === 'posted' ? ' — done!' : ''}.`,
    };
  }

  // ── Needs the user, is waiting, or is blocked: nothing automated to do
  const notes = {
    await_approval: action.detail,
    idle: 'Queue is empty — add the next task.',
    wait: action.detail,
    blocked: action.detail,
  };
  const waiting = action.queueFull === true ? { queueFull: true, nextCheckAt: action.nextCheckAt || null } : {};
  return { state: s, action: type, itemId, ok: type !== 'blocked', done: true, note: notes[type] || action.detail || '', ...waiting };
}

// Repeat stepHustle until the crew stops for the user or the step budget runs out.
export async function runHustle(state, io = {}, opts = {}) {
  const maxSteps = Math.max(1, Math.min(MAX_STEPS_PER_RUN, Number(opts.maxSteps) || MAX_STEPS_PER_RUN));
  let s = H.normHustleState(state);
  const steps = [];
  for (let i = 0; i < maxSteps; i++) {
    const now = typeof opts.now === 'function' ? opts.now() : (opts.now || new Date());
    const r = await stepHustle(s, io, now);
    s = r.state;
    steps.push({ action: r.action, itemId: r.itemId, ok: r.ok, note: r.note || '', error: r.error || null });
    if (r.done || r.stuck || r.needsReedit) break;
    // Safety: if the same action on the same item fails, stop rather than spin.
    if (!r.ok && i > 0 && steps[i - 1].action === r.action && steps[i - 1].itemId === r.itemId && steps[i - 1].ok === r.ok) break;
  }
  return { state: s, steps };
}
