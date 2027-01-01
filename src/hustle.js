// ── Side Hustle crew (separate from the Pixelton village) ────────────────────
// Manager + three sub-agents that run the Islamic content pipeline end to end:
//   Researcher → finds Creative-Commons Qur'an recitation videos
//   Editor     → cuts a 30–60 s vertical 9:16 clip from the chosen video
//   Poster     → schedules the clip on TikTok, Instagram and Pinterest via Buffer
//   Manager    → owns the queue, decides the next step, checks the gates, reports
//
// This module is PURE: no network, no storage, no timers. The caller performs
// the side effects (YouTube search, runner download/clip, Buffer upload/post)
// and feeds the results back through these functions, which enforce the gates:
//   · only videos whose YouTube licence is Creative Commons may enter the queue
//   · a clip must be 30–60 s, 9:16, contain audio, and fit Buffer's upload limit
//   · a caption needs a real surah/ayah reference, no Arabic script, and a named
//     translation source whenever a translation is included
//   · the user approves each clip once; only then may the Poster post it
//   · never more than 10 scheduled posts per channel (Buffer Free)
// Nothing here invents recitation, reciters, references or translations.
import { SURAH_NAMES, SURAH_COUNTS } from './channel.js';

export const PLATFORMS = ['instagram', 'tiktok', 'pinterest'];
export const PLATFORM_LABEL = { instagram: 'Instagram', tiktok: 'TikTok', pinterest: 'Pinterest' };
export const SCHEDULED_CAP = 10; // Buffer Free: scheduled posts per channel
export const QUEUE_RECHECK_MS = 24 * 60 * 60 * 1000; // all 10 slots full → look for a free slot again after 24 h
export const QUEUE_FAIL_RETRY_MS = 60 * 60 * 1000; // a failed queue check is tried again in 1 h
export const SLOT_STATUSES = ['scheduled', 'queued']; // post statuses that hold one of Buffer's queue slots
export const CLIP = {
  minSec: 30, maxSec: 60,
  width: 1080, height: 1920,
  ratioTolerance: 0.02,
  maxBytes: 100 * 1024 * 1024, // Buffer's own media upload limit per file
  mime: 'video/mp4',
};
export const CAPTION_MAX = 500; // fits all three channels (Pinterest is the shortest)
export const MAX_ITEMS = 50;
export const MAX_HISTORY = 150;
export const MAX_ATTEMPTS = 3;
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

export const STAGES = ['queued', 'researching', 'candidate_ready', 'editing', 'clip_ready', 'awaiting_approval', 'approved', 'posting', 'posted', 'failed', 'rejected'];
export const STAGE_LABEL = {
  queued: 'Queued for research', researching: 'Researcher is searching', candidate_ready: 'Candidate ready for editing',
  editing: 'Editor is making the clip', clip_ready: 'Clip ready — checks & caption', awaiting_approval: 'Waiting for your approval',
  approved: 'Approved — Poster starting', posting: 'Poster is scheduling', posted: 'Posted on all channels',
  failed: 'Failed (see history)', rejected: 'Rejected by you',
};
const TERMINAL = new Set(['posted', 'failed', 'rejected']);

export const CREW = [
  { id: 'manager', name: 'Manager', icon: '🧭', duty: 'Runs the queue and decides what happens next',
    may: ['Choose the next video to research, edit or post', 'Check every gate before an item moves on', 'Retry failures up to the attempt limit', 'Report status and failures'],
    mustNot: ['Skip a gate', 'Post before the user approves a clip', 'Invent a source, reciter or reference'] },
  { id: 'researcher', name: 'Researcher', icon: '🔎', duty: 'Finds Creative-Commons Qur’an recitation videos on YouTube',
    may: ['Search YouTube for recitations', 'Propose a video whose licence is Creative Commons', 'Read the title, channel and duration'],
    mustNot: ['Propose a video whose licence is not Creative Commons', 'Invent a reciter, surah or ayah reference', 'Download anything itself'] },
  { id: 'editor', name: 'Editor', icon: '✂️', duty: 'Downloads the chosen video and cuts a 30–60 s vertical 9:16 clip',
    may: ['Download the approved YouTube video', 'Choose a 30–60 s window', 'Render a 9:16 MP4 that keeps the audio', 'Report a failed download or render'],
    mustNot: ['Make a clip shorter than 30 s or longer than 60 s', 'Crop the reciter out of frame', 'Fabricate or synthesise a recitation'] },
  { id: 'poster', name: 'Poster', icon: '📤', duty: 'Uploads the clip to Buffer and schedules it on TikTok, Instagram and Pinterest',
    may: ['Upload the finished clip to Buffer', 'Create one scheduled post per connected channel', 'Record Buffer post ids and errors'],
    mustNot: ['Post an unapproved clip', 'Exceed 10 scheduled posts per channel', 'Post the same clip twice to a channel'] },
];
export const crewMember = (id) => CREW.find(c => c.id === id) || null;

// ── state ────────────────────────────────────────────────────────────────────
export function emptyHustleState() {
  return {
    version: 1,
    enabled: false,
    query: 'Quran recitation',
    channels: { instagram: null, tiktok: null, pinterest: null },
    items: [],
    seenVideoIds: [],
    history: [],
    bufferQueue: emptyBufferQueue(),
    updatedAt: null,
  };
}
function emptyBufferQueue() { return { checkedAt: null, failedAt: null, perChannel: {}, cap: SCHEDULED_CAP, error: null }; }

