import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { postAgentMessage } from "../src/agent-bus";
import {
  HOP_GATE_MAX_EXTENSIONS,
  HOP_GATE_MODEL,
  buildLastHalfSlice,
  hasExactRepeatPingPong,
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

  it("always preserves latestMessage in buildLastHalfSlice even when earlier tail messages exceed 6000 chars", () => {
    const longFiller = "x".repeat(580);
    const messages = Array.from({ length: 24 }, (_, idx) => ({
      from_address: "builder",
      to_address: "qa",
      body: `filler-${idx} ${longFiller}`,
      hop_count: idx + 1,
    }));
    messages.push({
      from_address: "inkdrop-builder",
      to_address: "inkdrop-qa-ops",
      body: "Wave 2 PR #27 ready for QA review on commit def456",
      hop_count: 25,
    });

    const slice = buildLastHalfSlice(messages);
    expect(slice).toContain("Wave 2 PR #27 ready for QA review on commit def456");
    expect(slice.endsWith("Wave 2 PR #27 ready for QA review on commit def456")).toBe(true);
  });

  it("instructs Workers AI to extend on new PR/wave/review handoffs and reserve halt_loop for repetition/stalls", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    let capturedPrompt = "";
    let capturedSystem = "";
    const env = makeEnv(kv, async (_model, input) => {
      const payload = input as { messages: Array<{ role: string; content: string }> };
      capturedSystem = payload.messages[0]?.content ?? "";
      capturedPrompt = payload.messages[1]?.content ?? "";
      return {
        response: JSON.stringify({
          verdict: "extend",
          extendBy: 3,
          reason: "New Wave 2 PR #27 QA handoff.",
        }),
      };
    });

    // Thread starts at maxHops: 8; mid-thread main-update wake must NOT burn a hop; omitted maxHops stays 8
    for (let i = 1; i <= 5; i += 1) {
      await postAgentMessage(db, {
        fromAddress: i % 2 === 1 ? "builder" : "qa",
        toAddress: i % 2 === 1 ? "qa" : "builder",
        threadId: "thread-rubric-check",
        body: `Progress hop ${i}`,
        ...(i === 1 ? { maxHops: 8 } : {}),
      }, env);
    }

    const mainPing = await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "main-update",
      threadId: "thread-rubric-check",
      body: "Wave 1 complete",
      createTask: false,
      wake: true,
    }, env);
    expect(mainPing.hopCount).toBe(5);
    expect(mainPing.maxHops).toBe(8);

    // Hop 6 crosses ceil(8 * 0.75) = 6 -> hop-gate fires with tightened rubric
    const wave2 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-rubric-check",
      body: "Wave 2 PR #27 ready for QA",
    }, env);
    expect(wave2.hopCount).toBe(6);
    expect(wave2.hopGate?.verdict).toBe("extend");
    expect(wave2.maxHops).toBe(11);
    expect(capturedSystem).toContain("Extend on new PRs, commits, waves, or actionable review handoffs");
    expect(capturedPrompt).toContain('Choose "extend" whenever the latest message hands off concrete new work');
    expect(capturedPrompt).toContain('Choose "halt_loop" ONLY for genuine repetition');
  });

  it("detects exact-repeat ping-pong deterministically without false positives on distinct pairs or text", () => {
    expect(
      hasExactRepeatPingPong(
        [
          { from_address: "builder", to_address: "qa", body: "Thanks!", hop_count: 1 },
          { from_address: "qa", to_address: "builder", body: "Sounds good!", hop_count: 2 },
        ],
        { from_address: "builder", to_address: "qa", body: "  thanks!  ", hop_count: 3 },
      ),
    ).toBe(true);

    expect(
      hasExactRepeatPingPong(
        [{ from_address: "builder", to_address: "qa", body: "ack", hop_count: 1 }],
        { from_address: "qa", to_address: "builder", body: "ACK", hop_count: 2 },
      ),
    ).toBe(true);

    expect(
      hasExactRepeatPingPong(
        [{ from_address: "builder", to_address: "qa", body: "Done", hop_count: 1 }],
        { from_address: "builder", to_address: "other-role", body: "Done", hop_count: 2 },
      ),
    ).toBe(false);

    expect(
      hasExactRepeatPingPong(
        [{ from_address: "builder", to_address: "qa", body: "PR #45 opened", hop_count: 1 }],
        { from_address: "builder", to_address: "qa", body: "PR #46 opened", hop_count: 2 },
      ),
    ).toBe(false);
  });

  it("short-circuits exact-repeat ping-pong before invoking Workers AI while preserving wrap-up exemptions", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    let aiCalls = 0;
    const env = makeEnv(kv, async () => {
      aiCalls += 1;
      return {
        response: JSON.stringify({
          verdict: "extend",
          extendBy: 3,
          reason: "Should not be reached.",
        }),
      };
    });

    await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-repeat-short-circuit",
      body: "Standing by for review.",
      maxHops: 4,
    }, env);
    await postAgentMessage(db, {
      fromAddress: "qa",
      toAddress: "builder",
      threadId: "thread-repeat-short-circuit",
      body: "Acknowledged, standing by.",
      maxHops: 4,
    }, env);

    // Hop 3 crosses 75% threshold with exact repeat (whitespace/case normalized) -> halts with 0 AI calls
    const h3 = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "qa",
      threadId: "thread-repeat-short-circuit",
      body: "  standing by   for review. ",
      maxHops: 4,
    }, env);
    expect(aiCalls).toBe(0);
    expect(h3.hopGate?.evaluated).toBe(true);
    expect(h3.hopGate?.verdict).toBe("halt_loop");
    expect(h3.hopGate?.model).toBeUndefined();
    expect(h3.maxHops).toBe(4);
    expect(h3.hopLimitReached).toBe(true);
    expect(h3.taskStatus).toBe("needs_human");
    expect(h3.shouldWake).toBe(false);

    // Wrap-up notification to main-update still passes through cleanly
    const wrapup = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "main-update",
      threadId: "thread-repeat-short-circuit",
      body: "Halted due to exact repeat ping-pong.",
      createTask: false,
      wake: true,
    }, env);
    expect(wrapup.hopLimitReached).toBe(false);
    expect(wrapup.shouldWake).toBe(true);
  });
});
