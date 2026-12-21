# PocketCursor Agent Contract

## Stack & Verification Commands
- Package manager: `pnpm` (`pnpm install --frozen-lockfile`)
- Lint + type-check: `pnpm exec oxlint --type-aware --type-check`
- Tests: `pnpm exec vitest run`
- Build: `pnpm build`
- Worker dry-run: `pnpm exec wrangler deploy --dry-run`
- Combined pre-flight: `pnpm exec oxlint --type-aware --type-check && pnpm exec vitest run && pnpm build`

## Architecture Scope (All 3 Slices Merged on `main` & Deployed Live)
- **`apps/worker/`:** OAuth 2.1 + PKCE S256 + DCR (`@cloudflare/workers-oauth-provider`), fail-closed `ALLOWED_GITHUB_LOGINS="roviesegubre"`, GitHub App PKCS#8 WebCrypto RS256 JWT minter, RepoPatch atomic `patch_files` guardrail (`agent/` prefix, `force: false`, Draft PRs), stateless Streamable HTTP `/mcp` (plain `type: "text"` responses only), GitHub HMAC-SHA256 webhook verifier, and `CockpitLiveHub` hibernating SQLite Durable Object.
- **`apps/pwa/`:** Vite + Preact + TypeScript mobile PWA (CodeMirror 6 + `@codemirror/merge`, 3-way conflict resolver, PR preview iframe, Agent Deck prompt builder, service worker).
- **`migrations/0001_init.sql`:** D1 schema (`webhook_events`, `pr_states`, `push_subscriptions`).

## Security & Git Rules
- Never push directly to `main` or `master`; always cut `feat/<slug>`, `fix/<slug>`, or `docs/<slug>` branches and open a PR.
- Never commit `.env*` (except `.env.example`), `*.pem`, `*.key`, `credentials.json`, or any secret values.
- Never put secrets into `wrangler.jsonc` or Cloudflare Dashboard plain-text **Variables** — always use `wrangler secret put` (stdin pipe) or Dashboard **Type: Secret**.
- GitHub App keys download as PKCS#1 (`BEGIN RSA PRIVATE KEY`); convert to PKCS#8 (`BEGIN PRIVATE KEY`) with `openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt` before uploading, and delete temporary `.pem` files immediately without printing contents.
- All MCP tool outputs must use plain `{ type: "text", text }` blocks (never `EmbeddedResource`).
- Keep existing `gh` CLI authentication active until PocketCursor OAuth sign-in and token minting are explicitly verified end-to-end and the user asks to log out.