function nowIso(now) { return (now instanceof Date ? now : new Date(now || Date.now())).toISOString(); }
function uid(prefix) { return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`; }
function log(state, kind, text, now) {
  const entry = { id: uid('h'), at: nowIso(now), kind, text: String(text).slice(0, 400) };
  return { ...state, history: [entry, ...(state.history || [])].slice(0, MAX_HISTORY), updatedAt: entry.at };
}
function emptyChannels() { return { instagram: null, tiktok: null, pinterest: null }; }
function base64Bytes(text) {
  const s = String(text || '').replace(/\s+/g, '');
  if (!s || /[^A-Za-z0-9+/=_-]/.test(s)) return -1;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}
export function nextTaskId(items, now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const y = d.getUTCFullYear(), m = String(d.getUTCMonth() + 1).padStart(2, '0'), day = String(d.getUTCDate()).padStart(2, '0');
  const prefix = `SH-${y}${m}${day}`;
  const used = new Set((items || []).map(x => x.taskId));
  let n = 1;
  while (used.has(`${prefix}-${String(n).padStart(2, '0')}`)) n++;
  return `${prefix}-${String(n).padStart(2, '0')}`;
}

// Add a new item to the queue. The Manager owns the queue.
export function addTask(state, input = {}, now = new Date()) {
  if ((state.items || []).length >= MAX_ITEMS) return { ok: false, error: `The queue is full (${MAX_ITEMS} items).`, state };
  const at = nowIso(now);
  const item = {
    id: uid('item'), taskId: nextTaskId(state.items, now),
    createdAt: at, updatedAt: at, stage: 'queued',
    candidate: null, edit: null, clip: null, caption: null,
    approval: { status: 'not_requested', by: null, at: null, note: '' },
    channels: normChannels(state.channels),
    posts: [],
    attempts: { research: 0, edit: 0, post: 0 },
    error: null,
    history: [{ at, kind: 'created', text: `Queued by Manager as ${nextTaskId(state.items, now)}.` }],
  };
  const next = { ...state, items: [...(state.items || []), item] };
  return { ok: true, item, state: log(next, 'manager', `Queued ${item.taskId}${input.title ? ` — ${String(input.title).slice(0, 80)}` : ''}`, now) };
}
export function findItem(state, itemId) { return (state.items || []).find(x => x.id === itemId) || null; }
function setItem(state, item, patch, kind, text, now) {
  const at = nowIso(now);
  const updated = { ...item, ...patch, updatedAt: at, history: [{ at, kind, text: String(text).slice(0, 300) }, ...(item.history || [])].slice(0, 60) };
  return { ...state, items: (state.items || []).map(x => x.id === item.id ? updated : x), updatedAt: at };
}

// ── Researcher ───────────────────────────────────────────────────────────────
export function startResearch(state, itemId, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'queued') return { ok: false, error: `The Researcher can only start a queued item (this is ${item.stage}).`, state };
  if ((item.attempts?.research || 0) >= MAX_ATTEMPTS) return { ok: false, error: 'Research already failed the maximum number of times.', state };
  const next = setItem(state, item, { stage: 'researching', error: null, attempts: { ...item.attempts, research: (item.attempts.research || 0) + 1 } }, 'researcher', 'Researcher started a YouTube search for Creative-Commons recitations.', now);
  return { ok: true, state: log(next, 'researcher', `${item.taskId}: searching YouTube`, now) };
}
export function failResearch(state, itemId, error, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item || item.stage !== 'researching') return { ok: false, error: 'Not researching.', state };
  const exhausted = (item.attempts?.research || 0) >= MAX_ATTEMPTS;
  const next = setItem(state, item, { stage: exhausted ? 'failed' : 'queued', error: String(error || 'Research failed').slice(0, 300) }, 'researcher', `Research failed: ${String(error || 'unknown error').slice(0, 200)}${exhausted ? ' (no attempts left)' : ''}`, now);
  return { ok: !!0, error: String(error || 'Research failed'), exhausted, state: log(next, 'researcher', `${item.taskId}: research failed${exhausted ? ' — stopped' : ' — will retry'}`, now) };
}

// A candidate may only enter the pipeline if YouTube reports a Creative-Commons
// licence. The candidate comes from the YouTube Data API via the Worker.
export function checkCandidate(candidate, seenVideoIds = []) {
  const errors = [];
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  if (!VIDEO_ID_RE.test(String(c.videoId || ''))) errors.push('A real 11-character YouTube video id is required.');
  if (String(c.url || '') !== `https://www.youtube.com/watch?v=${c.videoId}`) errors.push('The candidate URL must be the canonical YouTube watch link for its video id.');
  if (String(c.license || '') !== 'creativeCommon') errors.push('Only videos whose YouTube licence is Creative Commons (reuse allowed) can be picked.');
  if (!String(c.title || '').trim()) errors.push('The video title is required.');
  if (!String(c.channelTitle || '').trim()) errors.push('The source channel name is required (for attribution).');
  if (!String(c.attribution || '').trim()) errors.push('An attribution line (channel + link) is required.');
  if (!(Number(c.durationSec) >= CLIP.minSec)) errors.push(`The video must be at least ${CLIP.minSec}s long to make a ${CLIP.minSec}–${CLIP.maxSec}s clip.`);
  if ((seenVideoIds || []).includes(String(c.videoId || ''))) errors.push('This video has already been used or proposed.');
  return { ok: errors.length === 0, errors };
}
export function recordCandidate(state, itemId, candidate, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'researching') return { ok: false, error: `The Researcher can only propose for a researching item (this is ${item.stage}).`, state };
  const seen = [...(state.seenVideoIds || []), ...(state.items || []).filter(x => x.id !== item.id && x.candidate).map(x => x.candidate.videoId)];
  const chk = checkCandidate(candidate, seen);
  if (!chk.ok) return { ok: false, error: chk.errors.join(' '), errors: chk.errors, state };
  const rec = {
    videoId: candidate.videoId, url: candidate.url, title: String(candidate.title).trim().slice(0, 160),
    channelTitle: String(candidate.channelTitle).trim().slice(0, 120), channelId: String(candidate.channelId || '').slice(0, 64),
    durationSec: Math.round(Number(candidate.durationSec) * 10) / 10,
    license: 'creativeCommon', attribution: String(candidate.attribution).trim().slice(0, 200),
    publishedAt: candidate.publishedAt || null, description: String(candidate.description || '').slice(0, 600),
  };
  const next = setItem(state, item, { stage: 'candidate_ready', candidate: rec, error: null }, 'researcher', `Proposed “${rec.title}” by ${rec.channelTitle} (${rec.durationSec}s, Creative Commons).`, now);
  const withSeen = { ...next, seenVideoIds: [...new Set([...(next.seenVideoIds || []), rec.videoId])].slice(-200) };
  return { ok: true, candidate: rec, state: log(withSeen, 'researcher', `${item.taskId}: candidate ${rec.videoId} picked`, now) };
}

