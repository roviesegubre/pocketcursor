import OAuthProvider from "@cloudflare/workers-oauth-provider";
import {
  AgentBusError,
  broadcastToAgentGroup,
  buildA2aAgentCard,
  buildRoleA2aAgentCard,
  createAgentGroup,
  getAgentBusOverview,
  getAgentGroup,
  getReviewPacket,
  getWaveStatus,
  repingAgentWave,
  listAgentDirectory,
  listAgentGroups,
  listGroupArtifacts,
  maybeSendBusWakePing,
  pinGroupArtifact,
  postAgentMessage,
  registerAgent,
  requireBusDb,
  reviewAgentTask,
  runAgentBusMaintenance,
  updateAgentGroup,
  wakeAgentRoles,
  type AgentGroupStatus,
  type GroupArtifactKind,
  type GroupMemberRole,
  type ReviewDiscoveryTag,
  type ReviewVerdict,
  type SopTemplateName,
  type TaskContract,
  type WakeMode,
} from "./agent-bus";
import { getAgentMode, getPolicyForMode, setAgentMode, type AgentMode } from "./agent-mode";
import { authenticateBrowserSession, createDefaultHandler } from "./auth";
import { isNightlySweepWindow, runNightlySweep } from "./nightly-sweep";
import type { AuthProps, Env } from "./env";
import {
  GcpGuardError,
  gcpApiRequest,
  getGcpConfigStatus,
  type GcpHttpMethod,
} from "./gcp";
import { mintGuardedWriteToken, mintReadOnlyRepoToken } from "./github-app";
import { RestGitHubClient } from "./github-client";
import { DEFAULT_BRANCH_PREFIX, executeGuardedPatch, type PatchProposal } from "./guardrail";
import { CockpitLiveHub } from "./hub";
import {
  buildNtfyRequest,
  normalizeGitHubWebhook,
  verifyGitHubWebhookSignature,
} from "./hub-logic";
import { createStatelessMcpApiHandler } from "./mcp";

export { CockpitLiveHub };

