import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { AuthProps, Env } from "./env";

const STATE_TTL_SECONDS = 600;
const USER_AGENT = "PocketCursor-Worker/0.1";

export function parseAllowedLogins(raw: string | undefined): Set<string> {
  if (!raw) {
    return new Set();
  }
  const logins = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return new Set(logins);
}

/**
 * Fail-closed GitHub login allowlist check.
 * Denies access if ALLOWED_GITHUB_LOGINS is unset, empty, or does not contain `login`.
 */
export function isLoginAllowed(login: string, allowedRaw: string | undefined): boolean {
  const allowed = parseAllowedLogins(allowedRaw);
  if (allowed.size === 0) {
    return false;
  }
  return allowed.has(login.trim().toLowerCase());
}

export function createDefaultHandler(): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);

      if (url.pathname === "/" || url.pathname === "/health") {
        return Response.json({
          service: "pocketcursor-cockpit",
          slice: 1,
          status: "ok",
          mcpEndpoint: "/mcp",
        });
      }

      if (url.pathname === "/authorize") {
        const oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);
        if (!oauthReqInfo.clientId) {
          return new Response("Missing OAuth client_id.", { status: 400 });
        }

        const state = crypto.randomUUID();
        await env.OAUTH_KV.put(`oauth_state:${state}`, JSON.stringify(oauthReqInfo), {
          expirationTtl: STATE_TTL_SECONDS,
        });

        const githubAuthorizeUrl = new URL("https://github.com/login/oauth/authorize");
        githubAuthorizeUrl.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
        githubAuthorizeUrl.searchParams.set("redirect_uri", `${url.origin}/callback`);
        githubAuthorizeUrl.searchParams.set("state", state);
        return Response.redirect(githubAuthorizeUrl.toString(), 302);
      }

      if (url.pathname === "/callback") {
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        if (!code || !state) {
          return new Response("Missing code or state parameter.", { status: 400 });
        }

        const stored = await env.OAUTH_KV.get(`oauth_state:${state}`);
        if (!stored) {
          return new Response("OAuth state expired or invalid.", { status: 400 });
        }
        await env.OAUTH_KV.delete(`oauth_state:${state}`);
        const oauthReqInfo = JSON.parse(stored) as AuthRequest;

        const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify({
            client_id: env.GITHUB_APP_CLIENT_ID,
            client_secret: env.GITHUB_APP_CLIENT_SECRET,
            code,
            redirect_uri: `${url.origin}/callback`,
          }),
        });
        if (!tokenRes.ok) {
          return new Response("GitHub OAuth token exchange failed.", { status: 502 });
        }
        const tokenData = (await tokenRes.json()) as { access_token?: string };
        if (!tokenData.access_token) {
          return new Response("GitHub OAuth response missing access_token.", { status: 502 });
        }

        const userRes = await fetch("https://api.github.com/user", {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${tokenData.access_token}`,
            "User-Agent": USER_AGENT,
          },
        });
        if (!userRes.ok) {
          return new Response("Failed to fetch authenticated GitHub user.", { status: 502 });
        }
        const user = (await userRes.json()) as { id: number; login: string; name?: string | null };

        if (!isLoginAllowed(user.login, env.ALLOWED_GITHUB_LOGINS)) {
          return new Response(`Forbidden: GitHub user '${user.login}' is not in ALLOWED_GITHUB_LOGINS.`, {
            status: 403,
          });
        }

        const props: AuthProps = {
          login: user.login,
          githubUserId: user.id,
          ...(user.name ? { name: user.name } : {}),
        };

        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: oauthReqInfo,
          userId: String(user.id),
          metadata: { label: user.login },
          scope: oauthReqInfo.scope,
          props,
        });
        return Response.redirect(redirectTo, 302);
      }

      return new Response("Not Found", { status: 404 });
    },
  };
}
