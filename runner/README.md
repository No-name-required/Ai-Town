# Pixelton runner host (Phase 3B)

Separate, authenticated service that runs the fixed Python (M1) and FFmpeg (M2) jobs for
Pixelton. The village Worker is the only client: the browser never talks to this host and never
sees its URL or secret. See [`../PHASE3B_SCOPE.md`](../PHASE3B_SCOPE.md) for the full design.

**Status:** M0 (health, manifest, HMAC auth, replay/skew guard), M1 (`py.script` with `json_stats`,
`csv_summary`, `regex_extract`) and M2 (`ffmpeg.probe`, `ffmpeg.transcode` with `mp4-720p`,
`mp3-128k`, `gif-480`) are implemented and covered by `scripts/phase3b-runner-host-tests.mjs`.
M3 (Worker client + UI) and M4 (deploy + live verification) are next.

## Endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /v1/health` | none | `{ok:true, service, version}` only |
| `GET /v1/manifest` | signed | catalog of registered jobs (tool manifests for the Worker) |
| `POST /v1/run` | signed | `{toolId, args}` → run one registered job → `{ok:true, toolId, runtime, ms, result}` |

### Signing

Every request except health carries:

- `X-Runner-Timestamp`: unix seconds (must be within ±60 s)
- `X-Runner-Nonce`: 32 hex chars, single use (replays rejected for 120 s)
- `X-Runner-Signature`: `hex(HMAC-SHA256(secret, timestamp + "\n" + nonce + "\n" + sha256hex(body)))`

The Worker implementation (M3, `src/runner-host.js`) uses the same algorithm with Web Crypto.
Host-side helper: `runner/auth.mjs` (`signHeaders`, `verifyRequest`).

## Configuration

| Env | Default | Notes |
| --- | --- | --- |
| `RUNNER_HOST_SECRET` | — | **required**, ≥32 chars. The server exits with code 1 if missing/short. `openssl rand -hex 32` |
| `RUNNER_HOST_PORT` | `8788` (Docker: `8080`) | |
| `RUNNER_HOST_BIND` | `127.0.0.1` (Docker: `0.0.0.0`) | put TLS in front in production |
| `RUNNER_JOB_TIMEOUT_MS` | `20000` | capped at 20000 |
| `RUNNER_HOST_RATE_MAX` | `120` | requests per minute per process |
| `RUNNER_MAX_CONCURRENT` | `2` | simultaneous jobs; extra requests get `503 runner_busy` |
| `RUNNER_PYTHON` | `python3` | Python 3 binary |
| `RUNNER_MEDIA_ALLOW` | empty | FFmpeg inputs: `id=https://…,id2=https://…` (see below). Empty → FFmpeg tools are not listed in the manifest |
| `RUNNER_FFMPEG` / `RUNNER_FFPROBE` | `ffmpeg` / `ffprobe` | binaries |
| `YOUTUBE_COOKIES` | empty | optional: YouTube cookies for `clip.youtube` downloads — Netscape `cookies.txt` text or its base64. Needed because YouTube blocks datacenter IPs with “Sign in to confirm you’re not a bot”. Written to a private temp file per job and deleted with it; never logged or returned |

## Registered jobs (M1)

`py.script` — arguments: `{ "script": "json_stats" | "csv_summary" | "regex_extract", "args": { … } }`

| Script | Args | Result |
| --- | --- | --- |
| `json_stats` | `data` (any JSON value) | `type`, `nodes`, `keys`, `maxDepth`, `textBytes`, `types` counts; rejects data nested >64 levels or >5000 items |
| `csv_summary` | `csv` (≤12000 chars), `delimiter` `, ; \t \|`, `has_header` (bool) | `rows`, `columns`, `headers`, `columnStats` (numeric min/max/mean per column, first 20 columns) |
| `regex_extract` | `text` (≤12000), `pattern` (≤200), `flags` (`i`,`m`,`s`), `maxMatches` 1–50, `group` 0–9 | `matches`, `shown`, `truncated` |

Agents never send code, file paths, shell commands or URLs. Each job runs in a fresh
`python3 -I -B` child process via `scripts/_bootstrap.py` with a scratch working directory, no
shell, applied `rlimit`s (256 MB address space, 18 s CPU, 8 MB file, 64 fds, no subprocesses),
a 20 s wall clock and 256 KB stdout cap. Unknown scripts/arguments are rejected on the host, and
the Worker validates the outer schema too.

