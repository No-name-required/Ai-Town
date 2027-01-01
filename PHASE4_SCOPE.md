# Phase 4 — Islamic Channel Studio (scope & decisions)

Goal: an area of Pixelton that manages the existing Islamic content channel across Instagram,
TikTok and Pinterest, publishing only through Buffer (already connected to all three accounts;
Buffer stays the central scheduling system).

Hard rules (carried for the whole phase):

- $0: no paid service, no card. Buffer Free limits respected (10 scheduled posts per channel at
  a time; 1 API key; 600 requests/24 h).
- No fabrication: never invent Qur'anic Arabic, reciters, verse references or translations.
  Captions must carry the exact reference; a translation needs its named source; Arabic in a
  caption is only accepted when marked as copied from a trusted source.
- Nothing is posted or scheduled without the user's explicit approval of that project.
- Buffer credentials live in Cloudflare Worker secrets (`BUFFER_API_KEY`, optional
  `BUFFER_ORG_ID`) and never reach the browser, GitHub, logs or chat.
- Existing phases (Town Hall, agents, Tool Library, approvals, Python/FFmpeg runner) are reused
  and untouched. Starter village and saved data stay as they are; the channel state is a new
  optional field (`town.channel`) that older saves get as an empty state.

## Stage 1 (this change): Discovery House + Buffer integration

- `src/channel.js` — pure model and rules (browser + Node):
  - Qur'an metadata for all 114 surahs (ayah counts + names); `referenceOf()` makes references
    like `Ar-Rahman 55:1–13`; impossible references are rejected.
  - Five houses: Discovery, Production, Writing, Quality Control (optional), Publishing — with
    what each may do and must not do.
  - Project record (task id `ICH-YYYYMMDD-NN`): source record, passage, production/asset record,
    per-platform writing, QC auto + manual checks, approval, Buffer post records, history.
  - Gates: production needs permission recorded as `allowed` **with a note**; writing needs a
    ready production with an attached exported asset; QC needs captions passing the writing
    rules; approval can only be requested after QC; Buffer scheduling only after the user
    approves.
  - Duplicate prevention: `postDedupeKey(channelId, mediaId, caption, slot)`; a second post with
    the same key is refused (`canSchedule`/`recordPost`).
  - Buffer Free cap: 10 scheduled posts per channel (`SCHEDULED_CAP`); drafts do not count.
- `src/buffer.js` — Worker-only Buffer client for the **current** Buffer API:
  - GraphQL endpoint `https://api.buffer.com`, `Authorization: Bearer BUFFER_API_KEY`.
  - `account.organizations` → `channels(input:{organizationId})` (id, name, displayName,
    service, avatar, isQueuePaused) → `posts` filtered to `status: [scheduled]`.
  - `createPost(input: {text, channelId, schedulingType, mode, dueAt?, saveToDraft?, assets?})`:
    draft = `addToQueue` + `saveToDraft: true`; queue = `addToQueue`; custom = `customScheduled`
    with a future ISO `dueAt`. Assets are `[{video:{id, metadata:{thumbnailOffset}}}]` or
    `[{image:{id}}]`. Typed `MutationError`/`LimitReachedError` are mapped to
    `buffer_post_refused` / `buffer_scheduled_limit`. Never uses the legacy REST API or
    share-now.
  - Uploads: single-request tus POST to `https://uploads.buffer.com/uploads` (≤ 3 MB here),
    `Upload-Metadata: filename …,organizationId …` in base64, needs the `assets:write` scope.
  - Errors: `buffer_not_configured` (503), `buffer_unauthorized` (wrong key or scope),
    `buffer_rate_limited` (429 + retryAfter), `buffer_unreachable` / `buffer_timeout`,
    `buffer_bad_json`, `buffer_upstream`, `buffer_no_organization`, `buffer_org_required`,
    `buffer_invalid_input`, `buffer_upload_failed`, `buffer_scheduled_limit`. Messages are
    fixed strings; the key never appears in them.
- Worker routes (`src/worker.js`): `GET /api/buffer/status`, `GET /api/buffer/channels`,
  `GET /api/buffer/scheduled`, `POST /api/buffer/posts`, `POST /api/buffer/upload`.
  Mutations require same-origin, are size-capped and rate-limited (40 Buffer calls/minute per
  isolate). Scheduled (`queue`/`custom`) posts are checked against the live 10-per-channel count
  before creation.
- `src/channel-ui.jsx` — "🕌 Channel Studio" button in the town header (modal, same pattern as
  Tool Library / Testing Centre): tabs Projects, Discovery House, Approvals, Buffer, Houses.
  Buffer tab shows connection state and connected channels with scheduled counts; Discovery tab
  records a source and opens a project; project view walks Discovery → Passage → Production →
  Writing → QC → Approval → Buffer with every gate visible; the Buffer section only unlocks
  after approval and confirms before creating a draft or scheduling.
- `src/store.js`: `town.channel = emptyChannelState()` in `freshState`, `normChannelState` on
  load (old saves keep working, junk is dropped).
