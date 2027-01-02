import {
  type AgentBusMaintenanceResult,
  maybeSendBusWakePing,
  postAgentMessage,
  runAgentBusMaintenance,
} from "./agent-bus";
import type { Env } from "./env";
import { mintReadOnlyRepoToken } from "./github-app";
import { RestGitHubClient } from "./github-client";
import { runWorkersAiScout } from "./scout";

export const DEFAULT_SWEEP_REPOS = ["roviesegubre/pocketcursor", "JohnRovieSegubre/inkdrop"];
export const NIGHTLY_SWEEP_UTC_HOUR = 8; // ~02:00 CST / 03:00 CDT
const STALE_REVIEW_MS = 6 * 60 * 60 * 1000;
const KV_LOCK_TTL_SEC = 60 * 60 * 48;

export interface SweepRepoRef {
  owner: string;
  repo: string;
}

export interface SweepOpenPr {
  repo: string;
  number: number;
  title: string;
  draft: boolean;
  headRef: string;
  htmlUrl: string;
  checks: string;
}

export interface SweepTaskAlert {
  id: string;
  threadId: string;
  toAddress: string;
  status: string;
  title: string | null;
  updatedAt: string | null;
}

export interface NightlySweepResult {
  checkedAt: string;
  trigger: "cron" | "manual";
  skipped?: "already_ran_today" | "outside_window";
  needsAttention: boolean;
  notifiedMainUpdate: boolean;
  reposChecked: string[];
  repoErrors: Array<{ repo: string; error: string }>;
  openPrs: SweepOpenPr[];
  staleTasks: SweepTaskAlert[];
  maintenance: AgentBusMaintenanceResult | null;
  summary: string;
}

