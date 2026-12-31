// ── Shared tool library (Phase 1) ───────────────────────────────────────────
// Tools are data (a manifest + a handler), independent of AI models. Agents
// never call tools directly: every request goes through checkToolCall() — the
// single permission gate — and every attempt is recorded in the execution log.
//
// Runtimes:
//   browser-js     runs right here in the page (built-in tools and custom JS)
//   runner-http    allowlisted URLs fetched server-side by the Worker's tool
//                  runner (Phase 3A) — no key ever reaches the browser
//   mcp            MCP server tools called by the Worker's tool runner (Phase 3A)
//   runner-python  fixed Python script jobs on the separate runner host (Phase 3B)
//   runner-ffmpeg  fixed FFmpeg probe/transcode jobs on the separate runner host
// Runner tools are listed in the library only when the Worker offers them via
// GET /api/tools; anything without a run handler refuses to run (runner_offline).

export const RUNTIMES = {
  'browser-js': { label: 'Browser JS', icon: '🟢', note: 'Runs in this page — no key, no server. Works on the published site.' },
  'runner-http': { label: 'Runner · HTTP', icon: '🌐', note: 'Runs server-side in the village Worker’s tool runner — only allowlisted hosts (RUNNER_HTTP_ALLOW), no key reaches the browser. Available after configuration.' },
  'mcp': { label: 'MCP', icon: '🔌', note: 'An MCP server tool called server-side by the village Worker’s tool runner. Available after the server is configured in RUNNER_MCP_SERVERS.' },
  'runner-python': { label: 'Runner · Python', icon: '🐍', note: 'Runs one of a few fixed, reviewed Python scripts (json_stats, csv_summary, regex_extract) on the separate runner host. No arbitrary code. Available when the Worker is connected to a runner host (RUNNER_HOST_URL + RUNNER_HOST_SECRET).' },
  'runner-ffmpeg': { label: 'Runner · FFmpeg', icon: '🎬', note: 'Inspects or transcodes media ids allowlisted on the separate runner host, using fixed presets only (no URLs, paths, filters or codecs from the agent). Available when the Worker is connected to a runner host with media sources.' },
};

// Runtimes the Worker's tool runner can execute (Phase 3A + 3B): HTTP + MCP
// directly, Python + FFmpeg through the separate runner host.
export const RUNNER_RUNTIMES = ['runner-http', 'mcp', 'runner-python', 'runner-ffmpeg'];
const MAX_RUNNER_TOOLS = 80;

export const MODES = {
  default: 'Use tool default',
  auto: 'Auto — run immediately',
  ask: 'Ask me — wait for approval',
  deny: 'Deny — never run',
};

export const MAX_LOG = 200;
export const MAX_PENDING = 30;
export const MAX_QUEUE = 100;
const DEFAULT_TIMEOUT = 15000;

const TOOL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,48}$/;

// ── argument validation (small JSON-schema subset) ──────────────────────────
export function validateArgs(schema, args) {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['Arguments must be a JSON object, e.g. { "text": "…" }'];
  for (const key of schema.required || []) {
    const v = args[key];
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) errors.push(`Missing required field "${key}"`);
  }
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    if (prop.type === 'string' && typeof v !== 'string') { errors.push(`"${key}" must be text`); continue; }
    if ((prop.type === 'number' || prop.type === 'integer') && (typeof v !== 'number' || !Number.isFinite(v))) { errors.push(`"${key}" must be a number`); continue; }
    if (prop.type === 'integer' && !Number.isInteger(v)) { errors.push(`"${key}" must be a whole number`); continue; }
    if (prop.type === 'boolean' && typeof v !== 'boolean') { errors.push(`"${key}" must be true or false`); continue; }
    if (prop.type === 'array' && !Array.isArray(v)) { errors.push(`"${key}" must be a list`); continue; }
    if (prop.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) { errors.push(`"${key}" must be an object`); continue; }
    if (prop.enum && !prop.enum.includes(v)) errors.push(`"${key}" must be one of: ${prop.enum.join(', ')}`);
    if (typeof v === 'number') {
      if (prop.minimum !== undefined && v < prop.minimum) errors.push(`"${key}" must be at least ${prop.minimum}`);
      if (prop.maximum !== undefined && v > prop.maximum) errors.push(`"${key}" must be at most ${prop.maximum}`);
    }
  }
  return errors;
}

// Build a starter argument object from a schema (defaults / examples / blanks).
export function exampleArgs(schema) {
  const out = {};
  for (const [key, prop] of Object.entries(schema?.properties || {})) {
    if (prop.default !== undefined) out[key] = prop.default;
    else if (prop.example !== undefined) out[key] = prop.example;
    else if (prop.type === 'string') out[key] = '';
    else if (prop.type === 'number' || prop.type === 'integer') out[key] = prop.minimum ?? 0;
    else if (prop.type === 'boolean') out[key] = false;
    else if (prop.type === 'array') out[key] = [];
    else if (prop.type === 'object') out[key] = {};
  }
  return out;
}

