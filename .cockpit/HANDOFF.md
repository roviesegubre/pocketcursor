# PocketCursor Handoff

## Completed Code Slices (Waiting on Cloudflare Provisioning)
- **Slice 1 (`main`, PR #1):** Worker backend (`OAuthProvider`, GitHub App PKCS#8 RS256 minter, RepoPatch guardrail, stateless `/mcp`).
- **Slice 2 (`feat/slice-2-pwa`, PR #2):** Mobile-first PWA (`apps/pwa/` — CodeMirror 6 unified diff, 3-way conflict resolver, PR preview frame, Agent Deck prompt builder, manifest & service worker).
- **Slice 3 (`feat/slice-3-hub`, PR #3):** D1 schema (`migrations/0001_init.sql`), GitHub HMAC-SHA256 webhook verifier, Hibernating SQLite Durable Object (`CockpitLiveHub`), and optional `ntfy.sh` push alerts.

## Remaining Cloudflare Setup (No Code Changes Needed Beyond IDs)
1. Create two KV namespaces (`OAUTH_KV` prod & preview) and two D1 databases (`pocketcursor` & `pocketcursor-preview`), then fill the 4 IDs in `wrangler.jsonc`.
2. Apply `migrations/0001_init.sql` to D1 (`wrangler d1 execute pocketcursor --file=migrations/0001_init.sql`).
3. Set Worker secrets (`GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` in PKCS#8 format, `COOKIE_ENCRYPTION_KEY`, `GITHUB_WEBHOOK_SECRET`, optional `NTFY_TOPIC`).
