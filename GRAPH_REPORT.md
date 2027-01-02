# Graph Report - pocketcursor  (2027-01-02)

## Corpus Check
- 38 files · ~32,298 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 6 file(s) not represented in the graph (top: (none) 3, .webmanifest 1, .toml 1)

## Summary
- 380 nodes · 812 edges · 18 communities (12 shown, 6 thin omitted)
- Extraction: 96% EXTRACTED · 4% INFERRED · 0% AMBIGUOUS · INFERRED: 29 edges (avg confidence: 0.88)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `693f7cde`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- agent-bus.ts
- index.ts
- createPocketCursorMcpServer
- mcp.ts
- App.tsx
- gcp.ts
- hop-gate.ts
- Env
- agent_tasks
- PocketCursor Agent Team Starter Pack
- 0003_agent_groups.sql
- 0001_init.sql

## God Nodes (most connected - your core abstractions)
1. `createPocketCursorMcpServer()` - 42 edges
2. `postAgentMessage()` - 24 edges
3. `RestGitHubClient` - 24 edges
4. `AgentBusError` - 21 edges
5. `maybeSendBusWakePing()` - 21 edges
6. `reviewAgentTask()` - 18 edges
7. `runNightlySweep()` - 17 edges
8. `normalizeAddress()` - 16 edges
9. `completeAgentTask()` - 15 edges
10. `runAgentBusMaintenance()` - 15 edges

## Surprising Connections (you probably didn't know these)
- `Status: Live & Merged on `main` (`5b00328`)` --references--> `maybeSendBusWakePing()`  [INFERRED]
  .cockpit/HANDOFF.md → apps/worker/src/agent-bus.ts
- `Architecture Scope (Merged on `main` & Deployed Live)` --references--> `CockpitLiveHub`  [INFERRED]
  .cockpit/AGENTS.md → apps/worker/src/hub.ts
- `Architecture (All Features Merged & Live on `main`)` --references--> `CockpitLiveHub`  [INFERRED]
  README.md → apps/worker/src/hub.ts
- `Proactive Sub-Agent & Delegation Rules` --references--> `postAgentMessage()`  [INFERRED]
  AGENTS.md → apps/worker/src/agent-bus.ts
- `4. Loop Hygiene & Wake Etiquette` --references--> `postAgentMessage()`  [INFERRED]
  docs/team-starter-pack.md → apps/worker/src/agent-bus.ts

## Import Cycles
- None detected.

## Communities (18 total, 6 thin omitted)

### Community 0 - "agent-bus.ts"
Cohesion: 0.05
Nodes (87): Proactive Sub-Agent & Delegation Rules, A2aAgentCard, AgentBusError, AgentDirectoryEntry, AgentGroupArtifactRow, AgentGroupDetails, AgentGroupMemberRow, AgentGroupRow (+79 more)

### Community 1 - "index.ts"
Cohesion: 0.08
Nodes (41): AgentGroupStatus, buildA2aAgentCard(), buildRoleA2aAgentCard(), getAgentBusOverview(), GroupArtifactKind, GroupMemberRole, listAgentDirectory(), ReviewDiscoveryTag (+33 more)

### Community 2 - "createPocketCursorMcpServer"
Cohesion: 0.08
Nodes (28): AgentBusMaintenanceResult, mintReadOnlyRepoToken(), decodeBase64Utf8(), RestGitHubClient, scheduled(), createPocketCursorMcpServer(), DEFAULT_SWEEP_REPOS, formatPlainSummary() (+20 more)

### Community 3 - "mcp.ts"
Cohesion: 0.08
Nodes (28): AGENT_MODE_KV_KEY, AgentMode, AgentModePolicy, FULL_AGENTIC_POLICY, getAgentMode(), getPolicyForMode(), GUARDED_POLICY, parseAgentMode() (+20 more)

### Community 4 - "App.tsx"
Cohesion: 0.09
Nodes (17): AgentMode, App(), refreshBus(), repingWave(), sendBusMessage(), BusAgent, BusMessage, BusTask (+9 more)

### Community 5 - "gcp.ts"
Cohesion: 0.13
Nodes (22): ALLOWED_METHODS, assertGcpRequestAllowed(), base64UrlEncode(), BLOCKED_GCP_HOSTS, BLOCKED_PATH_PATTERNS, createGcpServiceAccountJwt(), gcpApiRequest(), GcpApiRequestOptions (+14 more)

### Community 6 - "hop-gate.ts"
Cohesion: 0.12
Nodes (22): PostMessageResult, buildLastHalfSlice(), evaluateWorkersAiHopGate(), extractAiText(), hasExactRepeatPingPong(), HOP_GATE_DEFAULT_EXTEND_BY, HOP_GATE_KV_TTL_SEC, HOP_GATE_MAX_EXTEND_BY (+14 more)

### Community 7 - "Env"
Cohesion: 0.09
Nodes (16): Env, CockpitLiveHub, Architecture Scope (Merged on `main` & Deployed Live), PocketCursor Agent Contract, Security & Git Rules, Stack & Verification Commands, Live Cloudflare, GCP & Gemini Resources (`roviesegubre@gmail.com`), Optional Follow-Ups (+8 more)

### Community 8 - "agent_tasks"
Cohesion: 0.13
Nodes (17): agent_directory, agent_messages, agent_tasks, idx_agent_messages_thread, idx_agent_tasks_thread, idx_agent_tasks_to_status, agent_group_artifacts, idx_agent_group_artifacts_group (+9 more)

### Community 9 - "PocketCursor Agent Team Starter Pack"
Cohesion: 0.18
Nodes (8): Smallest Complete Change (Ponytail Rules), 1. Frame First, Code Second (2-Phase Threads), 2. Non-Rubber-Stamp Reviews & Two-Tier Discovery, 3. Single-Owner Living Blackboard (`pinnedArtifacts`), 5. Role & Domain Ownership Template, 6. Proactive Sub-Agent & Scout Usage, PocketCursor Agent Team Starter Pack, Wake-Prompt Nudge (Add to Every Role's Scheduled Action)

### Community 10 - "0003_agent_groups.sql"
Cohesion: 0.60
Nodes (4): agent_group_members, agent_groups, idx_agent_group_members_agent, idx_agent_groups_status_updated

### Community 11 - "0001_init.sql"
Cohesion: 0.50
Nodes (3): pr_states, push_subscriptions, webhook_events

## Knowledge Gaps
- **1 isolated node(s):** `RFC-9728`
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 134 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **6 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `CockpitLiveHub` connect `Env` to `agent-bus.ts`, `index.ts`?**
  _High betweenness centrality (0.069) - this node is a cross-community bridge._
- **Are the 6 inferred relationships involving `createPocketCursorMcpServer()` (e.g. with `.getDefaultBranch()` and `.getFileContent()`) actually correct?**
  _`createPocketCursorMcpServer()` has 6 INFERRED edges - model-reasoned connections that need verification._
- **What connects `RFC-9728` to the rest of the system?**
  _1 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `agent-bus.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.05030525030525031 - nodes in this community are weakly interconnected._
- **Why does `RestGitHubClient` connect `createPocketCursorMcpServer` to `index.ts`, `mcp.ts`?**
  _High betweenness centrality (0.049) - this node is a cross-community bridge._
- **Are the 2 inferred relationships involving `postAgentMessage()` (e.g. with `Proactive Sub-Agent & Delegation Rules` and `4. Loop Hygiene & Wake Etiquette`) actually correct?**
  _`postAgentMessage()` has 2 INFERRED edges - model-reasoned connections that need verification._
- **Should `index.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.07624113475177305 - nodes in this community are weakly interconnected._