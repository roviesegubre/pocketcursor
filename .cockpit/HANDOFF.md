# PocketCursor Handoff

## Current Milestone: Slice 1 — Backend Worker (`feat/slice-1-worker`)
- Implemented `apps/worker/src/` (`env.ts`, `github-app.ts`, `guardrail.ts`, `auth.ts`, `mcp.ts`, `index.ts`).
- Added Vitest unit test suites in `apps/worker/test/` (`guardrail.test.ts`, `mcp.test.ts`, `github-app.test.ts`).
- Added `wrangler.jsonc` (with isolated `previews` block), `mise.toml`, `.env.example`, and consolidated `.github/workflows/ci.yml`.

## Next Milestones
1. Plug in `OAUTH_KV` IDs and Cloudflare Worker secrets (`GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` in PKCS#8 format, `COOKIE_ENCRYPTION_KEY`), deploy Slice 1, and verify `/.well-known/oauth-protected-resource` returns HTTP 200.
2. **Slice 2:** Add `apps/pwa/` (CodeMirror 6 unified diff editor, 3-way conflict cards, PR preview iframe, Agent Deck).
3. **Slice 3:** Add D1 operational log schema, Hibernating SQLite Durable Object (`LIVE_HUB`), GitHub HMAC webhook handler, and `@pushforge/builder` Web Push notifications.