// ── Arabic helpers (shared by arabic.normalize / arabic.verify) ─────────────
const TASHKEEL = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF]/g;
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';

export function normalizeArabic(input, strict = false) {
  let s = String(input ?? '');
  s = s.replace(TASHKEEL, '').replace(/\u0640/g, '');           // harakat + tatweel
  s = s.replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));  // Arabic-Indic digits → 0-9
  if (!strict) {
    s = s
      .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627')  // آ أ إ ٱ → ا
      .replace(/\u0649/g, '\u064A')                      // ى → ي
      .replace(/\u0629/g, '\u0647')                      // ة → ه
      .replace(/\u0624/g, '\u0648')                      // ؤ → و
      .replace(/\u0626/g, '\u064A');                     // ئ → ي
  }
  s = s.replace(/[^\u0600-\u06FF0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  return s;
}

function wordDiff(refWords, gotWords) {
  // LCS alignment → missing / extra / substitutions
  const n = refWords.length, m = gotWords.length;
  if (n === 0 || m === 0) return { missing: [...refWords], extra: [...gotWords], substitutions: [] };
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = refWords[i] === gotWords[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const missing = [], extra = [], substitutions = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (refWords[i] === gotWords[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { missing.push(refWords[i]); i++; }
    else { extra.push(gotWords[j]); j++; }
  }
  while (i < n) missing.push(refWords[i++]);
  while (j < m) extra.push(gotWords[j++]);
  return { missing, extra, substitutions };
}

// ── time parsing for captions ───────────────────────────────────────────────
function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, v);
  const s = String(v ?? '').trim().replace(',', '.');
  if (!s) return NaN;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Number(s));
  // YouTube-style durations: "42s", "1m30s", "1h2m3s"
  const hms = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
  if (hms && (hms[1] || hms[2] || hms[3])) return (+(hms[1] || 0)) * 3600 + (+(hms[2] || 0)) * 60 + (+(hms[3] || 0));
  const p = s.split(':').map(Number);
  if (p.some((x) => !Number.isFinite(x)) || p.length < 2 || p.length > 3) return NaN;
  return p.reduce((acc, x) => acc * 60 + x, 0);
}
function fmtClock(sec, comma = true) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  const pad = (x, n = 2) => String(x).padStart(n, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}${comma ? ',' : '.'}${pad(r, 3)}`;
}

// ── built-in browser-JS tools ───────────────────────────────────────────────
export const BUILTIN_TOOLS = [
  {
    id: 'text.stats', name: 'Text statistics', icon: '📊', category: 'Writing', runtime: 'browser-js',
    description: 'Count characters, words, sentences and reading time for any text (captions, scripts, reports).',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: { text: { type: 'string', description: 'The text to measure', example: 'MashaAllah, what a beautiful recitation of Surah Ar-Rahman.' } },
    },
    run: async (args) => {
      const text = String(args.text ?? '');
      const words = (text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || []).length;
      const sentences = (text.split(/[.!?؟۔]+/).filter((x) => x.trim()).length) || (text.trim() ? 1 : 0);
      return {
        characters: text.length,
        charactersNoSpaces: text.replace(/\s/g, '').length,
        words, sentences, lines: text ? text.split('\n').length : 0,
        readingTimeSec: Math.round((words / 180) * 60),
      };
    },
  },
  {
    id: 'arabic.normalize', name: 'Arabic text normalise', icon: '🕌', category: 'Arabic & Quran', runtime: 'browser-js',
    description: 'Strip harakat and tatweel and unify letter shapes (آ أ إ → ا, ة → ه, ى → ي…) so Arabic text can be compared reliably.',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: {
        text: { type: 'string', description: 'Arabic text', example: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ' },
        strict: { type: 'boolean', description: 'Keep distinct letter shapes (only remove harakat/tatweel)', default: false },
      },
    },
    run: async (args) => {
      const raw = String(args.text ?? '');
      const strict = !!args.strict;
      const normalized = normalizeArabic(raw, strict);
      const removedMarks = (raw.match(TASHKEEL) || []).length;
      return { normalized, words: normalized ? normalized.split(' ').length : 0, removedMarks, strict };
    },
  },
  {
    id: 'arabic.verify', name: 'Arabic recitation verify', icon: '✅', category: 'Arabic & Quran', runtime: 'browser-js',
    description: 'Compare recited/transcribed Arabic against a reference ayah. Reports a word-by-word match percentage and the words missing, extra or changed. It checks text only — always have a qualified human review recitation.',
    inputSchema: {
      type: 'object', required: ['recitation', 'reference'],
      properties: {
        recitation: { type: 'string', description: 'Transcribed recitation to check', example: 'بسم الله الرحمن الرحيم' },
        reference: { type: 'string', description: 'Reference ayah text', example: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ' },
        strict: { type: 'boolean', description: 'Distinguish letter shapes (no alef/ta-marbuta unification)', default: false },
        threshold: { type: 'number', description: 'Match % needed to pass', default: 95, minimum: 1, maximum: 100 },
      },
    },
    run: async (args) => {
      const strict = !!args.strict;
      const threshold = Number.isFinite(args.threshold) ? args.threshold : 95;
      const ref = normalizeArabic(args.reference, strict).split(' ').filter(Boolean);
      const got = normalizeArabic(args.recitation, strict).split(' ').filter(Boolean);
      if (!ref.length) throw new Error('Reference text has no Arabic words to compare.');
      const { missing, extra } = wordDiff(ref, got);
      const matched = ref.length - missing.length;
      const matchPercent = Math.round((matched / ref.length) * 1000) / 10;
      return {
        ok: matchPercent >= threshold, matchPercent, threshold, strict,
        referenceWords: ref.length, recitationWords: got.length, matchedWords: matched,
        missing, extra,
        note: missing.length || extra.length ? 'Differences found — review the highlighted words.' : 'Word-for-word match after normalisation.',
      };
    },
  },
  {
    id: 'youtube.parse_url', name: 'YouTube link parser', icon: '🔗', category: 'YouTube research', runtime: 'browser-js',
    description: 'Pull the video, playlist or channel ID (and start time) out of a YouTube link — handy for research notes and clipping plans.',
    inputSchema: {
      type: 'object', required: ['url'],
      properties: { url: { type: 'string', description: 'A YouTube link', example: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s' } },
    },
    run: async (args) => {
      const raw = String(args.url ?? '').trim();
      let u;
      try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { throw new Error('That does not look like a valid URL.'); }
      const host = u.hostname.replace(/^www\.|^m\./, '').toLowerCase();
      if (host === 'youtu.be') {
        const id = u.pathname.split('/').filter(Boolean)[0];
        if (!id) throw new Error('No video ID in that youtu.be link.');
        return { kind: 'video', videoId: id, startSec: parseTime(u.searchParams.get('t') || 0) || 0, canonical: `https://www.youtube.com/watch?v=${id}` };
      }
      if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') throw new Error(`"${host}" is not a YouTube domain.`);
      const seg = u.pathname.split('/').filter(Boolean);
      const v = u.searchParams.get('v');
      if (v) return { kind: 'video', videoId: v, playlistId: u.searchParams.get('list') || null, startSec: parseTime(u.searchParams.get('t') || 0) || 0, canonical: `https://www.youtube.com/watch?v=${v}` };
      if (seg[0] === 'playlist' && u.searchParams.get('list')) return { kind: 'playlist', playlistId: u.searchParams.get('list'), canonical: `https://www.youtube.com/playlist?list=${u.searchParams.get('list')}` };
      if (['shorts', 'embed', 'live', 'v'].includes(seg[0]) && seg[1]) return { kind: seg[0] === 'live' ? 'live' : 'video', videoId: seg[1], startSec: parseTime(u.searchParams.get('t') || u.searchParams.get('start') || 0) || 0, canonical: `https://www.youtube.com/watch?v=${seg[1]}` };
      if (seg[0]?.startsWith('@') || seg[0] === 'channel' || seg[0] === 'c') return { kind: 'channel', channel: seg[0] === 'channel' ? seg[1] : seg[0], canonical: `https://www.youtube.com/${seg.join('/')}` };
      throw new Error('Could not find a video, playlist or channel in that YouTube link.');
    },
  },
  {
    id: 'transcript.to_srt', name: 'Transcript → SRT / VTT captions', icon: '🎞️', category: 'Audio & video', runtime: 'browser-js',
    description: 'Turn timestamped transcript segments into ready-to-upload SubRip (.srt) or WebVTT (.vtt) subtitles for FFmpeg or YouTube.',
    inputSchema: {
      type: 'object', required: ['segments'],
      properties: {
        segments: {
          type: 'array', description: 'Segments: [{ start, end, text }] — times in seconds or mm:ss',
          example: [{ start: 0, end: 3.5, text: 'Bismillah…' }, { start: 3.5, end: 7, text: 'Alhamdulillah…' }],
        },
        format: { type: 'string', description: 'Caption format', enum: ['srt', 'vtt'], default: 'srt' },
      },
    },
    run: async (args) => {
      const segs = Array.isArray(args.segments) ? args.segments : [];
      if (!segs.length) throw new Error('Provide at least one segment.');
      if (segs.length > 2000) throw new Error('Too many segments (max 2000).');
      const format = args.format === 'vtt' ? 'vtt' : 'srt';
      let prevEnd = -1;
      const blocks = segs.map((sg, i) => {
        const start = parseTime(sg?.start), end = parseTime(sg?.end);
        if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error(`Segment ${i + 1}: start/end must be seconds or mm:ss.`);
        if (end <= start) throw new Error(`Segment ${i + 1}: end must be after start.`);
        if (start < prevEnd - 0.05) throw new Error(`Segment ${i + 1} overlaps the previous segment.`);
        prevEnd = end;
        const text = String(sg?.text ?? '').trim();
        if (!text) throw new Error(`Segment ${i + 1} has no text.`);
        const comma = format === 'srt';
        return `${format === 'srt' ? i + 1 + '\n' : ''}${fmtClock(start, comma)} --> ${fmtClock(end, comma)}\n${text}`;
      });
      const out = (format === 'vtt' ? 'WEBVTT\n\n' : '') + blocks.join('\n\n') + '\n';
      return { format, segments: segs.length, characters: out.length, captions: out };
    },
  },
  {
    id: 'publish.queue_draft', name: 'Publish queue (Buffer fallback)', icon: '📤', category: 'Publishing', runtime: 'browser-js',
    description: 'Validate a post draft (title, caption, platform, optional media link and schedule) and add it to the local publish queue. Export the queue as JSON/CSV to paste into Buffer or another scheduler — nothing is posted automatically.',
    inputSchema: {
      type: 'object', required: ['title', 'caption'],
      properties: {
        title: { type: 'string', description: 'Internal name / video title', example: 'Surah Ar-Rahman — verses 1–13' },
        caption: { type: 'string', description: 'Caption or description to post', example: 'A calm recitation with English subtitles. #Quran #Recitation' },
        platform: { type: 'string', description: 'Where it is meant to go', enum: ['buffer', 'youtube', 'instagram', 'tiktok', 'x', 'facebook'], default: 'buffer' },
        mediaUrl: { type: 'string', description: 'Link to the finished media file (optional)', example: '' },
        scheduledFor: { type: 'string', description: 'When to post, e.g. "2027-01-05 18:00" (optional)', example: '' },
      },
    },
    timeoutMs: 8000,
    run: async (args, helpers) => {
      const title = String(args.title ?? '').trim();
      const caption = String(args.caption ?? '').trim();
      if (title.length < 3) throw new Error('Title needs at least 3 characters.');
      if (title.length > 120) throw new Error('Title is too long (max 120 characters).');
      if (caption.length < 3) throw new Error('Caption needs at least 3 characters.');
      if (caption.length > 2200) throw new Error('Caption is too long (max 2200 characters).');
      const platform = String(args.platform || 'buffer');
      if (!['buffer', 'youtube', 'instagram', 'tiktok', 'x', 'facebook'].includes(platform)) throw new Error(`Unknown platform "${platform}".`);
      let scheduledFor = '';
      if (args.scheduledFor) {
        const d = new Date(String(args.scheduledFor));
        if (Number.isNaN(d.getTime())) throw new Error('scheduledFor is not a valid date/time.');
        scheduledFor = d.toISOString();
      }
      const draft = { title, caption, platform, mediaUrl: String(args.mediaUrl || '').trim(), scheduledFor, status: 'queued' };
      if (typeof helpers?.queueDraft !== 'function') throw new Error('This tool needs the publish queue, which is only available inside the village app.');
      const queued = await helpers.queueDraft(draft);
      return { queued: queued?.id ? true : false, queueLength: queued?.queueLength ?? null, draft };
    },
  },
];

