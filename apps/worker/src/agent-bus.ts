import type { Env } from "./env";

export type WakeMode = "manual" | "email" | "poll";
export type AgentTaskStatus = "pending" | "in_progress" | "blocked" | "done" | "needs_human";

export const DEFAULT_MAX_HOPS = 3;
export const HARD_MAX_HOPS = 5;

const ADDRESS_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export interface AgentDirectoryEntry {
  address: string;
  description: string;
  wake_mode: WakeMode;
  trigger_tag: string;
  updated_at: string;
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

export function clampMaxHops(requested?: number): number {
  if (requested === undefined || Number.isNaN(requested)) {
    return DEFAULT_MAX_HOPS;
  }
  return Math.max(1, Math.min(HARD_MAX_HOPS, Math.floor(requested)));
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
      "SELECT address, description, wake_mode, trigger_tag, updated_at FROM agent_directory ORDER BY address ASC",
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
    dependsOn?: string;
    createTask?: boolean;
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
  const maxHops = clampMaxHops(input.maxHops);

  const prev = await db
    .prepare("SELECT MAX(hop_count) AS max_hop FROM agent_messages WHERE thread_id = ?")
    .bind(threadId)
    .first<{ max_hop: number | null }>();

  const hopCount = (prev?.max_hop ?? 0) + 1;
  const hopLimitReached = hopCount > maxHops;
  const createTask = input.createTask ?? true;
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
           id, thread_id, from_address, to_address, title, payload, status, depends_on, hop_count, max_hops
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      )
      .run();
  }

  await db
    .prepare(
      `INSERT INTO agent_messages (thread_id, task_id, from_address, to_address, body, hop_count)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(threadId, taskId, fromAddress, toAddress, body, hopCount)
    .run();

  const triggerTag = buildTriggerTag(toAddress);
  const requestedWake = input.wake ?? createTask;
  const shouldWake = requestedWake && !hopLimitReached && taskStatus !== "blocked";

  return {
    threadId,
    taskId,
    fromAddress,
    toAddress,
    hopCount,
    maxHops,
    hopLimitReached,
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
): Promise<{ claimed: boolean; task: AgentTaskRow | null; reason?: string }> {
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

export async function completeAgentTask(
  db: D1Database,
  input: {
    taskId: string;
    resultSummary: string;
    status?: "done" | "needs_human";
  },
): Promise<AgentTaskRow> {
  const status = input.status ?? "done";
  const summary = input.resultSummary.trim();
  if (!summary) {
    throw new AgentBusError("resultSummary is required.", 400);
  }

  const res = await db
    .prepare(
      `UPDATE agent_tasks
       SET status = ?, result_summary = ?, updated_at = datetime('now')
       WHERE id = ?`,
    )
    .bind(status, summary, input.taskId.trim())
    .run();

  if ((res.meta?.changes ?? 0) === 0) {
    throw new AgentBusError(`Task '${input.taskId}' not found.`, 404);
  }

  const row = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(input.taskId.trim())
    .first<AgentTaskRow>();

  if (!row) {
    throw new AgentBusError(`Task '${input.taskId}' not found after update.`, 404);
  }
  return row;
}

export async function readAgentThread(
  db: D1Database,
  threadId: string,
): Promise<{ threadId: string; tasks: AgentTaskRow[]; messages: AgentMessageRow[] }> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    throw new AgentBusError("threadId is required.", 400);
  }

  const [tasksRes, messagesRes] = await Promise.all([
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
    tasks: tasksRes.results,
    messages: messagesRes.results,
  };
}

export async function maybeSendBusWakePing(
  env: Env,
  posted: PostMessageResult,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<{ sent: boolean; status?: number; reason?: string }> {
  if (!posted.shouldWake) {
    const reason = posted.hopLimitReached
      ? "hop_limit_reached"
      : posted.taskStatus === "blocked"
        ? "blocked"
        : "wake_disabled";
    return { sent: false, reason };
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
