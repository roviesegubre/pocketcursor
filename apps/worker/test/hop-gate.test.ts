import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { postAgentMessage } from "../src/agent-bus";
import {
  HOP_GATE_MAX_EXTENSIONS,
  HOP_GATE_MODEL,
  buildLastHalfSlice,
  parseHopGateVerdict,
} from "../src/hop-gate";
import { createMockBusDb } from "./agent-bus.test";

function createMockKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

function makeEnv(
  kv: KVNamespace,
  aiRun: (model: string, input: unknown) => Promise<unknown>,
): Env {
  return {
    OAUTH_KV: kv,
    AI: { run: aiRun },
  } as unknown as Env;
}

describe("Workers AI 75-100% hop-gate reviewer", () => {
  it("parses strict JSON verdicts and rejects malformed output", () => {
    expect(
      parseHopGateVerdict(
        '```json\n{"verdict":"extend","extendBy":3,"reason":"New commit + CI pass."}\n```',
      ),
    ).toEqual({
      verdict: "extend",
      extendBy: 3,
      reason: "New commit + CI pass.",
    });
    expect(
      parseHopGateVerdict('{"verdict":"extend","extendBy":99,"reason":"Clamped."}'),
    ).toEqual({
      verdict: "extend",
      extendBy: 4,
      reason: "Clamped.",
    });
    expect(parseHopGateVerdict("not json at all")).toBeNull();
    expect(parseHopGateVerdict('{"verdict":"maybe","reason":"invalid"}')).toBeNull();
  });

  it("slices only the last 50% of thread messages compactly", () => {
    const slice = buildLastHalfSlice([
      { from_address: "a", to_address: "b", body: "old-1", hop_count: 1 },
      { from_address: "b", to_address: "a", body: "old-2", hop_count: 2 },
      { from_address: "a", to_address: "b", body: "new-3", hop_count: 3 },
      { from_address: "b", to_address: "a", body: "new-4", hop_count: 4 },
    ]);
    expect(slice).not.toContain("old-1");
    expect(slice).not.toContain("old-2");
    expect(slice).toContain("new-3");
    expect(slice).toContain("new-4");
  });

  it("fires once at ~75% threshold, extends on concrete progress, and respects 2-extension / 2x outer ceiling", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    let aiCalls = 0;
    const env = makeEnv(kv, async (model) => {
      aiCalls += 1;
      expect(model).toBe(HOP_GATE_MODEL);
      return {
        response: JSON.stringify({
          verdict: "extend",
          extendBy: 3,
          reason: "New PR commit and CI check change observed.",
        }),
      };
    });

    // Base maxHops = 4 -> threshold = ceil(4 * 0.75) = 3, hard outer ceiling = 8 (2x)
    const h1 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-extend",
      body: "PR opened",
      maxHops: 4,
    }, env);
    expect(h1.hopGate).toBeUndefined();
    expect(aiCalls).toBe(0);

    const h2 = await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-extend",
      body: "Found edge case",
      maxHops: 4,
    }, env);
    expect(h2.hopGate).toBeUndefined();
    expect(aiCalls).toBe(0);

    // Hop 3 crosses 75% (3/4) -> fires once, extends 4 -> 7
    const h3 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-extend",
      body: "Pushed fix commit abc123",
      maxHops: 4,
    }, env);
    expect(aiCalls).toBe(1);
    expect(h3.hopGate?.verdict).toBe("extend");
    expect(h3.maxHops).toBe(7);
    expect(h3.hopGate?.extensionsUsed).toBe(1);
    expect(h3.hopLimitReached).toBe(false);

    // Hop 4 & 5 are below next threshold ceil(7 * 0.75) = 6 -> must NOT fire again
    const h4 = await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-extend",
      body: "Checking CI",
      maxHops: 4,
    }, env);
    const h5 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-extend",
      body: "CI green",
      maxHops: 4,
    }, env);
    expect(aiCalls).toBe(1);
    expect(h4.maxHops).toBe(7);
    expect(h5.maxHops).toBe(7);

    // Hop 6 crosses 75% of 7 (ceil(5.25)=6) -> 2nd extension clamped to 2x ceiling = 8
    const h6 = await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-extend",
      body: "Minor polish commit",
      maxHops: 4,
    }, env);
    expect(aiCalls).toBe(2);
    expect(h6.hopGate?.verdict).toBe("extend");
    expect(h6.hopGate?.extensionsUsed).toBe(HOP_GATE_MAX_EXTENSIONS);
    expect(h6.maxHops).toBe(8);
    expect(h6.hopGate?.ceilingMaxHops).toBe(8);

    // Hop 7 & 8: already at 2 extensions / 2x ceiling -> no further AI calls
    await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-extend",
      body: "Hop 7",
      maxHops: 4,
    }, env);
    await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-extend",
      body: "Hop 8",
      maxHops: 4,
    }, env);
    expect(aiCalls).toBe(2);

    // Hop 9 to peer hits hard outer ceiling
    const h9 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-extend",
      body: "Hop 9 overflow",
      maxHops: 4,
    }, env);
    expect(h9.hopLimitReached).toBe(true);
    expect(h9.taskStatus).toBe("needs_human");
  });

  it("fails closed to needs_human on AI error/timeout while allowing main-update wrap-up through", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    const env = makeEnv(kv, async () => {
      throw new Error("Workers AI request timed out");
    });

    await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-fail-closed",
      body: "Hop 1",
      maxHops: 4,
    }, env);
    await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-fail-closed",
      body: "Hop 2",
      maxHops: 4,
    }, env);

    // Hop 3 crosses 75% -> AI throws -> fails closed to needs_human without extending
    const h3 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-fail-closed",
      body: "Hop 3",
      maxHops: 4,
    }, env);
    expect(h3.hopGate?.evaluated).toBe(true);
    expect(h3.hopGate?.verdict).toBe("needs_human");
    expect(h3.hopGate?.failClosed).toBe(true);
    expect(h3.maxHops).toBe(4);
    expect(h3.hopLimitReached).toBe(true);
    expect(h3.taskStatus).toBe("needs_human");
    expect(h3.shouldWake).toBe(false);

    // main-update wrap-up ping still goes through cleanly so John sees why it stopped
    const wrapup = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "main-update",
      threadId: "thread-fail-closed",
      body: "Paused as needs_human because Workers AI hop-gate timed out.",
      maxHops: 4,
      createTask: false,
      wake: true,
    }, env);
    expect(wrapup.hopLimitReached).toBe(false);
    expect(wrapup.shouldWake).toBe(true);
  });

  it("halts loop immediately on halt_loop verdict", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    const env = makeEnv(kv, async () => ({
      response: JSON.stringify({
        verdict: "halt_loop",
        reason: "Last messages are polite acknowledgments with no new commits or state changes.",
      }),
    }));

    await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-loop",
      body: "Thanks!",
      maxHops: 4,
    }, env);
    await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-loop",
      body: "Sounds good!",
      maxHops: 4,
    }, env);
    const h3 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-loop",
      body: "Got it, thanks!",
      maxHops: 4,
    }, env);
    expect(h3.hopGate?.verdict).toBe("halt_loop");
    expect(h3.hopLimitReached).toBe(true);
    expect(h3.taskStatus).toBe("needs_human");
    expect(h3.shouldWake).toBe(false);
  });
});