// ── registry helpers ────────────────────────────────────────────────────────
function normApproval(v) { return ['auto', 'ask', 'deny'].includes(v) ? v : null; }
function normMode(v) { return ['default', 'auto', 'ask', 'deny'].includes(v) ? v : 'default'; }

function sanitizeCustomTool(d) {
  if (!d || typeof d !== 'object') return null;
  const id = String(d.id || '').trim();
  if (!TOOL_ID_RE.test(id) || BUILTIN_TOOLS.some((b) => b.id === id)) return null;
  const runtime = RUNTIMES[d.runtime] ? d.runtime : 'browser-js';
  // Browser tools need JS code; runner / MCP tools ship their own handler and
  // are listed here only as manifests (they refuse to run in the browser).
  if (runtime === 'browser-js' && (typeof d.code !== 'string' || !d.code.trim())) return null;
  let inputSchema = d.inputSchema;
  if (typeof inputSchema === 'string') { try { inputSchema = JSON.parse(inputSchema); } catch { inputSchema = null; } }
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) inputSchema = { type: 'object', properties: {} };
  return {
    id,
    name: String(d.name || id).slice(0, 60),
    icon: String(d.icon || '🧩').slice(0, 4),
    category: String(d.category || 'Custom').slice(0, 30),
    description: String(d.description || '').slice(0, 400),
    runtime,
    approval: normApproval(d.approval) || 'ask',
    inputSchema,
    code: typeof d.code === 'string' ? d.code.slice(0, 20000) : '',
    timeoutMs: Number.isFinite(d.timeoutMs) ? Math.max(1000, Math.min(120000, d.timeoutMs)) : DEFAULT_TIMEOUT,
    builtin: false,
  };
}

