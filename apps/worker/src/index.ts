import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createDefaultHandler } from "./auth";
import type { AuthProps, Env } from "./env";
import { mintGuardedWriteToken, mintReadOnlyRepoToken } from "./github-app";
import { RestGitHubClient } from "./github-client";
import { DEFAULT_BRANCH_PREFIX, executeGuardedPatch, type PatchProposal } from "./guardrail";
import { createStatelessMcpApiHandler } from "./mcp";

const REST_API_HANDLER: Required<Pick<ExportedHandler<Env>, "fetch">> = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const props = (ctx as ExecutionContext & { props?: AuthProps }).props;

    if (request.method === "POST" && url.pathname === "/api/readonly-token") {
      const body = (await request.json()) as { owner?: string; repo?: string };
      if (!body.owner || !body.repo) {
        return Response.json({ error: "owner and repo are required" }, { status: 400 });
      }
      const minted = await mintReadOnlyRepoToken(env, body.owner, body.repo);
      return Response.json({ ...minted, actor: props?.login ?? "authenticated" });
    }

    if (request.method === "POST" && url.pathname === "/api/propose-commit") {
      const proposal = (await request.json()) as PatchProposal;
      const minted = await mintGuardedWriteToken(env, proposal.owner, proposal.repo);
      const client = new RestGitHubClient(minted.token);
      const result = await executeGuardedPatch(
        proposal,
        client,
        env.BRANCH_PREFIX?.trim() || DEFAULT_BRANCH_PREFIX,
      );
      return Response.json(result);
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  },
};

const MCP_API_HANDLER = createStatelessMcpApiHandler();
const DEFAULT_HANDLER = createDefaultHandler();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = new URL(request.url).origin;
    const provider = new OAuthProvider({
      apiHandlers: {
        "/mcp": MCP_API_HANDLER,
        "/api": REST_API_HANDLER,
      },
      defaultHandler: DEFAULT_HANDLER,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      resourceMetadata: {
        resource: origin,
        resource_name: "PocketCursor Cockpit",
      },
      // Non-expiring refresh token with 30-day sliding idle window (Google Persistent Linking compatible)
      refreshTokenTTL: undefined,
      refreshTokenIdleTTL: 60 * 60 * 24 * 30,
    });
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
