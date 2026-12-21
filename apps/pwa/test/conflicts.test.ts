import { describe, expect, it } from "vitest";
import { parseConflicts, resolveConflicts } from "../src/conflicts";

const SAMPLE = [
  "const a = 1;",
  "<<<<<<< HEAD",
  "const mode = 'ours';",
  "=======",
  "const mode = 'theirs';",
  ">>>>>>> agent/patch",
  "const z = 9;",
  "",
].join("\n");

describe("3-way conflict parser and resolver", () => {
  it("parses conflict markers cleanly", () => {
    const hunks = parseConflicts(SAMPLE);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.oursLabel).toBe("HEAD");
    expect(hunks[0]?.theirsLabel).toBe("agent/patch");
    expect(hunks[0]?.ours).toBe("const mode = 'ours';\n");
    expect(hunks[0]?.theirs).toBe("const mode = 'theirs';\n");
  });

  it("resolves Ours, Theirs, Both, and Custom choices", () => {
    expect(resolveConflicts(SAMPLE, { 0: "ours" })).toContain("const mode = 'ours';");
    expect(resolveConflicts(SAMPLE, { 0: "ours" })).not.toContain("<<<<<<<");

    expect(resolveConflicts(SAMPLE, { 0: "theirs" })).toContain("const mode = 'theirs';");

    const both = resolveConflicts(SAMPLE, { 0: "both" });
    expect(both).toContain("const mode = 'ours';\nconst mode = 'theirs';");

    const custom = resolveConflicts(SAMPLE, { 0: { custom: "const mode = 'merged';\n" } });
    expect(custom).toContain("const mode = 'merged';");
  });

  it("leaves files without conflicts untouched", () => {
    const clean = "export const ok = true;\n";
    expect(parseConflicts(clean)).toEqual([]);
    expect(resolveConflicts(clean, {})).toBe(clean);
  });
});