export function builtinToolDefs() {
  // strip the run handler so builtin defs can be shared safely if needed
  return BUILTIN_TOOLS.map(({ run, ...def }) => ({ ...def, builtin: true }));
}

// ── runner tools offered by the Worker (Phase 3A + 3B) ──────────────────────
// Manifest-only data from GET /api/tools: runner-http, mcp, and (when the
// Worker is connected to the separate runner host) runner-python / runner-ffmpeg.
// Every one of them only gets a handler that POSTs to the Worker's same-origin
// /api/tools/run; none runs in the page.
export function normRunnerTools(list) {
  if (!Array.isArray(list)) return [];
  const out = []; const seen = new Set();
  for (const d of list.slice(0, MAX_RUNNER_TOOLS)) {
    if (!d || typeof d !== 'object') continue;
    const id = String(d.id || '').trim();
    if (!TOOL_ID_RE.test(id) || seen.has(id)) continue;
    const runtime = RUNNER_RUNTIMES.includes(d.runtime) ? d.runtime : null;
    if (!runtime) continue;
    let inputSchema = d.inputSchema;
    if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) inputSchema = { type: 'object', properties: {} };
    seen.add(id);
    out.push({
      id, name: String(d.name || id).slice(0, 60), icon: String(d.icon || '🔌').slice(0, 4),
      category: String(d.category || 'Runner').slice(0, 30), description: String(d.description || '').slice(0, 400),
      runtime, approval: normApproval(d.approval) || 'ask', inputSchema,
      timeoutMs: Number.isFinite(d.timeoutMs) ? Math.max(1000, Math.min(60000, d.timeoutMs)) : 30000,
      builtin: false, runner: true,
    });
  }
  return out;
}

