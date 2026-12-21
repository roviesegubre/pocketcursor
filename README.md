# PocketCursor

Android-first GitHub & Google Cloud agentic coding cockpit built on Cloudflare Workers.

## Live Deployment
- **Cockpit PWA:** `https://pocketcursor-cockpit.roviesegubre.workers.dev`
- **MCP Endpoint (Streamable HTTP + OAuth 2.1 PKCE S256):** `https://pocketcursor-cockpit.roviesegubre.workers.dev/mcp` (optional — not required when coding via Gemini Task)
- **GitHub Webhook URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/webhooks/github`
- **OAuth Callback URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/callback`

## Architecture (All Features Merged & Live on `main`)
- **Backend Worker (`apps/worker/`):**
  - `@cloudflare/workers-oauth-provider` (OAuth 2.1 + PKCE S256 + DCR) with fail-closed `ALLOWED_GITHUB_LOGINS` allowlist and sliding refresh tokens.
  - WebCrypto RS256 JWT minter (**PKCS#8** private key) issuing 1-hour, single-repo read-only and guarded-write GitHub App installation tokens.
  - **Guarded vs. Full Agentic Mode Toggle (`agent-mode.ts`, `OAUTH_KV` `settings:agent_mode`):**
    - **Guarded Mode (OFF — default):** `agent/` branch prefix required, Draft PRs only, existing files only, max 20 files / 512 KiB; **Google Cloud access UNLOCKED**.
    - **Full Agentic Mode (ON):** Any non-default feature branch, create new files (`create: true`), Ready PRs, max 50 files / 2 MiB; **Google Cloud access LOCKED (`403 Forbidden`)**.
    - **Always locked:** `main`/`master`/default branch, `.github/workflows/**`, secret/key files (`.env*`, `*.pem`, `*.key`, `credentials.json`), and `ALLOWED_GITHUB_LOGINS`.
  - **Google Cloud Platform Integration (`gcp.ts` — Guarded Mode ONLY):**
    - Mints 1-hour Service Account OAuth2 access tokens via WebCrypto RS256 (`GCP_PROJECT_ID`, `GCP_CLIENT_EMAIL`, `GCP_PRIVATE_KEY`).
    - Supports `GET`, `POST`, `PUT`, `PATCH`, `DELETE` across enabled `*.googleapis.com` APIs (Projects, Service Usage, Cloud Logging, Cloud Run, Cloud Functions, Cloud Build, Cloud Storage, Firestore, etc.) via `/api/gcp/*` and MCP `gcp_*` tools.
    - Permanently blocks IAM and Billing hosts/paths (`iam.googleapis.com`, `cloudbilling.googleapis.com`, `billingbudgets.googleapis.com`, `:setIamPolicy`, `/billingInfo`, `/serviceAccounts`, `/roles`, `/iam`).
  - Stateless Streamable HTTP `/mcp` returning 100% plain `{ type: "text", text }` responses.
- **Mobile PWA (`apps/pwa/`):**
  - Vite + Preact + TypeScript with the **Full Agentic Mode** ON/OFF switch + GCP status badge, CodeMirror 6 unified diff view (`@codemirror/merge`), 3-way conflict resolver, live PR preview frame (390px/desktop toggle), Agent Deck prompt builder, manifest, and service worker.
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
- **Optional Webhooks & Push:** `GITHUB_WEBHOOK_SECRET`, `NTFY_TOPIC`

Never place secrets in `wrangler.jsonc` or plain-text Cloudflare **Variables**.
