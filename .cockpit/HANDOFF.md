# PocketCursor Handoff

## Status: Live & Merged on `main` (`5d9f2f7`)
- **Slice 1 (`main`, PR #1):** Worker backend (`OAuthProvider`, GitHub App PKCS#8 RS256 minter, RepoPatch guardrail, stateless `/mcp`).
- **Slice 2 (`main`, PR #2):** Mobile PWA (`apps/pwa/` — CodeMirror 6 unified diff, 3-way conflict resolver, PR preview frame, Agent Deck prompt builder, manifest & service worker).
- **Slice 3 (`main`, PR #3):** D1 schema (`migrations/0001_init.sql`), GitHub HMAC-SHA256 webhook verifier, Hibernating SQLite Durable Object (`CockpitLiveHub`), and optional `ntfy.sh` push alerts.

## Live Cloudflare Resources (`roviesegubre@gmail.com`)
- **Worker URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev`
- **OAuth Callback:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/callback`
- **Webhook URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/webhooks/github`
- **MCP Endpoint:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/mcp` (optional; Android MCP client such as Kelivo is not required when using Gemini Task)
- **GitHub App:** `pocketcursor-roviesegubre` (App ID `6321488`, Client ID `Iv23lilSF9kQLKAui6WB`, installed on all repositories)
- **Secrets verified (`wrangler secret list`):** `COOKIE_ENCRYPTION_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (PKCS#8)
- **KV / D1 IDs:** Committed in `wrangler.jsonc`; `migrations/0001_init.sql` applied remotely to both `pocketcursor` and `pocketcursor-preview`.

## Verified Live Checks
- `GET /health` → HTTP 200 (`status: "ok"`)
- `GET /` → HTTP 200 (PWA HTML)
- `GET /.well-known/oauth-protected-resource` → HTTP 200
- `GET /.well-known/oauth-authorization-server` → HTTP 200 (PKCE `S256`)
- `POST /mcp` (unauthenticated) → HTTP 401

## Optional Follow-Ups
1. Add `GITHUB_WEBHOOK_SECRET` (matching the GitHub App webhook secret) and optional `NTFY_TOPIC` via `wrangler secret put` to enable live webhook ingestion and push alerts.
2. Wrap `env.OAUTH_PROVIDER.parseAuthRequest(request)` in `apps/worker/src/auth.ts` in a `try/catch` so bare `GET /authorize` requests without query parameters return HTTP 400 instead of HTTP 500 (`error code: 1101`).
3. If the user connects an Android MCP client (e.g., Kelivo) later, complete OAuth sign-in against `/mcp` and verify live token minting before running `gh auth logout`.
