// FFmpeg jobs for the runner host (Phase 3B, M2). Fixed catalogue: `ffmpeg.probe` inspects an
// allowlisted media source with ffprobe; `ffmpeg.transcode` runs one registered preset on it and
// returns the output as base64 under a size cap.
//
// Sources come only from the host's own allowlist (RUNNER_MEDIA_ALLOW="id=https://…,id2=https://…"),
// never from the agent. Agents send a media *id*, never a URL, path, filter or codec string.
// Jobs run in a fresh scratch directory, no shell, wall-clock limited, with the input protocol
// whitelist restricted to http/https/tcp/tls and HTTP redirects disabled.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from './process.mjs';
import { RunnerHostError } from './errors.mjs';

export const FFMPEG_PROBE_TOOL_ID = 'ffmpeg.probe';
export const FFMPEG_TRANSCODE_TOOL_ID = 'ffmpeg.transcode';
export const MEDIA_TIMEOUT_MS = 20000;
export const MAX_MEDIA_SECONDS = 15;
// Binary cap on a transcode result. 160 KB binary → ~213 KB base64, so the whole JSON response
// stays under the 256 KB stdout cap shared with the Python jobs.
export const MAX_MEDIA_OUTPUT_BYTES = 160 * 1024;
export const MEDIA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const INPUT_PROTOCOLS = 'http,https,tcp,tls';
const MAX_STREAMS = 20;

// Registered transcode presets. Fixed ffmpeg argv fragments — nothing here comes from the caller.
export const MEDIA_PRESETS = {
  'mp4-720p': {
    label: 'MP4 video (H.264 + AAC, fits 1280×720)',
    ext: 'mp4',
    mime: 'video/mp4',
    maxSeconds: MAX_MEDIA_SECONDS,
    args: [
      '-vf', 'scale=w=1280:h=720:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart', '-f', 'mp4',
    ],
  },
  'mp3-128k': {
    label: 'MP3 audio (128 kbps)',
    ext: 'mp3',
    mime: 'audio/mpeg',
    maxSeconds: MAX_MEDIA_SECONDS,
    args: ['-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3'],
  },
  'gif-480': {
    label: 'Animated GIF (8 fps, 480 px wide, 64 colours)',
    ext: 'gif',
    mime: 'image/gif',
    maxSeconds: 6, // GIF is heavy: short clips only, so the 160 KB output cap stays reachable
    args: [
      '-an',
      '-vf', 'fps=8,scale=480:-2:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=64:stats_mode=diff[p];[s1][p]paletteuse=dither=none:diff_mode=rectangle',
      '-f', 'gif',
    ],
  },
  // Phase 4 Stage 2: vertical 9:16 clip for Reels / TikTok / Pinterest.
  // The source is letterboxed (never cropped), so the reciter and any on-screen
  // text stay whole. Fixed 720×1280 output; optional whole-second start offset.
  'vertical-9x16': {
    label: 'Vertical 9:16 MP4 (720×1280, H.264 + AAC, letterboxed)',
    ext: 'mp4',
    mime: 'video/mp4',
    width: 720,
    height: 1280,
    maxSeconds: 12,
    maxBytes: 1200 * 1024,
    startArg: true,
    args: [
      '-vf', 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
      '-movflags', '+faststart', '-f', 'mp4',
    ],
  },
};
// Maximum start offset (whole seconds) accepted for presets that allow trimming.
export const MAX_START_SECONDS = 3600;
export const MEDIA_PRESET_IDS = Object.keys(MEDIA_PRESETS);

