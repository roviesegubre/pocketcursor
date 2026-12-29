import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import {
  broadcastToAgentGroup,
  claimAgentTask,
  completeAgentTask,
  createAgentGroup,
  getAgentGroup,
  getReviewPacket,
  getWaveStatus,
  repingAgentWave,
  listAgentDirectory,
  listAgentGroups,
  maybeSendBusWakePing,
  pinGroupArtifact,
  postAgentMessage,
  readAgentThread,
  registerAgent,
  requireBusDb,
  reviewAgentTask,
  runAgentBusMaintenance,
  updateAgentGroup,
  wakeAgentRoles,
} from "./agent-bus";
import { getAgentMode, getPolicyForMode, setAgentMode } from "./agent-mode";
import { runNightlySweep } from "./nightly-sweep";
import { runWorkersAiScout } from "./scout";
import type { AuthProps, Env } from "./env";
import { gcpApiRequest, getGcpConfigStatus, resolveGcpProjectId } from "./gcp";
import { mintGuardedWriteToken, mintReadOnlyRepoToken } from "./github-app";
import { RestGitHubClient } from "./github-client";
import { DEFAULT_BRANCH_PREFIX, executeGuardedPatch } from "./guardrail";
import { appendLargeOutputNudge, toPlainTextResult } from "./mcp-format";

