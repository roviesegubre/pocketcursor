import { describe, expect, it, vi } from "vitest";
import {
  MAX_FILE_BYTES,
  MAX_FILES_PER_PATCH,
  applyUniquePatch,
  executeGuardedPatch,
  isBlockedPath,
  validateTargetBranch,
  type GitHubWriteClient,
  type PatchProposal,
} from "../src/guardrail";

function createMockClient(files: Record<string, string>, defaultBranch = "main") {
  const createBlob = vi.fn(async (_o: string, _r: string, content: string) => `blob-${content.length}`);
  const createCommit = vi.fn(async () => "commit-sha-789");
  const upsertBranchRef = vi.fn(async () => undefined);
  const findOrCreateDraftPr = vi.fn(async () => ({
    number: 42,
    htmlUrl: "https://github.com/roviesegubre/pocketcursor/pull/42",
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
    createCommit,
    upsertBranchRef,
    findOrCreateDraftPr,
  };
  return { client, spies: { createBlob, createCommit, upsertBranchRef, findOrCreateDraftPr } };
}

describe("guardrail branch & path rules", () => {
  it("blocks main, master, live default_branch, and branches without agent/ prefix", () => {
    expect(() => validateTargetBranch("main", "main")).toThrow(/forbidden/i);
    expect(() => validateTargetBranch("master", "main")).toThrow(/forbidden/i);
    expect(() => validateTargetBranch("develop", "develop")).toThrow(/forbidden/i);
    expect(() => validateTargetBranch("feat/no-prefix", "main")).toThrow(/agent\//);
    expect(() => validateTargetBranch("agent/", "main")).toThrow(/agent\//);
    expect(() => validateTargetBranch("agent/fix-ci", "main")).not.toThrow();
  });

  it("blocks .github/workflows/** and secret/key paths while allowing .env.example and normal code", () => {
    const blocked = [
      ".github/workflows/ci.yml",
      ".github/workflows/deploy.yaml",
      ".env",
      ".env.local",
      ".env.production",
      "certs/app.pem",
      "keys/server.key",
      "config/my-secret.json",
      "credentials.json",
      "ssh/id_rsa",
      "ssh/id_ed25519.pub",
      "keystore.p12",
      "cert.pfx",
      "../escape.ts",
    ];
    for (const path of blocked) {
      expect(isBlockedPath(path).blocked, `expected ${path} to be blocked`).toBe(true);
    }

    expect(isBlockedPath(".env.example").blocked).toBe(false);
    expect(isBlockedPath("apps/worker/src/index.ts").blocked).toBe(false);
  });

  it("enforces unique-match old_text -> new_text edits", () => {
    expect(applyUniquePatch("a.ts", "const x = 1;\n", "const x = 1;", "const x = 2;")).toBe(
      "const x = 2;\n",
    );
    expect(() => applyUniquePatch("a.ts", "const x = 1;\n", "missing", "new")).toThrow(/not found/i);
    expect(() => applyUniquePatch("a.ts", "dup\ndup\n", "dup", "one")).toThrow(/multiple locations/i);
  });
});

describe("executeGuardedPatch atomic execution", () => {
  it("applies atomic edits on an agent/ branch with force: false and opens a Draft PR", async () => {
    const { client, spies } = createMockClient({
      "src/app.ts": "export const version = '0.1.0';\n",
    });

    const proposal: PatchProposal = {
      owner: "roviesegubre",
      repo: "pocketcursor",
      branch: "agent/bump-version",
      commitMessage: "chore: bump version",
      prTitle: "Bump version",
      edits: [
        {
          path: "src/app.ts",
          oldText: "version = '0.1.0'",
          newText: "version = '0.2.0'",
        },
      ],
    };

    const result = await executeGuardedPatch(proposal, client);
    expect(result.draft).toBe(true);
    expect(result.branch).toBe("agent/bump-version");
    expect(result.commitSha).toBe("commit-sha-789");
    expect(result.pullRequestNumber).toBe(42);
    expect(result.filesUpdated).toEqual(["src/app.ts"]);
    expect(spies.upsertBranchRef).toHaveBeenCalledWith(
      "roviesegubre",
      "pocketcursor",
      "agent/bump-version",
      "commit-sha-789",
      { force: false, exists: false },
    );
    expect(spies.findOrCreateDraftPr).toHaveBeenCalledWith(
      "roviesegubre",
      "pocketcursor",
      "agent/bump-version",
      "main",
      "Bump version",
      expect.any(String),
      true,
    );
  });

  it("writes ZERO blobs/commits when any file in a multi-file patch is non-unique", async () => {
    const { client, spies } = createMockClient({
      "src/a.ts": "const a = 1;\n",
      "src/b.ts": "repeat\nrepeat\n",
    });

    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "agent/partial-fail",
          commitMessage: "test atomic rollback",
          prTitle: "Atomic rollback",
          edits: [
            { path: "src/a.ts", oldText: "const a = 1;", newText: "const a = 2;" },
            { path: "src/b.ts", oldText: "repeat", newText: "once" },
          ],
        },
        client,
      ),
    ).rejects.toThrow(/multiple locations/i);

    expect(spies.createBlob).not.toHaveBeenCalled();
    expect(spies.createCommit).not.toHaveBeenCalled();
  });

  it("rejects payloads exceeding 20 files or 512 KiB per file", async () => {
    const { client } = createMockClient({ "src/big.ts": "placeholder" });

    const tooManyEdits = Array.from({ length: MAX_FILES_PER_PATCH + 1 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      oldText: "a",
      newText: "b",
    }));

    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "agent/too-many",
          commitMessage: "too many files",
          prTitle: "Too many",
          edits: tooManyEdits,
        },
        client,
      ),
    ).rejects.toThrow(/exceeding the max of 20/i);

    await expect(
      executeGuardedPatch(
        {
          owner: "roviesegubre",
          repo: "pocketcursor",
          branch: "agent/too-big",
          commitMessage: "oversized file",
          prTitle: "Too big",
          edits: [
            {
              path: "src/big.ts",
              oldText: "placeholder",
              newText: "x".repeat(MAX_FILE_BYTES + 1),
            },
          ],
        },
        client,
      ),
    ).rejects.toThrow(/512 KiB/i);
  });

  it("applies multiple sequential edit hunks to the same file in one atomic patch", async () => {
    let writtenContent = "";
    const client = {
      async getDefaultBranch() {
        return "main";
      },
      async getRefSha(_o: string, _r: string, branch: string) {
        return branch === "main" ? "base-sha" : null;
      },
      async getFileContent() {
        return "line one\nline two\nline three\n";
      },
      async createBlob(_o: string, _r: string, content: string) {
        writtenContent = content;
        return "blob-sha";
      },
      async createTree() {
        return "tree-sha";
      },
      async createCommit() {
        return "commit-sha";
      },
      async upsertBranchRef() {},
      async findOrCreateDraftPr() {
        return { number: 99, htmlUrl: "https://github.com/o/r/pull/99" };
      },
    };

    const res = await executeGuardedPatch(
      {
        owner: "o",
        repo: "r",
        branch: "agent/multi-hunk",
        commitMessage: "multi hunk",
        prTitle: "Multi hunk",
        edits: [
          { path: "src/app.ts", oldText: "line one", newText: "LINE 1" },
          { path: "src/app.ts", oldText: "line three", newText: "LINE 3" },
        ],
      },
      client,
    );
    expect(res.filesUpdated).toEqual(["src/app.ts"]);
    expect(writtenContent).toBe("LINE 1\nline two\nLINE 3\n");
  });
});
