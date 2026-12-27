import {
  GUARDED_POLICY,
  type AgentMode,
  type AgentModePolicy,
} from "./agent-mode";

export const MAX_FILES_PER_PATCH = GUARDED_POLICY.maxFilesPerPatch;
export const MAX_FILE_BYTES = GUARDED_POLICY.maxFileBytes;
export const DEFAULT_BRANCH_PREFIX = "agent/";

export interface FilePatchEdit {
  path: string;
  oldText?: string;
  newText: string;
  create?: boolean;
}

export interface PatchProposal {
  owner: string;
  repo: string;
  branch: string;
  baseBranch?: string;
  commitMessage: string;
  prTitle: string;
  prBody?: string;
  edits: FilePatchEdit[];
}

export interface GuardedCommitResult {
  branch: string;
  baseBranch: string;
  commitSha: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
  draft: boolean;
  mode: AgentMode;
  filesUpdated: string[];
}

export interface GitHubWriteClient {
  getDefaultBranch(owner: string, repo: string): Promise<string>;
  getRefSha(owner: string, repo: string, branch: string): Promise<string | null>;
  getFileContent(owner: string, repo: string, path: string, ref: string): Promise<string>;
  createBlob(owner: string, repo: string, content: string): Promise<string>;
  createTree(
    owner: string,
    repo: string,
    baseTreeSha: string,
    entries: Array<{ path: string; sha: string }>,
  ): Promise<string>;
  createCommit(
    owner: string,
    repo: string,
    message: string,
    treeSha: string,
    parentSha: string,
  ): Promise<string>;
  upsertBranchRef(
    owner: string,
    repo: string,
    branch: string,
    sha: string,
    options: { force: false; exists: boolean },
  ): Promise<void>;
  findOrCreateDraftPr(
    owner: string,
    repo: string,
    headBranch: string,
    baseBranch: string,
    title: string,
    body: string,
    draft: boolean,
  ): Promise<{ number: number; htmlUrl: string }>;
}

const RESERVED_BRANCHES = new Set(["main", "master"]);

export function normalizeRepoPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function isBlockedPath(rawPath: string): { blocked: boolean; reason?: string } {
  const path = normalizeRepoPath(rawPath);
  if (!path) {
    return { blocked: true, reason: "File path cannot be empty." };
  }
  if (path.startsWith("/") || path.includes("..")) {
    return { blocked: true, reason: `Path traversal or absolute path is forbidden: ${path}` };
  }

  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const baseName = segments[segments.length - 1] ?? "";

  if (lower === ".github/workflows" || lower.startsWith(".github/workflows/")) {
    return { blocked: true, reason: `Modifying GitHub Actions workflows is forbidden: ${path}` };
  }

  if (baseName === ".env" || (baseName.startsWith(".env.") && baseName !== ".env.example")) {
    return { blocked: true, reason: `Modifying environment secret files is forbidden: ${path}` };
  }

  if (
    baseName.endsWith(".pem") ||
    baseName.endsWith(".key") ||
    baseName.endsWith(".p12") ||
    baseName.endsWith(".pfx")
  ) {
    return { blocked: true, reason: `Modifying private key or certificate files is forbidden: ${path}` };
  }

  if (
    baseName === "credentials.json" ||
    baseName.startsWith("id_rsa") ||
    baseName.startsWith("id_ed25519") ||
    lower.includes("secret")
  ) {
    return { blocked: true, reason: `Modifying secret or credential paths is forbidden: ${path}` };
  }

  return { blocked: false };
}

export function validateTargetBranch(
  branch: string,
  defaultBranch: string,
  requiredPrefix = DEFAULT_BRANCH_PREFIX,
  requireBranchPrefix = true,
): void {
  const trimmed = branch.trim();
  if (!trimmed) {
    throw new Error("Target branch name is required.");
  }
  if (/[\s~^:?*[\]\\]/.test(trimmed) || trimmed.includes("..") || trimmed.startsWith("/") || trimmed.endsWith("/")) {
    throw new Error(`Invalid Git branch name: ${trimmed}`);
  }
  const lower = trimmed.toLowerCase();
  if (RESERVED_BRANCHES.has(lower) || lower === defaultBranch.trim().toLowerCase()) {
    throw new Error(`Direct writes to protected/default branch '${trimmed}' are forbidden.`);
  }
  if (requireBranchPrefix && (!trimmed.startsWith(requiredPrefix) || trimmed.length <= requiredPrefix.length)) {
    throw new Error(`Target branch '${trimmed}' must start with required prefix '${requiredPrefix}'.`);
  }
}

export function applyUniquePatch(
  filePath: string,
  originalContent: string,
  oldText: string,
  newText: string,
  maxFileBytes = MAX_FILE_BYTES,
): string {
  if (!oldText) {
    throw new Error(`oldText must be non-empty for unique patch verification on ${filePath}.`);
  }
  const firstIdx = originalContent.indexOf(oldText);
  if (firstIdx === -1) {
    throw new Error(`Patch rejected on ${filePath}: oldText was not found.`);
  }
  const secondIdx = originalContent.indexOf(oldText, firstIdx + 1);
  if (secondIdx !== -1) {
    throw new Error(`Patch rejected on ${filePath}: oldText matched multiple locations (must be unique).`);
  }
  const updated =
    originalContent.slice(0, firstIdx) +
    newText +
    originalContent.slice(firstIdx + oldText.length);
  const byteLength = new TextEncoder().encode(updated).byteLength;
  if (byteLength > maxFileBytes) {
    const limitLabel = maxFileBytes === MAX_FILE_BYTES ? "512 KiB" : `${Math.round(maxFileBytes / 1024)} KiB`;
    throw new Error(
      `Patch rejected on ${filePath}: resulting file size (${byteLength} bytes) exceeds ${limitLabel} limit.`,
    );
  }
  return updated;
}