// ── Editor ───────────────────────────────────────────────────────────────────
// startEdit plans the cut; the caller then asks the runner host to download and
// clip the video, and reports the render through recordClip.
export function startEdit(state, itemId, { startSec, durationSec } = {}, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'candidate_ready' && !(item.stage === 'editing' && item.error)) return { ok: false, error: `The Editor needs a candidate-ready item (this is ${item.stage}).`, state };
  if (!item.candidate) return { ok: false, error: 'No candidate video on this item.', state };
  const errors = [];
  const st = Number(startSec), dur = Number(durationSec);
  if (!Number.isInteger(st) || st < 0) errors.push('Start offset must be a whole number of seconds (0 or more).');
  if (!Number.isInteger(dur) || dur < CLIP.minSec || dur > CLIP.maxSec) errors.push(`Clip length must be a whole number from ${CLIP.minSec} to ${CLIP.maxSec} seconds.`);
  if (Number.isInteger(st) && Number.isInteger(dur) && item.candidate.durationSec && st + dur > Math.ceil(item.candidate.durationSec)) errors.push(`The video is only ${item.candidate.durationSec}s long; ${st}s + ${dur}s runs past the end.`);
  if (errors.length) return { ok: false, error: errors.join(' '), errors, state };
  if ((item.attempts?.edit || 0) >= MAX_ATTEMPTS) return { ok: false, error: 'Editing already failed the maximum number of times.', state };
  const next = setItem(state, item, { stage: 'editing', edit: { startSec: st, durationSec: dur }, error: null, attempts: { ...item.attempts, edit: (item.attempts.edit || 0) + 1 } }, 'editor', `Editor asked to cut ${dur}s from ${st}s of ${item.candidate.videoId}.`, now);
  return { ok: true, edit: { startSec: st, durationSec: dur, videoId: item.candidate.videoId }, state: log(next, 'editor', `${item.taskId}: cutting ${dur}s @ ${st}s`, now) };
}
export function failEdit(state, itemId, error, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item || item.stage !== 'editing') return { ok: false, error: 'Not editing.', state };
  const exhausted = (item.attempts?.edit || 0) >= MAX_ATTEMPTS;
  const next = setItem(state, item, { stage: exhausted ? 'failed' : 'candidate_ready', error: String(error || 'Edit failed').slice(0, 300) }, 'editor', `Edit failed: ${String(error || 'unknown error').slice(0, 200)}${exhausted ? ' (no attempts left)' : ''}`, now);
  return { ok: false, error: String(error || 'Edit failed'), exhausted, state: log(next, 'editor', `${item.taskId}: edit failed${exhausted ? ' — stopped' : ' — will retry'}`, now) };
}
// Validate a rendered clip reported by the runner host.
export function checkClip(clip, item) {
  const errors = [];
  const c = clip && typeof clip === 'object' ? clip : {};
  if (String(c.mime || '') !== CLIP.mime) errors.push('The clip must be an MP4 video.');
  const bytes = Number(c.bytes);
  if (!(bytes > 0)) errors.push('The clip file is empty.');
  if (bytes > CLIP.maxBytes) errors.push(`The clip is larger than Buffer's ${Math.floor(CLIP.maxBytes / (1024 * 1024))} MB upload limit.`);
  if (c.base64 !== undefined) {
    const decoded = base64Bytes(c.base64);
    if (decoded < 0) errors.push('The clip bytes are missing or not base64.');
    else if (bytes > 0 && decoded !== bytes) errors.push(`The clip size does not match its bytes (${decoded} ≠ ${bytes}).`);
  }
  const w = Number(c.width), h = Number(c.height);
  if (!(w > 0) || !(h > 0)) errors.push('Clip width and height are required.');
  else if (Math.abs((w / h) - (9 / 16)) >= CLIP.ratioTolerance) errors.push(`The clip must be 9:16 vertical (got ${w}×${h}).`);
  const dur = Number(c.durationSec);
  if (!(dur >= CLIP.minSec && dur <= CLIP.maxSec)) errors.push(`The clip must be ${CLIP.minSec}–${CLIP.maxSec} seconds long (got ${dur || 0}s).`);
  if (c.hasAudio !== true) errors.push('The clip must contain the recitation audio.');
  if (!item?.candidate || String(c.sourceVideoId || '') !== item.candidate.videoId) errors.push('The clip must record which candidate video it was cut from.');
  return { ok: errors.length === 0, errors };
}
export function recordClip(state, itemId, clip, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'editing') return { ok: false, error: `The Editor can only attach a clip while editing (this is ${item.stage}).`, state };
  const chk = checkClip(clip, item);
  if (!chk.ok) return { ok: false, error: chk.errors.join(' '), errors: chk.errors, state };
  const rec = {
    mime: CLIP.mime, bytes: Number(clip.bytes), width: Number(clip.width), height: Number(clip.height),
    durationSec: Number(clip.durationSec), hasAudio: true, sourceVideoId: item.candidate.videoId,
    filename: String(clip.filename || `clip-${item.taskId}-${item.candidate.videoId}.mp4`).slice(0, 80),
    base64: String(clip.base64 || ''), startSec: item.edit?.startSec ?? null,
  };
  const next = setItem(state, item, { stage: 'clip_ready', clip: rec, error: null }, 'editor', `Clip ready: ${rec.width}×${rec.height}, ${rec.durationSec}s, ${rec.bytes} B.`, now);
  return { ok: true, clip: rec, state: log(next, 'editor', `${item.taskId}: clip rendered (${rec.durationSec}s)`, now) };
}

