# Phase 3B — Separate authenticated runner host (Python + FFmpeg)

Status: **M0 + M1 + M2 implemented** in [`runner/`](runner/README.md) (see §13) · decisions in §10
answered · M3/M4 (Worker client, deploy, live verification) pending · nothing in `src/` or `docs/`
has changed for Phase 3B yet.

## 1. Goal

Add Python and FFmpeg tools to Pixelton without running untrusted code or native binaries in the
village Worker. The village Worker stays the **control plane** (catalog, same-origin check, rate
limit, result clipping, error mapping). A small **runner host** — a separate HTTPS service owned by
the project — is the **execution plane** (fixed, registered jobs in a sandboxed process).

Non-goals: arbitrary code typed by an agent or user, runtime `pip install`, GPU, streaming media,
persistent storage on the runner, any UI redesign.

## 2. Why a separate host

Cloudflare Workers cannot run native binaries (`ffmpeg`/`ffprobe`) or normal Python packages; Python
Workers are Pyodide/WASM only. A container-capable host is the simplest viable option:

| Option | Notes |
| --- | --- |
| **Cloudflare Containers / Sandbox SDK** | Same account, but needs a Workers **Paid** plan and deploy credentials. Would be the first choice if the account has it. |
| **Fly.io Machines (Docker)** | Small Dockerfile, one always-on-ish machine with autostop, cheap; simple secret + TLS. Recommended default. |
| Render / Railway (Docker) | Equivalent; pick whichever account exists. |

The runner image is portable across all three — the choice only affects deploy config.

## 3. Architecture

```
Browser (Pixelton page)
   │  POST /api/tools/run  {toolId, args}        same-origin, catalog tools only
   ▼
Village Worker  (src/worker.js → src/runner.js → src/runner-host.js)   ← control plane
   │  http.fetch / mcp.*      unchanged (Phase 3A, in-Worker)
   │  py.* / ffmpeg.*  ──►  HTTPS + HMAC-signed POST {RUNNER_HOST_URL}/v1/run
   ▼
Runner host (project-owned Docker service)                              ← execution plane
   ├─ GET  /v1/health
   ├─ GET  /v1/manifest   registered jobs + argument schemas + presets
   └─ POST /v1/run        verify HMAC → validate job id + args → sandbox job → JSON result
```

- **Catalog**: `/api/tools` asks the runner host for `/v1/manifest` (cached 5 min, like MCP) and
  publishes each job as a tool with runtime `runner-python` (ids `py.<job>` / `ffmpeg.<job>`). If
  the host is unset or unreachable, no `runner-python` tools are listed and the UI keeps the
  "runner required, not yet available" state.
- **Execution**: `runRunnerTool()` in `src/runner.js` delegates ids starting `py.` / `ffmpeg.` to
  the new client; the browser never talks to the runner host and never sees its URL or secret.

## 4. v1 job catalogue (fixed; no arbitrary code)

| Tool id | What it does | Args (validated on host too) |
| --- | --- | --- |
| `py.script` | Runs one of a **small registered set of reviewed Python scripts** on the host (e.g. `json_stats`, `csv_summary`, `regex_extract`), each with its own argument schema and JSON-only output. Agents choose a script id + JSON args — never source code. | `script` (enum), `args` (object per script schema) |
| `ffmpeg.probe` | `ffprobe -print_format json` on an input taken from the host's own **media allowlist** (host env `RUNNER_MEDIA_ALLOW`, checked on the host; the Worker never passes arbitrary URLs). | `media` (id from allowlist) |
| `ffmpeg.transcode` | One registered preset (e.g. `mp4-720p`, `mp3-128k`, `gif-480`) on an allowlisted media id; output returned as base64 under a small cap, or written to R2 and returned as an opaque artifact id + size (decide in §10). | `media` (enum), `preset` (enum) |

Hard rules: no `eval`, no `exec` of supplied strings, no shell, no file paths from the agent, no
runtime downloads, no network from inside a job (except none — outputs are returned over the
existing response).

## 5. Wire protocol and authentication

Worker → runner host, HTTPS only, no redirects, host must pass the same private-address guard as
`isPrivateHost()`.

Headers on every request:
- `X-Runner-Timestamp`: unix seconds
- `X-Runner-Nonce`: 128-bit random hex
- `X-Runner-Signature`: `hex(HMAC-SHA256(secret, timestamp + "\n" + nonce + "\n" + sha256hex(body)))`

Runner host rejects: missing headers, timestamp skew > 60 s, reused nonce (in-memory 60 s cache),
bad signature (constant-time compare) → `401` with a generic body. TLS terminates at the host.
No secret or runner URL is ever returned to the browser; the catalog exposes only counts.

