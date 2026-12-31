# Pixelton runner host (Phase 3B)

Separate, authenticated service that runs the fixed Python (M1) and — in M2 — FFmpeg jobs for
Pixelton. The village Worker is the only client: the browser never talks to this host and never
sees its URL or secret. See [`../PHASE3B_SCOPE.md`](../PHASE3B_SCOPE.md) for the full design.

**Status:** M0 (health, manifest, HMAC auth, replay/skew guard) and M1 (`py.script` with
`json_stats`, `csv_summary`, `regex_extract`) are implemented and covered by
`scripts/phase3b-runner-host-tests.mjs`. M2 (FFmpeg) and M3 (Worker client + UI) are not built yet.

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

Errors: `{ok:false, error, message}` with `invalid_args` 400, `unauthorized` 401, `not_found` 404,
`too_large` 413 (request >16 KB or job output >256 KB), `runner_timeout` 504, `rate_limited` 429,
`runner_busy` 503, `runner_job_error` 502.

## Run locally

```sh
export RUNNER_HOST_SECRET="$(openssl rand -hex 32)"
node runner/server.mjs
# → [runner] listening on http://127.0.0.1:8788 (pixelton-runner 0.2.0)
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
docker run --rm -p 8080:8080 -e RUNNER_HOST_SECRET="$(openssl rand -hex 32)" pixelton-runner
```

The image is `node:22-bookworm-slim` + `python3`, runs as the unprivileged `node` user, and has a
`/v1/health` HEALTHCHECK. Deploy it on any container host (Fly.io Machines, Render, Railway, or
Cloudflare Containers), terminate TLS there, then set `RUNNER_HOST_URL` and `RUNNER_HOST_SECRET`
as Cloudflare Worker secrets (M3 connects the Worker to it).

## Tests

```sh
node scripts/phase3b-runner-host-tests.mjs
```

Labels used in the output: `[UNIT]` pure functions, `[REAL LOCAL]` an actual runner host process,
actual Python child processes and real HTTP on 127.0.0.1. Nothing in the suite touches the internet.
