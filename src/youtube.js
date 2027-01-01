// ── YouTube research client (runs ONLY inside the Cloudflare Worker) ─────────
// The Researcher agent asks the Worker for Creative-Commons Qur'an recitation
// videos. The Worker calls the official YouTube Data API v3 with the
// YOUTUBE_API_KEY secret (never sent to the browser), asks YouTube for
// `videoLicense=creativeCommon`, and then RE-CHECKS every returned video's
// licence through videos.list — the search filter alone is not trusted.
//
// Only public, embeddable, truly Creative-Commons videos survive. Each
// candidate carries the channel name + link for attribution. Nothing here
// downloads a video or invents a reciter/reference: titles come verbatim from
// YouTube, and `license` is whatever the API reports.
//
// Docs: https://developers.google.com/youtube/v3/docs/search/list
//       https://developers.google.com/youtube/v3/docs/videos/list

export const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
export const YOUTUBE_TIMEOUT_MS = 12000;
export const YOUTUBE_MAX_RESULTS = 8;
export const YOUTUBE_MAX_QUERY = 100;
export const MIN_SOURCE_SECONDS = 30; // a 30–60 s clip needs at least 30 s of source
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export class YoutubeError extends Error {
  constructor(code, message, status = 502, extra = {}) {
    super(message);
    this.name = 'YoutubeError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export function youtubeConfigured(env) {
  return !!(env && typeof env.YOUTUBE_API_KEY === 'string' && env.YOUTUBE_API_KEY.trim().length >= 20);
}

export function cleanQuery(query) {
  return String(query || '').replace(/\s+/g, ' ').trim().slice(0, YOUTUBE_MAX_QUERY);
}

// ISO 8601 duration from contentDetails.duration → seconds (PT4M13S → 253).
export function parseIsoDuration(iso) {
  const m = String(iso || '').match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
  if (!m) return 0;
  const n = (x) => Number(x) || 0;
  return Math.round(n(m[1]) * 604800 + n(m[2]) * 86400 + n(m[3]) * 3600 + n(m[4]) * 60 + n(m[5]));
}

export function parseSearchItems(json) {
  const items = Array.isArray(json?.items) ? json.items : [];
  return items.filter(it => it && it.id && typeof it.id.videoId === 'string' && VIDEO_ID_RE.test(it.id.videoId))
    .map(it => ({
      videoId: it.id.videoId,
      title: String(it.snippet?.title || '').trim(),
      channelTitle: String(it.snippet?.channelTitle || '').trim(),
      channelId: String(it.snippet?.channelId || '').trim(),
      publishedAt: it.snippet?.publishedAt || null,
      description: String(it.snippet?.description || '').trim().slice(0, 600),
    }));
}

export function parseVideoDetails(json) {
  const items = Array.isArray(json?.items) ? json.items : [];
  return items.filter(it => it && typeof it.id === 'string' && VIDEO_ID_RE.test(it.id)).map(it => ({
    videoId: it.id,
    license: String(it.status?.license || ''),
    privacyStatus: String(it.status?.privacyStatus || ''),
    embeddable: it.status?.embeddable !== false,
    durationSec: parseIsoDuration(it.contentDetails?.duration),
    title: String(it.snippet?.title || '').trim(),
    channelTitle: String(it.snippet?.channelTitle || '').trim(),
    channelId: String(it.snippet?.channelId || '').trim(),
  }));
}

// A video may be proposed only when YouTube itself says the licence is Creative Commons.
export function isReusable(video) {
  return !!video && video.license === 'creativeCommon' && video.privacyStatus === 'public' && video.embeddable !== false && video.durationSec > 0;
}

function mapHttpError(status, bodyText) {
  let reason = '';
  try {
    const j = JSON.parse(bodyText);
    reason = String(j?.error?.errors?.[0]?.reason || j?.error?.status || '');
  } catch { /* not JSON */ }
  if (status === 400) return new YoutubeError('youtube_bad_request', 'YouTube rejected the search query.', 400, { reason });
  if (status === 403) {
    if (/quota/i.test(reason)) return new YoutubeError('youtube_quota_exceeded', 'The YouTube API daily quota (10,000 units) is used up — try again tomorrow.', 429, { reason });
    return new YoutubeError('youtube_forbidden', 'YouTube refused the request — check that the API key allows the YouTube Data API v3.', 502, { reason });
  }
  if (status === 429) return new YoutubeError('youtube_rate_limited', 'YouTube rate-limited the request — wait a moment and retry.', 429, { reason });
  return new YoutubeError('youtube_error', `YouTube answered HTTP ${status}.`, 502, { reason });
}

async function ytGet(env, path, params, fetchImpl = fetch) {
  const key = String(env?.YOUTUBE_API_KEY || '').trim();
  const url = new URL(`${YOUTUBE_API_BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  url.searchParams.set('key', key);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), YOUTUBE_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(url.toString(), { method: 'GET', headers: { Accept: 'application/json' }, signal: ctrl.signal });
  } catch {
    throw new YoutubeError('youtube_unreachable', 'Could not reach the YouTube API — try again.', 502);
  } finally { clearTimeout(timer); }
  const text = await res.text();
  if (!res.ok) throw mapHttpError(res.status, text);
  try { return JSON.parse(text); } catch { throw new YoutubeError('youtube_bad_response', 'YouTube returned a response that could not be read.', 502); }
}

// Search YouTube for Creative-Commons recitations and verify each licence.
// Returns { query, candidates: [{ videoId, url, title, channelTitle, channelId,
//   durationSec, license: 'creativeCommon', attribution, publishedAt, description }] }.
export async function searchReusableRecitations(env, { query, maxResults = YOUTUBE_MAX_RESULTS } = {}, fetchImpl = fetch) {
  if (!youtubeConfigured(env)) {
    throw new YoutubeError('youtube_not_configured', 'The YouTube API key is not set yet. Add YOUTUBE_API_KEY as a Cloudflare Worker secret on ai-village, then redeploy.', 503);
  }
  const q = cleanQuery(query) || 'Quran recitation';
  const n = Math.max(1, Math.min(YOUTUBE_MAX_RESULTS, Number(maxResults) || YOUTUBE_MAX_RESULTS));
  const search = await ytGet(env, 'search', {
    part: 'snippet', type: 'video', videoLicense: 'creativeCommon', videoEmbeddable: 'true',
    order: 'relevance', maxResults: n, q, safeSearch: 'none', relevanceLanguage: 'ar',
  }, fetchImpl);
  const found = parseSearchItems(search);
  if (!found.length) return { query: q, candidates: [] };
  const details = await ytGet(env, 'videos', {
    part: 'snippet,status,contentDetails', id: found.map(v => v.videoId).join(','),
  }, fetchImpl);
  const byId = new Map(parseVideoDetails(details).map(v => [v.videoId, v]));
  const candidates = [];
  for (const s of found) {
    const d = byId.get(s.videoId);
    if (!isReusable(d)) continue; // licence re-check: drop anything not truly Creative Commons
    if (d.durationSec < MIN_SOURCE_SECONDS) continue; // too short to cut a 30 s clip
    const channelTitle = d.channelTitle || s.channelTitle;
    candidates.push({
      videoId: s.videoId,
      url: `https://www.youtube.com/watch?v=${s.videoId}`,
      title: d.title || s.title,
      channelTitle,
      channelId: d.channelId || s.channelId,
      durationSec: d.durationSec,
      license: 'creativeCommon',
      attribution: `${channelTitle} — https://www.youtube.com/watch?v=${s.videoId} (YouTube Creative Commons licence)`,
      publishedAt: s.publishedAt,
      description: s.description,
    });
  }
  return { query: q, candidates };
}
