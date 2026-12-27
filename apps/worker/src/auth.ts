import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import type { AuthProps, Env } from "./env";

const STATE_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const SESSION_COOKIE_NAME = "pc_session";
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

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function createBrowserSessionToken(
  props: AuthProps,
  secret: string,
  ttlSeconds = SESSION_TTL_SECONDS,
): Promise<string> {
  const payload = {
    login: props.login,
    githubUserId: props.githubUserId,
    ...(props.name ? { name: props.name } : {}),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sig));
  return `${payloadB64}.${sigB64}`;
}

export async function verifyBrowserSessionToken(
  token: string,
  secret: string,
): Promise<AuthProps | null> {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  try {
    const [payloadB64, sigB64] = parts;
    const key = await importHmacKey(secret);
    const sigBytes = fromBase64Url(sigB64);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes as BufferSource,
      new TextEncoder().encode(payloadB64),
    );
    if (!valid) return null;

    const decoded = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as {
      login?: string;
      githubUserId?: number;
      name?: string;
      exp?: number;
    };
    if (
      !decoded.login ||
      typeof decoded.githubUserId !== "number" ||
      typeof decoded.exp !== "number" ||
      decoded.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return {
      login: decoded.login,
      githubUserId: decoded.githubUserId,
      ...(decoded.name ? { name: decoded.name } : {}),
    };
  } catch {
    return null;
  }
}

export function getBrowserSessionCookie(request: Request): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === SESSION_COOKIE_NAME) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export async function authenticateBrowserSession(
  request: Request,
  env: Env,
): Promise<AuthProps | null> {
  if (!env.COOKIE_ENCRYPTION_KEY) return null;
  const token = getBrowserSessionCookie(request);
  if (!token) return null;
  const props = await verifyBrowserSessionToken(token, env.COOKIE_ENCRYPTION_KEY);
  if (!props) return null;
  if (!isLoginAllowed(props.login, env.ALLOWED_GITHUB_LOGINS)) {
    return null;
  }
  return props;
}

function buildSessionCookieHeader(token: string, isSecure: boolean): string {
  return [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SECONDS}`,
    ...(isSecure ? ["Secure"] : []),
  ].join("; ");
}

function buildClearSessionCookieHeader(isSecure: boolean): string {
  return [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    ...(isSecure ? ["Secure"] : []),
  ].join("; ");
}

export function createDefaultHandler(): ExportedHandler<Env> {
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const isSecure = url.protocol === "https:";

      if (url.pathname === "/" || url.pathname === "/health") {
        return Response.json({
          service: "pocketcursor-cockpit",
          slice: 1,
          status: "ok",
          mcpEndpoint: "/mcp",
        });
      }

      if (url.pathname === "/auth/me") {
        const session = await authenticateBrowserSession(request, env);
        if (!session) {
          return Response.json({ authenticated: false }, { status: 200 });
        }
        return Response.json({
          authenticated: true,
          login: session.login,
          ...(session.name ? { name: session.name } : {}),
        });
      }

      if (url.pathname === "/auth/logout" && request.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Set-Cookie": buildClearSessionCookieHeader(isSecure),
          },
        });
      }

      if (url.pathname === "/auth/login") {
        const state = crypto.randomUUID();
        await env.OAUTH_KV.put(`browser_state:${state}`, JSON.stringify({ createdAt: Date.now() }), {
          expirationTtl: STATE_TTL_SECONDS,
        });

        const githubAuthorizeUrl = new URL("https://github.com/login/oauth/authorize");
        githubAuthorizeUrl.searchParams.set("client_id", env.GITHUB_APP_CLIENT_ID);
        githubAuthorizeUrl.searchParams.set("redirect_uri", `${url.origin}/callback`);
        githubAuthorizeUrl.searchParams.set("state", state);
        return Response.redirect(githubAuthorizeUrl.toString(), 302);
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

        const browserState = await env.OAUTH_KV.get(`browser_state:${state}`);
        const oauthStored = browserState ? null : await env.OAUTH_KV.get(`oauth_state:${state}`);
        if (!browserState && !oauthStored) {
          return new Response("OAuth state expired or invalid.", { status: 400 });
        }
        if (browserState) {
          await env.OAUTH_KV.delete(`browser_state:${state}`);
        } else {
          await env.OAUTH_KV.delete(`oauth_state:${state}`);
        }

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

        if (browserState) {
          const sessionToken = await createBrowserSessionToken(props, env.COOKIE_ENCRYPTION_KEY);
          return new Response(null, {
            status: 302,
            headers: {
              Location: `${url.origin}/`,
              "Set-Cookie": buildSessionCookieHeader(sessionToken, isSecure),
            },
          });
        }

        const oauthReqInfo = JSON.parse(oauthStored!) as AuthRequest;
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
