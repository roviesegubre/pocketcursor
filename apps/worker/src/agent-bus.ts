import type { Env } from "./env";
import {
  evaluateWorkersAiHopGate,
  loadHopGateState,
  type HopGateDecision,
} from "./hop-gate";

export type WakeMode = "manual" | "email" | "poll";
export type AgentTaskStatus =
  | "pending"
  | "in_progress"
  | "blocked"
  | "pending_review"
  | "done"
  | "needs_human";

export const DEFAULT_MAX_HOPS = 6;
export const HARD_MAX_HOPS = 12;
export const HOP_WARNING_RATIO = 0.8;
export const DEFAULT_WAKE_COOLDOWN_SEC = 900;
export const DEFAULT_LEASE_TTL_SEC = 1800;
export const WRAPUP_EXEMPT_ADDRESSES = new Set(["main-update"]);
export const STALLED_WAKE_THRESHOLD_SEC = 1500;
const STALLED_WAKE_KV_TTL_SEC = 7 * 24 * 60 * 60;

export type ReviewVerdict = "approve" | "request_changes" | "block" | "abstain";
export type ReviewDiscoveryTag = "none" | "in_scope_p2" | "needs_john_review";
export type SopTemplateName =
  | "pr-audit"
  | "executive-vote"
  | "research-synthesis"
  | "frame-proposal";

export interface TaskContract {
  objective?: string;
  outputSchema?: Record<string, unknown>;
  boundaries?: string[];
  definitionOfDone?: string[];
  sopTemplate?: SopTemplateName;
}

export const SOP_TEMPLATES: Record<SopTemplateName, TaskContract> = {
  "pr-audit": {
    sopTemplate: "pr-audit",
    objective: "Perform a read-only architecture, security, and correctness audit of the target PR/branch.",
    outputSchema: {
      verdict: "approve | request_changes | block",
      findings: "Array<{ severity: 'P0'|'P1'|'P2', location: string, issue: string, fix: string }>",
      summary: "string",
    },
    boundaries: ["Read-only inspection; do not edit repository files directly."],
    definitionOfDone: [
      "All P0/P1 findings cite exact file/symbol locations.",
      "Explicit verdict recorded in resultJson.",
    ],
  },
  "executive-vote": {
    sopTemplate: "executive-vote",
    objective: "Cast a role-scoped, evidence-backed executive vote on the proposed options.",
    outputSchema: {
      vote: "string",
      confidence: "high | medium | low",
      topReasons: "string[]",
      biggestRisk: "string",
      mitigation: "string",
      flipCondition: "string",
    },
    boundaries: ["Evaluate strictly from your registered domain lens; do not mutate repo state."],
    definitionOfDone: [
      "Vote, confidence, risk/mitigation, and flip condition provided.",
      "Submitted via agent_complete_task with silent wake=false if commenting.",
    ],
  },
  "research-synthesis": {
    sopTemplate: "research-synthesis",
    objective: "Deliver concise, source-cited findings strictly for your assigned slice.",
    outputSchema: {
      keyFindings: "string[]",
      recommendations: "Array<{ item: string, priority: string, effort: 'S'|'M'|'L', risk: string }>",
      doNotBuildYet: "string",
      sources: "string[]",
    },
    boundaries: ["Stay strictly within assigned domain slice; cite every external claim."],
    definitionOfDone: [
      "All recommendations include priority, effort, and top risk.",
      "Sources verified and included.",
    ],
  },
  "frame-proposal": {
    sopTemplate: "frame-proposal",
    objective:
      "Frame goal, constraints, and open questions before writing code; invite affected peers for 1 turn of challenge/trade-offs.",
    outputSchema: {
      goal: "string",
      constraints: "string[]",
      openQuestions: "string[]",
      proposedApproach: "string",
      alternativesConsidered: "string[]",
    },
    boundaries: [
      "Framing phase only; do not edit code or open a PR until peer challenge completes (skip framing for trivial fixes).",
    ],
    definitionOfDone: [
      "Goal, constraints, and open questions clearly stated.",
      "Affected peers invited for 1 turn of pushback before implementation.",
    ],
  },
};

export function resolveTaskContract(
  contract?: TaskContract | null,
  sopTemplate?: SopTemplateName,
): TaskContract | null {
  const base = sopTemplate ? SOP_TEMPLATES[sopTemplate] : null;
  if (!base && !contract) return null;
  return {
    ...base,
    ...contract,
    ...(sopTemplate ? { sopTemplate } : {}),
  };
}

export function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

const ADDRESS_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;

export interface AgentDirectoryEntry {
  address: string;
  description: string;
  wake_mode: WakeMode;
  trigger_tag: string;
  conversation_id?: string | null;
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
  lease_expires_at?: string | null;
  wake_deferred?: number;
  contract_json?: string | null;
  result_json?: string | null;
  review_verdict?: ReviewVerdict | null;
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

function normalizeConversationId(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!CONVERSATION_ID_RE.test(trimmed)) {
    throw new AgentBusError(
      "conversationId must be 3-128 chars of letters, numbers, underscores, or hyphens.",
      400,
    );
  }
  return trimmed;
}

export async function registerAgent(
  db: D1Database,
  input: {
    address: string;
    description: string;
    wakeMode?: WakeMode;
    conversationId?: string | null;
    wakeCooldownSec?: number;
  },
): Promise<AgentDirectoryEntry> {
  const address = normalizeAddress(input.address);
  const description = input.description.trim();
  if (!description) {
    throw new AgentBusError("description is required.", 400);
  }
  const wakeMode: WakeMode = input.wakeMode ?? "manual";
  const triggerTag = buildTriggerTag(address);
  const hasConversationId = input.conversationId !== undefined;
  const conversationId = normalizeConversationId(input.conversationId) ?? null;
  const hasCooldown = input.wakeCooldownSec !== undefined;
  const wakeCooldownSec = hasCooldown
    ? Math.max(0, Math.min(3600, Math.floor(input.wakeCooldownSec!)))
    : DEFAULT_WAKE_COOLDOWN_SEC;

  await db
    .prepare(
      `INSERT INTO agent_directory (address, description, wake_mode, trigger_tag, conversation_id, wake_cooldown_sec, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(address) DO UPDATE SET
         description = excluded.description,
         wake_mode = excluded.wake_mode,
         trigger_tag = excluded.trigger_tag,
         conversation_id = CASE WHEN ? = 1 THEN excluded.conversation_id ELSE agent_directory.conversation_id END,
         wake_cooldown_sec = CASE WHEN ? = 1 THEN excluded.wake_cooldown_sec ELSE agent_directory.wake_cooldown_sec END,
         updated_at = datetime('now')`,
    )
    .bind(
      address,
      description,
      wakeMode,
      triggerTag,
      conversationId,
      wakeCooldownSec,
      hasConversationId ? 1 : 0,
      hasCooldown ? 1 : 0,
    )
    .run();

  const row = await db
    .prepare(
      "SELECT address, description, wake_mode, trigger_tag, conversation_id, last_woken_at, wake_cooldown_sec, updated_at FROM agent_directory WHERE address = ?",
    )
    .bind(address)
    .first<AgentDirectoryEntry>();

  return (
    row ?? {
      address,
      description,
      wake_mode: wakeMode,
      trigger_tag: triggerTag,
      conversation_id: conversationId,
      updated_at: new Date().toISOString(),
    }
  );
}

export async function listAgentDirectory(db: D1Database): Promise<AgentDirectoryEntry[]> {
  const res = await db
    .prepare(
      "SELECT address, description, wake_mode, trigger_tag, conversation_id, last_woken_at, wake_cooldown_sec, updated_at FROM agent_directory ORDER BY address ASC",
    )
    .all<AgentDirectoryEntry>();
  return res.results;
}

export type WakePriority = "normal" | "urgent";

export interface DirectWakeHintResult {
  targetConversationId: string | null;
  directWakeHint: string | null;
}

export interface DirectWakeHintEntry {
  toAddress: string;
  targetConversationId: string;
  directWakeHint: string;
}