// A runner tool's handler POSTs { toolId, args } to the Worker's same-origin
// tool runner. The Worker is the one that validates arguments again, checks
// the allowlist, applies timeouts/limits and never returns a secret.
function compileRunnerTool(toolId) {
  return async function runRemoteTool(args) {
    const base = (typeof location !== 'undefined' && location.href) || 'http://localhost/';
    let res;
    try {
      res = await fetch(new URL('api/tools/run', base).href, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolId, args: args || {} }),
      });
    } catch (e) {
      throw new Error(`Could not reach the tool runner (${e?.message || e}).`);
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || data.ok !== true) {
      const err = new Error(data?.message || `The tool runner returned ${res.status}.`);
      err.code = data?.error || 'runner_error';
      throw err;
    }
    return data.result;
  };
}

// Store the runner catalog fetched from the Worker. Kept in memory only:
// loadState() clears it so every page load asks the Worker for a fresh catalog.
export function setRunnerTools(town, list, info = null) {
  const reg = normRegistry(town?.toolRegistry);
  const connected = info !== null && info !== undefined;
  return {
    ...town,
    toolRegistry: {
      ...reg,
      runner: normRunnerTools(list),
      runnerInfo: {
        connected,
        httpAllowConfigured: !!(info && info.httpAllowConfigured),
        httpHosts: Math.max(0, Math.min(50, Number(info?.httpHosts) || 0)),
        mcpServers: Math.max(0, Math.min(8, Number(info?.mcpServers) || 0)),
        runnerHostConfigured: !!(info && info.runnerHostConfigured),
        runnerHostOnline: !!(info && info.runnerHostOnline),
        runnerHostTools: Math.max(0, Math.min(20, Number(info?.runnerHostTools) || 0)),
        at: Date.now(),
      },
    },
  };
}

// Effective list of tools for a town (built-ins + custom + Worker runner tools,
// with overrides applied).
export function listTools(town) {
  const reg = town?.toolRegistry || {};
  const overrides = reg.overrides || {};
  const all = [
    ...BUILTIN_TOOLS.map((t) => ({ ...t, builtin: true })),
    // Only browser-JS custom tools get a handler. Custom manifests for other
    // runtimes (runner-http / mcp / runner-python) stay handler-less, so the
    // gate refuses them as runner_offline — they never run as page JS.
    ...(reg.custom || []).map((d) => {
      const n = sanitizeCustomTool(d);
      const base = BUILTIN_TOOLS.find((b) => b.id === n?.id);
      if (!n || base) return null;
      return n.runtime === 'browser-js' ? { ...n, run: compileCustomTool(n) } : n;
    }).filter(Boolean),
  ];
  const taken = new Set(all.map((t) => t.id));
  for (const rt of normRunnerTools(reg.runner)) {
    if (taken.has(rt.id)) continue; // built-in / custom tools keep their ids; runner ids are namespaced anyway
    taken.add(rt.id);
    all.push({ ...rt, run: compileRunnerTool(rt.id) });
  }
  return all.map((t) => {
    const ov = overrides[t.id] || {};
    return { ...t, enabled: ov.enabled !== false, approval: normApproval(ov.approval) || t.approval || 'auto' };
  });
}

