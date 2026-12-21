# PocketCursor

$0/month, Android-first GitHub agentic coding cockpit built on Cloudflare Workers.

## Slice 1 (Backend Worker)
- **OAuth 2.1 + PKCE S256 + DCR/CIMD:** `@cloudflare/workers-oauth-provider` with fail-closed `ALLOWED_GITHUB_LOGINS` allowlist and sliding refresh tokens.
- **Zero-Trust GitHub App Token Broker:** WebCrypto RS256 JWT minter (PKCS#8) issuing 1-hour, single-repo read-only installation tokens.
- **RepoPatch Atomic Guardrail:** Enforces unique-match `old_text -> new_text` edits (max 20 files, 512 KiB/file), blocks `main`/`master`/default branch, `.github/workflows/**`, and secret files, enforces `agent/` branch prefix + `force: false`, and opens Draft PRs by default.
- **Stateless Streamable HTTP `/mcp`:** `createMcpHandler` returning 100% plain `type: "text"` responses.

## Local Verification
```bash
pnpm install --frozen-lockfile
pnpm exec oxlint --type-aware --type-check && pnpm exec vitest run
```