Proposed config:
- Worker secret `RUNNER_HOST_URL` (e.g. `https://pixelton-runner.fly.dev`)
- Worker secret `RUNNER_HOST_SECRET` (≥ 32 random bytes, hex/base64)
- Runner host env: `RUNNER_HOST_SECRET`, `RUNNER_MEDIA_ALLOW` (optional), per-job limits.

## 6. Runner host design

- One small service (Node 22 **or** Python 3.12 + FastAPI; either is fine) in a Docker image with
  pinned deps and `ffmpeg`/`ffprobe` from the distro.
- Per request: authenticate → look up job → validate args against the job's JSON schema → run the
  job in a **fresh child process** (per-job worker script) with:
  - wall clock ≤ 20 s (Worker aborts at 25 s), CPU 1, memory 256 MB, tmpfs 64 MB, no shell,
  - stdin = JSON args, stdout = JSON result, stderr captured but clipped,
  - result size ≤ 256 KB (host) and clipped again in the Worker (12 KB text / JSON parsed, same as
    Phase 3A).
- Service-level: global concurrency cap (e.g. 2), queue cap, body cap 16 KB, request rate limit,
  non-root user, read-only root filesystem, `no-new-privileges`.
- Health endpoint is unauthenticated but returns only `{ok:true}`.

## 7. Worker + client changes

| File | Change |
| --- | --- |
| `src/runner-host.js` (new) | Signed fetch client, manifest cache + `resetRunnerHostCache()`, `runHostJob()`, `RunnerError` mapping, output clipping. |
| `src/runner.js` | In `listRunnerTools()` / `runRunnerTool()`: handle `py.*`/`ffmpeg.*` via the host client; `info.runnerHostConfigured`, `info.runnerHostTools`. |
| `src/worker.js` | No new routes. `/api/tools` info gains `runnerHostConfigured`; `/api/tools/run` unchanged. |
| `src/tools.js` | Add `'runner-python'` to `RUNNER_RUNTIMES` (client accepts host tools); `checkToolCall` error text for host-offline. |
| `src/tools-ui.jsx` | Status line: `🧪 Runner host: online/offline · N Python/FFmpeg tools`. Tool cards show the existing `runner-python` badge; the "not yet available" note is replaced by the connected/unconfigured state. No layout redesign. |
| `src/agent-runtime.js`, `src/store.js` | None expected (tools already flow through `buildOfferedTools` / `checkToolCall` / `toolLog` / budget logic). Verify `runtime: 'runner-python'` logs and usage as in Phase 3A. |
| `scripts/phase3b-runner-host-tests.mjs` | New suite (see §9). |
| `runner/` (new dir) | Runner host source + `Dockerfile` + small README. Not part of the Worker bundle. |

New error codes (on top of Phase 3A): `runner_host_not_configured` 503, `runner_host_unreachable`
502, `runner_host_unauthorized` 502 (secret mismatch — logged host-side, not shown to browser beyond
a generic message), `runner_timeout` 504, `runner_job_error` 502, `too_large` 413 (output cap),
`unknown_tool` 404 (unregistered job).

## 8. Security controls (must all hold before deploy)

1. Only catalogued jobs run; ids validated against the host manifest; unknown → 404.
2. No agent-supplied code, script source, shell command, file path or arbitrary URL.
3. Args validated twice: Worker (`validateRunnerArgs` against manifest schema) and host.
4. HMAC auth + timestamp + nonce replay protection; constant-time compare; secret only in Worker
   secrets and host env.
5. HTTPS only, private/internal hostnames blocked, no redirects followed.
6. Process sandbox: non-root, no network from jobs, rlimits, read-only FS, wall-clock and memory
   caps; no persistent state between jobs.
7. Size limits at every hop: request 24 KB (Worker) / 16 KB (host), result 256 KB (host) / 12 KB
   (Worker clip), `ffmpeg` output base64 cap.
8. Rate limiting: shared Worker bucket (30/min per isolate, Phase 3A) plus host-side cap.
9. Permission gate unchanged: `checkToolCall` (auto/ask/deny) runs before any call; pending/denied
   calls never reach `/api/tools/run`; results logged in `toolLog` and counted in usage.
10. Never expose runner URL, secret, host paths, or raw stderr to the browser; generic messages.
11. Saved village data untouched (`LS_KEY='ai-village-v1'`); runner tools are never persisted.

## 9. Test plan

**Mock (Node, no network)** — `scripts/phase3b-runner-host-tests.mjs`, same runner style as Phase 3A:
- HMAC sign/verify vectors, skew rejection, nonce replay rejection, wrong secret → 401 mapping.
- Manifest → catalog (runner-python only when configured/reachable), cache TTL, `resetRunnerHostCache`.
- Unknown job, invalid args (Worker + host), host 5xx, malformed JSON, oversized result → clipped.
- Worker route integration through `src/worker.js` with injected fetch (as Phase 3A tests do).
- Client gate: `runner-python` tool offered only when granted + auto; ask-mode pending never calls;
  deny-mode hidden; budget exhausted blocks; log entry runtime `runner-python`.
