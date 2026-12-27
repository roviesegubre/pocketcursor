import { describe, expect, it } from "vitest";
import {
  createBrowserSessionToken,
  getBrowserSessionCookie,
  isLoginAllowed,
  verifyBrowserSessionToken,
} from "../src/auth";

describe("browser session auth", () => {
  it("signs and verifies valid session tokens and rejects tampered or expired tokens", async () => {
    const secret = "test-cookie-secret-32-chars-minimum";
    const token = await createBrowserSessionToken(
      { login: "roviesegubre", githubUserId: 12345, name: "John" },
      secret,
      3600,
    );

    const verified = await verifyBrowserSessionToken(token, secret);
    expect(verified).toEqual({ login: "roviesegubre", githubUserId: 12345, name: "John" });

    // Tampered token rejected
    const tampered = `${token.slice(0, -3)}xxx`;
    expect(await verifyBrowserSessionToken(tampered, secret)).toBeNull();

    // Wrong secret rejected
    expect(await verifyBrowserSessionToken(token, "wrong-secret")).toBeNull();

    // Expired token rejected
    const expired = await createBrowserSessionToken(
      { login: "roviesegubre", githubUserId: 12345 },
      secret,
      -10,
    );
    expect(await verifyBrowserSessionToken(expired, secret)).toBeNull();

    // Cookie parsing
    const req = new Request("https://example.com/api/settings/mode", {
      headers: { Cookie: `other=1; pc_session=${encodeURIComponent(token)}` },
    });
    expect(getBrowserSessionCookie(req)).toBe(token);
    expect(isLoginAllowed("roviesegubre", "roviesegubre")).toBe(true);
    expect(isLoginAllowed("stranger", "roviesegubre")).toBe(false);
  });
});