// Parse RUNNER_MEDIA_ALLOW: comma/newline separated "id=https://host/path" entries.
// https only; plain http is accepted only for loopback hosts (local tests). Invalid entries are
// skipped and reported by reason (never with the URL) so the server can log a count at startup.
export function parseMediaAllow(text) {
  const entries = new Map();
  const errors = [];
  const raw = typeof text === 'string' ? text : '';
  for (const part of raw.split(/[\n,]+/)) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) { errors.push('entry without "id=url"'); continue; }
    const id = item.slice(0, eq).trim();
    const urlRaw = item.slice(eq + 1).trim();
    if (!MEDIA_ID_RE.test(id)) { errors.push(`invalid media id "${id.slice(0, 40)}"`); continue; }
    if (entries.has(id)) { errors.push(`duplicate media id "${id}"`); continue; }
    if (urlRaw.length > 2000) { errors.push(`media "${id}" URL is longer than 2000 characters`); continue; }
    let url;
    try { url = new URL(urlRaw); } catch { errors.push(`media "${id}" has an invalid URL`); continue; }
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) { errors.push(`media "${id}" must use https (plain http only for loopback tests)`); continue; }
    if (url.username || url.password) { errors.push(`media "${id}" URL must not contain credentials`); continue; }
    entries.set(id, url.href);
  }
  return { entries, errors };
}

function allowFrom(opts) {
  return opts.mediaAllow || parseMediaAllow(process.env.RUNNER_MEDIA_ALLOW || '');
}

function mediaEnv(workdir) {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: workdir, TMPDIR: workdir };
}

function clampTimeout(value) {
  return Math.max(10, Math.min(MEDIA_TIMEOUT_MS, Number(value) || MEDIA_TIMEOUT_MS));
}

// ── argument validation (host side) ────────────────────────────────────────
function validateArgs(toolId, args, allow, extraKeys, optionalKeys = []) {
  const errors = [];
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['"args" must be a JSON object'];
  if (!allow.entries.size) return ['"media" is not available: no media sources are configured on the runner host'];
  const allowed = ['media', ...extraKeys, ...optionalKeys];
  for (const key of Object.keys(args)) if (!allowed.includes(key)) errors.push(`Unknown argument "${key}" for ${toolId}`);
  const ids = [...allow.entries.keys()];
  if (args.media === undefined || args.media === null) errors.push('Missing required field "media"');
  else if (typeof args.media !== 'string') errors.push('"media" must be text');
  else if (!allow.entries.has(args.media)) errors.push(`"media" must be one of: ${ids.join(', ')}`);
  for (const key of extraKeys) {
    if (args[key] === undefined || args[key] === null) { errors.push(`Missing required field "${key}"`); continue; }
    if (typeof args[key] !== 'string') { errors.push(`"${key}" must be text`); continue; }
    if (key === 'preset' && !MEDIA_PRESET_IDS.includes(args[key])) errors.push(`"preset" must be one of: ${MEDIA_PRESET_IDS.join(', ')}`);
  }
  return errors;
}

export function validateProbeArgs(args, allow) {
  return validateArgs(FFMPEG_PROBE_TOOL_ID, args, allow, []);
}

export function validateTranscodeArgs(args, allow) {
  // startSec is only offered by presets that opt in (currently vertical-9x16).
  const presetName = args && typeof args === 'object' ? args.preset : undefined;
  const startAllowed = typeof presetName === 'string' && MEDIA_PRESETS[presetName]?.startArg === true;
  const errors = validateArgs(FFMPEG_TRANSCODE_TOOL_ID, args, allow, ['preset'], startAllowed ? ['startSec'] : []);
  if (startAllowed && args.startSec !== undefined && args.startSec !== null) {
    const v = args.startSec;
    if (typeof v !== 'number' || !Number.isInteger(v)) errors.push('"startSec" must be a whole number of seconds');
    else if (v < 0 || v > MAX_START_SECONDS) errors.push(`"startSec" must be between 0 and ${MAX_START_SECONDS}`);
  }
  return errors;
}