// ── Caption rules (same no-fabrication rules as the channel pipeline) ────────
export function parseReference(reference) {
  const m = String(reference || '').trim().match(/^(.+?)\s+(\d{1,3}):(\d{1,3})(?:\s*[–-]\s*(\d{1,3}))?$/);
  if (!m) return { ok: false, error: 'Reference must look like “Ar-Rahman 55:1–13”.' };
  const name = m[1].trim().toLowerCase();
  const surah = Number(m[2]), from = Number(m[3]), to = Number(m[4] ?? m[3]);
  if (!(surah >= 1 && surah <= 114)) return { ok: false, error: 'Reference surah must be 1–114.' };
  if (SURAH_NAMES[surah - 1].toLowerCase() !== name) return { ok: false, error: `Surah ${surah} is ${SURAH_NAMES[surah - 1]}, not “${m[1].trim()}”.` };
  const max = SURAH_COUNTS[surah - 1];
  if (!(from >= 1 && to >= 1 && from <= max && to <= max) || to < from) return { ok: false, error: `Ayah range must be within ${SURAH_NAMES[surah - 1]} (1–${max}) and end after it starts.` };
  return { ok: true, surah, ayahFrom: from, ayahTo: to, text: `${SURAH_NAMES[surah - 1]} ${surah}:${from}${to !== from ? `–${to}` : ''}` };
}
// ── Caption drafting from the candidate's own title/description ─────────────
// Deterministic, no model: the surah/ayah reference is read only from the
// video's title or description. If the text does not state a clear reference,
// nothing is invented — the Manager reports that instead.
const SURAH_PREFIXES = ['al', 'ar', 'an', 'as', 'at', 'ad', 'az', 'ash', 'adh', 'ath', 'aal', 'ass', 'arr', 'ann', 'att', 'add', 'azz'];
const SURAH_ANY_PREFIX = `(?:${SURAH_PREFIXES.join('|')})`;
// Spelling variants that are not produced by stripping the Arabic article.
const SURAH_ALIASES = { yaseen: 36, yasin: 36, taaha: 20, taha: 20, fatiha: 1, kausar: 108, kauser: 108, mudassir: 74, inshirah: 94, lahab: 111, quraish: 106 };
function normForMatch(text) {
  return String(text || '').toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[–—]/g, '-')
    .replace(/[^a-z0-9:\-]+/g, ' ')
    .trim();
}
const SURAH_MATCHERS = (() => {
  const alts = SURAH_NAMES.map((name) => {
    const words = name.toLowerCase().replace(/['’`]/g, '').split(/[^a-z]+/).filter(Boolean);
    const hasPrefix = words.length > 1 && SURAH_PREFIXES.includes(words[0]);
    const body = (hasPrefix ? words.slice(1) : words).join('[ -]?');
    const out = [];
    if (hasPrefix) out.push(`${SURAH_ANY_PREFIX}[ -]?${body}`);
    out.push(body);
    return out;
  });
  for (const [alias, n] of Object.entries(SURAH_ALIASES)) alts[n - 1].push(alias);
  return alts.map((a, i) => ({ surah: i + 1, re: new RegExp(`\\b(?:${a.join('|')})\\b`, 'g') }));
})();
function surahKeywordBefore(norm, pos, window = 18) {
  const before = norm.slice(Math.max(0, pos - window), pos).replace(/[\s:.,|\-]+$/, '');
  return /(?:^|\s)(?:surah|surat|sura|chapter)$/.test(before);
}
function refText(surah, from, to) {
  return `${SURAH_NAMES[surah - 1]} ${surah}:${from}${to !== from ? `–${to}` : ''}`;
}
// Read a surah/ayah reference from free text (a video title + description).
// Returns { ok:true, surah, ayahFrom, ayahTo, text } or { ok:false, error }.
export function findSurahReference(text) {
  const norm = normForMatch(text);
  if (!norm) return { ok: false, error: 'The video has no title or description to read a reference from.' };
  const names = [];
  for (const m of SURAH_MATCHERS) {
    m.re.lastIndex = 0;
    let r;
    while ((r = m.re.exec(norm))) {
      names.push({ surah: m.surah, start: r.index, end: r.index + r[0].length });
      if (!r[0].length) break;
    }
  }
  names.sort((a, b) => a.start - b.start || b.end - a.end);
  const valid = (surah, from, to) => {
    if (!(surah >= 1 && surah <= 114)) return false;
    const max = SURAH_COUNTS[surah - 1];
    return from >= 1 && to >= 1 && from <= max && to <= max && to >= from;
  };
  // 1. Explicit “surah:ayah” mentions (with a name or the word surah/chapter nearby).
  const numRe = /(\d{1,3}):(\d{1,3})(?:\s*-\s*(\d{1,3}))?/g;
  let m, conflict = null;
  while ((m = numRe.exec(norm))) {
    const start = m.index;
    const gap = (n) => norm.slice(n.end, start);
    const near = names.filter((n) => n.end <= start && start - n.end <= 14 && /^[\s:.,|\-]*(?:verse|verses|ayah|ayat|no|number)?[\s:.,|\-]*$/.test(gap(n)));
    if (!near.length && !surahKeywordBefore(norm, start)) continue;
    const surah = Number(m[1]), from = Number(m[2]), to = Number(m[3] ?? m[2]);
    const bad = near.find((n) => n.surah !== surah);
    if (bad) { conflict = `The text pairs ${SURAH_NAMES[bad.surah - 1]} with ${surah}:${from} — it is ambiguous, so no reference was guessed.`; continue; }
    if (!valid(surah, from, to)) { conflict = conflict || `“${surah}:${from}${m[3] ? `-${to}` : ''}” is not a valid surah/ayah range.`; continue; }
    return { ok: true, surah, ayahFrom: from, ayahTo: to, text: refText(surah, from, to) };
  }
  if (conflict) return { ok: false, error: conflict };
  // 2. A surah name on its own (full surah): needs the article form (e.g. “Ar-Rahman”)
  //    or the word “surah/chapter” right before it.
  for (const n of names) {
    const raw = norm.slice(n.start, n.end);
    const words = raw.split(/[ -]/).filter(Boolean);
    const hasArticle = words.length > 1 && SURAH_PREFIXES.includes(words[0]);
    if (!hasArticle && !surahKeywordBefore(norm, n.start)) continue;
    const max = SURAH_COUNTS[n.surah - 1];
    return { ok: true, surah: n.surah, ayahFrom: 1, ayahTo: max, text: refText(n.surah, 1, max) };
  }
  return { ok: false, error: conflict || 'No surah/ayah reference was found in the video title or description — write the caption by hand.' };
}
// Draft a caption from a candidate. The reference must come from its title or
// description; the caption carries the exact reference, attribution and the
// source link, with no Arabic script and no quoted translation.
export function captionFromCandidate(candidate) {
  const c = candidate && typeof candidate === 'object' ? candidate : {};
  const found = findSurahReference(`${c.title || ''}\n${c.description || ''}`);
  if (!found.ok) return { ok: false, error: found.error };
  const url = String(c.url || '').trim();
  const channel = String(c.channelTitle || '').trim();
  if (!url || !channel) return { ok: false, error: 'The candidate is missing its channel name or source link.' };
  const tag = SURAH_NAMES[found.surah - 1].replace(/[^A-Za-z0-9]/g, '');
  const hashtags = `#Quran #QuranRecitation #${tag}`;
  const text = [
    `${found.text} — Qur'an recitation.`,
    '',
    `Recited by ${channel} (Creative Commons).`,
    `Source: ${url}`,
    '',
    hashtags,
  ].join('\n');
  const chk = checkCaption({ text, reference: found.text, translation: '', translationSource: '', hashtags });
  if (!chk.ok) return { ok: false, error: chk.errors.join(' ') };
  return { ok: true, caption: { text, reference: chk.reference, translation: '', translationSource: '', hashtags: chk.hashtags.join(' ') } };
}
// Default cut plan for the Editor: from the start, 30–60 s (whole seconds) that
// fit inside the source video.
export function planCut(candidate) {
  const total = Math.floor(Number(candidate?.durationSec) || 0);
  if (!(total >= CLIP.minSec)) return null;
  return { startSec: 0, durationSec: Math.min(CLIP.maxSec, total) };
}
// Record that a clip could not be captioned automatically (needs a human caption).
export function noteCaptionProblem(state, itemId, error, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  const msg = String(error || 'Caption needed').slice(0, 300);
  const next = setItem(state, item, { error: msg }, 'manager', `Caption needs attention: ${msg.slice(0, 200)}`, now);
  return { ok: false, error: msg, state: log(next, 'manager', `${item.taskId}: caption needs attention`, now) };
}
// Remember the Buffer asset id of the uploaded clip so a retry does not upload again.
export function recordAsset(state, itemId, assetId, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.approval?.status !== 'approved') return { ok: false, error: 'The clip is not approved.', state };
  const id = String(assetId || '').trim().slice(0, 128);
  if (!id) return { ok: false, error: 'An asset id is required.', state };
  const next = setItem(state, item, { assetId: id, error: null }, 'poster', 'Clip uploaded to Buffer.', now);
  return { ok: true, assetId: id, state: next };
}
export function checkCaption(caption) {
  const errors = [];
  const c = caption && typeof caption === 'object' ? caption : {};
  const text = String(c.text || '').trim();
  const ref = parseReference(c.reference);
  if (!ref.ok) errors.push(ref.error);
  if (!text) errors.push('A caption is required.');
  if (text.length > CAPTION_MAX) errors.push(`The caption is ${text.length} characters; it must fit all channels (max ${CAPTION_MAX}).`);
  if (ARABIC_RE.test(text)) errors.push('The caption must not contain Arabic script (never let an agent write Qur’anic Arabic).');
  if (ref.ok && text && !text.includes(ref.text)) errors.push(`The caption must contain the exact reference “${ref.text}”.`);
  const translation = String(c.translation || '').trim();
  const translationSource = String(c.translationSource || '').trim();
  if (translation && !translationSource) errors.push('A translation needs its named source (e.g. “Saheeh International”).');
  if (translation && ARABIC_RE.test(translation)) errors.push('The translation must not contain Arabic script.');
  if (translation && text && !text.includes(translation)) errors.push('The translation must appear in the caption text as written.');
  const hashtags = String(c.hashtags || '').trim();
  const tags = hashtags ? (hashtags.match(/#[A-Za-z0-9_]+/g) || []) : [];
  if (hashtags && tags.join(' ').replace(/\s+/g, '') !== hashtags.replace(/\s+/g, '')) errors.push('Hashtags must be plain #tags only.');
  if (tags.length > 5) errors.push('Use at most 5 hashtags (TikTok allows 5).');
  if (ref.ok && hashtags && text && !text.includes(hashtags) && (text.length + hashtags.length + 1) > CAPTION_MAX) errors.push(`Caption plus hashtags must fit in ${CAPTION_MAX} characters.`);
  return { ok: errors.length === 0, errors, hashtags: tags, reference: ref.ok ? ref.text : null };
}
export function setCaption(state, itemId, caption, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'clip_ready' && item.stage !== 'awaiting_approval') return { ok: false, error: `A caption can be set only when the clip is ready (this is ${item.stage}).`, state };
  const chk = checkCaption(caption);
  if (!chk.ok) return { ok: false, error: chk.errors.join(' '), errors: chk.errors, state };
  const rec = { text: String(caption.text).trim(), reference: chk.reference, translation: String(caption.translation || '').trim(), translationSource: String(caption.translationSource || '').trim(), hashtags: chk.hashtags.join(' ') };
  const back = item.stage === 'awaiting_approval' ? 'clip_ready' : item.stage;
  const next = setItem(state, item, { caption: rec, stage: back, error: null }, 'manager', `Caption set (${rec.reference}).`, now);
  return { ok: true, caption: rec, state: next };
}
// If the clip bytes are gone (e.g. after a page reload) and nothing has been
// posted yet, send the item back to the Editor to make the clip again.
export function reopenForEdit(state, itemId, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  const posted = (item.posts || []).some(p => ['scheduled', 'queued', 'draft', 'sent'].includes(p.status));
  if (posted) return { ok: false, error: 'This clip already has scheduled posts — it cannot be re-edited.', state };
  if (!['approved', 'failed', 'posting', 'awaiting_approval'].includes(item.stage)) return { ok: false, error: `Only a made clip can be re-edited (this is ${item.stage}).`, state };
  const next = setItem(state, item, {
    stage: 'candidate_ready', clip: null, caption: null, assetId: null, posts: [], error: null,
    approval: { status: 'not_requested', by: null, at: null, note: '' },
    attempts: { ...item.attempts, edit: 0, post: 0 },
  }, 'manager', 'Clip sent back to the Editor to be made again.', now);
  return { ok: true, state: log(next, 'manager', `${item.taskId}: re-edit requested`, now) };
}
// Everything that must hold before the user is asked to approve.
export function clipChecks(item) {
  const checks = [];
  const add = (id, label, pass, detail = '') => checks.push({ id, label, pass: !!pass, detail });
  const c = item?.candidate, clip = item?.clip;
  add('license', 'Source video is Creative Commons (reuse allowed)', c?.license === 'creativeCommon', c?.license || 'no candidate');
  add('attribution', 'Channel attribution is recorded', !!String(c?.attribution || '').trim(), c?.attribution || '');
  add('clip', 'Clip file is a valid 9:16 MP4 with audio', !!clip && checkClip({ ...clip, base64: undefined, sourceVideoId: clip.sourceVideoId }, item).ok, clip ? `${clip.width}×${clip.height} ${clip.durationSec}s ${clip.bytes} B` : 'no clip');
  const cap = checkCaption(item?.caption || {});
  add('caption', 'Caption has the exact reference, no Arabic, and a named translation source', cap.ok, cap.ok ? item.caption.reference : cap.errors.slice(0, 2).join(' '));
  add('channels', 'TikTok, Instagram and Pinterest channels are all chosen', PLATFORMS.every(p => !!String(item?.channels?.[p] || '').trim()), PLATFORMS.map(p => `${p}:${item?.channels?.[p] ? 'set' : 'missing'}`).join(' '));
  const failed = checks.filter(x => !x.pass);
  return { checks, passed: failed.length === 0, failed: failed.map(x => `${x.label}${x.detail ? ` — ${x.detail}` : ''}`) };
}
export function setChannels(state, channels, now = new Date()) {
  const next = { ...emptyChannels() };
  for (const p of PLATFORMS) {
    const v = channels?.[p];
    if (v === null || v === undefined || v === '') continue;
    const id = String(v).trim();
    if (!id || id.length > 128) return { ok: false, error: `${p} channel id is invalid.`, state };
    next[p] = id;
  }
  // New items inherit these channels; unfinished items use the chosen channels too.
  const items = (state.items || []).map(it => TERMINAL.has(it.stage) || (it.posts || []).length ? it : { ...it, channels: { ...next } });
  return { ok: true, channels: next, state: log({ ...state, channels: next, items }, 'manager', 'Target Buffer channels updated.', now) };
}

// ── Approval (once per clip; releases all three channels) ────────────────────
export function submitForApproval(state, itemId, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'clip_ready') return { ok: false, error: `Only a clip-ready item can be sent for approval (this is ${item.stage}).`, state };
  const res = clipChecks(item);
  if (!res.passed) return { ok: false, error: res.failed.join(' '), errors: res.failed, state };
  const next = setItem(state, item, { stage: 'awaiting_approval', approval: { status: 'requested', by: null, at: null, note: '' } }, 'manager', `Sent to you for approval (${item.caption.reference}).`, now);
  return { ok: true, state: log(next, 'manager', `${item.taskId}: waiting for your approval`, now) };
}
export function decideApproval(state, itemId, decision, note = '', by = 'user', now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'awaiting_approval') return { ok: false, error: `Nothing is awaiting approval on this item (it is ${item.stage}).`, state };
  if (decision !== 'approved' && decision !== 'rejected') return { ok: false, error: 'Decision must be approved or rejected.', state };
  const res = clipChecks(item);
  if (decision === 'approved' && !res.passed) return { ok: false, error: res.failed.join(' '), errors: res.failed, state };
  const approval = { status: decision, by, at: nowIso(now), note: String(note || '').trim().slice(0, 300) };
  const next = setItem(state, item, { approval, stage: decision === 'approved' ? 'approved' : 'rejected', error: decision === 'approved' ? null : `Rejected by ${by}: ${approval.note || 'no note'}` }, 'manager', decision === 'approved' ? `Approved by ${by}.` : `Rejected by ${by}: ${approval.note || 'no note'}.`, now);
  return { ok: true, state: log(next, 'manager', `${item.taskId}: ${decision}`, now) };
}