export interface NightlySweepOptions {
  trigger?: "cron" | "manual";
  repos?: string[];
  notify?: boolean;
  force?: boolean;
  skipMaintenance?: boolean;
  precomputedMaintenance?: AgentBusMaintenanceResult;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export function parseSweepRepos(env: Env, overrideRepos?: string[]): SweepRepoRef[] {
  const rawList =
    overrideRepos && overrideRepos.length > 0
      ? overrideRepos
      : env.SWEEP_REPOS?.trim()
        ? env.SWEEP_REPOS.split(",")
        : DEFAULT_SWEEP_REPOS;

  const seen = new Set<string>();
  const repos: SweepRepoRef[] = [];
  for (const item of rawList) {
    const cleaned = item.trim();
    const parts = cleaned.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
    const key = `${parts[0]}/${parts[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push({ owner: parts[0], repo: parts[1] });
  }
  return repos;
}

export function getSweepDateKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function isNightlySweepWindow(nowMs = Date.now()): boolean {
  const d = new Date(nowMs);
  return d.getUTCHours() === NIGHTLY_SWEEP_UTC_HOUR && d.getUTCMinutes() < 15;
}

function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes("T") ? trimmed : `${trimmed.replace(" ", "T")}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

async function queryStaleTasks(db: D1Database, nowMs: number): Promise<SweepTaskAlert[]> {
  try {
    const res = await db
      .prepare(
        "SELECT id, thread_id, to_address, status, title, updated_at FROM agent_tasks WHERE status IN ('blocked', 'pending_review', 'needs_human') ORDER BY updated_at ASC LIMIT 25",
      )
      .all<{
        id: string;
        thread_id: string;
        to_address: string;
        status: string;
        title: string | null;
        updated_at: string | null;
      }>();

    const alerts: SweepTaskAlert[] = [];
    for (const row of res.results) {
      if (row.status === "blocked" || row.status === "needs_human") {
        alerts.push({
          id: row.id,
          threadId: row.thread_id,
          toAddress: row.to_address,
          status: row.status,
          title: row.title,
          updatedAt: row.updated_at,
        });
        continue;
      }
      const updatedMs = parseTimestampMs(row.updated_at);
      if (updatedMs !== null && nowMs - updatedMs >= STALE_REVIEW_MS) {
        alerts.push({
          id: row.id,
          threadId: row.thread_id,
          toAddress: row.to_address,
          status: row.status,
          title: row.title,
          updatedAt: row.updated_at,
        });
      }
    }
    return alerts;
  } catch {
    return [];
  }
}

function formatPlainSummary(result: {
  maintenance: AgentBusMaintenanceResult | null;
  staleTasks: SweepTaskAlert[];
  openPrs: SweepOpenPr[];
  repoErrors: Array<{ repo: string; error: string }>;
}): string {
  const lines: string[] = [];
  const requeued = result.maintenance?.expiredLeasesRequeued ?? [];
  if (requeued.length > 0) {
    lines.push(`- Expired task leases re-queued: ${requeued.join(", ")}`);
  }
  for (const task of result.staleTasks.slice(0, 8)) {
    lines.push(
      `- Task \`${task.id}\` (${task.status}, \`${task.toAddress}\`, thread \`${task.threadId}\`): ${task.title ?? "untitled"}`,
    );
  }
  for (const pr of result.openPrs.slice(0, 10)) {
    const label = pr.draft ? "draft" : "ready";
    lines.push(`- ${pr.repo}#${pr.number} (${label}, checks: ${pr.checks}): ${pr.title}`);
  }
  for (const err of result.repoErrors) {
    lines.push(`- Repo check error on ${err.repo}: ${err.error}`);
  }
  return lines.length > 0 ? lines.join("\n") : "Clean: no expired leases, stale tasks, or open PRs.";
}

/**
 * Strictly read-only nightly & on-demand sweep.
 * Reuses runAgentBusMaintenance, RestGitHubClient (read-only token), and free-tier Workers AI scout.
 * Never merges PRs, modifies branches, or exposes secrets.
 */
export async function runNightlySweep(
  db: D1Database,
  env: Env,
  options?: NightlySweepOptions,
): Promise<NightlySweepResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const trigger = options?.trigger ?? "manual";
  const fetchImpl = options?.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const dateKey = getSweepDateKey(nowMs);
  const lockKey = `nightly_sweep:last_run:${dateKey}`;

  if (trigger === "cron" && !options?.force) {
    if (!isNightlySweepWindow(nowMs)) {
      return {
        checkedAt,
        trigger,
        skipped: "outside_window",
        needsAttention: false,
        notifiedMainUpdate: false,
        reposChecked: [],
        repoErrors: [],
        openPrs: [],
        staleTasks: [],
        maintenance: null,
        summary: "Skipped: outside nightly sweep window.",
      };
    }
    const alreadyRan = await env.OAUTH_KV.get(lockKey);
    if (alreadyRan) {
      return {
        checkedAt,
        trigger,
        skipped: "already_ran_today",
        needsAttention: false,
        notifiedMainUpdate: false,
        reposChecked: [],
        repoErrors: [],
        openPrs: [],
        staleTasks: [],
        maintenance: null,
        summary: `Skipped: nightly sweep already ran for ${dateKey}.`,
      };
    }
    await env.OAUTH_KV.put(lockKey, checkedAt, { expirationTtl: KV_LOCK_TTL_SEC });
  }

  const maintenance =
    options?.precomputedMaintenance ??
    (options?.skipMaintenance ? null : await runAgentBusMaintenance(db, env, fetchImpl, nowMs));

  const staleTasks = await queryStaleTasks(db, nowMs);
  const repos = parseSweepRepos(env, options?.repos);
  const reposChecked: string[] = [];
  const repoErrors: Array<{ repo: string; error: string }> = [];
  const openPrs: SweepOpenPr[] = [];

  for (const { owner, repo } of repos) {
    const fullName = `${owner}/${repo}`;
    reposChecked.push(fullName);
    try {
      const minted = await mintReadOnlyRepoToken(env, owner, repo);
      const client = new RestGitHubClient(minted.token);
      // shortcut: single-page cap of 30 open PRs per repo; paginate if repos exceed 30 active PRs.
      const prs = await client.listOpenPullRequests(owner, repo, 30);
      for (const pr of prs) {
        openPrs.push({ repo: fullName, ...pr });
      }
    } catch (err) {
      repoErrors.push({
        repo: fullName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const needsAttention =
    (maintenance?.expiredLeasesRequeued.length ?? 0) > 0 ||
    staleTasks.length > 0 ||
    openPrs.length > 0 ||
    repoErrors.length > 0;

  const needsScout =
    (maintenance?.expiredLeasesRequeued.length ?? 0) > 0 ||
    staleTasks.length > 0 ||
    repoErrors.length > 0 ||
    openPrs.some((pr) => pr.checks.toLowerCase().includes("fail"));

  let summary = formatPlainSummary({ maintenance, staleTasks, openPrs, repoErrors });

  if (needsScout && env.AI) {
    try {
      const scoutRes = await runWorkersAiScout(env, {
        prompt:
          "Summarize these overnight Agent Bus and GitHub PR findings in 3-5 terse bullet lines with a recommended next action for each item. Do not invent facts.",
        contextText: summary,
      });
      if (scoutRes.mode === "workers_ai" && scoutRes.summary?.trim()) {
        summary = `${scoutRes.summary.trim()}\n\nDetails:\n${summary}`;
      }
    } catch {
      // Keep the deterministic plain summary if Workers AI fails or hits quota.
    }
  }

  let notifiedMainUpdate = false;
  const shouldNotify = options?.notify ?? trigger === "cron";
  if (shouldNotify && needsAttention) {
    const threadId = `thread-nightly-sweep-${dateKey}`;
    const posted = await postAgentMessage(db, {
      fromAddress: "pocketcursor-sweep",
      toAddress: "main-update",
      threadId,
      title: `Overnight Sweep (${dateKey}): Action Needed`,
      body: summary,
      createTask: false,
      wake: true,
    });
    const wake = await maybeSendBusWakePing(env, posted, fetchImpl, { db, nowMs });
    notifiedMainUpdate = wake.sent;
  }

  return {
    checkedAt,
    trigger,
    needsAttention,
    notifiedMainUpdate,
    reposChecked,
    repoErrors,
    openPrs,
    staleTasks,
    maintenance,
    summary,
  };
}
