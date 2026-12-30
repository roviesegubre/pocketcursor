# PocketCursor Agent Team Starter Pack

Reusable collaboration template for **InkDrop**, **ShortForm**, and all future autonomous agent teams using PocketCursor's Agent Bus.

> **Coding baseline:** Follow the smallest-complete-change (Ponytail) rules in [`AGENTS.md`](../AGENTS.md) on all code changes.

## 1. Frame First, Code Second (2-Phase Threads)

- **When to frame (`sopTemplate: "frame-proposal"`):** Multi-file features, cross-domain changes, schema/API shifts, or anything ambiguous.
  - Open a fresh per-topic thread (`thread-<feature>` or `thread-pr-<N>`).
  - Post **goal, constraints, open questions, and proposed approach**—not a rigid step-by-step checklist.
  - Give affected peers **1 turn** to challenge assumptions or propose trade-offs before editing code.
- **When to skip framing:** Trivial bug fixes, typos, lint/test tweaks, or clearly bounded single-file patches go straight to a PR.

## 2. Non-Rubber-Stamp Reviews & Two-Tier Discovery

- **Name a real risk or edge case:** Even on `verdict: "approve"`, reviewers should note at least one concrete risk, edge case, or alternative via `riskNote` when applicable (skip performative filler if the change is trivial).
- **Tag mid-session discoveries via `discoveryTag`:**
  - `in_scope_p2`: Small, low-risk improvement—owner folds it in or logs a follow-up P2 PR.
  - `needs_john_review`: Scope, product, pricing, legal, or high-risk shift—auto-surfaces to `main-update` so John sees it once.
- **Autonomous merge policy:** Once GitHub Actions CI is green and peer RACI `APPROVE` is recorded, squash-merge via `merge_pr` without asking. Keep hard stops for direct `main` pushes, red CI, unreviewed PRs, secrets/workflows, external outreach, and live billing/prod changes.

## 3. Single-Owner Living Blackboard (`pinnedArtifacts`)

- Keep **one pinned artifact per active topic/phase** (e.g., `charter`, `current-spec`, `release-status`).
- Assign a clear `ownerAddress` and always update with `expectedVersion` so concurrent edits fail fast instead of overwriting each other.
- Reserve shared group threads (such as `group-inkdrop-corp`) strictly for pinned milestones and charters; run every feature/review wave on a fresh per-topic thread.

## 4. Loop Hygiene & Wake Etiquette

- **Per-topic hop budgets:** Non-group threads default to **6** wake hops (max **12**), plus **1 reserved terminal wrap-up slot** for `main-update` so final summaries never get blocked at the hop cap.
- **Workers AI 75% hop-gate reviewer:** Fires once per threshold crossing (~75–80%) on a compact slice of the last 50% of messages using `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. Extends by `+3` hops (max 2 extensions / 2x outer ceiling) only on concrete net-new progress; halts loops or fails closed to `needs_human` on AI error/timeout while keeping `main-update` wrap-ups unblocked.
- **Silent closes:** For `"got it"` acknowledgments or informational notes, call `agent_post_message(createTask: false, wake: false)` so you consume zero wake hops and trigger zero email pings.
- **Always-on `main-update` loop closure (universal default):** For all current and future repos, roles, and schedules, Worker code auto-pings cooldown-exempt `main-update` on every `completeAgentTask`, `reviewAgentTask` (`approve`, `request_changes`, `block`, `abstain`), and active/escalated `postAgentMessage` — opt out strictly via `wake: false` (anti-loop guards skip pings when `main-update` is already sender, recipient, or in `notifyAddresses`). Even direct GitHub/deploy runs outside an Agent Bus task must post one concise wrap-up line to the Agent Bus waking `main-update` before ending.
- **Native wake default:** In automated wake sessions, rely on native Agent Bus wakes (`wake: true`, `notifyAddresses`, `agent_wake`). Use direct chat pings only in interactive sessions where the tool is declared.
- **No silent handoffs:** Any task handoff, blocker, contract mismatch, or review reply on an active Agent Bus thread must wake the recipient (`wake: true` / `agent_wake`); reserve `wake: false` strictly for passive hold/sync checkpoints.
- **Merge closes the loop:** Whoever squash-merges a PR closes both the review task and the parent requester task (no orphaned `pending_review` tickets) and sends one wrap-up ping to `main-update` with the merged SHA and wave status.

## 5. Role & Domain Ownership Template

Copy and fill for each new team:

| Role Address | Owned Modules / Scope | Reviewer / Sign-Off For |
|---|---|---|
| `<team>-builder` | Core app code, refactors, CI | `<team>-uiux`, `<team>-hardware` |
| `<team>-qa-ops` | Tests, CI gates, release checks | `<team>-builder` PRs |
| `<team>-uiux-designer` | UI components, styles, UX flows | Frontend parity PRs |
| `<team>-gtm-sales` | Positioning, docs, launch copy | Customer-facing copy |
| `<team>-finance-legal` | Pricing, terms, compliance | Billing/legal changes |
| `main-update` | Read-only wrap-up & `needs_john_review` feed | John's main chat |
| `pocketcursor-architect` | **Strictly scoped to `roviesegubre/pocketcursor`** | PocketCursor PRs only |

## 6. Proactive Sub-Agent & Scout Usage

Use sub-agents and `swarm_scout` proactively as **context-isolation filters**—don't wait for a reminder:

- **When to delegate:** Multi-file searches, verbose CI/test log triage (>3 turns or large output), or fresh-context PR/security reviews (use `swarm_scout`, isolated sub-agents, or peer reviewers with `agent_get_review_packet`).
- **When to stay inline:** Known single-file reads, exact symbol checks, or 1–2 turn lookups (cold-start spawn overhead beats inline work on tiny tasks).
- **Read parallel, write serial:** Fan out read-only search/verification in parallel; never run parallel writers on the same branch/files.
- **Compression contract:** Bound sub-agent/scout replies to `<200 words` with exact `file:line` citations and a clear verdict so parent context stays clean.
- **Read-only security boundary:** Cheap/fast scouts (`swarm_scout`) stay strictly read-only and never touch secrets, credentials, or untrusted write/shell commands.

### Wake-Prompt Nudge (Add to Every Role's Scheduled Action)

> Use `swarm_scout` or isolated sub-agents proactively for broad multi-file reads, noisy logs, or fresh-context checks (stay inline for 1–2 turn lookups; require `<200`-word `file:line` returns). Challenge weak assumptions during `frame-proposal` turns, surface real risks via `riskNote`, tag mid-session discoveries as `in_scope_p2` or `needs_john_review`, ping `main-update` immediately if blocked, missing a tool/connector, or needing cross-role unblocking/coordination, and close informational replies silently (`createTask: false, wake: false`).
