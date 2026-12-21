# PocketCursor Handoff

## Current Milestone: Slice 2 — Mobile-First PWA (`feat/slice-2-pwa`)
- Added `apps/pwa/` (Vite + Preact + TypeScript): CodeMirror 6 + `@codemirror/merge` unified diff view, touch-friendly 3-way conflict resolver (`Ours / Theirs / Both`), live PR preview iframe (390px/desktop toggle), Agent Deck prompt builder, PWA manifest, and service worker (`sw.js` push/click handlers).
- Wired `ASSETS` static bundle binding in `wrangler.jsonc` and added `pnpm build` to `.github/workflows/ci.yml`.
- Added unit tests for conflict parsing/resolution (`apps/pwa/test/conflicts.test.ts`).

## Next Milestone: Slice 3 — Real-Time Hub (`feat/slice-3-hub`)
- D1 schema migration (`migrations/0001_init.sql`) for webhook events, PR states, and push subscriptions.
- GitHub HMAC-SHA256 webhook verifier, Hibernating SQLite Durable Object (`CockpitLiveHub`), and Web Push (`@pushforge/builder`) + optional `ntfy.sh` alerting.