- `src/App.jsx`: one new header button + modal render. No other UI change.
- `scripts/phase4-tests.mjs`: 34 checks — 27 pure channel-rule checks, 7 mocked Buffer client
  checks, 2 real local Worker route checks with a mocked Buffer upstream; real Buffer API check
  is opt-in (`BUFFER_LIVE=1 BUFFER_API_KEY=…`) and read-only (status/channels/scheduled only).

## Not in Stage 1 / next stages

- Stage 2: done — see "Stage 2" above (Production House drives `ffmpeg.probe`/`ffmpeg.transcode`
  to make real 9:16 clips and attaches the export bytes).
- Stage 3: done — see "Stage 3" above (town agents research candidates, draft captions and
  review the QC checklist through the existing agent runtime; every reply is a proposal the user
  reviews and applies).
- Stage 4: scheduling automation and status polling (post status, failures, retries).

## Stage 2 (this change): Production House makes real 9:16 clips

- `runner/media.mjs`: new fixed preset `vertical-9x16` on the existing `ffmpeg.transcode` tool —
  720×1280 MP4 (H.264 veryfast crf 30 + AAC 64k mono, `+faststart`), up to 12 s, source
  **letterboxed** (`scale=...:force_original_aspect_ratio=decrease,pad=...:black`), never cropped or
  altered. Optional `startSec` (whole seconds, 0–3600) is accepted only by presets that opt in
  (`startArg: true`), placed before `-i`; all other presets reject it. Output cap is per preset:
  160 KB for `mp4-720p`/`mp3-128k`/`gif-480` (unchanged), 1200 KB for `vertical-9x16`.
  `ffmpeg.probe`/`mp4-720p`/`mp3-128k`/`gif-480` behaviour is unchanged; the manifest schema now
  also lists the optional `startSec` (integer 0–3600) and the `vertical-9x16` preset enum.
- `src/runner-host.js`: reply cap raised 300 KB → 2.2 M chars so a 1.2 MB clip fits as base64.
- `src/channel.js` (pure): `RENDER_PRESET`, `MEDIA_ID_RE`, `MAX_START_SEC`, `base64Bytes()`,
  `probeFacts()` (read-only facts from `ffmpeg.probe`), `planRender()` (gate: permission allowed +
  note, passage confirmed, valid media id, start 0–3600), `checkRenderProbe()` (needs video AND
  audio, ≥ 5 s after the start offset, expected duration = min(12 s, remaining)),
  `assetFromRender()` (only `vertical-9x16`, MP4, exactly 720×1280, bytes = decoded base64 length,
  ≤ 1200 KB, same media id/start) → asset record with `preset`, `mediaId`, `startSec`, `filename`,
  `sourceRef = "media:<id> · <source url>"`. `attachAsset()` now keeps those fields.
- `src/channel-ui.jsx` Production House: media source picker filled only from the runner host's
  own allowlist ids (via the tool catalog), start offset, **Probe source**, **Render 9:16 clip**
  (confirms first; sets status rendering → ready/failed; attaches the real bytes). Shows runner
  status and what to set (`RUNNER_MEDIA_ALLOW` on Render) when no media id exists.
- `src/App.jsx`: passes `town.toolRegistry.runner` + `runnerInfo` into the Channel Studio modal.
- `scripts/phase4-stage2-tests.mjs`: 14 checks — pure rules + **real local FFmpeg** (probe an 8 s
  1280×720 loopback source, transcode `vertical-9x16`, verify with ffprobe 720×1280 h264+aac, trim
  via `startSec`, attach + auto QC 9:16 checks) + mocked-host reply cap. No network, no posting.
- `scripts/phase3b-runner-host-tests.mjs` / `-m3.mjs`: preset list + reply-cap expectations updated
  to the new preset and cap (291/291 still pass).

## Stage 3 (this change): town agents help Discovery, Writing and QC

Town agents (Town Hall) can now help the three Channel Studio houses. They run through the
**existing** agent runtime (`runAgentTask` + the approved model assignment gate) and the Agent
assignments approval centre; there is no new model integration. Every agent reply is a
**proposal** the user reviews and applies item by item — nothing is applied, ticked, scheduled or
published by an agent.

- `src/channel-agents.js` (new, pure — no network): `approvedAgents()` (only agents with
  `modelAssignment.approved === true` are offered), `buildCaptionPrompt()`, `buildQcPrompt()`,
  `buildDiscoveryPrompt()`, `extractJson()` (balanced, string-aware, tolerates prose/code fences),
  `validateCaptionDraft()`, `parseCaptionProposal()`, `parseQcReview()`,
  `parseDiscoveryCandidates()`, `makeProposal()`, `addProjectProposal()`,
  `applyCaptionProposal()`, `rejectProposal()`, `acceptQcItem()`, `addDiscoveryProposal()`,
  `dismissDiscoveryProposal()`, `markDiscoveryCandidateUsed()`. Limits: `MAX_PROPOSALS=12`,
  `MAX_RAW_CHARS=6000`, `MAX_DISCOVERY=12`, `MAX_CANDIDATES=6`, `MAX_CAPTIONS=5` (captions read
  from one reply; the prompt asks for up to 3).
