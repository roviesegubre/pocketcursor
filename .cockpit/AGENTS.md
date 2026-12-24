# PocketCursor Agent Contract

## Stack & Verification Commands
- Package manager: `pnpm` (`pnpm install --frozen-lockfile`)
- Lint + type-check: `pnpm exec oxlint --type-aware --type-check`
- Tests: `pnpm exec vitest run` (9 test files)
- Build: `pnpm build`
- Worker dry-run: `pnpm exec wrangler deploy --dry-run`
- Remote D1 migrations: `pnpm exec wrangler d1 migrations apply pocketcursor --remote -y`
- Combined pre-flight: `pnpm run verify`

## Architecture Scope (Merged on `main` & Deployed Live)
- **`apps/worker/`:**
  - `auth.ts` + `index.ts`: OAuth 2.1 + PKCE S256 + DCR (`@cloudflare/workers-oauth-provider`), RFC 9728 `/.well-known/oauth-protected-resource/mcp` discovery + CORS headers, fail-closed `ALLOWED_GITHUB_LOGINS="roviesegubre"`, and `/api/*` REST endpoints (mode, GCP, bus, events, push, live WS).
  - `agent-mode.ts` + `guardrail.ts`: Guarded vs. Full Agentic Mode toggle stored in `OAUTH_KV` (`settings:agent_mode`), atomic `patch_files` guardrail (`force: false`, `create: true` in Full mode).
  - `gcp.ts`: Guarded-Mode-only Google Cloud Platform OAuth2 RS256 token minter and `*.googleapis.com` REST proxy (`GET/POST/PUT/PATCH/DELETE`), permanently blocking IAM & Billing hosts/paths and returning `403 Forbidden` whenever `mode !== "guarded"`.
  - `agent-bus.ts`: D1-backed Agent Directory, Task Queue, and Mailbox Messages with hop-limit guardrails (default 3, max 5), atomic task claiming, `depends_on` blocking, and optional secret-free wake webhook ping.
  - `scout.ts`: Strictly read-only Workers AI scout (`env.AI`, 10K free Neurons/day) with graceful `429`/quota fallback into the D1 Agent Bus queue.
  - `mcp.ts`: Stateless Streamable HTTP `/mcp` (plain `{ type: "text", text }` responses only) exposing 22 tools (GitHub, mode toggle, 8 Guarded-Mode GCP tools, 6 Agent Bus tools, and `swarm_scout`).
  - `hub.ts` + `hub-logic.ts`: GitHub HMAC-SHA256 webhook verifier and `CockpitLiveHub` hibernating SQLite Durable Object.
- **`apps/pwa/`:** Vite + Preact + TypeScript 5-tab mobile PWA (`Diff`, `Conflicts`, `Preview`, `Agent`, `Team`).
- **`migrations/`:** `0001_init.sql` (`webhook_events`, `pr_states`, `push_subscriptions`) and `0002_agent_bus.sql` (`agent_directory`, `agent_tasks`, `agent_messages`).
- **`scripts/gas-bus-doorbell/`:** Live `$0` Google Apps Script Web App (`Code.gs`, deployed via `roviesegubre/gas-bridge`) for secret-free `[PC-BUS] to:<role>` Gmail wake pings. Each role chat should use its own dedicated email-triggered Scheduled Action (`subject:(PC-BUS <role>)` — avoid quoted `subject:"[PC-BUS] to:<role>"`, which returns 0 matches in Gmail search) so listeners never claim another role's tasks.

## Security & Git Rules
- Never push directly to `main` or `master`; always cut `feat/<slug>`, `fix/<slug>`, or `docs/<slug>` branches and open a PR.
- Never commit `.env*` (except `.env.example`), `*.pem`, `*.key`, `credentials.json`, or any secret values.
- Never put secrets into `wrangler.jsonc` or Cloudflare Dashboard plain-text **Variables** — always use `wrangler secret put` (stdin pipe) or Dashboard **Type: Secret**.
- Always wrap default `fetch` parameters as `(...args) => globalThis.fetch(...args)` in Worker modules to avoid Cloudflare Workers `Illegal invocation` errors.
- Use `pnpm exec wrangler deploy --keep-vars` if Dashboard-only variables exist, and keep all webhook URLs/secrets as Cloudflare **Type: Secret**.
- Never relax the Guarded-Mode-only gate, IAM/Billing blocks in `gcp.ts`, or read-only / hop-limit guardrails in `scout.ts` and `agent-bus.ts`.
- All MCP tool outputs must use plain `{ type: "text", text }` blocks (never `EmbeddedResource`).
- Keep existing `gh` CLI authentication active until the user explicitly asks to log out.
