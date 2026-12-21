# PocketCursor

$0/month, Android-first GitHub agentic coding cockpit built on Cloudflare Workers.

## Live Deployment
- **Cockpit PWA:** `https://pocketcursor-cockpit.roviesegubre.workers.dev`
- **MCP Endpoint (Streamable HTTP + OAuth 2.1 PKCE S256):** `https://pocketcursor-cockpit.roviesegubre.workers.dev/mcp` (optional — not required when coding via Gemini Task)
- **GitHub Webhook URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/webhooks/github`
- **OAuth Callback URL:** `https://pocketcursor-cockpit.roviesegubre.workers.dev/callback`

## Architecture (Slices 1–3, Merged & Live)
- **Slice 1 — Backend Worker (`apps/worker/`):**
  - `@cloudflare/workers-oauth-provider` (OAuth 2.1 + PKCE S256 + DCR) with fail-closed `ALLOWED_GITHUB_LOGINS` allowlist and sliding refresh tokens.
  - WebCrypto RS256 JWT minter (**PKCS#8** private key) issuing 1-hour, single-repo read-only and guarded-write GitHub App installation tokens.
  - RepoPatch-style atomic `patch_files` guardrail (unique-match `old_text -> new_text`, max 20 files, 512 KiB/file, blocks `main`/`master`/default branch, `.github/workflows/**`, and secret/key paths, enforces `agent/` prefix + `force: false`, Draft PRs by default).
  - Stateless Streamable HTTP `/mcp` returning 100% plain `{ type: "text", text }` responses.
- **Slice 2 — Mobile PWA (`apps/pwa/`):**
  - Vite + Preact + TypeScript with CodeMirror 6 unified diff view (`@codemirror/merge`), 3-way conflict resolver, live PR preview frame (390px/desktop toggle), Agent Deck prompt builder, manifest, and service worker.
- **Slice 3 — Real-Time Hub (`migrations/0001_init.sql`, `apps/worker/src/hub*.ts`):**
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
- Required: `COOKIE_ENCRYPTION_KEY`, `GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (PKCS#8 PEM)
- Optional: `GITHUB_WEBHOOK_SECRET`, `NTFY_TOPIC`

Never place secrets in `wrangler.jsonc` or plain-text Cloudflare **Variables**.