export function validatePatchMetadata(
  proposal: PatchProposal,
  defaultBranch: string,
  requiredPrefix = DEFAULT_BRANCH_PREFIX,
  policy: AgentModePolicy = GUARDED_POLICY,
): void {
  validateTargetBranch(proposal.branch, defaultBranch, requiredPrefix, policy.requireBranchPrefix);

  if (!proposal.edits.length) {
    throw new Error("Patch proposal must include at least one file edit.");
  }

  const uniquePaths = new Set<string>();
  const createdPaths = new Set<string>();
  const encoder = new TextEncoder();
  const limitLabel =
    policy.maxFileBytes === MAX_FILE_BYTES
      ? "512 KiB"
      : `${Math.round(policy.maxFileBytes / 1024)} KiB`;

  for (const edit of proposal.edits) {
    const normalized = normalizeRepoPath(edit.path);
    const check = isBlockedPath(normalized);
    if (check.blocked) {
      throw new Error(check.reason ?? `Blocked path: ${normalized}`);
    }
    if (edit.create) {
      if (!policy.allowCreateFiles) {
        throw new Error(`Creating new file '${normalized}' requires Full Agentic mode.`);
      }
      if (uniquePaths.has(normalized) || createdPaths.has(normalized)) {
        throw new Error(`Duplicate create for file path in single atomic patch: ${normalized}`);
      }
      createdPaths.add(normalized);
    }
    uniquePaths.add(normalized);

    if (encoder.encode(edit.newText).byteLength > policy.maxFileBytes) {
      throw new Error(`Patch payload for ${normalized} exceeds ${limitLabel} limit.`);
    }
  }

  if (uniquePaths.size > policy.maxFilesPerPatch) {
    throw new Error(
      `Patch proposal touches ${uniquePaths.size} files, exceeding the max of ${policy.maxFilesPerPatch}.`,
    );
  }
}

export async function executeGuardedPatch(
  proposal: PatchProposal,
  client: GitHubWriteClient,
  requiredPrefix = DEFAULT_BRANCH_PREFIX,
  policy: AgentModePolicy = GUARDED_POLICY,
): Promise<GuardedCommitResult> {
  const defaultBranch = await client.getDefaultBranch(proposal.owner, proposal.repo);
  validatePatchMetadata(proposal, defaultBranch, requiredPrefix, policy);

  const baseBranch = proposal.baseBranch?.trim() || defaultBranch;
  const existingBranchSha = await client.getRefSha(proposal.owner, proposal.repo, proposal.branch);
  const baseSha = existingBranchSha ?? (await client.getRefSha(proposal.owner, proposal.repo, baseBranch));
  if (!baseSha) {
    throw new Error(`Unable to resolve base branch '${baseBranch}' in ${proposal.owner}/${proposal.repo}.`);
  }

  // Phase 1: Validate and compute ALL updated contents in memory (zero-or-all atomicity).
  // Supports multiple sequential edit hunks targeting the same file path in one call.
  const stagedMap = new Map<string, string>();
  for (const edit of proposal.edits) {
    const normalizedPath = normalizeRepoPath(edit.path);
    if (edit.create && policy.allowCreateFiles) {
      stagedMap.set(normalizedPath, edit.newText);
      continue;
    }
    const baseContent =
      stagedMap.get(normalizedPath) ??
      (await client.getFileContent(proposal.owner, proposal.repo, normalizedPath, baseSha));
    const updatedContent = applyUniquePatch(
      normalizedPath,
      baseContent,
      edit.oldText ?? "",
      edit.newText,
      policy.maxFileBytes,
    );
    stagedMap.set(normalizedPath, updatedContent);
  }
  const stagedFiles = [...stagedMap.entries()].map(([path, content]) => ({ path, content }));

  // Phase 2: Write blobs, tree, commit, non-force ref update, and PR
  const treeEntries: Array<{ path: string; sha: string }> = [];
  for (const file of stagedFiles) {
    const blobSha = await client.createBlob(proposal.owner, proposal.repo, file.content);
    treeEntries.push({ path: file.path, sha: blobSha });
  }
  const treeSha = await client.createTree(proposal.owner, proposal.repo, baseSha, treeEntries);
  const commitSha = await client.createCommit(
    proposal.owner,
    proposal.repo,
    proposal.commitMessage,
    treeSha,
    baseSha,
  );
  await client.upsertBranchRef(proposal.owner, proposal.repo, proposal.branch, commitSha, {
    force: false,
    exists: existingBranchSha !== null,
  });

  const pr = await client.findOrCreateDraftPr(
    proposal.owner,
    proposal.repo,
    proposal.branch,
    baseBranch,
    proposal.prTitle,
    proposal.prBody ??
      (policy.draftPr
        ? "Automated Draft PR created via PocketCursor guardrail."
        : "Automated PR created via PocketCursor Full Agentic mode."),
    policy.draftPr,
  );

  return {
    branch: proposal.branch,
    baseBranch,
    commitSha,
    pullRequestNumber: pr.number,
    pullRequestUrl: pr.htmlUrl,
    draft: policy.draftPr,
    mode: policy.mode,
    filesUpdated: stagedFiles.map((f) => f.path),
  };
}
