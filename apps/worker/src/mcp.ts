import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import { getAgentMode, getPolicyForMode, setAgentMode } from "./agent-mode";
import type { AuthProps, Env } from "./env";
import { gcpApiRequest, getGcpConfigStatus, resolveGcpProjectId } from "./gcp";
import { mintGuardedWriteToken, mintReadOnlyRepoToken } from "./github-app";
import { RestGitHubClient } from "./github-client";
import { DEFAULT_BRANCH_PREFIX, executeGuardedPatch } from "./guardrail";
import { toPlainTextResult } from "./mcp-format";

export function createPocketCursorMcpServer(env: Env, props?: AuthProps): McpServer {
  const server = new McpServer({
    name: "pocketcursor",
    version: "0.3.0",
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
      return toPlainTextResult(`# ${owner}/${repo}@${targetRef}:${path}\n\n${content}`);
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
