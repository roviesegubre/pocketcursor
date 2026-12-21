import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { AuthProps, Env } from "./env";
import { mintGuardedWriteToken, mintReadOnlyRepoToken } from "./github-app";
import { RestGitHubClient } from "./github-client";
import { DEFAULT_BRANCH_PREFIX, executeGuardedPatch } from "./guardrail";
import { toPlainTextResult } from "./mcp-format";

export function createPocketCursorMcpServer(env: Env, props?: AuthProps): McpServer {
  const server = new McpServer({
    name: "pocketcursor",
    version: "0.1.0",
  });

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
    "Atomically validate and apply unique-match old_text -> new_text edits on an agent/ branch (force: false) and open a Draft PR.",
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
            oldText: z.string().min(1),
            newText: z.string(),
          }),
        )
        .min(1),
    },
    async (proposal) => {
      const minted = await mintGuardedWriteToken(env, proposal.owner, proposal.repo);
      const client = new RestGitHubClient(minted.token);
      const result = await executeGuardedPatch(
        proposal,
        client,
        env.BRANCH_PREFIX?.trim() || DEFAULT_BRANCH_PREFIX,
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
