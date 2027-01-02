// Side Hustle storage + real-world wiring for the Manager loop.
// The crew keeps its OWN save (ai-hustle-v1) — it never touches the village
// save (ai-village-v1). Clip MP4 bytes are too large for localStorage, so they
// live in IndexedDB (with an in-memory copy for the current tab).
import { normHustleState, emptyHustleState } from './hustle.js';

export const HUSTLE_LS_KEY = 'ai-hustle-v1';
const CLIP_DB = 'ai-hustle-clips';
const CLIP_STORE = 'clips';
const memClips = new Map();

export function loadHustle() {
  try {
    const raw = localStorage.getItem(HUSTLE_LS_KEY);
    if (!raw) return emptyHustleState();
    return normHustleState(JSON.parse(raw));
  } catch { return emptyHustleState(); }
}
export function saveHustle(state) {
  try { localStorage.setItem(HUSTLE_LS_KEY, JSON.stringify(normHustleState(state))); } catch { /* quota — state is small (no clip bytes) */ }
}

function openDb() {
  return new Promise((resolve, reject) => {
    try {
      if (typeof indexedDB === 'undefined') { reject(new Error('no indexedDB')); return; }
      const req = indexedDB.open(CLIP_DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(CLIP_STORE)) req.result.createObjectStore(CLIP_STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (e) { reject(e); }
  });
}
export async function saveClipBytes(itemId, base64) {
  memClips.set(itemId, base64);
  try {
    const db = await openDb();
    await new Promise((res, rej) => {
      const tx = db.transaction(CLIP_STORE, 'readwrite');
      tx.objectStore(CLIP_STORE).put(base64, itemId);
      tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
    });
    db.close();
  } catch { /* IndexedDB unavailable (private mode) → memory only for this tab */ }
}
export async function loadClipBytes(itemId) {
  if (memClips.has(itemId)) return memClips.get(itemId);
  try {
    const db = await openDb();
    const v = await new Promise((res, rej) => {
      const tx = db.transaction(CLIP_STORE, 'readonly');
      const r = tx.objectStore(CLIP_STORE).get(itemId);
      r.onsuccess = () => res(r.result || null); r.onerror = () => rej(r.error);
    });
    db.close();
    if (typeof v === 'string' && v) { memClips.set(itemId, v); return v; }
  } catch { /* fall through */ }
  return null;
}
export async function deleteClipBytes(itemId) {
  memClips.delete(itemId);
  try {
    const db = await openDb();
    await new Promise((res) => {
      const tx = db.transaction(CLIP_STORE, 'readwrite');
      tx.objectStore(CLIP_STORE).delete(itemId);
      tx.oncomplete = () => res(); tx.onerror = () => res();
    });
    db.close();
  } catch { /* ignore */ }
}

async function requestJson(path, init = {}) {
  try {
    const res = await fetch(path, { ...init, headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) } });
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok || !json || json.ok === false) {
      return { ok: false, error: json?.error || `http_${res.status}`, code: json?.error || null, message: json?.message || json?.error || `Request failed (HTTP ${res.status}).` };
    }
    return { ok: true, ...json };
  } catch (err) {
    return { ok: false, error: 'network_error', message: String(err?.message || err || 'Network error') };
  }
}
const postJson = (path, body) => requestJson(path, { method: 'POST', body: JSON.stringify(body) });

// The real-world hands the Manager loop calls. Every call goes through the
// Cloudflare Worker; keys stay on the server.
export function makeHustleIo() {
  return {
    // Researcher: video → quran-karim.org, audio → haramain.info, oncam → Dailymotion,
    // haram → Aloula (all fetched by the Worker).
    search: async ({ kind, exclude }) => {
      const k = ['audio', 'video', 'oncam', 'haram'].includes(kind) ? kind : 'video';
      const r = await postJson('api/sources/search', { kind: k, exclude: Array.isArray(exclude) ? exclude : [] });
      return r.ok ? { ok: true, candidates: Array.isArray(r.candidates) ? r.candidates : [], kind: r.kind || k } : { ok: false, error: r.message || r.error };
    },
    // Editor: one runner tool per source. Only the fixed media path + cut (and the
    // factual caption lines for audio) are sent — never a URL, filter or codec.
    clip: async (a = {}) => {
      const source = a.source || 'youtube';
      const toolId = source === 'qurankarim' ? 'clip.video' : source === 'haramain' ? 'clip.audio' : source === 'dailymotion' ? 'clip.dailymotion' : source === 'aloula' ? 'clip.aloula' : 'clip.youtube';
      const args = source === 'haramain'
        ? { path: a.mediaPath, startSec: a.startSec, durationSec: a.durationSec, lines: Array.isArray(a.lines) ? a.lines : [] }
        : source === 'qurankarim' || source === 'dailymotion' || source === 'aloula'
          ? { path: a.mediaPath, startSec: source === 'aloula' ? 0 : a.startSec, durationSec: a.durationSec }
          : { videoId: a.videoId, startSec: a.startSec, durationSec: a.durationSec };
      const r = await postJson('api/tools/run', { toolId, args });
      if (!r.ok || !r.result) return { ok: false, error: r.message || r.error || 'The clip job failed.' };
      return { ok: true, clip: r.result };
    },
    saveClip: saveClipBytes,
    loadClip: loadClipBytes,
    upload: async ({ filename, base64 }) => {
      const r = await postJson('api/buffer/upload', { filename, base64 });
      return r.ok && r.asset?.id ? { ok: true, assetId: r.asset.id } : { ok: false, error: r.message || r.error || 'Upload failed.' };
    },
    createPost: async ({ channelId, assetId, text, mode }) => {
      const r = await postJson('api/buffer/posts', { channelId, text, mode: mode || 'queue', assets: [{ kind: 'video', id: assetId }] });
      return r.ok && r.post?.id ? { ok: true, post: r.post } : { ok: false, error: r.message || r.error || 'Buffer refused the post.', code: r.code || null };
    },
    // Live count of scheduled posts per channel from Buffer (the 10-slot cap).
    queueStatus: async () => {
      const r = await requestJson('api/buffer/scheduled');
      if (!r.ok) return { ok: false, error: r.message || r.error || 'Could not read Buffer’s queue.' };
      return { ok: true, perChannel: r.perChannel && typeof r.perChannel === 'object' ? r.perChannel : {}, cap: Number(r.scheduledCap) || 10 };
    },
  };
}

export async function fetchBufferChannels() {
  const r = await requestJson('api/buffer/channels');
  return r.ok && Array.isArray(r.channels) ? r.channels : [];
}
export async function fetchServiceStatus() {
  const [src, buf] = await Promise.all([requestJson('api/sources/status'), requestJson('api/buffer/status')]);
  return {
    sources: src.ok ? src.configured === true : false,
    buffer: buf.ok ? buf.configured === true : false,
    sourceList: src.ok && src.sources ? src.sources : null,
    sourcesError: src.ok ? null : (src.message || src.error),
    bufferError: buf.ok ? null : (buf.message || buf.error),
  };
}
