# Phase 3B — Separate authenticated runner host (Python + FFmpeg)

Status: **M0 + M1 + M2 implemented** in [`runner/`](runner/README.md) and **M3 implemented** in the
Worker (`src/runner-host.js`, `src/runner.js`, `src/worker.js`, `src/tools.js`, `src/tools-ui.jsx`;
rebuilt `docs/`) — see §13 · decisions in §10 answered · M4 (deploy host, set Worker secrets, live
verification) pending. With no `RUNNER_HOST_URL` / `RUNNER_HOST_SECRET` set, the live Worker behaves
exactly as before (Python/FFmpeg tools listed as unavailable, runs answer 503 `runner_host_not_configured`).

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

### M3 — Worker client + wiring ✅ (implemented in `src/runner-host.js` + `src/runner.js`)

- `src/runner-host.js`: Web Crypto HMAC-SHA256 signing (`x-runner-timestamp`, `x-runner-nonce`,
  `x-runner-signature = HMAC(secret, ts\nnonce\nsha256hex(body))`), config guard
  (`RUNNER_HOST_URL` + `RUNNER_HOST_SECRET`, ≥32 chars; https + public host, or plain http only
  for loopback; no credentials/path/query/hash), manifest fetch + sanitising (only `py.*` →
  `runner-python`, `ffmpeg.*` → `runner-ffmpeg`; approval always `ask`; ≤12 tools; schema props
  ≤20, enum ≤30 strings of ≤80 chars, min/max, `required` de-duplicated and limited to kept
  props; names/descriptions clipped), 5-minute manifest cache keyed by base URL with stale-list
  fallback and `fresh:true` retry, and `callHostTool` with fixed error mapping: host 400 →
  `invalid_args` 400, 401 → `runner_host_unauthorized` 502, 404 → `unknown_tool` 404, 413 →
  `too_large` 413, 429 → `rate_limited` 429, 503 → `runner_busy` 503, 504 → `runner_timeout`
  504, `runner_job_error` → 502, other/network → `runner_host_unreachable` 502. Redirects,
  non-JSON replies, replies > 300 KB and replies for a different `toolId` are refused; request
  bodies > 24 KB are refused before sending; host messages are scrubbed (URLs → `[link]`,
  control chars stripped, ≤300 chars) and never carry the host URL or secret.
- `src/runner.js`: `py.*` / `ffmpeg.*` ids go to the host only (`getHostToolState` → retry
  `fresh:true` on a miss). Not configured → 503 `runner_host_not_configured`; host configured but
  did not answer / rejected the signature → the host error code (502); answered without the tool
  → 404 `unknown_tool`; otherwise Worker validates args against the sanitised host schema
  (`invalid_args` 400) and calls the host. `listRunnerTools` adds `runnerHostConfigured`,
  `runnerHostOnline`, `runnerHostTools` to `info`.
- `src/worker.js`: `/api/tools` `info` carries the three `runnerHost*` fields; `/api/tools/run`
  unchanged in shape.
- `src/tools.js` + `src/tools-ui.jsx`: `runner-python` (🐍) and `runner-ffmpeg` (🎬) runtimes,
  host status fields through `setRunnerTools`, Tool Library status line
  (`data-runner-status`) showing online / offline / not connected, offline catalog text lists
  HTTP, MCP, Python and FFmpeg. No layout change; no `src/index.css` change.
- Tests: `node scripts/phase3b-runner-host-tests.mjs` → **289/289 passed (109 real-local, 180
  unit)** (sections 1–8 are in that entry file; sections 9–11 live in
  `scripts/phase3b-runner-host-tests-m3.mjs`, imported by the entry file, so each source file
  stays small enough to edit and push) (sections 9–11 cover signing vector vs `runner/auth.mjs`, config guard, schema
  sanitising, manifest cache/TTL/fresh/stale/401/302/oversize, every `callHostTool` mapping, URL
  masking, timeout, redirect refusal, big reply, wrong `toolId`; `runner.js` dispatch + Worker
  routes; client gate; in-process Worker → real host e2e). Phase 3A suite still **117/117 passed
  (116 mock, 1 real outbound)** (updated for `runner_host_not_configured`, `py.*`/`ffmpeg.*`
  without host → 503, `zz.unknown` → 404, unknown runtime rejected).
