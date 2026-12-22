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
}