export function getTool(town, toolId) {
  return listTools(town).find((t) => t.id === toolId) || null;
}

function compileCustomTool(def) {
  // Custom browser-JS tool: a function body receiving (args, helpers) that
  // returns a JSON-serialisable value. Runs with page privileges — only add
  // code you trust (same trust as this app itself).
  return async function runCustomTool(args, helpers) {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction('args', 'helpers', def.code);
    return fn(args, helpers);
  };
}

// ── permission gate ─────────────────────────────────────────────────────────
// The one place that decides whether an agent may use a tool.
// Returns { decision: 'run' | 'pending' | 'deny', code, reason, tool, agent, mode }.
export function checkToolCall(town, { agentId, toolId, args, approved = false }) {
  const agent = (town.agents || []).find((a) => a.id === agentId) || null;
  const tool = getTool(town, toolId);
  const deny = (code, reason) => ({ decision: 'deny', code, reason, tool, agent, mode: null });
  if (!tool) return deny('unknown_tool', `Unknown tool "${toolId}".`);
  if (!agent) return deny('unknown_agent', 'Pick an agent to make the call.');
  if (tool.enabled === false) return deny('tool_disabled', `"${tool.name}" is disabled in the Tool Library.`);
  // Runner tools (HTTP, MCP, runner-host Python/FFmpeg) only pass the gate when
  // the Worker's tool runner currently offers them (they then carry a handler
  // that calls /api/tools/run). Anything else without a handler stays offline.
  if (tool.runtime !== 'browser-js' && typeof tool.run !== 'function') {
    const label = RUNTIMES[tool.runtime]?.label || tool.runtime;
    const reason = (tool.runtime === 'runner-python' || tool.runtime === 'runner-ffmpeg')
      ? `"${tool.name}" needs the separate Python/FFmpeg runner host, which is not connected or not offering it right now.`
      : `"${tool.name}" (${label}) is not being offered by the tool runner right now${tool.runner ? '' : ' — configure it on the Worker or reload'} — it cannot run in the browser.`;
    return deny('runner_offline', reason);
  }
  const grant = agent.tools && Object.prototype.hasOwnProperty.call(agent.tools, tool.id) ? agent.tools[tool.id] : null;
  if (!grant || grant.enabled !== true) return deny('not_assigned', `Permission denied: ${agent.name} has not been assigned "${tool.name}".`);
  const mode = grant.mode && grant.mode !== 'default' ? grant.mode : tool.approval;
  if (mode === 'deny') return deny('mode_deny', `"${tool.name}" is set to deny for ${agent.name}.`);
  const errors = validateArgs(tool.inputSchema, args ?? {});
  if (errors.length) return deny('invalid_args', `Invalid arguments: ${errors.join('; ')}`);
  if (mode === 'ask' && !approved) {
    return { decision: 'pending', code: 'needs_approval', reason: `${agent.name} wants to use "${tool.name}" — waiting for your approval.`, tool, agent, mode };
  }
  return { decision: 'run', code: 'ok', reason: '', tool, agent, mode };
}

// Execute a tool that already passed the gate. Throws on tool error/timeout.
export async function executeToolCall(tool, args, helpers = {}) {
  if (typeof tool.run !== 'function') throw new Error(`Tool "${tool.id}" has no runnable handler.`);
  const timeoutMs = tool.timeoutMs || DEFAULT_TIMEOUT;
  const started = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => tool.run(args, helpers)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs); }),
    ]);
    const ms = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - started);
    return { result, ms };
  } finally { clearTimeout(timer); }
}

// ── execution log helpers ───────────────────────────────────────────────────
const SECRET_KEY_RE = /key|token|secret|password|auth|cookie/i;

export function redactArgs(args) {
  if (!args || typeof args !== 'object') return args ?? {};
  if (Array.isArray(args)) return args.map(redactArgs);
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = SECRET_KEY_RE.test(k) && typeof v === 'string' ? '••••••' : (v && typeof v === 'object' ? redactArgs(v) : v);
  }
  return out;
}

export function previewResult(value, max = 500) {
  let s;
  try { s = typeof value === 'string' ? value : JSON.stringify(value); } catch { s = String(value); }
  s = String(s ?? '');
  return s.length > max ? s.slice(0, max) + `… (+${s.length - max} chars)` : s;
}

