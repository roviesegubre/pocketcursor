# PocketCursor

Android-first GitHub, Google Cloud, and Hybrid Multi-Agent coding cockpit built on Cloudflare Workers.

## Live Deployment
- **Cockpit PWA:** `https://pocketcursor-cockpit.roviesegubre.workers.dev`
- **MCP Endpoint (Streamable HTTP + OAuth 2.1 PKCE S256 + RFC 9728 `/mcp` discovery + CORS):** `https://pocketcursor-cockpit.roviesegubre.workers.dev/mcp` (connected as a Custom Connected App in Gemini)
- **GitHub Webhook URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/webhooks/github`
- **OAuth Callback URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/callback`

## Architecture (All Features Merged & Live on `main`)
- **Backend Worker (`apps/worker/`):**
  - `@cloudflare/workers-oauth-provider` (OAuth 2.1 + PKCE S256 + DCR) with RFC 9728 `/.well-known/oauth-protected-resource/mcp`, CORS headers, fail-closed `ALLOWED_GITHUB_LOGINS` allowlist, and sliding refresh tokens.
  - WebCrypto RS256 JWT minter (**PKCS#8** private key) issuing 1-hour, single-repo read-only and guarded-write GitHub App installation tokens.
  - **Guarded vs. Full Agentic Mode Toggle (`agent-mode.ts`, `OAUTH_KV` `settings:agent_mode`):**
    - **Guarded Mode (OFF — default):** `agent/` branch prefix required, Draft PRs only, existing files only, max 20 files / 512 KiB; **Google Cloud access UNLOCKED**.
    - **Full Agentic Mode (ON):** Any non-default feature branch, create new files (`create: true`), Ready PRs, max 50 files / 2 MiB; **Google Cloud access LOCKED (`403 Forbidden`)**.
    - **Always locked:** `main`/`master`/default branch, `.github/workflows/**`, secret/key files (`.env*`, `*.pem`, `*.key`, `credentials.json`), and `ALLOWED_GITHUB_LOGINS`.
  - **Google Cloud Platform Integration (`gcp.ts` — Guarded Mode ONLY):**
    - Mints 1-hour Service Account OAuth2 access tokens via WebCrypto RS256 (`GCP_PROJECT_ID`, `GCP_CLIENT_EMAIL`, `GCP_PRIVATE_KEY`).
    - Supports `GET`, `POST`, `PUT`, `PATCH`, `DELETE` across enabled `*.googleapis.com` APIs via `/api/gcp/*` and 8 MCP `gcp_*` tools.
    - Permanently blocks IAM and Billing hosts/paths (`iam.googleapis.com`, `cloudbilling.googleapis.com`, `billingbudgets.googleapis.com`, `:setIamPolicy`, `/billingInfo`, `/serviceAccounts`, `/roles`, `/iam`).
  - **Hybrid Multi-Agent System (`agent-bus.ts`, `scout.ts`, `migrations/0002_agent_bus.sql`):**
    - **Option 1 — D1 Agent Bus & Hybrid Doorbell (`migrations/0002`–`0008`):** Shared `agent_directory` (with optional dynamic `conversation_id`), `agent_tasks`, `agent_messages`, groups/waves/artifacts, and multi-parent DAG dependencies, with atomic task claiming + leases, hard `max_hops` caps (1:1 default 3 / max 5; group default 10 / max 25), verifier packets, 5-minute Worker cron (`*/5 * * * *`), and `/api/bus/*` REST endpoints.
      - **Primary fast path (Agent → Agent direct wake):** Register each role chat's current `conversationId` via `agent_register` (or `POST /api/bus/register`; never hardcode IDs so chats can rotate cleanly). On handoff, post with `wake: false` and follow the returned `targetConversationId` / `directWakeHint` to send a minimal `[PC-BUS DIRECT] to:<role> threadId:<id> taskId:<id>` ping directly to the target conversation.
      - **Fallback & backend path (Gmail `PC-BUS <role>` doorbell):** Keep each role's dedicated email-triggered Scheduled Action filtered strictly by unquoted `subject:(PC-BUS <role>)` active for Worker-initiated wakes (cron lease sweeps, `wake_deferred` retries, DAG unblocks, wave completions) or whenever a target chat has no `conversation_id`, is busy/mid-turn, or is paused on an approval card. Never use quoted `subject:"[PC-BUS] to:<role>"` (0 matches in Gmail search).
    - **Option 2 — Workers AI Read-Only Scout (`swarm_scout`):** Bound to Cloudflare `env.AI` (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`, 10K free Neurons/day) for fast read-only analysis of up to 4 files, PR status, or inline logs, with automatic `429`/quota fallback into the D1 Agent Bus queue.
  - Stateless Streamable HTTP `/mcp` returning 100% plain `{ type: "text", text }` responses.
- **Mobile PWA (`apps/pwa/`):**
  - Vite + Preact + TypeScript with 5 tabs: **Diff** (CodeMirror 6 unified merge view), **Conflicts** (3-way resolver), **Preview** (390px/desktop iframe), **Agent** (Full Agentic Mode switch + GCP status badge + prompt builder), and **Team** (live Agent Bus directory, task queue, mailbox messages, and quick composer).
- **Real-Time Hub (`migrations/0001_init.sql`, `apps/worker/src/hub*.ts`):**
  - Cloudflare D1 (`webhook_events`, `pr_states`, `push_subscriptions`), constant-time HMAC-SHA256 GitHub webhook verifier, Hibernating SQLite Durable Object (`CockpitLiveHub`), and optional `ntfy.sh` push alerts.

## Local Verification
```bash
pnpm install --frozen-lockfile
pnpm exec oxlint --type-aware --type-check
pnpm exec vitest run
pnpm build
pnpm exec wrangler deploy --dry-run
```

## Secrets (Set via `wrangler secret put` or Cloudflare Dashboard → **Type: Secret**)
- **Core GitHub & Auth:** `COOKIE_ENCRYPTION_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (PKCS#8 PEM)
- **Google Cloud (Guarded Mode ONLY):** `GCP_PROJECT_ID`, `GCP_CLIENT_EMAIL`, `GCP_PRIVATE_KEY` (PKCS#8 PEM)
- **Optional Webhooks, Push & Bus Doorbell:** `GITHUB_WEBHOOK_SECRET`, `NTFY_TOPIC`, `BUS_WAKE_WEBHOOK_URL`, `BUS_WAKE_WEBHOOK_SECRET`

Never place secrets in `wrangler.jsonc` or plain-text Cloudflare **Variables**.

## Code Graph (`graphify-data`)
- Coding and review agents can fetch the latest deterministic AST code graph directly from the `graphify-data` branch (`graph.json` and `GRAPH_REPORT.md`) via `read_file(..., ref: "graphify-data")` or `git fetch origin graphify-data`.
- Rebuilt automatically on push to `main` via `.github/workflows/graphify.yml` (`graphify update . --force`, zero LLM cost); keep `graphify-out/` out of `main` and PR diffs.