const REST_API_HANDLER: Required<Pick<ExportedHandler<Env>, "fetch">> = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const props = (ctx as ExecutionContext & { props?: AuthProps }).props;

    if (request.method === "GET" && url.pathname === "/api/settings/mode") {
      const mode = await getAgentMode(env.OAUTH_KV);
      return Response.json({ mode, policy: getPolicyForMode(mode) });
    }

    if (request.method === "PUT" && url.pathname === "/api/settings/mode") {
      const body = (await request.json()) as { mode?: string };
      if (body.mode !== "guarded" && body.mode !== "full") {
        return Response.json({ error: "mode must be 'guarded' or 'full'" }, { status: 400 });
      }
      const mode = await setAgentMode(env.OAUTH_KV, body.mode as AgentMode);
      return Response.json({ mode, policy: getPolicyForMode(mode) });
    }

    if (request.method === "GET" && url.pathname === "/api/gcp/status") {
      const mode = await getAgentMode(env.OAUTH_KV);
      return Response.json(getGcpConfigStatus(env, mode));
    }

    if (request.method === "POST" && url.pathname === "/api/gcp/request") {
      const mode = await getAgentMode(env.OAUTH_KV);
      const body = (await request.json()) as {
        method?: GcpHttpMethod;
        url?: string;
        body?: unknown;
      };
      if (!body.url) {
        return Response.json({ error: "url is required" }, { status: 400 });
      }
      try {
        const result = await gcpApiRequest(env, mode, {
          method: body.method ?? "GET",
          url: body.url,
          body: body.body,
        });
        return Response.json(result, { status: result.status });
      } catch (err) {
        if (err instanceof GcpGuardError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json(
          { error: err instanceof Error ? err.message : "GCP request failed" },
          { status: 500 },
        );
      }
    }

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
      return Response.json(result);
    }

    if (request.method === "GET" && url.pathname === "/api/bus/overview") {
      if (!env.COCKPIT_DB) {
        return Response.json({ agents: [], tasks: [], messages: [], note: "COCKPIT_DB not configured" });
      }
      const overview = await getAgentBusOverview(env.COCKPIT_DB);
      return Response.json(overview);
    }

    if (request.method === "POST" && url.pathname === "/api/bus/register") {
      try {
        const db = requireBusDb(env);
        const body = (await request.json()) as {
          address?: string;
          description?: string;
          wakeMode?: WakeMode;
          conversationId?: string | null;
          wakeCooldownSec?: number;
        };
        const entry = await registerAgent(db, {
          address: body.address ?? "",
          description: body.description ?? "",
          wakeMode: body.wakeMode,
          ...(body.conversationId !== undefined ? { conversationId: body.conversationId } : {}),
          ...(body.wakeCooldownSec !== undefined ? { wakeCooldownSec: body.wakeCooldownSec } : {}),
        });
        return Response.json(entry);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Failed to register agent" }, { status: 500 });
      }
    }

    if (request.method === "POST" && url.pathname === "/api/bus/messages") {
      try {
        const db = requireBusDb(env);
        const body = (await request.json()) as {
          fromAddress?: string;
          toAddress?: string;
          threadId?: string;
          title?: string;
          body?: string;
          maxHops?: number;
          dependsOn?: string;
          dependsOnIds?: string[];
          contract?: TaskContract;
          sopTemplate?: SopTemplateName;
          createTask?: boolean;
          requiresReview?: boolean;
          wake?: boolean;
          repo?: string;
          branch?: string;
          prNumber?: number;
          commitSha?: string;
        };
        const posted = await postAgentMessage(db, {
          fromAddress: body.fromAddress ?? "human",
          toAddress: body.toAddress ?? "",
          threadId: body.threadId,
          title: body.title,
          body: body.body ?? "",
          maxHops: body.maxHops,
          dependsOn: body.dependsOn,
          dependsOnIds: body.dependsOnIds,
          contract: body.contract,
          sopTemplate: body.sopTemplate,
          createTask: body.createTask,
          requiresReview: body.requiresReview,
          wake: body.wake,
          repo: body.repo,
          branch: body.branch,
          prNumber: body.prNumber,
          commitSha: body.commitSha,
        }, env);
        const wake = await maybeSendBusWakePing(env, posted);
        if (env.LIVE_HUB) {
          const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName("global"));
          await stub.fetch("https://live-hub.internal/broadcast", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "agent_bus", ...posted }),
          });
        }
        return Response.json({ ...posted, wake });
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Failed to post agent message" }, { status: 500 });
      }
    }

    if (request.method === "GET" && url.pathname === "/api/bus/groups") {
      if (!env.COCKPIT_DB) {
        return Response.json({ groups: [], note: "COCKPIT_DB not configured" });
      }
      const status = url.searchParams.get("status") as AgentGroupStatus | null;
      const groups = await listAgentGroups(env.COCKPIT_DB, status ?? undefined);
      return Response.json({ groups });
    }

    if (request.method === "POST" && url.pathname === "/api/bus/groups") {
      try {
        const db = requireBusDb(env);
        const body = (await request.json()) as {
          id?: string;
          name?: string;
          goal?: string;
          coordinatorAddress?: string;
          members?: Array<string | { address: string; roleInGroup?: GroupMemberRole }>;
          maxHops?: number;
        };
        const group = await createAgentGroup(db, {
          id: body.id,
          name: body.name ?? "",
          goal: body.goal ?? "",
          coordinatorAddress: body.coordinatorAddress ?? "human",
          members: body.members ?? [],
          maxHops: body.maxHops,
        });
        return Response.json(group, { status: 201 });
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Failed to create agent group" }, { status: 500 });
      }
    }

    const groupMatch = url.pathname.match(/^\/api\/bus\/groups\/([a-z0-9_-]+)(?:\/(broadcast|members|artifacts))?$/i);
    if (groupMatch && groupMatch[1]) {
      const groupId = groupMatch[1];
      const subAction = groupMatch[2];
      try {
        const db = requireBusDb(env);
        if (request.method === "GET" && !subAction) {
          const waveId = url.searchParams.get("waveId") ?? undefined;
          const group = await getAgentGroup(db, groupId, waveId);
          if (!group) return Response.json({ error: "Group not found" }, { status: 404 });
          return Response.json(group);
        }
        if (request.method === "GET" && subAction === "artifacts") {
          const artifacts = await listGroupArtifacts(db, groupId);
          return Response.json({ artifacts });
        }
        if (request.method === "POST" && subAction === "artifacts") {
          const body = (await request.json()) as {
            key?: string;
            kind?: GroupArtifactKind;
            title?: string;
            uri?: string;
            summary?: string;
            pinnedBy?: string;
            expectedVersion?: number;
            ownerAddress?: string;
          };
          const artifact = await pinGroupArtifact(db, {
            groupId,
            key: body.key ?? "",
            kind: body.kind,
            title: body.title ?? "",
            uri: body.uri ?? "",
            summary: body.summary,
            pinnedBy: body.pinnedBy ?? "human",
            expectedVersion: body.expectedVersion,
            ownerAddress: body.ownerAddress,
          });
          return Response.json(artifact, { status: 201 });
        }
        if (request.method === "POST" && subAction === "members") {
          const body = (await request.json()) as {
            goal?: string;
            status?: AgentGroupStatus;
            maxHops?: number;
            addMembers?: Array<string | { address: string; roleInGroup?: GroupMemberRole }>;
            removeMembers?: string[];
          };
          const updated = await updateAgentGroup(db, { groupId, ...body });
          return Response.json(updated);
        }
        if (request.method === "POST" && subAction === "broadcast") {
          const body = (await request.json()) as {
            fromAddress?: string;
            body?: string;
            title?: string;
            waveId?: string;
            onWaveCompleteWake?: boolean;
            targetAddresses?: string[];
            createTasks?: boolean;
            requiresReview?: boolean;
            wake?: boolean;
            dependsOn?: string;
            dependsOnIds?: string[];
            contract?: TaskContract;
            sopTemplate?: SopTemplateName;
            repo?: string;
            branch?: string;
            prNumber?: number;
            commitSha?: string;
          };
          const result = await broadcastToAgentGroup(db, env, {
            groupId,
            fromAddress: body.fromAddress ?? "human",
            body: body.body ?? "",
            title: body.title,
            waveId: body.waveId,
            onWaveCompleteWake: body.onWaveCompleteWake,
            targetAddresses: body.targetAddresses,
            createTasks: body.createTasks,
            requiresReview: body.requiresReview,
            wake: body.wake,
            dependsOn: body.dependsOn,
            dependsOnIds: body.dependsOnIds,
            contract: body.contract,
            sopTemplate: body.sopTemplate,
            repo: body.repo,
            branch: body.branch,
            prNumber: body.prNumber,
            commitSha: body.commitSha,
          });
          return Response.json(result);
        }
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Agent group operation failed" }, { status: 500 });
      }
    }

    const waveMatch = url.pathname.match(/^\/api\/bus\/waves\/([a-z0-9._-]+)$/i);
    if (request.method === "GET" && waveMatch && waveMatch[1]) {
      try {
        const db = requireBusDb(env);
        const status = await getWaveStatus(db, waveMatch[1]);
        return Response.json(status);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Wave status lookup failed" }, { status: 500 });
      }
    }

    const waveRepingMatch = url.pathname.match(/^\/api\/bus\/waves\/([a-z0-9._-]+)\/reping$/i);
    if (request.method === "POST" && waveRepingMatch && waveRepingMatch[1]) {
      try {
        const db = requireBusDb(env);
        const body = (await request.json().catch(() => ({}))) as {
          onlyPending?: boolean;
          force?: boolean;
        };
        const result = await repingAgentWave(db, env, {
          waveId: waveRepingMatch[1],
          onlyPending: body.onlyPending,
          force: body.force,
        });
        return Response.json(result);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Wave re-ping failed" }, { status: 500 });
      }
    }

    const reviewMatch = url.pathname.match(/^\/api\/bus\/tasks\/([a-z0-9_-]+)\/review$/i);
    if (request.method === "POST" && reviewMatch && reviewMatch[1]) {
      try {
        const db = requireBusDb(env);
        const body = (await request.json()) as {
          reviewerAddress?: string;
          decision?: "approve" | "request_changes";
          verdict?: ReviewVerdict;
          notes?: string;
          riskNote?: string;
          discoveryTag?: ReviewDiscoveryTag;
          wake?: boolean;
          notifyAddresses?: string[];
        };
        const result = await reviewAgentTask(
          db,
          {
            taskId: reviewMatch[1],
            reviewerAddress: body.reviewerAddress ?? "human",
            decision: body.decision,
            verdict: body.verdict,
            notes: body.notes ?? "",
            riskNote: body.riskNote,
            discoveryTag: body.discoveryTag,
            wake: body.wake,
            notifyAddresses: body.notifyAddresses,
          },
          env,
        );
        return Response.json(result);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Task review operation failed" }, { status: 500 });
      }
    }

    const reviewPacketMatch = url.pathname.match(
      /^\/api\/bus\/tasks\/([a-z0-9_-]+)\/review-packet$/i,
    );
    if (request.method === "GET" && reviewPacketMatch && reviewPacketMatch[1]) {
      try {
        const db = requireBusDb(env);
        const packet = await getReviewPacket(db, reviewPacketMatch[1]);
        return Response.json(packet);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Review packet lookup failed" }, { status: 500 });
      }
    }

    if (request.method === "POST" && url.pathname === "/api/bus/wake") {
      try {
        const db = requireBusDb(env);
        const body = (await request.json()) as {
          toAddresses?: string[];
          threadId?: string;
          taskId?: string;
          fromAddress?: string;
          reason?: string;
          force?: boolean;
        };
        const result = await wakeAgentRoles(db, env, {
          toAddresses: body.toAddresses ?? [],
          threadId: body.threadId ?? "",
          taskId: body.taskId,
          fromAddress: body.fromAddress,
          reason: body.reason,
          force: body.force,
        });
        return Response.json(result);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Agent wake failed" }, { status: 500 });
      }
    }

    if (request.method === "POST" && url.pathname === "/api/bus/maintenance") {
      try {
        const db = requireBusDb(env);
        const result = await runAgentBusMaintenance(db, env);
        return Response.json(result);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Agent Bus maintenance failed" }, { status: 500 });
      }
    }

    if (request.method === "POST" && url.pathname === "/api/bus/nightly-sweep") {
      try {
        const db = requireBusDb(env);
        const body = (await request.json().catch(() => ({}))) as {
          repos?: string[];
          notify?: boolean;
          force?: boolean;
        };
        const result = await runNightlySweep(db, env, {
          trigger: "manual",
          repos: body.repos,
          notify: body.notify ?? false,
          force: body.force,
        });
        return Response.json(result);
      } catch (err) {
        if (err instanceof AgentBusError) {
          return Response.json({ error: err.message }, { status: err.status });
        }
        return Response.json({ error: "Nightly sweep failed" }, { status: 500 });
      }
    }

    if (request.method === "GET" && url.pathname === "/api/events") {
      if (!env.COCKPIT_DB) {
        return Response.json({ events: [], note: "COCKPIT_DB not configured yet" });
      }
      const rows = await env.COCKPIT_DB.prepare(
        "SELECT delivery_id, event_type, repo, action, summary, url, created_at FROM webhook_events ORDER BY id DESC LIMIT 30",
      ).all();
      return Response.json({ events: rows.results });
    }

    if (request.method === "POST" && url.pathname === "/api/push-subscribe") {
      if (!env.COCKPIT_DB) {
        return Response.json({ error: "COCKPIT_DB not configured yet" }, { status: 503 });
      }
      const body = (await request.json()) as {
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
      };
      if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
        return Response.json({ error: "Invalid push subscription payload" }, { status: 400 });
      }
      await env.COCKPIT_DB.prepare(
        "INSERT OR REPLACE INTO push_subscriptions (endpoint, p256dh, auth) VALUES (?, ?, ?)",
      )
        .bind(body.endpoint, body.keys.p256dh, body.keys.auth)
        .run();
      return Response.json({ ok: true });
    }

    if (url.pathname === "/api/live" && request.headers.get("Upgrade") === "websocket") {
      if (!env.LIVE_HUB) {
        return new Response("LIVE_HUB not configured", { status: 503 });
      }
      const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName("global"));
      return stub.fetch(request);
    }

    return Response.json({ error: "Not Found" }, { status: 404 });
  },
};