// ── Poster ───────────────────────────────────────────────────────────────────
// Posts from our own records that still hold one of Buffer's queue slots.
// ('sent' posts are published, so they no longer take a slot.)
export function scheduledCount(state, channelId) {
  return (state.items || []).reduce((n, it) => n + (it.posts || []).filter(p => p.channelId === channelId && SLOT_STATUSES.includes(p.status)).length, 0);
}
function queueCap(state) {
  const c = Number(state.bufferQueue?.cap);
  return Number.isFinite(c) && c > 0 ? Math.floor(c) : SCHEDULED_CAP;
}
// Slots taken on a channel, as best we know: the last live Buffer count wins
// (it is the source of truth), otherwise we count our own records.
export function channelScheduled(state, channelId) {
  const q = state.bufferQueue;
  if (q && q.checkedAt) {
    const live = q.perChannel?.[channelId];
    return Number.isFinite(live) ? live : 0;
  }
  return scheduledCount(state, channelId);
}
function atMs(value) { const t = Date.parse(value || ''); return Number.isNaN(t) ? 0 : t; }
function nowMs(now) { return (now instanceof Date ? now : new Date(now || Date.now())).getTime(); }
// When Buffer's slots are full the Poster asks Buffer for the live count at most
// once every 24 h (or again an hour after a failed check).
export function queueRecheckDue(state, now = new Date()) {
  const q = state.bufferQueue || {};
  const t = nowMs(now);
  const checked = atMs(q.checkedAt);
  if (checked && t - checked < QUEUE_RECHECK_MS) return false;
  const failedAt = atMs(q.failedAt);
  if (failedAt && t - failedAt < QUEUE_FAIL_RETRY_MS) return false;
  return true;
}
export function queueNextCheckAt(state) {
  const q = state.bufferQueue || {};
  const checked = atMs(q.checkedAt), failedAt = atMs(q.failedAt);
  const next = Math.max(checked ? checked + QUEUE_RECHECK_MS : 0, failedAt ? failedAt + QUEUE_FAIL_RETRY_MS : 0);
  return next > 0 ? new Date(next).toISOString() : null;
}
function queueLabel(state, channelId) {
  for (const p of PLATFORMS) if (state.channels?.[p] === channelId) return PLATFORM_LABEL[p];
  return 'a channel';
}
// Store a live queue check from Buffer: perChannel = scheduled posts per channel.
export function recordQueueCheck(state, result, now = new Date()) {
  const at = nowIso(now);
  const cap = Number(result?.cap) > 0 ? Math.floor(Number(result.cap)) : SCHEDULED_CAP;
  const perChannel = {};
  const src = result?.perChannel && typeof result.perChannel === 'object' ? result.perChannel : {};
  for (const [k, v] of Object.entries(src).slice(0, 40)) {
    const id = String(k).slice(0, 128), n = Number(v);
    if (id && Number.isFinite(n)) perChannel[id] = Math.max(0, Math.min(999, Math.floor(n)));
  }
  const next = { ...state, bufferQueue: { checkedAt: at, failedAt: null, perChannel, cap, error: null } };
  const chosen = [...new Set(PLATFORMS.map(p => next.channels?.[p]).filter(Boolean))];
  const free = chosen.filter(id => (perChannel[id] || 0) < cap);
  const full = chosen.filter(id => (perChannel[id] || 0) >= cap);
  const describe = (ids) => ids.map(id => `${queueLabel(next, id)} ${perChannel[id] || 0}/${cap}`).join(', ');
  const note = free.length
    ? `Buffer queue: free slot on ${describe(free)}${full.length ? ` — still full: ${describe(full)}` : ''}.`
    : full.length ? `Buffer queue still full (${describe(full)}) — next check tomorrow.` : 'Buffer queue checked.';
  const logged = log(next, 'poster', `Queue check: ${note}`, now);
  return { ok: true, state: logged, free, full, note };
}
// A queue check that could not reach Buffer: keep the old numbers, retry in 1 h.
export function failQueueCheck(state, error, now = new Date()) {
  const at = nowIso(now);
  const msg = String(error || 'The Buffer queue check failed.').slice(0, 200);
  const q = state.bufferQueue || emptyBufferQueue();
  const next = { ...state, bufferQueue: { ...q, failedAt: at, error: msg } };
  return { ok: false, state: log(next, 'poster', `Queue check failed: ${msg}`, now), error: msg };
}
// Buffer itself said the channel is at its cap (HTTP 409): remember it as full.
export function recordChannelLimit(state, channelId, now = new Date()) {
  const at = nowIso(now), cap = queueCap(state);
  const q = state.bufferQueue || emptyBufferQueue();
  const next = { ...state, bufferQueue: { ...q, checkedAt: q.checkedAt || at, failedAt: null, error: null, perChannel: { ...(q.perChannel || {}), [channelId]: cap } } };
  return { ok: true, state: log(next, 'poster', `Buffer is full on ${queueLabel(next, channelId)} (${cap}/${cap} scheduled).`, now) };
}
// A new post took a slot — keep the live count in step until the next check.
function bumpQueue(state, channelId) {
  const q = state.bufferQueue;
  if (!q || !q.checkedAt) return state;
  const cur = Number.isFinite(q.perChannel?.[channelId]) ? q.perChannel[channelId] : 0;
  return { ...state, bufferQueue: { ...q, perChannel: { ...(q.perChannel || {}), [channelId]: cur + 1 } } };
}
// What the Poster may post right now, per platform. The Manager calls this.
export function postingPlan(state, itemId) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state, pending: [], blocked: [] };
  if (item.approval?.status !== 'approved') return { ok: false, error: 'The clip is not approved.', state, pending: [], blocked: [] };
  const pending = [], blocked = [];
  for (const platform of PLATFORMS) {
    const channelId = item.channels?.[platform];
    const existing = (item.posts || []).find(p => p.platform === platform);
    if (existing && ['scheduled', 'queued', 'draft', 'sent'].includes(existing.status)) continue;
    if (!channelId) { blocked.push({ platform, error: `No ${platform} channel chosen.` }); continue; }
    if (channelScheduled(state, channelId) >= queueCap(state)) { blocked.push({ platform, queueFull: true, error: `${platform} already has ${queueCap(state)} scheduled posts (Buffer Free limit).` }); continue; }
    pending.push({ platform, channelId });
  }
  return { ok: pending.length > 0, pending, blocked, state };
}
export function beginPosting(state, itemId, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'approved' && item.stage !== 'posting') return { ok: false, error: `The Poster can only start an approved item (this is ${item.stage}).`, state };
  const plan = postingPlan(state, itemId);
  if (!plan.pending.length) return { ok: false, error: plan.blocked.map(b => b.error).join(' ') || 'Nothing left to post.', state };
  const next = setItem(state, item, { stage: 'posting', error: null, attempts: { ...item.attempts, post: (item.attempts.post || 0) + 1 } }, 'poster', `Poster scheduling on ${plan.pending.map(p => p.platform).join(', ')}.`, now);
  return { ok: true, pending: plan.pending, blocked: plan.blocked, state: log(next, 'poster', `${item.taskId}: posting to ${plan.pending.length} channel(s)`, now) };
}
export function recordPost(state, itemId, post, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'posting') return { ok: false, error: `The Poster records posts only while posting (this is ${item.stage}).`, state };
  if (!PLATFORMS.includes(post?.platform)) return { ok: false, error: 'Unknown platform.', state };
  const channelId = String(post.channelId || item.channels?.[post.platform] || '').trim();
  if (!channelId || channelId !== item.channels?.[post.platform]) return { ok: false, error: 'The post must go to the channel chosen for that platform.', state };
  const status = ['scheduled', 'queued', 'draft', 'failed', 'sent'].includes(post?.status) ? post.status : (post?.error ? 'failed' : 'scheduled');
  if (status === 'failed' && (item.posts || []).some(p => p.platform === post.platform && ['scheduled', 'queued', 'draft', 'sent'].includes(p.status))) {
    return { ok: false, error: 'That platform is already posted — a failure cannot replace it.', state };
  }
  if (status !== 'failed') {
    const dup = (item.posts || []).find(p => p.platform === post.platform && ['scheduled', 'queued', 'draft', 'sent'].includes(p.status));
    if (dup) return { ok: false, error: 'This clip already has a post on that platform.', state };
    if (channelScheduled(state, channelId) >= queueCap(state)) return { ok: false, error: `${post.platform} already has ${queueCap(state)} scheduled posts (Buffer Free limit).`, state };
  }
  if (status !== 'failed' && !String(post?.postId || '').trim()) return { ok: false, error: 'A Buffer post id is required for a successful post.', state };
  const rec = { platform: post.platform, channelId, postId: post.postId ? String(post.postId).slice(0, 128) : null, status, dueAt: post.dueAt || null, error: post.error ? String(post.error).slice(0, 200) : null, at: nowIso(now) };
  const posts = [...(item.posts || []).filter(p => p.platform !== post.platform || p.status !== 'failed'), rec];
  const done = PLATFORMS.every(p => posts.some(x => x.platform === p && ['scheduled', 'queued', 'draft', 'sent'].includes(x.status)));
  const settled = PLATFORMS.every(p => posts.some(x => x.platform === p && (['scheduled', 'queued', 'draft', 'sent'].includes(x.status) || x.status === 'failed')));
  const anyOk = posts.some(x => ['scheduled', 'queued', 'draft', 'sent'].includes(x.status));
  let stage = 'posting', error = null;
  if (done) stage = 'posted';
  else if (settled && !anyOk) { stage = 'failed'; error = 'Buffer refused every channel — see posts.'; }
  else if (settled) { stage = 'failed'; error = 'Some channels failed — retry the failed ones.'; }
  const recorded = setItem(state, item, { posts, stage, error }, 'poster', status === 'failed' ? `${post.platform} failed: ${rec.error || 'unknown error'}` : `${post.platform} ${status}${rec.postId ? ` (${rec.postId})` : ''}.`, now);
  const next = status === 'failed' ? recorded : bumpQueue(recorded, channelId);
  return { ok: true, post: rec, stage, state: log(next, 'poster', `${item.taskId}: ${post.platform} ${status}`, now) };
}
// Clear failed post records so the Poster can retry those platforms only.
export function retryFailedPosts(state, itemId, now = new Date()) {
  const item = findItem(state, itemId);
  if (!item) return { ok: false, error: 'Unknown item.', state };
  if (item.stage !== 'failed') return { ok: false, error: 'Only a failed item can be retried.', state };
  if (item.approval?.status !== 'approved') return { ok: false, error: 'The clip is not approved.', state };
  if ((item.attempts?.post || 0) >= MAX_ATTEMPTS) return { ok: false, error: 'Posting already failed the maximum number of times.', state };
  const posts = (item.posts || []).filter(p => p.status !== 'failed');
  const next = setItem(state, item, { posts, stage: 'approved', error: null }, 'manager', 'Manager retrying the failed channels.', now);
  return { ok: true, state: log(next, 'manager', `${item.taskId}: retrying failed posts`, now) };
}