export function createPocketCursorMcpServer(env: Env, props?: AuthProps): McpServer {
  const server = new McpServer({
    name: "pocketcursor",
    version: "0.4.0",
  });

  server.tool(
    "get_agent_mode",
    "Check whether PocketCursor is currently in 'guarded' or 'full' (Full Agentic) workflow mode and view active policy limits.",
    {},
    async () => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const policy = getPolicyForMode(mode);
      return toPlainTextResult(JSON.stringify({ mode, policy }, null, 2));
    },
  );

  server.tool(
    "set_agent_mode",
    "Toggle PocketCursor workflow mode between 'guarded' (agent/ prefix, Draft PRs, 20 files, GCP enabled) and 'full' (any feature branch, Ready PRs, create new files, 50 files, GCP locked).",
    {
      mode: z.enum(["guarded", "full"]),
    },
    async ({ mode }) => {
      const saved = await setAgentMode(env.OAUTH_KV, mode);
      const policy = getPolicyForMode(saved);
      return toPlainTextResult(JSON.stringify({ mode: saved, policy }, null, 2));
    },
  );

  // --- Google Cloud Platform Tools (Guarded Mode ONLY; IAM & Billing permanently blocked) ---

  server.tool(
    "gcp_status",
    "Check whether Google Cloud secrets are configured and whether Guarded Mode is currently active to allow GCP access.",
    {},
    async () => {
      const mode = await getAgentMode(env.OAUTH_KV);
      return toPlainTextResult(JSON.stringify(getGcpConfigStatus(env, mode), null, 2));
    },
  );

  server.tool(
    "gcp_list_projects",
    "List accessible Google Cloud projects (Guarded Mode only).",
    {},
    async () => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const result = await gcpApiRequest(env, mode, {
        method: "GET",
        url: "https://cloudresourcemanager.googleapis.com/v3/projects:search",
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "gcp_list_enabled_apis",
    "List enabled Google Cloud APIs/services in a project (Guarded Mode only).",
    {
      projectId: z.string().optional(),
    },
    async ({ projectId }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const project = resolveGcpProjectId(env, projectId);
      const result = await gcpApiRequest(env, mode, {
        method: "GET",
        url: `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(project)}/services?filter=state:ENABLED`,
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "gcp_enable_api",
    "Enable a Google Cloud API/service in a project, e.g. 'run.googleapis.com' (Guarded Mode only).",
    {
      serviceName: z.string().min(1),
      projectId: z.string().optional(),
    },
    async ({ serviceName, projectId }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const project = resolveGcpProjectId(env, projectId);
      const result = await gcpApiRequest(env, mode, {
        method: "POST",
        url: `https://serviceusage.googleapis.com/v1/projects/${encodeURIComponent(project)}/services/${encodeURIComponent(serviceName)}:enable`,
        body: {},
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "gcp_read_logs",
    "Query Google Cloud Logging entries for a project (Guarded Mode only).",
    {
      projectId: z.string().optional(),
      filter: z.string().default("severity>=WARNING"),
      pageSize: z.number().int().min(1).max(100).default(25),
    },
    async ({ projectId, filter, pageSize }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const project = resolveGcpProjectId(env, projectId);
      const result = await gcpApiRequest(env, mode, {
        method: "POST",
        url: "https://logging.googleapis.com/v2/entries:list",
        body: {
          resourceNames: [`projects/${project}`],
          filter,
          orderBy: "timestamp desc",
          pageSize,
        },
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "gcp_list_cloud_run",
    "List Cloud Run services in a project and region (Guarded Mode only).",
    {
      projectId: z.string().optional(),
      location: z.string().default("-"),
    },
    async ({ projectId, location }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const project = resolveGcpProjectId(env, projectId);
      const result = await gcpApiRequest(env, mode, {
        method: "GET",
        url: `https://run.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/services`,
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "gcp_list_buckets",
    "List Cloud Storage buckets in a project (Guarded Mode only).",
    {
      projectId: z.string().optional(),
    },
    async ({ projectId }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const project = resolveGcpProjectId(env, projectId);
      const result = await gcpApiRequest(env, mode, {
        method: "GET",
        url: `https://storage.googleapis.com/storage/v1/b?project=${encodeURIComponent(project)}`,
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "gcp_api_request",
    "Call any enabled Google Cloud REST API (*.googleapis.com) with GET/POST/PUT/PATCH/DELETE for Cloud Run, Cloud Functions, Cloud Build, Firestore, Storage, etc. Strictly Guarded Mode only; IAM and Billing endpoints are permanently blocked.",
    {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
      url: z.string().url(),
      body: z.unknown().optional(),
    },
    async ({ method, url, body }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const result = await gcpApiRequest(env, mode, { method, url, body });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  // --- GitHub Tools ---

  server.tool(
    "mint_readonly_token",
    "Mint a 1-hour, single-repository, strictly read-only GitHub App installation token for ephemeral VM hydration.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
    },
    async ({ owner, repo }) => {
      const minted = await mintReadOnlyRepoToken(env, owner, repo);
      return toPlainTextResult(
        JSON.stringify(
          {
            repository: minted.repository,
            expiresAt: minted.expiresAt,
            permissions: minted.permissions,
            token: minted.token,
            actor: props?.login ?? "authenticated",
          },
          null,
          2,
        ),
      );
    },
  );

  server.tool(
    "read_file",
    "Read a repository file from GitHub and return its contents as plain text.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      path: z.string().min(1),
      ref: z.string().optional(),
    },
    async ({ owner, repo, path, ref }) => {
      const minted = await mintReadOnlyRepoToken(env, owner, repo);
      const client = new RestGitHubClient(minted.token);
      const targetRef = ref?.trim() || (await client.getDefaultBranch(owner, repo));
      const content = await client.getFileContent(owner, repo, path, targetRef);
      return toPlainTextResult(
        appendLargeOutputNudge(`# ${owner}/${repo}@${targetRef}:${path}\n\n${content}`, "read_file"),
      );
    },
  );

  server.tool(
    "list_files",
    "List files and subdirectories at a repository path as plain text.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      path: z.string().default(""),
      ref: z.string().optional(),
    },
    async ({ owner, repo, path, ref }) => {
      const minted = await mintReadOnlyRepoToken(env, owner, repo);
      const client = new RestGitHubClient(minted.token);
      const entries = await client.listDirectory(owner, repo, path, ref);
      return toPlainTextResult(entries.join("\n"));
    },
  );

  server.tool(
    "patch_files",
    "Atomically validate and apply edits (or create new files in Full Agentic mode) on a feature branch (force: false) and open a PR.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1),
      baseBranch: z.string().optional(),
      commitMessage: z.string().min(1),
      prTitle: z.string().min(1),
      prBody: z.string().optional(),
      edits: z
        .array(
          z.object({
            path: z.string().min(1),
            oldText: z.string().optional(),
            newText: z.string(),
            create: z.boolean().optional(),
          }),
        )
        .min(1),
    },
    async (proposal) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      const policy = getPolicyForMode(mode);
      const minted = await mintGuardedWriteToken(env, proposal.owner, proposal.repo);
      const client = new RestGitHubClient(minted.token);
      const result = await executeGuardedPatch(
        proposal,
        client,
        env.BRANCH_PREFIX?.trim() || DEFAULT_BRANCH_PREFIX,
        policy,
      );
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "get_pr_status",
    "Get Pull Request metadata and GitHub Actions check-run statuses as plain text.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
    },
    async ({ owner, repo, prNumber }) => {
      const minted = await mintReadOnlyRepoToken(env, owner, repo);
      const client = new RestGitHubClient(minted.token);
      const summary = await client.getPullRequestStatus(owner, repo, prNumber);
      return toPlainTextResult(summary);
    },
  );

  server.tool(
    "get_pr_diff",
    "Get the line-level file diff for a Pull Request (read-only, optional path filter and maxChars cap) without cloning the repo.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
      path: z.string().min(1).optional(),
      maxChars: z.number().int().min(4000).max(200000).optional(),
    },
    async ({ owner, repo, prNumber, path, maxChars }) => {
      const minted = await mintReadOnlyRepoToken(env, owner, repo);
      const client = new RestGitHubClient(minted.token);
      const diff = await client.getPullRequestDiff(owner, repo, prNumber, { path, maxChars });
      return toPlainTextResult(appendLargeOutputNudge(diff, "get_pr_diff"));
    },
  );

  server.tool(
    "merge_pr",
    "Merge an open, non-draft Pull Request in Full Agentic Mode once GitHub Actions check runs pass, optionally deleting the head branch.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      prNumber: z.number().int().positive(),
      mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
      deleteBranch: z.boolean().default(true),
      commitTitle: z.string().min(1).optional(),
      requirePassingChecks: z.boolean().default(true),
    },
    async ({ owner, repo, prNumber, mergeMethod, deleteBranch, commitTitle, requirePassingChecks }) => {
      const mode = await getAgentMode(env.OAUTH_KV);
      if (mode !== "full") {
        throw new Error(
          "Merging PRs via PocketCursor requires Full Agentic Mode. Toggle mode to 'full' first.",
        );
      }
      const minted = await mintGuardedWriteToken(env, owner, repo);
      const client = new RestGitHubClient(minted.token);
      const result = await client.mergePullRequest(owner, repo, prNumber, {
        mergeMethod,
        deleteBranch,
        commitTitle,
        requirePassingChecks,
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  // --- Agent Bus (D1 Mailbox + Directory) & Read-Only Workers AI Scout ---

  const sopTemplateSchema = z.enum(["pr-audit", "executive-vote", "research-synthesis", "frame-proposal"]);
  const taskContractSchema = z.object({
    objective: z.string().min(1).optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
    boundaries: z.array(z.string().min(1)).optional(),
    definitionOfDone: z.array(z.string().min(1)).optional(),
    sopTemplate: sopTemplateSchema.optional(),
  });

  server.tool(
    "agent_register",
    "Register or update an agent role address in PocketCursor's D1 Agent Directory (including optional dynamic conversationId for direct task-to-task handoffs, with Gmail PC-BUS wake as fallback).",
    {
      address: z.string().min(2).max(40),
      description: z.string().min(1),
      wakeMode: z.enum(["manual", "email", "poll"]).default("manual"),
      conversationId: z.string().nullable().optional(),
      wakeCooldownSec: z.number().int().min(0).max(3600).optional(),
    },
    async ({ address, description, wakeMode, conversationId, wakeCooldownSec }) => {
      const db = requireBusDb(env);
      const entry = await registerAgent(db, {
        address,
        description,
        wakeMode,
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(wakeCooldownSec !== undefined ? { wakeCooldownSec } : {}),
      });
      return toPlainTextResult(JSON.stringify(entry, null, 2));
    },
  );

  server.tool(
    "agent_list_directory",
    "List all registered agent role addresses, descriptions, wake modes, trigger tags, and optional conversation_id wake addresses in PocketCursor.",
    {},
    async () => {
      const db = requireBusDb(env);
      const entries = await listAgentDirectory(db);
      return toPlainTextResult(JSON.stringify({ agents: entries }, null, 2));
    },
  );

  server.tool(
    "agent_post_message",
    "Post a message (and optional pending/blocked task) to another agent address in D1 with hop-limit guardrails (1:1 default 6 / max 12, plus 1 reserved terminal wrap-up slot for main-update; group threads default 25 / max 100, with 80% soft warning). Wake ping defaults to createTask (set wake=false to stay silent or wake=true to force a wake ping on informational replies).",
    {
      fromAddress: z.string().min(2).max(40),
      toAddress: z.string().min(2).max(40),
      body: z.string().min(1),
      threadId: z.string().optional(),
      title: z.string().optional(),
      maxHops: z.number().int().min(1).max(100).optional(),
      waveId: z.string().min(1).optional(),
      dependsOn: z.string().optional(),
      dependsOnIds: z.array(z.string().min(1)).optional(),
      contract: taskContractSchema.optional(),
      sopTemplate: sopTemplateSchema.optional(),
      createTask: z.boolean().default(true),
      requiresReview: z.boolean().optional(),
      wake: z.boolean().optional(),
      repo: z.string().min(1).optional(),
      branch: z.string().min(1).optional(),
      prNumber: z.number().int().positive().optional(),
      commitSha: z.string().min(1).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const posted = await postAgentMessage(db, args, env);
      const wake = await maybeSendBusWakePing(env, posted);
      return toPlainTextResult(JSON.stringify({ ...posted, wake }, null, 2));
    },
  );

  server.tool(
    "agent_claim_task",
    "Atomically claim a specific unblocked task (or the oldest unblocked pending task for an agent address) so two workers never grab the same task.",
    {
      claimedBy: z.string().min(2).max(40),
      taskId: z.string().optional(),
      toAddress: z.string().min(2).max(40).optional(),
      leaseTtlSec: z.number().int().min(60).max(86400).optional(),
    },
    async ({ claimedBy, taskId, toAddress, leaseTtlSec }) => {
      const db = requireBusDb(env);
      const result = await claimAgentTask(db, { claimedBy, taskId, toAddress, leaseTtlSec });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "agent_complete_task",
    "Mark a claimed Agent Bus task as 'done' (or 'pending_review' if review-gated) or 'needs_human' with a concise result summary. Automatically unblocks dependent child tasks, auto-wakes reviewers/requesters on pending_review/standalone completion/needs_human, and wakes any extra roles listed in notifyAddresses.",
    {
      taskId: z.string().min(1),
      resultSummary: z.string().min(1),
      resultJson: z.record(z.string(), z.unknown()).optional(),
      status: z.enum(["done", "needs_human"]).default("done"),
      notifyAddresses: z.array(z.string().min(2).max(40)).optional(),
      wake: z.boolean().optional(),
    },
    async ({ taskId, resultSummary, resultJson, status, notifyAddresses, wake }) => {
      const db = requireBusDb(env);
      const updated = await completeAgentTask(
        db,
        { taskId, resultSummary, resultJson, status, notifyAddresses, wake },
        env,
      );
      return toPlainTextResult(JSON.stringify(updated, null, 2));
    },
  );

  server.tool(
    "agent_read_thread",
    "Read the ordered message history and task states for an Agent Bus thread in D1. Supports waveId filtering, compact deduplicated mode (wavePrompts + pinnedArtifacts), and cursor/limit pagination.",
    {
      threadId: z.string().min(1),
      waveId: z.string().min(1).optional(),
      compact: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(8000).max(220000).optional(),
    },
    async ({ threadId, waveId, compact, limit, cursor, maxChars }) => {
      const db = requireBusDb(env);
      const thread = await readAgentThread(db, threadId, waveId, { compact, limit, cursor, maxChars });
      return toPlainTextResult(JSON.stringify(thread, null, 2));
    },
  );

  server.tool(
    "agent_create_group",
    "Create a shared Agent Bus group/mission instance linking 2+ registered agents around one shared goal and unified thread.",
    {
      id: z.string().min(2).max(48).optional(),
      name: z.string().min(1),
      goal: z.string().min(1),
      coordinatorAddress: z.string().min(2).max(40),
      members: z
        .array(
          z.union([
            z.string().min(2).max(40),
            z.object({
              address: z.string().min(2).max(40),
              roleInGroup: z.enum(["lead", "member", "reviewer"]).optional(),
            }),
          ]),
        )
        .min(1),
      maxHops: z.number().int().min(1).max(100).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const group = await createAgentGroup(db, args);
      return toPlainTextResult(JSON.stringify(group, null, 2));
    },
  );

  server.tool(
    "agent_list_groups",
    "List Agent Bus groups/missions with their shared goals, members, shared thread IDs, and task progress counts.",
    {
      status: z.enum(["active", "paused", "completed", "archived"]).optional(),
    },
    async ({ status }) => {
      const db = requireBusDb(env);
      const groups = await listAgentGroups(db, status);
      return toPlainTextResult(JSON.stringify({ groups }, null, 2));
    },
  );

  server.tool(
    "agent_get_group",
    "Inspect a single Agent Bus group/mission including its shared goal, members, pinned artifacts, and shared thread of tasks and messages. Optionally filter tasks/messages by waveId.",
    {
      groupId: z.string().min(2).max(48),
      waveId: z.string().min(1).optional(),
    },
    async ({ groupId, waveId }) => {
      const db = requireBusDb(env);
      const group = await getAgentGroup(db, groupId, waveId);
      if (!group) {
        return toPlainTextResult(JSON.stringify({ found: false, groupId }, null, 2));
      }
      return toPlainTextResult(JSON.stringify(group, null, 2));
    },
  );

  server.tool(
    "agent_update_group",
    "Update an Agent Bus group's goal, status (active/paused/completed/archived), or add/remove agent members.",
    {
      groupId: z.string().min(2).max(48),
      goal: z.string().min(1).optional(),
      status: z.enum(["active", "paused", "completed", "archived"]).optional(),
      maxHops: z.number().int().min(1).max(100).optional(),
      addMembers: z
        .array(
          z.union([
            z.string().min(2).max(40),
            z.object({
              address: z.string().min(2).max(40),
              roleInGroup: z.enum(["lead", "member", "reviewer"]).optional(),
            }),
          ]),
        )
        .optional(),
      removeMembers: z.array(z.string().min(2).max(40)).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const updated = await updateAgentGroup(db, args);
      return toPlainTextResult(JSON.stringify(updated, null, 2));
    },
  );

  server.tool(
    "agent_group_broadcast",
    "Fan out a shared goal update or role-locked tasks to all (or selected) members of an Agent Bus group on its unified thread. Uses wave-level hop counting (1 hop per broadcast wave regardless of recipient count) with an 80% hop budget warning.",
    {
      groupId: z.string().min(2).max(48),
      fromAddress: z.string().min(2).max(40),
      body: z.string().min(1),
      title: z.string().optional(),
      waveId: z.string().min(1).optional(),
      onWaveCompleteWake: z.boolean().optional(),
      targetAddresses: z.array(z.string().min(2).max(40)).optional(),
      createTasks: z.boolean().default(true),
      requiresReview: z.boolean().optional(),
      wake: z.boolean().optional(),
      dependsOn: z.string().optional(),
      dependsOnIds: z.array(z.string().min(1)).optional(),
      contract: taskContractSchema.optional(),
      sopTemplate: sopTemplateSchema.optional(),
      repo: z.string().min(1).optional(),
      branch: z.string().min(1).optional(),
      prNumber: z.number().int().positive().optional(),
      commitSha: z.string().min(1).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const result = await broadcastToAgentGroup(db, env, args);
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "agent_pin_artifact",
    "Pin or update a shared artifact (PR, branch, commit, spec, doc, URL, or note) in a group's Shared Artifact Registry so all members see the latest source of truth in agent_get_group.",
    {
      groupId: z.string().min(2).max(48),
      key: z.string().min(2).max(64),
      kind: z.enum(["pr", "branch", "commit", "spec", "doc", "url", "note"]).optional(),
      title: z.string().min(1),
      uri: z.string().min(1),
      summary: z.string().optional(),
      pinnedBy: z.string().min(2).max(40),
      expectedVersion: z.number().int().min(1).optional(),
      ownerAddress: z.string().min(2).max(40).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const artifact = await pinGroupArtifact(db, args);
      return toPlainTextResult(JSON.stringify(artifact, null, 2));
    },
  );

  server.tool(
    "agent_review_task",
    "Review a 'pending_review' Agent Bus task with verdict 'approve', 'request_changes', 'block' (escalates to needs_human), or 'abstain'. Role-gated so only a group 'lead', 'reviewer', or 'human' (and never the assignee itself) can sign off.",
    {
      taskId: z.string().min(1),
      reviewerAddress: z.string().min(2).max(40),
      decision: z.enum(["approve", "request_changes"]).optional(),
      verdict: z.enum(["approve", "request_changes", "block", "abstain"]).optional(),
      notes: z.string().min(1),
      riskNote: z.string().min(1).optional(),
      discoveryTag: z.enum(["none", "in_scope_p2", "needs_john_review"]).optional(),
      wake: z.boolean().optional(),
      notifyAddresses: z.array(z.string().min(2).max(40)).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const result = await reviewAgentTask(db, args, env);
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "agent_wave_status",
    "Return a compact coordinator summary for a broadcast wave: { waveId, isComplete, pendingRoles, inProgressRoles, doneRoles, summaries } without reading full message bodies.",
    {
      waveId: z.string().min(1),
    },
    async ({ waveId }) => {
      const db = requireBusDb(env);
      const status = await getWaveStatus(db, waveId);
      return toPlainTextResult(JSON.stringify(status, null, 2));
    },
  );

  server.tool(
    "agent_reping_wave",
    "Re-send wake pings for stale pending tasks in a broadcast wave without creating duplicate tasks. Respects per-role wake cooldown unless force=true.",
    {
      waveId: z.string().min(1),
      onlyPending: z.boolean().optional(),
      force: z.boolean().optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const result = await repingAgentWave(db, env, args);
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "agent_get_review_packet",
    "Fetch an isolated, token-minimal verifier packet for a task (task metadata, contract, result, group goal, and pinned artifacts—without noisy thread chatter).",
    {
      taskId: z.string().min(1),
    },
    async ({ taskId }) => {
      const db = requireBusDb(env);
      const packet = await getReviewPacket(db, taskId);
      return toPlainTextResult(JSON.stringify(packet, null, 2));
    },
  );

  server.tool(
    "agent_run_maintenance",
    "Run Agent Bus v2 maintenance on demand: re-queue expired in_progress task leases and send deferred wake pings once role cooldowns have cleared.",
    {},
    async () => {
      const db = requireBusDb(env);
      const result = await runAgentBusMaintenance(db, env);
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "agent_run_nightly_sweep",
    "Run the read-only overnight sweep on demand: runs Agent Bus maintenance, checks stale/blocked tasks and open PR/CI status across configured repos, summarizes findings via free-tier Workers AI scout when needed, and optionally pings main-update.",
    {
      repos: z.array(z.string().min(3)).optional(),
      notify: z.boolean().optional(),
    },
    async ({ repos, notify }) => {
      const db = requireBusDb(env);
      const result = await runNightlySweep(db, env, {
        trigger: "manual",
        repos,
        notify: notify ?? false,
      });
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "agent_wake",
    "Send a wake ping to any one or more registered agent roles on a thread (and optional taskId) without creating duplicate tasks. Respects per-role wake cooldown unless force=true or priority='urgent' (still respects shouldWake and maxHops).",
    {
      toAddresses: z.array(z.string().min(2).max(40)).min(1),
      threadId: z.string().min(1),
      taskId: z.string().min(1).optional(),
      fromAddress: z.string().min(2).max(40).optional(),
      reason: z.string().min(1).optional(),
      force: z.boolean().optional(),
      priority: z.enum(["normal", "urgent"]).optional(),
    },
    async (args) => {
      const db = requireBusDb(env);
      const result = await wakeAgentRoles(db, env, args);
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  server.tool(
    "swarm_scout",
    "Run a fast, strictly read-only Workers AI scout subagent (10K free Neurons/day) on up to 4 repo files, a PR status, or inline logs. Automatically queues a fallback task into D1 if Workers AI hits a 429/quota limit.",
    {
      prompt: z.string().min(1),
      owner: z.string().min(1).optional(),
      repo: z.string().min(1).optional(),
      ref: z.string().optional(),
      paths: z.array(z.string().min(1)).max(4).optional(),
      prNumber: z.number().int().positive().optional(),
      contextText: z.string().optional(),
      model: z.string().optional(),
      fallbackToAddress: z.string().min(2).max(40).optional(),
      threadId: z.string().optional(),
    },
    async (args) => {
      const result = await runWorkersAiScout(env, args);
      return toPlainTextResult(JSON.stringify(result, null, 2));
    },
  );

  return server;
}

export function createStatelessMcpApiHandler(): Required<Pick<ExportedHandler<Env>, "fetch">> {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const props = (ctx as ExecutionContext & { props?: AuthProps }).props;
      const server = createPocketCursorMcpServer(env, props);
      const handler = createMcpHandler(server, { route: "/mcp" });
      return handler(request, env, ctx);
    },
  };
}
