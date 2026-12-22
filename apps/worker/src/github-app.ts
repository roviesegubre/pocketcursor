import type { Env } from "./env";

const GITHUB_API_BASE = "https://api.github.com";
const USER_AGENT = "PocketCursor-Worker/0.1";

export interface ScopedInstallationToken {
  token: string;
  expiresAt: string;
  repository: string;
  permissions: Record<string, string>;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function pemToPkcs8Bytes(pem: string): Uint8Array<ArrayBuffer> {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  if (normalized.includes("BEGIN RSA PRIVATE KEY")) {
    throw new Error(
      "PKCS#1 private keys (BEGIN RSA PRIVATE KEY) are not supported by WebCrypto. Convert to PKCS#8 with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in app.pem -out app.pkcs8.pem",
    );
  }
  if (!normalized.includes("BEGIN PRIVATE KEY") || !normalized.includes("END PRIVATE KEY")) {
    throw new Error("Invalid GITHUB_APP_PRIVATE_KEY: expected PKCS#8 PEM (BEGIN PRIVATE KEY).");
  }
  const base64Body = normalized
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(base64Body);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function createGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!appId.trim()) {
    throw new Error("GITHUB_APP_ID is required.");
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
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: appId.trim(),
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

async function resolveRepoInstallationId(
  jwt: string,
  owner: string,
  repo: string,
  fetchImpl: typeof fetch,
): Promise<number> {
  const res = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to resolve GitHub App installation for ${owner}/${repo} (${res.status}): ${body}`);
  }
  const data = (await res.json()) as { id?: number };
  if (typeof data.id !== "number") {
    throw new Error(`GitHub App installation response missing numeric id for ${owner}/${repo}.`);
  }
  return data.id;
}

async function mintInstallationToken(
  env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY">,
  owner: string,
  repo: string,
  permissions: Record<string, string>,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<ScopedInstallationToken> {
  const jwt = await createGitHubAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  const installationId = await resolveRepoInstallationId(jwt, owner, repo, fetchImpl);

  const res = await fetchImpl(
    `${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        repositories: [repo],
        permissions,
      }),
    },
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Failed to mint installation token for ${owner}/${repo} (${res.status}): ${body}`);
  }
  const data = (await res.json()) as {
    token?: string;
    expires_at?: string;
    permissions?: Record<string, string>;
  };
  if (!data.token || !data.expires_at) {
    throw new Error("GitHub installation token response missing token or expires_at.");
  }
  return {
    token: data.token,
    expiresAt: data.expires_at,
    repository: `${owner}/${repo}`,
    permissions: data.permissions ?? permissions,
  };
}

/**
 * Mints a 1-hour, single-repository, strictly READ-ONLY installation token
 * safe for ephemeral Gemini Task VM hydration.
 */
export async function mintReadOnlyRepoToken(
  env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY">,
  owner: string,
  repo: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<ScopedInstallationToken> {
  return mintInstallationToken(
    env,
    owner,
    repo,
    {
      contents: "read",
      metadata: "read",
      pull_requests: "read",
      issues: "read",
      actions: "read",
    },
    fetchImpl,
  );
}

/**
 * Mints a 1-hour, single-repository WRITE token kept strictly inside Worker memory
 * for the RepoPatch guardrail. Explicitly omits `workflows` and `administration`.
 */
export async function mintGuardedWriteToken(
  env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY">,
  owner: string,
  repo: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<ScopedInstallationToken> {
  return mintInstallationToken(
    env,
    owner,
    repo,
    {
      contents: "write",
      pull_requests: "write",
      metadata: "read",
    },
    fetchImpl,
  );
}