- **Writing rules** (enforced in `validateCaptionDraft`, not just prompted): the caption must
  contain the exact `referenceOf(passage)` string; within `TEXT_LIMITS` and `MAX_HASHTAGS`; **no
  Arabic script** (agents may never write Arabic or Qur'anic text); every `n:m` reference must be
  inside the project's surah/ayah range; no other surah name (the project's own name is hidden
  first, so An-Nasr does not trip on An-Nas); a translation needs a named source, no Arabic,
  ≤ 600 chars, source name ≤ 80.
- **Proposals**: stored per project at `project.agentProposals` (`pending` → `applied` /
  `rejected`), keeping the agent, model, `simulated` flag, `raw` reply (clipped), `items`,
  `rejected` (with reasons) and `errors`. Discovery suggestions are channel-level at
  `channel.discoverySuggestions`; opening a candidate goes through `newProject()` and permission
  always starts as **pending**.
- **Apply caption**: sets `writing[platform].draftedBy = { agentId, agentName, model, simulated,
  at, proposalId }`, status `draft`, clears `arabicSource`; refused if the project is approved or
  the proposal already handled. Any manual edit resets `draftedBy`.
- **QC review**: verdicts `pass | fail | unclear`; unknown ids dropped, duplicates ignored,
  unanswered items listed as `missing`. `acceptQcItem()` only accepts `pass`, ticks
  `qc.manual[id]` and records `qc.manualSource[id] = { from: 'agent', agentId, agentName,
  simulated, model, verdict, note, acceptedBy: 'user', at, proposalId }` — the click stays the
  user's, and the agent's reason is kept on the item. Refused if the project is approved.
- `src/channel.js`: `emptyChannelState()` adds `discoverySuggestions`; `newProject` adds
  `agentProposals` and `qc.manualSource`; `emptyDraft()` adds `arabicSource` and `draftedBy`;
  `normChannelState` preserves/clamps all of the new fields (`normProposal`, `normManualSource`).
- `src/channel-ui.jsx`: shared `AgentControls` (approved-agent picker, "Simulated (mock)"
  checkbox, run button) in Discovery research, Writing and QC; proposal lists with Apply /
  Dismiss / raw reply; QC items show "↳ ticked from <agent>'s answer: …". Simulated runs are
  labelled everywhere and never presented as real model replies.
- `src/App.jsx`: passes `town.agents` and an `onRunAgent` wrapper around `handleRunAgentTask`
  into Channel Studio.
- `scripts/phase4-stage3-tests.mjs`: 22 pure checks (no network, no model calls, no posting) —
  prompt contents, JSON extraction, caption strictness (Arabic / missing reference / wrong verse
  / other surah / limits / hashtags / translation source), apply & reject provenance, QC parsing
  and accept rules, discovery candidates, proposal normalisation, `approvedAgents()`, and one
  simulated runtime run showing the fixed mock reply is honestly rejected with its raw text kept.

## Environment names (exact)

Cloudflare Worker `ai-village` → Settings → Variables and Secrets:

| Name | Kind | Value |
| --- | --- | --- |
| `BUFFER_API_KEY` | Secret | Buffer API key (Settings → API, scope `assets:write`) |
| `BUFFER_ORG_ID` | Secret (optional) | Buffer organization id, only if the account has more than one |
| `RUNNER_HOST_URL` | Secret or plain variable | `https://pixelton-runner.onrender.com` (origin only) |
| `RUNNER_HOST_SECRET` | Secret | same ≥ 32-char secret set on Render |
| `RUNNER_HTTP_ALLOW` | Plain variable (optional) | allowlisted hosts for the HTTP tool |
| `RUNNER_MCP_SERVERS` | Secret (optional) | MCP server JSON config |

Render service `pixelton-runner` → Environment:

| Name | Kind | Value |
| --- | --- | --- |
| `RUNNER_HOST_SECRET` | Secret | same value as the Worker |
| `RUNNER_MEDIA_ALLOW` | Plain variable | `id=https://host/path.mp4`, comma separated. e.g. `rahman=https://…/Ar-Rahman.mp4` |
| `RUNNER_HOST_BIND` | Plain | `0.0.0.0` (already in `render.yaml`) |
| `RUNNER_HOST_PORT` | Plain | `10000` (already in `render.yaml`) |
| `RUNNER_HOST_RATE_MAX` | Plain | `60` (already in `render.yaml`) |

## To connect Buffer (user action)

1. Buffer → Settings → API → create an API key (include the `assets:write` scope for uploads).
2. Cloudflare → Workers & Pages → `ai-village` → Settings → Variables and Secrets → add
   `BUFFER_API_KEY` (secret). Optionally `BUFFER_ORG_ID` if the account has more than one
   organization.
3. In Channel Studio → Buffer → "Check Buffer": channels appear; scheduled counts show
   `n / 10`. Until the key is set, the tab shows "Buffer is not connected yet" and nothing fails.