## Registered jobs (M2 — FFmpeg)

Media sources are configured on the **host**, never sent by the agent. `RUNNER_MEDIA_ALLOW` is a
comma- or newline-separated list of `id=url` entries:

```sh
export RUNNER_MEDIA_ALLOW="clip=https://media.example.org/clip.mp4,tone=https://media.example.org/tone.mp3"
```

- `id`: 1–32 chars, lowercase letters/digits/`_`/`-`; this is the only thing agents see.
- `url`: `https://` only (plain `http://` is accepted only for loopback hosts, for local tests),
  no embedded credentials, no commas, ≤2000 chars.
- Invalid entries are skipped and logged only as a count at startup — URLs are never logged or
  returned in any API response. The manifest lists only the valid ids.

| Tool | Args | Result |
| --- | --- | --- |
| `ffmpeg.probe` | `{ "media": "<id>" }` | `media`, `format {formatName, durationSec, sizeBytes, bitRate}`, `streams` (max 20: codec type/name, width/height, frame rate, duration, bit rate, sample rate, channels, layout), `streamCount`, `truncated`. Built field by field, so ffprobe's `filename` and free-form tags never leave the host. |
| `ffmpeg.transcode` | `{ "media": "<id>", "preset": "mp4-720p" \| "mp3-128k" \| "gif-480" }` | `media`, `preset`, `mime`, `bytes`, `base64` (the output file), `ms` |

Presets (fixed ffmpeg argv, nothing from the caller):

| Preset | Output | Limit |
| --- | --- | --- |
| `mp4-720p` | H.264 (CRF 28, veryfast) + AAC 96k, scaled to fit 1280×720 with even dimensions, `faststart` | first 15 s |
| `mp3-128k` | MP3 128 kbps, no video | first 15 s |
| `gif-480` | animated GIF, 8 fps, 480 px wide, 64-colour palette, no audio | first 6 s |

Transcode output is capped at **160 KB binary** (≈213 KB as base64, so the JSON response stays
under 256 KB); larger outputs fail with `413 too_large` and a message suggesting a smaller source.
FFmpeg/ffprobe run through the same no-shell `runProcess` helper with a fresh scratch working
directory, 20 s wall clock and minimal env. Inputs use `-protocol_whitelist http,https,tcp,tls`
(no `file:`, `concat:`, `subfile:` etc. — a local path can never be read) and `-max_redirects 0`
(HTTP redirects are refused, not followed). Only the manifest ids and fixed presets are accepted;
unknown media ids, presets, URL strings and extra arguments → `400 invalid_args`.

Runtime names in results and manifests: `runner-python` for `py.script`, `runner-ffmpeg` for the
FFmpeg jobs.

Errors: `{ok:false, error, message}` with `invalid_args` 400, `unauthorized` 401, `not_found` 404
(unknown job id), `too_large` 413 (request >16 KB or transcode output >160 KB), `runner_timeout`
504, `rate_limited` 429, `runner_busy` 503, `runner_job_error` 502 (job failed: unreadable media,
refused redirect, encoder error). Messages never include the media URL, host paths or stderr.

## Run locally

```sh
export RUNNER_HOST_SECRET="$(openssl rand -hex 32)"
# optional: export RUNNER_MEDIA_ALLOW="clip=https://media.example.org/clip.mp4"
node runner/server.mjs
# → [runner] listening on http://127.0.0.1:8788 (pixelton-runner 0.3.0); media sources allowlisted: 0
```

Signed call (in another shell with the same `RUNNER_HOST_SECRET`):

```sh
node --input-type=module -e "
import { signHeaders } from './runner/auth.mjs';
const body = JSON.stringify({ toolId: 'py.script', args: { script: 'json_stats', args: { data: { hello: [1, 2, 3] } } } });
const res = await fetch('http://127.0.0.1:8788/v1/run', { method: 'POST', headers: { 'content-type': 'application/json', ...signHeaders({ secret: process.env.RUNNER_HOST_SECRET, body }) }, body });
console.log(res.status, await res.text());
"
```

## Docker