// ── Manager ──────────────────────────────────────────────────────────────────
// Decide the single next step. The caller only acts on what this returns, so
// the order of work is always the Manager's.
export function nextAction(state, now = new Date()) {
  const items = state.items || [];
  const byStage = (s) => items.filter(x => x.stage === s);
  const cap = queueCap(state);
  let queueBlocked = null; // an approved clip whose channels are all at Buffer's 10-slot cap
  const queueWait = (it) => {
    if (queueRecheckDue(state, now)) {
      return { type: 'check_queue', itemId: it.id, queueFull: true, detail: `Buffer queue is full (${cap} scheduled posts) — checking for a free slot.` };
    }
    const nextAt = queueNextCheckAt(state);
    return { type: 'wait', itemId: it.id, queueFull: true, nextCheckAt: nextAt,
      detail: `Buffer queue is full (${cap} scheduled posts per channel). Next check for a free slot: ${String(nextAt || '').slice(0, 16).replace('T', ' ')} UTC.` };
  };
  for (const it of byStage('posting')) {
    const plan = postingPlan(state, it.id);
    const failed = (it.posts || []).some(p => p.status === 'failed');
    if (failed && !plan.pending.length) return { type: 'retry_posts', itemId: it.id, detail: 'Every channel failed — retry or check Buffer.' };
    if (plan.pending.length) return { type: 'post', itemId: it.id, platforms: plan.pending, blocked: plan.blocked, detail: `Schedule on ${plan.pending.map(p => p.platform).join(', ')}.` };
    if (plan.blocked.length && plan.blocked.every(b => b.queueFull)) { if (!queueBlocked) queueBlocked = it; continue; }
    return { type: 'wait', itemId: it.id, detail: 'Waiting for Buffer results.' };
  }
  const approved = byStage('approved')[0];
  if (approved) {
    const plan = postingPlan(state, approved.id);
    if (plan.pending.length) return { type: 'post', itemId: approved.id, platforms: plan.pending, blocked: plan.blocked, detail: `Poster ready: ${plan.pending.map(p => p.platform).join(', ')}.` };
    if (plan.blocked.length && plan.blocked.every(b => b.queueFull)) { if (!queueBlocked) queueBlocked = approved; }
    else return { type: 'blocked', itemId: approved.id, detail: plan.blocked.map(b => b.error).join(' ') || 'Nothing to post.' };
  }
  for (const it of byStage('failed')) {
    if (it.approval?.status === 'approved' && (it.posts || []).some(p => p.status === 'failed') && (it.attempts?.post || 0) < MAX_ATTEMPTS) {
      return { type: 'retry_posts', itemId: it.id, detail: 'Some channels failed at Buffer — retry them.' };
    }
  }
  const awaiting = byStage('awaiting_approval')[0];
  if (awaiting) return { type: 'await_approval', itemId: awaiting.id, detail: `${awaiting.taskId} is waiting for your approval.` };
  const clipReady = byStage('clip_ready')[0];
  if (clipReady) {
    const chk = clipChecks(clipReady);
    if (chk.passed) return { type: 'submit_approval', itemId: clipReady.id, detail: 'All checks passed — send to the user for approval.' };
    if (!clipReady.caption || !checkCaption(clipReady.caption).ok) return { type: 'caption', itemId: clipReady.id, detail: 'Write a caption with the exact reference.' };
    return { type: 'blocked', itemId: clipReady.id, detail: chk.failed.join(' ') };
  }
  const editing = byStage('editing')[0];
  if (editing) return { type: 'wait', itemId: editing.id, detail: 'Editor is making the clip.' };
  const candidate = byStage('candidate_ready')[0];
  if (candidate) {
    if ((candidate.attempts?.edit || 0) >= MAX_ATTEMPTS) return { type: 'blocked', itemId: candidate.id, detail: 'Editing failed the maximum number of times.' };
    return { type: 'edit', itemId: candidate.id, detail: `Cut a 30–60s 9:16 clip from ${candidate.candidate?.videoId}.` };
  }
  const researching = byStage('researching')[0];
  if (researching) return { type: 'wait', itemId: researching.id, detail: 'Researcher is searching YouTube.' };
  const queued = byStage('queued')[0];
  if (queued) return { type: 'research', itemId: queued.id, detail: 'Search YouTube for a Creative-Commons recitation.' };
  if (queueBlocked) return queueWait(queueBlocked);
  return { type: 'idle', itemId: null, detail: 'Queue is empty — add the next task.' };
}

