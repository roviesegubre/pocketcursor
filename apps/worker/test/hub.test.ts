import { describe, expect, it } from "vitest";
import {
  buildNtfyRequest,
  extractPreviewUrl,
  normalizeGitHubWebhook,
  verifyGitHubWebhookSignature,
} from "../src/hub-logic";

async function signPayload(payload: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
  const hex = Array.from(sig)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

describe("GitHub webhook HMAC-SHA256 verification", () => {
  it("accepts a valid signature and rejects tampered or missing headers", async () => {
    const body = JSON.stringify({ action: "opened" });
    const secret = "test-webhook-secret";
    const validSig = await signPayload(body, secret);

    expect(await verifyGitHubWebhookSignature(body, validSig, secret)).toBe(true);
    expect(await verifyGitHubWebhookSignature(body, "sha256=deadbeef", secret)).toBe(false);
    expect(await verifyGitHubWebhookSignature(body, null, secret)).toBe(false);
    expect(await verifyGitHubWebhookSignature(body, validSig, undefined)).toBe(false);
    expect(await verifyGitHubWebhookSignature('{"action":"closed"}', validSig, secret)).toBe(false);
  });
});

describe("webhook normalization and ntfy payload builder", () => {
  it("normalizes pull_request, check_run, and preview comment events", () => {
    const prEvent = normalizeGitHubWebhook("d1", "pull_request", {
      action: "opened",
      repository: { full_name: "roviesegubre/pocketcursor" },
      pull_request: {
        number: 3,
        title: "Slice 3 hub",
        state: "open",
        html_url: "https://github.com/roviesegubre/pocketcursor/pull/3",
        head: { ref: "feat/slice-3-hub" },
      },
    });
    expect(prEvent.summary).toBe("PR #3 opened: Slice 3 hub");
    expect(prEvent.prNumber).toBe(3);

    const preview = extractPreviewUrl("Deployed to https://pr-3-pocketcursor.rovie.workers.dev!");
    expect(preview).toBe("https://pr-3-pocketcursor.rovie.workers.dev");

    const commentEvent = normalizeGitHubWebhook("d2", "issue_comment", {
      action: "created",
      repository: { full_name: "roviesegubre/pocketcursor" },
      issue: { number: 3 },
      comment: { body: "Preview: https://pr-3-pocketcursor.rovie.workers.dev" },
    });
    expect(commentEvent.previewUrl).toBe("https://pr-3-pocketcursor.rovie.workers.dev");

    const ntfy = buildNtfyRequest("my-private-topic", prEvent);
    expect(ntfy.url).toBe("https://ntfy.sh/my-private-topic");
    expect(ntfy.headers.Click).toBe(prEvent.url);
    expect(ntfy.body).toBe(prEvent.summary);
  });
});