async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text();
  const signature = request.headers.get("X-Hub-Signature-256");
  const valid = await verifyGitHubWebhookSignature(rawBody, signature, env.GITHUB_WEBHOOK_SECRET);
  if (!valid) {
    return new Response("Invalid webhook signature", { status: 401 });
  }

  const deliveryId = request.headers.get("X-GitHub-Delivery") ?? crypto.randomUUID();
  const eventType = request.headers.get("X-GitHub-Event") ?? "unknown";
  const payload = JSON.parse(rawBody) as Record<string, unknown>;
  const event = normalizeGitHubWebhook(deliveryId, eventType, payload);

  if (env.COCKPIT_DB) {
    await env.COCKPIT_DB.prepare(
      "INSERT OR IGNORE INTO webhook_events (delivery_id, event_type, repo, action, summary, url) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(event.deliveryId, event.eventType, event.repo, event.action, event.summary, event.url)
      .run();

    if (event.prNumber && event.prTitle) {
      await env.COCKPIT_DB.prepare(
        "INSERT OR REPLACE INTO pr_states (repo, pr_number, title, state, head_ref, preview_url, updated_at) VALUES (?, ?, ?, ?, ?, COALESCE(?, (SELECT preview_url FROM pr_states WHERE repo = ? AND pr_number = ?)), datetime('now'))",
      )
        .bind(
          event.repo,
          event.prNumber,
          event.prTitle,
          event.prState ?? "open",
          event.headRef ?? "",
          event.previewUrl ?? null,
          event.repo,
          event.prNumber,
        )
        .run();
    }
  }

  if (env.LIVE_HUB) {
    const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName("global"));
    await stub.fetch("https://live-hub.internal/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
  }

  if (env.NTFY_TOPIC) {
    const ntfy = buildNtfyRequest(env.NTFY_TOPIC, event);
    await fetch(ntfy.url, {
      method: "POST",
      headers: ntfy.headers,
      body: ntfy.body,
    });
  }

  return Response.json({ ok: true, deliveryId: event.deliveryId, summary: event.summary });
}