- Local `wrangler dev` (4.177.0) end-to-end with real host on loopback: `/api/tools` → 200 with
  `runnerHostConfigured:true, runnerHostOnline:true, runnerHostTools:3` and tools
  `py.script`, `ffmpeg.probe`, `ffmpeg.transcode`; `POST /api/tools/run` → 200 for
  `py.script` (`json_stats`, `regex_extract`, `csv_summary`), `ffmpeg.probe`, and
  `ffmpeg.transcode` `gif-480` (121,356 B GIF89a, base64 161,808 chars, under the 256 KB cap);
  unknown script / extra arg / URL-as-media → 400 `invalid_args` (host-validated);
  `zz.unknown` → 404 `unknown_tool`; no secret, host URL or port in any response.
- Note: no Worker-side 12 KB text clip is applied to host results; `agent-runtime.js` still
  clips what the model sees (4000 chars) and the log preview (500 chars), so a transcode's
  base64 is not lost in the HTTP response but is not fed wholesale to the model.

### M4 — verified live (Render free Docker web service)

- Host: `https://pixelton-runner.onrender.com` (Render Free plan, blueprint `render.yaml`,
  `rootDir: runner`, health `/v1/health`, `RUNNER_HOST_PORT=10000`, `RUNNER_HOST_BIND=0.0.0.0`,
  `RUNNER_HOST_RATE_MAX=60`, `RUNNER_MEDIA_ALLOW` set to one sample id `sample`). The user created
  the service and set the matching `RUNNER_HOST_SECRET` on Render and Cloudflare; the secret was
  never written here, in the repo, or printed.
- Live Worker `https://ai-town.poopypantz52.workers.dev`: `/api/tools` →
  `runnerHostConfigured:true, runnerHostOnline:true, runnerHostTools:3` (`py.script`,
  `ffmpeg.probe`, `ffmpeg.transcode`, all `approval: ask` with runtime `runner-python` /
  `runner-ffmpeg`); `httpAllowConfigured:false`.
- `node scripts/phase3b-live-check.mjs` → **19 passed, 0 failed, 0 skipped**. Real runs through
  `POST /api/tools/run` on the deployed host: `json_stats` (nodes=8), `regex_extract` (2 matches),
  `csv_summary` (3 rows, 2 cols), `ffmpeg.probe` (1 stream, 2 s), `ffmpeg.transcode gif-480`
  (61,246 B, base64 matches size, 80 KB reply); 400 `invalid_args` for unknown script, extra arg
  and URL-as-media; 413 `too_large` for an oversized body; 403 `forbidden_origin` cross-origin;
  404 `unknown_tool`; no secret or host URL in any reply.
- Host directly: `/v1/health` 200 (0.11 s), unsigned `/v1/manifest` and `/v1/run` → 401, tampered
  signature → 401.
- Not tested: forced cold start (sleep + wake) and a wrong-secret live run — the cold-start path
  is covered by unit tests and the README documents the first-call `runner_host_unreachable`
  expectation; neither was induced on the live service to avoid keep-alive pings.

### Next

- Remaining optional check: real-model Town Hall run (`node scripts/phase2-live-check.mjs`)
  whenever OpenRouter's free model allows it (was rate-limited).
- Docker image was not built here (no Docker daemon in this workspace); the host was run directly
  with Node for all real-local tests. The Dockerfile's `ffmpeg` package comes from Debian
  bookworm, which ships libx264 and libmp3lame like the local FFmpeg 5.1 build used in tests.
- Host body cap is 16 KB, Worker host-client cap is 24 KB — a request that passes the Worker but
  exceeds 16 KB is refused by the host with 413 `too_large` (mapped through).
