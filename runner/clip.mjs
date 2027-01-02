// YouTube clip job for the runner host (Side Hustle Editor).
// Fixed catalogue: `clip.youtube` downloads ONE YouTube video (by validated 11-char
// video id, never a URL) with yt-dlp, cuts a 30–60 s section and renders a vertical
// 9:16 MP4 (720×1280, H.264 + AAC) that keeps the recitation audio. The clip is
// returned as base64 under a size cap.
//
// Security: no shell, fixed argv, the video id is checked against ^[A-Za-z0-9_-]{11}$,
// the only network host involved is YouTube (through yt-dlp), scratch dir per job,
// wall-clock limited, download size and output size capped.
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
