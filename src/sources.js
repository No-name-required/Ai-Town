// ── Side Hustle content sources (Workers-side, no browser keys) ──────────────
// Two server-friendly sites replace YouTube for the Researcher:
//
//   video → quran-karim.org   /en/videos/ lists 1080p surah recitations
//                              (Saoud Al-Shuraim, vertical 1080×1920 MP4, verseby-
//                              verse synced text). Direct download, no bot wall.
//   audio → haramain.info     daily Makkah/Madinah prayer recordings. Each page
//                              carries schema.org AudioObject metadata (title,
//                              date, duration, reciter, masjid, passage) and a
//                              direct MP3 link on mirrors.quranicaudio.com.
//
// Only the source's own metadata is used — nothing is invented: titles, reciters,
// dates, durations and the passage text are read from the page/JSON-LD itself.
// The surah name for a video comes from its file number (001 → Al-Fatihah in the
// canonical SURAH_NAMES list), never from the site's transliteration spelling.
// Every function accepts an injectable `fetchImpl` so parsing + selection can be
// tested without network access.
import { SURAH_NAMES } from './channel.js';

export class SourcesError extends Error {
  constructor(code, message, status = 502) { super(message); this.name = 'SourcesError'; this.code = code; this.status = status; }
}

export const SOURCES = {
  qurankarim: { id: 'qurankarim', kind: 'video', name: 'Quran-Karim.org', page: 'https://quran-karim.org/en/videos/' },
  haramain: { id: 'haramain', kind: 'audio', name: 'Haramain.info', page: 'https://haramain.info/' },
  dailymotion: { id: 'dailymotion', kind: 'oncam', name: 'Dailymotion (Qari on camera)', page: 'https://www.dailymotion.com/' },
  aloula: { id: 'aloula', kind: 'haram', name: 'Aloula — Qur’an TV (Masjid al-Haram live)', page: 'https://aloula.sba.sa/' },
};
export const QURANKARIM_PAGE = SOURCES.qurankarim.page;
export const HARAMAIN_SITEMAP = 'https://haramain.info/sitemap.xml';
export const QURANKARIM_HOST = 'https://quran-karim.org';
export const HARAMAIN_HOST = 'https://haramain.info';
export const AUDIO_MIRROR_HOST = 'https://mirrors.quranicaudio.com';

// ── Dailymotion (on-camera Qari) ─────────────────────────────────────────────
// Dailymotion hosts third-party re-uploads, many of which are text/graphic clips,
// not camera footage. Rather than search it automatically, only reviewed video
// ids are used (each verified from real frames to show the Qari on camera).
export const DAILYMOTION_API = 'https://api.dailymotion.com/video/';
export const DAILYMOTION_METADATA = 'https://www.dailymotion.com/player/metadata/video/';
export const DAILYMOTION_PAGE = 'https://www.dailymotion.com/';
export const DM_ID_RE = /^x[a-z0-9]{4,24}$/;
export const DM_PATH_RE = /^\/embed\/video\/(x[a-z0-9]{4,24})$/;
export const DM_CURATED = [
  { id: 'x4z40zm', reciter: 'Qari Fatih Seferagic', note: 'on camera at the microphone (Eid 2014, Al-Huda Foundation)' },
  { id: 'x8zsmwi', reciter: '', note: 'two Qaris reciting on stage, both on camera' },
];
export const DM_MIN_SOURCE_SEC = 34;
export const DM_MAX_SOURCE_SEC = 3600;

// ── Aloula (Saudi Broadcasting Authority) — live Qur'an TV ───────────────────
// aloula.sba.sa's player API returns a signed 1080p/480p HLS stream for Qur'an TV
// (Masjid al-Haram, Makkah) with a ~6 hour rewind window. A clip is cut from a
// recent moment in that window. The broadcast carries SBA channel graphics.
export const ALOULA_PLAYER_API = 'https://aloula.faulio.com/api/v1.1/channels/7/player/live';
export const ALOULA_PAGE = 'https://aloula.sba.sa/';
export const ALOULA_CHANNEL_TITLE = 'Qur’an TV — Masjid al-Haram, Makkah';
export const ALOULA_PATH_RE = /^\/aloula\/quran\/(\d{10})$/;
export const ALOULA_SEG_SEC = 6;
export const ALOULA_CLIP_SEGS = 10; // 60 s window cut from the rewind playlist
export const ALOULA_LAG_SEC = 120; // stay behind the live edge so segments are complete

