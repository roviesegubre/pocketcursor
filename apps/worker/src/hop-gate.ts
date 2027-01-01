import type { Env } from "./env";

export const HOP_GATE_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const HOP_GATE_THRESHOLD_RATIO = 0.75;
export const HOP_GATE_MAX_EXTENSIONS = 2;
export const HOP_GATE_DEFAULT_EXTEND_BY = 3;
export const HOP_GATE_MAX_EXTEND_BY = 4;
export const HOP_GATE_MAX_SLICE_CHARS = 6_000;
export const HOP_GATE_MAX_MSG_CHARS = 600;
export const HOP_GATE_KV_TTL_SEC = 60 * 60 * 24 * 7;

export type HopGateVerdict = "extend" | "halt_loop" | "needs_human";

export interface HopGateState {
  baseMaxHops: number;
  effectiveMaxHops: number;
  extensionsUsed: number;
  lastCheckedThresholdHop: number;
  lastVerdict?: HopGateVerdict;
  lastReason?: string;
}

export interface HopGateDecision {
  evaluated: boolean;
  verdict?: HopGateVerdict;
  reason?: string;
  extendBy?: number;
  previousMaxHops: number;
  effectiveMaxHops: number;
  extensionsUsed: number;
  maxExtensions: number;
  ceilingMaxHops: number;
  model?: string;
  failClosed?: boolean;
}

export interface HopGateMessageSample {
  from_address: string;
  to_address: string;
  body: string;
  hop_count: number;
}

function kvKey(threadId: string): string {
  return `bus:hop_gate:${threadId}`;
}

export async function loadHopGateState(
  kv: KVNamespace | undefined,
  threadId: string,
  baseMaxHops: number,
): Promise<HopGateState> {
  if (kv) {
    try {
      const raw = await kv.get(kvKey(threadId));
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<HopGateState>;
        if (
          typeof parsed.baseMaxHops === "number" &&
          typeof parsed.effectiveMaxHops === "number" &&
          typeof parsed.extensionsUsed === "number" &&
          typeof parsed.lastCheckedThresholdHop === "number"
        ) {
          return {
            baseMaxHops: parsed.baseMaxHops,
            effectiveMaxHops: Math.max(parsed.effectiveMaxHops, baseMaxHops),
            extensionsUsed: parsed.extensionsUsed,
            lastCheckedThresholdHop: parsed.lastCheckedThresholdHop,
            lastVerdict: parsed.lastVerdict,
            lastReason: parsed.lastReason,
          };
        }
      }
    } catch {
      // Fall through to fresh state on malformed KV entry.
    }
  }
  return {
    baseMaxHops,
    effectiveMaxHops: baseMaxHops,
    extensionsUsed: 0,
    lastCheckedThresholdHop: 0,
  };
}

export async function saveHopGateState(
  kv: KVNamespace | undefined,
  threadId: string,
  state: HopGateState,
): Promise<void> {
  if (!kv) return;
  try {
    await kv.put(kvKey(threadId), JSON.stringify(state), {
      expirationTtl: HOP_GATE_KV_TTL_SEC,
    });
  } catch {
    // Non-fatal KV persistence error; caller still enforces the in-flight verdict.
  }
}

export function buildLastHalfSlice(messages: HopGateMessageSample[]): string {
  if (messages.length === 0) return "(no prior messages)";
  const startIdx = Math.floor(messages.length / 2);
  const tail = messages.slice(startIdx);
  const reversedLines: string[] = [];
  let total = 0;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const m = tail[i]!;
    const cleanBody = m.body.replace(/\s+/g, " ").trim();
    const snippet =
      cleanBody.length > HOP_GATE_MAX_MSG_CHARS
        ? `${cleanBody.slice(0, HOP_GATE_MAX_MSG_CHARS)}...[truncated]`
        : cleanBody;
    const line = `[hop ${m.hop_count}] ${m.from_address} -> ${m.to_address}: ${snippet}`;
    if (total + line.length + 1 > HOP_GATE_MAX_SLICE_CHARS) {
      const remaining = HOP_GATE_MAX_SLICE_CHARS - total;
      if (remaining > 40) {
        reversedLines.push(`${line.slice(0, remaining - 14)}...[truncated]`);
      }
      break;
    }
    reversedLines.push(line);
    total += line.length + 1;
  }
  return reversedLines.reverse().join("\n");
}

function extractAiText(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.response === "string") return obj.response.trim();
    const choices = obj.choices;
    if (Array.isArray(choices) && choices.length > 0) {
      const first = choices[0] as { message?: { content?: unknown } };
      if (typeof first?.message?.content === "string") {
        return first.message.content.trim();
      }
    }
  }
  return "";
}

