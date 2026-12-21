export interface NormalizedWebhookEvent {
  deliveryId: string;
  eventType: string;
  repo: string;
  action: string | null;
  summary: string;
  url: string | null;
  prNumber?: number;
  prTitle?: string;
  prState?: string;
  headRef?: string;
  previewUrl?: string | null;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  const clean = hex.trim().toLowerCase();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    return null;
  }
  const bytes = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < clean.length; i += 2) {
    bytes[i / 2] = parseInt(clean.slice(i, i + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Verifies GitHub's `X-Hub-Signature-256` HMAC-SHA256 header using WebCrypto.
 */
export async function verifyGitHubWebhookSignature(
  payload: string,
  signatureHeader: string | null,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expectedBytes = hexToBytes(signatureHeader.slice("sha256=".length));
  if (!expectedBytes) {
    return false;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  return constantTimeEqual(signed, expectedBytes);
}

export function extractPreviewUrl(text: string | undefined): string | null {
  if (!text) {
    return null;
  }
  const match = text.match(/https:\/\/[a-z0-9.-]+\.workers\.dev\b/i);
  return match ? match[0] : null;
}

export function normalizeGitHubWebhook(
  deliveryId: string,
  eventType: string,
  payload: Record<string, unknown>,
): NormalizedWebhookEvent {
  const repository = payload.repository as { full_name?: string } | undefined;
  const repo = repository?.full_name ?? "unknown/unknown";
  const action = typeof payload.action === "string" ? payload.action : null;

  if (eventType === "pull_request") {
    const pr = payload.pull_request as
      | { number?: number; title?: string; state?: string; html_url?: string; head?: { ref?: string } }
      | undefined;
    const prNumber = typeof pr?.number === "number" ? pr.number : undefined;
    const prTitle = pr?.title ?? "Untitled PR";
    return {
      deliveryId,
      eventType,
      repo,
      action,
      summary: `PR #${prNumber ?? "?"} ${action ?? "updated"}: ${prTitle}`,
      url: pr?.html_url ?? null,
      prNumber,
      prTitle,
      prState: pr?.state ?? "open",
      headRef: pr?.head?.ref ?? "",
    };
  }

  if (eventType === "check_run") {
    const check = payload.check_run as
      | { name?: string; status?: string; conclusion?: string | null; html_url?: string }
      | undefined;
    return {
      deliveryId,
      eventType,
      repo,
      action,
      summary: `Check ${check?.name ?? "job"}: ${check?.conclusion ?? check?.status ?? "unknown"}`,
      url: check?.html_url ?? null,
    };
  }

  if (eventType === "workflow_run") {
    const run = payload.workflow_run as
      | { name?: string; status?: string; conclusion?: string | null; html_url?: string }
      | undefined;
    return {
      deliveryId,
      eventType,
      repo,
      action,
      summary: `Workflow ${run?.name ?? "run"}: ${run?.conclusion ?? run?.status ?? "unknown"}`,
      url: run?.html_url ?? null,
    };
  }

  if (eventType === "issue_comment") {
    const comment = payload.comment as { body?: string; html_url?: string } | undefined;
    const issue = payload.issue as { number?: number } | undefined;
    const previewUrl = extractPreviewUrl(comment?.body);
    return {
      deliveryId,
      eventType,
      repo,
      action,
      summary: previewUrl
        ? `Preview ready on #${issue?.number ?? "?"}: ${previewUrl}`
        : `Comment on #${issue?.number ?? "?"}`,
      url: previewUrl ?? comment?.html_url ?? null,
      prNumber: typeof issue?.number === "number" ? issue.number : undefined,
      previewUrl,
    };
  }

  return {
    deliveryId,
    eventType,
    repo,
    action,
    summary: `GitHub event: ${eventType}${action ? ` (${action})` : ""}`,
    url: null,
  };
}

export function buildNtfyRequest(
  topic: string,
  event: NormalizedWebhookEvent,
): { url: string; headers: Record<string, string>; body: string } {
  const safeTopic = topic.trim().replace(/^\/+/, "");
  const headers: Record<string, string> = {
    Title: `PocketCursor · ${event.repo}`,
    Tags: event.summary.includes("failure") ? "warning" : "rocket",
  };
  if (event.url) {
    headers.Click = event.url;
  }
  return {
    url: `https://ntfy.sh/${encodeURIComponent(safeTopic)}`,
    headers,
    body: event.summary,
  };
}