export const VIDEO_BYTES_PER_SEC = 69800; // measured: 1080p HEVC ~0.56 Mbps
export const AUDIO_BYTES_PER_SEC = 16000; // 128 kbps MP3
export const VIDEO_MAX_SOURCE_SEC = 420; // keep downloads short (≤ ~30 MB for the Editor)
export const VIDEO_MIN_SOURCE_SEC = 34; // room for a 30 s clip after seeking
export const AUDIO_MIN_SOURCE_SEC = 40; // room for a 30 s clip
export const DEFAULT_LIMIT = 6;

export const QK_MEDIA_RE = /^\/media\/video\/full\/([a-z0-9_]{3,40})\/1080p\/(\d{3})_([A-Za-z0-9-]+)\.mp4$/;
export const HM_MEDIA_RE = /^\/haramain\/(\d{4})\/(\d{2})\/(makkah|madinah)\/([A-Za-z0-9_.-]{3,80})\.mp3$/;
const HARAMAIN_PAGE_RE = /^https:\/\/haramain\.info\/(\d{4})\/(\d{2})\/([a-z0-9-]{6,90})\.html$/;

const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export function jsonLdBlocks(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    try { out.push(JSON.parse(m[1].trim())); } catch { /* ignore malformed blocks */ }
  }
  return out;
}

// ── quran-karim.org ──────────────────────────────────────────────────────────
// The /en/videos/ page embeds an ItemList of VideoObject entries (name, description,
// uploadDate, contentUrl). Returns the raw entries in page order.
export function parseQuranKarimVideos(html) {
  const out = [];
  for (const block of jsonLdBlocks(html)) {
    const items = Array.isArray(block?.itemListElement) ? block.itemListElement : [];
    for (const li of items) {
      const v = li && typeof li === 'object' ? (li.item || li) : null;
      if (!v || v['@type'] !== 'VideoObject') continue;
      const contentUrl = str(v.contentUrl, 300);
      if (!contentUrl) continue;
      out.push({ name: str(v.name, 160), description: str(v.description, 400), uploadDate: str(v.uploadDate, 40), contentUrl });
    }
  }
  return out;
}

// Turn one VideoObject into a Side Hustle candidate. `bytes` is the file's
// Content-Length (HEAD) used only to estimate the duration.
export function qkCandidateFromEntry(entry, bytes) {
  let url;
  try { url = new URL(entry.contentUrl); } catch { return null; }
  if (url.origin !== QURANKARIM_HOST) return null;
  const m = url.pathname.match(QK_MEDIA_RE);
  if (!m) return null;
  const reciterKey = m[1], surah = Number(m[2]), fileBase = `${m[2]}_${m[3]}`;
  if (!(surah >= 1 && surah <= 114)) return null;
  const size = num(bytes);
  if (!(size > 0)) return null;
  const durationSec = Math.round((size / VIDEO_BYTES_PER_SEC) * 10) / 10;
  const reciter = str(String(entry.name || '').split(' - ').slice(1).join(' - '), 60) || reciterKey.replace(/_/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
  return {
    source: 'qurankarim', kind: 'video', videoId: `qk-${reciterKey}-${fileBase}`.slice(0, 96),
    url: QURANKARIM_PAGE, title: `Surah ${SURAH_NAMES[surah - 1]} — ${reciter}`.slice(0, 160),
    channelTitle: reciter, channelId: 'quran-karim.org', reciter,
    durationSec, license: 'user-source',
    attribution: `${reciter} · Quran-Karim.org — ${QURANKARIM_PAGE}`.slice(0, 200),
    mediaPath: url.pathname, publishedAt: entry.uploadDate || null, description: str(entry.description, 300),
  };
}

// ── haramain.info ────────────────────────────────────────────────────────────
// sitemap.xml is a sitemap index pointing at /sitemaps/YYYY.xml (newest year first).
export function parseSitemapIndex(xml) {
  const out = [];
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    const u = m[1].match(/^https:\/\/haramain\.info\/sitemaps\/(\d{4})\.xml$/);
    if (u) out.push({ year: Number(u[1]), url: m[1] });
  }
  return out.sort((a, b) => b.year - a.year);
}

