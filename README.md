# AI Village (Pixelton)

A playable, **simulated** AI village that runs entirely in the browser: 32 villager agents in 7 roles, grouped into 12 areas of 2–3 houses. Each area has its own name (renameable), task and leader, and leaders send reports to the central **Town Hall** inbox. No real social posts are made and no real money moves.

`dashboard/` is the separate, untouched AI Agent Dashboard.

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
