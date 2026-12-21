import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import {
  GcpGuardError,
  assertGcpRequestAllowed,
  createGcpServiceAccountJwt,
  gcpApiRequest,
  getGcpConfigStatus,
} from "../src/gcp";

const TEST_PKCS8_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

function createTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    OAUTH_KV: {} as KVNamespace,
    OAUTH_PROVIDER: {} as Env["OAUTH_PROVIDER"],
    GITHUB_APP_ID: "123",
    GITHUB_APP_CLIENT_ID: "cid",
    GITHUB_APP_CLIENT_SECRET: "csec",
    GITHUB_APP_PRIVATE_KEY: TEST_PKCS8_KEY,
    COOKIE_ENCRYPTION_KEY: "0".repeat(64),
    GCP_PROJECT_ID: "my-gcp-project",
    GCP_CLIENT_EMAIL: "pocketcursor@my-gcp-project.iam.gserviceaccount.com",
    GCP_PRIVATE_KEY: TEST_PKCS8_KEY,
    ...overrides,
  };
}

describe("GCP Guarded-Mode firewall", () => {
  it("blocks ALL Google Cloud requests when Full Agentic Mode is ON", () => {
    expect(() =>
      assertGcpRequestAllowed("full", "https://run.googleapis.com/v2/projects/p/locations/-/services", "GET"),
    ).toThrow(GcpGuardError);

    const status = getGcpConfigStatus(createTestEnv(), "full");
    expect(status.allowed).toBe(false);
    expect(status.guardedModeActive).toBe(false);
  });

  it("allows standard GCP APIs with GET/POST/PUT/PATCH/DELETE in Guarded Mode", () => {
    const allowedUrls = [
      ["GET", "https://cloudresourcemanager.googleapis.com/v3/projects:search"],
      ["POST", "https://serviceusage.googleapis.com/v1/projects/p/services/run.googleapis.com:enable"],
      ["POST", "https://logging.googleapis.com/v2/entries:list"],
      ["POST", "https://run.googleapis.com/v2/projects/p/locations/us-central1/services"],
      ["DELETE", "https://run.googleapis.com/v2/projects/p/locations/us-central1/services/demo"],
      ["GET", "https://storage.googleapis.com/storage/v1/b?project=p"],
      ["PATCH", "https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents/items/1"],
      ["POST", "https://cloudbuild.googleapis.com/v1/projects/p/builds"],
      ["POST", "https://cloudfunctions.googleapis.com/v2/projects/p/locations/us-central1/functions"],
    ] as const;

    for (const [method, url] of allowedUrls) {
      expect(() => assertGcpRequestAllowed("guarded", url, method), `${method} ${url}`).not.toThrow();
    }
  });

  it("permanently blocks IAM, Billing, and non-googleapis hosts even in Guarded Mode", () => {
    const blockedUrls = [
      "https://cloudbilling.googleapis.com/v1/billingAccounts",
      "https://billingbudgets.googleapis.com/v1/billingAccounts/123/budgets",
      "https://iam.googleapis.com/v1/projects/p/serviceAccounts",
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/a:generateAccessToken",
      "https://cloudresourcemanager.googleapis.com/v3/projects/p:setIamPolicy",
      "https://storage.googleapis.com/storage/v1/b/my-bucket/iam",
      "https://cloudresourcemanager.googleapis.com/v1/projects/p/billingInfo",
      "https://example.com/v1/projects",
      "http://run.googleapis.com/v2/projects/p/locations/-/services",
    ];

    for (const url of blockedUrls) {
      expect(() => assertGcpRequestAllowed("guarded", url, "POST"), `expected blocked: ${url}`).toThrow(
        GcpGuardError,
      );
    }
  });

  it("mints a valid RS256 Service Account JWT and executes a guarded GCP API request", async () => {
    const jwt = await createGcpServiceAccountJwt(
      "pocketcursor@my-gcp-project.iam.gserviceaccount.com",
      TEST_PKCS8_KEY,
      1_700_000_000,
    );
    expect(jwt.split(".")).toHaveLength(3);

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29.mock-token", expires_in: 3600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ services: [{ name: "projects/p/locations/us/services/api" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await gcpApiRequest(
      createTestEnv(),
      "guarded",
      {
        method: "GET",
        url: "https://run.googleapis.com/v2/projects/my-gcp-project/locations/-/services",
      },
      mockFetch as unknown as typeof fetch,
    );

    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("reports unconfigured status cleanly when GCP secrets are missing", () => {
    const status = getGcpConfigStatus(
      createTestEnv({ GCP_PROJECT_ID: undefined, GCP_CLIENT_EMAIL: undefined, GCP_PRIVATE_KEY: undefined }),
      "guarded",
    );
    expect(status.configured).toBe(false);
    expect(status.guardedModeActive).toBe(true);
    expect(status.allowed).toBe(false);
  });
});
