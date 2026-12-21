# PocketCursor Handoff

## Status: Live & Merged on `main` (`dc39e9a`)
- **PR #1 (`ed912f8`):** Slice 1 Worker backend (`OAuthProvider`, GitHub App PKCS#8 RS256 minter, RepoPatch guardrail, stateless `/mcp`).
- **PR #2 & #3 (`5d9f2f7`):** Slice 2 Mobile PWA (`apps/pwa/`) + Slice 3 D1 schema, HMAC-SHA256 webhooks, Hibernating Durable Object (`CockpitLiveHub`), and optional `ntfy.sh` alerts.
- **PR #4 (`38174f7`):** Docs sync with initial live deployment.
- **PR #5 (`cdaea2b`):** Guarded vs. Full Agentic Mode ON/OFF switch (`OAUTH_KV`, `/api/settings/mode`, `get_agent_mode` / `set_agent_mode`, PWA switch).
- **PR #6 (`dc39e9a`):** Guarded-Mode-only Google Cloud Platform access (`gcp.ts`, `/api/gcp/status`, `/api/gcp/request`, 8 `gcp_*` MCP tools, PWA GCP lock indicator).

## Live Cloudflare & GCP Resources (`roviesegubre@gmail.com`)
- **Worker URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev`
- **OAuth Callback:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/callback`
- **Webhook URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/webhooks/github`
- **MCP Endpoint:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/mcp` (optional; Android MCP client such as Kelivo is not required when using Gemini Task)
- **GitHub App:** `pocketcursor-roviesegubre` (App ID `6321488`, Client ID `Iv23lilSF9kQLKAui6WB`, installed on all repositories)
- **GCP Project:** `pocketcursor-gcp` (`pocketcursor@pocketcursor-gcp.iam.gserviceaccount.com`, `Editor` role; Guarded Mode ONLY; IAM & Billing permanently blocked)
- **Secrets verified (`wrangler secret list` — 8 encrypted):**
  - `COOKIE_ENCRYPTION_KEY`
  - `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`
  - `GCP_PROJECT_ID`, `GCP_CLIENT_EMAIL`, `GCP_PRIVATE_KEY`
- **KV / D1 IDs:** Committed in `wrangler.jsonc`; `migrations/0001_init.sql` applied remotely to both `pocketcursor` and `pocketcursor-preview`.

## Verified Live Checks
- `oxlint --type-aware --type-check`: 0 warnings, 0 errors (27 files)
- `vitest run`: 7 test files, 26/26 tests passed
- `GET /health` → HTTP 200 (`status: "ok"`)
- `GET /` → HTTP 200 (PWA HTML)
- `GET /.well-known/oauth-protected-resource` & `/.well-known/oauth-authorization-server` → HTTP 200
- `POST /mcp` & `GET /api/settings/mode` (unauthenticated) → HTTP 401

## Optional Follow-Ups
1. Add `GITHUB_WEBHOOK_SECRET` (matching the GitHub App webhook secret) and optional `NTFY_TOPIC` via `wrangler secret put` to enable live webhook ingestion and push alerts.
2. Wrap `env.OAUTH_PROVIDER.parseAuthRequest(request)` in `apps/worker/src/auth.ts` in a `try/catch` so bare `GET /authorize` requests without query parameters return HTTP 400 instead of HTTP 500 (`error code: 1101`).
3. If the user connects an Android MCP client (e.g., Kelivo) later, complete OAuth sign-in against `/mcp` and verify live token minting before running `gh auth logout`.
