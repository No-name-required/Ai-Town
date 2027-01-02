// Registered runner jobs (Phase 3B, M0/M1/M2). Fixed catalogue — agents never send code, paths,
// shell commands or URLs; they pick a registered script id plus JSON arguments.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess, MAX_STDOUT_BYTES } from './process.mjs';
import { RunnerHostError } from './errors.mjs';
import {
  FFMPEG_PROBE_TOOL_ID,
  FFMPEG_TRANSCODE_TOOL_ID,
  ffmpegManifests,
  parseMediaAllow,
  runFfmpegProbe,
  runFfmpegTranscode,
} from './media.mjs';
import {
  AUDIO_TOOL_ID, CLIP_TOOL_ID, CLIP_TIMEOUT_MS, VIDEO_TOOL_ID,
  audioManifest, clipManifest, runAudioJob, runClipJob, runVideoJob, videoManifest,
  ALOULA_TOOL_ID, DM_TOOL_ID, aloulaManifest, dailymotionManifest, runAloulaJob, runDailymotionJob,
} from './clip.mjs';

export const SERVICE = 'pixelton-runner';
export const VERSION = '0.6.0';
export const PY_SCRIPT_TOOL_ID = 'py.script';
export const JOB_TIMEOUT_MS = 20000;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOOTSTRAP = path.join(HERE, 'scripts', '_bootstrap.py');

export const PY_SCRIPTS = ['json_stats', 'csv_summary', 'regex_extract'];

// Per-script argument schemas, enforced here on the host (the Worker validates the outer
// py.script schema only: script enum + args object).
export const PY_SCRIPT_SCHEMAS = {
  json_stats: {
    data: { required: true, any: true, label: 'data' },
  },
  csv_summary: {
    csv: { type: 'string', required: true, minLength: 1, maxLength: 12000 },
    delimiter: { type: 'string', enum: [',', ';', '\t', '|'], default: ',' },
    has_header: { type: 'boolean', default: true },
  },
  regex_extract: {
    text: { type: 'string', required: true, minLength: 1, maxLength: 12000 },
    pattern: { type: 'string', required: true, minLength: 1, maxLength: 200 },
    flags: { type: 'string', pattern: /^i?m?s?$/, default: '' },
    maxMatches: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
    group: { type: 'integer', minimum: 0, maximum: 9, default: 0 },
  },
};

export function pyScriptManifest() {
  return {
    id: PY_SCRIPT_TOOL_ID,
    name: 'Run Python script (runner)',
    icon: '🐍',
    category: 'Runner · Python',
    runtime: 'runner-python',
    approval: 'ask',
    timeoutMs: 25000,
    description:
      'Run one of the registered Python scripts on the separate runner host: json_stats (JSON structure and type counts), csv_summary (row/column stats for a small CSV), regex_extract (bounded regular-expression matches). Only these reviewed scripts can run — never arbitrary code.',
    inputSchema: {
      type: 'object',
      properties: {
        script: { type: 'string', enum: PY_SCRIPTS, description: 'Which registered script to run.' },
        args: { type: 'object', description: 'Arguments for that script: json_stats {data}; csv_summary {csv, delimiter?, has_header?}; regex_extract {text, pattern, flags?, maxMatches?, group?}.' },
      },
      required: ['script', 'args'],
    },
  };
}

// What GET /v1/manifest returns. `tools` are ready-to-use catalog manifests (same shape as
// Phase 3A runner tools), so the Worker only has to pass them through. FFmpeg tools appear only
// when the host has at least one allowlisted media source (RUNNER_MEDIA_ALLOW).
export function manifest(opts = {}) {
  const allow = opts.mediaAllow || parseMediaAllow(process.env.RUNNER_MEDIA_ALLOW || '');
  const mediaIds = [...allow.entries.keys()];
  return { ok: true, service: SERVICE, version: VERSION, tools: [pyScriptManifest(), ...ffmpegManifests(mediaIds), clipManifest(), videoManifest(), audioManifest(), dailymotionManifest(), aloulaManifest()] };
}

function validateValue(key, value, spec, errors) {
  if (spec.any) return;
  if (spec.type === 'string') {
    if (typeof value !== 'string') { errors.push(`"${key}" must be text`); return; }
    if (spec.minLength !== undefined && value.length < spec.minLength) errors.push(`"${key}" must be at least ${spec.minLength} character${spec.minLength === 1 ? '' : 's'}`);
    if (spec.maxLength !== undefined && value.length > spec.maxLength) errors.push(`"${key}" is longer than ${spec.maxLength} characters`);
    if (spec.enum && !spec.enum.includes(value)) errors.push(`"${key}" must be one of: ${spec.enum.map((x) => JSON.stringify(x)).join(', ')}`);
    if (spec.pattern && !spec.pattern.test(value)) errors.push(`"${key}" has an invalid format`);
  } else if (spec.type === 'integer' || spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`"${key}" must be a number`); return; }
    if (spec.type === 'integer' && !Number.isInteger(value)) errors.push(`"${key}" must be a whole number`);
    if (spec.minimum !== undefined && value < spec.minimum) errors.push(`"${key}" must be at least ${spec.minimum}`);
    if (spec.maximum !== undefined && value > spec.maximum) errors.push(`"${key}" must be at most ${spec.maximum}`);
  } else if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`"${key}" must be true or false`);
  } else if (spec.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) errors.push(`"${key}" must be an object`);
  } else if (spec.type === 'array') {
    if (!Array.isArray(value)) errors.push(`"${key}" must be a list`);
  }
}