// A year sitemap lists recording pages newest first.
export function parseHaramainSitemap(xml) {
  const out = [];
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    const u = decodeEntities(m[1]);
    if (HARAMAIN_PAGE_RE.test(u) && !out.includes(u)) out.push(u);
  }
  return out;
}

export function parseIsoDuration(text) {
  const m = String(text || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

// "Dr. Bander Baleelah, Masjid Al Haram, Friday 1 January 2027 (23 Rajab 1448):
//  Al-Kahf 103–110, Ash-Shu’ara 221–227. Listen to it, watch it or save it."
export function parseHaramainDescription(desc) {
  const text = str(decodeEntities(desc), 400);
  const parts = text.split(', ');
  const reciter = parts.length ? str(parts[0], 80) : '';
  const masjidRaw = parts.length > 1 && /^Masjid\b/i.test(parts[1]) ? str(parts[1], 60) : '';
  let passage = '';
  const pm = text.match(/\):\s*(.+?)\.\s*(?:Listen\b|$)/i);
  if (pm) {
    const p = str(pm[1], 160);
    // Only plain Latin metadata (surah names + ayah numbers); never Arabic script.
    if (p && /^[A-Za-z0-9 .,'’()&:;\-–—]+$/.test(p) && !/[\u0600-\u06FF]/.test(p)) passage = p;
  }
  return { reciter, masjidRaw, passage };
}

const PRAYER_LABEL = { fajr: 'Fajr', dhuhr: 'Dhuhr', asr: 'Asr', maghrib: 'Maghrib', isha: 'Isha', jumuah: "Jumu'ah", jumua: "Jumu'ah", khutbah: 'Khutbah', adhan: 'Adhan', taraweeh: 'Taraweeh', eid: 'Eid' };

// Read one recording page: the schema.org AudioObject gives the title, date,
// duration and MP3 URL; the meta description gives reciter, masjid and passage.
export function parseHaramainPage(html, pageUrl) {
  const source = String(html || '');
  let audio = null;
  for (const block of jsonLdBlocks(source)) {
    if (block && block['@type'] === 'AudioObject') { audio = block; break; }
  }
  if (!audio) return { ok: false, error: 'The page has no AudioObject metadata.' };
  let mp3;
  try { mp3 = new URL(str(audio.contentUrl, 300)); } catch { return { ok: false, error: 'The page has no MP3 link.' }; }
  if (mp3.origin !== AUDIO_MIRROR_HOST) return { ok: false, error: 'The MP3 is not on the expected mirror.' };
  const mm = mp3.pathname.match(HM_MEDIA_RE);
  const pm = String(pageUrl || '').match(HARAMAIN_PAGE_RE);
  if (!mm || !pm) return { ok: false, error: 'The recording URL has an unexpected shape.' };
  const description = decodeEntities((source.match(/<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i) || [])[1] || '');
  const meta = parseHaramainDescription(description);
  const name = str(audio.name, 160);
  const colon = name.indexOf(': ');
  const titleRaw = colon > 0 ? name.slice(0, colon) : name;
  const reciterShort = colon > 0 ? name.slice(colon + 2) : '';
  const title = titleRaw.replace(/^([^,]+),\s+/, '$1 — ').slice(0, 100); // "Makkah Fajr, 2 Jan 2027" → "Makkah Fajr — 2 Jan 2027"
  const masjid = mm[3] === 'makkah' ? 'Makkah' : 'Madinah';
  const prayer = String(pm[3].split('-')[1] || '').toLowerCase();
  return {
    ok: true, source: 'haramain', kind: 'audio',
    videoId: `hm-${pm[1]}-${pm[2]}-${pm[3]}`.slice(0, 96),
    url: `https://haramain.info/${pm[1]}/${pm[2]}/${pm[3]}.html`,
    title, reciter: meta.reciter || str(reciterShort, 80), reciterShort: str(reciterShort, 80),
    masjid, prayerLabel: PRAYER_LABEL[prayer] || (prayer ? prayer.charAt(0).toUpperCase() + prayer.slice(1) : 'Prayer'),
    passage: meta.passage, durationSec: parseIsoDuration(audio.duration),
    uploadDate: str(audio.uploadDate, 20), mediaPath: mp3.pathname,
  };
}

export function hmCandidateFromPage(page) {
  if (!page?.ok) return null;
  const durationSec = Math.round(num(page.durationSec) * 10) / 10;
  const masjidName = page.masjid === 'Makkah' ? 'Masjid Al Haram, Makkah' : 'Masjid An Nabawi, Madinah';
  return {
    source: 'haramain', kind: 'audio', videoId: page.videoId,
    url: page.url, title: page.title.slice(0, 160),
    channelTitle: 'Haramain.info', channelId: 'haramain.info', reciter: page.reciter,
    masjid: page.masjid, prayer: page.prayerLabel, passage: page.passage,
    durationSec, license: 'user-source',
    attribution: `Haramain.info — ${page.url}`.slice(0, 200),
    mediaPath: page.mediaPath, publishedAt: page.uploadDate || null,
    description: page.reciter ? `${page.prayerLabel} prayer, ${masjidName}. Reciter: ${page.reciter}.` : `${page.prayerLabel} prayer, ${masjidName}.`,
  };
}

// ── fetching (injectable fetch for tests) ────────────────────────────────────
async function fetchText(fetchImpl, url, { timeoutMs = 12000, method = 'GET' } = {}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PixeltonResearcher/1.0)', Accept: 'text/html,application/xhtml+xml,application/xml,application/json,*/*' },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch { throw new SourcesError('source_unreachable', 'The source site could not be reached.', 502); }
  if (!res.ok) throw new SourcesError('source_http_error', `The source site answered HTTP ${res.status}.`, 502);
  return { res, text: await res.text() };
}

async function headLength(fetchImpl, url, timeoutMs = 10000) {
  try {
    const res = await fetchImpl(url, {
      method: 'HEAD',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PixeltonResearcher/1.0)', Accept: '*/*' },
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) return 0;
    return num(res.headers.get('content-length'));
  } catch { return 0; }
}