- Regression: all 114 Phase 3A checks still pass.

**Real (actual deployment, clearly labelled)** — in this order:
1. Build the runner image locally, run it on `127.0.0.1` (host side), run the **real** Worker via
   `wrangler dev` with `RUNNER_HOST_URL` pointing at it and stub secret: real `py.script`
   (`json_stats`), real `ffmpeg.probe` and one `ffmpeg.transcode` on a small allowlisted media file;
   verify HMAC end-to-end, timeout (job that sleeps), oversized output, bad signature → 401.
2. Deploy the runner host to the chosen host; `curl /v1/health` and signed `/v1/manifest`.
3. Set `RUNNER_HOST_URL` + `RUNNER_HOST_SECRET` as Cloudflare Worker **secrets** (dashboard — never
   in chat or files); confirm Cloudflare deploy.
4. Live checks: `/api/tools` lists `py.*`/`ffmpeg.*`; `/api/tools/run` real Python job → 200 with
   result; FFmpeg probe/transcode → 200; foreign Origin → 403; bad tool id → 404; runner host
   stopped → 502 `runner_host_unreachable` (no crash, no leak); catalog back to HTTP/MCP only.
5. Browser-level: Tool Library status shows runner host online; grant a Python tool to an agent,
   run it from the page; approve/deny a pending call; check the execution log entry.
6. Real-model Town Hall run (`scripts/phase2-live-check.mjs`) once OpenRouter allows it.

## 10. Decisions (answered)

1. **Hosting + credentials**: still open — Fly.io Machines / Cloudflare Containers (Paid) /
   Render / Railway. Not needed for M0–M2 (local Docker/Node run); needed before M4 deploy.
2. **v1 Python jobs**: ✅ confirmed — registered scripts `json_stats`, `csv_summary`,
   `regex_extract`; no custom scripts, ever.
3. **FFmpeg media source & output**: ✅ confirmed — inputs are **host-allowlisted URLs**
   (`RUNNER_MEDIA_ALLOW` on the runner host); output is **base64 under a cap** for v1.
4. **Secret provisioning**: ✅ the user sets `RUNNER_HOST_SECRET` on the host and in Cloudflare
   (dashboards only, never in chat or files). The host refuses to start with a secret shorter
   than 32 characters.

## 11. Milestones (each ends with a runnable check)

| # | Deliverable | Done when |
| --- | --- | --- |
| M0 | Runner host skeleton: Dockerfile, `/v1/health`, `/v1/manifest`, HMAC verify + replay/skew guard | local container answers signed manifest; unsigned → 401 |
| M1 | Python jobs (`py.script` + 2–3 registered scripts) with child-process sandbox + limits | real local run of `json_stats` passes; oversize/timeout rejected |
| M2 | FFmpeg jobs (`ffmpeg.probe`, `ffmpeg.transcode` preset) | real probe + transcode on sample media; output cap enforced |
| M3 | Worker client `src/runner-host.js` + `runner.js` wiring + `tools.js` runtime + status line | mock suite green; local `wrangler dev` end-to-end real run green |
| M4 | Deploy runner host, set Worker secrets, live verification, regression of 114 Phase 3A checks | live `/api/tools/run` executes `py.script` and `ffmpeg.probe`; full live verifier passes |

## 12. Acceptance criteria

- `runner-python` tools appear in the Tool Library only when the runner host is configured and
  reachable; status line states host state and tool count.
- A granted, auto-mode agent can run a real Python job and a real FFmpeg job through
  `POST /api/tools/run`; ask-mode waits for approval; deny-mode hides the tool; budget-exhausted
  agents are blocked.
- Every failure path returns a structured `{ok:false,error,message}` with the documented code and
  never leaks the runner URL, secret, or host paths.
- All Phase 3A checks and the existing browser-JS tools keep working; saved village data untouched.
- Nothing is deployed until the mock suite and the real local end-to-end run pass.

## 13. Progress

### M0 — runner host skeleton ✅ (implemented in `runner/`)

- `runner/server.mjs` (zero-dependency Node HTTP service, health / manifest / run), `runner/auth.mjs`
  (HMAC-SHA256 signing + verification, ±60 s timestamp window, 120 s nonce replay cache,
  constant-time compare, ≥32-char secret required at startup), `runner/errors.mjs`,
  `runner/process.mjs` (no-shell child processes, wall clock, stdout/stderr caps),
  `runner/Dockerfile` (node:22-bookworm-slim + python3, non-root, healthcheck), `runner/package.json`.
