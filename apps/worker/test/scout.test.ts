import { describe, expect, it } from "vitest";
import { readAgentThread } from "../src/agent-bus";
import type { Env } from "../src/env";
import { isQuotaOrRateLimitError, runWorkersAiScout } from "../src/scout";
import { createMockBusDb } from "./agent-bus.test";

describe("Workers AI read-only scout", () => {
  it("detects 429 and neuron quota errors accurately", () => {
    expect(isQuotaOrRateLimitError(new Error("HTTP 429 Too Many Requests"))).toBe(true);
    expect(isQuotaOrRateLimitError(new Error("Daily neuron quota exceeded"))).toBe(true);
    expect(isQuotaOrRateLimitError(new Error("SyntaxError: unexpected token"))).toBe(false);
  });

  it("runs Workers AI inference on inline context and returns a concise summary", async () => {
    const db = createMockBusDb();
    const env = {
      COCKPIT_DB: db,
      AI: {
        async run() {
          return { response: "Root cause: missing CORS header on /mcp." };
        },
      },
    } as unknown as Env;

    const result = await runWorkersAiScout(env, {
      prompt: "Summarize the error in these logs",
      contextText: "OPTIONS /mcp returned 204 without Access-Control-Allow-Origin",
    });

    expect(result.mode).toBe("workers_ai");
    expect(result.summary).toContain("missing CORS header");
    expect(result.sourcesRead).toEqual(["inline_context"]);
  });

  it("gracefully falls back to the D1 Agent Bus queue when Workers AI hits 429", async () => {
    const db = createMockBusDb();
    const env = {
      COCKPIT_DB: db,
      AI: {
        async run() {
          throw new Error("429: daily free neuron quota exceeded");
        },
      },
    } as unknown as Env;

    const result = await runWorkersAiScout(env, {
      prompt: "Inspect failing CI logs",
      contextText: "TypeError: Illegal invocation",
      fallbackToAddress: "debugger",
      threadId: "ci-99",
    });

    expect(result.mode).toBe("queued_fallback");
    expect(result.fallbackReason).toContain("429");
    expect(result.queuedTaskId).toBeTruthy();
    expect(result.queuedThreadId).toBe("ci-99");

    const thread = await readAgentThread(db, "ci-99");
    expect(thread.tasks).toHaveLength(1);
    expect(thread.tasks[0]?.to_address).toBe("debugger");
    expect(thread.tasks[0]?.status).toBe("pending");
  });

  it("falls back cleanly into D1 if env.AI binding is missing", async () => {
    const db = createMockBusDb();
    const env = {
      COCKPIT_DB: db,
    } as unknown as Env;

    const result = await runWorkersAiScout(env, {
      prompt: "Check logs",
      threadId: "no-ai-1",
    });

    expect(result.mode).toBe("queued_fallback");
    expect(result.fallbackReason).toContain("env.AI");
    expect(result.queuedTaskId).toBeTruthy();
  });
});