export function makeLogEntry({ agentId, agentName, toolId, toolName, runtime, args, status, ms = null, result = null, error = null, stamp = '', approvedBy = null, mode = null }) {
  return {
    id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: Date.now(), stamp, agentId, agentName, toolId, toolName, runtime: runtime || 'browser-js',
    args: redactArgs(args || {}), status, ms,
    resultPreview: result === null || result === undefined ? '' : previewResult(result),
    error: error || null, approvedBy: approvedBy || null, mode: mode || null,
  };
}

// ── state transitions (pure: old town in → new town out) ────────────────────
function normRunnerInfo(ri) {
  if (!ri || typeof ri !== 'object') return null;
  return {
    connected: ri.connected === true,
    httpAllowConfigured: ri.httpAllowConfigured === true,
    httpHosts: Math.max(0, Math.min(50, Number(ri.httpHosts) || 0)),
    mcpServers: Math.max(0, Math.min(8, Number(ri.mcpServers) || 0)),
    runnerHostConfigured: ri.runnerHostConfigured === true,
    runnerHostOnline: ri.runnerHostOnline === true,
    runnerHostTools: Math.max(0, Math.min(20, Number(ri.runnerHostTools) || 0)),
    at: Number(ri.at) || 0,
  };
}

function normRegistry(r) {
  const out = { overrides: {}, custom: [] };
  let runner = []; let runnerInfo = null;
  if (r && typeof r === 'object') {
    runner = normRunnerTools(r.runner);
    runnerInfo = normRunnerInfo(r.runnerInfo);
    if (r.overrides && typeof r.overrides === 'object') {
      for (const [id, v] of Object.entries(r.overrides)) {
        if (!v || typeof v !== 'object' || !TOOL_ID_RE.test(id)) continue;
        const clean = {};
        if (typeof v.enabled === 'boolean') clean.enabled = v.enabled;
        const ap = normApproval(v.approval);
        if (ap) clean.approval = ap;
        if (Object.keys(clean).length) out.overrides[id] = clean;
      }
    }
    const seen = new Set();
    for (const d of Array.isArray(r.custom) ? r.custom : []) {
      const n = sanitizeCustomTool(d);
      if (n && !seen.has(n.id)) { seen.add(n.id); out.custom.push(n); }
    }
  }
  return { ...out, runner, runnerInfo };
}

export function normToolRegistry(r) { return normRegistry(r); }

export function normGrantMap(tools) {
  const out = {};
  if (!tools || typeof tools !== 'object' || Array.isArray(tools)) return out;
  for (const [id, g] of Object.entries(tools)) {
    if (!TOOL_ID_RE.test(id) || !g || typeof g !== 'object') continue;
    out[id] = { enabled: g.enabled === true, mode: normMode(g.mode) };
  }
  return out;
}

export function normToolLog(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((e) => e && typeof e === 'object' && e.id && e.toolId && e.status)
    .slice(0, MAX_LOG)
    .map((e) => ({ ...e, args: e.args && typeof e.args === 'object' ? e.args : {}, error: e.error || null, resultPreview: String(e.resultPreview || ''), agentName: String(e.agentName || ''), toolName: String(e.toolName || e.toolId) }));
}

export function normToolPending(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && typeof p === 'object' && p.id && p.agentId && p.toolId)
    .slice(0, MAX_PENDING)
    .map((p) => ({ ...p, args: p.args && typeof p.args === 'object' ? p.args : {}, status: 'pending' }));
}

export function normQueue(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((q) => q && typeof q === 'object' && q.id && typeof q.title === 'string' && typeof q.caption === 'string').slice(0, MAX_QUEUE);
}

export function setToolOverride(town, id, patch) {
  const reg = normRegistry(town.toolRegistry);
  const next = { ...(reg.overrides[id] || {}), ...patch };
  if (typeof next.enabled !== 'boolean') delete next.enabled;
  if (!normApproval(next.approval)) delete next.approval;
  const overrides = { ...reg.overrides };
  if (Object.keys(next).length) overrides[id] = next; else delete overrides[id];
  return { ...town, toolRegistry: { ...reg, overrides } };
}

export function upsertCustomTool(town, def) {
  const n = sanitizeCustomTool({ ...def, builtin: false });
  if (!n) throw new Error('Tool needs an id like "my.tool" (letters, digits, dots, dashes) and some JS code. Built-in tool ids cannot be reused.');
  const reg = normRegistry(town.toolRegistry);
  const exists = reg.custom.some((t) => t.id === n.id);
  return { ...town, toolRegistry: { ...reg, custom: exists ? reg.custom.map((t) => (t.id === n.id ? n : t)) : [...reg.custom, n] } };
}

export function removeCustomTool(town, id) {
  const reg = normRegistry(town.toolRegistry);
  const overrides = { ...reg.overrides };
  delete overrides[id];
  return {
    ...town,
    toolRegistry: { overrides, custom: reg.custom.filter((t) => t.id !== id) },
    agents: town.agents.map((a) => { if (!a.tools || !a.tools[id]) return a; const { [id]: _drop, ...rest } = a.tools; return { ...a, tools: rest }; }),
    toolPending: (town.toolPending || []).filter((p) => p.toolId !== id),
  };
}

