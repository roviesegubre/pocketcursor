# PocketCursor Handoff

## Status: Live & Merged on `main` (`5b00328`)
- **PR #1–#4:** Core Worker backend, Mobile PWA, Real-Time Hub (D1 + Durable Object), and initial docs sync.
- **PR #5 (`cdaea2b`):** Guarded vs. Full Agentic Mode ON/OFF switch (`OAUTH_KV`, `/api/settings/mode`, `get_agent_mode` / `set_agent_mode`, PWA switch).
- **PR #6–#7 (`dc39e9a`, `fd2f3a9`):** Guarded-Mode-only Google Cloud Platform access (`gcp.ts`, 8 `gcp_*` MCP tools) and docs sync.
- **PR #8 (`bcebb7c`):** RFC 9728 `/.well-known/oauth-protected-resource/mcp` discovery endpoint and CORS headers for Gemini Custom Connected Apps.
- **PR #9 (`7b3dc5f`):** Wrapped default `fetch` calls across `github-client.ts`, `github-app.ts`, and `gcp.ts` to fix Cloudflare Workers `Illegal invocation` errors.
- **PR #10 (`7b797f3`):** Slice 1 Hybrid Multi-Agent backend — `migrations/0002_agent_bus.sql`, D1 Agent Bus (`agent-bus.ts`, 6 MCP tools), and Workers AI read-only scout (`scout.ts`, `env.AI` binding, `swarm_scout` with automatic `429` fallback to D1).
- **PR #11 (`286676f`):** Slice 2 Mobile PWA **Team** tab, `/api/bus/*` REST endpoints, `CockpitLiveHub` bus broadcasts, and `$0` Apps Script Gmail doorbell (`scripts/gas-bus-doorbell/Code.gs`).
- **PR #12 (`481b036`):** Synced `README.md`, `.cockpit/AGENTS.md`, and `.cockpit/HANDOFF.md` with PRs #8–#11.
- **PR #13 (`5b00328`):** Validated Apps Script JSON `{ ok: false, error }` and HTML redirect responses in `maybeSendBusWakePing` (42/42 tests passing).

## Live Cloudflare, GCP & Gemini Resources (`roviesegubre@gmail.com`)
- **Worker / PWA URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev`
- **MCP Endpoint (Connected in Gemini Custom Apps):** `https://pocketcursor-cockpit.roviesegubre.workers.dev/mcp`
- **OAuth Callback:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/callback`
- **Webhook URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/webhooks/github`
- **GitHub App:** `pocketcursor-roviesegubre` (App ID `6321488`, Client ID `Iv23lilSF9kQLKAui6WB`, installed on all repositories)
- **GCP Project:** `pocketcursor-gcp` (`pocketcursor@pocketcursor-gcp.iam.gserviceaccount.com`, `Editor` role; Guarded Mode ONLY; IAM & Billing permanently blocked)
- **D1 Migrations Applied Remotely (`pocketcursor`):** `0001_init.sql` and `0002_agent_bus.sql` (`agent_directory`, `agent_tasks`, `agent_messages` verified live).
- **Worker Bindings Live:** `LIVE_HUB`, `OAUTH_KV`, `COCKPIT_DB`, `AI` (Workers AI), `ASSETS`.
- **Apps Script Gmail Doorbell Live (`roviesegubre/gas-bridge`):** `projects/pocketcursor-bus-doorbell/` deployed via `gas-deploy.yml` (uses `Session.getEffectiveUser().getEmail()` + `MailApp.sendEmail`); verified end-to-end with live `[PC-BUS]` wake email delivery and `swarm_scout` Workers AI execution.
- **Registered Agent Directory:** `pocketcursor-architect` (`[PC-BUS] to:pocketcursor-architect`) and `inkdrop-builder` (`[PC-BUS] to:inkdrop-builder`).
- **Gemini Scheduled Actions Active:**
  - `Check PocketCursor PRs and CI` (daily around 9:00 AM, conditional)
  - `Wake PocketCursor Agent Bus` (email-triggered strictly on `subject:(PC-BUS pocketcursor-architect)` — only claims tasks for `pocketcursor-architect`; other roles should create their own dedicated `subject:(PC-BUS <role>)` listener in their own chat (avoid quoted `subject:"[PC-BUS] to:<role>"`, which returns 0 matches in Gmail search))
- **Secrets verified (8 encrypted):** `COOKIE_ENCRYPTION_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GCP_PROJECT_ID`, `GCP_CLIENT_EMAIL`, `GCP_PRIVATE_KEY`.

## Optional Follow-Ups
1. In Cloudflare Dashboard → `pocketcursor-cockpit` → **Settings → Variables and Secrets**, switch `BUS_WAKE_WEBHOOK_URL` and `BUS_WAKE_WEBHOOK_SECRET` from plain-text **Text** to encrypted **Secret** so future `wrangler deploy` runs never prompt or overwrite them.
2. Delete the 3 uploaded key files (`pocketcursor-gcp-2509834f8b1b.json` and both `.pem` copies) from Google Drive and empty Drive Trash.
3. Add `GITHUB_WEBHOOK_SECRET` and optional `NTFY_TOPIC` via `wrangler secret put` to enable live webhook ingestion and push alerts.
4. Wrap `env.OAUTH_PROVIDER.parseAuthRequest(request)` in `apps/worker/src/auth.ts` in a `try/catch` so bare `GET /authorize` requests return HTTP 400 instead of HTTP 500.