// ── ffprobe summary ────────────────────────────────────────────────────────
function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function roundTo(v, digits) {
  if (v === null) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function shortString(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : null;
}

// Keep only the fields agents need. ffprobe's raw output includes `filename` (the allowlisted
// URL) and free-form tags, so the summary is built field by field and never copies them.
export function summarizeProbe(parsed, media) {
  const f = parsed?.format && typeof parsed.format === 'object' ? parsed.format : {};
  const format = {
    formatName: shortString(f.format_name, 120),
    durationSec: roundTo(numOrNull(f.duration), 3),
    sizeBytes: numOrNull(f.size),
    bitRate: numOrNull(f.bit_rate),
  };
  const rawStreams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const streams = rawStreams.slice(0, MAX_STREAMS).map((s) => ({
    index: numOrNull(s?.index),
    codecType: shortString(s?.codec_type, 20),
    codecName: shortString(s?.codec_name, 40),
    width: numOrNull(s?.width),
    height: numOrNull(s?.height),
    frameRate: typeof s?.r_frame_rate === 'string' && /^\d+\/\d+$/.test(s.r_frame_rate) ? s.r_frame_rate.slice(0, 20) : null,
    durationSec: roundTo(numOrNull(s?.duration), 3),
    bitRate: numOrNull(s?.bit_rate),
    sampleRate: numOrNull(s?.sample_rate),
    channels: numOrNull(s?.channels),
    channelLayout: shortString(s?.channel_layout, 40),
  }));
  return { media, format, streams, streamCount: rawStreams.length, truncated: rawStreams.length > MAX_STREAMS };
}

// ── jobs ───────────────────────────────────────────────────────────────────
export async function runFfmpegProbe(args, opts = {}) {
  const allow = allowFrom(opts);
  const errors = validateProbeArgs(args, allow);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const media = args.media;
  const url = allow.entries.get(media);
  const timeoutMs = clampTimeout(opts.timeoutMs);
  const ffprobeBin = opts.ffprobeBin || process.env.RUNNER_FFPROBE || 'ffprobe';
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-media-'));
  const started = Date.now();
  try {
    const proc = await runProcess({
      cmd: ffprobeBin,
      args: ['-v', 'error', '-protocol_whitelist', INPUT_PROTOCOLS, '-max_redirects', '0', '-print_format', 'json', '-show_format', '-show_streams', '-i', url],
      timeoutMs,
      cwd: workdir,
      env: mediaEnv(workdir),
    });
    let parsed = null;
    try { parsed = JSON.parse(proc.stdout); } catch {}
    if (proc.code !== 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RunnerHostError('runner_job_error', 'ffprobe could not read that media source (missing, unsupported, or refused a redirect).', 502);
    }
    return { runtime: 'runner-ffmpeg', result: { ...summarizeProbe(parsed, media), ms: Date.now() - started } };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

export async function runFfmpegTranscode(args, opts = {}) {
  const allow = allowFrom(opts);
  const errors = validateTranscodeArgs(args, allow);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const media = args.media;
  const presetName = args.preset;
  const preset = MEDIA_PRESETS[presetName];
  const url = allow.entries.get(media);
  const timeoutMs = clampTimeout(opts.timeoutMs);
  const ffmpegBin = opts.ffmpegBin || process.env.RUNNER_FFMPEG || 'ffmpeg';
  const presetCap = Number.isFinite(preset.maxBytes) && preset.maxBytes > 0 ? Math.floor(preset.maxBytes) : MAX_MEDIA_OUTPUT_BYTES;
  const cap = Number.isFinite(opts.outputCapBytes) && opts.outputCapBytes > 0 ? Math.floor(opts.outputCapBytes) : presetCap;
  // Optional whole-second start offset, only for presets that opt in; placed before -i for fast seeking.
  const startSec = preset.startArg && Number.isInteger(args.startSec) && args.startSec > 0 ? args.startSec : 0;
  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-media-'));
  const outPath = path.join(workdir, `output.${preset.ext}`);
  const started = Date.now();
  try {
    const proc = await runProcess({
      cmd: ffmpegBin,
      args: [
        '-y', '-hide_banner', '-nostdin', '-v', 'error',
        '-protocol_whitelist', INPUT_PROTOCOLS, '-max_redirects', '0',
        ...(startSec ? ['-ss', String(startSec)] : []),
        '-i', url,
        '-t', String(preset.maxSeconds),
        ...preset.args,
        outPath,
      ],
      timeoutMs,
      cwd: workdir,
      env: mediaEnv(workdir),
    });
    if (proc.code !== 0) {
      throw new RunnerHostError('runner_job_error', `ffmpeg could not transcode that media source with preset ${presetName}.`, 502);
    }
    let size = 0;
    try { size = (await stat(outPath)).size; } catch {}
    if (!size) throw new RunnerHostError('runner_job_error', 'ffmpeg did not produce a usable output file.', 502);
    if (size > cap) {
      throw new RunnerHostError('too_large', `The transcoded output is ${Math.ceil(size / 1024)} KB, over the ${Math.floor(cap / 1024)} KB limit. Use a smaller source or a lower preset.`, 413);
    }
    const buf = await readFile(outPath);
    return {
      runtime: 'runner-ffmpeg',
      result: {
        media, preset: presetName, mime: preset.mime, bytes: buf.length, base64: buf.toString('base64'), ms: Date.now() - started,
        ...(startSec ? { startSec } : {}),
        ...(preset.width ? { width: preset.width, height: preset.height } : {}),
      },
    };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

// ── catalog manifests ──────────────────────────────────────────────────────
// Only listed when the host has at least one allowlisted media source; with no sources there is
// nothing these tools could legally be called with.
export function ffmpegManifests(mediaIds) {
  if (!mediaIds.length) return [];
  const presets = MEDIA_PRESET_IDS.map((id) => `${id} — ${MEDIA_PRESETS[id].label}, first ${MEDIA_PRESETS[id].maxSeconds} s`);
  return [
    {
      id: FFMPEG_PROBE_TOOL_ID,
      name: 'Probe media (FFmpeg)',
      icon: '🎬',
      category: 'Runner · FFmpeg',
      runtime: 'runner-ffmpeg',
      approval: 'ask',
      timeoutMs: 25000,
      description:
        'Inspect an allowlisted media source with ffprobe: container format, duration, size and stream details (codec, dimensions, frame rate, sample rate). Only media ids configured on the runner host exist — never arbitrary URLs or file paths.',
      inputSchema: {
        type: 'object',
        properties: {
          media: { type: 'string', enum: mediaIds, description: `Media id from the runner host allowlist: ${mediaIds.join(', ')}.` },
        },
        required: ['media'],
      },
    },
    {
      id: FFMPEG_TRANSCODE_TOOL_ID,
      name: 'Transcode media (FFmpeg)',
      icon: '🎞️',
      category: 'Runner · FFmpeg',
      runtime: 'runner-ffmpeg',
      approval: 'ask',
      timeoutMs: 25000,
      description:
        `Transcode an allowlisted media source with one registered preset (only the start of longer sources is used): ${presets.join('; ')}. The output is returned as base64 (under a ${Math.floor(MAX_MEDIA_OUTPUT_BYTES / 1024)} KB limit for the first three presets; vertical-9x16 allows ${Math.floor(MEDIA_PRESETS['vertical-9x16'].maxBytes / 1024)} KB), so very long or complex sources are refused with a size error. Only media ids and presets configured on the runner host exist — never arbitrary URLs, paths, filters or codecs.`,
      inputSchema: {
        type: 'object',
        properties: {
          media: { type: 'string', enum: mediaIds, description: `Media id from the runner host allowlist: ${mediaIds.join(', ')}.` },
          preset: { type: 'string', enum: MEDIA_PRESET_IDS, description: `Output preset: ${presets.join('; ')}.` },
          startSec: { type: 'integer', minimum: 0, maximum: MAX_START_SECONDS, description: 'Optional whole-second start offset for presets that support it (vertical-9x16).' },
        },
        required: ['media', 'preset'],
      },
    },
  ];
}
