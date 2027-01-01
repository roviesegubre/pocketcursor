import { describe, expect, it } from "vitest";
import { isLoginAllowed, parseAllowedLogins } from "../src/auth";
import {
  appendLargeOutputNudge,
  LARGE_OUTPUT_NUDGE_THRESHOLD_CHARS,
  toPlainTextResult,
} from "../src/mcp-format";

describe("plain-text MCP formatting", () => {
  it("always emits plain type: 'text' content blocks and never EmbeddedResource", () => {
    const res = toPlainTextResult("hello world");
    expect(res.content).toHaveLength(1);
    expect(res.content[0]).toEqual({ type: "text", text: "hello world" });
    expect("resource" in (res.content[0] as Record<string, unknown>)).toBe(false);
    expect(res.isError).toBeUndefined();

    const errRes = toPlainTextResult("blocked", true);
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0]?.type).toBe("text");
  });
});

describe("fail-closed ALLOWED_GITHUB_LOGINS guard", () => {
  it("denies everyone when unset or empty", () => {
    expect(parseAllowedLogins(undefined).size).toBe(0);
    expect(isLoginAllowed("roviesegubre", undefined)).toBe(false);
    expect(isLoginAllowed("roviesegubre", "   ")).toBe(false);
  });

  it("allows only explicitly listed logins (case-insensitive)", () => {
    expect(isLoginAllowed("roviesegubre", "roviesegubre")).toBe(true);
    expect(isLoginAllowed("RovieSegubre", "roviesegubre")).toBe(true);
    expect(isLoginAllowed("intruder", "roviesegubre")).toBe(false);
  });
});

describe("large-output delegation nudges", () => {
  it("leaves small read_file and get_pr_diff outputs untouched", () => {
    expect(appendLargeOutputNudge("small file", "read_file")).toBe("small file");
    expect(appendLargeOutputNudge("small diff", "get_pr_diff")).toBe("small diff");
  });

  it("appends swarm_scout nudge when read_file exceeds threshold", () => {
    const big = "x".repeat(LARGE_OUTPUT_NUDGE_THRESHOLD_CHARS + 1);
    const out = appendLargeOutputNudge(big, "read_file");
    expect(out).toContain("swarm_scout");
    expect(out).toContain("<200-word file:line");
  });

  it("appends path and swarm_scout nudge when get_pr_diff is truncated or large", () => {
    const truncated = "diff body\n...[diff truncated at 4000 chars; pass 'path' to inspect a specific file]";
    const out = appendLargeOutputNudge(truncated, "get_pr_diff");
    expect(out).toContain("pass 'path'");
    expect(out).toContain("swarm_scout");
  });

  it("appends compact-tool nudge when agent_read_thread is truncated or large", () => {
    const big = JSON.stringify({ truncated: true, tasks: [] });
    const out = appendLargeOutputNudge(big, "agent_read_thread");
    expect(out).toContain("agent_wave_status");
    expect(out).toContain("agent_get_review_packet");
  });
});