export async function searchQuranKarim(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.map(String) : []);
  const limit = Math.max(1, Math.min(20, Math.floor(num(opts.limit) || DEFAULT_LIMIT)));
  const { text } = await fetchText(fetchImpl, QURANKARIM_PAGE);
  const entries = parseQuranKarimVideos(text)
    .map((e, i) => ({ e, i }))
    .sort((a, b) => String(b.e.uploadDate).localeCompare(String(a.e.uploadDate)) || a.i - b.i)
    .map((x) => x.e);
  if (!entries.length) throw new SourcesError('no_entries', 'Quran-Karim.org listed no videos (the page layout may have changed).', 502);
  const out = [];
  for (const e of entries) {
    if (out.length >= limit) break;
    let url;
    try { url = new URL(e.contentUrl); } catch { continue; }
    if (url.origin !== QURANKARIM_HOST || !QK_MEDIA_RE.test(url.pathname)) continue;
    const bytes = await headLength(fetchImpl, url.href);
    const cand = qkCandidateFromEntry(e, bytes);
    if (!cand) continue;
    if (exclude.has(cand.videoId)) continue;
    if (cand.durationSec < VIDEO_MIN_SOURCE_SEC || cand.durationSec > VIDEO_MAX_SOURCE_SEC) continue;
    out.push(cand);
  }
  return { ok: true, kind: 'video', source: 'qurankarim', candidates: out };
}