export function validateScriptArgs(script, args) {
  const schema = PY_SCRIPT_SCHEMAS[script];
  if (!schema) return [`Unknown script "${script}"`];
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['"args" must be a JSON object'];
  const errors = [];
  for (const key of Object.keys(args)) if (!(key in schema)) errors.push(`Unknown argument "${key}" for ${script}`);
  for (const [key, spec] of Object.entries(schema)) {
    const v = args[key];
    if (spec.any) {
      if (v === undefined) errors.push(`Missing required field "${key}"`); // null is a valid JSON value here
      continue;
    }
    if (v === undefined || v === null) {
      if (spec.required) errors.push(`Missing required field "${key}"`);
      continue;
    }
    validateValue(key, v, spec, errors);
  }
  return errors;
}

// Run a registered Python script in a fresh child process with a scratch working directory.
export async function runPythonJob(script, args, opts = {}) {
  const errors = validateScriptArgs(script, args);
  if (errors.length) throw new RunnerHostError('invalid_args', `Invalid arguments: ${errors.join('; ')}`, 400);
  const timeoutMs = Math.max(10, Math.min(JOB_TIMEOUT_MS, Number(opts.timeoutMs) || JOB_TIMEOUT_MS));
  const maxStdoutBytes = opts.maxStdoutBytes || MAX_STDOUT_BYTES;
  const pythonBin = opts.pythonBin || process.env.RUNNER_PYTHON || 'python3';

  const workdir = await mkdtemp(path.join(tmpdir(), 'runner-job-'));
  const started = Date.now();
  try {
    let input;
    try { input = JSON.stringify({ script, args }); }
    catch { throw new RunnerHostError('invalid_args', 'Arguments are too deeply nested or too large to send.', 400); }
    const proc = await runProcess({
      cmd: pythonBin,
      args: ['-I', '-B', BOOTSTRAP],
      input,
      timeoutMs,
      maxStdoutBytes,
      cwd: workdir,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: workdir, TMPDIR: workdir },
    });
    let parsed = null;
    try { parsed = JSON.parse(proc.stdout); } catch {}
    if (!parsed || typeof parsed !== 'object') {
      throw new RunnerHostError('runner_job_error', `The ${script} job did not return a valid result.`, 502);
    }
    if (parsed.ok !== true) {
      const msg = typeof parsed.message === 'string' && parsed.message ? parsed.message.slice(0, 500) : `The ${script} job failed.`;
      throw new RunnerHostError(parsed.error === 'invalid_args' ? 'invalid_args' : 'runner_job_error', msg, parsed.error === 'invalid_args' ? 400 : 502);
    }
    return { runtime: 'runner-python', result: { script, result: parsed.result ?? null, ms: Date.now() - started } };
  } finally {
    try { await rm(workdir, { recursive: true, force: true }); } catch {}
  }
}

// Dispatch one runner-host job. Throws RunnerHostError on any failure.
export async function runJob(toolId, args, opts = {}) {
  const id = String(toolId || '');
  if (id === PY_SCRIPT_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "script": "json_stats", "args": { "data": … } }.', 400);
    const script = args.script;
    if (typeof script !== 'string' || !PY_SCRIPTS.includes(script)) {
      throw new RunnerHostError('invalid_args', `"script" must be one of: ${PY_SCRIPTS.join(', ')}`, 400);
    }
    const inner = args.args === undefined ? {} : args.args;
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object.', 400);
    return runPythonJob(script, inner, opts);
  }
  if (id === FFMPEG_PROBE_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "media": "clip" }.', 400);
    return runFfmpegProbe(args, opts);
  }
  if (id === FFMPEG_TRANSCODE_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "media": "clip", "preset": "mp3-128k" }.', 400);
    return runFfmpegTranscode(args, opts);
  }
  if (id === CLIP_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "videoId": "…", "startSec": 0, "durationSec": 45 }.', 400);
    return runClipJob(args, { ...opts, timeoutMs: CLIP_TIMEOUT_MS });
  }
  if (id === VIDEO_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "path": "/media/video/full/…/1080p/001_Al-Fatihah.mp4", "startSec": 0, "durationSec": 40 }.', 400);
    return runVideoJob(args, { ...opts, timeoutMs: CLIP_TIMEOUT_MS });
  }
  if (id === AUDIO_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "path": "/haramain/…/x.mp3", "startSec": 0, "durationSec": 45, "lines": ["…"] }.', 400);
    return runAudioJob(args, { ...opts, timeoutMs: CLIP_TIMEOUT_MS });
  }
  if (id === DM_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "path": "/embed/video/x4z40zm", "startSec": 0, "durationSec": 45 }.', 400);
    return runDailymotionJob(args, { ...opts, timeoutMs: CLIP_TIMEOUT_MS });
  }
  if (id === ALOULA_TOOL_ID) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new RunnerHostError('invalid_args', '"args" must be a JSON object like { "path": "/aloula/quran/1798915080", "startSec": 0, "durationSec": 60 }.', 400);
    return runAloulaJob(args, { ...opts, timeoutMs: CLIP_TIMEOUT_MS });
  }
  throw new RunnerHostError('unknown_tool', `No runner job handles "${id.slice(0, 64)}".`, 404);
}