- Host-level guards: 16 KB body cap, 64-char tool-id cap, 120 req/min rate limit (429 +
  `Retry-After`), 2 concurrent jobs (503 `runner_busy`), structured `{ok:false,error,message}`.

### M1 — Python jobs ✅ (implemented in `runner/`)

- `py.script` with `json_stats`, `csv_summary`, `regex_extract` (`runner/scripts/jobs/*.py`), run by
  `runner/scripts/_bootstrap.py` (`python3 -I -B`, fresh scratch cwd, rlimits: 256 MB address space,
  18 s CPU, 8 MB file, 64 fds, no subprocesses).
- Host-side per-script argument validation (`runner/jobs.mjs`), `data: null` accepted for
  `json_stats`, `flags` must be `i`,`m`,`s` in order without repeats.
- Tests: `node scripts/phase3b-runner-host-tests.mjs` → **92/92 passed (52 real-local, 40 unit)**
  covering signing/skew/replay, manifest, real HTTP auth, real Python runs of all three scripts,
  invalid args, unknown job, size/timeout limits, bootstrap path-traversal refusal, rate limit,
  startup guards. Phase 3A suite still 114/114.

### M2 — FFmpeg jobs ✅ (implemented in `runner/media.mjs` + `runner/jobs.mjs`)

- `ffmpeg.probe` and `ffmpeg.transcode` (`mp4-720p`, `mp3-128k`, `gif-480`), runtime
  `runner-ffmpeg` (a refinement of the earlier "everything is `runner-python`" note: M3 adds both
  `runner-python` and `runner-ffmpeg` to `RUNNER_RUNTIMES`).
- Inputs come only from the host's `RUNNER_MEDIA_ALLOW="id=https://…,id2=https://…"` allowlist
  (https only; plain http only for loopback tests; ids are opaque labels). Agents send a media id,
  never a URL, path, filter or codec. Invalid entries are skipped and logged as a count only.
- The FFmpeg tools appear in `/v1/manifest` only when at least one media source is allowlisted;
  with none, calling them returns `400 invalid_args` ("no media sources are configured").
- `ffprobe` runs with `-protocol_whitelist http,https,tcp,tls` and `-max_redirects 0` (local files
  and redirects are refused); the result is rebuilt field by field (no `filename`, no tags), max 20
  streams.
- `ffmpeg.transcode` runs fixed argv presets in a fresh scratch directory (no shell, 20 s wall
  clock): `mp4-720p` H.264/AAC scaled to fit 1280×720, first 15 s; `mp3-128k` first 15 s;
  `gif-480` 8 fps, 480 px wide, 64 colours, first 6 s. Output is returned as base64; binary cap
  **160 KB** (≈213 KB base64, keeping the JSON response under 256 KB) → `413 too_large` beyond it.
- Dockerfile now installs `ffmpeg` (ffmpeg + ffprobe) and copies `media.mjs`; package version 0.3.0.
- Tests: `node scripts/phase3b-runner-host-tests.mjs` → **170/170 passed (95 real-local, 75 unit)**.
  The M2 part generates a real 2 s MP4 and 3 s MP3 with `lavfi` in a temp dir, serves them from a
  throwaway local HTTP server, and checks: manifest/enum, real probe facts (h264/aac 160x120 10 fps,
  mp3 44100 Hz), no URL/path/`filename` in results, redirect refused without a follow-up request,
  404 source → 502, bad ids/presets/extra args/URL-as-media → 400, all three presets produce valid
  files (re-probed: H.264 960×720 + AAC, MP3 128 kbps, GIF 480×360), base64 length == `bytes` and
  response < 256 KB, 2 KB cap → `too_large` 413, logs carry tool ids/timings only.

### Next

- **M3**: `src/runner-host.js` Worker client, `runner.js` dispatch (`py.*` / `ffmpeg.*`),
  `tools.js` runtime enablement (`runner-python`, `runner-ffmpeg`), Tool Library status line,
  rebuild `docs/`, local `wrangler dev` end-to-end run.
- **M4**: deploy the image, user sets `RUNNER_HOST_URL` + `RUNNER_HOST_SECRET` in Cloudflare, live
  verification, then the real-model Town Hall run when OpenRouter allows it.
- Docker image was not built here (no Docker daemon in this workspace); the host was run directly
  with Node for all real-local tests. The Dockerfile's `ffmpeg` package comes from Debian
  bookworm, which ships libx264 and libmp3lame like the local FFmpeg 5.1 build used in tests.
- The Worker-side 12 KB text clip must not truncate a successful `ffmpeg.transcode` result (base64
  is up to ~213 KB); M3 handles transcode results separately from text clipping, within the
  256 KB host cap.