const MCP_API_HANDLER = createStatelessMcpApiHandler();
const DEFAULT_HANDLER = createDefaultHandler();

const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
};

function isMcpOrDiscoveryPath(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/.well-known/");
}

function withMcpCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(MCP_CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/webhooks/github") {
      return handleGitHubWebhook(request, env);
    }

    if (request.method === "OPTIONS" && isMcpOrDiscoveryPath(url.pathname)) {
      return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
    }

    // RFC 9728 path-specific Protected Resource Metadata for clients probing /mcp.
    if (
      request.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp/")
    ) {
      return withMcpCors(
        Response.json({
          resource: url.origin,
          authorization_servers: [url.origin],
          bearer_methods_supported: ["header"],
          resource_name: "PocketCursor Cockpit",
        }),
      );
    }

    // A2A (Agent-to-Agent) public read-only discovery cards.
    if (request.method === "GET" && url.pathname === "/.well-known/agent.json") {
      const entries = env.COCKPIT_DB ? await listAgentDirectory(env.COCKPIT_DB) : [];
      return withMcpCors(Response.json(buildA2aAgentCard(url.origin, entries)));
    }

    const a2aRoleMatch = url.pathname.match(/^\/\.well-known\/agents\/([a-z0-9_-]+)\.json$/i);
    if (request.method === "GET" && a2aRoleMatch && a2aRoleMatch[1]) {
      if (!env.COCKPIT_DB) {
        return withMcpCors(Response.json({ error: "Agent directory not configured" }, { status: 404 }));
      }
      const targetAddr = a2aRoleMatch[1].toLowerCase();
      const entries = await listAgentDirectory(env.COCKPIT_DB);
      const entry = entries.find((e) => e.address.toLowerCase() === targetAddr);
      if (!entry) {
        return withMcpCors(
          Response.json({ error: `Agent '${targetAddr}' not found` }, { status: 404 }),
        );
      }
      return withMcpCors(Response.json(buildRoleA2aAgentCard(url.origin, entry)));
    }

    // Browser PWA auth endpoints (/auth/login, /auth/me, /auth/logout).
    if (url.pathname.startsWith("/auth/") && DEFAULT_HANDLER.fetch) {
      return DEFAULT_HANDLER.fetch(request as Request<unknown, IncomingRequestCfProperties>, env, ctx);
    }

    // Allow authenticated PWA browser sessions (signed HttpOnly cookie) to access /api/* directly
    // without requiring an MCP OAuth Bearer token.
    if (url.pathname.startsWith("/api/") && !request.headers.get("Authorization")) {
      const browserProps = await authenticateBrowserSession(request, env);
      if (browserProps) {
        const authedCtx = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
          props: browserProps,
        }) as ExecutionContext & { props: AuthProps };
        return REST_API_HANDLER.fetch(request as Request<unknown, IncomingRequestCfProperties>, env, authedCtx);
      }
    }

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
        resource: url.origin,
        resource_name: "PocketCursor Cockpit",
      },
      refreshTokenTTL: undefined,
      refreshTokenIdleTTL: 60 * 60 * 24 * 30,
    });
    const response = await provider.fetch(request, env, ctx);
    return isMcpOrDiscoveryPath(url.pathname) ? withMcpCors(response) : response;
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.COCKPIT_DB) return;
    const db = env.COCKPIT_DB;
    const nowMs = Date.now();
    ctx.waitUntil(
      (async () => {
        const maintenance = await runAgentBusMaintenance(db, env, undefined, nowMs);
        if (isNightlySweepWindow(nowMs)) {
          await runNightlySweep(db, env, {
            trigger: "cron",
            notify: true,
            precomputedMaintenance: maintenance,
            nowMs,
          });
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
