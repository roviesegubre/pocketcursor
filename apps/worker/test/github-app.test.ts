import { describe, expect, it, vi } from "vitest";
import { createGitHubAppJwt, mintReadOnlyRepoToken, pemToPkcs8Bytes } from "../src/github-app";

function derToPem(der: ArrayBuffer, label: string): string {
  const bytes = new Uint8Array(der);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  const b64 = btoa(binary).match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----`;
}

function base64UrlToUint8Array(segment: string): Uint8Array<ArrayBuffer> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (segment.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

describe("GitHub App WebCrypto RS256 JWT & read-only token brokering", () => {
  it("rejects PKCS#1 RSA keys with clear conversion instructions", () => {
    const pkcs1 = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
    expect(() => pemToPkcs8Bytes(pkcs1)).toThrow(/PKCS#1/i);
  });

  it("signs a verifiable RS256 JWT and mints a single-repo read-only installation token", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;

    const pkcs8Der = (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer;
    const pkcs8Pem = derToPem(pkcs8Der, "PRIVATE KEY");

    const now = 1_766_000_000;
    const jwt = await createGitHubAppJwt("123456", pkcs8Pem, now);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);

    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(headerB64))) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(payloadB64))) as {
      iss: string;
      iat: number;
      exp: number;
    };

    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iss: "123456", iat: now - 60, exp: now + 540 });

    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keyPair.publicKey,
      base64UrlToUint8Array(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
    expect(verified).toBe(true);

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/roviesegubre/pocketcursor/installation")) {
        return Response.json({ id: 998877 });
      }
      if (url.endsWith("/app/installations/998877/access_tokens")) {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          repositories: string[];
          permissions: Record<string, string>;
        };
        expect(body.repositories).toEqual(["pocketcursor"]);
        expect(body.permissions).toEqual({
          contents: "read",
          metadata: "read",
          pull_requests: "read",
          issues: "read",
          actions: "read",
        });
        expect(body.permissions.workflows).toBeUndefined();
        expect(body.permissions.administration).toBeUndefined();
        return Response.json({
          token: "ghs_ephemeral_readonly_test_token",
          expires_at: "2026-12-21T05:00:00Z",
          permissions: body.permissions,
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const minted = await mintReadOnlyRepoToken(
      { GITHUB_APP_ID: "123456", GITHUB_APP_PRIVATE_KEY: pkcs8Pem },
      "roviesegubre",
      "pocketcursor",
      mockFetch as unknown as typeof fetch,
    );

    expect(minted.repository).toBe("roviesegubre/pocketcursor");
    expect(minted.token).toBe("ghs_ephemeral_readonly_test_token");
    expect(minted.permissions.contents).toBe("read");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