```sh
docker build -t pixelton-runner runner/
docker run --rm -p 8080:8080 \
  -e RUNNER_HOST_SECRET="$(openssl rand -hex 32)" \
  -e RUNNER_MEDIA_ALLOW="clip=https://media.example.org/clip.mp4" \
  pixelton-runner
```

The image is `node:22-bookworm-slim` + `python3` + `ffmpeg` (with `ffprobe`), runs as the
unprivileged `node` user, and has a `/v1/health` HEALTHCHECK. Deploy it on any container host
(Fly.io Machines, Render, Railway, or Cloudflare Containers), terminate TLS there, then set
`RUNNER_HOST_URL` and `RUNNER_HOST_SECRET` as Cloudflare Worker secrets.

## Render (free Docker web service)

`render.yaml` at the repo root is a blueprint for a Free Docker web service (`rootDir: runner`,
health check `/v1/health`). Dashboard → **New → Blueprint** → pick the repo → confirm the **Free**
instance. Render prompts for `RUNNER_HOST_SECRET` (it is `sync: false`, so nothing secret lives in
this repo) and for the optional `RUNNER_MEDIA_ALLOW`. No card, no persistent disk, no background
worker.

Port: Render sets `PORT=10000` and routes to it. The blueprint also sets `RUNNER_HOST_PORT=10000`;
`server.mjs` falls back to `PORT` when `RUNNER_HOST_PORT` is unset, and always binds `0.0.0.0`.

Free-tier behaviour to expect (not a bug):

- The service **spins down after 15 minutes without inbound traffic** and takes about a minute to
  wake. The Worker's manifest probe gives up after 6 s and a run after 25 s, so the first request
  after a sleep reports the host as offline (`runner_host_unreachable`) instead of hanging. A
  second attempt once the service is awake succeeds.
- 512 MB RAM / shared CPU: Python jobs stay well inside it (the bootstrap caps address space at
  256 MB); long FFmpeg transcodes can hit the 20 s job timeout and answer `runner_timeout`.
- The filesystem is ephemeral: jobs only write to per-run temp directories that are deleted after
  each run. Nothing persistent is stored, so a restart or sleep loses nothing.

## Connecting the Worker (M3)

The Worker (`src/runner-host.js`) signs every host request with HMAC-SHA256 and talks to the host
at its origin (`/v1/manifest`, `/v1/run`). Worker configuration:

| Worker variable | Notes |
| --- | --- |
| `RUNNER_HOST_URL` | Host origin only (e.g. `https://your-runner.fly.dev`). Must be https unless it is a loopback address (local testing). No path, query or credentials. |
| `RUNNER_HOST_SECRET` | Same value as the host's `RUNNER_HOST_SECRET`, ≥32 chars. Set it as a Worker secret, never in source. |

How the Worker reports host outcomes (`{ok:false, error, message}` on `/api/tools/run`):

| Situation | Error | HTTP |
| --- | --- | --- |
| `RUNNER_HOST_URL`/`RUNNER_HOST_SECRET` not set | `runner_host_not_configured` | 503 |
| Host unreachable, timed out, 5xx, redirect, bad JSON, oversized or mismatched reply | `runner_host_unreachable` (or `runner_timeout` on timeout) | 502 / 504 |
| Host rejected the Worker's signature (secret mismatch or clock skew) | `runner_host_unauthorized` | 502 |
| Host answered but does not offer the tool | `unknown_tool` | 404 |
| Host answered `invalid_args` / `too_large` / `rate_limited` / `runner_busy` / `runner_job_error` | same code passed through | 400 / 413 / 429 / 503 / 502 |

`/api/tools` `info` reports `runnerHostConfigured`, `runnerHostOnline`, `runnerHostTools`, and the
Tool Library status line shows whether the Python/FFmpeg host is online, offline or not
connected. Host URLs, secrets and paths are never included in Worker responses or logs.

## Tests

```sh
node scripts/phase3b-runner-host-tests.mjs
```

Labels used in the output: `[UNIT]` pure functions, `[REAL LOCAL]` an actual runner host process,
actual Python and FFmpeg child processes, a throwaway local media HTTP server and real HTTP on
127.0.0.1. Nothing in the suite touches the internet. FFmpeg tests generate their own 2 s MP4 and
3 s MP3 with `lavfi` sources, so `ffmpeg`/`ffprobe` must be installed.
