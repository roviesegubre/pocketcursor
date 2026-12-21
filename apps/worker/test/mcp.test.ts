import { describe, expect, it } from "vitest";
import { isLoginAllowed, parseAllowedLogins } from "../src/auth";
import { toPlainTextResult } from "../src/mcp-format";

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