export function parseHopGateVerdict(rawText: string): {
  verdict: HopGateVerdict;
  extendBy?: number;
  reason: string;
} | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    const verdict = parsed.verdict;
    const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
    if (
      (verdict !== "extend" && verdict !== "halt_loop" && verdict !== "needs_human") ||
      !reason
    ) {
      return null;
    }
    let extendBy: number | undefined;
    if (verdict === "extend") {
      const rawExtend = parsed.extendBy;
      const num = typeof rawExtend === "number" && Number.isFinite(rawExtend)
        ? Math.floor(rawExtend)
        : HOP_GATE_DEFAULT_EXTEND_BY;
      extendBy = Math.max(1, Math.min(HOP_GATE_MAX_EXTEND_BY, num));
    }
    return { verdict, ...(extendBy !== undefined ? { extendBy } : {}), reason };
  } catch {
    return null;
  }
}

function normalizeMessageBody(body: string): string {
  return body.replace(/\s+/g, " ").trim().toLowerCase();
}

export function hasExactRepeatPingPong(
  priorMessages: HopGateMessageSample[],
  latestMessage: HopGateMessageSample,
): boolean {
  const latestBody = normalizeMessageBody(latestMessage.body);
  if (!latestBody) return false;
  return priorMessages.slice(-4).some((m) => {
    if (normalizeMessageBody(m.body) !== latestBody) return false;
    const sameDirection =
      m.from_address === latestMessage.from_address &&
      m.to_address === latestMessage.to_address;
    const reverseDirection =
      m.from_address === latestMessage.to_address &&
      m.to_address === latestMessage.from_address;
    return sameDirection || reverseDirection;
  });
}

