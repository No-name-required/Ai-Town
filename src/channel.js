// ── Islamic Channel Studio (Phase 4, Stage 1) ───────────────────────────────
// Pure data + rules for the Islamic content pipeline that lives inside the
// village. Nothing here touches the network or the DOM, so every rule can be
// tested in Node and every state change is a plain function old state → new.
//
// Town Hall coordinates five houses:
//   discovery → passage → production → writing → quality → approval → scheduled
// Agents may research, plan, edit approved sources and draft freely; publishing
// to Buffer is only possible after quality control passes AND the user approves
// the exact post in the Approval step. Nothing is fabricated: source records,
// references and captions are checked against the Qur'an metadata below.

// Ayah count for surahs 1–114 (Madinah mushaf numbering) and their names.
// Used to reject impossible references like "Surah 99, ayah 40".
export const SURAH_COUNTS = [7,286,200,176,120,165,206,75,129,109,123,111,43,52,99,128,111,110,98,135,112,78,118,64,77,227,93,88,69,60,34,30,73,54,45,83,182,88,75,85,54,53,89,59,37,35,38,29,18,45,60,49,62,55,78,96,29,22,24,13,14,11,11,18,12,12,30,52,52,44,28,28,20,56,40,31,50,40,46,42,29,19,36,25,22,17,19,26,30,20,15,21,11,8,8,19,5,8,8,11,11,8,3,9,5,4,7,3,6,3,5,4,5,6];
export const SURAH_NAMES = ['Al-Fatihah','Al-Baqarah','Aal-Imran','An-Nisa','Al-Ma\'idah','Al-An\'am','Al-A\'raf','Al-Anfal','At-Tawbah','Yunus','Hud','Yusuf','Ar-Ra\'d','Ibrahim','Al-Hijr','An-Nahl','Al-Isra','Al-Kahf','Maryam','Ta-Ha','Al-Anbiya','Al-Hajj','Al-Mu\'minun','An-Nur','Al-Furqan','Ash-Shu\'ara','An-Naml','Al-Qasas','Al-Ankabut','Ar-Rum','Luqman','As-Sajdah','Al-Ahzab','Saba','Fatir','Ya-Sin','As-Saffat','Sad','Az-Zumar','Ghafir','Fussilat','Ash-Shura','Az-Zukhruf','Ad-Dukhan','Al-Jathiyah','Al-Ahqaf','Muhammad','Al-Fath','Al-Hujurat','Qaf','Adh-Dhariyat','At-Tur','An-Najm','Al-Qamar','Ar-Rahman','Al-Waqi\'ah','Al-Hadid','Al-Mujadilah','Al-Hashr','Al-Mumtahanah','As-Saff','Al-Jumu\'ah','Al-Munafiqun','At-Taghabun','At-Talaq','At-Tahrim','Al-Mulk','Al-Qalam','Al-Haqqah','Al-Ma\'arij','Nuh','Al-Jinn','Al-Muzzammil','Al-Muddaththir','Al-Qiyamah','Al-Insan','Al-Mursalat','An-Naba','An-Nazi\'at','Abasa','At-Takwir','Al-Infitar','Al-Mutaffifin','Al-Inshiqaq','Al-Buruj','At-Tariq','Al-A\'la','Al-Ghashiyah','Al-Fajr','Al-Balad','Ash-Shams','Al-Layl','Ad-Duha','Ash-Sharh','At-Tin','Al-Alaq','Al-Qadr','Al-Bayyinah','Az-Zalzalah','Al-Adiyat','Al-Qari\'ah','At-Takathur','Al-Asr','Al-Humazah','Al-Fil','Quraysh','Al-Ma\'un','Al-Kawthar','Al-Kafirun','An-Nasr','Al-Masad','Al-Ikhlas','Al-Falaq','An-Nas'];
export const SURAH_COUNT = 114;

// ── the houses ───────────────────────────────────────────────────────────────
export const HOUSES = [
  { id: 'discovery', name: 'Discovery House', icon: '🔎', duty: 'Find suitable Qur’an recitations',
    may: ['Search for recitations and reciters', 'Record the source URL, reciter and surah/ayah range', 'Suggest passages for a project'],
    mustNot: ['Invent a reciter, recitation or reference', 'Mark a source as permitted without evidence'] },
  { id: 'production', name: 'Production House', icon: '🎬', duty: 'Process approved audio and video',
    may: ['Run the FFmpeg runner on an approved source', 'Trim a selected passage', 'Make a vertical 9:16 cut', 'Normalise audio levels', 'Add an approved background / overlay'],
    mustNot: ['Fabricate or synthesise a recitation', 'Alter the meaning of the Qur’anic material', 'Cut a source whose permission is not recorded as allowed'] },
  { id: 'writing', name: 'Writing House', icon: '✍️', duty: 'Captions, descriptions, hashtags and references',
    may: ['Write platform-specific captions', 'Add hashtags', 'Add the surah/ayah reference', 'Attach a translation from a trusted source'],
    mustNot: ['Invent Qur’anic Arabic, verse references or translations', 'Add a reference that does not match the project passage'] },
  { id: 'quality', name: 'Quality Control House', icon: '✅', duty: 'Check everything before approval (optional house)', optional: true,
    may: ['Check recitation and passage', 'Check Arabic spelling and verse accuracy', 'Check translation, audio, video, aspect ratio, duration, captions, references, permissions and attribution', 'Reject a project with unresolved issues'],
    mustNot: ['Pass a project with an open checklist item'] },
  { id: 'publishing', name: 'Publishing House', icon: '📤', duty: 'Schedule approved content through Buffer',
    may: ['Connect to the Buffer API', 'List connected Instagram, TikTok and Pinterest channels', 'Create drafts, queue or schedule posts for an approved project', 'Report scheduling status and errors'],
    mustNot: ['Post without the user’s approval', 'Exceed 10 scheduled posts per channel (Buffer Free)', 'Create a duplicate post'] },
];

