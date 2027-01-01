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

- Stage 2: production automation — drive the existing FFmpeg runner (`ffmpeg.probe`,
  `ffmpeg.transcode`) from Production House to make real 9:16 clips and attach the export bytes.
- Stage 3: writing/QC agents — have town agents (Town Hall) do discovery research, drafting and
  QC through the existing agent runtime + approval centre, feeding the same project records.
- Stage 4: scheduling automation and status polling (post status, failures, retries).

## To connect Buffer (user action)

1. Buffer → Settings → API → create an API key (include the `assets:write` scope for uploads).
2. Cloudflare → Workers & Pages → `ai-village` → Settings → Variables and Secrets → add
   `BUFFER_API_KEY` (secret). Optionally `BUFFER_ORG_ID` if the account has more than one
   organization.
3. In Channel Studio → Buffer → "Check Buffer": channels appear; scheduled counts show
   `n / 10`. Until the key is set, the tab shows "Buffer is not connected yet" and nothing fails.
