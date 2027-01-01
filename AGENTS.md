# Agent notes (Pixelton / AI Village)

- Workspace layout: `src/` (browser app + Cloudflare Worker `src/worker.js`), `runner/` (Render runner host, zero deps), `scripts/` (Node test suites + build), `docs/` (published bundle; rebuild with `node scripts/build-docs.mjs`, never hand-edit).
- There is no local git repo here. Pushes go through subagents using the Freecode `plugins` github `push_files` tool; verify with `git hash-object` vs Contents API sha + raw diff. Docs bundle: push all `docs/v2/bundle-NN.b64` parts first, `docs/loader.js` last.
- Docs bundle part count changes as the app grows (`docs/loader.js` lists them). Rebuild + push all parts whenever `src/` changes.
- Test suites: `scripts/phase3a-runner-tests.mjs`, `scripts/phase3b-runner-host-tests.mjs` (imports `-m3.mjs`), `scripts/phase4-tests.mjs` (Buffer live check is opt-in `BUFFER_LIVE=1`, read-only), `scripts/phase4-stage2-tests.mjs` (real local ffmpeg, loopback HTTP with Range support — ffmpeg needs 206s).
- Phase 4 state lives at `town.channel`; FFmpeg renders come only from runner-host media ids (`RUNNER_MEDIA_ALLOW`) and fixed presets. `vertical-9x16` is 720×1280, ≤12 s, ≤1200 KB, optional whole-second `startSec`.
- `src/runner-host.js` reply cap is 2.2 M chars (a 1.2 MB clip as base64). Keep base64 assets small: the town is saved to localStorage (try/catch, ~5 MB quota).
- `src/buffer.js` inlines the Buffer `organizationId` as a validated GraphQL literal (like Buffer's own docs) instead of a `$organizationId: String!` variable — the variable form made live `channels`/`posts` queries fail while `account.organizations` worked. Verified live 2027-01-01: 3 channels (Pinterest/Instagram/TikTok), 0 scheduled, cap 10.
- Env names are documented in `PHASE4_SCOPE.md` ("Environment names (exact)"). Never print or commit secrets.
