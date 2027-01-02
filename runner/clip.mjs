// YouTube clip job for the runner host (Side Hustle Editor).
// Fixed catalogue: `clip.youtube` downloads ONE YouTube video (by validated 11-char
// video id, never a URL) with yt-dlp, cuts a 30–60 s section and renders a vertical
// 9:16 MP4 (720×1280, H.264 + AAC) that keeps the recitation audio. The clip is
// returned as base64 under a size cap.
//
// Security: no shell, fixed argv, the video id is checked against ^[A-Za-z0-9_-]{11}$,
// the only network host involved is YouTube (through yt-dlp), scratch dir per job,
// wall-clock limited, download size and output size capped.
import { existsSync } from 'node:fs';
import { mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from './process.mjs';
import { RunnerHostError } from './errors.mjs';

export const CLIP_TOOL_ID = 'clip.youtube';
export const CLIP_TIMEOUT_MS = 150000; // download + encode on a free Render instance
export const CLIP_MAX_START_SEC = 7200;
export const CLIP_MAX_SOURCE_BYTES = 400 * 1024 * 1024;
export const CLIP_SPEC = {
  minSec: 30, maxSec: 60,
  width: 720, height: 1280,
  maxBytes: 12 * 1024 * 1024, // base64 ≈ 16 MB of JSON, inside the Worker reply cap
  mime: 'video/mp4',
  videoBitrate: '1600k',
};
export const CLIP_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function validateClipArgs(args) {
  const errors = [];
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['"args" must be a JSON object'];
  const allowed = ['videoId', 'startSec', 'durationSec'];
  for (const key of Object.keys(args)) if (!allowed.includes(key)) errors.push(`Unknown argument "${key}" for ${CLIP_TOOL_ID}`);
  if (typeof args.videoId !== 'string' || !CLIP_VIDEO_ID_RE.test(args.videoId)) errors.push('"videoId" must be a YouTube video id (11 characters: letters, digits, - or _)');
  if (typeof args.startSec !== 'number' || !Number.isInteger(args.startSec)) errors.push('"startSec" must be a whole number of seconds');
  else if (args.startSec < 0 || args.startSec > CLIP_MAX_START_SEC) errors.push(`"startSec" must be between 0 and ${CLIP_MAX_START_SEC}`);
  if (typeof args.durationSec !== 'number' || !Number.isInteger(args.durationSec)) errors.push('"durationSec" must be a whole number of seconds');
  else if (args.durationSec < CLIP_SPEC.minSec || args.durationSec > CLIP_SPEC.maxSec) errors.push(`"durationSec" must be between ${CLIP_SPEC.minSec} and ${CLIP_SPEC.maxSec}`);
  return errors;
}

function jobEnv(workdir) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    HOME: workdir, TMPDIR: workdir, XDG_CACHE_HOME: workdir,
  };
}

// YouTube refuses downloads from datacenter IPs with “Sign in to confirm you’re not a bot”
// unless the request carries cookies from a signed-in browser session. The cookies are
// supplied by the operator as the YOUTUBE_COOKIES secret (Render env var, never in code or
// logs): either the raw Netscape cookies.txt text or its base64. They are written to a
// private temp file per job and deleted with the job's scratch directory.
export function normalizeCookies(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) text = text.slice(1, -1).trim();
  const b64 = text.replace(/\s+/g, '');
  if (!text.includes('\t') && /^[A-Za-z0-9+/]+={0,2}$/.test(b64) && b64.length % 4 === 0 && b64.length >= 16) {
    try {
      const decoded = Buffer.from(b64, 'base64').toString('utf8');
      if (decoded.includes('\t') || /^#\s*(Netscape|HttpOnly)/i.test(decoded)) text = decoded.trim();
    } catch {}
  }
  // yt-dlp only accepts a Netscape cookie file: every non-comment line needs 7 tab-separated fields.
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\r$/, ''));
  const looksLikeCookies = lines.some((l) => l.trim() && !l.startsWith('#') && l.split('\t').length >= 7);
  if (!looksLikeCookies) return '';
  if (!/^#\s*Netscape HTTP Cookie File/i.test(lines[0] || '')) lines.unshift('# Netscape HTTP Cookie File');
  return lines.join('\n').trimEnd() + '\n';
}

function clampClipTimeout(v) {
  return Math.max(10000, Math.min(CLIP_TIMEOUT_MS, Number(v) || CLIP_TIMEOUT_MS));
}

function parseFfprobe(stdout) {
  let parsed = null;
  try { parsed = JSON.parse(stdout); } catch {}
  if (!parsed || typeof parsed !== 'object') return null;
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((s) => s && s.codec_type === 'video') || null;
  const audio = streams.find((s) => s && s.codec_type === 'audio') || null;
  const duration = Number(parsed.format?.duration);
  return {
    durationSec: Number.isFinite(duration) ? Math.round(duration * 10) / 10 : 0,
    width: Number(video?.width) || 0, height: Number(video?.height) || 0,
    hasVideo: !!video, hasAudio: !!audio,
  };
}