export const STAGES = ['discovery', 'passage', 'production', 'writing', 'quality', 'approval', 'scheduled'];
export const STAGE_LABEL = { discovery: 'Discovery', passage: 'Passage selected', production: 'Produced', writing: 'Written', quality: 'Quality checked', approval: 'Awaiting approval', scheduled: 'Scheduled' };
export const PERMISSIONS = ['pending', 'allowed', 'denied'];
export const PLATFORMS = ['instagram', 'tiktok', 'pinterest'];
export const BUFFER_SERVICE = { instagram: 'instagram', tiktok: 'tiktok', pinterest: 'pinterest' };
// Buffer Free allows 10 scheduled posts per channel at a time.
export const SCHEDULED_CAP = 10;
// Platform text limits (chars) — generous, documented limits only.
export const TEXT_LIMITS = { instagram: 2200, tiktok: 2200, pinterest: 500 };
export const MAX_HASHTAGS = { instagram: 30, tiktok: 5, pinterest: 8 };

export function surahName(n) { return (Number.isInteger(n) && n >= 1 && n <= SURAH_COUNT) ? SURAH_NAMES[n - 1] : null; }
export function surahAyahs(n) { return (Number.isInteger(n) && n >= 1 && n <= SURAH_COUNT) ? SURAH_COUNTS[n - 1] : null; }
export function referenceOf(p) {
  const name = surahName(p?.surah);
  if (!name || !Number.isInteger(p?.ayahFrom) || !Number.isInteger(p?.ayahTo)) return '';
  return p.ayahFrom === p.ayahTo ? `${name} ${p.surah}:${p.ayahFrom}` : `${name} ${p.surah}:${p.ayahFrom}–${p.ayahTo}`;
}

