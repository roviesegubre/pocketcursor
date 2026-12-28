import type { GitHubWriteClient } from "./guardrail";

const GITHUB_API_BASE = "https://api.github.com";
const USER_AGENT = "PocketCursor-Worker/0.1";

function decodeBase64Utf8(base64: string): string {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export class RestGitHubClient implements GitHubWriteClient {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    token: string,
    fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {
    this.token = token;
    this.fetchImpl = fetchImpl === globalThis.fetch ? (...args) => globalThis.fetch(...args) : fetchImpl;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(`${GITHUB_API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GitHub API ${init.method ?? "GET"} ${path} failed (${res.status}): ${text}`);
    }
    return (await res.json()) as T;
  }

  async getDefaultBranch(owner: string, repo: string): Promise<string> {
    const data = await this.request<{ default_branch: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    );
    return data.default_branch;
  }

  async getRefSha(owner: string, repo: string, branch: string): Promise<string | null> {
    const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
    const res = await this.fetchImpl(
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodedBranch}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.token}`,
          "User-Agent": USER_AGENT,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch ref heads/${branch}: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as { object: { sha: string } };
    return data.object.sha;
  }

  async getFileContent(owner: string, repo: string, path: string, ref: string): Promise<string> {
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const data = await this.request<{ content?: string; encoding?: string; type?: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
    );
    if (data.type !== "file" || typeof data.content !== "string") {
      throw new Error(`Path '${path}' is not a readable text file.`);
    }
    if (data.encoding === "base64") {
      return decodeBase64Utf8(data.content);
    }
    return data.content;
  }

  async listDirectory(owner: string, repo: string, path: string, ref?: string): Promise<string[]> {
    const trimmed = path.replace(/^\/+|\/+$/g, "");
    const encodedPath = trimmed ? `/${trimmed.split("/").map(encodeURIComponent).join("/")}` : "";
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const data = await this.request<Array<{ path: string; type: string }>>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${encodedPath}${query}`,
    );
    return data.map((item) => `${item.type === "dir" ? "[dir]" : "[file]"} ${item.path}`);
  }

  async createBlob(owner: string, repo: string, content: string): Promise<string> {
    const data = await this.request<{ sha: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`,
      {
        method: "POST",
        body: JSON.stringify({ content, encoding: "utf-8" }),
      },
    );
    return data.sha;
  }

  async createTree(
    owner: string,
    repo: string,
    baseTreeSha: string,
    entries: Array<{ path: string; sha: string }>,
  ): Promise<string> {
    const data = await this.request<{ sha: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees`,
      {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseTreeSha,
          tree: entries.map((e) => ({
            path: e.path,
            mode: "100644",
            type: "blob",
            sha: e.sha,
          })),
        }),
      },
    );
    return data.sha;
  }

  async createCommit(
    owner: string,
    repo: string,
    message: string,
    treeSha: string,
    parentSha: string,
  ): Promise<string> {
    const data = await this.request<{ sha: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits`,
      {
        method: "POST",
        body: JSON.stringify({
          message,
          tree: treeSha,
          parents: [parentSha],
        }),
      },
    );
    return data.sha;
  }

  async upsertBranchRef(
    owner: string,
    repo: string,
    branch: string,
    sha: string,
    options: { force: false; exists: boolean },
  ): Promise<void> {
    if (options.exists) {
      const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
      await this.request(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodedBranch}`,
        {
          method: "PATCH",
          body: JSON.stringify({ sha, force: false }),
        },
      );
      return;
    }
    await this.request(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`,
      {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
      },
    );
  }

  async findOrCreateDraftPr(
    owner: string,
    repo: string,
    headBranch: string,
    baseBranch: string,
    title: string,
    body: string,
    draft: boolean,
  ): Promise<{ number: number; htmlUrl: string }> {
    const existing = await this.request<Array<{ number: number; html_url: string }>>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&head=${encodeURIComponent(`${owner}:${headBranch}`)}`,
    );
    const first = existing[0];
    if (first) {
      return { number: first.number, htmlUrl: first.html_url };
    }
    const created = await this.request<{ number: number; html_url: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      {
        method: "POST",
        body: JSON.stringify({
          title,
          head: headBranch,
          base: baseBranch,
          body,
          draft,
        }),
      },
    );
    return { number: created.number, htmlUrl: created.html_url };
  }

  async listOpenPullRequests(
    owner: string,
    repo: string,
    limit = 30,
  ): Promise<Array<{ number: number; title: string; draft: boolean; headRef: string; htmlUrl: string; checks: string }>> {
    const pulls = await this.request<
      Array<{
        number: number;
        title: string;
        draft: boolean;
        html_url: string;
        head: { ref: string; sha: string };
      }>
    >(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=${Math.min(limit, 30)}`);
    const results = [];
    for (const pr of pulls.slice(0, limit)) {
      const checksRes = await this.request<{
        check_runs: Array<{ name: string; status: string; conclusion: string | null }>;
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(pr.head.sha)}/check-runs`,
      );
      const failing = checksRes.check_runs.filter((c) => c.conclusion === "failure" || c.conclusion === "timed_out");
      const pending = checksRes.check_runs.filter((c) => c.status !== "completed");
      const checks =
        failing.length > 0
          ? `failing (${failing.map((c) => c.name).join(", ")})`
          : pending.length > 0
            ? `pending (${pending.length})`
            : checksRes.check_runs.length > 0
              ? `green (${checksRes.check_runs.length})`
              : "none";
      results.push({
        number: pr.number,
        title: pr.title,
        draft: pr.draft,
        headRef: pr.head.ref,
        htmlUrl: pr.html_url,
        checks,
      });
    }
    return results;
  }

  async getPullRequestStatus(owner: string, repo: string, prNumber: number): Promise<string> {
    const pr = await this.request<{
      number: number;
      title: string;
      state: string;
      draft: boolean;
      html_url: string;
      head: { ref: string; sha: string };
      base: { ref: string };
    }>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`);

    const checks = await this.request<{
      check_runs: Array<{ name: string; status: string; conclusion: string | null }>;
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(pr.head.sha)}/check-runs`,
    );

    const lines = [
      `PR #${pr.number}: ${pr.title}`,
      `State: ${pr.state}${pr.draft ? " (draft)" : ""}`,
      `Branch: ${pr.head.ref} -> ${pr.base.ref}`,
      `URL: ${pr.html_url}`,
      "Check runs:",
      ...(checks.check_runs.length
        ? checks.check_runs.map((c) => `- ${c.name}: ${c.status} (${c.conclusion ?? "pending"})`)
        : ["- (none)"]),
    ];
    return lines.join("\n");
  }

  async getPullRequestDiff(
    owner: string,
    repo: string,
    prNumber: number,
    options?: { path?: string; maxChars?: number },
  ): Promise<string> {
    const maxChars = Math.max(4000, Math.min(200000, Math.floor(options?.maxChars ?? 64000)));
    const filterPath = options?.path?.trim().replace(/^\.\//, "");
    const files = await this.request<
      Array<{
        filename: string;
        status: string;
        additions: number;
        deletions: number;
        changes: number;
        patch?: string;
      }>
    >(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/files?per_page=100`,
    );

    const matched = filterPath
      ? files.filter((f) => f.filename === filterPath || f.filename.startsWith(filterPath))
      : files;

    if (matched.length === 0) {
      return filterPath
        ? `No changed files matching '${filterPath}' in PR #${prNumber}.`
        : `No changed files found in PR #${prNumber}.`;
    }

    const parts: string[] = [
      `PR #${prNumber} diff (${matched.length} file${matched.length === 1 ? "" : "s"}):`,
    ];
    let totalLen = parts[0]!.length;
    let truncated = false;

    for (const f of matched) {
      const header = `\n=== ${f.filename} (${f.status}, +${f.additions}/-${f.deletions}) ===\n`;
      const body = f.patch ?? "(binary or patch omitted by GitHub)";
      const block = `${header}${body}`;
      if (totalLen + block.length > maxChars) {
        const remaining = Math.max(0, maxChars - totalLen);
        if (remaining > 120) {
          parts.push(block.slice(0, remaining));
        }
        truncated = true;
        break;
      }
      parts.push(block);
      totalLen += block.length;
    }

    if (truncated) {
      parts.push(
        `\n...[diff truncated at ${maxChars} chars; pass 'path' to inspect a specific file]`,
      );
    }
    return parts.join("");
  }

  async mergePullRequest(
    owner: string,
    repo: string,
    prNumber: number,
    options?: {
      mergeMethod?: "squash" | "merge" | "rebase";
      deleteBranch?: boolean;
      commitTitle?: string;
      requirePassingChecks?: boolean;
    },
  ): Promise<{
    merged: boolean;
    sha: string;
    message: string;
    prNumber: number;
    headBranch: string;
    baseBranch: string;
    branchDeleted: boolean;
  }> {
    const pr = await this.request<{
      number: number;
      title: string;
      state: string;
      draft: boolean;
      mergeable: boolean | null;
      head: { ref: string; sha: string };
      base: { ref: string };
    }>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`);

    if (pr.state !== "open") {
      throw new Error(`PR #${prNumber} is '${pr.state}', not open.`);
    }
    if (pr.draft) {
      throw new Error(`PR #${prNumber} is still a Draft PR. Mark it ready before merging.`);
    }

    if (options?.requirePassingChecks !== false) {
      const checks = await this.request<{
        check_runs: Array<{ name: string; status: string; conclusion: string | null }>;
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(pr.head.sha)}/check-runs`,
      );
      const allowedConclusions = new Set(["success", "neutral", "skipped"]);
      const blocking = checks.check_runs.filter(
        (c) => c.status !== "completed" || !c.conclusion || !allowedConclusions.has(c.conclusion),
      );
      if (blocking.length > 0) {
        const summary = blocking
          .map((c) => `${c.name}=${c.status}/${c.conclusion ?? "pending"}`)
          .join(", ");
        throw new Error(`PR #${prNumber} has non-passing check runs: ${summary}`);
      }
    }

    const mergeMethod = options?.mergeMethod ?? "squash";
    const mergeRes = await this.request<{ merged: boolean; sha: string; message: string }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}/merge`,
      {
        method: "PUT",
        body: JSON.stringify({
          merge_method: mergeMethod,
          sha: pr.head.sha,
          ...(options?.commitTitle ? { commit_title: options.commitTitle } : {}),
        }),
      },
    );

    let branchDeleted = false;
    const headRef = pr.head.ref;
    if (
      mergeRes.merged &&
      options?.deleteBranch !== false &&
      headRef &&
      headRef !== pr.base.ref &&
      headRef !== "main" &&
      headRef !== "master"
    ) {
      try {
        const encodedBranch = headRef.split("/").map(encodeURIComponent).join("/");
        await this.request(
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/heads/${encodedBranch}`,
          { method: "DELETE" },
        );
        branchDeleted = true;
      } catch {
        // Branch may already be deleted by GitHub auto-delete setting.
      }
    }

    return {
      merged: mergeRes.merged,
      sha: mergeRes.sha,
      message: mergeRes.message,
      prNumber: pr.number,
      headBranch: headRef,
      baseBranch: pr.base.ref,
      branchDeleted,
    };
  }
}