// Live view of what each crew member is doing, for the dashboard.
export function crewStatus(state) {
  const items = state.items || [];
  const find = (stages) => items.find(x => stages.includes(x.stage)) || null;
  const failed = items.filter(x => x.stage === 'failed');
  return {
    manager: { current: nextAction(state), counts: { queued: items.filter(i => i.stage === 'queued').length, waiting: items.filter(i => i.stage === 'awaiting_approval').length, posted: items.filter(i => i.stage === 'posted').length, failed: failed.length } },
    researcher: { state: find(['researching']) ? 'working' : find(['queued']) ? 'ready' : 'idle', itemId: (find(['researching']) || find(['queued']))?.id || null },
    editor: { state: find(['editing']) ? 'working' : find(['candidate_ready']) ? 'ready' : 'idle', itemId: (find(['editing']) || find(['candidate_ready']))?.id || null },
    poster: { state: find(['posting']) ? 'working' : find(['approved']) ? 'ready' : 'idle', itemId: (find(['posting']) || find(['approved']))?.id || null },
  };
}
export function managerReport(state, now = new Date()) {
  const items = state.items || [];
  const by = (s) => items.filter(x => x.stage === s).length;
  return {
    at: nowIso(now),
    queued: by('queued'), researching: by('researching'), editing: by('editing'), clipReady: by('clip_ready'),
    awaitingApproval: by('awaiting_approval'), approved: by('approved'), posting: by('posting'),
    posted: by('posted'), failed: by('failed'), rejected: by('rejected'),
    summary: items.length === 0 ? 'No tasks yet.' : `${by('posted')} posted · ${by('awaiting_approval')} awaiting approval · ${by('failed')} failed · ${by('queued') + by('researching') + by('candidate_ready') + by('editing') + by('clip_ready') + by('approved') + by('posting')} in progress`,
  };
}