export async function evaluateWorkersAiHopGate(input: {
  db: D1Database;
  env?: Env;
  threadId: string;
  hopCount: number;
  baseMaxHops: number;
  hardCeilingCap: number;
  latestMessage: HopGateMessageSample;
}): Promise<HopGateDecision> {
  const state = await loadHopGateState(input.env?.OAUTH_KV, input.threadId, input.baseMaxHops);
  const ceilingMaxHops = Math.min(state.baseMaxHops * 2, input.hardCeilingCap);
  const effectiveMaxHops = Math.min(state.effectiveMaxHops, ceilingMaxHops);
  const thresholdHop = Math.ceil(effectiveMaxHops * HOP_GATE_THRESHOLD_RATIO);

  const baseDecision = {
    previousMaxHops: effectiveMaxHops,
    effectiveMaxHops,
    extensionsUsed: state.extensionsUsed,
    maxExtensions: HOP_GATE_MAX_EXTENSIONS,
    ceilingMaxHops,
  };

  if (!input.env?.AI) {
    return { evaluated: false, ...baseDecision };
  }
  if (input.hopCount < thresholdHop || input.hopCount > effectiveMaxHops) {
    return { evaluated: false, ...baseDecision };
  }
  if (state.lastCheckedThresholdHop >= thresholdHop) {
    return { evaluated: false, ...baseDecision };
  }
  if (state.extensionsUsed >= HOP_GATE_MAX_EXTENSIONS || effectiveMaxHops >= ceilingMaxHops) {
    return { evaluated: false, ...baseDecision };
  }

  let priorMessages: HopGateMessageSample[] = [];
  try {
    const res = await input.db
      .prepare(
        "SELECT from_address, to_address, body, hop_count FROM agent_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 20",
      )
      .bind(input.threadId)
      .all<HopGateMessageSample>();
    priorMessages = [...res.results].reverse();
  } catch {
    priorMessages = [];
  }

  if (hasExactRepeatPingPong(priorMessages, input.latestMessage)) {
    const reason = "Exact repeat ping-pong detected; halting loop without invoking Workers AI.";
    const nextState: HopGateState = {
      ...state,
      effectiveMaxHops,
      lastCheckedThresholdHop: thresholdHop,
      lastVerdict: "halt_loop",
      lastReason: reason,
    };
    await saveHopGateState(input.env.OAUTH_KV, input.threadId, nextState);
    return {
      evaluated: true,
      verdict: "halt_loop",
      reason,
      ...baseDecision,
    };
  }

  const sliceText = buildLastHalfSlice([...priorMessages, input.latestMessage]);
  const prompt = [
    `Thread: ${input.threadId}`,
    `Current wake hop: ${input.hopCount} of ${effectiveMaxHops} (extensions used: ${state.extensionsUsed}/${HOP_GATE_MAX_EXTENSIONS}, hard ceiling: ${ceilingMaxHops}).`,
    "",
    "Recent thread activity (last 50%, compact):",
    sliceText,
    "",
    "Verdict rubric:",
    '- Choose "extend" whenever the latest message hands off concrete new work (a new PR, commit, wave/phase, CI result, resolved blocker, or actionable QA/review request), even if prior work completed cleanly with no blockers.',
    '- Choose "halt_loop" ONLY for genuine repetition, polite thank-you/ack chatter, circular back-and-forth without new artifacts, or stalled retries with no state change.',
    '- Choose "needs_human" ONLY when agents are explicitly blocked on a human decision, missing access/secrets, or an unresolvable conflict.',
    'Respond with STRICT JSON ONLY: {"verdict":"extend"|"halt_loop"|"needs_human","extendBy":3,"reason":"concise 1-sentence reason"}',
  ].join("\n");

  try {
    const raw = await input.env.AI.run(
      HOP_GATE_MODEL as keyof AiModels,
      {
        messages: [
          {
            role: "system",
            content:
              "You are a progress-based multi-agent loop guard. Output ONLY valid JSON with keys verdict ('extend' | 'halt_loop' | 'needs_human'), extendBy (integer 1-4 when extending), and reason (1 concise sentence). Extend on new PRs, commits, waves, or actionable review handoffs; reserve halt_loop strictly for repeated chatter, circular pings, or stalled retries.",
          },
          { role: "user", content: prompt },
        ],
        max_tokens: 256,
        temperature: 0.1,
      } as never,
    );

    const parsed = parseHopGateVerdict(extractAiText(raw));
    if (!parsed) {
      const nextState: HopGateState = {
        ...state,
        effectiveMaxHops,
        lastCheckedThresholdHop: thresholdHop,
        lastVerdict: "needs_human",
        lastReason: "Workers AI hop-gate returned invalid verdict JSON; failing closed.",
      };
      await saveHopGateState(input.env.OAUTH_KV, input.threadId, nextState);
      return {
        evaluated: true,
        verdict: "needs_human",
        reason: nextState.lastReason,
        model: HOP_GATE_MODEL,
        failClosed: true,
        ...baseDecision,
      };
    }

    if (parsed.verdict === "extend") {
      const requestedDelta = parsed.extendBy ?? HOP_GATE_DEFAULT_EXTEND_BY;
      const nextMax = Math.min(ceilingMaxHops, effectiveMaxHops + requestedDelta);
      const actualDelta = nextMax - effectiveMaxHops;
      const nextExtensions = state.extensionsUsed + 1;
      const nextState: HopGateState = {
        ...state,
        effectiveMaxHops: nextMax,
        extensionsUsed: nextExtensions,
        lastCheckedThresholdHop: thresholdHop,
        lastVerdict: "extend",
        lastReason: parsed.reason,
      };
      await saveHopGateState(input.env.OAUTH_KV, input.threadId, nextState);
      return {
        evaluated: true,
        verdict: "extend",
        reason: parsed.reason,
        extendBy: actualDelta,
        previousMaxHops: effectiveMaxHops,
        effectiveMaxHops: nextMax,
        extensionsUsed: nextExtensions,
        maxExtensions: HOP_GATE_MAX_EXTENSIONS,
        ceilingMaxHops,
        model: HOP_GATE_MODEL,
      };
    }

    const nextState: HopGateState = {
      ...state,
      effectiveMaxHops,
      lastCheckedThresholdHop: thresholdHop,
      lastVerdict: parsed.verdict,
      lastReason: parsed.reason,
    };
    await saveHopGateState(input.env.OAUTH_KV, input.threadId, nextState);
    return {
      evaluated: true,
      verdict: parsed.verdict,
      reason: parsed.reason,
      model: HOP_GATE_MODEL,
      ...baseDecision,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const reason = `Workers AI hop-gate error (${errMsg.slice(0, 120)}); failing closed.`;
    const nextState: HopGateState = {
      ...state,
      effectiveMaxHops,
      lastCheckedThresholdHop: thresholdHop,
      lastVerdict: "needs_human",
      lastReason: reason,
    };
    await saveHopGateState(input.env.OAUTH_KV, input.threadId, nextState);
    return {
      evaluated: true,
      verdict: "needs_human",
      reason,
      model: HOP_GATE_MODEL,
      failClosed: true,
      ...baseDecision,
    };
  }
}
