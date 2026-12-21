# PocketCursor Agent Contract

## Stack & Verification Commands
- Package manager: `pnpm` (`pnpm install --frozen-lockfile`)
- Lint + type-check: `pnpm exec oxlint --type-aware --type-check`
- Tests: `pnpm exec vitest run`
- Combined pre-flight: `pnpm exec oxlint --type-aware --type-check && pnpm exec vitest run`

## Architecture Scope
- **Slice 1 (Current):** `apps/worker/` only — OAuth 2.1 + PKCE S256 + DCR/CIMD (`@cloudflare/workers-oauth-provider`), fail-closed `ALLOWED_GITHUB_LOGINS`, GitHub App PKCS#8 WebCrypto RS256 JWT minter (1-hour single-repo read-only tokens), RepoPatch-style atomic `patch_files` guardrail (`agent/` prefix, `force: false`, Draft PRs), and stateless Streamable HTTP `/mcp` returning 100% plain `type: "text"` responses.
- **Deferred to Slice 2:** `apps/pwa/` (CodeMirror 6 + `@codemirror/merge` + Vite static assets).
- **Deferred to Slice 3:** Cloudflare D1 schemas, Hibernating SQLite Durable Object (`LIVE_HUB`), GitHub webhook HMAC verifier, and Web Push (`@pushforge/builder`).

## Security & Git Rules
- Never push directly to `main` or `master`; always cut `feat/<slug>` or `fix/<slug>` branches.
- Never commit `.env*` (except `.env.example`), `*.pem`, `*.key`, `credentials.json`, or real KV/secret IDs.
- All MCP tool outputs must use plain `{ type: "text", text }` blocks (never `EmbeddedResource`).