// ── normalisation (for saved state) ──────────────────────────────────────────
const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');
function normChannels(raw) {
  const c = emptyChannels();
  if (raw && typeof raw === 'object') for (const p of PLATFORMS) if (typeof raw[p] === 'string' && raw[p].trim() && raw[p].length <= 128) c[p] = raw[p].trim();
  return c;
}
function normBufferQueue(raw) {
  const q = emptyBufferQueue();
  if (!raw || typeof raw !== 'object') return q;
  if (typeof raw.checkedAt === 'string' && !Number.isNaN(Date.parse(raw.checkedAt))) q.checkedAt = raw.checkedAt;
  if (typeof raw.failedAt === 'string' && !Number.isNaN(Date.parse(raw.failedAt))) q.failedAt = raw.failedAt;
  if (Number(raw.cap) > 0) q.cap = Math.min(100, Math.floor(Number(raw.cap)));
  if (raw.perChannel && typeof raw.perChannel === 'object') {
    for (const [k, v] of Object.entries(raw.perChannel).slice(0, 40)) {
      const id = str(k, 128), n = Number(v);
      if (id && Number.isFinite(n)) q.perChannel[id] = Math.max(0, Math.min(999, Math.floor(n)));
    }
  }
  if (typeof raw.error === 'string' && raw.error) q.error = str(raw.error, 200);
  return q;
}
export function normHustleState(raw) {
  const base = emptyHustleState();
  if (!raw || typeof raw !== 'object') return base;
  const items = (Array.isArray(raw.items) ? raw.items : []).filter(x => x && typeof x === 'object' && str(x.id) && STAGES.includes(x.stage)).slice(0, MAX_ITEMS).map(x => ({
    id: str(x.id, 64), taskId: str(x.taskId, 40) || 'SH-?', createdAt: str(x.createdAt, 40), updatedAt: str(x.updatedAt, 40), stage: x.stage,
    candidate: x.candidate && typeof x.candidate === 'object' ? {
      videoId: str(x.candidate.videoId, 16), url: str(x.candidate.url, 200), title: str(x.candidate.title, 160), channelTitle: str(x.candidate.channelTitle, 120),
      channelId: str(x.candidate.channelId, 64), durationSec: Number(x.candidate.durationSec) || 0, license: str(x.candidate.license, 24), attribution: str(x.candidate.attribution, 200), publishedAt: x.candidate.publishedAt || null, description: str(x.candidate.description, 600),
    } : null,
    edit: x.edit && typeof x.edit === 'object' ? { startSec: Number(x.edit.startSec) || 0, durationSec: Number(x.edit.durationSec) || 0 } : null,
    clip: x.clip && typeof x.clip === 'object' ? {
      mime: str(x.clip.mime, 32), bytes: Number(x.clip.bytes) || 0, width: Number(x.clip.width) || 0, height: Number(x.clip.height) || 0,
      durationSec: Number(x.clip.durationSec) || 0, hasAudio: x.clip.hasAudio === true, sourceVideoId: str(x.clip.sourceVideoId, 16),
      filename: str(x.clip.filename, 80), base64: typeof x.clip.base64 === 'string' && x.clip.base64 ? x.clip.base64 : undefined, startSec: Number.isInteger(x.clip.startSec) ? x.clip.startSec : null,
    } : null,
    caption: x.caption && typeof x.caption === 'object' ? { text: str(x.caption.text, CAPTION_MAX + 50), reference: str(x.caption.reference, 80), translation: str(x.caption.translation, 500), translationSource: str(x.caption.translationSource, 120), hashtags: str(x.caption.hashtags, 200) } : null,
    approval: x.approval && typeof x.approval === 'object' ? { status: ['not_requested', 'requested', 'approved', 'rejected'].includes(x.approval.status) ? x.approval.status : 'not_requested', by: x.approval.by ? str(x.approval.by, 60) : null, at: x.approval.at || null, note: str(x.approval.note, 300) } : { status: 'not_requested', by: null, at: null, note: '' },
    channels: normChannels(x.channels),
    assetId: x.assetId ? str(x.assetId, 128) : null,
    posts: (Array.isArray(x.posts) ? x.posts : []).filter(p => p && PLATFORMS.includes(p.platform)).slice(0, 12).map(p => ({ platform: p.platform, channelId: str(p.channelId, 128), postId: p.postId ? str(p.postId, 128) : null, status: ['scheduled', 'queued', 'draft', 'failed', 'sent'].includes(p.status) ? p.status : 'failed', dueAt: p.dueAt || null, error: p.error ? str(p.error, 200) : null, at: p.at || null })),
    attempts: { research: Math.min(9, Number(x.attempts?.research) || 0), edit: Math.min(9, Number(x.attempts?.edit) || 0), post: Math.min(9, Number(x.attempts?.post) || 0) },
    error: x.error ? str(x.error, 300) : null,
    history: (Array.isArray(x.history) ? x.history : []).filter(h => h && h.text).slice(0, 60).map(h => ({ at: str(h.at, 40), kind: str(h.kind, 24), text: str(h.text, 400) })),
  }));
  return {
    version: 1,
    enabled: raw.enabled === true,
    query: str(raw.query, 100) || base.query,
    channels: normChannels(raw.channels),
    items,
    seenVideoIds: (Array.isArray(raw.seenVideoIds) ? raw.seenVideoIds : []).filter(v => VIDEO_ID_RE.test(String(v))).slice(-200),
    bufferQueue: normBufferQueue(raw.bufferQueue),
    history: (Array.isArray(raw.history) ? raw.history : []).filter(h => h && h.text).slice(0, MAX_HISTORY).map(h => ({ id: str(h.id, 64), at: str(h.at, 40), kind: str(h.kind, 24), text: str(h.text, 400) })),
    updatedAt: raw.updatedAt || null,
  };
}
export { TERMINAL };
