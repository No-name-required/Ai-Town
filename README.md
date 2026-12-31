# AI Village (Pixelton)

A playable, **simulated** AI village that runs entirely in the browser: 32 villager agents in 7 roles, grouped into 12 areas of 2–3 houses. Each area has its own name (renameable), task and leader, and leaders send reports to the central **Town Hall** inbox. No real social posts are made and no real money moves.

`dashboard/` is the separate, untouched AI Agent Dashboard.

## Play online (GitHub Pages)

**https://no-name-required.github.io/Ai-Town/**

The site is served straight from this repo's `docs/` folder on the `master` branch (Settings → Pages → Deploy from a branch → `master` / `/docs`).

- `docs/index.html` loads `docs/loader.js`, which fetches the six compressed chunks `docs/bundle-00.b64` … `docs/bundle-05.b64`, decompresses them in the browser and starts the app (≈90 KB of JavaScript, no build step needed to publish).
- `docs/` is generated from `src/` with `npm run build` (Vite + Preact compat). If you rebuild, copy `dist/assets/*` over `docs/assets/`, point `docs/index.html` at the new CSS file, and re-split the JS bundle into the six `bundle-*.b64` chunks — don't overwrite `docs/` wholesale, or the custom `index.html`, `loader.js` and `.nojekyll` are lost.
- The 🎭 demo brain works on the published site with no API key. Real AI keys are pasted only inside the app.

## Deploy to Netlify

`docs/` is a complete static site, and `netlify.toml` already tells Netlify to publish `docs/` with **no build command**. Two ways to deploy:

1. **Import from GitHub** — app.netlify.com → Add new site → Import an existing project → GitHub → `No-name-required/Ai-Town`. The settings come from `netlify.toml` (publish `docs`, empty build command); click **Deploy site**. Every push to `master` then redeploys automatically.
2. **Drag and drop** — on GitHub: Code → Download ZIP, unzip it, then drag the **`docs` folder itself** (the one containing `index.html`) onto app.netlify.com/drop. Don't drag the outer `Ai-Town-master` folder, or `index.html` ends up nested inside a subfolder and the site won't load at the root.

## Run locally

Needs Node.js 18+.

```bash
npm install
npm run dev
```

Then open http://localhost:5173

Production build: `npm run build` (outputs to `dist/`).

## Live AI brains

Click any house → **Connect a real AI brain**.

- **🎭 Demo brain (no key, fake replies)** — default; answers locally in the browser, no network needed. Great for testing live jobs and area reports anywhere.
- **Real providers** — OpenAI, Anthropic, OpenRouter, Groq, Ollama (local, no key) or a custom OpenAI-compatible URL. Paste your key in the app only (never in chat); it goes straight from your browser to the provider. Keys last for the tab session unless you tick **Remember on this device**.
- A live-AI area leader can write its own report to the Town Hall (auto, or with **Ask leader to write a live report**). Any failed call falls back to the simulated report, so the Hall never stalls.

## Areas

- Every area holds 2–3 houses: enforced when grouping, when adding an agent, and when moving a villager (full areas are disabled in the move picker).
- Click an area card or its cluster on the map to rename it, set its task, pick its leader, or file a report.
- Reports land in the area's past-reports list, the town feed, and the **🏛️ Town Hall** inbox.

## Saved town & recovery

Your town is saved automatically on this device (`localStorage` key `ai-village-v1`). Old or damaged saves are repaired on load. If anything still throws, the app shows a recovery card with **Reload the village** and **Reset saved town & reload** instead of a blank page.

## Notes

- This is a simulation: posts, views, shirts and money are maths + template text. Only the live brains call a real model, using your own key from your browser.
