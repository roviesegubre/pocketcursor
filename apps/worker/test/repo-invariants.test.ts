import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const ALLOWED_ROOT_MARKDOWN = new Set(["README.md", "AGENTS.md"]);

const BARE_FETCH_DEFAULT_RE = /\bfetch\s*=\s*(?:globalThis\.)?fetch\b/;

function listSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...listSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

describe("repo invariants", () => {
  it("disallows bare fetch default parameters in Worker and PWA source", () => {
    const dirs = [
      join(REPO_ROOT, "apps/worker/src"),
      join(REPO_ROOT, "apps/pwa/src"),
    ];
    const violations: string[] = [];
    for (const dir of dirs) {
      for (const file of listSourceFiles(dir)) {
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, idx) => {
          if (BARE_FETCH_DEFAULT_RE.test(line)) {
            const rel = file.slice(REPO_ROOT.length + 1);
            violations.push(
              `${rel}:${idx + 1} — wrap default fetch as (...args) => globalThis.fetch(...args) to avoid Cloudflare Workers Illegal invocation`,
            );
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it("blocks unsolicited root-level markdown files", () => {
    const unexpected = readdirSync(REPO_ROOT).filter(
      (name) => name.endsWith(".md") && !ALLOWED_ROOT_MARKDOWN.has(name),
    );
    expect(
      unexpected,
      `Unexpected root markdown file(s): ${unexpected.join(", ")}. Remove unsolicited NOTES/SUMMARY/REPORT docs or explicitly allowlist them.`,
    ).toEqual([]);
  });

  it("enforces requirePassingChecks: true without exposing an override in merge_pr", () => {
    const mcpSrc = readFileSync(join(REPO_ROOT, "apps/worker/src/mcp.ts"), "utf8");
    const mergeStart = mcpSrc.indexOf('"merge_pr"');
    expect(mergeStart).toBeGreaterThan(-1);
    const mergeEnd = mcpSrc.indexOf("server.tool(", mergeStart);
    const mergeBlock = mcpSrc.slice(mergeStart, mergeEnd > -1 ? mergeEnd : mcpSrc.length);
    expect(mergeBlock).toContain("requirePassingChecks: true");
    expect(mergeBlock).not.toMatch(/requirePassingChecks\s*:\s*z\./);
  });

  it("keeps the gas-bus-doorbell script solely in roviesegubre/gas-bridge", () => {
    expect(existsSync(join(REPO_ROOT, "scripts/gas-bus-doorbell/Code.gs"))).toBe(false);
  });
});
