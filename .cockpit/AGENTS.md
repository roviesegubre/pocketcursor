# PocketCursor Agent Contract

## Stack & Verification Commands
- Package manager: `pnpm` (`pnpm install --frozen-lockfile`)
- Lint + type-check: `pnpm exec oxlint --type-aware --type-check`
- Tests: `pnpm exec vitest run` (7 test files, 26 tests)
- Build: `pnpm build`
- Worker dry-run: `pnpm exec wrangler deploy --dry-run`
- Combined pre-flight: `pnpm exec oxlint --type-aware --type-check && pnpm exec vitest run && pnpm build`

## Architecture Scope (Merged on `main` & Deployed Live)
- **`apps/worker/`:**
  - `auth.ts`: OAuth 2.1 + PKCE S256 + DCR (`@cloudflare/workers-oauth-provider`), fail-closed `ALLOWED_GITHUB_LOGINS="roviesegubre"`.
  - `agent-mode.ts` + `guardrail.ts`: Guarded vs. Full Agentic Mode toggle stored in `OAUTH_KV` (`settings:agent_mode`), atomic `patch_files` guardrail (`force: false`, `create: true` in Full mode).
  - `gcp.ts`: Guarded-Mode-only Google Cloud Platform OAuth2 RS256 token minter and `*.googleapis.com` REST proxy (`GET/POST/PUT/PATCH/DELETE`), permanently blocking IAM & Billing hosts/paths and returning `403 Forbidden` whenever `mode !== "guarded"`.
  - `mcp.ts`: Stateless Streamable HTTP `/mcp` (plain `{ type: "text", text }` responses only) exposing GitHub tools, mode toggle tools (`get_agent_mode`, `set_agent_mode`), and 8 Guarded-Mode-only GCP tools (`gcp_*`).
  - `hub.ts` + `hub-logic.ts`: GitHub HMAC-SHA256 webhook verifier and `CockpitLiveHub` hibernating SQLite Durable Object.
- **`apps/pwa/`:** Vite + Preact + TypeScript mobile PWA (Full Agentic ON/OFF switch with GCP lock status badge, CodeMirror 6 + `@codemirror/merge`, 3-way conflict resolver, PR preview iframe, Agent Deck prompt builder, service worker).
- **`migrations/0001_init.sql`:** D1 schema (`webhook_events`, `pr_states`, `push_subscriptions`).

## Security & Git Rules
- Never push directly to `main` or `master`; always cut `feat/<slug>`, `fix/<slug>`, or `docs/<slug>` branches and open a PR.
- Never commit `.env*` (except `.env.example`), `*.pem`, `*.key`, `credentials.json`, or any secret values.
- Never put secrets into `wrangler.jsonc` or Cloudflare Dashboard plain-text **Variables** — always use `wrangler secret put` (stdin pipe) or Dashboard **Type: Secret**.
- GitHub App keys download as PKCS#1 (`BEGIN RSA PRIVATE KEY`); convert to PKCS#8 (`BEGIN PRIVATE KEY`) with `openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt` before uploading. GCP Service Account JSON keys are already PKCS#8. Always delete temporary key files immediately without printing contents.
- Never relax the Guarded-Mode-only gate or IAM/Billing blocks in `gcp.ts`.
- All MCP tool outputs must use plain `{ type: "text", text }` blocks (never `EmbeddedResource`).
- Keep existing `gh` CLI authentication active until PocketCursor OAuth sign-in and token minting are explicitly verified end-to-end and the user asks to log out.