export interface PostMessageResult {
  threadId: string;
  taskId: string | null;
  fromAddress: string;
  toAddress: string;
  hopCount: number;
  maxHops: number;
  hopLimitReached: boolean;
  wrapupExempt?: boolean;
  hopGate?: HopGateDecision;
  hopWarning?: string | null;
  isWake: boolean;
  waveId?: string | null;
  shouldWake: boolean;
  triggerTag: string;
  taskStatus: AgentTaskStatus | null;
  dependsOnIds?: string[];
  contract?: TaskContract | null;
  targetConversationId?: string | null;
  directWakeHint?: string | null;
}

export async function buildDirectWakeHint(
  db: D1Database,
  toAddress: string,
  threadId: string,
  taskId: string | null,
): Promise<DirectWakeHintResult> {
  if (!toAddress || toAddress === "human") {
    return { targetConversationId: null, directWakeHint: null };
  }
  try {
    const row = await db
      .prepare(
        "SELECT address, description, wake_mode, trigger_tag, conversation_id, last_woken_at, wake_cooldown_sec, updated_at FROM agent_directory WHERE address = ?",
      )
      .bind(toAddress)
      .first<AgentDirectoryEntry>();
    const convId = row?.conversation_id?.trim() || null;
    if (!convId) {
      return { targetConversationId: null, directWakeHint: null };
    }
    const taskPart = taskId ? ` taskId:${taskId}` : "";
    return {
      targetConversationId: convId,
      directWakeHint: `If your runtime declares send_message (interactive sessions), you may direct-ping conversation_id "${convId}" with minimal payload: [PC-BUS DIRECT] to:${toAddress} threadId:${threadId}${taskPart}. Otherwise (standard in automated wake sessions), rely on native Agent Bus wake (wake: true / notifyAddresses / agent_wake).`,
    };
  } catch {
    return { targetConversationId: null, directWakeHint: null };
  }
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
    dependsOnIds?: string[];
    contract?: TaskContract;
    sopTemplate?: SopTemplateName;
    createTask?: boolean;
    requiresReview?: boolean;
    wake?: boolean;
    repo?: string;
    branch?: string;
    prNumber?: number;
    commitSha?: string;
  },
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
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

  let priorThreadMaxHops: number | undefined;
  if (!isGroupThread && input.maxHops === undefined) {
    const priorMax = await db
      .prepare("SELECT MAX(max_hops) AS max_hops FROM agent_tasks WHERE thread_id = ?")
      .bind(threadId)
      .first<{ max_hops: number | null }>();
    if (typeof priorMax?.max_hops === "number" && Number.isFinite(priorMax.max_hops)) {
      priorThreadMaxHops = priorMax.max_hops;
    }
  }

  const baseMaxHops = isGroupThread
    ? clampGroupMaxHops(input.maxHops ?? groupMaxHops ?? undefined)
    : clampMaxHops(input.maxHops ?? priorThreadMaxHops, HARD_MAX_HOPS);
  const hardCeilingCap = isGroupThread ? GROUP_HARD_MAX_HOPS : HARD_MAX_HOPS * 2;

  const isWrapupRecipient = WRAPUP_EXEMPT_ADDRESSES.has(toAddress);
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
    hopCount = requestedWake && !isWrapupRecipient ? prevWakeHop + 1 : prevWakeHop;
  }

  let maxHops = baseMaxHops;
  let hopGate: HopGateDecision | undefined;
  let hopGateHalted = false;
  if (requestedWake && !isWrapupRecipient && env) {
    const decision = await evaluateWorkersAiHopGate({
      db,
      env,
      threadId,
      hopCount,
      baseMaxHops,
      hardCeilingCap,
      latestMessage: {
        from_address: fromAddress,
        to_address: toAddress,
        body,
        hop_count: hopCount,
      },
    });
    maxHops = decision.effectiveMaxHops;
    if (decision.evaluated) {
      hopGate = decision;
      if (decision.verdict === "halt_loop" || decision.verdict === "needs_human") {
        hopGateHalted = true;
      }
    }
  } else if (env?.OAUTH_KV) {
    const existingState = await loadHopGateState(env.OAUTH_KV, threadId, baseMaxHops);
    maxHops = Math.min(existingState.effectiveMaxHops, hardCeilingCap);
  }

  const wrapupExempt =
    requestedWake &&
    isWrapupRecipient &&
    hopCount <= maxHops + 1;
  const hopLimitReached =
    hopGateHalted || (requestedWake && hopCount > maxHops && !wrapupExempt);
  const hopWarning = requestedWake ? computeHopWarning(hopCount, maxHops) : null;
  const requiresReview = input.requiresReview ? 1 : 0;
  const taskId = createTask ? `task-${crypto.randomUUID().slice(0, 8)}` : null;

  const resolvedContract = resolveTaskContract(input.contract, input.sopTemplate);
  const contractJson = resolvedContract ? JSON.stringify(resolvedContract) : null;
  const depIdSet = new Set<string>();
  if (input.dependsOn?.trim()) depIdSet.add(input.dependsOn.trim());
  for (const d of input.dependsOnIds ?? []) {
    if (d?.trim()) depIdSet.add(d.trim());
  }
  const dependsOnIds = [...depIdSet];
  const primaryDependsOn = dependsOnIds[0] ?? null;

  let taskStatus: AgentTaskStatus | null = null;
  if (createTask && taskId) {
    if (hopLimitReached) {
      taskStatus = "needs_human";
    } else if (dependsOnIds.length > 0) {
      let allParentsDone = true;
      for (const depId of dependsOnIds) {
        const parent = await db
          .prepare("SELECT status FROM agent_tasks WHERE id = ?")
          .bind(depId)
          .first<{ status: AgentTaskStatus }>();
        if (parent?.status !== "done") {
          allParentsDone = false;
          break;
        }
      }
      taskStatus = allParentsDone ? "pending" : "blocked";
    } else {
      taskStatus = "pending";
    }

    const title = (input.title?.trim() || rawBody.slice(0, 80)).trim();
    try {
      await db
        .prepare(
          `INSERT INTO agent_tasks (
             id, thread_id, from_address, to_address, title, payload, status, depends_on, hop_count, max_hops, requires_review, wave_id, contract_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          taskId,
          threadId,
          fromAddress,
          toAddress,
          title,
          body,
          taskStatus,
          primaryDependsOn,
          hopCount,
          maxHops,
          requiresReview,
          waveId,
          contractJson,
        )
        .run();
    } catch {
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
          primaryDependsOn,
          hopCount,
          maxHops,
          requiresReview,
          waveId,
        )
        .run();
    }

    for (const depId of dependsOnIds) {
      try {
        await db
          .prepare(
            "INSERT OR IGNORE INTO agent_task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)",
          )
          .bind(taskId, depId)
          .run();
      } catch {
        // Ignore if agent_task_dependencies is not migrated yet.
      }
    }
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
  const directHint =
    !hopLimitReached && taskStatus !== "blocked"
      ? await buildDirectWakeHint(db, toAddress, threadId, taskId)
      : { targetConversationId: null, directWakeHint: null };

  if (
    requestedWake &&
    env &&
    fromAddress !== "main-update" &&
    toAddress !== "main-update" &&
    isOrchestratorEscalationText(rawBody)
  ) {
    await maybeSendBusWakePing(
      env,
      {
        threadId,
        taskId,
        fromAddress,
        toAddress: "main-update",
        hopCount,
        maxHops,
        hopLimitReached: false,
        hopWarning: null,
        isWake: true,
        waveId,
        shouldWake: true,
        triggerTag: buildTriggerTag("main-update"),
        taskStatus,
      },
      fetchImpl,
      { db },
    );
  }

  return {
    threadId,
    taskId,
    fromAddress,
    toAddress,
    hopCount,
    maxHops,
    hopLimitReached,
    ...(wrapupExempt ? { wrapupExempt: true } : {}),
    ...(hopGate ? { hopGate } : {}),
    hopWarning,
    isWake: requestedWake,
    waveId,
    shouldWake,
    triggerTag,
    taskStatus,
    ...(dependsOnIds.length > 0 ? { dependsOnIds } : {}),
    ...(resolvedContract ? { contract: resolvedContract } : {}),
    ...(directHint.targetConversationId ? directHint : {}),
  };
}

async function getAllDependencyIds(db: D1Database, task: AgentTaskRow): Promise<string[]> {
  const ids = new Set<string>();
  if (task.depends_on) ids.add(task.depends_on);
  try {
    const res = await db
      .prepare("SELECT depends_on_task_id FROM agent_task_dependencies WHERE task_id = ?")
      .bind(task.id)
      .all<{ depends_on_task_id: string }>();
    for (const row of res.results) {
      if (row.depends_on_task_id) ids.add(row.depends_on_task_id);
    }
  } catch {
    // Fallback to legacy single depends_on column before migration 0007.
  }
  return [...ids];
}

async function findUnmetDependency(
  db: D1Database,
  task: AgentTaskRow,
): Promise<{ depId: string; status: string } | null> {
  const depIds = await getAllDependencyIds(db, task);
  for (const depId of depIds) {
    const dep = await db
      .prepare("SELECT status FROM agent_tasks WHERE id = ?")
      .bind(depId)
      .first<{ status: AgentTaskStatus }>();
    if (dep?.status !== "done") {
      return { depId, status: dep?.status ?? "missing" };
    }
  }
  return null;
}

export async function claimAgentTask(
  db: D1Database,
  input: {
    claimedBy: string;
    taskId?: string;
    toAddress?: string;
    leaseTtlSec?: number;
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
      const unmet = await findUnmetDependency(db, row);
      if (!unmet) {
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

  const unmetDep = await findUnmetDependency(db, candidate);
  if (unmetDep) {
    return {
      claimed: false,
      task: candidate,
      reason: `Task '${candidate.id}' is blocked on '${unmetDep.depId}' (status: ${unmetDep.status}).`,
    };
  }

  const leaseTtlSec =
    typeof input.leaseTtlSec === "number" && input.leaseTtlSec > 0
      ? Math.floor(input.leaseTtlSec)
      : DEFAULT_LEASE_TTL_SEC;
  const leaseExpiresAt = new Date(Date.now() + leaseTtlSec * 1000).toISOString();

  let update: D1Result<unknown>;
  try {
    update = await db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'in_progress', claimed_by = ?, lease_expires_at = ?, wake_deferred = 0, updated_at = datetime('now')
         WHERE id = ? AND to_address = ? AND status IN ('pending', 'blocked')`,
      )
      .bind(claimedBy, leaseExpiresAt, candidate.id, claimedBy)
      .run();
  } catch {
    update = await db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'in_progress', claimed_by = ?, updated_at = datetime('now')
         WHERE id = ? AND to_address = ? AND status IN ('pending', 'blocked')`,
      )
      .bind(claimedBy, candidate.id, claimedBy)
      .run();
  }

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
  const childMap = new Map<string, AgentTaskRow>();
  const legacyRes = await db
    .prepare(
      `SELECT * FROM agent_tasks
       WHERE depends_on = ? AND status = 'blocked'
       ORDER BY created_at ASC`,
    )
    .bind(parentTaskId)
    .all<AgentTaskRow>();
  for (const row of legacyRes.results) {
    childMap.set(row.id, row);
  }
  try {
    const dagRes = await db
      .prepare(
        `SELECT t.* FROM agent_tasks t
         INNER JOIN agent_task_dependencies d ON d.task_id = t.id
         WHERE d.depends_on_task_id = ? AND t.status = 'blocked'
         ORDER BY t.created_at ASC`,
      )
      .bind(parentTaskId)
      .all<AgentTaskRow>();
    for (const row of dagRes.results) {
      childMap.set(row.id, row);
    }
  } catch {
    // Ignore before migration 0007.
  }

  const unblocked: UnblockedDependentResult[] = [];
  for (const child of childMap.values()) {
    // Multi-parent DAG gate: only unblock once ALL parent dependencies are 'done'.
    const unmet = await findUnmetDependency(db, child);
    if (unmet) continue;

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
  prompt_body?: string | null;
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

export interface NotificationWakeResult {
  toAddress: string;
  reason: string;
  wake: WakePingResult;
}

async function resolveAutoNotifyTarget(
  db: D1Database,
  task: AgentTaskRow,
): Promise<string | null> {
  if (task.from_address && task.from_address !== "human" && task.from_address !== task.to_address) {
    return task.from_address;
  }
  if (task.thread_id.startsWith("group-")) {
    const group = await db
      .prepare("SELECT * FROM agent_groups WHERE thread_id = ?")
      .bind(task.thread_id)
      .first<AgentGroupRow>();
    if (
      group?.coordinator_address &&
      group.coordinator_address !== "human" &&
      group.coordinator_address !== task.to_address
    ) {
      return group.coordinator_address;
    }
  }
  return null;
}

export async function wakeAgentRoles(
  db: D1Database,
  env: Env,
  input: {
    toAddresses: string[];
    fromAddress?: string;
    threadId: string;
    taskId?: string | null;
    reason?: string;
    force?: boolean;
    priority?: WakePriority;
  },
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<{
  threadId: string;
  taskId: string | null;
  reason: string;
  results: NotificationWakeResult[];
}> {
  const threadId = input.threadId.trim();
  if (!threadId) {
    throw new AgentBusError("threadId is required.", 400);
  }
  const fromAddress = input.fromAddress?.trim() ? normalizeAddress(input.fromAddress) : "human";
  const reason = input.reason?.trim() || "manual_wake";
  const taskId = input.taskId?.trim() || null;

  const uniqueTargets = [...new Set(input.toAddresses.map((a) => normalizeAddress(a)))].filter(
    (addr) => addr !== "human",
  );
  if (uniqueTargets.length === 0) {
    throw new AgentBusError("At least one non-human target address is required in toAddresses.", 400);
  }

  let hopCount = 1;
  let maxHops = DEFAULT_MAX_HOPS;
  let waveId: string | null = null;
  let taskStatus: AgentTaskStatus | null = null;
  if (taskId) {
    const task = await db
      .prepare("SELECT * FROM agent_tasks WHERE id = ?")
      .bind(taskId)
      .first<AgentTaskRow>();
    if (task) {
      hopCount = task.hop_count;
      maxHops = task.max_hops;
      waveId = task.wave_id ?? null;
      taskStatus = task.status;
    }
  }

  const results: NotificationWakeResult[] = [];
  for (const toAddress of uniqueTargets) {
    const wake = await maybeSendBusWakePing(
      env,
      {
        threadId,
        taskId,
        fromAddress,
        toAddress,
        hopCount,
        maxHops,
        hopLimitReached: false,
        hopWarning: null,
        isWake: true,
        waveId,
        shouldWake: true,
        triggerTag: buildTriggerTag(toAddress),
        taskStatus,
      },
      fetchImpl,
      { db, force: input.force, priority: input.priority },
    );
    results.push({ toAddress, reason, wake });
  }

  return { threadId, taskId, reason, results };
}

const ORCHESTRATOR_ESCALATION_RE =
  /\b(?:needs_orchestrator|needs_human|missing_connector|blocked_on)\b|\[(?:blocked|needs[-_ ]help|needs[-_ ]orchestrator)\]/i;

function isOrchestratorEscalationText(raw: string | null | undefined): boolean {
  return Boolean(raw && ORCHESTRATOR_ESCALATION_RE.test(raw));
}

async function maybeNotifyMainUpdate(
  db: D1Database,
  env: Env,
  task: AgentTaskRow,
  fromAddress: string,
  reason: string,
  notified: NotificationWakeResult[],
  fetchImpl: typeof fetch,
): Promise<void> {
  if (fromAddress === "main-update" || task.to_address === "main-update") return;
  if (notified.some((n) => n.toAddress === "main-update")) return;
  const wake = await maybeSendBusWakePing(
    env,
    {
      threadId: task.thread_id,
      taskId: task.id,
      fromAddress,
      toAddress: "main-update",
      hopCount: task.hop_count,
      maxHops: task.max_hops,
      hopLimitReached: false,
      hopWarning: null,
      isWake: true,
      waveId: task.wave_id ?? null,
      shouldWake: true,
      triggerTag: buildTriggerTag("main-update"),
      taskStatus: task.status,
    },
    fetchImpl,
    { db },
  );
  notified.push({ toAddress: "main-update", reason, wake });
}

export async function completeAgentTask(
  db: D1Database,
  input: {
    taskId: string;
    resultSummary: string;
    resultJson?: Record<string, unknown>;
    status?: "done" | "needs_human";
    notifyAddresses?: string[];
    wake?: boolean;
  },
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<
  AgentTaskRow & {
    awaitingReview: boolean;
    unblockedDependents: UnblockedDependentResult[];
    waveCompleted: WaveCompleteNotification | null;
    notified: NotificationWakeResult[];
    targetConversationId?: string | null;
    directWakeHint?: string | null;
    directWakeHints?: DirectWakeHintEntry[];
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

  const resultJsonStr = input.resultJson ? JSON.stringify(input.resultJson) : null;
  let res: D1Result<unknown>;
  try {
    res = await db
      .prepare(
        `UPDATE agent_tasks
         SET status = ?, result_summary = ?, result_json = COALESCE(?, result_json), lease_expires_at = NULL, wake_deferred = 0, updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(effectiveStatus, summary, resultJsonStr, taskId)
      .run();
  } catch {
    res = await db
      .prepare(
        `UPDATE agent_tasks
         SET status = ?, result_summary = ?, updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(effectiveStatus, summary, taskId)
      .run();
  }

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

  const notified: NotificationWakeResult[] = [];
  const shouldSendWakes = input.wake ?? true;
  if (shouldSendWakes && env) {
    const targets = new Map<string, string>(); // address -> reason

    if (awaitingReview) {
      const reviewerTarget = await resolveAutoNotifyTarget(db, row);
      if (reviewerTarget) targets.set(reviewerTarget, "pending_review");
    } else if (effectiveStatus === "needs_human") {
      const escalateTarget = await resolveAutoNotifyTarget(db, row);
      if (escalateTarget) targets.set(escalateTarget, "needs_human");
    } else if (
      effectiveStatus === "done" &&
      unblockedDependents.length === 0 &&
      !waveCompleted &&
      !row.wave_id
    ) {
      const requesterTarget = await resolveAutoNotifyTarget(db, row);
      if (requesterTarget) targets.set(requesterTarget, "task_completed");
    }

    for (const rawAddr of input.notifyAddresses ?? []) {
      const addr = normalizeAddress(rawAddr);
      if (addr !== "human" && addr !== row.to_address && !targets.has(addr)) {
        targets.set(addr, "explicit_notify");
      }
    }

    for (const [toAddress, reason] of targets.entries()) {
      const wake = await maybeSendBusWakePing(
        env,
        {
          threadId: row.thread_id,
          taskId: row.id,
          fromAddress: row.to_address,
          toAddress,
          hopCount: row.hop_count,
          maxHops: row.max_hops,
          hopLimitReached: false,
          hopWarning: null,
          isWake: true,
          waveId: row.wave_id ?? null,
          shouldWake: true,
          triggerTag: buildTriggerTag(toAddress),
          taskStatus: effectiveStatus,
        },
        fetchImpl,
        { db },
      );
      notified.push({ toAddress, reason, wake });
    }

    await maybeNotifyMainUpdate(
      db,
      env,
      row,
      row.to_address,
      effectiveStatus === "needs_human" || isOrchestratorEscalationText(summary)
        ? "orchestrator_escalation"
        : awaitingReview
          ? "pending_review_completion"
          : "task_completed",
      notified,
      fetchImpl,
    );
  }

  const directTargets = new Set<string>();
  for (const n of notified) {
    if (n.toAddress && n.toAddress !== "human" && n.toAddress !== row.to_address) {
      directTargets.add(n.toAddress);
    }
  }
  for (const rawAddr of input.notifyAddresses ?? []) {
    const addr = normalizeAddress(rawAddr);
    if (addr !== "human" && addr !== row.to_address) {
      directTargets.add(addr);
    }
  }
  if (
    directTargets.size === 0 &&
    row.from_address !== row.to_address &&
    row.from_address !== "human"
  ) {
    directTargets.add(row.from_address);
  }

  const directWakeHints: DirectWakeHintEntry[] = [];
  for (const addr of directTargets) {
    const hint = await buildDirectWakeHint(db, addr, row.thread_id, row.id);
    if (hint.targetConversationId && hint.directWakeHint) {
      directWakeHints.push({
        toAddress: addr,
        targetConversationId: hint.targetConversationId,
        directWakeHint: hint.directWakeHint,
      });
    }
  }
  const firstHint = directWakeHints[0];

  return {
    ...row,
    awaitingReview,
    unblockedDependents,
    waveCompleted,
    notified,
    ...(firstHint
      ? {
          targetConversationId: firstHint.targetConversationId,
          directWakeHint: firstHint.directWakeHint,
          directWakeHints,
        }
      : {}),
  };
}

export interface ReviewTaskResult {
  task: AgentTaskRow;
  decision: "approve" | "request_changes";
  verdict: ReviewVerdict;
  reviewedBy: string;
  riskNote?: string;
  discoveryTag?: ReviewDiscoveryTag;
  unblockedDependents: UnblockedDependentResult[];
  waveCompleted?: WaveCompleteNotification | null;
  wake?: WakePingResult;
  notified?: NotificationWakeResult[];
  targetConversationId?: string | null;
  directWakeHint?: string | null;
}

function formatReviewNotes(
  baseNotes: string,
  riskNote?: string,
  discoveryTag?: ReviewDiscoveryTag,
): string {
  const parts = [baseNotes];
  if (discoveryTag && discoveryTag !== "none") {
    parts.push(`[discovery: ${discoveryTag}]`);
  }
  if (riskNote) {
    parts.push(`Risk: ${riskNote}`);
  }
  return parts.join(" | ");
}

export async function reviewAgentTask(
  db: D1Database,
  input: {
    taskId: string;
    reviewerAddress: string;
    decision?: "approve" | "request_changes";
    verdict?: ReviewVerdict;
    notes: string;
    riskNote?: string;
    discoveryTag?: ReviewDiscoveryTag;
    wake?: boolean;
    notifyAddresses?: string[];
  },
  env?: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<ReviewTaskResult> {
  const taskId = input.taskId.trim();
  const reviewerAddress = normalizeAddress(input.reviewerAddress);
  const baseNotes = input.notes.trim();
  if (!baseNotes) {
    throw new AgentBusError("Review notes are required.", 400);
  }
  const riskNote = input.riskNote?.trim() || undefined;
  const discoveryTag = input.discoveryTag;
  const notes = formatReviewNotes(baseNotes, riskNote, discoveryTag);
  const effectiveNotifyAddresses = [...(input.notifyAddresses ?? [])];
  if (
    discoveryTag === "needs_john_review" &&
    reviewerAddress !== "main-update" &&
    !effectiveNotifyAddresses.some((a) => normalizeAddress(a) === "main-update")
  ) {
    effectiveNotifyAddresses.push("main-update");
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

  const verdict: ReviewVerdict = input.verdict ?? input.decision ?? "request_changes";
  const decision: "approve" | "request_changes" =
    verdict === "approve" ? "approve" : "request_changes";

  if (verdict === "approve") {
    try {
      await db
        .prepare(
          `UPDATE agent_tasks
           SET status = 'done', reviewed_by = ?, review_notes = ?, review_verdict = 'approve', lease_expires_at = NULL, wake_deferred = 0, updated_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(reviewerAddress, notes, task.id)
        .run();
    } catch {
      await db
        .prepare(
          `UPDATE agent_tasks
           SET status = 'done', reviewed_by = ?, review_notes = ?, updated_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(reviewerAddress, notes, task.id)
        .run();
    }

    const updated = await db
      .prepare("SELECT * FROM agent_tasks WHERE id = ?")
      .bind(task.id)
      .first<AgentTaskRow>();
    if (!updated) {
      throw new AgentBusError(`Task '${task.id}' not found after approval.`, 404);
    }

    const unblockedDependents = await unblockAndWakeDependents(db, task.id, env, fetchImpl);
    const waveCompleted = await maybeNotifyCoordinatorOnWaveComplete(db, updated, env, fetchImpl);
    const notified: NotificationWakeResult[] = [];
    if ((input.wake ?? true) && env && effectiveNotifyAddresses.length > 0) {
      const targets = effectiveNotifyAddresses
        .map((a) => normalizeAddress(a))
        .filter((a) => a !== reviewerAddress && a !== "human");
      if (targets.length > 0) {
        const extra = await wakeAgentRoles(
          db,
          env,
          {
            toAddresses: targets,
            fromAddress: reviewerAddress,
            threadId: updated.thread_id,
            taskId: updated.id,
            reason: "review_approved",
          },
          fetchImpl,
        );
        notified.push(...extra.results);
      }
    }
    if ((input.wake ?? true) && env) {
      await maybeNotifyMainUpdate(
        db,
        env,
        updated,
        reviewerAddress,
        "review_approved",
        notified,
        fetchImpl,
      );
    }
    return {
      task: updated,
      decision,
      verdict,
      reviewedBy: reviewerAddress,
      ...(riskNote ? { riskNote } : {}),
      ...(discoveryTag ? { discoveryTag } : {}),
      unblockedDependents,
      waveCompleted,
      ...(notified.length > 0 ? { notified } : {}),
    };
  }

  if (verdict === "block" || verdict === "abstain") {
    const nextStatus: AgentTaskStatus = verdict === "block" ? "needs_human" : "pending_review";
    try {
      await db
        .prepare(
          `UPDATE agent_tasks
           SET status = ?, reviewed_by = ?, review_notes = ?, review_verdict = ?, updated_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(nextStatus, reviewerAddress, notes, verdict, task.id)
        .run();
    } catch {
      await db
        .prepare(
          `UPDATE agent_tasks
           SET status = ?, reviewed_by = ?, review_notes = ?, updated_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(nextStatus, reviewerAddress, notes, task.id)
        .run();
    }

    const updated = await db
      .prepare("SELECT * FROM agent_tasks WHERE id = ?")
      .bind(task.id)
      .first<AgentTaskRow>();
    if (!updated) {
      throw new AgentBusError(`Task '${task.id}' not found after review update.`, 404);
    }
    const notified: NotificationWakeResult[] = [];
    if ((input.wake ?? true) && env) {
      const blockTargets = new Set<string>();
      if (verdict === "block") {
        if (updated.to_address !== reviewerAddress && updated.to_address !== "human") {
          blockTargets.add(updated.to_address);
        }
        if (updated.from_address !== reviewerAddress && updated.from_address !== "human") {
          blockTargets.add(updated.from_address);
        }
      }
      for (const a of effectiveNotifyAddresses) {
        const clean = normalizeAddress(a);
        if (clean !== reviewerAddress && clean !== "human") blockTargets.add(clean);
      }
      if (blockTargets.size > 0) {
        const woke = await wakeAgentRoles(
          db,
          env,
          {
            toAddresses: [...blockTargets],
            fromAddress: reviewerAddress,
            threadId: updated.thread_id,
            taskId: updated.id,
            reason: `review_${verdict}`,
          },
          fetchImpl,
        );
        notified.push(...woke.results);
      }
      await maybeNotifyMainUpdate(
        db,
        env,
        updated,
        reviewerAddress,
        verdict === "block"
          ? "review_block_escalation"
          : isOrchestratorEscalationText(baseNotes)
            ? "orchestrator_escalation"
            : `review_${verdict}`,
        notified,
        fetchImpl,
      );
    }

    const approveTarget =
      notified[0]?.toAddress ??
      (updated.from_address !== reviewerAddress && updated.from_address !== "human"
        ? updated.from_address
        : null);
    const approveHint = approveTarget
      ? await buildDirectWakeHint(db, approveTarget, updated.thread_id, updated.id)
      : { targetConversationId: null, directWakeHint: null };

    return {
      task: updated,
      decision,
      verdict,
      reviewedBy: reviewerAddress,
      ...(riskNote ? { riskNote } : {}),
      ...(discoveryTag ? { discoveryTag } : {}),
      unblockedDependents: [],
      ...(notified.length > 0 ? { notified } : {}),
      ...(approveHint.targetConversationId ? approveHint : {}),
    };
  }

  // request_changes: reopen task as pending, clear claimed_by/lease, record review notes, and optionally wake assignee
  try {
    await db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'pending', claimed_by = NULL, lease_expires_at = NULL, reviewed_by = ?, review_notes = ?, review_verdict = 'request_changes', updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(reviewerAddress, notes, task.id)
      .run();
  } catch {
    await db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'pending', claimed_by = NULL, reviewed_by = ?, review_notes = ?, updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(reviewerAddress, notes, task.id)
      .run();
  }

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

  const notified: NotificationWakeResult[] = [];
  if ((input.wake ?? true) && env && effectiveNotifyAddresses.length > 0) {
    const extraTargets = effectiveNotifyAddresses
      .map((a) => normalizeAddress(a))
      .filter((a) => a !== reviewerAddress && a !== updated.to_address && a !== "human");
    if (extraTargets.length > 0) {
      const extra = await wakeAgentRoles(
        db,
        env,
        {
          toAddresses: extraTargets,
          fromAddress: reviewerAddress,
          threadId: updated.thread_id,
          taskId: updated.id,
          reason: "review_request_changes",
        },
        fetchImpl,
      );
      notified.push(...extra.results);
    }
  }
  if ((input.wake ?? true) && env) {
    await maybeNotifyMainUpdate(
      db,
      env,
      updated,
      reviewerAddress,
      "review_request_changes_escalation",
      notified,
      fetchImpl,
    );
  }

  const rcHint = await buildDirectWakeHint(db, updated.to_address, updated.thread_id, updated.id);

  return {
    task: updated,
    decision,
    verdict,
    reviewedBy: reviewerAddress,
    ...(riskNote ? { riskNote } : {}),
    ...(discoveryTag ? { discoveryTag } : {}),
    unblockedDependents: [],
    wake,
    ...(notified.length > 0 ? { notified } : {}),
    ...(rcHint.targetConversationId ? rcHint : {}),
  };
}

export interface ReadThreadOptions {
  compact?: boolean;
  limit?: number;
  cursor?: number;
  maxChars?: number;
}

export interface ReadThreadResult {
  threadId: string;
  waveId: string | null;
  compact?: boolean;
  truncated?: boolean;
  totalMessages?: number;
  omittedDoneTasks?: number;
  nextCursor?: number | null;
  wavePrompts?: Record<string, string>;
  pinnedArtifacts?: AgentGroupArtifactRow[];
  tasks: AgentTaskRow[];
  messages: AgentMessageRow[];
}

function applyThreadSizeBudget(result: ReadThreadResult, maxChars: number): ReadThreadResult {
  const budget = Math.max(8000, Math.min(220000, Math.floor(maxChars)));
  const serialized = JSON.stringify(result);
  if (serialized.length <= budget) {
    return result;
  }
  // Keep newest messages first and trim older message bodies until under budget.
  const trimmedMessages = [...result.messages];
  let truncated = false;
  while (trimmedMessages.length > 5 && JSON.stringify({ ...result, messages: trimmedMessages }).length > budget) {
    trimmedMessages.shift();
    truncated = true;
  }
  const cappedMessages = trimmedMessages.map((m) =>
    m.body.length > 2000
      ? { ...m, body: `${m.body.slice(0, 2000)}...[truncated]` }
      : m,
  );
  const cappedTasks = result.tasks.map((t) => ({
    ...t,
    ...(t.payload.length > 2000 ? { payload: `${t.payload.slice(0, 2000)}...[truncated]` } : {}),
    ...(t.result_summary && t.result_summary.length > 2000
      ? { result_summary: `${t.result_summary.slice(0, 2000)}...[truncated]` }
      : {}),
    ...(t.result_json && t.result_json.length > 2000
      ? { result_json: `${t.result_json.slice(0, 2000)}...[truncated]` }
      : {}),
  }));
  return {
    ...result,
    truncated: truncated || JSON.stringify({ ...result, messages: cappedMessages, tasks: cappedTasks }).length < serialized.length,
    tasks: cappedTasks,
    messages: cappedMessages,
  };
}

export async function readAgentThread(
  db: D1Database,
  threadId: string,
  waveId?: string,
  options?: ReadThreadOptions,
): Promise<ReadThreadResult> {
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

  const allMessages = messagesRes.results;
  const totalMessages = allMessages.length;
  let slicedMessages = allMessages;
  let nextCursor: number | null = null;

  if (typeof options?.cursor === "number" && Number.isFinite(options.cursor)) {
    slicedMessages = slicedMessages.filter((m) => m.id > options.cursor!);
  }
  if (typeof options?.limit === "number" && Number.isFinite(options.limit) && options.limit > 0) {
    const cap = Math.floor(options.limit);
    if (typeof options?.cursor === "number" && Number.isFinite(options.cursor)) {
      if (slicedMessages.length > cap) {
        slicedMessages = slicedMessages.slice(0, cap);
        nextCursor = slicedMessages[slicedMessages.length - 1]?.id ?? null;
      }
    } else if (slicedMessages.length > cap) {
      // Without a cursor, return the latest N messages to keep context fresh.
      slicedMessages = slicedMessages.slice(-cap);
      nextCursor = slicedMessages[slicedMessages.length - 1]?.id ?? null;
    }
  }

  const maxChars = options?.maxChars ?? 120000;
  if (!options?.compact) {
    return applyThreadSizeBudget(
      {
        threadId: trimmed,
        waveId: cleanWave,
        ...(options?.limit !== undefined || options?.cursor !== undefined
          ? { totalMessages, nextCursor }
          : {}),
        tasks: tasksRes.results,
        messages: slicedMessages,
      },
      maxChars,
    );
  }

  // Compact mode: deduplicate repeated wave broadcast prompts & include pinned group artifacts.
  const wavePrompts: Record<string, string> = {};
  const waveRows = await db
    .prepare("SELECT * FROM agent_group_waves WHERE thread_id = ?")
    .bind(trimmed)
    .all<AgentGroupWaveRow>();
  for (const w of waveRows.results) {
    if (w.prompt_body) {
      wavePrompts[w.wave_id] = w.prompt_body;
    }
  }

  // Also deduplicate legacy waves where identical broadcast bodies repeat across 2+ recipients.
  const bodyCountsByWave = new Map<string, Map<string, number>>();
  for (const m of allMessages) {
    if (!m.wave_id || !m.task_id) continue;
    let map = bodyCountsByWave.get(m.wave_id);
    if (!map) {
      map = new Map<string, number>();
      bodyCountsByWave.set(m.wave_id, map);
    }
    map.set(m.body, (map.get(m.body) ?? 0) + 1);
  }
  for (const [wid, counts] of bodyCountsByWave.entries()) {
    if (wavePrompts[wid]) continue;
    for (const [bodyText, cnt] of counts.entries()) {
      if (cnt >= 2) {
        wavePrompts[wid] = bodyText;
        break;
      }
    }
  }

  const activeTasks = tasksRes.results.filter((t) => t.status !== "done");
  const doneTasks = tasksRes.results.filter((t) => t.status === "done");
  const MAX_COMPACT_DONE_TASKS = 5;
  const keptDoneTasks = cleanWave ? doneTasks : doneTasks.slice(-MAX_COMPACT_DONE_TASKS);
  const omittedDoneTasks = doneTasks.length - keptDoneTasks.length;
  const compactSourceTasks = [...activeTasks, ...keptDoneTasks];

  const compactTasks = compactSourceTasks.map((t) => {
    const dedupedPayload =
      t.wave_id && wavePrompts[t.wave_id] && t.payload.length > 240
        ? `[See wavePrompts['${t.wave_id}']]`
        : t.payload;
    const compactResultJson =
      t.result_json && t.result_json.length > 400
        ? "[omitted in compact — use agent_get_review_packet]"
        : t.result_json;
    return {
      ...t,
      payload: dedupedPayload,
      ...(t.result_json !== undefined ? { result_json: compactResultJson } : {}),
    };
  });

  const compactMessages = slicedMessages.map((m) => {
    if (m.wave_id && m.task_id && wavePrompts[m.wave_id] && m.body === wavePrompts[m.wave_id]) {
      return {
        ...m,
        body: `[Wave '${m.wave_id}' broadcast — see wavePrompts['${m.wave_id}']]`,
      };
    }
    return m;
  });

  const referencedWaves = new Set<string>();
  if (cleanWave) referencedWaves.add(cleanWave);
  for (const t of compactTasks) if (t.wave_id) referencedWaves.add(t.wave_id);
  for (const m of compactMessages) if (m.wave_id) referencedWaves.add(m.wave_id);
  const filteredWavePrompts: Record<string, string> = {};
  for (const [wid, body] of Object.entries(wavePrompts)) {
    if (referencedWaves.has(wid)) {
      filteredWavePrompts[wid] = body;
    }
  }

  let pinnedArtifacts: AgentGroupArtifactRow[] | undefined;
  if (trimmed.startsWith("group-")) {
    const groupRow = await db
      .prepare("SELECT id FROM agent_groups WHERE thread_id = ?")
      .bind(trimmed)
      .first<{ id: string }>();
    if (groupRow?.id) {
      pinnedArtifacts = await listGroupArtifacts(db, groupRow.id);
    }
  }

  return applyThreadSizeBudget(
    {
      threadId: trimmed,
      waveId: cleanWave,
      compact: true,
      totalMessages,
      ...(omittedDoneTasks > 0 ? { omittedDoneTasks } : {}),
      nextCursor,
      wavePrompts: filteredWavePrompts,
      ...(pinnedArtifacts ? { pinnedArtifacts } : {}),
      tasks: compactTasks,
      messages: compactMessages,
    },
    maxChars,
  );
}

async function scheduleDeferredWakeAlarm(
  env: Env,
  nextEligibleWakeAt: string | null | undefined,
): Promise<void> {
  if (!env.LIVE_HUB || !nextEligibleWakeAt) return;
  const wakeAtMs = Date.parse(nextEligibleWakeAt);
  if (!Number.isFinite(wakeAtMs)) return;
  try {
    const stub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName("global"));
    await stub.fetch("https://live-hub.internal/schedule-wake", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ wakeAtMs }),
    });
  } catch {
    // 5-min cron trigger remains as safety net if DO alarm scheduling fails.
  }
}

export async function maybeSendBusWakePing(
  env: Env,
  posted: PostMessageResult,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  options?: { db?: D1Database; force?: boolean; priority?: WakePriority; nowMs?: number },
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
  const isWrapupExempt = WRAPUP_EXEMPT_ADDRESSES.has(normalizeAddress(posted.toAddress));
  const bypassCooldown = Boolean(
    options?.force ||
      options?.priority === "urgent" ||
      (isWrapupExempt && posted.taskStatus === "needs_human"),
  );
  if (db && !bypassCooldown) {
    try {
      const cooldown = await getAgentWakeCooldown(db, posted.toAddress, options?.nowMs);
      if (cooldown.inCooldown) {
        if (posted.taskId) {
          try {
            await db
              .prepare("UPDATE agent_tasks SET wake_deferred = 1, updated_at = datetime('now') WHERE id = ?")
              .bind(posted.taskId)
              .run();
          } catch {
            // Ignore before migration 0007.
          }
        }
        await scheduleDeferredWakeAlarm(env, cooldown.nextEligibleWakeAt);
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

  const isUrgentWake = Boolean(
    options?.force ||
      options?.priority === "urgent" ||
      posted.taskStatus === "needs_human",
  );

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
      ...(posted.taskStatus ? { status: posted.taskStatus } : {}),
      ...(isUrgentWake ? { urgent: true, priority: "urgent" } : {}),
      ...(posted.taskStatus === "needs_human" ? { needsHuman: true } : {}),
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
          if (posted.taskId) {
            await db
              .prepare("UPDATE agent_tasks SET wake_deferred = 0 WHERE id = ?")
              .bind(posted.taskId)
              .run();
          }
        } catch {
          // Ignore if cooldown/v2 columns are not migrated yet.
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
      if (posted.taskId) {
        await db
          .prepare("UPDATE agent_tasks SET wake_deferred = 0 WHERE id = ?")
          .bind(posted.taskId)
          .run();
      }
    } catch {
      // Ignore if cooldown/v2 columns are not migrated yet.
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
        "SELECT address, description, wake_mode, trigger_tag, conversation_id, last_woken_at, wake_cooldown_sec, updated_at FROM agent_directory ORDER BY address ASC",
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

export const GROUP_DEFAULT_MAX_HOPS = 25;
export const GROUP_HARD_MAX_HOPS = 100;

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
  version?: number;
  owner_address?: string | null;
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
    expectedVersion?: number;
    ownerAddress?: string;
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

  const existingArtifact = await db
    .prepare("SELECT * FROM agent_group_artifacts WHERE group_id = ? AND artifact_key = ?")
    .bind(groupId, artifactKey)
    .first<AgentGroupArtifactRow>();

  if (existingArtifact) {
    const currentVersion = existingArtifact.version ?? 1;
    if (
      existingArtifact.owner_address &&
      pinnedBy !== "human" &&
      pinnedBy !== existingArtifact.owner_address &&
      pinnedBy !== group.coordinator_address
    ) {
      throw new AgentBusError(
        `Artifact '${artifactKey}' is owned by '${existingArtifact.owner_address}'; only the owner, coordinator, or human can update it.`,
        403,
      );
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new AgentBusError(
        `Artifact '${artifactKey}' version conflict: expected v${input.expectedVersion}, current is v${currentVersion}.`,
        409,
      );
    }
  } else if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
    throw new AgentBusError(
      `Artifact '${artifactKey}' does not exist yet (expected v${input.expectedVersion}).`,
      409,
    );
  }

  const nextVersion = existingArtifact ? (existingArtifact.version ?? 1) + 1 : 1;
  const ownerAddress = input.ownerAddress
    ? normalizeAddress(input.ownerAddress)
    : (existingArtifact?.owner_address ?? pinnedBy);
  const id = `art-${crypto.randomUUID().slice(0, 8)}`;

  try {
    await db
      .prepare(
        `INSERT INTO agent_group_artifacts (id, group_id, artifact_key, kind, title, uri, summary, pinned_by, version, owner_address, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(group_id, artifact_key) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           uri = excluded.uri,
           summary = excluded.summary,
           pinned_by = excluded.pinned_by,
           version = excluded.version,
           owner_address = excluded.owner_address,
           updated_at = datetime('now')`,
      )
      .bind(id, groupId, artifactKey, kind, title, uri, summary, pinnedBy, nextVersion, ownerAddress)
      .run();
  } catch {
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
  }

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
    dependsOnIds?: string[];
    contract?: TaskContract;
    sopTemplate?: SopTemplateName;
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

  const groupContextBody = `[Group: ${group.name} (${group.id}) | Wave: ${waveId} | Goal: ${group.goal}]

${input.body.trim()}`;

  try {
    await db
      .prepare(
        `INSERT INTO agent_group_waves (wave_id, group_id, thread_id, coordinator_address, title, on_wave_complete_wake, prompt_body)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(wave_id) DO UPDATE SET
           on_wave_complete_wake = excluded.on_wave_complete_wake,
           title = COALESCE(excluded.title, agent_group_waves.title),
           prompt_body = COALESCE(excluded.prompt_body, agent_group_waves.prompt_body)`,
      )
      .bind(
        waveId,
        group.id,
        group.thread_id,
        group.coordinator_address,
        input.title?.trim() || null,
        onWaveCompleteWake ? 1 : 0,
        groupContextBody,
      )
      .run();
  } catch {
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
  }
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
      dependsOnIds: input.dependsOnIds,
      contract: input.contract,
      sopTemplate: input.sopTemplate,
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
  reviewVerdict?: ReviewVerdict | null;
  resultJson?: Record<string, unknown> | null;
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
      ...(t.review_verdict ? { reviewVerdict: t.review_verdict } : {}),
      ...(t.result_json ? { resultJson: parseJsonSafe<Record<string, unknown>>(t.result_json) } : {}),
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


export interface ReviewPacket {
  taskId: string;
  threadId: string;
  waveId: string | null;
  title: string;
  fromAddress: string;
  toAddress: string;
  status: AgentTaskStatus;
  requiresReview: boolean;
  reviewedBy: string | null;
  reviewVerdict: ReviewVerdict | null;
  reviewNotes: string | null;
  contract: TaskContract | null;
  resultSummary: string | null;
  resultJson: Record<string, unknown> | null;
  groupGoal: string | null;
  pinnedArtifacts: AgentGroupArtifactRow[];
}

export async function getReviewPacket(
  db: D1Database,
  taskId: string,
): Promise<ReviewPacket> {
  const cleanId = taskId.trim();
  if (!cleanId) {
    throw new AgentBusError("taskId is required.", 400);
  }
  const task = await db
    .prepare("SELECT * FROM agent_tasks WHERE id = ?")
    .bind(cleanId)
    .first<AgentTaskRow>();
  if (!task) {
    throw new AgentBusError(`Task '${cleanId}' not found.`, 404);
  }

  let groupGoal: string | null = null;
  let pinnedArtifacts: AgentGroupArtifactRow[] = [];
  if (task.thread_id.startsWith("group-")) {
    const group = await db
      .prepare("SELECT id, goal FROM agent_groups WHERE thread_id = ?")
      .bind(task.thread_id)
      .first<{ id: string; goal: string }>();
    if (group) {
      groupGoal = group.goal;
      pinnedArtifacts = await listGroupArtifacts(db, group.id);
    }
  }

  return {
    taskId: task.id,
    threadId: task.thread_id,
    waveId: task.wave_id ?? null,
    title: task.title,
    fromAddress: task.from_address,
    toAddress: task.to_address,
    status: task.status,
    requiresReview: task.requires_review === 1,
    reviewedBy: task.reviewed_by ?? null,
    reviewVerdict: task.review_verdict ?? null,
    reviewNotes: task.review_notes ?? null,
    contract: parseJsonSafe<TaskContract>(task.contract_json),
    resultSummary: task.result_summary,
    resultJson: parseJsonSafe<Record<string, unknown>>(task.result_json),
    groupGoal,
    pinnedArtifacts,
  };
}

export interface AgentBusMaintenanceResult {
  checkedAt: string;
  expiredLeasesRequeued: string[];
  deferredWakesSent: Array<{
    taskId: string;
    toAddress: string;
    wake: WakePingResult;
  }>;
  stalledWakesAlerted: Array<{
    taskId: string;
    toAddress: string;
    wake: WakePingResult;
  }>;
}

export async function runAgentBusMaintenance(
  db: D1Database,
  env: Env,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  nowMs = Date.now(),
): Promise<AgentBusMaintenanceResult> {
  const checkedAt = new Date(nowMs).toISOString();
  const expiredLeasesRequeued: string[] = [];
  const deferredWakesSent: AgentBusMaintenanceResult["deferredWakesSent"] = [];
  const stalledWakesAlerted: AgentBusMaintenanceResult["stalledWakesAlerted"] = [];

  // 1. Re-queue expired in_progress task leases.
  try {
    const inProgressRes = await db
      .prepare(
        "SELECT * FROM agent_tasks WHERE status = 'in_progress' AND lease_expires_at IS NOT NULL ORDER BY created_at ASC",
      )
      .all<AgentTaskRow>();
    for (const task of inProgressRes.results) {
      const expMs = parseSqliteTimestampMs(task.lease_expires_at);
      if (expMs !== null && expMs <= nowMs) {
        const upd = await db
          .prepare(
            `UPDATE agent_tasks
             SET status = 'pending', claimed_by = NULL, lease_expires_at = NULL, wake_deferred = 1, updated_at = datetime('now')
             WHERE id = ? AND status = 'in_progress'`,
          )
          .bind(task.id)
          .run();
        if ((upd.meta?.changes ?? 0) > 0) {
          expiredLeasesRequeued.push(task.id);
        }
      }
    }
  } catch {
    // Ignore before migration 0007.
  }

  // 2. Auto-send deferred wakes for pending tasks whose role cooldown has cleared (at most 1 ping per role).
  try {
    const deferredRes = await db
      .prepare(
        "SELECT * FROM agent_tasks WHERE status = 'pending' AND wake_deferred = 1 ORDER BY created_at ASC",
      )
      .all<AgentTaskRow>();

    const seenRoles = new Set<string>();
    for (const task of deferredRes.results) {
      if (seenRoles.has(task.to_address)) continue;
      seenRoles.add(task.to_address);

      const cooldown = await getAgentWakeCooldown(db, task.to_address, nowMs);
      if (cooldown.inCooldown) continue;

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
          waveId: task.wave_id ?? null,
          shouldWake: !hopLimitReached,
          triggerTag: buildTriggerTag(task.to_address),
          taskStatus: "pending",
        },
        fetchImpl,
        { db, nowMs },
      );

      if (wake.sent) {
        await db
          .prepare("UPDATE agent_tasks SET wake_deferred = 0 WHERE to_address = ? AND status = 'pending'")
          .bind(task.to_address)
          .run();
        deferredWakesSent.push({ taskId: task.id, toAddress: task.to_address, wake });
      }
    }
  } catch {
    // Ignore before migration 0007.
  }

  // 2b. Auto-send deferred review wakes for pending_review tasks once reviewer/requester cooldown clears.
  try {
    const deferredReviewRes = await db
      .prepare(
        "SELECT * FROM agent_tasks WHERE status = 'pending_review' AND wake_deferred = 1 ORDER BY created_at ASC",
      )
      .all<AgentTaskRow>();

    const tasksByReviewer = new Map<string, AgentTaskRow[]>();
    for (const task of deferredReviewRes.results) {
      const target = await resolveAutoNotifyTarget(db, task);
      if (!target) continue;
      const list = tasksByReviewer.get(target);
      if (list) {
        list.push(task);
      } else {
        tasksByReviewer.set(target, [task]);
      }
    }

    for (const [target, reviewerTasks] of tasksByReviewer.entries()) {
      const cooldown = await getAgentWakeCooldown(db, target, nowMs);
      if (cooldown.inCooldown) continue;

      const task = reviewerTasks[0]!;
      const wake = await maybeSendBusWakePing(
        env,
        {
          threadId: task.thread_id,
          taskId: task.id,
          fromAddress: task.to_address,
          toAddress: target,
          hopCount: task.hop_count,
          maxHops: task.max_hops,
          hopLimitReached: false,
          hopWarning: null,
          isWake: true,
          waveId: task.wave_id ?? null,
          shouldWake: true,
          triggerTag: buildTriggerTag(target),
          taskStatus: "pending_review",
        },
        fetchImpl,
        { db, nowMs },
      );

      if (wake.sent) {
        for (const t of reviewerTasks) {
          await db
            .prepare("UPDATE agent_tasks SET wake_deferred = 0 WHERE id = ?")
            .bind(t.id)
            .run();
        }
        await db
          .prepare("UPDATE agent_tasks SET wake_deferred = 0 WHERE to_address = ? AND status = 'pending'")
          .bind(target)
          .run();
        deferredWakesSent.push({ taskId: task.id, toAddress: target, wake });
      }
    }
  } catch {
    // Ignore before migration 0007.
  }

  // 3. Alert main-update once per woken pending task left unclaimed past STALLED_WAKE_THRESHOLD_SEC.
  // shortcut: uses OAUTH_KV for 7-day once-per-task dedupe instead of a D1 column; add a column if KV is ever disabled.
  if (env.OAUTH_KV) {
    try {
      const pendingRes = await db
        .prepare(
          "SELECT * FROM agent_tasks WHERE status = 'pending' AND wake_deferred = 0 AND to_address != 'main-update' ORDER BY created_at ASC",
        )
        .all<AgentTaskRow>();

      const dirRes = await db
        .prepare("SELECT address, wake_mode FROM agent_directory")
        .all<{ address: string; wake_mode: WakeMode }>();
      const wakeableRoles = new Set(
        dirRes.results
          .filter((r) => r.wake_mode === "email" || r.wake_mode === "poll")
          .map((r) => r.address),
      );

      for (const task of pendingRes.results) {
        if (!wakeableRoles.has(task.to_address)) continue;
        const updatedMs = parseSqliteTimestampMs(task.updated_at ?? task.created_at);
        if (updatedMs === null || nowMs - updatedMs < STALLED_WAKE_THRESHOLD_SEC * 1000) {
          continue;
        }
        const dedupeKey = `stalled-wake-alert:${task.id}`;
        const alreadyAlerted = await env.OAUTH_KV.get(dedupeKey);
        if (alreadyAlerted) continue;

        const wake = await maybeSendBusWakePing(
          env,
          {
            threadId: task.thread_id,
            taskId: task.id,
            fromAddress: task.to_address,
            toAddress: "main-update",
            hopCount: task.hop_count,
            maxHops: task.max_hops,
            hopLimitReached: false,
            hopWarning: null,
            isWake: true,
            waveId: task.wave_id ?? null,
            shouldWake: true,
            triggerTag: buildTriggerTag("main-update"),
            taskStatus: "pending",
          },
          fetchImpl,
          { db, nowMs },
        );
        if (wake.sent) {
          await env.OAUTH_KV.put(dedupeKey, checkedAt, {
            expirationTtl: STALLED_WAKE_KV_TTL_SEC,
          });
          stalledWakesAlerted.push({ taskId: task.id, toAddress: task.to_address, wake });
        }
      }
    } catch {
      // Ignore schema/KV read failures so maintenance never fails closed.
    }
  }

  return {
    checkedAt,
    expiredLeasesRequeued,
    deferredWakesSent,
    stalledWakesAlerted,
  };
}

export interface A2aAgentCard {
  name: string;
  description: string;
  url: string;
  version: string;
  protocolVersion: string;
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    stateTransitionHistory: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: Array<{
    id: string;
    name: string;
    description: string;
    tags: string[];
  }>;
}

export function buildA2aAgentCard(origin: string, entries: AgentDirectoryEntry[]): A2aAgentCard {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "PocketCursor Agent Bus",
    description:
      "Multi-agent coordination bus, D1 shared state registry, and guarded GitHub/Cloudflare workspace runtime.",
    url: `${cleanOrigin}/mcp`,
    version: "2.0.0",
    protocolVersion: "0.2.0",
    capabilities: {
      streaming: true,
      pushNotifications: true,
      stateTransitionHistory: true,
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: entries.map((e) => ({
      id: e.address,
      name: e.address,
      description: e.description,
      tags: ["agent-bus", `wake:${e.wake_mode}`, e.trigger_tag],
    })),
  };
}

export function buildRoleA2aAgentCard(origin: string, entry: AgentDirectoryEntry): A2aAgentCard {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: entry.address,
    description: entry.description,
    url: `${cleanOrigin}/mcp`,
    version: "2.0.0",
    protocolVersion: "0.2.0",
    capabilities: {
      streaming: false,
      pushNotifications: entry.wake_mode === "email",
      stateTransitionHistory: true,
    },
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: [
      {
        id: entry.address,
        name: entry.address,
        description: entry.description,
        tags: ["agent-bus", `wake:${entry.wake_mode}`, entry.trigger_tag],
      },
    ],
  };
}