export async function searchHaramain(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.map(String) : []);
  const limit = Math.max(1, Math.min(20, Math.floor(num(opts.limit) || DEFAULT_LIMIT)));
  const idx = parseSitemapIndex((await fetchText(fetchImpl, HARAMAIN_SITEMAP)).text);
  if (!idx.length) throw new SourcesError('no_entries', 'Haramain.info’s sitemap listed no yearly indexes.', 502);
  const out = [];
  let pagesTried = 0;
  for (const year of idx.slice(0, 2)) { // newest year first, plus last year for early January
    if (out.length >= limit) break;
    const pages = parseHaramainSitemap((await fetchText(fetchImpl, year.url)).text);
    for (const pageUrl of pages) {
      if (out.length >= limit || pagesTried >= 16) break;
      const pm = pageUrl.match(HARAMAIN_PAGE_RE);
      if (!pm) continue;
      const id = `hm-${pm[1]}-${pm[2]}-${pm[3]}`.slice(0, 96);
      if (exclude.has(id)) continue;
      pagesTried++;
      let page;
      try { page = parseHaramainPage((await fetchText(fetchImpl, pageUrl)).text, pageUrl); } catch { continue; }
      const cand = hmCandidateFromPage(page);
      if (!cand || exclude.has(cand.videoId)) continue;
      if (cand.durationSec < AUDIO_MIN_SOURCE_SEC) continue;
      out.push(cand);
    }
  }
  return { ok: true, kind: 'audio', source: 'haramain', candidates: out };
}

// ── Dailymotion: curated on-camera recitations ───────────────────────────────
// For each reviewed video id, fetch its public metadata (title, owner, duration).
// Nothing is invented: title and owner come from Dailymotion's own API, the
// reciter name only when it was verified from the video itself.
export async function searchDailymotion(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.map(String) : []);
  const limit = Math.max(1, Math.min(20, Math.floor(num(opts.limit) || DEFAULT_LIMIT)));
  const out = [];
  for (const entry of DM_CURATED) {
    if (out.length >= limit) break;
    const videoId = `dm-${entry.id}`;
    if (exclude.has(videoId)) continue;
    let meta;
    try {
      const { text } = await fetchText(fetchImpl, `${DAILYMOTION_API}${entry.id}?fields=id,title,duration,url,owner.screenname`);
      meta = JSON.parse(text);
    } catch { continue; }
    if (!meta || meta.id !== entry.id) continue;
    const durationSec = Math.round(num(meta.duration) * 10) / 10;
    if (durationSec < DM_MIN_SOURCE_SEC || durationSec > DM_MAX_SOURCE_SEC) continue;
    const owner = str(meta['owner.screenname'] || meta.owner || 'Dailymotion uploader', 80);
    const title = str(meta.title, 120) || `Qur'an recitation — ${entry.reciter || owner}`;
    const url = `https://www.dailymotion.com/video/${entry.id}`;
    out.push({
      source: 'dailymotion', kind: 'oncam', videoId, url, title,
      channelTitle: owner, channelId: 'dailymotion.com', reciter: entry.reciter || owner,
      durationSec, license: 'user-source',
      attribution: `${entry.reciter || owner} · Dailymotion — ${url}`.slice(0, 200),
      mediaPath: `/embed/video/${entry.id}`,
      description: `Qari on camera (Dailymotion upload by ${owner}).`,
    });
  }
  return { ok: true, kind: 'oncam', source: 'dailymotion', candidates: out };
}

