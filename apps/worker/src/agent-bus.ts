import type { Env } from "./env";

export type WakeMode = "manual" | "email" | "poll";
export type AgentTaskStatus =
  | "pending"
  | "in_progress"
  | "blocked"
  | "pending_review"
  | "done"
  | "needs_human";

export const DEFAULT_MAX_HOPS = 3;
export const HARD_MAX_HOPS = 5;
export const HOP_WARNING_RATIO = 0.8;
export const DEFAULT_WAKE_COOLDOWN_SEC = 900;

const ADDRESS_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export interface AgentDirectoryEntry {
  address: string;
  description: string;
  wake_mode: WakeMode;
  trigger_tag: string;
  last_woken_at?: string | null;
  wake_cooldown_sec?: number;
  updated_at: string;
}

export interface WakePingResult {
  sent: boolean;
  status?: number;
  reason?: string;
  wakeDeferred?: boolean;
  nextEligibleWakeAt?: string | null;
  cooldownRemainingSec?: number;
}

export interface AgentWakeCooldownInfo {
  address: string;
  inCooldown: boolean;
  lastWokenAt: string | null;
  wakeCooldownSec: number;
  nextEligibleWakeAt: string | null;
  cooldownRemainingSec: number;
}

export function parseSqliteTimestampMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes("T") ? trimmed : `${trimmed.replace(" ", "T")}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function getAgentWakeCooldown(
  db: D1Database,
  address: string,
  nowMs = Date.now(),
): Promise<AgentWakeCooldownInfo> {
  const normalized = normalizeAddress(address);
  const row = await db
    .prepare("SELECT last_woken_at, wake_cooldown_sec FROM agent_directory WHERE address = ?")
    .bind(normalized)
    .first<{ last_woken_at?: string | null; wake_cooldown_sec?: number | null }>();

  const wakeCooldownSec =
    typeof row?.wake_cooldown_sec === "number" && row.wake_cooldown_sec >= 0
      ? Math.floor(row.wake_cooldown_sec)
      : DEFAULT_WAKE_COOLDOWN_SEC;
  const lastWokenAt = row?.last_woken_at ?? null;
  const lastWokenMs = parseSqliteTimestampMs(lastWokenAt);
  if (lastWokenMs === null || wakeCooldownSec === 0) {
    return {
      address: normalized,
      inCooldown: false,
      lastWokenAt,
      wakeCooldownSec,
      nextEligibleWakeAt: null,
      cooldownRemainingSec: 0,
    };
  }

  const nextEligibleMs = lastWokenMs + wakeCooldownSec * 1000;
  if (nowMs < nextEligibleMs) {
    return {
      address: normalized,
      inCooldown: true,
      lastWokenAt,
      wakeCooldownSec,
      nextEligibleWakeAt: new Date(nextEligibleMs).toISOString(),
      cooldownRemainingSec: Math.ceil((nextEligibleMs - nowMs) / 1000),
    };
  }

  return {
    address: normalized,
    inCooldown: false,
    lastWokenAt,
    wakeCooldownSec,
    nextEligibleWakeAt: null,
    cooldownRemainingSec: 0,
  };
}

export async function recordAgentWokenAt(
  db: D1Database,
  address: string,
): Promise<void> {
  const normalized = normalizeAddress(address);
  await db
    .prepare("UPDATE agent_directory SET last_woken_at = datetime('now') WHERE address = ?")
    .bind(normalized)
    .run();
}

export interface AgentTaskRow {
  id: string;
  thread_id: string;
  from_address: string;
  to_address: string;
  title: string;
  payload: string;
  status: AgentTaskStatus;
  depends_on: string | null;
  hop_count: number;
  max_hops: number;
  claimed_by: string | null;
  result_summary: string | null;
  requires_review?: number;
  reviewed_by?: string | null;
  review_notes?: string | null;
  wave_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentMessageRow {
  id: number;
  thread_id: string;
  task_id: string | null;
  from_address: string;
  to_address: string;
  body: string;
  hop_count: number;
  wave_id?: string | null;
  is_wake?: number;
  created_at: string;
}

export class AgentBusError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "AgentBusError";
    this.status = status;
  }
}

export function normalizeAddress(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (!ADDRESS_RE.test(cleaned)) {
    throw new AgentBusError(
      `Invalid agent address '${raw}'. Use 2-40 lowercase letters, digits, hyphens, or underscores (must start with a letter or digit).`,
      400,
    );
  }
  return cleaned;
}

export function buildTriggerTag(address: string): string {
  return `[PC-BUS] to:${normalizeAddress(address)}`;
}

export function clampMaxHops(requested?: number, hardCap = HARD_MAX_HOPS): number {
  if (requested === undefined || Number.isNaN(requested)) {
    return DEFAULT_MAX_HOPS;
  }
  return Math.max(1, Math.min(hardCap, Math.floor(requested)));
}

export function computeHopWarning(hopCount: number, maxHops: number): string | null {
  if (hopCount > maxHops) return null;
  const threshold = Math.ceil(maxHops * HOP_WARNING_RATIO);
  if (hopCount >= threshold) {
    return `Approaching hop limit (${hopCount}/${maxHops} hops used). Summarize progress or escalate to human soon.`;
  }
  return null;
}

export function requireBusDb(env: Env): D1Database {
  if (!env.COCKPIT_DB) {
    throw new AgentBusError("COCKPIT_DB is not configured on this Worker.", 503);
  }
  return env.COCKPIT_DB;
}

export async function registerAgent(
  db: D1Database,
  input: {
    address: string;
    description: string;
    wakeMode?: WakeMode;
  },
): Promise<AgentDirectoryEntry> {
  const address = normalizeAddress(input.address);
  const description = input.description.trim();
  if (!description) {
    throw new AgentBusError("description is required.", 400);
  }
  const wakeMode: WakeMode = input.wakeMode ?? "manual";
  const triggerTag = buildTriggerTag(address);

  await db
    .prepare(
      `INSERT INTO agent_directory (address, description, wake_mode, trigger_tag, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(address) DO UPDATE SET
         description = excluded.description,
         wake_mode = excluded.wake_mode,
         trigger_tag = excluded.trigger_tag,
         updated_at = datetime('now')`,
    )
    .bind(address, description, wakeMode, triggerTag)
    .run();

  const row = await db
    .prepare(
      "SELECT address, description, wake_mode, trigger_tag, updated_at FROM agent_directory WHERE address = ?",
    )
    .bind(address)
    .first<AgentDirectoryEntry>();

  return (
    row ?? {
      address,
      description,
      wake_mode: wakeMode,
      trigger_tag: triggerTag,
      updated_at: new Date().toISOString(),
    }
  );
}

export async function listAgentDirectory(db: D1Database): Promise<AgentDirectoryEntry[]> {
  const res = await db
    .prepare(
      "SELECT address, description, wake_mode, trigger_tag, last_woken_at, wake_cooldown_sec, updated_at FROM agent_directory ORDER BY address ASC",
    )
    .all<AgentDirectoryEntry>();
  return res.results;
}

export interface PostMessageResult {
  threadId: string;
  taskId: string | null;
  fromAddress: string;
  toAddress: string;
  hopCount: number;
  maxHops: number;
  hopLimitReached: boolean;
  hopWarning?: string | null;
  isWake: boolean;
  waveId?: string | null;
  shouldWake: boolean;
  triggerTag: string;
  taskStatus: AgentTaskStatus | null;
}

export interface AgentMessageContext {
  repo?: string;
  branch?: string;
  prNumber?: number;
  commitSha?: string;
}

export function formatBodyWithContext(body: string, context?: AgentMessageContext): string {
  const trimmed = body.trim();
  if (!context) return trimmed;
  const parts: string[] = [];
  if (context.repo?.trim()) parts.push(`repo=${context.repo.trim()}`);
  if (context.branch?.trim()) parts.push(`branch=${context.branch.trim()}`);
  if (typeof context.prNumber === "number" && Number.isInteger(context.prNumber) && context.prNumber > 0) {
    parts.push(`pr=#${context.prNumber}`);
  }
  if (context.commitSha?.trim()) parts.push(`commit=${context.commitSha.trim()}`);
  if (parts.length === 0) return trimmed;
  return `[Context: ${parts.join(" | ")}]\n\n${trimmed}`;
}