export async function runClipJob(args, opts = {}) {
  const errors = validateClipArgs(args);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const videoId = args.videoId;
  const startSec = args.startSec;
  const durationSec = args.durationSec;
  const timeoutMs = clampClipTimeout(opts.timeoutMs);
  const ytdlpBin = opts.ytdlpBin || process.env.RUNNER_YTDLP || 'yt-dlp';
  const ffmpegBin = opts.ffmpegBin || process.env.RUNNER_FFMPEG || 'ffmpeg';
  const ffprobeBin = opts.ffprobeBin || process.env.RUNNER_FFPROBE || 'ffprobe';
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-clip-'));
  const outPath = path.join(workdir, 'clip.mp4');
  const started = Date.now();
  const env = jobEnv(workdir);
  try {
    // 0. Optional YouTube cookies (YOUTUBE_COOKIES secret) so downloads from this server IP pass
    //    YouTube's bot check. Written to a private file inside the job's scratch dir.
    const cookiesText = normalizeCookies(opts.cookies ?? process.env.YOUTUBE_COOKIES ?? '');
    let cookiesFile = null;
    if (cookiesText) {
      cookiesFile = path.join(workdir, 'cookies.txt');
      await writeFile(cookiesFile, cookiesText, { mode: 0o600 });
    }
    // 1. Download the single video with yt-dlp (fixed argv; the id is validated above).
    const dl = await runProcess({
      cmd: ytdlpBin,
      args: [
        '--no-playlist', '--no-warnings', '--no-progress', '--no-part', '--no-mtime', '--restrict-filenames',
        '--socket-timeout', '20', '--retries', '2',
        ...(cookiesFile ? ['--cookies', cookiesFile] : []),
        '--max-filesize', String(CLIP_MAX_SOURCE_BYTES),
        '-f', 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best[ext=mp4]/best',
        '--merge-output-format', 'mp4',
        '-o', path.join(workdir, 'source.%(ext)s'),
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      timeoutMs,
      cwd: workdir,
      env,
    });
    if (dl.code !== 0) {
      const hint = cookiesFile ? '' : ' Tip: YouTube blocks datacenter IPs — add a YOUTUBE_COOKIES secret to the runner service.';
      throw new RunnerHostError('runner_job_error', `The download failed — YouTube refused the request, the video is unavailable, or it is larger than the download cap.${hint}`, 502);
    }
    let source = null;
    for (const f of await readdir(workdir)) {
      if (!f.startsWith('source.')) continue;
      const p = path.join(workdir, f);
      try { if ((await stat(p)).size > 0) { source = p; break; } } catch {}
    }
    if (!source) throw new RunnerHostError('runner_job_error', 'yt-dlp did not produce a video file.', 502);
    let srcSize = 0;
    try { srcSize = (await stat(source)).size; } catch {}
    if (!srcSize) throw new RunnerHostError('runner_job_error', 'The downloaded video file is empty.', 502);
    if (srcSize > CLIP_MAX_SOURCE_BYTES) throw new RunnerHostError('too_large', 'The downloaded video is larger than the download cap.', 413);

    // 2. Cut + letterbox to 9:16 with fixed FFmpeg arguments.
    const enc = await runProcess({
      cmd: ffmpegBin,
      args: [
        '-y', '-hide_banner', '-nostdin', '-v', 'error',
        '-ss', String(startSec), '-i', source, '-t', String(durationSec),
        '-vf', `scale=${CLIP_SPEC.width}:${CLIP_SPEC.height}:force_original_aspect_ratio=decrease,pad=${CLIP_SPEC.width}:${CLIP_SPEC.height}:(ow-iw)/2:(oh-ih)/2:black`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
        '-maxrate', CLIP_SPEC.videoBitrate, '-bufsize', '3200k', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', '+faststart', '-f', 'mp4',
        outPath,
      ],
      timeoutMs,
      cwd: workdir,
      env,
    });
    if (enc.code !== 0) throw new RunnerHostError('runner_job_error', 'FFmpeg could not render the clip from the downloaded video.', 502);
    let size = 0;
    try { size = (await stat(outPath)).size; } catch {}
    if (!size) throw new RunnerHostError('runner_job_error', 'FFmpeg did not produce a clip file.', 502);
    if (size > CLIP_SPEC.maxBytes) {
      throw new RunnerHostError('too_large', `The clip is ${(size / (1024 * 1024)).toFixed(1)} MB, over the ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB clip limit. Try a shorter clip or a different video.`, 413);
    }

    // 3. Verify the clip with ffprobe: length, dimensions and that the audio survived.
    const probe = await runProcess({
      cmd: ffprobeBin,
      args: ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', outPath],
      timeoutMs: Math.min(timeoutMs, 15000),
      cwd: workdir,
      env,
    });
    const facts = probe.code === 0 ? parseFfprobe(probe.stdout) : null;
    if (!facts) throw new RunnerHostError('runner_job_error', 'The rendered clip could not be verified.', 502);
    if (facts.durationSec < CLIP_SPEC.minSec) {
      throw new RunnerHostError('runner_job_error', `Only ${facts.durationSec}s of video was available from ${startSec}s; a ${CLIP_SPEC.minSec}s clip needs more of the source.`, 502);
    }
    if (facts.width !== CLIP_SPEC.width || facts.height !== CLIP_SPEC.height) throw new RunnerHostError('runner_job_error', 'The clip did not render at the expected vertical size.', 502);
    if (!facts.hasAudio) throw new RunnerHostError('runner_job_error', 'The rendered clip has no audio — the source had no usable recitation audio.', 502);

    const buf = await readFile(outPath);
    return {
      runtime: 'runner-clip',
      result: {
        videoId, startSec, durationSec: facts.durationSec, mime: CLIP_SPEC.mime,
        width: facts.width, height: facts.height, hasAudio: true, bytes: buf.length,
        base64: buf.toString('base64'), filename: `clip-${videoId}-${startSec}-${durationSec}.mp4`,
        ms: Date.now() - started,
      },
    };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

// Catalog manifest (always listed: the Editor calls it through the Worker).
export function clipManifest() {
  return {
    id: CLIP_TOOL_ID,
    name: 'YouTube clip (Side Hustle Editor)',
    icon: '✂️',
    category: 'Runner · Clip',
    runtime: 'runner-clip',
    approval: 'ask',
    timeoutMs: CLIP_TIMEOUT_MS,
    description:
      `Download one YouTube video (Creative-Commons candidates only — the Manager checks the licence first) and cut a ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} s vertical 9:16 clip (${CLIP_SPEC.width}×${CLIP_SPEC.height}, H.264 + AAC) that keeps the recitation audio. Returns the MP4 as base64 (max ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB). Takes the video id and whole-second cut only — never a URL, path, filter or codec.`,
    inputSchema: {
      type: 'object',
      properties: {
        videoId: { type: 'string', pattern: '^[A-Za-z0-9_-]{11}$', description: 'The 11-character YouTube video id of the candidate video.' },
        startSec: { type: 'integer', minimum: 0, maximum: CLIP_MAX_START_SEC, description: 'Whole-second start of the clip inside the video.' },
        durationSec: { type: 'integer', minimum: CLIP_SPEC.minSec, maximum: CLIP_SPEC.maxSec, description: `Clip length, ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} seconds.` },
      },
      required: ['videoId', 'startSec', 'durationSec'],
    },
  };
}

// ── Side Hustle Editor sources without YouTube ───────────────────────────────
// clip.video  → one surah video from quran-karim.org (Qari visible, already 9:16)
// clip.audio  → one prayer recording from haramain.info's MP3 mirror, rendered on
//               a gradient background with the factual source caption burned in
//
// Same security model as clip.youtube: fixed hosts, validated relative paths (never a
// URL, host, filter or codec from the caller), scratch dir per job, size + time caps.
export const VIDEO_TOOL_ID = 'clip.video';
export const AUDIO_TOOL_ID = 'clip.audio';
export const VIDEO_SOURCE_HOST = 'https://quran-karim.org';
export const AUDIO_SOURCE_HOST = 'https://mirrors.quranicaudio.com';
export const VIDEO_PATH_RE = /^\/media\/video\/full\/[a-z0-9_]{3,40}\/1080p\/\d{3}_[A-Za-z0-9-]+\.mp4$/;
export const AUDIO_PATH_RE = /^\/haramain\/\d{4}\/\d{2}\/(?:makkah|madinah)\/[A-Za-z0-9_.-]{3,80}\.mp3$/;
export const MAX_AUDIO_LINES = 4;
export const MAX_AUDIO_LINE_CHARS = 48;
export const AUDIO_LINE_RE = /^[A-Za-z0-9][A-Za-z0-9 .,'()&:/-]{0,47}$/;
export const AUDIO_BYTES_PER_SEC = 16000; // haramain MP3 mirror is 128 kbps CBR
export const AUDIO_FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];
export const AUDIO_COLORS = { c0: '0x0b3d2e', c1: '0x14532d', c2: '0x0f2027' };

function validateCutArgs(args, toolId, pathRe, pathLabel, allowed) {
  const errors = [];
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['"args" must be a JSON object'];
  for (const key of Object.keys(args)) if (!allowed.includes(key)) errors.push(`Unknown argument "${key}" for ${toolId}`);
  if (typeof args.path !== 'string' || !pathRe.test(args.path)) errors.push(`"path" must be a ${pathLabel} media path (no URL, query or other host)`);
  if (typeof args.startSec !== 'number' || !Number.isInteger(args.startSec)) errors.push('"startSec" must be a whole number of seconds');
  else if (args.startSec < 0 || args.startSec > CLIP_MAX_START_SEC) errors.push(`"startSec" must be between 0 and ${CLIP_MAX_START_SEC}`);
  if (typeof args.durationSec !== 'number' || !Number.isInteger(args.durationSec)) errors.push('"durationSec" must be a whole number of seconds');
  else if (args.durationSec < CLIP_SPEC.minSec || args.durationSec > CLIP_SPEC.maxSec) errors.push(`"durationSec" must be between ${CLIP_SPEC.minSec} and ${CLIP_SPEC.maxSec}`);
  return errors;
}

export function validateVideoArgs(args) {
  return validateCutArgs(args, VIDEO_TOOL_ID, VIDEO_PATH_RE, 'quran-karim.org', ['path', 'startSec', 'durationSec']);
}

export function validateAudioArgs(args) {
  const errors = validateCutArgs(args, AUDIO_TOOL_ID, AUDIO_PATH_RE, 'haramain.info', ['path', 'startSec', 'durationSec', 'lines']);
  if (!Array.isArray(args?.lines)) { errors.push('"lines" must be a list of 1–4 caption lines'); return errors; }
  if (args.lines.length < 1 || args.lines.length > MAX_AUDIO_LINES) errors.push(`"lines" must have 1–${MAX_AUDIO_LINES} caption lines`);
  for (const line of args.lines) {
    if (typeof line !== 'string' || !line.length || line.length > MAX_AUDIO_LINE_CHARS) { errors.push(`each caption line must be 1–${MAX_AUDIO_LINE_CHARS} characters`); break; }
    if (!AUDIO_LINE_RE.test(line)) { errors.push('caption lines may only contain plain Latin letters, digits and basic punctuation (no Arabic, newlines or control characters)'); break; }
  }
  return errors;
}

// Pick a bold Latin font for the burned-in caption (DejaVu ships in the runner image).
export function resolveAudioFont(env = process.env) {
  const explicit = typeof env?.RUNNER_FONT === 'string' ? env.RUNNER_FONT.trim() : '';
  const list = explicit ? [explicit, ...AUDIO_FONT_CANDIDATES] : AUDIO_FONT_CANDIDATES;
  for (const p of list) { try { if (existsSync(p)) return p; } catch {} }
  return null;
}

// Download at most `bytes` from the start of a fixed source URL (HTTP Range). Returns the
// number of bytes written; `complete` is false when the cap cut the stream short.
export async function downloadPrefix(url, destPath, { bytes, timeoutMs }) {
  const cap = Math.max(1, Math.floor(Number(bytes) || 0));
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs));
  try {
    let res;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PixeltonRunner/1.0)', Accept: '*/*', 'Accept-Encoding': 'identity', Range: `bytes=0-${cap - 1}` },
        redirect: 'follow', signal: ac.signal,
      });
    } catch { throw new RunnerHostError('runner_job_error', 'The source download failed — the site could not be reached or took too long.', 502); }
    if (!res.ok && res.status !== 206) throw new RunnerHostError('runner_job_error', `The source download failed (HTTP ${res.status}).`, 502);
    if (!res.body) throw new RunnerHostError('runner_job_error', 'The source download returned no data.', 502);
    const fh = await open(destPath, 'w');
    let written = 0, complete = false;
    try {
      try {
        for await (const chunk of res.body) {
          if (written >= cap) break;
          const take = chunk.length > cap - written ? chunk.subarray(0, cap - written) : chunk;
          await fh.write(take);
          written += take.length;
          if (written >= cap) break;
        }
        complete = written < cap; // the server ended the stream before the cap
      } catch { throw new RunnerHostError('runner_job_error', 'The source download was interrupted.', 502); }
    } finally { await fh.close(); }
    if (!written) throw new RunnerHostError('runner_job_error', 'The source download was empty.', 502);
    return { bytes: written, complete };
  } finally { clearTimeout(timer); }
}

async function probeClipFile(ffprobeBin, file, opts) {
  const probe = await runProcess({
    cmd: ffprobeBin,
    args: ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    timeoutMs: Math.min(opts.timeoutMs, 15000), cwd: opts.workdir, env: opts.env,
  });
  return probe.code === 0 ? parseFfprobe(probe.stdout) : null;
}

async function verifyClipFile(outPath, ffprobeBin, opts) {
  const facts = await probeClipFile(ffprobeBin, outPath, opts);
  if (!facts) throw new RunnerHostError('runner_job_error', 'The rendered clip could not be verified.', 502);
  if (facts.durationSec < CLIP_SPEC.minSec) throw new RunnerHostError('runner_job_error', `Only ${facts.durationSec}s of media was available from the source; a ${CLIP_SPEC.minSec}s clip needs more.`, 502);
  if (facts.width !== CLIP_SPEC.width || facts.height !== CLIP_SPEC.height) throw new RunnerHostError('runner_job_error', 'The clip did not render at the expected vertical size.', 502);
  if (!facts.hasAudio) throw new RunnerHostError('runner_job_error', 'The rendered clip has no audio.', 502);
  let size = 0;
  try { size = (await stat(outPath)).size; } catch {}
  if (!size) throw new RunnerHostError('runner_job_error', 'FFmpeg did not produce a clip file.', 502);
  if (size > CLIP_SPEC.maxBytes) {
    throw new RunnerHostError('too_large', `The clip is ${(size / (1024 * 1024)).toFixed(1)} MB, over the ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB clip limit. Try a shorter clip.`, 413);
  }
  const buf = await readFile(outPath);
  return { facts, bytes: buf.length, base64: buf.toString('base64') };
}

const VERTICAL_FILTER = `scale=${CLIP_SPEC.width}:${CLIP_SPEC.height}:force_original_aspect_ratio=decrease,pad=${CLIP_SPEC.width}:${CLIP_SPEC.height}:(ow-iw)/2:(oh-ih)/2:black`;

// clip.video — one surah video from quran-karim.org (already vertical 1080×1920).
export async function runVideoJob(args, opts = {}) {
  const errors = validateVideoArgs(args);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const timeoutMs = clampClipTimeout(opts.timeoutMs);
  const ffmpegBin = opts.ffmpegBin || process.env.RUNNER_FFMPEG || 'ffmpeg';
  const ffprobeBin = opts.ffprobeBin || process.env.RUNNER_FFPROBE || 'ffprobe';
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-video-'));
  const source = path.join(workdir, 'source.mp4');
  const outPath = path.join(workdir, 'clip.mp4');
  const started = Date.now();
  const env = jobEnv(workdir);
  try {
    const dl = await downloadPrefix(`${VIDEO_SOURCE_HOST}${args.path}`, source, { bytes: CLIP_MAX_SOURCE_BYTES, timeoutMs });
    if (!dl.complete && dl.bytes >= CLIP_MAX_SOURCE_BYTES) throw new RunnerHostError('too_large', 'The source video is larger than the download cap.', 413);
    const enc = await runProcess({
      cmd: ffmpegBin,
      args: [
        '-y', '-hide_banner', '-nostdin', '-v', 'error',
        '-ss', String(args.startSec), '-i', source, '-t', String(args.durationSec),
        '-vf', VERTICAL_FILTER,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
        '-maxrate', CLIP_SPEC.videoBitrate, '-bufsize', '3200k', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', '+faststart', '-f', 'mp4',
        outPath,
      ],
      timeoutMs, cwd: workdir, env,
    });
    if (enc.code !== 0) throw new RunnerHostError('runner_job_error', 'FFmpeg could not render the clip from the downloaded video.', 502);
    const out = await verifyClipFile(outPath, ffprobeBin, { workdir, env, timeoutMs });
    const base = path.basename(args.path).replace(/\.mp4$/, '').replace(/[^A-Za-z0-9_-]/g, '_');
    return {
      runtime: 'runner-clip',
      result: {
        source: 'qurankarim', kind: 'video', mediaPath: args.path, startSec: args.startSec,
        durationSec: out.facts.durationSec, mime: CLIP_SPEC.mime, width: out.facts.width, height: out.facts.height,
        hasAudio: true, bytes: out.bytes, base64: out.base64,
        filename: `qk-${base}-${args.startSec}-${args.durationSec}.mp4`, ms: Date.now() - started,
      },
    };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

// clip.audio — one prayer recording from haramain.info's MP3 mirror, cut and drawn on a
// three-colour green/navy gradient with the factual caption (masjid, prayer, date,
// reciter, source) burned into the centre. No Arabic text is ever drawn.
export async function runAudioJob(args, opts = {}) {
  const errors = validateAudioArgs(args);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const timeoutMs = clampClipTimeout(opts.timeoutMs);
  const ffmpegBin = opts.ffmpegBin || process.env.RUNNER_FFMPEG || 'ffmpeg';
  const ffprobeBin = opts.ffprobeBin || process.env.RUNNER_FFPROBE || 'ffprobe';
  const font = resolveAudioFont(opts.env || process.env);
  if (!font) throw new RunnerHostError('runner_job_error', 'No caption font is installed on the runner (install fonts-dejavu-core or set RUNNER_FONT).', 500);
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-audio-'));
  const source = path.join(workdir, 'source.mp3');
  const linesFile = path.join(workdir, 'lines.txt');
  const outPath = path.join(workdir, 'clip.mp4');
  const started = Date.now();
  const env = jobEnv(workdir);
  try {
    // Only the first (start + duration + margin) seconds of the MP3 are downloaded.
    const needBytes = Math.min(CLIP_MAX_SOURCE_BYTES, (args.startSec + args.durationSec + 10) * AUDIO_BYTES_PER_SEC);
    await downloadPrefix(`${AUDIO_SOURCE_HOST}${args.path}`, source, { bytes: needBytes, timeoutMs });
    await writeFile(linesFile, args.lines.join('\n'), 'utf8');
    const dur = String(args.durationSec);
    const draw = `drawtext=fontfile=${font}:textfile=${linesFile}:fontcolor=white:fontsize=44:line_spacing=18:x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@0.28:boxborderw=26,format=yuv420p`;
    const encode = (bgFilter) => runProcess({
      cmd: ffmpegBin,
      args: [
        '-y', '-hide_banner', '-nostdin', '-v', 'error',
        '-ss', String(args.startSec), '-t', dur, '-i', source,
        '-f', 'lavfi', '-t', dur, '-i', bgFilter,
        '-filter_complex', `[1:v]${draw}[v]`,
        '-map', '[v]', '-map', '0:a',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
        '-maxrate', CLIP_SPEC.videoBitrate, '-bufsize', '3200k', '-pix_fmt', 'yuv420p', '-r', '24',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', '+faststart', '-t', dur, '-f', 'mp4',
        outPath,
      ],
      timeoutMs, cwd: workdir, env,
    });
    const c = AUDIO_COLORS;
    const gradient = `gradients=s=${CLIP_SPEC.width}x${CLIP_SPEC.height}:c0=${c.c0}:c1=${c.c1}:c2=${c.c2}:n=3:x0=0:y0=0:x1=${CLIP_SPEC.width}:y1=${CLIP_SPEC.height}:speed=0.01:duration=${dur}:rate=24`;
    const solid = `color=c=${c.c0}:s=${CLIP_SPEC.width}x${CLIP_SPEC.height}:r=24:d=${dur}`;
    let enc = await encode(gradient);
    if (enc.code !== 0) enc = await encode(solid); // older FFmpeg without the gradients source
    if (enc.code !== 0) throw new RunnerHostError('runner_job_error', 'FFmpeg could not render the audio clip.', 502);
    const out = await verifyClipFile(outPath, ffprobeBin, { workdir, env, timeoutMs });
    const base = path.basename(args.path).replace(/\.mp3$/, '').replace(/[^A-Za-z0-9_-]/g, '_');
    return {
      runtime: 'runner-clip',
      result: {
        source: 'haramain', kind: 'audio', mediaPath: args.path, startSec: args.startSec,
        durationSec: out.facts.durationSec, mime: CLIP_SPEC.mime, width: out.facts.width, height: out.facts.height,
        hasAudio: true, bytes: out.bytes, base64: out.base64, lines: args.lines,
        filename: `hm-${base}-${args.startSec}-${args.durationSec}.mp4`, ms: Date.now() - started,
      },
    };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

export function videoManifest() {
  return {
    id: VIDEO_TOOL_ID,
    name: 'Surah video clip (quran-karim.org)',
    icon: '✂️',
    category: 'Runner · Clip',
    runtime: 'runner-clip',
    approval: 'ask',
    timeoutMs: CLIP_TIMEOUT_MS,
    description:
      `Download one surah video from quran-karim.org (fixed host; relative media path only) and cut a ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} s vertical 9:16 clip (${CLIP_SPEC.width}×${CLIP_SPEC.height}, H.264 + AAC) with the Qari visible. Returns the MP4 as base64 (max ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB). Never accepts a URL, filter or codec.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^/media/video/full/[a-z0-9_]{3,40}/1080p/\\d{3}_[A-Za-z0-9-]+\\.mp4$', description: 'Relative path of the 1080p surah video on quran-karim.org.' },
        startSec: { type: 'integer', minimum: 0, maximum: CLIP_MAX_START_SEC, description: 'Whole-second start of the clip inside the video.' },
        durationSec: { type: 'integer', minimum: CLIP_SPEC.minSec, maximum: CLIP_SPEC.maxSec, description: `Clip length, ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} seconds.` },
      },
      required: ['path', 'startSec', 'durationSec'],
    },
  };
}

export function audioManifest() {
  return {
    id: AUDIO_TOOL_ID,
    name: 'Prayer audio clip (haramain.info)',
    icon: '✂️',
    category: 'Runner · Clip',
    runtime: 'runner-clip',
    approval: 'ask',
    timeoutMs: CLIP_TIMEOUT_MS,
    description:
      `Download a prayer recording from haramain.info's MP3 mirror (fixed host; relative media path only), cut ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} s and render a vertical 9:16 clip (${CLIP_SPEC.width}×${CLIP_SPEC.height}, H.264 + AAC) on a green/navy gradient with up to ${MAX_AUDIO_LINES} factual caption lines (${MAX_AUDIO_LINE_CHARS} characters each, Latin only) burned in. Returns the MP4 as base64 (max ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB). Never accepts a URL, font, colour, filter or codec.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^/haramain/\\d{4}/\\d{2}/(makkah|madinah)/[A-Za-z0-9_.-]{3,80}\\.mp3$', description: 'Relative path of the MP3 on mirrors.quranicaudio.com.' },
        startSec: { type: 'integer', minimum: 0, maximum: CLIP_MAX_START_SEC, description: 'Whole-second start of the clip inside the recording.' },
        durationSec: { type: 'integer', minimum: CLIP_SPEC.minSec, maximum: CLIP_SPEC.maxSec, description: `Clip length, ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} seconds.` },
        lines: {
          type: 'array', minItems: 1, maxItems: MAX_AUDIO_LINES,
          items: { type: 'string', minLength: 1, maxLength: MAX_AUDIO_LINE_CHARS, pattern: "^[A-Za-z0-9][A-Za-z0-9 .,'()&:/-]{0,47}$" },
          description: '1–4 short caption lines burned into the gradient (factual source metadata only).',
        },
      },
      required: ['path', 'startSec', 'durationSec', 'lines'],
    },
  };
}

// ── clip.dailymotion — on-camera Qari recitation from Dailymotion ─────────────
// Only a reviewed video id (validated as a Dailymotion embed path) is accepted.
// The runner asks Dailymotion's own player metadata for the stream URL and cuts
// a vertical 9:16 clip with FFmpeg. Geo-blocked or private videos fail cleanly.
export const DM_TOOL_ID = 'clip.dailymotion';
export const ALOULA_TOOL_ID = 'clip.aloula';
export const DM_EMBED_PATH_RE = /^\/embed\/video\/(x[a-z0-9]{4,24})$/;
export const ALOULA_PATH_RE = /^\/aloula\/quran\/(\d{10})$/;
export const DM_META_URL = 'https://www.dailymotion.com/player/metadata/video/';
export const ALOULA_PLAYER_URL = 'https://aloula.faulio.com/api/v1.1/channels/7/player/live';
export const ALOULA_SEG_SEC = 6;
export const ALOULA_MAX_SEGS = 13;
export const RUNNER_BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export function validateDailymotionArgs(args) {
  return validateCutArgs(args, DM_TOOL_ID, DM_EMBED_PATH_RE, 'Dailymotion', ['path', 'startSec', 'durationSec']);
}

export function validateAloulaArgs(args) {
  const errors = validateCutArgs(args, ALOULA_TOOL_ID, ALOULA_PATH_RE, 'Aloula', ['path', 'startSec', 'durationSec']);
  if (!errors.length && args.startSec !== 0) errors.push('"startSec" must be 0 for an Aloula live window');
  return errors;
}

async function runnerFetch(url, { headers = {}, timeoutMs = 25000, label = 'source', binary = false } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs));
  try {
    let res;
    try {
      res = await fetch(url, { headers: { 'User-Agent': RUNNER_BROWSER_UA, ...headers }, redirect: 'follow', signal: ac.signal });
    } catch {
      throw new RunnerHostError('runner_job_error', `The ${label} could not be reached or took too long.`, 502);
    }
    if (!res.ok) throw new RunnerHostError('runner_job_error', `The ${label} answered HTTP ${res.status}.`, 502);
    return binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
  } finally { clearTimeout(timer); }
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
  const small = variants.filter((v) => v.height && v.height <= 540).sort((a, b) => b.height - a.height);
  return (small[0] || [...variants].sort((a, b) => a.height - b.height)[0]).url;
}

export function parseDvrPlaylist(text) {
  const lines = String(text || '').split(/\r?\n/);
  const segs = [];
  let at = '';
  for (const line of lines) {
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) at = line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length).trim();
    else if (line && !line.startsWith('#')) {
      const epoch = Math.floor(Date.parse(at) / 1000);
      segs.push({ url: line.trim(), epoch: Number.isFinite(epoch) ? epoch : 0 });
    }
  }
  return segs;
}

async function encodeVertical(ffmpegBin, inputArgs, outPath, durationSec, timeoutMs, workdir, env) {
  return runProcess({
    cmd: ffmpegBin,
    args: [
      '-y', '-hide_banner', '-nostdin', '-v', 'error',
      ...inputArgs, '-t', String(durationSec),
      '-vf', VERTICAL_FILTER,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
      '-maxrate', CLIP_SPEC.videoBitrate, '-bufsize', '3200k', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-movflags', '+faststart', '-f', 'mp4',
      outPath,
    ],
    timeoutMs, cwd: workdir, env,
  });
}

export async function runDailymotionJob(args, opts = {}) {
  const errors = validateDailymotionArgs(args);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const timeoutMs = clampClipTimeout(opts.timeoutMs);
  const ffmpegBin = opts.ffmpegBin || process.env.RUNNER_FFMPEG || 'ffmpeg';
  const ffprobeBin = opts.ffprobeBin || process.env.RUNNER_FFPROBE || 'ffprobe';
  const id = args.path.match(DM_EMBED_PATH_RE)[1];
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-dm-'));
  const outPath = path.join(workdir, 'clip.mp4');
  const started = Date.now();
  const env = jobEnv(workdir);
  try {
    const metaText = await runnerFetch(`${DM_META_URL}${id}`, { headers: { Accept: 'application/json' }, label: 'Dailymotion video info' });
    let meta = null;
    try { meta = JSON.parse(metaText); } catch { /* handled below */ }
    const streamUrl = meta && meta.qualities ? Object.values(meta.qualities).flat().map((q) => q && q.url).find((u) => typeof u === 'string' && /^https:\/\//.test(u)) : null;
    if (!streamUrl) throw new RunnerHostError('runner_job_error', 'Dailymotion did not return a playable stream for this video.', 502);
    const enc = await encodeVertical(ffmpegBin, [
      '-user_agent', RUNNER_BROWSER_UA, '-headers', 'Referer: https://www.dailymotion.com/\r\n',
      '-ss', String(args.startSec), '-i', streamUrl,
    ], outPath, args.durationSec, timeoutMs, workdir, env);
    if (enc.code !== 0) throw new RunnerHostError('runner_job_error', 'FFmpeg could not render the clip from the Dailymotion stream.', 502);
    const out = await verifyClipFile(outPath, ffprobeBin, { workdir, env, timeoutMs });
    return {
      runtime: 'runner-clip',
      result: {
        source: 'dailymotion', kind: 'oncam', mediaPath: args.path, startSec: args.startSec,
        durationSec: out.facts.durationSec, mime: CLIP_SPEC.mime, width: out.facts.width, height: out.facts.height,
        hasAudio: true, bytes: out.bytes, base64: out.base64,
        filename: `dm-${id.replace(/[^A-Za-z0-9_-]/g, '_')}-${args.startSec}-${args.durationSec}.mp4`, ms: Date.now() - started,
      },
    };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

export async function runAloulaJob(args, opts = {}) {
  const errors = validateAloulaArgs(args);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const timeoutMs = clampClipTimeout(opts.timeoutMs);
  const ffmpegBin = opts.ffmpegBin || process.env.RUNNER_FFMPEG || 'ffmpeg';
  const ffprobeBin = opts.ffprobeBin || process.env.RUNNER_FFPROBE || 'ffprobe';
  const target = Number(args.path.match(ALOULA_PATH_RE)[1]);
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-aloula-'));
  const joined = path.join(workdir, 'window.ts');
  const outPath = path.join(workdir, 'clip.mp4');
  const started = Date.now();
  const env = jobEnv(workdir);
  try {
    const playerText = await runnerFetch(ALOULA_PLAYER_URL, { headers: { Accept: 'application/json', Referer: 'https://aloula.sba.sa/' }, timeoutMs: 15000, label: 'Aloula player API' });
    let player = null;
    try { player = JSON.parse(playerText); } catch { /* handled below */ }
    const masterUrl = player && player.streams && player.streams.hls;
    if (!masterUrl || !/^https:\/\/live\.kwikmotion\.com\//.test(masterUrl)) throw new RunnerHostError('runner_job_error', 'Aloula returned no live stream for Qur’an TV.', 502);
    const masterText = await runnerFetch(masterUrl, { headers: { Referer: 'https://aloula.sba.sa/' }, label: 'Aloula stream playlist' });
    const variantUrl = pickAloulaVariant(masterText, masterUrl);
    if (!variantUrl) throw new RunnerHostError('runner_job_error', 'Aloula’s stream listed no playable quality.', 502);
    const variantText = await runnerFetch(variantUrl, { headers: { Referer: 'https://aloula.sba.sa/' }, label: 'Aloula rewind playlist' });
    const segs = parseDvrPlaylist(variantText);
    const idx = segs.findIndex((x) => x.epoch >= target);
    if (idx < 0 || segs[idx].epoch - target > ALOULA_SEG_SEC * 2) {
      throw new RunnerHostError('runner_job_error', 'That Aloula window has rolled out of the 6-hour rewind — search again for a fresh clip.', 410);
    }
    const count = Math.min(ALOULA_MAX_SEGS, Math.ceil((args.durationSec + ALOULA_SEG_SEC) / ALOULA_SEG_SEC) + 1);
    const parts = [];
    let total = 0;
    for (const seg of segs.slice(idx, idx + count)) {
      const segUrl = new URL(seg.url, variantUrl).href;
      const buf = await runnerFetch(segUrl, { headers: { Referer: 'https://aloula.sba.sa/' }, timeoutMs: 20000, label: 'Aloula segment', binary: true });
      total += buf.length;
      if (total > CLIP_MAX_SOURCE_BYTES) throw new RunnerHostError('too_large', 'The Aloula window is larger than the download cap.', 413);
      parts.push(buf);
    }
    if (parts.length < 3) throw new RunnerHostError('runner_job_error', 'Aloula returned too few segments to cut a clip.', 502);
    await writeFile(joined, Buffer.concat(parts));
    const enc = await encodeVertical(ffmpegBin, ['-i', joined], outPath, args.durationSec, timeoutMs, workdir, env);
    if (enc.code !== 0) throw new RunnerHostError('runner_job_error', 'FFmpeg could not render the clip from the Aloula window.', 502);
    const out = await verifyClipFile(outPath, ffprobeBin, { workdir, env, timeoutMs });
    return {
      runtime: 'runner-clip',
      result: {
        source: 'aloula', kind: 'haram', mediaPath: args.path, startSec: 0, atSec: target,
        durationSec: out.facts.durationSec, mime: CLIP_SPEC.mime, width: out.facts.width, height: out.facts.height,
        hasAudio: true, bytes: out.bytes, base64: out.base64,
        filename: `al-${target}-${args.durationSec}.mp4`, ms: Date.now() - started,
      },
    };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

export function dailymotionManifest() {
  return {
    id: DM_TOOL_ID,
    name: 'On-camera Qari clip (Dailymotion)',
    icon: '✂️',
    category: 'Runner · Clip',
    runtime: 'runner-clip',
    approval: 'ask',
    timeoutMs: CLIP_TIMEOUT_MS,
    description:
      `Resolve one reviewed Dailymotion video (validated video id only, never a URL) through Dailymotion's own player metadata and cut a ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} s vertical 9:16 clip (${CLIP_SPEC.width}×${CLIP_SPEC.height}, H.264 + AAC). Returns the MP4 as base64 (max ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB). Geo-blocked or private videos fail cleanly.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^/embed/video/x[a-z0-9]{4,24}$', description: 'Dailymotion embed path for a reviewed on-camera recitation video.' },
        startSec: { type: 'integer', minimum: 0, maximum: CLIP_MAX_START_SEC, description: 'Whole-second start of the clip inside the video.' },
        durationSec: { type: 'integer', minimum: CLIP_SPEC.minSec, maximum: CLIP_SPEC.maxSec, description: `Clip length, ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} seconds.` },
      },
      required: ['path', 'startSec', 'durationSec'],
    },
  };
}

export function aloulaManifest() {
  return {
    id: ALOULA_TOOL_ID,
    name: 'Live Masjid al-Haram clip (Aloula / Qur’an TV)',
    icon: '✂️',
    category: 'Runner · Clip',
    runtime: 'runner-clip',
    approval: 'ask',
    timeoutMs: CLIP_TIMEOUT_MS,
    description:
      `Fetch Aloula's live Qur’an TV stream (Masjid al-Haram, Makkah), pick a recent ${ALOULA_SEG_SEC} s-aligned window from the ~6 hour rewind and render a ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} s vertical 9:16 clip (${CLIP_SPEC.width}×${CLIP_SPEC.height}, H.264 + AAC). The broadcast carries the Saudi Broadcasting Authority channel graphics. Returns the MP4 as base64 (max ${Math.floor(CLIP_SPEC.maxBytes / (1024 * 1024))} MB). Never accepts a URL.`,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^/aloula/quran/\\d{10}$', description: 'Aloula window path: /aloula/quran/<unix seconds of the window start>.' },
        startSec: { type: 'integer', minimum: 0, maximum: 0, description: 'Always 0 — the window starts at the segment boundary in the path.' },
        durationSec: { type: 'integer', minimum: CLIP_SPEC.minSec, maximum: CLIP_SPEC.maxSec, description: `Clip length, ${CLIP_SPEC.minSec}–${CLIP_SPEC.maxSec} seconds.` },
      },
      required: ['path', 'startSec', 'durationSec'],
    },
  };
}
