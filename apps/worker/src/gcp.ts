import type { AgentMode } from "./agent-mode";
import type { Env } from "./env";
import { pemToPkcs8Bytes } from "./github-app";

const GCP_TOKEN_URI = "https://oauth2.googleapis.com/token";
const GCP_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const USER_AGENT = "PocketCursor-Worker/0.2";

export type GcpHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const ALLOWED_METHODS = new Set<string>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

const BLOCKED_GCP_HOSTS = new Set<string>([
  "cloudbilling.googleapis.com",
  "billingbudgets.googleapis.com",
  "iam.googleapis.com",
  "iamcredentials.googleapis.com",
  "cloudidentity.googleapis.com",
  "orgpolicy.googleapis.com",
  "accesscontextmanager.googleapis.com",
]);

const BLOCKED_PATH_PATTERNS: RegExp[] = [
  /:setiampolicy$/i,
  /:setiampolicy[/?]/i,
  /\/billinginfo(\/|$|\?)/i,
  /:updatebillinginfo(\/|$|\?)/i,
  /\/serviceaccounts(\/|$|\?)/i,
  /\/roles(\/|$|\?)/i,
  /\/iam(\/|$|\?)/i,
];

export class GcpGuardError extends Error {
  readonly status: number;

  constructor(message: string, status = 403) {
    super(message);
    this.name = "GcpGuardError";
    this.status = status;
  }
}

export interface GcpConfigStatus {
  configured: boolean;
  projectId: string | null;
  clientEmail: string | null;
  guardedModeActive: boolean;
  allowed: boolean;
  reason?: string;
}

export interface GcpApiRequestOptions {
  method?: GcpHttpMethod;
  url: string;
  body?: unknown;
}

export interface GcpApiResponse {
  status: number;
  ok: boolean;
  url: string;
  data: unknown;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function getGcpConfigStatus(env: Env, mode: AgentMode): GcpConfigStatus {
  const projectId = env.GCP_PROJECT_ID?.trim() || null;
  const clientEmail = env.GCP_CLIENT_EMAIL?.trim() || null;
  const hasKey = Boolean(env.GCP_PRIVATE_KEY?.trim());
  const configured = Boolean(projectId && clientEmail && hasKey);
  const guardedModeActive = mode === "guarded";

  if (!guardedModeActive) {
    return {
      configured,
      projectId,
      clientEmail,
      guardedModeActive,
      allowed: false,
      reason: "Google Cloud access is locked while Full Agentic Mode is ON. Switch to Guarded Mode to use GCP.",
    };
  }
  if (!configured) {
    return {
      configured,
      projectId,
      clientEmail,
      guardedModeActive,
      allowed: false,
      reason:
        "GCP secrets not configured yet. Set GCP_PROJECT_ID, GCP_CLIENT_EMAIL, and GCP_PRIVATE_KEY as Cloudflare Worker Secrets.",
    };
  }
  return {
    configured,
    projectId,
    clientEmail,
    guardedModeActive,
    allowed: true,
  };
}

export function assertGcpRequestAllowed(mode: AgentMode, rawUrl: string, method = "GET"): URL {
  if (mode !== "guarded") {
    throw new GcpGuardError(
      "Google Cloud access is only allowed in Guarded Mode. Turn Full Agentic Mode OFF to use Google Cloud tools.",
      403,
    );
  }

  const normalizedMethod = method.toUpperCase();
  if (!ALLOWED_METHODS.has(normalizedMethod)) {
    throw new GcpGuardError(`HTTP method '${method}' is not allowed for Google Cloud API requests.`, 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new GcpGuardError(`Invalid Google Cloud URL: ${rawUrl}`, 400);
  }

  if (parsed.protocol !== "https:") {
    throw new GcpGuardError("Only HTTPS Google Cloud API URLs are permitted.", 403);
  }

  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".googleapis.com") || host === ".googleapis.com") {
    throw new GcpGuardError(`Host '${host}' is not an allowed *.googleapis.com endpoint.`, 403);
  }

  if (BLOCKED_GCP_HOSTS.has(host)) {
    throw new GcpGuardError(
      `Access to IAM/Billing Google Cloud host '${host}' is permanently blocked for safety.`,
      403,
    );
  }

  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
  for (const pattern of BLOCKED_PATH_PATTERNS) {
    if (pattern.test(pathAndQuery)) {
      throw new GcpGuardError(
        `Access to IAM or Billing endpoint '${parsed.pathname}' is permanently blocked for safety.`,
        403,
      );
    }
  }

  return parsed;
}

export async function createGcpServiceAccountJwt(
  clientEmail: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const email = clientEmail.trim();
  if (!email) {
    throw new GcpGuardError("GCP_CLIENT_EMAIL is required.", 503);
  }
  const pkcs8Bytes = pemToPkcs8Bytes(privateKeyPem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: email,
      sub: email,
      scope: GCP_SCOPE,
      aud: GCP_TOKEN_URI,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function mintGcpAccessToken(
  env: Env,
  mode: AgentMode,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<{ accessToken: string; expiresIn: number }> {
  const status = getGcpConfigStatus(env, mode);
  if (!status.guardedModeActive) {
    throw new GcpGuardError(status.reason ?? "Google Cloud access requires Guarded Mode.", 403);
  }
  if (!status.configured || !env.GCP_CLIENT_EMAIL || !env.GCP_PRIVATE_KEY) {
    throw new GcpGuardError(status.reason ?? "Google Cloud secrets are not configured.", 503);
  }

  const assertion = await createGcpServiceAccountJwt(env.GCP_CLIENT_EMAIL, env.GCP_PRIVATE_KEY);
  const formBody = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });

  const res = await fetchImpl(GCP_TOKEN_URI, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: formBody.toString(),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new GcpGuardError(`Google OAuth2 token exchange failed (${res.status}): ${errText}`, 502);
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new GcpGuardError("Google OAuth2 token response missing access_token.", 502);
  }
  return {
    accessToken: data.access_token,
    expiresIn: data.expires_in ?? 3600,
  };
}

export async function gcpApiRequest(
  env: Env,
  mode: AgentMode,
  options: GcpApiRequestOptions,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<GcpApiResponse> {
  const method = (options.method ?? "GET").toUpperCase() as GcpHttpMethod;
  const parsedUrl = assertGcpRequestAllowed(mode, options.url, method);
  const { accessToken } = await mintGcpAccessToken(env, mode, fetchImpl);

  const hasBody = options.body !== undefined && method !== "GET";
  const res = await fetchImpl(parsedUrl.toString(), {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
  });

  const text = await res.text();
  let data: unknown = text;
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = text;
    }
  }

  return {
    status: res.status,
    ok: res.ok,
    url: parsedUrl.toString(),
    data,
  };
}

export function resolveGcpProjectId(env: Env, overrideProjectId?: string): string {
  const project = overrideProjectId?.trim() || env.GCP_PROJECT_ID?.trim();
  if (!project) {
    throw new GcpGuardError("GCP_PROJECT_ID is not configured and no projectId was provided.", 400);
  }
  return project;
}
