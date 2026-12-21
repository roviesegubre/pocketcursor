import { describe, expect, it, vi } from "vitest";
import {
  AGENT_MODE_KV_KEY,
  FULL_AGENTIC_POLICY,
  GUARDED_POLICY,
  getAgentMode,
  getPolicyForMode,
  parseAgentMode,
  setAgentMode,
} from "../src/agent-mode";
import { executeGuardedPatch, type GitHubWriteClient } from "../src/guardrail";

function createMockClient(files: Record<string, string>, defaultBranch = "main") {
  const createBlob = vi.fn(async (_o: string, _r: string, content: string) => `blob-${content.length}`);
  const findOrCreateDraftPr = vi.fn(async () => ({
    number: 77,
    htmlUrl: "https://github.com/roviesegubre/pocketcursor/pull/77",
  }));
  const client: GitHubWriteClient = {
    getDefaultBranch: vi.fn(async () => defaultBranch),
    getRefSha: vi.fn(async (_o, _r, branch) => (branch === defaultBranch ? "base-sha-123" : null)),
    getFileContent: vi.fn(async (_o, _r, path) => {
      const found = files[path];
      if (found === undefined) {
        throw new Error(`Missing file: ${path}`);
      }
      return found;
    }),
    createBlob,
    createTree: vi.fn(async () => "tree-sha-456"),
    createCommit: vi.fn(async () => "commit-sha-789"),
    upsertBranchRef: vi.fn(async () => undefined),
    findOrCreateDraftPr,
  };
  return { client, spies: { createBlob, findOrCreateDraftPr } };
}

describe("AgentMode toggle policy & KV storage", () => {
  it("defaults to guarded and parses full mode cleanly", () => {
    expect(parseAgentMode(undefined)).toBe("guarded");
    expect(parseAgentMode("unknown")).toBe("guarded");
    expect(parseAgentMode("full")).toBe("full");
    expect(parseAgentMode(" FULL ")).toBe("full");
    expect(getPolicyForMode("guarded")).toEqual(GUARDED_POLICY);
    expect(getPolicyForMode("full")).toEqual(FULL_AGENTIC_POLICY);
  });

  it("reads and writes agent mode in KV", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
    } as unknown as KVNamespace;

    expect(await getAgentMode(kv)).toBe("guarded");
    expect(await setAgentMode(kv, "full")).toBe("full");
    expect(store.get(AGENT_MODE_KV_KEY)).toBe("full");
    expect(await getAgentMode(kv)).toBe("full");
  });

  it("allows non-agent branches, creating new files, and Ready PRs in Full Agentic mode", async () => {
    const { client, spies } = createMockClient({
      "src/existing.ts": "export const a = 1;\n",
    });

    const result = await executeGuardedPatch(
      {
        owner: "roviesegubre",
        repo: "pocketcursor",
        branch: "feat/hands-off-feature",
        commitMessage: "feat: add new module",
        prTitle: "Add new module",
        edits: [
          { path: "src/existing.ts", oldText: "a = 1", newText: "a = 2" },
          { path: "src/brand-new.ts", newText: "export const created = true;\n", create: true },
        ],
      },
      client,
      "agent/",
      FULL_AGENTIC_POLICY,
    );

    expect(result.mode).toBe("full");
    expect(result.draft).toBe(false);
    expect(result.branch).toBe("feat/hands-off-feature");
    expect(result.filesUpdated).toEqual(["src/existing.ts", "src/brand-new.ts"]);
    expect(spies.findOrCreateDraftPr).toHaveBeenCalledWith(
      "roviesegubre",
      "pocketcursor",
      "feat/hands-off-feature",
      "main",
      "Add new module",
      expect.any(String),
      false,
    );
  });

  it("blocks creating new files in Guarded mode", async () => {
    const { client } = createMockClient({});
    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "agent/try-create",
          commitMessage: "try create",
          prTitle: "Try create",
          edits: [{ path: "src/new.ts", newText: "hello", create: true }],
        },
        client,
        "agent/",
        GUARDED_POLICY,
      ),
    ).rejects.toThrow(/Full Agentic mode/i);
  });

  it("still blocks main/master, secrets, and workflow files even in Full Agentic mode", async () => {
    const { client } = createMockClient({});

    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "main",
          commitMessage: "direct main",
          prTitle: "Direct main",
          edits: [{ path: "src/a.ts", newText: "x", create: true }],
        },
        client,
        "agent/",
        FULL_AGENTIC_POLICY,
      ),
    ).rejects.toThrow(/forbidden/i);

    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "feat/leak",
          commitMessage: "leak",
          prTitle: "Leak",
          edits: [{ path: ".env", newText: "SECRET=1", create: true }],
        },
        client,
        "agent/",
        FULL_AGENTIC_POLICY,
      ),
    ).rejects.toThrow(/forbidden/i);

    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "feat/ci",
          commitMessage: "ci",
          prTitle: "CI",
          edits: [{ path: ".github/workflows/ci.yml", newText: "name: x", create: true }],
        },
        client,
        "agent/",
        FULL_AGENTIC_POLICY,
      ),
    ).rejects.toThrow(/forbidden/i);
  });
});