export async function postAgentMessage(
  db: D1Database,
  input: {
    fromAddress: string;
    toAddress: string;
    threadId?: string;
    title?: string;
    body: string;
    maxHops?: number;
    hopCountOverride?: number;
    waveId?: string;
    dependsOn?: string;
    createTask?: boolean;
    requiresReview?: boolean;
    wake?: boolean;
    repo?: string;
    branch?: string;
    prNumber?: number;
    commitSha?: string;
  },
): Promise<PostMessageResult> {
  const fromAddress = normalizeAddress(input.fromAddress);
  const toAddress = normalizeAddress(input.toAddress);
  const rawBody = input.body.trim();
  if (!rawBody) {
    throw new AgentBusError("Message body is required.", 400);
  }
  const body = formatBodyWithContext(rawBody, {
    repo: input.repo,
    branch: input.branch,
    prNumber: input.prNumber,
    commitSha: input.commitSha,
  });

  const threadId = input.threadId?.trim() || `thread-${crypto.randomUUID().slice(0, 8)}`;
  const isGroupThread = threadId.startsWith("group-");
  const createTask = input.createTask ?? true;
  const requestedWake = input.wake ?? createTask;
  const isWake = requestedWake ? 1 : 0;
  const waveId = input.waveId?.trim() || null;

  let groupMaxHops: number | null = null;
  if (isGroupThread) {
    const groupRow = await db
      .prepare("SELECT max_hops FROM agent_groups WHERE thread_id = ?")
      .bind(threadId)
      .first<{ max_hops: number }>();
    if (typeof groupRow?.max_hops === "number" && Number.isFinite(groupRow.max_hops)) {
      groupMaxHops = groupRow.max_hops;
    }
  }

  const maxHops = isGroupThread
    ? clampGroupMaxHops(input.maxHops ?? groupMaxHops ?? undefined)
    : clampMaxHops(input.maxHops, HARD_MAX_HOPS);

  let hopCount: number;
  if (typeof input.hopCountOverride === "number" && Number.isFinite(input.hopCountOverride)) {
    hopCount = Math.max(0, Math.floor(input.hopCountOverride));
  } else {
    const prev = await db
      .prepare(
        "SELECT MAX(hop_count) AS max_hop FROM agent_messages WHERE thread_id = ? AND is_wake = 1",
      )
      .bind(threadId)
      .first<{ max_hop: number | null }>();
    const prevWakeHop = prev?.max_hop ?? 0;
    // Silent replies (wake: false) cannot trigger ping-pong loops, so they do not consume wake hops.
    hopCount = requestedWake ? prevWakeHop + 1 : prevWakeHop;
  }

  const hopLimitReached = requestedWake && hopCount > maxHops;
  const hopWarning = requestedWake ? computeHopWarning(hopCount, maxHops) : null;
  const requiresReview = input.requiresReview ? 1 : 0;
  const taskId = createTask ? `task-${crypto.randomUUID().slice(0, 8)}` : null;

  let taskStatus: AgentTaskStatus | null = null;
  if (createTask && taskId) {
    const dependsOn = input.dependsOn?.trim() || null;
    if (hopLimitReached) {
      taskStatus = "needs_human";
    } else if (dependsOn) {
      const parent = await db
        .prepare("SELECT status FROM agent_tasks WHERE id = ?")
        .bind(dependsOn)
        .first<{ status: AgentTaskStatus }>();
      taskStatus = parent?.status === "done" ? "pending" : "blocked";
    } else {
      taskStatus = "pending";
    }

    const title = (input.title?.trim() || rawBody.slice(0, 80)).trim();
    await db
      .prepare(
        `INSERT INTO agent_tasks (
           id, thread_id, from_address, to_address, title, payload, status, depends_on, hop_count, max_hops, requires_review, wave_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        taskId,
        threadId,
        fromAddress,
        toAddress,
        title,
        body,
        taskStatus,
        dependsOn,
        hopCount,
        maxHops,
        requiresReview,
        waveId,
      )
      .run();
  }

  await db
    .prepare(
      `INSERT INTO agent_messages (thread_id, task_id, from_address, to_address, body, hop_count, wave_id, is_wake)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(threadId, taskId, fromAddress, toAddress, body, hopCount, waveId, isWake)
    .run();

  const triggerTag = buildTriggerTag(toAddress);
  const shouldWake = requestedWake && !hopLimitReached && taskStatus !== "blocked";

  return {
    threadId,
    taskId,
    fromAddress,
    toAddress,
    hopCount,
    maxHops,
    hopLimitReached,
    hopWarning,
    isWake: requestedWake,
    waveId,
    shouldWake,
    triggerTag,
    taskStatus,
  };
}

export async function claimAgentTask(
  db: D1Database,
  input: {
    claimedBy: string;
    taskId?: string;
    toAddress?: string;
  },
): Promise<{ claimed: boolean; idempotent?: boolean; task: AgentTaskRow | null; reason?: string }> {
  const claimedBy = normalizeAddress(input.claimedBy);

  let candidate: AgentTaskRow | null = null;

  if (input.toAddress?.trim()) {
    const requestedTarget = normalizeAddress(input.toAddress);
    if (requestedTarget !== claimedBy) {
      return {
        claimed: false,
        task: null,
        reason: `Role '${claimedBy}' cannot claim tasks addressed to '${requestedTarget}'.`,
      };
    }
  }

  if (input.taskId?.trim()) {
    candidate = await db
      .prepare("SELECT * FROM agent_tasks WHERE id = ?")
      .bind(input.taskId.trim())
      .first<AgentTaskRow>();
    if (!candidate) {
      return { claimed: false, task: null, reason: `Task '${input.taskId}' not found.` };
    }
    if (candidate.to_address !== claimedBy) {
      return {
        claimed: false,
        task: candidate,
        reason: `Task '${candidate.id}' is addressed to '${candidate.to_address}', not '${claimedBy}'.`,
      };
    }
    if (candidate.status === "in_progress" && candidate.claimed_by === claimedBy) {
      return {
        claimed: true,
        idempotent: true,
        task: candidate,
      };
    }
    if (candidate.status !== "pending" && candidate.status !== "blocked") {
      return {
        claimed: false,
        task: candidate,
        reason: `Task '${candidate.id}' is already '${candidate.status}'.`,
      };
    }
  } else {
    const target = claimedBy;
    const rows = await db
      .prepare(
        `SELECT * FROM agent_tasks
         WHERE to_address = ? AND status IN ('pending', 'blocked')
         ORDER BY created_at ASC LIMIT 20`,
      )
      .bind(target)
      .all<AgentTaskRow>();

    for (const row of rows.results) {
      if (!row.depends_on) {
        candidate = row;
        break;
      }
      const dep = await db
        .prepare("SELECT status FROM agent_tasks WHERE id = ?")
        .bind(row.depends_on)
        .first<{ status: AgentTaskStatus }>();
      if (dep?.status === "done") {
        candidate = row;
        break;
      }
    }

    if (!candidate) {
      return {
        claimed: false,
        task: null,
        reason: `No unblocked pending tasks for '${target}'.`,
      };
    }
  }

  if (candidate.depends_on) {
    const dep = await db
      .prepare("SELECT status FROM agent_tasks WHERE id = ?")
      .bind(candidate.depends_on)
      .first<{ status: AgentTaskStatus }>();
    if (dep?.status !== "done") {
      return {
        claimed: false,
        task: candidate,
        reason: `Task '${candidate.id}' is blocked on '${candidate.depends_on}' (status: ${dep?.status ?? "missing"}).`,
      };
    }
  }

  const update = await db
    .prepare(
      `UPDATE agent_tasks
       SET status = 'in_progress', claimed_by = ?, updated_at = datetime('now')
       WHERE id = ? AND to_address = ? AND status IN ('pending', 'blocked')`,
    )
    .bind(claimedBy, candidate.id, claimedBy)
    .run();

  if ((update.meta?.changes ?? 0) === 0) {
    return {
      claimed: false,
      task: null,
      reason: `Task '${candidate.id}' was already claimed by another worker.`,
    };
  }

  const claimedRow = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(candidate.id)
    .first<AgentTaskRow>();

  return { claimed: true, task: claimedRow };
}

export interface UnblockedDependentResult {
  taskId: string;
  threadId: string;
  toAddress: string;
  fromAddress: string;
  hopCount: number;
  wake: WakePingResult;
}

export async function unblockAndWakeDependents(
  db: D1Database,
  parentTaskId: string,
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<UnblockedDependentResult[]> {
  const childrenRes = await db
    .prepare(
      `SELECT * FROM agent_tasks
       WHERE depends_on = ? AND status = 'blocked'
       ORDER BY created_at ASC`,
    )
    .bind(parentTaskId)
    .all<AgentTaskRow>();

  const unblocked: UnblockedDependentResult[] = [];
  for (const child of childrenRes.results) {
    const upd = await db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'pending', updated_at = datetime('now')
         WHERE id = ? AND status = 'blocked'`,
      )
      .bind(child.id)
      .run();

    if ((upd.meta?.changes ?? 0) === 0) continue;

    const hopLimitReached = child.hop_count > child.max_hops;
    const wake = env
      ? await maybeSendBusWakePing(
          env,
          {
            threadId: child.thread_id,
            taskId: child.id,
            fromAddress: child.from_address,
            toAddress: child.to_address,
            hopCount: child.hop_count,
            maxHops: child.max_hops,
            hopLimitReached,
            hopWarning: computeHopWarning(child.hop_count, child.max_hops),
            isWake: true,
            waveId: child.wave_id ?? null,
            shouldWake: !hopLimitReached,
            triggerTag: buildTriggerTag(child.to_address),
            taskStatus: "pending",
          },
          fetchImpl,
        )
      : { sent: false, reason: "webhook_not_configured" };

    unblocked.push({
      taskId: child.id,
      threadId: child.thread_id,
      toAddress: child.to_address,
      fromAddress: child.from_address,
      hopCount: child.hop_count,
      wake,
    });
  }

  return unblocked;
}

export interface AgentGroupWaveRow {
  wave_id: string;
  group_id: string;
  thread_id: string;
  coordinator_address: string;
  title: string | null;
  on_wave_complete_wake: number;
  coordinator_notified_at: string | null;
  created_at: string;
}

export interface WaveCompleteNotification {
  waveId: string;
  coordinatorAddress: string;
  notified: boolean;
  wake: WakePingResult;
}

export async function maybeNotifyCoordinatorOnWaveComplete(
  db: D1Database,
  task: AgentTaskRow,
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<WaveCompleteNotification | null> {
  const waveId = task.wave_id?.trim();
  if (!waveId) return null;

  const wave = await db
    .prepare("SELECT * FROM agent_group_waves WHERE wave_id = ?")
    .bind(waveId)
    .first<AgentGroupWaveRow>();
  if (!wave || wave.on_wave_complete_wake !== 1 || wave.coordinator_notified_at) {
    return null;
  }

  const remainingRow = await db
    .prepare("SELECT COUNT(*) AS remaining FROM agent_tasks WHERE wave_id = ? AND status != 'done'")
    .bind(waveId)
    .first<{ remaining: number }>();
  if ((remainingRow?.remaining ?? 0) > 0) {
    return null;
  }

  // Atomic quorum claim so concurrent final completions only notify coordinator once.
  const claim = await db
    .prepare(
      "UPDATE agent_group_waves SET coordinator_notified_at = datetime('now') WHERE wave_id = ? AND coordinator_notified_at IS NULL",
    )
    .bind(waveId)
    .run();
  if ((claim.meta?.changes ?? 0) === 0) {
    return null;
  }

  const summaryPosted: PostMessageResult = {
    threadId: wave.thread_id,
    taskId: null,
    fromAddress: "agent-bus",
    toAddress: wave.coordinator_address,
    hopCount: task.hop_count,
    maxHops: task.max_hops,
    hopLimitReached: false,
    isWake: true,
    waveId,
    shouldWake: true,
    triggerTag: buildTriggerTag(wave.coordinator_address),
    taskStatus: null,
  };
  const wake = env
    ? await maybeSendBusWakePing(env, summaryPosted, fetchImpl)
    : { sent: false, reason: "webhook_not_configured" };

  return {
    waveId,
    coordinatorAddress: wave.coordinator_address,
    notified: true,
    wake,
  };
}

export async function completeAgentTask(
  db: D1Database,
  input: {
    taskId: string;
    resultSummary: string;
    status?: "done" | "needs_human";
  },
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<
  AgentTaskRow & {
    awaitingReview: boolean;
    unblockedDependents: UnblockedDependentResult[];
    waveCompleted: WaveCompleteNotification | null;
  }
> {
  const requestedStatus = input.status ?? "done";
  const summary = input.resultSummary.trim();
  if (!summary) {
    throw new AgentBusError("resultSummary is required.", 400);
  }

  const taskId = input.taskId.trim();
  const existing = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(taskId)
    .first<AgentTaskRow>();

  if (!existing) {
    throw new AgentBusError(`Task '${input.taskId}' not found.`, 404);
  }

  const awaitingReview = requestedStatus === "done" && existing.requires_review === 1;
  const effectiveStatus: AgentTaskStatus = awaitingReview ? "pending_review" : requestedStatus;

  const res = await db
    .prepare(
      `UPDATE agent_tasks
       SET status = ?, result_summary = ?, updated_at = datetime('now')
       WHERE id = ?`,
    )
    .bind(effectiveStatus, summary, taskId)
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    throw new AgentBusError(`Task '${input.taskId}' not found.`, 404);
  }

  const row = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(taskId)
    .first<AgentTaskRow>();

  if (!row) {
    throw new AgentBusError(`Task '${input.taskId}' not found after update.`, 404);
  }

  const unblockedDependents =
    effectiveStatus === "done"
      ? await unblockAndWakeDependents(db, row.id, env, fetchImpl)
      : [];

  const waveCompleted =
    effectiveStatus === "done"
      ? await maybeNotifyCoordinatorOnWaveComplete(db, row, env, fetchImpl)
      : null;

  return {
    ...row,
    awaitingReview,
    unblockedDependents,
    waveCompleted,
  };
}

export interface ReviewTaskResult {
  task: AgentTaskRow;
  decision: "approve" | "request_changes";
  reviewedBy: string;
  unblockedDependents: UnblockedDependentResult[];
  waveCompleted?: WaveCompleteNotification | null;
  wake?: WakePingResult;
}

export async function reviewAgentTask(
  db: D1Database,
  input: {
    taskId: string;
    reviewerAddress: string;
    decision: "approve" | "request_changes";
    notes: string;
    wake?: boolean;
  },
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<ReviewTaskResult> {
  const taskId = input.taskId.trim();
  const reviewerAddress = normalizeAddress(input.reviewerAddress);
  const notes = input.notes.trim();
  if (!notes) {
    throw new AgentBusError("Review notes are required.", 400);
  }

  const task = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(taskId)
    .first<AgentTaskRow>();

  if (!task) {
    throw new AgentBusError(`Task '${input.taskId}' not found.`, 404);
  }
  if (task.status !== "pending_review") {
    throw new AgentBusError(
      `Task '${task.id}' is '${task.status}', not 'pending_review'.`,
      409,
    );
  }
  if (reviewerAddress !== "human" && reviewerAddress === task.to_address) {
    throw new AgentBusError(
      `Agent '${reviewerAddress}' cannot review its own task '${task.id}'.`,
      403,
    );
  }

  const group = await db
    .prepare("SELECT * FROM agent_groups WHERE thread_id = ?")
    .bind(task.thread_id)
    .first<AgentGroupRow>();

  if (group) {
    if (reviewerAddress !== "human") {
      const member = await db
        .prepare(
          "SELECT group_id, agent_address, role_in_group, added_at FROM agent_group_members WHERE group_id = ? AND agent_address = ?",
        )
        .bind(group.id, reviewerAddress)
        .first<AgentGroupMemberRow>();
      if (!member || (member.role_in_group !== "lead" && member.role_in_group !== "reviewer")) {
        throw new AgentBusError(
          `Only a group 'lead', 'reviewer', or 'human' can review tasks in group '${group.id}'.`,
          403,
        );
      }
    }
  } else if (reviewerAddress !== "human" && reviewerAddress !== task.from_address) {
    throw new AgentBusError(
      `Only the task requester ('${task.from_address}') or 'human' can review task '${task.id}'.`,
      403,
    );
  }

  if (input.decision === "approve") {
    await db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'done', reviewed_by = ?, review_notes = ?, updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(reviewerAddress, notes, task.id)
      .run();

    const updated = await db
      .prepare("SELECT * FROM agent_tasks WHERE id = ?")
      .bind(task.id)
      .first<AgentTaskRow>();
    if (!updated) {
      throw new AgentBusError(`Task '${task.id}' not found after approval.`, 404);
    }

    const unblockedDependents = await unblockAndWakeDependents(db, task.id, env, fetchImpl);
    const waveCompleted = await maybeNotifyCoordinatorOnWaveComplete(db, updated, env, fetchImpl);
    return {
      task: updated,
      decision: "approve",
      reviewedBy: reviewerAddress,
      unblockedDependents,
      waveCompleted,
    };
  }

  // request_changes: reopen task as pending, clear claimed_by, record review notes, and optionally wake assignee
  await db
    .prepare(
      `UPDATE agent_tasks
       SET status = 'pending', claimed_by = NULL, reviewed_by = ?, review_notes = ?, updated_at = datetime('now')
       WHERE id = ?`,
    )
    .bind(reviewerAddress, notes, task.id)
    .run();

  const updated = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(task.id)
    .first<AgentTaskRow>();
  if (!updated) {
    throw new AgentBusError(`Task '${task.id}' not found after review update.`, 404);
  }

  const shouldWakeAssignee = input.wake ?? true;
  const wake =
    shouldWakeAssignee && env
      ? await maybeSendBusWakePing(
          env,
          {
            threadId: updated.thread_id,
            taskId: updated.id,
            fromAddress: reviewerAddress,
            toAddress: updated.to_address,
            hopCount: updated.hop_count,
            maxHops: updated.max_hops,
            hopLimitReached: updated.hop_count > updated.max_hops,
            hopWarning: computeHopWarning(updated.hop_count, updated.max_hops),
            isWake: true,
            waveId: updated.wave_id ?? null,
            shouldWake: updated.hop_count <= updated.max_hops,
            triggerTag: buildTriggerTag(updated.to_address),
            taskStatus: "pending",
          },
          fetchImpl,
        )
      : { sent: false, reason: shouldWakeAssignee ? "webhook_not_configured" : "wake_disabled" };

  return {
    task: updated,
    decision: "request_changes",
    reviewedBy: reviewerAddress,
    unblockedDependents: [],
    wake,
  };
}

export async function readAgentThread(
  db: D1Database,
  threadId: string,
  waveId?: string,
): Promise<{ threadId: string; waveId: string | null; tasks: AgentTaskRow[]; messages: AgentMessageRow[] }> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    throw new AgentBusError("threadId is required.", 400);
  }
  const cleanWave = waveId?.trim() || null;

  const [tasksRes, messagesRes] = cleanWave
    ? await Promise.all([
        db
          .prepare("SELECT * FROM agent_tasks WHERE thread_id = ? AND wave_id = ? ORDER BY created_at ASC")
          .bind(trimmed, cleanWave)
          .all<AgentTaskRow>(),
        db
          .prepare("SELECT * FROM agent_messages WHERE thread_id = ? AND wave_id = ? ORDER BY id ASC")
          .bind(trimmed, cleanWave)
          .all<AgentMessageRow>(),
      ])
    : await Promise.all([
        db
          .prepare("SELECT * FROM agent_tasks WHERE thread_id = ? ORDER BY created_at ASC")
          .bind(trimmed)
          .all<AgentTaskRow>(),
        db
          .prepare("SELECT * FROM agent_messages WHERE thread_id = ? ORDER BY id ASC")
          .bind(trimmed)
          .all<AgentMessageRow>(),
      ]);

  return {
    threadId: trimmed,
    waveId: cleanWave,
    tasks: tasksRes.results,
    messages: messagesRes.results,
  };
}

export async function maybeSendBusWakePing(
  env: Env,
  posted: PostMessageResult,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  options?: { db?: D1Database; force?: boolean; nowMs?: number },
): Promise<WakePingResult> {
  if (!posted.shouldWake) {
    const reason = posted.hopLimitReached
      ? "hop_limit_reached"
      : posted.taskStatus === "blocked"
        ? "blocked"
        : "wake_disabled";
    return { sent: false, reason };
  }
  const db = options?.db ?? env.COCKPIT_DB;
  if (db && !options?.force) {
    try {
      const cooldown = await getAgentWakeCooldown(db, posted.toAddress, options?.nowMs);
      if (cooldown.inCooldown) {
        return {
          sent: false,
          reason: "wake_cooldown_deferred",
          wakeDeferred: true,
          nextEligibleWakeAt: cooldown.nextEligibleWakeAt,
          cooldownRemainingSec: cooldown.cooldownRemainingSec,
        };
      }
    } catch {
      // Fall through if an older schema lacks cooldown columns before migration 0006.
    }
  }
  const webhookUrl = env.BUS_WAKE_WEBHOOK_URL?.trim();
  if (!webhookUrl) {
    return { sent: false, reason: "webhook_not_configured" };
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (env.BUS_WAKE_WEBHOOK_SECRET?.trim()) {
    headers["X-PocketCursor-Bus-Secret"] = env.BUS_WAKE_WEBHOOK_SECRET.trim();
  }

  const res = await fetchImpl(webhookUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      to: posted.toAddress,
      from: posted.fromAddress,
      threadId: posted.threadId,
      taskId: posted.taskId,
      hop: posted.hopCount,
      triggerTag: posted.triggerTag,
      ...(env.BUS_WAKE_WEBHOOK_SECRET?.trim()
        ? { secret: env.BUS_WAKE_WEBHOOK_SECRET.trim() }
        : {}),
    }),
  });

  if (!res.ok) {
    return { sent: false, status: res.status, reason: `http_${res.status}` };
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (data.ok === false) {
        return {
          sent: false,
          status: res.status,
          reason:
            typeof data.error === "string" && data.error.trim()
              ? data.error.trim()
              : "webhook_returned_not_ok",
        };
      }
      if (db) {
        try {
          await recordAgentWokenAt(db, posted.toAddress);
        } catch {
          // Ignore if cooldown columns are not migrated yet.
        }
      }
      return { sent: true, status: res.status };
    } catch {
      return { sent: false, status: res.status, reason: "invalid_webhook_json" };
    }
  }

  if (contentType.includes("text/html")) {
    return {
      sent: false,
      status: res.status,
      reason: "webhook_returned_html_check_webapp_access",
    };
  }

  if (db) {
    try {
      await recordAgentWokenAt(db, posted.toAddress);
    } catch {
      // Ignore if cooldown columns are not migrated yet.
    }
  }
  return { sent: true, status: res.status };
}

export async function getAgentBusOverview(
  db: D1Database,
  limit = 25,
): Promise<{
  agents: AgentDirectoryEntry[];
  tasks: AgentTaskRow[];
  messages: AgentMessageRow[];
}> {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const [agentsRes, tasksRes, messagesRes] = await Promise.all([
    db
      .prepare(
        "SELECT address, description, wake_mode, trigger_tag, updated_at FROM agent_directory ORDER BY address ASC",
      )
      .all<AgentDirectoryEntry>(),
    db
      .prepare("SELECT * FROM agent_tasks ORDER BY updated_at DESC LIMIT ?")
      .bind(safeLimit)
      .all<AgentTaskRow>(),
    db
      .prepare("SELECT * FROM agent_messages ORDER BY id DESC LIMIT ?")
      .bind(safeLimit)
      .all<AgentMessageRow>(),
  ]);

  return {
    agents: agentsRes.results,
    tasks: tasksRes.results,
    messages: messagesRes.results,
  };
}

export type AgentGroupStatus = "active" | "paused" | "completed" | "archived";
export type GroupMemberRole = "lead" | "member" | "reviewer";
export type GroupArtifactKind = "pr" | "branch" | "commit" | "spec" | "doc" | "url" | "note";

export const GROUP_DEFAULT_MAX_HOPS = 10;
export const GROUP_HARD_MAX_HOPS = 25;

const GROUP_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const ARTIFACT_KEY_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export interface AgentGroupRow {
  id: string;
  name: string;
  goal: string;
  coordinator_address: string;
  thread_id: string;
  status: AgentGroupStatus;
  max_hops: number;
  created_at: string;
  updated_at: string;
}

export interface AgentGroupMemberRow {
  group_id: string;
  agent_address: string;
  role_in_group: GroupMemberRole;
  added_at: string;
}

export interface AgentGroupArtifactRow {
  id: string;
  group_id: string;
  artifact_key: string;
  kind: GroupArtifactKind;
  title: string;
  uri: string;
  summary: string | null;
  pinned_by: string;
  updated_at: string;
}

export interface AgentGroupSummary extends AgentGroupRow {
  members: AgentGroupMemberRow[];
  taskCounts: Record<AgentTaskStatus, number>;
}

export interface AgentGroupDetails extends AgentGroupSummary {
  artifacts: AgentGroupArtifactRow[];
  tasks: AgentTaskRow[];
  messages: AgentMessageRow[];
}

export function normalizeGroupId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!GROUP_ID_RE.test(cleaned)) {
    throw new AgentBusError(
      `Invalid group ID '${raw}'. Use 2-48 lowercase letters, digits, hyphens, or underscores.`,
      400,
    );
  }
  return cleaned;
}

export function normalizeArtifactKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!ARTIFACT_KEY_RE.test(cleaned)) {
    throw new AgentBusError(
      `Invalid artifact key '${raw}'. Use 2-64 lowercase letters, digits, dots, hyphens, or underscores.`,
      400,
    );
  }
  return cleaned;
}

export function clampGroupMaxHops(requested?: number): number {
  if (requested === undefined || Number.isNaN(requested)) {
    return GROUP_DEFAULT_MAX_HOPS;
  }
  return Math.max(1, Math.min(GROUP_HARD_MAX_HOPS, Math.floor(requested)));
}

function emptyTaskCounts(): Record<AgentTaskStatus, number> {
  return {
    pending: 0,
    in_progress: 0,
    blocked: 0,
    pending_review: 0,
    done: 0,
    needs_human: 0,
  };
}

export async function createAgentGroup(
  db: D1Database,
  input: {
    id?: string;
    name: string;
    goal: string;
    coordinatorAddress: string;
    members: Array<string | { address: string; roleInGroup?: GroupMemberRole }>;
    maxHops?: number;
  },
): Promise<AgentGroupSummary> {
  const name = input.name.trim();
  const goal = input.goal.trim();
  if (!name) throw new AgentBusError("Group name is required.", 400);
  if (!goal) throw new AgentBusError("Group goal is required.", 400);

  const coordinator = normalizeAddress(input.coordinatorAddress);
  const groupId = input.id?.trim()
    ? normalizeGroupId(input.id)
    : `group-${crypto.randomUUID().slice(0, 8)}`;
  const threadId = groupId.startsWith("group-") ? groupId : `group-${groupId}`;
  const maxHops = clampGroupMaxHops(input.maxHops);

  const memberMap = new Map<string, GroupMemberRole>();
  memberMap.set(coordinator, "lead");
  for (const item of input.members ?? []) {
    if (typeof item === "string") {
      const addr = normalizeAddress(item);
      if (!memberMap.has(addr)) memberMap.set(addr, "member");
    } else {
      const addr = normalizeAddress(item.address);
      const role: GroupMemberRole = item.roleInGroup ?? (addr === coordinator ? "lead" : "member");
      memberMap.set(addr, role);
    }
  }

  if (memberMap.size < 2) {
    throw new AgentBusError(
      "An agent group needs at least 2 distinct member addresses (coordinator + at least 1 peer agent).",
      400,
    );
  }

  await db
    .prepare(
      `INSERT INTO agent_groups (id, name, goal, coordinator_address, thread_id, status, max_hops)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`,
    )
    .bind(groupId, name, goal, coordinator, threadId, maxHops)
    .run();

  for (const [addr, role] of memberMap.entries()) {
    await db
      .prepare(
        `INSERT INTO agent_group_members (group_id, agent_address, role_in_group)
         VALUES (?, ?, ?)
         ON CONFLICT(group_id, agent_address) DO UPDATE SET role_in_group = excluded.role_in_group`,
      )
      .bind(groupId, addr, role)
      .run();
  }

  const created = await getAgentGroup(db, groupId);
  if (!created) {
    throw new AgentBusError(`Group '${groupId}' could not be loaded after creation.`, 500);
  }
  return {
    id: created.id,
    name: created.name,
    goal: created.goal,
    coordinator_address: created.coordinator_address,
    thread_id: created.thread_id,
    status: created.status,
    max_hops: created.max_hops,
    created_at: created.created_at,
    updated_at: created.updated_at,
    members: created.members,
    taskCounts: created.taskCounts,
  };
}

export async function listAgentGroups(
  db: D1Database,
  status?: AgentGroupStatus,
): Promise<AgentGroupSummary[]> {
  const groupsRes = status
    ? await db
        .prepare("SELECT * FROM agent_groups WHERE status = ? ORDER BY updated_at DESC LIMIT 30")
        .bind(status)
        .all<AgentGroupRow>()
    : await db
        .prepare("SELECT * FROM agent_groups ORDER BY updated_at DESC LIMIT 30")
        .all<AgentGroupRow>();

  const summaries: AgentGroupSummary[] = [];
  for (const group of groupsRes.results) {
    const [membersRes, tasksRes] = await Promise.all([
      db
        .prepare(
          "SELECT group_id, agent_address, role_in_group, added_at FROM agent_group_members WHERE group_id = ? ORDER BY agent_address ASC",
        )
        .bind(group.id)
        .all<AgentGroupMemberRow>(),
      db
        .prepare("SELECT status FROM agent_tasks WHERE thread_id = ?")
        .bind(group.thread_id)
        .all<{ status: AgentTaskStatus }>(),
    ]);
    const taskCounts = emptyTaskCounts();
    for (const row of tasksRes.results) {
      if (row.status in taskCounts) taskCounts[row.status] += 1;
    }
    summaries.push({
      ...group,
      members: membersRes.results,
      taskCounts,
    });
  }
  return summaries;
}

export async function listGroupArtifacts(
  db: D1Database,
  groupId: string,
): Promise<AgentGroupArtifactRow[]> {
  const id = normalizeGroupId(groupId);
  const res = await db
    .prepare(
      "SELECT * FROM agent_group_artifacts WHERE group_id = ? ORDER BY updated_at DESC",
    )
    .bind(id)
    .all<AgentGroupArtifactRow>();
  return res.results;
}

export async function pinGroupArtifact(
  db: D1Database,
  input: {
    groupId: string;
    key: string;
    kind?: GroupArtifactKind;
    title: string;
    uri: string;
    summary?: string;
    pinnedBy: string;
  },
): Promise<AgentGroupArtifactRow> {
  const groupId = normalizeGroupId(input.groupId);
  const artifactKey = normalizeArtifactKey(input.key);
  const pinnedBy = normalizeAddress(input.pinnedBy);
  const title = input.title.trim();
  const uri = input.uri.trim();
  const summary = input.summary?.trim() || null;
  const kind: GroupArtifactKind = input.kind ?? "url";

  if (!title) throw new AgentBusError("Artifact title is required.", 400);
  if (!uri) throw new AgentBusError("Artifact URI or reference is required.", 400);

  const group = await db
    .prepare("SELECT * FROM agent_groups WHERE id = ?")
    .bind(groupId)
    .first<AgentGroupRow>();
  if (!group) {
    throw new AgentBusError(`Group '${groupId}' not found.`, 404);
  }

  if (pinnedBy !== "human") {
    const member = await db
      .prepare(
        "SELECT group_id, agent_address, role_in_group, added_at FROM agent_group_members WHERE group_id = ? AND agent_address = ?",
      )
      .bind(groupId, pinnedBy)
      .first<AgentGroupMemberRow>();
    if (!member) {
      throw new AgentBusError(
        `Agent '${pinnedBy}' is not a member of group '${groupId}'.`,
        403,
      );
    }
  }

  const id = `art-${crypto.randomUUID().slice(0, 8)}`;
  await db
    .prepare(
      `INSERT INTO agent_group_artifacts (id, group_id, artifact_key, kind, title, uri, summary, pinned_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(group_id, artifact_key) DO UPDATE SET
         kind = excluded.kind,
         title = excluded.title,
         uri = excluded.uri,
         summary = excluded.summary,
         pinned_by = excluded.pinned_by,
         updated_at = datetime('now')`,
    )
    .bind(id, groupId, artifactKey, kind, title, uri, summary, pinnedBy)
    .run();

  await db
    .prepare("UPDATE agent_groups SET updated_at = datetime('now') WHERE id = ?")
    .bind(groupId)
    .run();

  const saved = await db
    .prepare(
      "SELECT * FROM agent_group_artifacts WHERE group_id = ? AND artifact_key = ?",
    )
    .bind(groupId, artifactKey)
    .first<AgentGroupArtifactRow>();

  return (
    saved ?? {
      id,
      group_id: groupId,
      artifact_key: artifactKey,
      kind,
      title,
      uri,
      summary,
      pinned_by: pinnedBy,
      updated_at: new Date().toISOString(),
    }
  );
}

export async function getAgentGroup(
  db: D1Database,
  groupId: string,
  waveId?: string,
): Promise<AgentGroupDetails | null> {
  const id = normalizeGroupId(groupId);
  const group = await db
    .prepare("SELECT * FROM agent_groups WHERE id = ?")
    .bind(id)
    .first<AgentGroupRow>();
  if (!group) return null;

  const [membersRes, artifacts, thread] = await Promise.all([
    db
      .prepare(
        "SELECT group_id, agent_address, role_in_group, added_at FROM agent_group_members WHERE group_id = ? ORDER BY agent_address ASC",
      )
      .bind(group.id)
      .all<AgentGroupMemberRow>(),
    listGroupArtifacts(db, group.id),
    readAgentThread(db, group.thread_id, waveId),
  ]);

  const taskCounts = emptyTaskCounts();
  for (const t of thread.tasks) {
    if (t.status in taskCounts) taskCounts[t.status] += 1;
  }

  return {
    ...group,
    members: membersRes.results,
    artifacts,
    taskCounts,
    tasks: thread.tasks,
    messages: thread.messages,
  };
}

export async function updateAgentGroup(
  db: D1Database,
  input: {
    groupId: string;
    goal?: string;
    status?: AgentGroupStatus;
    maxHops?: number;
    addMembers?: Array<string | { address: string; roleInGroup?: GroupMemberRole }>;
    removeMembers?: string[];
  },
): Promise<AgentGroupDetails> {
  const id = normalizeGroupId(input.groupId);
  const existing = await db
    .prepare("SELECT * FROM agent_groups WHERE id = ?")
    .bind(id)
    .first<AgentGroupRow>();
  if (!existing) {
    throw new AgentBusError(`Group '${id}' not found.`, 404);
  }

  const nextGoal = input.goal?.trim() || existing.goal;
  const nextStatus = input.status ?? existing.status;
  const nextMaxHops =
    input.maxHops !== undefined ? clampGroupMaxHops(input.maxHops) : existing.max_hops;

  await db
    .prepare(
      `UPDATE agent_groups
       SET goal = ?, status = ?, max_hops = ?, updated_at = datetime('now')
       WHERE id = ?`,
    )
    .bind(nextGoal, nextStatus, nextMaxHops, id)
    .run();

  for (const item of input.addMembers ?? []) {
    const addr = normalizeAddress(typeof item === "string" ? item : item.address);
    const role: GroupMemberRole =
      typeof item === "string" ? "member" : (item.roleInGroup ?? "member");
    await db
      .prepare(
        `INSERT INTO agent_group_members (group_id, agent_address, role_in_group)
         VALUES (?, ?, ?)
         ON CONFLICT(group_id, agent_address) DO UPDATE SET role_in_group = excluded.role_in_group`,
      )
      .bind(id, addr, role)
      .run();
  }

  for (const rawAddr of input.removeMembers ?? []) {
    const addr = normalizeAddress(rawAddr);
    if (addr === existing.coordinator_address) {
      throw new AgentBusError("Cannot remove the group coordinator from the group.", 400);
    }
    await db
      .prepare("DELETE FROM agent_group_members WHERE group_id = ? AND agent_address = ?")
      .bind(id, addr)
      .run();
  }

  const updated = await getAgentGroup(db, id);
  if (!updated) {
    throw new AgentBusError(`Group '${id}' not found after update.`, 404);
  }
  return updated;
}

export interface GroupBroadcastDelivery {
  toAddress: string;
  posted: PostMessageResult;
  wake: WakePingResult;
}

export async function broadcastToAgentGroup(
  db: D1Database,
  env: Env,
  input: {
    groupId: string;
    fromAddress: string;
    body: string;
    title?: string;
    waveId?: string;
    onWaveCompleteWake?: boolean;
    targetAddresses?: string[];
    createTasks?: boolean;
    requiresReview?: boolean;
    wake?: boolean;
    dependsOn?: string;
    repo?: string;
    branch?: string;
    prNumber?: number;
    commitSha?: string;
  },
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<{
  groupId: string;
  threadId: string;
  waveId: string;
  onWaveCompleteWake: boolean;
  goal: string;
  waveHopCount: number;
  maxHops: number;
  hopLimitReached: boolean;
  hopWarning: string | null;
  deliveries: GroupBroadcastDelivery[];
}> {
  const group = await getAgentGroup(db, input.groupId);
  if (!group) {
    throw new AgentBusError(`Group '${input.groupId}' not found.`, 404);
  }
  if (group.status !== "active") {
    throw new AgentBusError(`Group '${group.id}' is '${group.status}', not 'active'.`, 409);
  }

  const fromAddress = normalizeAddress(input.fromAddress);
  const memberSet = new Set(group.members.map((m) => m.agent_address));
  if (fromAddress !== "human" && !memberSet.has(fromAddress)) {
    throw new AgentBusError(
      `Sender '${fromAddress}' is not a member of group '${group.id}'.`,
      403,
    );
  }

  const requestedTargets =
    input.targetAddresses && input.targetAddresses.length > 0
      ? input.targetAddresses.map(normalizeAddress)
      : group.members.map((m) => m.agent_address).filter((addr) => addr !== fromAddress);

  const uniqueTargets = [...new Set(requestedTargets)].filter((addr) => addr !== fromAddress);
  for (const addr of uniqueTargets) {
    if (!memberSet.has(addr)) {
      throw new AgentBusError(`Target '${addr}' is not a member of group '${group.id}'.`, 400);
    }
  }
  if (uniqueTargets.length === 0) {
    throw new AgentBusError("No valid recipient members to broadcast to.", 400);
  }

  const createTasks = input.createTasks ?? true;
  const requestedWake = input.wake ?? createTasks;
  const waveId = input.waveId?.trim() || `wave-${crypto.randomUUID().slice(0, 8)}`;
  const onWaveCompleteWake = createTasks && (input.onWaveCompleteWake ?? false);

  // Wave-level hop counting: only wake broadcasts consume 1 hop regardless of fan-out count.
  const prev = await db
    .prepare(
      "SELECT MAX(hop_count) AS max_hop FROM agent_messages WHERE thread_id = ? AND is_wake = 1",
    )
    .bind(group.thread_id)
    .first<{ max_hop: number | null }>();
  const prevWakeHop = prev?.max_hop ?? 0;
  const waveHopCount = requestedWake ? prevWakeHop + 1 : prevWakeHop;
  const hopLimitReached = requestedWake && waveHopCount > group.max_hops;
  const hopWarning = requestedWake ? computeHopWarning(waveHopCount, group.max_hops) : null;

  await db
    .prepare(
      `INSERT INTO agent_group_waves (wave_id, group_id, thread_id, coordinator_address, title, on_wave_complete_wake)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(wave_id) DO UPDATE SET
         on_wave_complete_wake = excluded.on_wave_complete_wake,
         title = COALESCE(excluded.title, agent_group_waves.title)`,
    )
    .bind(
      waveId,
      group.id,
      group.thread_id,
      group.coordinator_address,
      input.title?.trim() || null,
      onWaveCompleteWake ? 1 : 0,
    )
    .run();

  const groupContextBody = `[Group: ${group.name} (${group.id}) | Wave: ${waveId} | Goal: ${group.goal}]

${input.body.trim()}`;
  const deliveries: GroupBroadcastDelivery[] = [];

  for (const toAddress of uniqueTargets) {
    const posted = await postAgentMessage(db, {
      fromAddress,
      toAddress,
      threadId: group.thread_id,
      title: input.title,
      body: groupContextBody,
      maxHops: group.max_hops,
      hopCountOverride: waveHopCount,
      waveId,
      dependsOn: input.dependsOn,
      createTask: createTasks,
      requiresReview: input.requiresReview,
      wake: input.wake,
      repo: input.repo,
      branch: input.branch,
      prNumber: input.prNumber,
      commitSha: input.commitSha,
    });
    const wake = await maybeSendBusWakePing(env, posted, fetchImpl);
    deliveries.push({ toAddress, posted, wake });
  }

  await db
    .prepare("UPDATE agent_groups SET updated_at = datetime('now') WHERE id = ?")
    .bind(group.id)
    .run();

  return {
    groupId: group.id,
    threadId: group.thread_id,
    waveId,
    onWaveCompleteWake,
    goal: group.goal,
    waveHopCount,
    maxHops: group.max_hops,
    hopLimitReached,
    hopWarning,
    deliveries,
  };
}

export interface WaveTaskSummary {
  taskId: string;
  toAddress: string;
  status: AgentTaskStatus;
  title: string;
  resultSummary: string | null;
}

export interface WaveStatusReport {
  waveId: string;
  groupId: string | null;
  threadId: string | null;
  coordinatorAddress: string | null;
  title: string | null;
  onWaveCompleteWake: boolean;
  coordinatorNotifiedAt: string | null;
  isComplete: boolean;
  totalTasks: number;
  pendingRoles: string[];
  inProgressRoles: string[];
  blockedRoles: string[];
  pendingReviewRoles: string[];
  doneRoles: string[];
  needsHumanRoles: string[];
  cooldownRoles: Array<{
    address: string;
    nextEligibleWakeAt: string | null;
    cooldownRemainingSec: number;
  }>;
  summaries: WaveTaskSummary[];
}

export interface RepingWaveResult {
  waveId: string;
  onlyPending: boolean;
  attempted: number;
  sentCount: number;
  deferredCount: number;
  results: Array<{
    taskId: string;
    toAddress: string;
    status: AgentTaskStatus;
    wake: WakePingResult;
  }>;
}

export async function getWaveStatus(
  db: D1Database,
  waveId: string,
): Promise<WaveStatusReport> {
  const cleanWave = waveId.trim();
  if (!cleanWave) {
    throw new AgentBusError("waveId is required.", 400);
  }

  const [wave, tasksRes] = await Promise.all([
    db
      .prepare("SELECT * FROM agent_group_waves WHERE wave_id = ?")
      .bind(cleanWave)
      .first<AgentGroupWaveRow>(),
    db
      .prepare("SELECT * FROM agent_tasks WHERE wave_id = ? ORDER BY created_at ASC")
      .bind(cleanWave)
      .all<AgentTaskRow>(),
  ]);

  const tasks = tasksRes.results;
  const byStatus = (status: AgentTaskStatus) =>
    tasks.filter((t) => t.status === status).map((t) => t.to_address);

  const pendingRoles = byStatus("pending");
  const doneRoles = byStatus("done");
  const isComplete = tasks.length > 0 && doneRoles.length === tasks.length;

  const cooldownRoles: Array<{
    address: string;
    nextEligibleWakeAt: string | null;
    cooldownRemainingSec: number;
  }> = [];
  for (const role of new Set(pendingRoles)) {
    try {
      const cd = await getAgentWakeCooldown(db, role);
      if (cd.inCooldown) {
        cooldownRoles.push({
          address: role,
          nextEligibleWakeAt: cd.nextEligibleWakeAt,
          cooldownRemainingSec: cd.cooldownRemainingSec,
        });
      }
    } catch {
      // Ignore if cooldown columns are not migrated yet.
    }
  }

  return {
    waveId: cleanWave,
    groupId: wave?.group_id ?? null,
    threadId: wave?.thread_id ?? tasks[0]?.thread_id ?? null,
    coordinatorAddress: wave?.coordinator_address ?? null,
    title: wave?.title ?? null,
    onWaveCompleteWake: wave?.on_wave_complete_wake === 1,
    coordinatorNotifiedAt: wave?.coordinator_notified_at ?? null,
    isComplete,
    totalTasks: tasks.length,
    pendingRoles,
    inProgressRoles: byStatus("in_progress"),
    blockedRoles: byStatus("blocked"),
    pendingReviewRoles: byStatus("pending_review"),
    doneRoles,
    needsHumanRoles: byStatus("needs_human"),
    cooldownRoles,
    summaries: tasks.map((t) => ({
      taskId: t.id,
      toAddress: t.to_address,
      status: t.status,
      title: t.title,
      resultSummary: t.result_summary,
    })),
  };
}

export async function repingAgentWave(
  db: D1Database,
  env: Env,
  input: {
    waveId: string;
    onlyPending?: boolean;
    force?: boolean;
  },
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<RepingWaveResult> {
  const cleanWave = input.waveId.trim();
  if (!cleanWave) {
    throw new AgentBusError("waveId is required.", 400);
  }
  const onlyPending = input.onlyPending ?? true;
  const tasksRes = await db
    .prepare(
      onlyPending
        ? "SELECT * FROM agent_tasks WHERE wave_id = ? AND status = 'pending' ORDER BY created_at ASC"
        : "SELECT * FROM agent_tasks WHERE wave_id = ? AND status IN ('pending', 'in_progress') ORDER BY created_at ASC",
    )
    .bind(cleanWave)
    .all<AgentTaskRow>();

  const results: RepingWaveResult["results"] = [];
  let sentCount = 0;
  let deferredCount = 0;

  for (const task of tasksRes.results) {
    const hopLimitReached = task.hop_count > task.max_hops;
    const wake = await maybeSendBusWakePing(
      env,
      {
        threadId: task.thread_id,
        taskId: task.id,
        fromAddress: task.from_address,
        toAddress: task.to_address,
        hopCount: task.hop_count,
        maxHops: task.max_hops,
        hopLimitReached,
        hopWarning: computeHopWarning(task.hop_count, task.max_hops),
        isWake: true,
        waveId: task.wave_id ?? cleanWave,
        shouldWake: !hopLimitReached,
        triggerTag: buildTriggerTag(task.to_address),
        taskStatus: task.status,
      },
      fetchImpl,
      { db, force: input.force },
    );
    if (wake.sent) sentCount += 1;
    if (wake.wakeDeferred) deferredCount += 1;
    results.push({
      taskId: task.id,
      toAddress: task.to_address,
      status: task.status,
      wake,
    });
  }

  return {
    waveId: cleanWave,
    onlyPending,
    attempted: results.length,
    sentCount,
    deferredCount,
    results,
  };
}