// ── Aloula: live Qur'an TV (Masjid al-Haram) rewind window ───────────────────
function parseMediaPlaylist(text) {
  const lines = String(text || '').split(/\r?\n/);
  const segs = [];
  let at = '';
  for (const line of lines) {
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) at = line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim();
    else if (line && !line.startsWith('#')) segs.push({ url: line.trim(), at });
  }
  return segs;
}
export function pickAloulaVariant(masterText, masterUrl) {
  const lines = String(masterText || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const next = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (!next) continue;
    const m = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
    variants.push({ height: m ? Number(m[2]) : 0, url: new URL(next.trim(), masterUrl).href });
  }
  if (!variants.length) return null;
  // 480p is plenty for a 720×1280 clip and keeps the segment downloads small.
  const ranked = variants.filter((v) => v.height && v.height <= 540).sort((a, b) => b.height - a.height);
  return (ranked[0] || variants.sort((a, b) => a.height - b.height)[0]).url;
}
export async function searchAloula(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude.map(String) : []);
  const nowMs = num(opts.now) || Date.now();
  let player;
  try {
    const { text } = await fetchText(fetchImpl, ALOULA_PLAYER_API, { timeoutMs: 10000 });
    player = JSON.parse(text);
  } catch { throw new SourcesError('source_unreachable', 'Aloula’s player API could not be reached.', 502); }
  const masterUrl = player?.streams?.hls;
  if (!masterUrl || !/^https:\/\/live\.kwikmotion\.com\//.test(masterUrl)) throw new SourcesError('no_stream', 'Aloula returned no live stream for Qur’an TV.', 502);
  const { text: masterText } = await fetchText(fetchImpl, masterUrl);
  const variantUrl = pickAloulaVariant(masterText, masterUrl);
  if (!variantUrl) throw new SourcesError('no_stream', 'Aloula’s stream listed no playable quality.', 502);
  const { text: playlist } = await fetchText(fetchImpl, variantUrl);
  const segs = parseMediaPlaylist(playlist).map((s) => ({ ...s, epoch: Math.floor(Date.parse(s.at) / 1000) })).filter((s) => Number.isFinite(s.epoch) && s.epoch > 0);
  if (segs.length < ALOULA_CLIP_SEGS + 2) throw new SourcesError('no_stream', 'Aloula’s rewind window is too short right now.', 502);
  // Latest segment that is safely behind the live edge.
  const cutoff = Math.floor(nowMs / 1000) - ALOULA_LAG_SEC;
  let last = -1;
  for (let i = 0; i < segs.length; i++) if (segs[i].epoch <= cutoff) last = i;
  if (last < ALOULA_CLIP_SEGS - 1) throw new SourcesError('no_stream', 'Aloula’s rewind window has no recent segments.', 502);
  const startIdx = last - ALOULA_CLIP_SEGS + 1;
  const startEpoch = segs[startIdx].epoch;
  const durationSec = ALOULA_CLIP_SEGS * ALOULA_SEG_SEC;
  const videoId = `al-quran-${startEpoch}`;
  if (exclude.has(videoId)) return { ok: true, kind: 'haram', source: 'aloula', candidates: [] };
  return {
    ok: true, kind: 'haram', source: 'aloula',
    candidates: [{
      source: 'aloula', kind: 'haram', videoId,
      url: ALOULA_PAGE, title: ALOULA_CHANNEL_TITLE,
      channelTitle: 'Aloula — Saudi Broadcasting Authority', channelId: 'aloula.sba.sa',
      reciter: '', masjid: 'Makkah', prayer: '', passage: '',
      durationSec, license: 'user-source',
      attribution: `Aloula (Saudi Broadcasting Authority) — ${ALOULA_PAGE}`.slice(0, 200),
      mediaPath: `/aloula/quran/${startEpoch}`,
      publishedAt: new Date(startEpoch * 1000).toISOString(),
      description: 'Live broadcast from Masjid al-Haram, Makkah (Qur’an TV channel).',
    }],
  };
}

export async function searchSource(kind, opts = {}) {
  if (kind === 'audio') return searchHaramain(opts);
  if (kind === 'oncam') return searchDailymotion(opts);
  if (kind === 'haram') return searchAloula(opts);
  if (kind === 'video' || kind === 'auto' || kind === undefined || kind === null) return searchQuranKarim(opts);
  throw new SourcesError('bad_kind', 'kind must be one of "video", "audio", "oncam" or "haram".', 400);
}