// ── validation ───────────────────────────────────────────────────────────────
export const SOURCE_URL_RE = /^https:\/\/[^\s<>"']+$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|aac|ogg|opus|flac|mp4|mov|webm)(\?|#|$)/i;

// A source record is the only thing discovery may add. It is never trusted for
// permission: only the user marks a source `allowed` and records the evidence.
export function validateSource(src) {
  const errors = [];
  const url = String(src?.url || '').trim();
  if (!url) errors.push('A source URL is required.');
  else if (url.length > 500) errors.push('Source URL is too long.');
  else if (!SOURCE_URL_RE.test(url)) errors.push('Source URL must be a public https:// link.');
  if (!String(src?.reciter || '').trim()) errors.push('Reciter name is required.');
  if (!String(src?.title || '').trim()) errors.push('A short title is required.');
  const surah = Number(src?.surah);
  if (!Number.isInteger(surah) || surah < 1 || surah > SURAH_COUNT) errors.push('Surah must be a number from 1 to 114.');
  const from = Number(src?.ayahFrom), to = Number(src?.ayahTo ?? src?.ayahFrom);
  const max = surahAyahs(surah);
  if (max) {
    if (!Number.isInteger(from) || from < 1) errors.push('Starting ayah must be a positive number.');
    if (!Number.isInteger(to) || to < 1) errors.push('Ending ayah must be a positive number.');
    if (Number.isInteger(from) && Number.isInteger(to) && to < from) errors.push('Ending ayah cannot be before the starting ayah.');
    if (Number.isInteger(to) && to > max) errors.push(`Surah ${surah} (${surahName(surah)}) has ${max} ayahs.`);
  }
  if (!PERMISSIONS.includes(src?.permission || 'pending')) errors.push('Permission must be pending, allowed or denied.');
  if ((src?.permission || 'pending') === 'allowed' && !String(src?.permissionNote || '').trim()) errors.push('Marking a source allowed needs a permission note (how it was obtained).');
  if (url && !AUDIO_EXT_RE.test(url) && !src?.sourceKind) errors.push('Source URL should point to an audio/video file (mp3, mp4, wav…) or set a source kind.');
  return { ok: errors.length === 0, errors };
}

export function validatePassage(p) {
  const errors = [];
  const surah = Number(p?.surah), from = Number(p?.ayahFrom), to = Number(p?.ayahTo ?? p?.ayahFrom);
  if (!Number.isInteger(surah) || surah < 1 || surah > SURAH_COUNT) errors.push('Surah must be 1–114.');
  const max = surahAyahs(surah);
  if (max) {
    if (!Number.isInteger(from) || from < 1 || from > max) errors.push(`Starting ayah must be 1–${max}.`);
    if (!Number.isInteger(to) || to < 1 || to > max) errors.push(`Ending ayah must be 1–${max}.`);
    if (from >= 1 && to >= 1 && to < from) errors.push('Ending ayah cannot be before the starting ayah.');
  }
  return { ok: errors.length === 0, errors };
}

// ── ids & hashing ────────────────────────────────────────────────────────────
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
// Stable key used to refuse duplicate posts: same channel + same media + same
// caption + same schedule slot is one post, however many times the button is pressed.
export function postDedupeKey({ channelId, mediaId, caption, dueAt }) {
  const slot = dueAt ? String(dueAt).slice(0, 16) : 'queue';
  return fnv1a(`${channelId}|${mediaId || 'notext'}|${String(caption || '').trim()}|${slot}`);
}
export function nextProjectId(projects, now = new Date()) {
  const y = now.getUTCFullYear(), m = String(now.getUTCMonth() + 1).padStart(2, '0'), d = String(now.getUTCDate()).padStart(2, '0');
  const prefix = `ICH-${y}${m}${d}`;
  const used = new Set((projects || []).map(p => p.taskId));
  let n = 1;
  while (used.has(`${prefix}-${String(n).padStart(2, '0')}`)) n++;
  return `${prefix}-${String(n).padStart(2, '0')}`;
}

// ── state ────────────────────────────────────────────────────────────────────
export function emptyChannelState() {
  return {
    version: 1,
    projects: [],
    buffer: { channels: [], lastCheckedAt: null, orgId: null, organizations: [] },
    discoverySuggestions: [],
    history: [],
  };
}

export function logEvent(state, kind, text) {
  return [{ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: new Date().toISOString(), kind, text }, ...(state.history || [])].slice(0, 120);
}

export function addSource(state, input, now = new Date()) {
  const src = {
    id: `src-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    url: String(input?.url || '').trim(),
    sourceKind: String(input?.sourceKind || '').trim() || null,
    title: String(input?.title || '').trim(),
    reciter: String(input?.reciter || '').trim(),
    surah: Number(input?.surah),
    ayahFrom: Number(input?.ayahFrom),
    ayahTo: Number(input?.ayahTo ?? input?.ayahFrom),
    permission: PERMISSIONS.includes(input?.permission) ? input.permission : 'pending',
    permissionNote: String(input?.permissionNote || '').trim(),
    attribution: String(input?.attribution || '').trim(),
    foundBy: String(input?.foundBy || 'discovery'),
    foundAt: now.toISOString(),
  };
  const v = validateSource(src);
  if (!v.ok) return { ok: false, errors: v.errors, state };
  return { ok: true, source: src, state: { ...state, projects: state.projects, history: logEvent(state, 'discovery', `Source recorded: ${src.title} — ${src.reciter} (${referenceOf(src) || 'reference?'})`) } };
}

export function setSourcePermission(state, sourceId, permission, note = '') {
  const projects = (state.projects || []).map(p => p.source?.id === sourceId
    ? { ...p, source: { ...p.source, permission, permissionNote: String(note || p.source.permissionNote || '').trim() } } : p);
  return { ...state, projects, history: logEvent(state, 'permission', `Source ${sourceId} marked ${permission}.`) };
}

export function newProject(state, input, now = new Date()) {
  const src = input?.source || {};
  const srcCheck = validateSource({ ...src, permission: src.permission || 'pending' });
  // A project may start before permission is decided, but a source still needs
  // a real link, reciter, title and a valid reference.
  const hard = srcCheck.errors.filter(e => !/permission/i.test(e) && !/allowed/i.test(e));
  if (hard.length) return { ok: false, errors: hard, state };
  const taskId = nextProjectId(state.projects, now);
  const passage = { surah: Number(src.surah), ayahFrom: Number(src.ayahFrom), ayahTo: Number(src.ayahTo ?? src.ayahFrom) };
  const project = {
    id: `p-${taskId}`, taskId,
    title: String(input?.title || src.title || 'Untitled project').trim().slice(0, 120),
    createdAt: now.toISOString(),
    stage: 'discovery',
    assigned: { discovery: 'Discovery House', production: 'Production House', writing: 'Writing House', quality: 'Quality Control House', publishing: 'Publishing House' },
    source: { id: src.id || `src-${Date.now().toString(36)}`, url: String(src.url).trim(), title: src.title, reciter: src.reciter, surah: passage.surah, ayahFrom: passage.ayahFrom, ayahTo: passage.ayahTo, permission: 'pending', permissionNote: '', attribution: String(src.attribution || '').trim() },
    passage: { ...passage, approved: false },
    production: { status: 'not_started', plan: '', mediaId: null, asset: null, notes: '' },
    writing: { instagram: emptyDraft(), tiktok: emptyDraft(), pinterest: emptyDraft() },
    qc: { auto: [], manual: {}, manualSource: {}, result: null, checkedAt: null },
    approval: { status: 'not_requested', by: null, at: null, note: '' },
    agentProposals: [],
    posts: [],
    history: [{ at: now.toISOString(), kind: 'created', text: `Project ${taskId} created from source “${src.title}”.` }],
  };
  return { ok: true, project, state: { ...state, projects: [project, ...(state.projects || [])], history: logEvent(state, 'project', `Project ${taskId} opened: ${project.title}`) } };
}

function emptyDraft() { return { caption: '', hashtags: '', translation: '', translationSource: '', reference: '', arabicSource: '', draftedBy: null, status: 'empty' }; }

export function updateProject(state, projectId, patch) {
  const projects = (state.projects || []).map(p => p.id === projectId ? { ...p, ...patch } : p);
  return { ...state, projects };
}
function pushHistory(p, kind, text) { return { ...p, history: [{ at: new Date().toISOString(), kind, text }, ...(p.history || [])].slice(0, 60) }; }

// Move the stage forward. Each gate is enforced here, not in the UI.
export function advanceProject(state, projectId, toStage) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  const want = STAGES.indexOf(toStage);
  if (want < 0) return { ok: false, errors: ['Unknown stage.'], state };
  const errors = [];
  if (want >= STAGES.indexOf('passage')) {
    const v = validatePassage(p.passage);
    if (!v.ok) errors.push(...v.errors);
    if (want > STAGES.indexOf('passage') && !p.passage?.approved) errors.push('The passage must be confirmed first.');
  }
  if (want >= STAGES.indexOf('production')) {
    if (p.source.permission !== 'allowed') errors.push('The source permission must be recorded as allowed before production.');
  }
  if (want >= STAGES.indexOf('writing')) {
    if (p.production.status !== 'ready' || !p.production.asset) errors.push('Production must be marked ready with an attached exported asset.');
  }
  if (want >= STAGES.indexOf('quality')) {
    const w = checkWriting(p);
    if (!w.ok) errors.push(...w.errors);
  }
  if (want >= STAGES.indexOf('approval')) {
    const q = runAutoQc(p);
    if (!q.autoPass) errors.push(...q.failedDetails);
    const missing = QC_ITEMS.filter(i => i.manual && !p.qc?.manual?.[i.id]).map(i => `${i.label} is not confirmed.`);
    if (missing.length) errors.push(...missing);
  }
  if (want >= STAGES.indexOf('scheduled')) {
    if (p.approval.status !== 'approved') errors.push('The user has not approved this project.');
  }
  if (errors.length) return { ok: false, errors, state };
  const stage = STAGES[Math.max(want, STAGES.indexOf(p.stage))];
  const projects = (state.projects || []).map(x => x.id === projectId ? pushHistory({ ...x, stage }, 'stage', `Moved to ${STAGE_LABEL[stage]}.`) : x);
  return { ok: true, state: { ...state, projects, history: logEvent(state, 'stage', `${p.taskId} → ${STAGE_LABEL[stage]}`) } };
}

export function confirmPassage(state, projectId, passage) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  const next = { surah: Number(passage?.surah ?? p.passage.surah), ayahFrom: Number(passage?.ayahFrom ?? p.passage.ayahFrom), ayahTo: Number(passage?.ayahTo ?? p.passage.ayahTo) };
  const v = validatePassage(next);
  if (!v.ok) return { ok: false, errors: v.errors, state };
  const projects = (state.projects || []).map(x => x.id === projectId
    ? pushHistory({ ...x, passage: { ...next, approved: true }, stage: STAGES[Math.max(STAGES.indexOf(x.stage), STAGES.indexOf('passage'))], source: { ...x.source, surah: next.surah, ayahFrom: next.ayahFrom, ayahTo: next.ayahTo } }, 'passage', `Passage confirmed: ${referenceOf(next)}.`)
    : x);
  return { ok: true, state: { ...state, projects } };
}

export function setProduction(state, projectId, patch) {
  const projects = (state.projects || []).map(p => {
    if (p.id !== projectId) return p;
    const production = { ...p.production, ...patch };
    const stage = production.status === 'ready' && STAGES.indexOf(p.stage) < STAGES.indexOf('writing') ? 'production' : p.stage;
    return pushHistory({ ...p, production, stage }, 'production', `Production: ${production.status}${production.mediaId ? ` (${production.mediaId})` : ''}.`);
  });
  return { ...state, projects };
}

// Asset record: only a real exported file (bytes or base64) may be attached.
export function attachAsset(state, projectId, asset) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  const errors = [];
  if (!asset || typeof asset !== 'object') errors.push('An asset record is required.');
  else {
    if (!(Number(asset.bytes) > 0)) errors.push('Asset size must be greater than zero.');
    if (!/^(video\/(mp4|quicktime|webm)|image\/(png|jpeg|gif|webp))$/.test(String(asset.mimeType || ''))) errors.push('Asset must be an mp4/webm/mov video or png/jpeg/gif/webp image.');
    if (!(Number(asset.width) > 0) || !(Number(asset.height) > 0)) errors.push('Asset width and height are required.');
    if (!(Number(asset.durationSec) > 0)) errors.push('Asset duration is required.');
    if (!String(asset.sourceRef || '').trim()) errors.push('Asset must record which approved source it was made from.');
  }
  if (errors.length) return { ok: false, errors, state };
  const rec = { id: asset.id || `asset-${Date.now().toString(36)}`, mimeType: asset.mimeType, bytes: Number(asset.bytes), width: Number(asset.width), height: Number(asset.height), durationSec: Number(asset.durationSec), hasAudio: asset.hasAudio !== false, base64: String(asset.base64 || ''), sourceRef: String(asset.sourceRef), bufferAssetId: asset.bufferAssetId || null, filename: String(asset.filename || ''), mediaId: asset.mediaId || null, preset: asset.preset || null, startSec: Number.isInteger(asset.startSec) ? asset.startSec : null, createdAt: new Date().toISOString() };
  const projects = (state.projects || []).map(x => x.id === projectId ? pushHistory({ ...x, production: { ...x.production, asset: rec, status: 'ready' }, stage: STAGES[Math.max(STAGES.indexOf(x.stage), STAGES.indexOf('production'))] }, 'asset', `Asset attached: ${rec.mimeType} ${rec.width}×${rec.height}, ${rec.durationSec}s, ${rec.bytes} B.`) : x);
  return { ok: true, asset: rec, state: { ...state, projects } };
}

// ── production: FFmpeg runner renders (Stage 2) ──────────────────────────────
// Production House drives the existing runner host with `ffmpeg.probe` and
// `ffmpeg.transcode`. The runner only accepts media *ids* from its own
// RUNNER_MEDIA_ALLOW list and fixed presets — the browser never sends a URL, a
// path, a filter or a codec. These rules decide when a render is allowed and
// turn a real transcode result into an honest asset record.
export const RENDER_PRESET = { id: 'vertical-9x16', width: 720, height: 1280, maxSeconds: 12, minSeconds: 5, maxBytes: 1200 * 1024, mime: 'video/mp4' };
export const MEDIA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MAX_START_SEC = 3600;
// Base64 that decodes to this many bytes (ignoring whitespace/URL-safe alphabet).
export function base64Bytes(text) {
  const s = String(text || '').replace(/\s+/g, '');
  if (!s || /[^A-Za-z0-9+/=_-]/.test(s)) return -1;
  const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0;
  return Math.floor((s.length * 3) / 4) - pad;
}
// Read-only facts from an `ffmpeg.probe` result (never trusts free-form fields).
export function probeFacts(probe) {
  if (!probe || typeof probe !== 'object') return { ok: false, errors: ['No probe result yet.'] };
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const video = streams.find(s => s && s.codecType === 'video') || null;
  const audio = streams.find(s => s && s.codecType === 'audio') || null;
  const durationSec = Number(probe.format?.durationSec);
  return {
    ok: true,
    media: typeof probe.media === 'string' ? probe.media : null,
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
    width: Number(video?.width) > 0 ? Number(video.width) : null,
    height: Number(video?.height) > 0 ? Number(video.height) : null,
    videoCodec: video?.codecName || null, frameRate: video?.frameRate || null,
    hasVideo: !!video, hasAudio: !!audio,
    sizeBytes: Number(probe.format?.sizeBytes) > 0 ? Number(probe.format.sizeBytes) : null,
  };
}
// Gate: may Production House render this project at all?
export function planRender(project, mediaId, startSec = 0) {
  const errors = [];
  if (!project) return { ok: false, errors: ['Unknown project.'], startSec: 0 };
  if (project.source?.permission !== 'allowed') errors.push('The source permission must be recorded as allowed before production.');
  if (project.source?.permission === 'allowed' && !String(project.source?.permissionNote || '').trim()) errors.push('The permission note (how permission was obtained) is required before production.');
  const pv = validatePassage(project.passage);
  if (!pv.ok) errors.push(...pv.errors);
  if (project.passage?.approved !== true) errors.push('The passage must be confirmed before production.');
  const id = String(mediaId || '').trim();
  if (!MEDIA_ID_RE.test(id)) errors.push('Pick a media id that is allowlisted on the runner host (RUNNER_MEDIA_ALLOW).');
  const st = Number(startSec === '' || startSec === null || startSec === undefined ? 0 : startSec);
  if (!Number.isInteger(st) || st < 0 || st > MAX_START_SEC) errors.push(`Start offset must be a whole number of seconds from 0 to ${MAX_START_SEC}.`);
  return { ok: errors.length === 0, errors, startSec: Number.isInteger(st) ? st : 0, mediaId: id };
}
// Gate: is the probed source usable for a 9:16 recitation clip?
export function checkRenderProbe(facts, startSec = 0) {
  const errors = [];
  if (!facts || facts.ok !== true) return { ok: false, errors: ['Probe the source first.'] };
  if (!facts.hasVideo) errors.push('The source has no video stream — a 9:16 clip needs the recitation video.');
  if (!facts.hasAudio) errors.push('The source has no audio stream — a recitation clip must keep its audio.');
  if (!(facts.durationSec > 0)) errors.push('The source duration is unknown.');
  else {
    if (facts.durationSec < RENDER_PRESET.minSeconds) errors.push(`The source is only ${facts.durationSec}s long; clips need at least ${RENDER_PRESET.minSeconds}s.`);
    const remaining = facts.durationSec - (Number(startSec) || 0);
    if (remaining < RENDER_PRESET.minSeconds) errors.push(`Starting at ${Number(startSec) || 0}s leaves less than ${RENDER_PRESET.minSeconds}s of source.`);
  }
  const expectedDurationSec = facts.durationSec > 0 ? Math.round(Math.min(RENDER_PRESET.maxSeconds, Math.max(0, facts.durationSec - (Number(startSec) || 0))) * 10) / 10 : 0;
  return { ok: errors.length === 0, errors, expectedDurationSec };
}
// Turn a real `ffmpeg.transcode` result into an asset record for attachAsset.
// Only the fixed vertical-9x16 preset is accepted, and the bytes must match.
export function assetFromRender({ project, mediaId, startSec = 0, facts, result }) {
  const plan = planRender(project, mediaId, startSec);
  if (!plan.ok) return { ok: false, errors: plan.errors };
  const chk = checkRenderProbe(facts, plan.startSec);
  if (!chk.ok) return { ok: false, errors: chk.errors };
  const r = result && typeof result === 'object' ? result : {};
  const errors = [];
  if (r.preset !== RENDER_PRESET.id) errors.push(`The runner did not use the ${RENDER_PRESET.id} preset.`);
  if (r.mime !== RENDER_PRESET.mime) errors.push('The rendered file is not an MP4 video.');
  if (Number(r.width) !== RENDER_PRESET.width || Number(r.height) !== RENDER_PRESET.height) errors.push(`The rendered clip must be ${RENDER_PRESET.width}×${RENDER_PRESET.height}.`);
  const bytes = Number(r.bytes);
  const decoded = base64Bytes(r.base64);
  if (!(bytes > 0)) errors.push('The rendered file is empty.');
  if (decoded < 0) errors.push('The rendered file bytes are missing or not base64.');
  else if (bytes > 0 && decoded !== bytes) errors.push(`The rendered file size does not match its bytes (${decoded} ≠ ${bytes}).`);
  if (bytes > RENDER_PRESET.maxBytes) errors.push(`The rendered clip is ${Math.ceil(bytes / 1024)} KB, over the ${Math.floor(RENDER_PRESET.maxBytes / 1024)} KB limit. Choose a different start or a shorter source.`);
  if (r.media !== plan.mediaId) errors.push('The runner rendered a different media id than requested.');
  if (r.startSec !== undefined && Number(r.startSec) !== plan.startSec) errors.push('The runner rendered a different start offset than requested.');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    asset: {
      mimeType: RENDER_PRESET.mime, width: RENDER_PRESET.width, height: RENDER_PRESET.height,
      durationSec: chk.expectedDurationSec, bytes, base64: String(r.base64), hasAudio: true,
      sourceRef: `media:${plan.mediaId} · ${project.source.url}`,
      filename: `${project.taskId}-vertical-9x16.mp4`, mediaId: plan.mediaId, preset: RENDER_PRESET.id, startSec: plan.startSec,
    },
  };
}

// ── writing ──────────────────────────────────────────────────────────────────
export function setDraft(state, projectId, platform, patch) {
  if (!PLATFORMS.includes(platform)) return state;
  const projects = (state.projects || []).map(p => p.id === projectId
    ? pushHistory({ ...p, writing: { ...p.writing, [platform]: { ...(p.writing?.[platform] || emptyDraft()), ...patch, draftedBy: null, status: 'draft' } } }, 'writing', `Caption draft updated for ${platform}.`)
    : p);
  return { ...state, projects };
}

const HASHTAG_RE = /#[A-Za-z0-9_\u0600-\u06FF]+/g;
export function parseHashtags(text) { return [...new Set(String(text || '').match(HASHTAG_RE) || [])]; }
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

// Caption rules: every filled platform caption must carry the project's exact
// reference, stay inside the platform limit, keep hashtags within bounds, and
// may only contain Arabic when the user marked the Arabic as copy-pasted from
// a trusted source (never invented by an agent).
export function checkWriting(project) {
  const errors = [];
  const ref = referenceOf(project.passage);
  const filled = [];
  for (const platform of PLATFORMS) {
    const d = project.writing?.[platform];
    const caption = String(d?.caption || '').trim();
    if (!caption) continue;
    filled.push(platform);
    const limit = TEXT_LIMITS[platform];
    if (caption.length > limit) errors.push(`${platform}: caption is ${caption.length} chars (limit ${limit}).`);
    if (!caption.includes(ref)) errors.push(`${platform}: caption must include the exact reference “${ref}”.`);
    const tags = parseHashtags(caption);
    if (tags.length > MAX_HASHTAGS[platform]) errors.push(`${platform}: ${tags.length} hashtags (limit ${MAX_HASHTAGS[platform]}).`);
    if (ARABIC_RE.test(caption) && d.arabicSource !== 'trusted-copy') errors.push(`${platform}: Arabic text is only allowed when marked as copied from a trusted source.`);
    const tr = String(d.translation || '').trim();
    if (tr && !String(d.translationSource || '').trim()) errors.push(`${platform}: a translation needs its source (e.g. “Sahih International”).`);
  }
  if (!filled.length) errors.push('Write at least one platform caption before quality control.');
  return { ok: errors.length === 0, errors, platforms: filled, reference: ref };
}

// ── quality control ──────────────────────────────────────────────────────────
// Auto checks are computed from the records. Manual checks must be ticked by a
// person (or an agent whose answer the user can see) before approval.
export const QC_ITEMS = [
  { id: 'recitation', label: 'Recitation and passage match the selected source', manual: true },
  { id: 'arabic', label: 'Arabic spelling and verse accuracy checked against a mushaf', manual: true },
  { id: 'translation', label: 'Translation (if any) is from a trusted source and attributed', manual: true },
  { id: 'audio', label: 'Audio is clear and at a comfortable level', manual: true },
  { id: 'video', label: 'Video is clear, no artefacts or burnt-in errors', manual: true },
  { id: 'caption', label: 'Captions and references are correct and match the passage', manual: true },
  { id: 'attribution', label: 'Reciter and source attribution is present', manual: true },
];

export function runAutoQc(project) {
  const checks = [];
  const add = (id, label, pass, detail = '') => checks.push({ id, label, pass: !!pass, detail });
  const ref = referenceOf(project.passage);
  const pv = validatePassage(project.passage);
  add('reference_valid', 'Reference is a real surah and ayah range', pv.ok, pv.ok ? ref : pv.errors.join(' '));
  add('passage_confirmed', 'Passage confirmed by the user', !!project.passage?.approved, project.passage?.approved ? ref : 'Not confirmed');
  add('permission_allowed', 'Source permission recorded as allowed', project.source?.permission === 'allowed' && !!String(project.source?.permissionNote || '').trim(), `${project.source?.permission || 'pending'}${project.source?.permissionNote ? ' — ' + project.source.permissionNote : ''}`);
  add('permission_note', 'Permission note explains how it was obtained', !!String(project.source?.permissionNote || '').trim());
  add('attribution', 'Reciter and attribution present', !!String(project.source?.reciter || '').trim() && !!String(project.source?.attribution || '').trim(), project.source?.attribution || 'No attribution recorded');
  const a = project.production?.asset;
  add('asset_exported', 'An exported asset is attached', !!a && Number(a.bytes) > 0, a ? `${a.mimeType} ${a.bytes} B` : 'No asset');
  if (a) {
    add('asset_vertical', 'Aspect ratio is 9:16 (vertical)', Math.abs((a.width / a.height) - (9 / 16)) < 0.02, `${a.width}×${a.height}`);
    add('asset_duration', 'Duration is between 5 and 90 seconds', a.durationSec >= 5 && a.durationSec <= 90, `${a.durationSec}s`);
    add('asset_audio', 'Asset contains audio', a.hasAudio !== false);
    add('asset_source', 'Asset records the approved source it was made from', !!String(a.sourceRef || '').trim(), a.sourceRef || '');
  } else {
    add('asset_vertical', 'Aspect ratio is 9:16 (vertical)', false, 'No asset');
    add('asset_duration', 'Duration is between 5 and 90 seconds', false, 'No asset');
    add('asset_audio', 'Asset contains audio', false, 'No asset');
    add('asset_source', 'Asset records the approved source it was made from', false, 'No asset');
  }
  const w = checkWriting(project);
  add('captions', 'At least one caption passes the writing rules', w.ok, w.ok ? `${w.platforms.join(', ')} include “${ref}”` : w.errors.slice(0, 2).join(' '));
  for (const platform of PLATFORMS) {
    const caption = String(project.writing?.[platform]?.caption || '').trim();
    if (!caption) continue;
    add(`writing_${platform}`, `${platform} caption is complete`, caption.includes(ref) && caption.length <= TEXT_LIMITS[platform], `${caption.length} chars`);
  }
  const failed = checks.filter(c => !c.pass);
  return { checks, autoPass: failed.length === 0, failedDetails: failed.map(c => `${c.label}${c.detail ? ` — ${c.detail}` : ''}`), checkedAt: new Date().toISOString() };
}

export function recordQc(state, projectId) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  const auto = runAutoQc(p);
  const manual = p.qc?.manual || {};
  const manualLeft = QC_ITEMS.filter(i => i.manual && !manual[i.id]);
  const passed = auto.autoPass && manualLeft.length === 0;
  const qc = { auto: auto.checks, manual, result: passed ? 'passed' : 'failed', checkedAt: auto.checkedAt };
  const projects = (state.projects || []).map(x => x.id === projectId
    ? pushHistory({ ...x, qc, stage: passed ? STAGES[Math.max(STAGES.indexOf(x.stage), STAGES.indexOf('quality'))] : x.stage }, 'qc', passed ? 'Quality control passed.' : `Quality control failed: ${auto.failedDetails.length} auto, ${manualLeft.length} manual open.`)
    : x);
  return { ok: true, passed, failedDetails: auto.failedDetails, manualLeft: manualLeft.map(i => i.label), state: { ...state, projects, history: logEvent(state, 'qc', `${p.taskId} QC ${passed ? 'passed' : 'failed'}`) } };
}

export function setQcManual(state, projectId, itemId, value) {
  const item = QC_ITEMS.find(i => i.id === itemId);
  if (!item?.manual) return state;
  const projects = (state.projects || []).map(p => p.id === projectId
    ? { ...p, qc: { ...p.qc, manual: { ...(p.qc?.manual || {}), [itemId]: !!value } } } : p);
  return { ...state, projects };
}

// ── approval ─────────────────────────────────────────────────────────────────
export function requestApproval(state, projectId) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  const auto = runAutoQc(p);
  const manualLeft = QC_ITEMS.filter(i => i.manual && !p.qc?.manual?.[i.id]);
  const errors = [...auto.failedDetails, ...manualLeft.map(i => `${i.label} is not confirmed.`)];
  if (errors.length) return { ok: false, errors, state };
  const projects = (state.projects || []).map(x => x.id === projectId
    ? pushHistory({ ...x, approval: { status: 'requested', by: null, at: null, note: '' }, stage: STAGES[Math.max(STAGES.indexOf(x.stage), STAGES.indexOf('approval'))] }, 'approval', 'Sent for user approval.')
    : x);
  return { ok: true, state: { ...state, projects, history: logEvent(state, 'approval', `${p.taskId} sent for approval`) } };
}

// The user's decision. Only an approved project can ever reach Buffer.
export function decideApproval(state, projectId, decision, note = '', by = 'user') {
  if (!['approved', 'rejected'].includes(decision)) return { ok: false, errors: ['Decision must be approved or rejected.'], state };
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  if (p.approval?.status === 'not_requested') return { ok: false, errors: ['Nothing has been sent for approval yet.'], state };
  if (decision === 'approved') {
    const auto = runAutoQc(p);
    const manualLeft = QC_ITEMS.filter(i => i.manual && !p.qc?.manual?.[i.id]);
    if (!auto.autoPass || manualLeft.length) return { ok: false, errors: ['Quality control is incomplete or failing.'], state };
  }
  const approval = { status: decision, by, at: new Date().toISOString(), note: String(note || '').trim().slice(0, 300) };
  const projects = (state.projects || []).map(x => x.id === projectId ? pushHistory({ ...x, approval }, 'approval', decision === 'approved' ? 'Approved by the user.' : `Rejected: ${approval.note || 'no note'}.`) : x);
  return { ok: true, state: { ...state, projects, history: logEvent(state, 'approval', `${p.taskId} ${decision} by ${by}`) } };
}

// ── scheduling records ───────────────────────────────────────────────────────
export function scheduledCount(state, channelId) {
  return (state.projects || []).reduce((n, p) => n + (p.posts || []).filter(x => x.channelId === channelId && x.status === 'scheduled').length, 0);
}
export function findDuplicate(state, key) {
  for (const p of state.projects || []) for (const post of p.posts || []) if (post.dedupeKey === key && ['draft', 'scheduled', 'sent'].includes(post.status)) return { projectId: p.id, post };
  return null;
}

export function canSchedule(state, projectId, channelId, caption, dueAt) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, error: 'Unknown project.' };
  if (p.approval?.status !== 'approved') return { ok: false, error: 'The project is not approved.' };
  if (!String(caption || '').trim()) return { ok: false, error: 'A caption is required.' };
  if (scheduledCount(state, channelId) >= SCHEDULED_CAP) return { ok: false, error: `This channel already has ${SCHEDULED_CAP} scheduled posts (Buffer Free limit).` };
  const key = postDedupeKey({ channelId, mediaId: p.production?.asset?.id || '', caption, dueAt });
  const dup = findDuplicate(state, key);
  if (dup) return { ok: false, error: `Duplicate: this exact post already exists (${dup.post.postId || 'draft'}).`, duplicateOf: dup.post.postId || null };
  return { ok: true, dedupeKey: key };
}

export function recordPost(state, projectId, post) {
  const p = (state.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, error: 'Unknown project.', state };
  if (p.approval?.status !== 'approved') return { ok: false, error: 'The project is not approved.', state };
  const rec = {
    id: `post-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    channelId: String(post.channelId), platform: String(post.platform || ''), service: String(post.service || post.platform || ''),
    postId: post.postId || null, status: post.status || 'draft', dueAt: post.dueAt || null,
    caption: String(post.caption || ''), dedupeKey: post.dedupeKey || '',
    bufferAssetId: post.bufferAssetId || null, error: post.error || null, at: new Date().toISOString(),
  };
  if (rec.dedupeKey && findDuplicate(state, rec.dedupeKey) && rec.status !== 'failed') return { ok: false, error: 'Duplicate post refused.', state };
  const posts = [...(p.posts || []), rec];
  const stage = rec.status === 'scheduled' ? 'scheduled' : p.stage;
  const projects = (state.projects || []).map(x => x.id === projectId ? pushHistory({ ...x, posts, stage }, 'buffer', rec.error ? `Buffer error on ${rec.platform}: ${rec.error}` : `Buffer ${rec.status} on ${rec.platform}${rec.postId ? ` (${rec.postId})` : ''}.`) : x);
  return { ok: true, post: rec, state: { ...state, projects, history: logEvent(state, 'buffer', `${p.taskId}: ${rec.platform} ${rec.status}`) } };
}

// ── Buffer channel cache ─────────────────────────────────────────────────────
export function setBufferChannels(state, channels, meta = {}) {
  const list = (Array.isArray(channels) ? channels : []).filter(c => c && typeof c.id === 'string').map(c => ({
    id: c.id, name: String(c.name || c.displayName || c.id), displayName: String(c.displayName || c.name || c.id),
    service: String(c.service || '').toLowerCase(), avatar: typeof c.avatar === 'string' ? c.avatar : null, isQueuePaused: !!c.isQueuePaused,
    supported: PLATFORMS.includes(String(c.service || '').toLowerCase()),
  }));
  return { ...state, buffer: { ...state.buffer, channels: list, lastCheckedAt: new Date().toISOString(), ...(meta.organizationId ? { orgId: meta.organizationId } : {}) } };
}

// ── saved-state normalisation (old saves keep working) ───────────────────────
export function normChannelState(raw) {
  const base = emptyChannelState();
  if (!raw || typeof raw !== 'object') return base;
  const projects = (Array.isArray(raw.projects) ? raw.projects : []).filter(p => p && typeof p === 'object' && p.id).map(p => ({
    id: String(p.id), taskId: String(p.taskId || p.id), title: String(p.title || 'Untitled project').slice(0, 120),
    createdAt: p.createdAt || null, stage: STAGES.includes(p.stage) ? p.stage : 'discovery',
    assigned: { ...baseProjectAssigned(), ...(p.assigned || {}) },
    source: { id: String(p.source?.id || ''), url: String(p.source?.url || ''), title: String(p.source?.title || ''), reciter: String(p.source?.reciter || ''), surah: Number(p.source?.surah) || 0, ayahFrom: Number(p.source?.ayahFrom) || 0, ayahTo: Number(p.source?.ayahTo) || 0, permission: PERMISSIONS.includes(p.source?.permission) ? p.source.permission : 'pending', permissionNote: String(p.source?.permissionNote || ''), attribution: String(p.source?.attribution || '') },
    passage: { surah: Number(p.passage?.surah) || 0, ayahFrom: Number(p.passage?.ayahFrom) || 0, ayahTo: Number(p.passage?.ayahTo) || 0, approved: !!p.passage?.approved },
    production: { status: ['not_started', 'planning', 'rendering', 'ready', 'failed'].includes(p.production?.status) ? p.production.status : 'not_started', plan: String(p.production?.plan || ''), mediaId: p.production?.mediaId || null, asset: p.production?.asset && typeof p.production.asset === 'object' ? p.production.asset : null, notes: String(p.production?.notes || '') },
    writing: { instagram: normDraft(p.writing?.instagram), tiktok: normDraft(p.writing?.tiktok), pinterest: normDraft(p.writing?.pinterest) },
    qc: { auto: Array.isArray(p.qc?.auto) ? p.qc.auto : [], manual: p.qc?.manual && typeof p.qc.manual === 'object' ? p.qc.manual : {}, manualSource: p.qc?.manualSource && typeof p.qc.manualSource === 'object' ? normManualSource(p.qc.manualSource) : {}, result: p.qc?.result || null, checkedAt: p.qc?.checkedAt || null },
    approval: { status: ['not_requested', 'requested', 'approved', 'rejected'].includes(p.approval?.status) ? p.approval.status : 'not_requested', by: p.approval?.by || null, at: p.approval?.at || null, note: String(p.approval?.note || '') },
    agentProposals: Array.isArray(p.agentProposals) ? p.agentProposals.filter(x => x && x.id && x.kind).slice(0, 12).map(normProposal) : [],
    posts: Array.isArray(p.posts) ? p.posts.filter(x => x && x.channelId).slice(0, 60) : [],
    history: Array.isArray(p.history) ? p.history.filter(h => h && h.text).slice(0, 60) : [],
  }));
  return {
    version: 1,
    projects,
    buffer: { channels: Array.isArray(raw.buffer?.channels) ? raw.buffer.channels.filter(c => c && c.id) : [], lastCheckedAt: raw.buffer?.lastCheckedAt || null, orgId: raw.buffer?.orgId || null, organizations: Array.isArray(raw.buffer?.organizations) ? raw.buffer.organizations : [] },
    discoverySuggestions: Array.isArray(raw.discoverySuggestions) ? raw.discoverySuggestions.filter(x => x && x.id && x.kind === 'discovery_research').slice(0, 12).map(normProposal) : [],
    history: Array.isArray(raw.history) ? raw.history.filter(h => h && h.text).slice(0, 120) : [],
  };
}
function baseProjectAssigned() { return { discovery: 'Discovery House', production: 'Production House', writing: 'Writing House', quality: 'Quality Control House', publishing: 'Publishing House' }; }
function normDraft(d) {
  const by = d?.draftedBy && typeof d.draftedBy === 'object' ? d.draftedBy : null;
  return {
    caption: String(d?.caption || ''), hashtags: String(d?.hashtags || ''), translation: String(d?.translation || ''), translationSource: String(d?.translationSource || ''), reference: String(d?.reference || ''), arabicSource: d?.arabicSource === 'trusted-copy' ? 'trusted-copy' : '',
    draftedBy: by ? { agentId: String(by.agentId || ''), agentName: String(by.agentName || ''), model: by.model && typeof by.model === 'object' ? { provider: String(by.model.provider || ''), modelId: String(by.model.modelId || ''), name: String(by.model.name || '') } : null, simulated: !!by.simulated, at: by.at || null, proposalId: by.proposalId || null } : null,
    status: ['empty', 'draft', 'ready'].includes(d?.status) ? d.status : 'empty',
  };
}
// Agent proposals (Stage 3) are stored as plain records; anything malformed is
// dropped rather than trusted. Applied/rejected proposals stay as history.
function normProposal(x) {
  const items = Array.isArray(x.items) ? x.items.filter(i => i && typeof i === 'object').slice(0, 8) : [];
  return {
    id: String(x.id), kind: String(x.kind), at: x.at || null,
    agentId: String(x.agentId || ''), agentName: String(x.agentName || 'Agent'),
    model: x.model && typeof x.model === 'object' ? { provider: String(x.model.provider || ''), modelId: String(x.model.modelId || ''), name: String(x.model.name || '') } : null,
    simulated: !!x.simulated, platform: PLATFORMS.includes(x.platform) ? x.platform : null,
    raw: String(x.raw || '').slice(0, 6000),
    items, rejected: Array.isArray(x.rejected) ? x.rejected.filter(r => r && typeof r === 'object').slice(0, 8) : [],
    missing: Array.isArray(x.missing) ? x.missing.map(String).slice(0, 12) : [],
    errors: Array.isArray(x.errors) ? x.errors.map(String).slice(0, 4) : [],
    status: ['pending', 'applied', 'rejected'].includes(x.status) ? x.status : 'pending',
    appliedItem: Number.isInteger(x.appliedItem) ? x.appliedItem : null,
    appliedAt: x.appliedAt || null, rejectedAt: x.rejectedAt || null, usedProjectId: x.usedProjectId || null,
  };
}
function normManualSource(src) {
  const out = {};
  for (const key of Object.keys(src)) {
    const v = src[key];
    if (!v || typeof v !== 'object' || v.from !== 'agent') continue;
    out[key] = { from: 'agent', agentId: String(v.agentId || ''), agentName: String(v.agentName || ''), model: v.model && typeof v.model === 'object' ? { provider: String(v.model.provider || ''), modelId: String(v.model.modelId || ''), name: String(v.model.name || '') } : null, simulated: !!v.simulated, verdict: ['pass', 'fail', 'unclear'].includes(v.verdict) ? v.verdict : 'unclear', note: String(v.note || '').slice(0, 240), at: v.at || null, acceptedBy: String(v.acceptedBy || 'user') };
  }
  return out;
}