// grant = { enabled, mode } or null to remove the grant entirely.
export function setAgentGrant(town, agentId, toolId, grant) {
  return {
    ...town,
    agents: town.agents.map((a) => {
      if (a.id !== agentId) return a;
      const tools = { ...(a.tools || {}) };
      if (!grant || (grant.enabled !== true && (!grant.mode || grant.mode === 'default'))) delete tools[toolId];
      else tools[toolId] = { enabled: grant.enabled === true, mode: normMode(grant.mode) };
      return { ...a, tools };
    }),
  };
}

export function appendToolLog(town, entry) {
  return { ...town, toolLog: [entry, ...(town.toolLog || [])].slice(0, MAX_LOG) };
}

export function addPendingCall(town, pending) {
  return { ...town, toolPending: [pending, ...(town.toolPending || [])].slice(0, MAX_PENDING) };
}

export function removePendingCall(town, id) {
  return { ...town, toolPending: (town.toolPending || []).filter((p) => p.id !== id) };
}

export function appendDraft(town, draft) {
  return { ...town, publishQueue: [draft, ...(town.publishQueue || [])].slice(0, MAX_QUEUE) };
}

// ── tool packs (import / export) ────────────────────────────────────────────
export const PACK_FORMAT = 'ai-village-toolpack';

export function exportToolPack(town) {
  const reg = normRegistry(town.toolRegistry);
  const grants = town.agents
    .filter((a) => a.tools && Object.keys(a.tools).length)
    .map((a) => ({ agentId: a.id, agentName: a.name, tools: normGrantMap(a.tools) }));
  return {
    format: PACK_FORMAT, version: 1, exportedAt: new Date().toISOString(),
    tools: reg.custom, overrides: reg.overrides, grants,
  };
}

export function importToolPack(town, raw) {
  let pack = raw;
  if (typeof raw === 'string') {
    try { pack = JSON.parse(raw); } catch { return { ok: false, error: 'That file is not valid JSON.' }; }
  }
  if (!pack || typeof pack !== 'object' || pack.format !== PACK_FORMAT || pack.version !== 1) {
    return { ok: false, error: `Not an AI Village tool pack (expected format "${PACK_FORMAT}", version 1).` };
  }
  const warnings = [];
  let next = town;
  let toolsAdded = 0, toolsUpdated = 0, grantsApplied = 0, overridesApplied = 0;

  const reg0 = normRegistry(next.toolRegistry);
  for (const d of Array.isArray(pack.tools) ? pack.tools : []) {
    const n = sanitizeCustomTool(d);
    if (!n) { warnings.push(`Skipped a tool with an invalid manifest (id "${String(d?.id || '?')}").`); continue; }
    if (reg0.custom.some((t) => t.id === n.id)) toolsUpdated++; else toolsAdded++;
    next = upsertCustomTool(next, n);
  }
  const known = new Set(listTools(next).map((t) => t.id));
  if (pack.overrides && typeof pack.overrides === 'object') {
    for (const [id, ov] of Object.entries(pack.overrides)) {
      if (!known.has(id) || !ov || typeof ov !== 'object') { if (!known.has(id)) warnings.push(`Skipped settings for unknown tool "${id}".`); continue; }
      const patch = {};
      if (typeof ov.enabled === 'boolean') patch.enabled = ov.enabled;
      const ap = normApproval(ov.approval);
      if (ap) patch.approval = ap;
      if (Object.keys(patch).length) { next = setToolOverride(next, id, patch); overridesApplied++; }
    }
  }
  for (const g of Array.isArray(pack.grants) ? pack.grants : []) {
    if (!g || typeof g !== 'object') continue;
    const agent = next.agents.find((a) => a.id === g.agentId) || (g.agentName ? next.agents.find((a) => a.name === g.agentName) : null);
    if (!agent) { warnings.push(`Skipped grants for unknown agent "${g.agentName || g.agentId}".`); continue; }
    const map = normGrantMap(g.tools);
    for (const [toolId, grant] of Object.entries(map)) {
      if (!known.has(toolId)) { warnings.push(`Skipped grant of unknown tool "${toolId}" for ${agent.name}.`); continue; }
      next = setAgentGrant(next, agent.id, toolId, grant);
      grantsApplied++;
    }
  }
  return { ok: true, town: next, summary: { toolsAdded, toolsUpdated, overridesApplied, grantsApplied, warnings } };
}

export function draftToCsv(drafts) {
  const cols = ['title', 'caption', 'platform', 'mediaUrl', 'scheduledFor', 'status'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  return [cols.join(','), ...drafts.map((d) => cols.map((c) => esc(d[c])).join(','))].join('\n');
}
