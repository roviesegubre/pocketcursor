import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import {
  AgentBusError,
  GROUP_DEFAULT_MAX_HOPS,
  GROUP_HARD_MAX_HOPS,
  broadcastToAgentGroup,
  buildA2aAgentCard,
  buildRoleA2aAgentCard,
  buildTriggerTag,
  claimAgentTask,
  clampGroupMaxHops,
  clampMaxHops,
  completeAgentTask,
  computeHopWarning,
  createAgentGroup,
  getAgentGroup,
  getReviewPacket,
  getWaveStatus,
  repingAgentWave,
  listAgentDirectory,
  listAgentGroups,
  maybeSendBusWakePing,
  normalizeAddress,
  pinGroupArtifact,
  postAgentMessage,
  readAgentThread,
  registerAgent,
  reviewAgentTask,
  runAgentBusMaintenance,
  STALLED_WAKE_THRESHOLD_SEC,
  updateAgentGroup,
  wakeAgentRoles,
  type AgentDirectoryEntry,
  type AgentGroupArtifactRow,
  type AgentGroupMemberRow,
  type AgentGroupRow,
  type AgentGroupWaveRow,
  type AgentMessageRow,
  type AgentTaskRow,
} from "../src/agent-bus";

/** Lightweight in-memory D1 mock supporting the Agent Bus queries. */
export function createMockBusDb(): D1Database {
  const directory = new Map<string, AgentDirectoryEntry>();
  const tasks = new Map<string, AgentTaskRow>();
  const messages: AgentMessageRow[] = [];
  const groups = new Map<string, AgentGroupRow>();
  const groupMembers = new Map<string, AgentGroupMemberRow>();
  const groupArtifacts = new Map<string, AgentGroupArtifactRow>();
  const groupWaves = new Map<string, AgentGroupWaveRow>();
  const taskDependencies = new Set<string>(); // `${taskId}:${dependsOnTaskId}`
  let nextMsgId = 1;

  const makeStatement = (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    const stmt = {
      bind(...args: unknown[]) {
        return makeStatement(sql, args);
      },
      async run() {
        if (normalized.startsWith("UPDATE agent_directory SET last_woken_at")) {
          const [address] = params as [string];
          const existing = directory.get(address);
          if (existing) {
            existing.last_woken_at = new Date().toISOString();
            directory.set(address, existing);
          }
          return { meta: { changes: existing ? 1 : 0 } };
        }
        if (normalized.startsWith("INSERT INTO agent_directory")) {
          const [
            address,
            description,
            wake_mode,
            trigger_tag,
            conversation_id,
            wake_cooldown_sec,
            updateConv,
            updateCooldown,
          ] = params as [
            string,
            string,
            AgentDirectoryEntry["wake_mode"],
            string,
            string | null,
            number,
            number,
            number,
          ];
          const existing = directory.get(address);
          const nextConversationId = existing
            ? updateConv === 1
              ? conversation_id
              : (existing.conversation_id ?? null)
            : conversation_id;
          const nextCooldown = existing
            ? updateCooldown === 1
              ? wake_cooldown_sec
              : (existing.wake_cooldown_sec ?? 900)
            : wake_cooldown_sec;
          directory.set(address, {
            address,
            description,
            wake_mode,
            trigger_tag,
            conversation_id: nextConversationId,
            last_woken_at: existing?.last_woken_at ?? null,
            wake_cooldown_sec: nextCooldown,
            updated_at: "2026-12-23T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_tasks")) {
          const [
            id,
            thread_id,
            from_address,
            to_address,
            title,
            payload,
            status,
            depends_on,
            hop_count,
            max_hops,
            requires_review,
            wave_id,
            contract_json,
          ] = params as [
            string,
            string,
            string,
            string,
            string,
            string,
            AgentTaskRow["status"],
            string | null,
            number,
            number,
            number | undefined,
            string | null | undefined,
            string | null | undefined,
          ];
          tasks.set(id, {
            id,
            thread_id,
            from_address,
            to_address,
            title,
            payload,
            status,
            depends_on,
            hop_count,
            max_hops,
            claimed_by: null,
            result_summary: null,
            requires_review: requires_review ?? 0,
            reviewed_by: null,
            review_notes: null,
            wave_id: wave_id ?? null,
            lease_expires_at: null,
            wake_deferred: 0,
            contract_json: contract_json ?? null,
            result_json: null,
            review_verdict: null,
            created_at: `2026-12-23T00:00:0${tasks.size}Z`,
            updated_at: "2026-12-23T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_messages")) {
          const [thread_id, task_id, from_address, to_address, body, hop_count, wave_id, is_wake] = params as [
            string,
            string | null,
            string,
            string,
            string,
            number,
            string | null | undefined,
            number | undefined,
          ];
          messages.push({
            id: nextMsgId++,
            thread_id,
            task_id,
            from_address,
            to_address,
            body,
            hop_count,
            wave_id: wave_id ?? null,
            is_wake: is_wake ?? 1,
            created_at: "2026-12-23T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT OR IGNORE INTO agent_task_dependencies")) {
          const [task_id, depends_on_task_id] = params as [string, string];
          taskDependencies.add(`${task_id}:${depends_on_task_id}`);
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = 'in_progress'")) {
          const hasLease = normalized.includes("lease_expires_at = ?");
          const claimed_by = params[0] as string;
          const lease_expires_at = hasLease ? (params[1] as string | null) : null;
          const id = (hasLease ? params[2] : params[1]) as string;
          const to_address = (hasLease ? params[3] : params[2]) as string;
          const existing = tasks.get(id);
          if (
            !existing ||
            existing.to_address !== to_address ||
            (existing.status !== "pending" && existing.status !== "blocked")
          ) {
            return { success: true, meta: { changes: 0 } };
          }
          existing.status = "in_progress";
          existing.claimed_by = claimed_by;
          existing.lease_expires_at = lease_expires_at;
          existing.wake_deferred = 0;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = ?, result_summary = ?")) {
          const hasResultJson = normalized.includes("result_json =");
          const status = params[0] as AgentTaskRow["status"];
          const result_summary = params[1] as string;
          const result_json = hasResultJson ? (params[2] as string | null) : null;
          const id = (hasResultJson ? params[3] : params[2]) as string;
          const existing = tasks.get(id);
          if (!existing) {
            return { success: true, meta: { changes: 0 } };
          }
          existing.status = status;
          existing.result_summary = result_summary;
          if (result_json !== null) existing.result_json = result_json;
          existing.lease_expires_at = null;
          existing.wake_deferred = 0;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET wake_deferred = 1")) {
          const [id] = params as [string];
          const existing = tasks.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.wake_deferred = 1;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET wake_deferred = 0 WHERE to_address = ?")) {
          const [to_address] = params as [string];
          let changes = 0;
          for (const t of tasks.values()) {
            if (t.to_address === to_address && t.status === "pending") {
              t.wake_deferred = 0;
              changes += 1;
            }
          }
          return { success: true, meta: { changes } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET wake_deferred = 0 WHERE id = ?")) {
          const [id] = params as [string];
          const existing = tasks.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.wake_deferred = 0;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_groups")) {
          const [id, name, goal, coordinator_address, thread_id, max_hops] = params as [
            string,
            string,
            string,
            string,
            string,
            number,
          ];
          groups.set(id, {
            id,
            name,
            goal,
            coordinator_address,
            thread_id,
            status: "active",
            max_hops,
            created_at: "2026-12-25T00:00:00Z",
            updated_at: "2026-12-25T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_group_members")) {
          const [group_id, agent_address, role_in_group] = params as [
            string,
            string,
            AgentGroupMemberRow["role_in_group"],
          ];
          groupMembers.set(`${group_id}:${agent_address}`, {
            group_id,
            agent_address,
            role_in_group,
            added_at: "2026-12-25T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = 'pending', updated_at =")) {
          const [id] = params as [string];
          const existing = tasks.get(id);
          if (!existing || existing.status !== "blocked") {
            return { success: true, meta: { changes: 0 } };
          }
          existing.status = "pending";
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = 'done', reviewed_by = ?")) {
          const [reviewed_by, review_notes, id] = params as [string, string, string];
          const existing = tasks.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.status = "done";
          existing.reviewed_by = reviewed_by;
          existing.review_notes = review_notes;
          existing.review_verdict = "approve";
          existing.lease_expires_at = null;
          existing.wake_deferred = 0;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = ?, reviewed_by = ?")) {
          const hasVerdict = normalized.includes("review_verdict = ?");
          const status = params[0] as AgentTaskRow["status"];
          const reviewed_by = params[1] as string;
          const review_notes = params[2] as string;
          const review_verdict = hasVerdict ? (params[3] as AgentTaskRow["review_verdict"]) : null;
          const id = (hasVerdict ? params[4] : params[3]) as string;
          const existing = tasks.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.status = status;
          existing.reviewed_by = reviewed_by;
          existing.review_notes = review_notes;
          if (review_verdict) existing.review_verdict = review_verdict;
          return { success: true, meta: { changes: 1 } };
        }
        if (
          normalized.startsWith(
            "UPDATE agent_tasks SET status = 'pending', claimed_by = NULL, lease_expires_at = NULL, wake_deferred = 1",
          )
        ) {
          const [id] = params as [string];
          const existing = tasks.get(id);
          if (!existing || existing.status !== "in_progress") {
            return { success: true, meta: { changes: 0 } };
          }
          existing.status = "pending";
          existing.claimed_by = null;
          existing.lease_expires_at = null;
          existing.wake_deferred = 1;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = 'pending', claimed_by = NULL")) {
          const [reviewed_by, review_notes, id] = params as [string, string, string];
          const existing = tasks.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.status = "pending";
          existing.claimed_by = null;
          existing.lease_expires_at = null;
          existing.reviewed_by = reviewed_by;
          existing.review_notes = review_notes;
          existing.review_verdict = "request_changes";
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_group_artifacts")) {
          const [id, group_id, artifact_key, kind, title, uri, summary, pinned_by, version, owner_address] =
            params as [
              string,
              string,
              string,
              AgentGroupArtifactRow["kind"],
              string,
              string,
              string | null,
              string,
              number | undefined,
              string | null | undefined,
            ];
          const mapKey = `${group_id}:${artifact_key}`;
          const prev = groupArtifacts.get(mapKey);
          groupArtifacts.set(mapKey, {
            id: prev?.id ?? id,
            group_id,
            artifact_key,
            kind,
            title,
            uri,
            summary,
            pinned_by,
            version: version ?? (prev?.version ?? 0) + 1,
            owner_address: owner_address !== undefined ? owner_address : (prev?.owner_address ?? null),
            updated_at: "2026-12-25T00:02:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_groups SET goal = ?, status = ?, max_hops = ?")) {
          const [goal, status, max_hops, id] = params as [
            string,
            AgentGroupRow["status"],
            number,
            string,
          ];
          const existing = groups.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.goal = goal;
          existing.status = status;
          existing.max_hops = max_hops;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_groups SET updated_at =")) {
          const [id] = params as [string];
          const existing = groups.get(id);
          if (!existing) return { success: true, meta: { changes: 0 } };
          existing.updated_at = "2026-12-25T00:01:00Z";
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_group_waves")) {
          const [
            wave_id,
            group_id,
            thread_id,
            coordinator_address,
            title,
            on_wave_complete_wake,
            prompt_body,
          ] = params as [string, string, string, string, string | null, number, string | null | undefined];
          const prev = groupWaves.get(wave_id);
          groupWaves.set(wave_id, {
            wave_id,
            group_id,
            thread_id,
            coordinator_address,
            title: title ?? prev?.title ?? null,
            on_wave_complete_wake,
            coordinator_notified_at: prev?.coordinator_notified_at ?? null,
            prompt_body: prompt_body ?? prev?.prompt_body ?? null,
            created_at: "2026-12-25T00:03:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_group_waves SET coordinator_notified_at =")) {
          const [wave_id] = params as [string];
          const existing = groupWaves.get(wave_id);
          if (!existing || existing.coordinator_notified_at) {
            return { success: true, meta: { changes: 0 } };
          }
          existing.coordinator_notified_at = "2026-12-25T00:04:00Z";
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("DELETE FROM agent_group_members")) {
          const [group_id, agent_address] = params as [string, string];
          const deleted = groupMembers.delete(`${group_id}:${agent_address}`);
          return { success: true, meta: { changes: deleted ? 1 : 0 } };
        }
        throw new Error(`Unhandled run SQL: ${normalized}`);
      },
      async first<T>() {
        if (normalized.startsWith("SELECT address, description, wake_mode, trigger_tag")) {
          const [address] = params as [string];
          return (directory.get(address) ?? null) as T | null;
        }
        if (normalized.startsWith("SELECT MAX(hop_count)")) {
          const [threadId] = params as [string];
          const threadMsgs = messages.filter(
            (m) => m.thread_id === threadId && (normalized.includes("is_wake = 1") ? m.is_wake !== 0 : true),
          );
          const maxHop = threadMsgs.reduce((acc, m) => Math.max(acc, m.hop_count), 0);
          return { max_hop: threadMsgs.length > 0 ? maxHop : null } as T;
        }
        if (normalized.startsWith("SELECT MAX(max_hops)")) {
          const [threadId] = params as [string];
          const threadTasks = [...tasks.values()].filter((t) => t.thread_id === threadId);
          const maxHops = threadTasks.reduce((acc, t) => Math.max(acc, t.max_hops), 0);
          return { max_hops: threadTasks.length > 0 ? maxHops : null } as T;
        }
        if (normalized.startsWith("SELECT status FROM agent_tasks WHERE id = ?")) {
          const [id] = params as [string];
          const t = tasks.get(id);
          return (t ? { status: t.status } : null) as T | null;
        }
        if (normalized.startsWith("SELECT * FROM agent_tasks WHERE id = ?")) {
          const [id] = params as [string];
          return (tasks.get(id) ?? null) as T | null;
        }
        if (normalized.startsWith("SELECT max_hops FROM agent_groups WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const found = [...groups.values()].find((g) => g.thread_id === threadId);
          return (found ? { max_hops: found.max_hops } : null) as T | null;
        }
        if (normalized.startsWith("SELECT * FROM agent_group_waves WHERE wave_id = ?")) {
          const [waveId] = params as [string];
          return (groupWaves.get(waveId) ?? null) as T | null;
        }
        if (normalized.startsWith("SELECT COUNT(*) AS remaining FROM agent_tasks WHERE wave_id = ?")) {
          const [waveId] = params as [string];
          const remaining = [...tasks.values()].filter(
            (t) => t.wave_id === waveId && t.status !== "done",
          ).length;
          return { remaining } as T;
        }
        if (normalized.startsWith("SELECT * FROM agent_groups WHERE id = ?")) {
          const [id] = params as [string];
          return (groups.get(id) ?? null) as T | null;
        }
        if (
          normalized.startsWith("SELECT * FROM agent_groups WHERE thread_id = ?") ||
          normalized.startsWith("SELECT id FROM agent_groups WHERE thread_id = ?") ||
          normalized.startsWith("SELECT id, goal FROM agent_groups WHERE thread_id = ?")
        ) {
          const [threadId] = params as [string];
          const found = [...groups.values()].find((g) => g.thread_id === threadId) ?? null;
          return found as T | null;
        }
        if (
          normalized.startsWith(
            "SELECT group_id, agent_address, role_in_group, added_at FROM agent_group_members WHERE group_id = ? AND agent_address = ?",
          )
        ) {
          const [group_id, agent_address] = params as [string, string];
          return (groupMembers.get(`${group_id}:${agent_address}`) ?? null) as T | null;
        }
        if (
          normalized.startsWith(
            "SELECT * FROM agent_group_artifacts WHERE group_id = ? AND artifact_key = ?",
          )
        ) {
          const [group_id, artifact_key] = params as [string, string];
          return (groupArtifacts.get(`${group_id}:${artifact_key}`) ?? null) as T | null;
        }
        if (normalized.includes("FROM agent_directory WHERE address = ?")) {
          const [address] = params as [string];
          const entry = directory.get(address) ?? null;
          return entry as T | null;
        }
        throw new Error(`Unhandled first SQL: ${normalized}`);
      },
      async all<T>() {
        if (normalized.includes("FROM agent_tasks WHERE wave_id = ? AND status = 'pending'")) {
          const [waveId] = params as [string];
          const results = [...tasks.values()].filter(
            (t) => t.wave_id === waveId && t.status === "pending",
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE wave_id = ? AND status IN ('pending', 'in_progress')")) {
          const [waveId] = params as [string];
          const results = [...tasks.values()].filter(
            (t) => t.wave_id === waveId && (t.status === "pending" || t.status === "in_progress"),
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_directory ORDER BY address ASC")) {
          const results = [...directory.values()].sort((a, b) =>
            a.address.localeCompare(b.address),
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE to_address = ?")) {
          const [toAddress] = params as [string];
          const results = [...tasks.values()].filter(
            (t) =>
              t.to_address === toAddress && (t.status === "pending" || t.status === "blocked"),
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE thread_id = ? AND wave_id = ?")) {
          const [threadId, waveId] = params as [string, string];
          const results = [...tasks.values()].filter(
            (t) => t.thread_id === threadId && t.wave_id === waveId,
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const results = [...tasks.values()].filter((t) => t.thread_id === threadId);
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE wave_id = ? ORDER BY")) {
          const [waveId] = params as [string];
          const results = [...tasks.values()].filter((t) => t.wave_id === waveId);
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_messages WHERE thread_id = ? AND wave_id = ?")) {
          const [threadId, waveId] = params as [string, string];
          const results = messages.filter((m) => m.thread_id === threadId && m.wave_id === waveId);
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_messages WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const results = messages.filter((m) => m.thread_id === threadId);
          return { results: results as T[] };
        }
        if (normalized.startsWith("SELECT * FROM agent_groups WHERE status = ?")) {
          const [status] = params as [AgentGroupRow["status"]];
          const results = [...groups.values()].filter((g) => g.status === status);
          return { results: results as T[] };
        }
        if (normalized.startsWith("SELECT * FROM agent_groups ORDER BY")) {
          return { results: [...groups.values()] as T[] };
        }
        if (normalized.includes("FROM agent_group_members WHERE group_id = ?")) {
          const [group_id] = params as [string];
          const results = [...groupMembers.values()]
            .filter((m) => m.group_id === group_id)
            .sort((a, b) => a.agent_address.localeCompare(b.agent_address));
          return { results: results as T[] };
        }
        if (normalized.startsWith("SELECT status FROM agent_tasks WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const results = [...tasks.values()]
            .filter((t) => t.thread_id === threadId)
            .map((t) => ({ status: t.status }));
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE depends_on = ? AND status = 'blocked'")) {
          const [dependsOn] = params as [string];
          const results = [...tasks.values()].filter(
            (t) => t.depends_on === dependsOn && t.status === "blocked",
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_group_artifacts WHERE group_id = ?")) {
          const [group_id] = params as [string];
          const results = [...groupArtifacts.values()].filter((a) => a.group_id === group_id);
          return { results: results as T[] };
        }
        if (normalized.startsWith("SELECT depends_on_task_id FROM agent_task_dependencies WHERE task_id = ?")) {
          const [task_id] = params as [string];
          const results = [...taskDependencies]
            .filter((k) => k.startsWith(`${task_id}:`))
            .map((k) => ({ depends_on_task_id: k.slice(task_id.length + 1) }));
          return { results: results as T[] };
        }
        if (normalized.includes("INNER JOIN agent_task_dependencies d ON d.task_id = t.id")) {
          const [parentId] = params as [string];
          const childIds = new Set(
            [...taskDependencies]
              .filter((k) => k.endsWith(`:${parentId}`))
              .map((k) => k.slice(0, k.length - parentId.length - 1)),
          );
          const results = [...tasks.values()].filter(
            (t) => childIds.has(t.id) && t.status === "blocked",
          );
          return { results: results as T[] };
        }
        if (normalized.startsWith("SELECT * FROM agent_group_waves WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const results = [...groupWaves.values()].filter((w) => w.thread_id === threadId);
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE status = 'in_progress' AND lease_expires_at IS NOT NULL")) {
          const results = [...tasks.values()].filter(
            (t) => t.status === "in_progress" && t.lease_expires_at !== null && t.lease_expires_at !== undefined,
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE status = 'pending' AND wake_deferred = 1")) {
          const results = [...tasks.values()].filter(
            (t) => t.status === "pending" && t.wake_deferred === 1,
          );
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_tasks WHERE status = 'pending' AND wake_deferred = 0")) {
          const results = [...tasks.values()].filter(
            (t) => t.status === "pending" && (t.wake_deferred ?? 0) === 0 && t.to_address !== "main-update",
          );
          return { results: results as T[] };
        }
        if (normalized.includes("SELECT address, wake_mode FROM agent_directory")) {
          return {
            results: [...directory.values()].map((a) => ({
              address: a.address,
              wake_mode: a.wake_mode,
            })) as T[],
          };
        }
        if (normalized.includes("FROM agent_tasks WHERE status = 'pending_review' AND wake_deferred = 1")) {
          const results = [...tasks.values()].filter(
            (t) => t.status === "pending_review" && t.wake_deferred === 1,
          );
          return { results: results as T[] };
        }
        throw new Error(`Unhandled all SQL: ${normalized}`);
      },
    };
    return stmt;
  };

  return {
    prepare(sql: string) {
      return makeStatement(sql);
    },
  } as unknown as D1Database;
}

describe("Agent Bus address & hop guardrails", () => {
  it("normalizes valid addresses and rejects invalid ones", () => {
    expect(normalizeAddress("Reviewer")).toBe("reviewer");
    expect(normalizeAddress(" gcp-debugger_1 ")).toBe("gcp-debugger_1");
    expect(buildTriggerTag("Reviewer")).toBe("[PC-BUS] to:reviewer");
    expect(() => normalizeAddress("bad address!")).toThrow(AgentBusError);
    expect(() => normalizeAddress("x")).toThrow(AgentBusError);
  });

  it("clamps maxHops to [1, 12] with default 6", () => {
    expect(clampMaxHops(undefined)).toBe(6);
    expect(clampMaxHops(0)).toBe(1);
    expect(clampMaxHops(99)).toBe(12);
  });

  it("registers and lists agent roles in D1", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "reviewer",
      description: "Reviews PR diffs and CI checks",
      wakeMode: "email",
    });
    await registerAgent(db, {
      address: "planner",
      description: "Scopes architecture and delegates tasks",
      wakeMode: "manual",
    });

    const list = await listAgentDirectory(db);
    expect(list.map((a) => a.address)).toEqual(["planner", "reviewer"]);
    expect(list[1]?.trigger_tag).toBe("[PC-BUS] to:reviewer");
  });

  it("enforces max_hops and marks overflow messages as needs_human without waking", async () => {
    const db = createMockBusDb();
    const m1 = await postAgentMessage(db, {
      fromAddress: "planner",
      toAddress: "reviewer",
      threadId: "pr-42",
      body: "Hop 1",
      maxHops: 2,
    });
    expect(m1.hopCount).toBe(1);
    expect(m1.hopLimitReached).toBe(false);
    expect(m1.shouldWake).toBe(true);

    const m2 = await postAgentMessage(db, {
      fromAddress: "reviewer",
      toAddress: "planner",
      threadId: "pr-42",
      body: "Hop 2",
      maxHops: 2,
    });
    expect(m2.hopCount).toBe(2);
    expect(m2.hopLimitReached).toBe(false);
    expect(m2.shouldWake).toBe(true);

    const m3 = await postAgentMessage(db, {
      fromAddress: "planner",
      toAddress: "reviewer",
      threadId: "pr-42",
      body: "Hop 3 (should stop)",
      maxHops: 2,
    });
    expect(m3.hopCount).toBe(3);
    expect(m3.hopLimitReached).toBe(true);
    expect(m3.shouldWake).toBe(false);
    expect(m3.taskStatus).toBe("needs_human");

    const thread = await readAgentThread(db, "pr-42");
    expect(thread.messages).toHaveLength(3);
    expect(thread.tasks).toHaveLength(3);
  });

  it("blocks dependent tasks until parent task is done and prevents double-claiming", async () => {
    const db = createMockBusDb();
    const first = await postAgentMessage(db, {
      fromAddress: "planner",
      toAddress: "coder",
      threadId: "feat-1",
      body: "Implement backend",
    });
    const second = await postAgentMessage(db, {
      fromAddress: "planner",
      toAddress: "reviewer",
      threadId: "feat-1",
      body: "Review backend after implementation",
      dependsOn: first.taskId ?? undefined,
    });

    expect(second.taskStatus).toBe("blocked");
    expect(second.shouldWake).toBe(false);

    const blockedAttempt = await claimAgentTask(db, {
      claimedBy: "reviewer",
      taskId: second.taskId ?? undefined,
    });
    expect(blockedAttempt.claimed).toBe(false);
    expect(blockedAttempt.reason).toContain("blocked");

    const firstClaim = await claimAgentTask(db, { claimedBy: "coder" });
    expect(firstClaim.claimed).toBe(true);
    expect(firstClaim.task?.id).toBe(first.taskId);

    // Mismatched role cannot claim another role's task
    const wrongRoleClaim = await claimAgentTask(db, {
      claimedBy: "other-role",
      taskId: first.taskId ?? undefined,
    });
    expect(wrongRoleClaim.claimed).toBe(false);
    expect(wrongRoleClaim.reason).toContain("addressed to 'coder'");

    // Same role re-claiming its own in-progress task is idempotent
    const duplicateClaim = await claimAgentTask(db, {
      claimedBy: "coder",
      taskId: first.taskId ?? undefined,
    });
    expect(duplicateClaim.claimed).toBe(true);
    expect(duplicateClaim.idempotent).toBe(true);
    expect(duplicateClaim.task?.id).toBe(first.taskId);

    await completeAgentTask(db, {
      taskId: first.taskId!,
      resultSummary: "Implemented cleanly",
    });

    // Now the dependent reviewer task can be claimed
    const unblockedClaim = await claimAgentTask(db, { claimedBy: "reviewer" });
    expect(unblockedClaim.claimed).toBe(true);
    expect(unblockedClaim.task?.id).toBe(second.taskId);
  });

  it("treats Apps Script JSON { ok: false } and HTML responses as failed wake pings", async () => {
    const posted = {
      threadId: "thread-1",
      taskId: "task-1",
      fromAddress: "architect",
      toAddress: "coder",
      hopCount: 1,
      maxHops: 3,
      hopLimitReached: false,
      isWake: true,
      shouldWake: true,
      triggerTag: "[PC-BUS] to:coder",
      taskStatus: "pending" as const,
    };
    const env = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/test/exec",
      BUS_WAKE_WEBHOOK_SECRET: "shared-secret",
    } as never;

    const unauth = await maybeSendBusWakePing(env, posted, async () =>
      new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(unauth).toEqual({ sent: false, status: 200, reason: "unauthorized" });

    const html = await maybeSendBusWakePing(env, posted, async () =>
      new Response("<html>Sign in</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
    expect(html).toEqual({
      sent: false,
      status: 200,
      reason: "webhook_returned_html_check_webapp_access",
    });

    const ok = await maybeSendBusWakePing(env, posted, async () =>
      new Response(JSON.stringify({ ok: true, subject: "[PC-BUS] to:coder thread:thread-1 hop:1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(ok).toEqual({ sent: true, status: 200 });
  });

  it("rejects mismatched role claims on pending tasks and toAddress overrides", async () => {
    const db = createMockBusDb();
    const posted = await postAgentMessage(db, {
      fromAddress: "architect",
      toAddress: "inkdrop-builder",
      body: "Run InkDrop tests",
    });

    const wrongById = await claimAgentTask(db, {
      claimedBy: "pocketcursor-architect",
      taskId: posted.taskId ?? undefined,
    });
    expect(wrongById.claimed).toBe(false);
    expect(wrongById.reason).toContain("addressed to 'inkdrop-builder'");

    const wrongByAddress = await claimAgentTask(db, {
      claimedBy: "pocketcursor-architect",
      toAddress: "inkdrop-builder",
    });
    expect(wrongByAddress.claimed).toBe(false);
    expect(wrongByAddress.reason).toContain("cannot claim tasks addressed to 'inkdrop-builder'");

    const rightRole = await claimAgentTask(db, {
      claimedBy: "inkdrop-builder",
      taskId: posted.taskId ?? undefined,
    });
    expect(rightRole.claimed).toBe(true);
  });

  it("defaults shouldWake to false when createTask is false and honors explicit wake override", async () => {
    const db = createMockBusDb();
    const env = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/test/exec",
    } as never;

    const infoReply = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "pocketcursor-architect",
      threadId: "thread-info",
      body: "FYI all tests pass.",
      createTask: false,
    });
    expect(infoReply.taskId).toBeNull();
    expect(infoReply.shouldWake).toBe(false);

    const skippedPing = await maybeSendBusWakePing(env, infoReply);
    expect(skippedPing).toEqual({ sent: false, reason: "wake_disabled" });

    const silentTask = await postAgentMessage(db, {
      fromAddress: "architect",
      toAddress: "coder",
      threadId: "thread-info",
      body: "Queue quietly for manual pickup",
      createTask: true,
      wake: false,
    });
    expect(silentTask.shouldWake).toBe(false);

    const forcedWakeInfo = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "pocketcursor-architect",
      threadId: "thread-info",
      body: "Urgent FYI",
      createTask: false,
      wake: true,
    });
    expect(forcedWakeInfo.shouldWake).toBe(true);
  });

  it("prepends optional repo/branch/prNumber/commitSha context metadata cleanly", async () => {
    const db = createMockBusDb();
    const posted = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "pocketcursor-architect",
      threadId: "thread-meta",
      body: "Please review latest commit.",
      repo: "JohnRovieSegubre/inkdrop",
      branch: "fix/remove-upload-price-and-payment-debug",
      prNumber: 2,
      commitSha: "d45a19d",
    });

    const thread = await readAgentThread(db, posted.threadId);
    expect(thread.messages[0]?.body).toBe(
      "[Context: repo=JohnRovieSegubre/inkdrop | branch=fix/remove-upload-price-and-payment-debug | pr=#2 | commit=d45a19d]\n\nPlease review latest commit.",
    );
    expect(thread.tasks[0]?.title).toBe("Please review latest commit.");
  });
});

describe("Agent Bus Groups (shared goal instances)", () => {
  it("creates a shared goal group, lists progress, and updates members safely", async () => {
    const db = createMockBusDb();
    const group = await createAgentGroup(db, {
      id: "inkdrop-kiosk-v2",
      name: "InkDrop Kiosk Launch",
      goal: "Ship P0 kiosk privacy, live printer banner, and paid-job recovery.",
      coordinatorAddress: "pocketcursor-architect",
      members: [
        { address: "inkdrop-builder", roleInGroup: "member" },
        { address: "qa-tester", roleInGroup: "reviewer" },
      ],
    });

    expect(group.id).toBe("inkdrop-kiosk-v2");
    expect(group.thread_id).toBe("group-inkdrop-kiosk-v2");
    expect(group.members.map((m) => m.agent_address)).toEqual([
      "inkdrop-builder",
      "pocketcursor-architect",
      "qa-tester",
    ]);

    await expect(
      updateAgentGroup(db, {
        groupId: "inkdrop-kiosk-v2",
        removeMembers: ["pocketcursor-architect"],
      }),
    ).rejects.toThrow(AgentBusError);

    const updated = await updateAgentGroup(db, {
      groupId: "inkdrop-kiosk-v2",
      addMembers: [{ address: "docs-writer", roleInGroup: "member" }],
      removeMembers: ["qa-tester"],
    });
    expect(updated.members.map((m) => m.agent_address)).toEqual([
      "docs-writer",
      "inkdrop-builder",
      "pocketcursor-architect",
    ]);

    const listed = await listAgentGroups(db, "active");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("inkdrop-kiosk-v2");
  });

  it("fans out role-locked tasks on the shared group thread and respects silent broadcasts", async () => {
    const db = createMockBusDb();
    await createAgentGroup(db, {
      id: "launch-team",
      name: "Launch Team",
      goal: "Coordinate backend, kiosk UI, and docs for V2 release.",
      coordinatorAddress: "pocketcursor-architect",
      members: ["inkdrop-builder", "docs-writer"],
    });

    const env = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/test/exec",
    } as never;

    const pinged: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { to?: string };
      if (payload.to) pinged.push(payload.to);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const fanout = await broadcastToAgentGroup(
      db,
      env,
      {
        groupId: "launch-team",
        fromAddress: "pocketcursor-architect",
        title: "Kickoff P0 items",
        body: "Implement idle auto-reset and live printer banner.",
        repo: "JohnRovieSegubre/inkdrop",
        branch: "feat/kiosk-p0",
      },
      mockFetch,
    );

    expect(fanout.threadId).toBe("group-launch-team");
    expect(fanout.deliveries.map((d) => d.toAddress)).toEqual(["docs-writer", "inkdrop-builder"]);
    expect(pinged).toEqual(["docs-writer", "inkdrop-builder"]);

    // Silent informational update does not wake anyone
    const silent = await broadcastToAgentGroup(
      db,
      env,
      {
        groupId: "launch-team",
        fromAddress: "inkdrop-builder",
        body: "Status update: idle timer done.",
        createTasks: false,
      },
      mockFetch,
    );
    expect(silent.deliveries.every((d) => d.wake.sent === false && d.wake.reason === "wake_disabled")).toBe(true);

    const details = await getAgentGroup(db, "launch-team");
    expect(details?.taskCounts.pending).toBe(2);
    expect(details?.messages.length).toBe(4);
  });
});

describe("Grouped Agent Bus P0 + P1 Corporate-Org Upgrades", () => {
  it("uses wave-level hop counting, 10/25 group hop caps, and 80% soft warnings", async () => {
    expect(GROUP_DEFAULT_MAX_HOPS).toBe(25);
    expect(GROUP_HARD_MAX_HOPS).toBe(100);
    expect(clampGroupMaxHops(undefined)).toBe(25);
    expect(clampGroupMaxHops(250)).toBe(100);
    expect(computeHopWarning(7, 10)).toBeNull();
    expect(computeHopWarning(8, 10)).toContain("8/10");
    expect(computeHopWarning(11, 10)).toBeNull();

    const db = createMockBusDb();
    const env = {} as never;
    const group = await createAgentGroup(db, {
      id: "inkdrop-org",
      name: "InkDrop Corporate Org",
      goal: "Coordinate 6 specialist agents cleanly.",
      coordinatorAddress: "ceo-architect",
      members: ["eng-kiosk", "eng-backend", "qa-tester", "ops-termux", "docs-writer"],
      maxHops: 5,
    });
    expect(group.max_hops).toBe(5);

    // Wave 1: 1-to-5 broadcast should consume ONLY 1 hop, not 5!
    const wave1 = await broadcastToAgentGroup(db, env, {
      groupId: "inkdrop-org",
      fromAddress: "ceo-architect",
      body: "Sprint 1 kickoff to all 5 specialists.",
    });
    expect(wave1.waveHopCount).toBe(1);
    expect(wave1.hopLimitReached).toBe(false);
    expect(wave1.hopWarning).toBeNull();
    expect(wave1.deliveries).toHaveLength(5);
    expect(wave1.deliveries.every((d) => d.posted.hopCount === 1)).toBe(true);

    // Advance to wave 4 of 5 with wake: true (80% threshold -> soft warning!)
    await broadcastToAgentGroup(db, env, { groupId: "inkdrop-org", fromAddress: "ceo-architect", body: "Wave 2", createTasks: false, wake: true });
    await broadcastToAgentGroup(db, env, { groupId: "inkdrop-org", fromAddress: "ceo-architect", body: "Wave 3", createTasks: false, wake: true });
    const wave4 = await broadcastToAgentGroup(db, env, {
      groupId: "inkdrop-org",
      fromAddress: "ceo-architect",
      body: "Wave 4 status check",
      createTasks: false,
      wake: true,
    });
    expect(wave4.waveHopCount).toBe(4);
    expect(wave4.hopWarning).toContain("4/5");

    // Bump maxHops via updateAgentGroup
    const bumped = await updateAgentGroup(db, { groupId: "inkdrop-org", maxHops: 20 });
    expect(bumped.max_hops).toBe(20);
  });

  it("auto-unblocks and wakes dependent child tasks when parent task completes", async () => {
    const db = createMockBusDb();
    const env = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/test/exec",
    } as never;

    const pinged: Array<{ to?: string; taskId?: string }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        to?: string;
        taskId?: string;
      };
      pinged.push({ to: payload.to, taskId: payload.taskId });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const parent = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      threadId: "thread-dag",
      body: "Build feature",
    });
    const child = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "qa-tester",
      threadId: "thread-dag",
      body: "Run QA after build",
      dependsOn: parent.taskId!,
    });
    expect(child.taskStatus).toBe("blocked");
    expect(child.shouldWake).toBe(false);

    const completed = await completeAgentTask(
      db,
      { taskId: parent.taskId!, resultSummary: "Feature shipped" },
      env,
      mockFetch,
    );
    expect(completed.status).toBe("done");
    expect(completed.unblockedDependents).toHaveLength(1);
    expect(completed.unblockedDependents[0]?.taskId).toBe(child.taskId);
    expect(completed.unblockedDependents[0]?.wake.sent).toBe(true);
    expect(pinged).toEqual([{ to: "qa-tester", taskId: child.taskId }, { to: "main-update", taskId: parent.taskId }]);

    const thread = await readAgentThread(db, "thread-dag");
    const childRow = thread.tasks.find((t) => t.id === child.taskId);
    expect(childRow?.status).toBe("pending");
  });

  it("pins and upserts shared group artifacts and blocks non-members", async () => {
    const db = createMockBusDb();
    await createAgentGroup(db, {
      id: "artifact-team",
      name: "Artifact Team",
      goal: "Share specs and PR links cleanly.",
      coordinatorAddress: "architect",
      members: ["builder"],
    });

    await expect(
      pinGroupArtifact(db, {
        groupId: "artifact-team",
        key: "main-pr",
        kind: "pr",
        title: "Unauthorized PR",
        uri: "https://github.com/org/repo/pull/1",
        pinnedBy: "outsider",
      }),
    ).rejects.toThrow(AgentBusError);

    const firstPin = await pinGroupArtifact(db, {
      groupId: "artifact-team",
      key: "Main PR",
      kind: "pr",
      title: "InkDrop PR #2 (initial)",
      uri: "https://github.com/JohnRovieSegubre/inkdrop/pull/2",
      summary: "Initial kiosk fixes",
      pinnedBy: "builder",
    });
    expect(firstPin.artifact_key).toBe("main-pr");

    // Upsert same key updates in place
    const updatedPin = await pinGroupArtifact(db, {
      groupId: "artifact-team",
      key: "main-pr",
      kind: "pr",
      title: "InkDrop PR #2 (ready)",
      uri: "https://github.com/JohnRovieSegubre/inkdrop/pull/2",
      summary: "P0 fixes verified",
      pinnedBy: "architect",
    });
    expect(updatedPin.title).toBe("InkDrop PR #2 (ready)");
    expect(updatedPin.pinned_by).toBe("architect");

    const details = await getAgentGroup(db, "artifact-team");
    expect(details?.artifacts).toHaveLength(1);
    expect(details?.artifacts[0]?.title).toBe("InkDrop PR #2 (ready)");
  });

  it("enforces role-gated approval/sign-off and wakes downstream tasks only on approval", async () => {
    const db = createMockBusDb();
    const env = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/test/exec",
    } as never;

    const pinged: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { to?: string };
      if (payload.to) pinged.push(payload.to);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    await createAgentGroup(db, {
      id: "review-org",
      name: "Review Org",
      goal: "Ship with strict QA sign-off.",
      coordinatorAddress: "architect",
      members: [
        { address: "builder", roleInGroup: "member" },
        { address: "peer-dev", roleInGroup: "member" },
        { address: "qa-lead", roleInGroup: "reviewer" },
        { address: "deployer", roleInGroup: "member" },
      ],
    });

    const buildWave = await broadcastToAgentGroup(
      db,
      env,
      {
        groupId: "review-org",
        fromAddress: "architect",
        targetAddresses: ["builder"],
        title: "Build payment webhook",
        body: "Implement Stripe webhook with signature verification.",
        requiresReview: true,
        wake: false,
      },
      mockFetch,
    );
    const buildTaskId = buildWave.deliveries[0]!.posted.taskId!;

    const deployTask = await postAgentMessage(db, {
      fromAddress: "architect",
      toAddress: "deployer",
      threadId: "group-review-org",
      title: "Deploy after QA approval",
      body: "Deploy once build task is approved.",
      dependsOn: buildTaskId,
    });
    expect(deployTask.taskStatus).toBe("blocked");

    // Builder completes -> transitions to pending_review, does NOT unblock deployer yet
    const submitted = await completeAgentTask(
      db,
      { taskId: buildTaskId, resultSummary: "Implemented webhook handler" },
      env,
      mockFetch,
    );
    expect(submitted.status).toBe("pending_review");
    expect(submitted.awaitingReview).toBe(true);
    expect(submitted.unblockedDependents).toHaveLength(0);
    // Auto-wakes the requester/reviewer (architect) for review, without waking downstream qa yet
    expect(pinged).toEqual(["architect", "main-update"]);
    pinged.length = 0;

    // Self-approval blocked (403)
    await expect(
      reviewAgentTask(db, {
        taskId: buildTaskId,
        reviewerAddress: "builder",
        decision: "approve",
        notes: "LGTM myself",
      }),
    ).rejects.toThrow(AgentBusError);

    // Regular 'member' cannot approve (403)
    await expect(
      reviewAgentTask(db, {
        taskId: buildTaskId,
        reviewerAddress: "peer-dev",
        decision: "approve",
        notes: "Looks fine",
      }),
    ).rejects.toThrow(AgentBusError);

    // Reviewer requests changes -> reopens as pending & wakes builder
    const changes = await reviewAgentTask(
      db,
      {
        taskId: buildTaskId,
        reviewerAddress: "qa-lead",
        decision: "request_changes",
        notes: "Add idempotency check for duplicate webhook deliveries.",
      },
      env,
      mockFetch,
    );
    expect(changes.task.status).toBe("pending");
    expect(changes.task.claimed_by).toBeNull();
    expect(changes.wake?.sent).toBe(true);
    expect(pinged).toEqual(["builder", "main-update"]);

    // Builder re-submits -> pending_review again
    await claimAgentTask(db, { claimedBy: "builder", taskId: buildTaskId });
    await completeAgentTask(db, { taskId: buildTaskId, resultSummary: "Added idempotency guard" }, env, mockFetch);

    // Reviewer approves -> marks done and auto-wakes deployer!
    const approved = await reviewAgentTask(
      db,
      {
        taskId: buildTaskId,
        reviewerAddress: "qa-lead",
        decision: "approve",
        notes: "Idempotency verified. Approved!",
      },
      env,
      mockFetch,
    );
    expect(approved.task.status).toBe("done");
    expect(approved.task.reviewed_by).toBe("qa-lead");
    expect(approved.unblockedDependents).toHaveLength(1);
    expect(approved.unblockedDependents[0]?.toAddress).toBe("deployer");
    expect(pinged).toEqual(["builder", "main-update", "architect", "main-update", "deployer", "main-update"]);
  });
});

describe("Grouped Agent Bus Field Review Fixes (Waves, Quorum & Silent Hops)", () => {
  it("reads group max_hops (e.g. 20) in agent_post_message and never burns wake hops on silent replies", async () => {
    const db = createMockBusDb();
    const env = {} as never;
    await createAgentGroup(db, {
      id: "inkdrop-corp",
      name: "InkDrop Corp",
      goal: "Run executive research and voting waves.",
      coordinatorAddress: "inkdrop-builder",
      members: [
        "inkdrop-hardware-eng",
        "inkdrop-uiux-designer",
        "inkdrop-gtm-sales",
        "inkdrop-finance-legal",
        "inkdrop-qa-ops",
      ],
      maxHops: 20,
    });

    const wave3 = await broadcastToAgentGroup(db, env, {
      groupId: "inkdrop-corp",
      fromAddress: "inkdrop-builder",
      waveId: "wave-3-research",
      title: "Wave 3 Research",
      body: "Submit findings.",
    });
    expect(wave3.waveHopCount).toBe(1);
    expect(wave3.maxHops).toBe(20);

    // 5 silent replies must keep wake hop count at 1 and use group max_hops = 20 (NOT 10!)
    const roles = [
      "inkdrop-hardware-eng",
      "inkdrop-uiux-designer",
      "inkdrop-gtm-sales",
      "inkdrop-finance-legal",
      "inkdrop-qa-ops",
    ];
    for (const role of roles) {
      const reply = await postAgentMessage(db, {
        fromAddress: role,
        toAddress: "inkdrop-builder",
        threadId: "group-inkdrop-corp",
        waveId: "wave-3-research",
        body: `Findings from ${role}`,
        createTask: false,
        wake: false,
      });
      expect(reply.maxHops).toBe(20);
      expect(reply.hopCount).toBe(1);
      expect(reply.isWake).toBe(false);
      expect(reply.hopLimitReached).toBe(false);
      expect(reply.hopWarning).toBeNull();
    }
  });

  it("sends exactly 1 consolidated coordinator wake email on wave quorum completion and exposes compact wave status", async () => {
    const db = createMockBusDb();
    const env = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/test/exec",
    } as never;

    const pinged: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { to?: string };
      if (payload.to) pinged.push(payload.to);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    await createAgentGroup(db, {
      id: "vote-corp",
      name: "Vote Corp",
      goal: "Run executive vote.",
      coordinatorAddress: "ceo",
      members: ["eng", "qa", "finance"],
      maxHops: 20,
    });

    const wave = await broadcastToAgentGroup(
      db,
      env,
      {
        groupId: "vote-corp",
        fromAddress: "ceo",
        waveId: "wave-4-vote",
        title: "Executive Vote",
        body: "Cast your vote.",
        onWaveCompleteWake: true,
        wake: false,
      },
      mockFetch,
    );
    expect(wave.waveId).toBe("wave-4-vote");
    expect(wave.onWaveCompleteWake).toBe(true);
    expect(pinged).toEqual([]);

    const [t1, t2, t3] = wave.deliveries.map((d) => d.posted.taskId!);
    const c1 = await completeAgentTask(db, { taskId: t1!, resultSummary: "YES" }, env, mockFetch);
    expect(c1.waveCompleted).toBeNull();
    expect(pinged).toEqual(["main-update"]);

    const midStatus = await getWaveStatus(db, "wave-4-vote");
    expect(midStatus.isComplete).toBe(false);
    expect(midStatus.doneRoles).toHaveLength(1);
    expect(midStatus.pendingRoles).toHaveLength(2);

    const c2 = await completeAgentTask(db, { taskId: t2!, resultSummary: "YES" }, env, mockFetch);
    expect(c2.waveCompleted).toBeNull();
    expect(pinged).toEqual(["main-update", "main-update"]);

    // Final task flips to done -> fires EXACTLY ONE wake email to coordinator 'ceo' (+ always-on main-update)
    const c3 = await completeAgentTask(db, { taskId: t3!, resultSummary: "YES" }, env, mockFetch);
    expect(c3.waveCompleted?.notified).toBe(true);
    expect(c3.waveCompleted?.coordinatorAddress).toBe("ceo");
    expect(pinged).toEqual(["main-update", "main-update", "ceo", "main-update"]);

    const finalStatus = await getWaveStatus(db, "wave-4-vote");
    expect(finalStatus.isComplete).toBe(true);
    expect(finalStatus.doneRoles).toHaveLength(3);
    expect(finalStatus.pendingRoles).toHaveLength(0);
    expect(finalStatus.summaries).toHaveLength(3);
    expect(finalStatus.coordinatorNotifiedAt).toBeTruthy();

    // Scoped wave filter keeps only wave-4-vote messages while keeping pinned artifacts
    await pinGroupArtifact(db, {
      groupId: "vote-corp",
      key: "charter",
      kind: "doc",
      title: "Charter",
      uri: "https://example.com/charter",
      pinnedBy: "ceo",
    });
    await broadcastToAgentGroup(
      db,
      env,
      {
        groupId: "vote-corp",
        fromAddress: "ceo",
        waveId: "wave-5-sprint",
        body: "Start sprint 1",
        wake: false,
      },
      mockFetch,
    );
    const filteredGroup = await getAgentGroup(db, "vote-corp", "wave-4-vote");
    expect(filteredGroup?.tasks).toHaveLength(3);
    expect(filteredGroup?.artifacts).toHaveLength(1);
  });

  it("makes agent_claim_task idempotent for same-role re-claims on in_progress tasks", async () => {
    const db = createMockBusDb();
    const posted = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "qa",
      title: "Audit PR",
      body: "Check tests",
    });

    const first = await claimAgentTask(db, { claimedBy: "qa", taskId: posted.taskId! });
    expect(first.claimed).toBe(true);
    expect(first.idempotent).toBeUndefined();

    const retry = await claimAgentTask(db, { claimedBy: "qa", taskId: posted.taskId! });
    expect(retry.claimed).toBe(true);
    expect(retry.idempotent).toBe(true);
    expect(retry.task?.id).toBe(posted.taskId);
  });

  it("defers wake pings inside role cooldown and supports repingAgentWave", async () => {
    const db = createMockBusDb();
    const sentPayloads: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      sentPayloads.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const env = {
      COCKPIT_DB: db,
      BUS_WAKE_WEBHOOK_URL: "https://example.com/wake",
      BUS_WAKE_WEBHOOK_SECRET: "test-secret",
    } as unknown as Env;

    await registerAgent(db, { address: "lead", description: "Lead", wakeMode: "email" });
    await registerAgent(db, { address: "eng", description: "Eng", wakeMode: "email" });
    await createAgentGroup(db, {
      id: "cool-group",
      name: "Cool Group",
      goal: "Test cooldown",
      coordinatorAddress: "lead",
      members: [
        { address: "lead", roleInGroup: "lead" },
        { address: "eng", roleInGroup: "member" },
      ],
      maxHops: 20,
    });

    // Wave 1 sends and sets last_woken_at
    const w1 = await broadcastToAgentGroup(
      db,
      env,
      { groupId: "cool-group", fromAddress: "lead", waveId: "w-1", body: "First wave" },
      mockFetch,
    );
    expect(w1.deliveries[0]?.wake.sent).toBe(true);
    expect(sentPayloads).toHaveLength(1);

    // Wave 2 immediately inside 15-min cooldown inserts D1 task but defers wake ping
    const w2 = await broadcastToAgentGroup(
      db,
      env,
      { groupId: "cool-group", fromAddress: "lead", waveId: "w-2", body: "Second wave" },
      mockFetch,
    );
    expect(w2.deliveries[0]?.posted.taskId).toBeTruthy();
    expect(w2.deliveries[0]?.wake.sent).toBe(false);
    expect(w2.deliveries[0]?.wake.wakeDeferred).toBe(true);
    expect(w2.deliveries[0]?.wake.nextEligibleWakeAt).toBeTruthy();
    expect(sentPayloads).toHaveLength(1);

    // getWaveStatus surfaces cooldownRoles
    const status = await getWaveStatus(db, "w-2");
    expect(status.cooldownRoles.map((r) => r.address)).toContain("eng");

    // repingAgentWave respects cooldown by default
    const repingDeferred = await repingAgentWave(db, env, { waveId: "w-2" }, mockFetch);
    expect(repingDeferred.attempted).toBe(1);
    expect(repingDeferred.sentCount).toBe(0);
    expect(repingDeferred.deferredCount).toBe(1);

    // repingAgentWave with force=true sends immediately without creating duplicate tasks
    const repingForced = await repingAgentWave(
      db,
      env,
      { waveId: "w-2", force: true },
      mockFetch,
    );
    expect(repingForced.sentCount).toBe(1);
    expect(sentPayloads).toHaveLength(2);
    expect((await getWaveStatus(db, "w-2")).totalTasks).toBe(1);
  });
});

describe("Agent Bus v2 Upgrades (6 architectural improvements)", () => {
  it("1. deduplicates wave prompts in compact thread reads with cursor/limit pagination and pinnedArtifacts", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "lead", description: "Lead", wakeMode: "manual" });
    await registerAgent(db, { address: "dev-a", description: "Dev A", wakeMode: "manual" });
    await registerAgent(db, { address: "dev-b", description: "Dev B", wakeMode: "manual" });
    await registerAgent(db, { address: "dev-c", description: "Dev C", wakeMode: "manual" });

    const group = await createAgentGroup(db, {
      id: "compact-team",
      name: "Compact Team",
      goal: "Test compact reads",
      coordinatorAddress: "lead",
      members: [
        { address: "lead", roleInGroup: "lead" },
        { address: "dev-a", roleInGroup: "member" },
        { address: "dev-b", roleInGroup: "member" },
        { address: "dev-c", roleInGroup: "member" },
      ],
    });

    await pinGroupArtifact(db, {
      groupId: group.id,
      key: "spec",
      kind: "spec",
      title: "v2 Spec",
      uri: "https://example.com/spec",
      pinnedBy: "lead",
    });

    const longPrompt = "A".repeat(400);
    const bcast = await broadcastToAgentGroup(db, {} as Env, {
      groupId: group.id,
      fromAddress: "lead",
      waveId: "wave-compact-1",
      title: "Sprint Brief",
      body: longPrompt,
      wake: false,
    });

    const page1 = await readAgentThread(db, group.thread_id, undefined, {
      compact: true,
      limit: 2,
      cursor: 0,
    });
    expect(page1.compact).toBe(true);
    expect(page1.totalMessages).toBe(3);
    expect(page1.messages).toHaveLength(2);
    expect(page1.nextCursor).toBe(2);
    expect(page1.wavePrompts?.[bcast.waveId]).toContain(longPrompt);
    expect(page1.messages[0]?.body).toContain("wavePrompts[");
    expect(page1.tasks[0]?.payload).toContain("wavePrompts[");
    expect(page1.pinnedArtifacts).toHaveLength(1);
    expect(page1.pinnedArtifacts?.[0]?.artifact_key).toBe("spec");

    const page2 = await readAgentThread(db, group.thread_id, undefined, {
      compact: true,
      limit: 2,
      cursor: page1.nextCursor ?? 0,
    });
    expect(page2.messages).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
  });

  it("1b. bounds done tasks, large result_json, and unreferenced wavePrompts in compact mode", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "lead", description: "Lead", wakeMode: "manual" });
    await registerAgent(db, { address: "dev", description: "Dev", wakeMode: "manual" });
    const group = await createAgentGroup(db, {
      id: "compact-bound",
      name: "Compact Bound",
      goal: "Verify compact caps",
      coordinatorAddress: "lead",
      members: [
        { address: "lead", roleInGroup: "lead" },
        { address: "dev", roleInGroup: "member" },
      ],
    });

    for (let i = 1; i <= 8; i += 1) {
      const p = await postAgentMessage(db, {
        fromAddress: "lead",
        toAddress: "dev",
        threadId: group.thread_id,
        waveId: i <= 2 ? "wave-old" : "wave-new",
        title: `Task ${i}`,
        body: `Do work ${i}`,
        wake: false,
      });
      await claimAgentTask(db, { claimedBy: "dev", taskId: p.taskId! });
      await completeAgentTask(db, {
        taskId: p.taskId!,
        resultSummary: `Summary ${i}`,
        resultJson: { big: "z".repeat(600) },
      });
    }

    const res = await readAgentThread(db, group.thread_id, undefined, { compact: true, limit: 2 });
    expect(res.omittedDoneTasks).toBe(3);
    expect(res.tasks).toHaveLength(5);
    expect(res.tasks.every((t) => t.result_json?.includes("omitted in compact"))).toBe(true);
    expect(res.wavePrompts?.["wave-old"]).toBeUndefined();
  });

  it("2. re-queues expired in_progress task leases and auto-sends deferred wakes once cooldown clears", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "worker-1", description: "Worker 1", wakeMode: "email" });

    const posted = await postAgentMessage(db, {
      fromAddress: "human",
      toAddress: "worker-1",
      title: "Leased task",
      body: "Do work with short lease",
      createTask: true,
    });
    expect(posted.taskId).toBeTruthy();

    const claimed = await claimAgentTask(db, {
      claimedBy: "worker-1",
      taskId: posted.taskId ?? undefined,
      leaseTtlSec: 60,
    });
    expect(claimed.claimed).toBe(true);
    expect(claimed.task?.lease_expires_at).toBeTruthy();

    const wakeCalls: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      wakeCalls.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/fake/exec",
      BUS_WAKE_WEBHOOK_SECRET: "secret",
    } as unknown as Env;

    // Run maintenance 2 minutes in the future (past 60s lease)
    const futureMs = Date.now() + 120_000;
    const maint = await runAgentBusMaintenance(db, fakeEnv, mockFetch, futureMs);
    expect(maint.expiredLeasesRequeued).toContain(posted.taskId);
    expect(maint.deferredWakesSent).toHaveLength(1);
    expect(maint.deferredWakesSent[0]?.taskId).toBe(posted.taskId);
    expect(wakeCalls).toHaveLength(1);
  });

  it("3. attaches SOP template contracts, stores resultJson, and handles block & abstain review verdicts", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "lead", description: "Lead", wakeMode: "manual" });
    await registerAgent(db, { address: "coder", description: "Coder", wakeMode: "manual" });
    await registerAgent(db, { address: "auditor", description: "Auditor", wakeMode: "manual" });

    const group = await createAgentGroup(db, {
      id: "contract-team",
      name: "Contract Team",
      goal: "Verify contracts and verdicts",
      coordinatorAddress: "lead",
      members: [
        { address: "lead", roleInGroup: "lead" },
        { address: "coder", roleInGroup: "member" },
        { address: "auditor", roleInGroup: "reviewer" },
      ],
    });

    const posted = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "coder",
      threadId: group.thread_id,
      title: "Audit PR #42",
      body: "Run PR audit",
      sopTemplate: "pr-audit",
      contract: { objective: "Audit PR #42 for security" },
      requiresReview: true,
      wake: false,
    });
    expect(posted.contract?.sopTemplate).toBe("pr-audit");
    expect(posted.contract?.objective).toBe("Audit PR #42 for security");

    const completed = await completeAgentTask(db, {
      taskId: posted.taskId ?? "",
      resultSummary: "Audit complete with 1 P0 finding",
      resultJson: { verdict: "block", findings: [{ severity: "P0", issue: "XSS" }] },
    });
    expect(completed.status).toBe("pending_review");
    expect(completed.result_json).toContain("XSS");

    // Abstain keeps task in pending_review
    const abstained = await reviewAgentTask(db, {
      taskId: posted.taskId ?? "",
      reviewerAddress: "auditor",
      verdict: "abstain",
      notes: "Conflict of interest, deferring to lead",
    });
    expect(abstained.verdict).toBe("abstain");
    expect(abstained.task.status).toBe("pending_review");

    // Block escalates task to needs_human
    const blocked = await reviewAgentTask(db, {
      taskId: posted.taskId ?? "",
      reviewerAddress: "lead",
      verdict: "block",
      notes: "Blocking release due to P0 XSS",
    });
    expect(blocked.verdict).toBe("block");
    expect(blocked.task.status).toBe("needs_human");
  });

  it("4. enforces artifact optimistic locking (409) & owner enforcement (403) and returns isolated review packets", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "lead", description: "Lead", wakeMode: "manual" });
    await registerAgent(db, { address: "dev", description: "Dev", wakeMode: "manual" });
    await registerAgent(db, { address: "other", description: "Other", wakeMode: "manual" });

    const group = await createAgentGroup(db, {
      id: "artifact-team",
      name: "Artifact Team",
      goal: "Ship v2 safely",
      coordinatorAddress: "lead",
      members: [
        { address: "lead", roleInGroup: "lead" },
        { address: "dev", roleInGroup: "member" },
        { address: "other", roleInGroup: "member" },
      ],
    });

    const v1 = await pinGroupArtifact(db, {
      groupId: group.id,
      key: "release-pr",
      kind: "pr",
      title: "PR #22",
      uri: "https://github.com/roviesegubre/pocketcursor/pull/22",
      pinnedBy: "dev",
      ownerAddress: "dev",
    });
    expect(v1.version).toBe(1);
    expect(v1.owner_address).toBe("dev");

    // Non-owner member rejected with 403
    await expect(
      pinGroupArtifact(db, {
        groupId: group.id,
        key: "release-pr",
        title: "Hijack",
        uri: "https://github.com/roviesegubre/pocketcursor/pull/99",
        pinnedBy: "other",
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner updates with matching expectedVersion -> version 2
    const v2 = await pinGroupArtifact(db, {
      groupId: group.id,
      key: "release-pr",
      title: "PR #22 (updated)",
      uri: "https://github.com/roviesegubre/pocketcursor/pull/22",
      pinnedBy: "dev",
      expectedVersion: 1,
    });
    expect(v2.version).toBe(2);

    // Stale expectedVersion rejected with 409
    await expect(
      pinGroupArtifact(db, {
        groupId: group.id,
        key: "release-pr",
        title: "Stale write",
        uri: "https://github.com/roviesegubre/pocketcursor/pull/22",
        pinnedBy: "dev",
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Isolated verifier packet contains only task + contract + result + goal + pinnedArtifacts
    const task = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "dev",
      threadId: group.thread_id,
      title: "Implement feature",
      body: "Implement v2",
      sopTemplate: "research-synthesis",
      wake: false,
    });
    const packet = await getReviewPacket(db, task.taskId ?? "");
    expect(packet.taskId).toBe(task.taskId);
    expect(packet.groupGoal).toBe("Ship v2 safely");
    expect(packet.contract?.sopTemplate).toBe("research-synthesis");
    expect(packet.pinnedArtifacts).toHaveLength(1);
    expect(packet.pinnedArtifacts[0]?.version).toBe(2);
  });

  it("5. keeps multi-parent DAG child blocked until ALL parent tasks complete", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "role-a", description: "Role A", wakeMode: "manual" });
    await registerAgent(db, { address: "role-b", description: "Role B", wakeMode: "manual" });
    await registerAgent(db, { address: "role-c", description: "Role C", wakeMode: "manual" });

    const parentA = await postAgentMessage(db, {
      fromAddress: "human",
      toAddress: "role-a",
      title: "Parent A",
      body: "Part A",
      wake: false,
    });
    const parentB = await postAgentMessage(db, {
      fromAddress: "human",
      toAddress: "role-b",
      threadId: parentA.threadId,
      title: "Parent B",
      body: "Part B",
      wake: false,
    });

    const child = await postAgentMessage(db, {
      fromAddress: "human",
      toAddress: "role-c",
      threadId: parentA.threadId,
      title: "Merge A + B",
      body: "Synthesize A and B",
      dependsOnIds: [parentA.taskId ?? "", parentB.taskId ?? ""],
      wake: false,
    });
    expect(child.taskStatus).toBe("blocked");
    expect(child.dependsOnIds).toEqual([parentA.taskId, parentB.taskId]);

    // Completing only parentA must NOT unblock child
    const doneA = await completeAgentTask(db, {
      taskId: parentA.taskId ?? "",
      resultSummary: "A done",
    });
    expect(doneA.unblockedDependents).toHaveLength(0);

    // Completing parentB now unblocks child
    const doneB = await completeAgentTask(db, {
      taskId: parentB.taskId ?? "",
      resultSummary: "B done",
    });
    expect(doneB.unblockedDependents).toHaveLength(1);
    expect(doneB.unblockedDependents[0]?.taskId).toBe(child.taskId);
  });

  it("6. builds valid A2A Agent Cards for the full directory and individual roles", () => {
    const entries: AgentDirectoryEntry[] = [
      {
        address: "pocketcursor-architect",
        description: "System architect for PocketCursor",
        wake_mode: "email",
        trigger_tag: "[PC-BUS] to:pocketcursor-architect",
        updated_at: "2026-12-25T00:00:00Z",
      },
    ];
    const hubCard = buildA2aAgentCard("https://pocketcursor.example.workers.dev", entries);
    expect(hubCard.name).toBe("PocketCursor Agent Bus");
    expect(hubCard.url).toBe("https://pocketcursor.example.workers.dev/mcp");
    expect(hubCard.skills).toHaveLength(1);
    expect(hubCard.skills[0]?.id).toBe("pocketcursor-architect");

    const roleCard = buildRoleA2aAgentCard(
      "https://pocketcursor.example.workers.dev",
      entries[0]!,
    );
    expect(roleCard.name).toContain("pocketcursor-architect");
    expect(roleCard.skills[0]?.tags).toContain("wake:email");
  });

  it("7. auto-wakes requester on pending_review/standalone done and wakes arbitrary roles via notifyAddresses and wakeAgentRoles", async () => {
    const db = createMockBusDb();
    await registerAgent(db, { address: "builder", description: "Builder", wakeMode: "email" });
    await registerAgent(db, { address: "finance", description: "Finance", wakeMode: "email" });
    await registerAgent(db, { address: "qa-ops", description: "QA Ops", wakeMode: "email" });

    const woken: Array<{ to: string; taskId: string | null }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        to?: string;
        taskId?: string | null;
      };
      woken.push({ to: parsed.to ?? "", taskId: parsed.taskId ?? null });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://script.google.com/macros/s/fake/exec",
      BUS_WAKE_WEBHOOK_SECRET: "secret",
    } as unknown as Env;

    // Review-gated task: completing automatically wakes builder AND explicit notifyAddresses (qa-ops)
    const revTask = await postAgentMessage(db, {
      fromAddress: "builder",
      toAddress: "finance",
      title: "Pricing review",
      body: "Verify pricing",
      requiresReview: true,
      wake: false,
    });
    const completedRev = await completeAgentTask(
      db,
      {
        taskId: revTask.taskId ?? "",
        resultSummary: "Pricing verified, awaiting sign-off",
        notifyAddresses: ["qa-ops"],
      },
      fakeEnv,
      mockFetch,
    );
    expect(completedRev.status).toBe("pending_review");
    expect(completedRev.notified.map((n) => n.toAddress)).toEqual(["builder", "qa-ops", "main-update"]);
    expect(woken.map((w) => w.to)).toEqual(["builder", "qa-ops", "main-update"]);

    // Universal wakeAgentRoles wakes any arbitrary roles on demand without creating tasks
    woken.length = 0;
    const directWake = await wakeAgentRoles(
      db,
      fakeEnv,
      {
        toAddresses: ["finance", "qa-ops"],
        fromAddress: "builder",
        threadId: revTask.threadId,
        taskId: revTask.taskId,
        reason: "urgent_sync",
        force: true,
      },
      mockFetch,
    );
    expect(directWake.results).toHaveLength(2);
    expect(directWake.results.every((r) => r.wake.sent)).toBe(true);
    expect(woken.map((w) => w.to)).toEqual(["finance", "qa-ops"]);
  });
});

describe("hybrid doorbell dynamic conversation_id", () => {
  it("stores, preserves on omitted update, clears on null/empty, and rejects invalid conversationId", async () => {
    const db = createMockBusDb();

    const created = await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder role",
      wakeMode: "email",
      conversationId: "c_abc123def456",
    });
    expect(created.conversation_id).toBe("c_abc123def456");

    // Updating description without passing conversationId must preserve existing wake address
    const updated = await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder role v2",
      wakeMode: "email",
    });
    expect(updated.description).toBe("Builder role v2");
    expect(updated.conversation_id).toBe("c_abc123def456");

    // Rotating to a new conversationId replaces it cleanly
    const rotated = await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder role v2",
      wakeMode: "email",
      conversationId: "c_newthread789",
    });
    expect(rotated.conversation_id).toBe("c_newthread789");

    // Listing directory exposes conversation_id
    const dir = await listAgentDirectory(db);
    expect(dir.find((a) => a.address === "inkdrop-builder")?.conversation_id).toBe(
      "c_newthread789",
    );

    // Explicit null clears it back to email-only fallback
    const cleared = await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder role v2",
      wakeMode: "email",
      conversationId: null,
    });
    expect(cleared.conversation_id).toBeNull();

    // Empty string also clears it
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder role v2",
      wakeMode: "email",
      conversationId: "c_temp1234",
    });
    const clearedEmpty = await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder role v2",
      wakeMode: "email",
      conversationId: "   ",
    });
    expect(clearedEmpty.conversation_id).toBeNull();

    // Invalid characters / too short rejected
    await expect(
      registerAgent(db, {
        address: "inkdrop-builder",
        description: "Builder role v2",
        wakeMode: "email",
        conversationId: "bad id with spaces!",
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("returns targetConversationId and directWakeHint from post, complete, and review", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
      conversationId: "c_builder123",
    });
    await registerAgent(db, {
      address: "inkdrop-qa-ops",
      description: "QA",
      wakeMode: "email",
      conversationId: "c_qaops456",
    });
    await registerAgent(db, {
      address: "no-conv-role",
      description: "Email only",
      wakeMode: "email",
    });

    // Unbound target omits direct wake hint
    const noHint = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "no-conv-role",
      body: "Ping",
      wake: false,
    });
    expect(noHint.targetConversationId).toBeUndefined();
    expect(noHint.directWakeHint).toBeUndefined();

    // Bound target returns exact conversationId + minimal directWakeHint
    const posted = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "inkdrop-qa-ops",
      body: "Review PR",
      wake: false,
      requiresReview: true,
    });
    expect(posted.targetConversationId).toBe("c_qaops456");
    expect(posted.directWakeHint).toContain("c_qaops456");
    expect(posted.directWakeHint).toContain(posted.threadId);
    expect(posted.directWakeHint).toContain(posted.taskId!);

    // Complete returns hint targeting the task sender (inkdrop-builder)
    await claimAgentTask(db, { claimedBy: "inkdrop-qa-ops", taskId: posted.taskId! });
    const completed = await completeAgentTask(db, {
      taskId: posted.taskId!,
      resultSummary: "Needs one tweak",
      wake: false,
    });
    expect(completed.targetConversationId).toBe("c_builder123");
    expect(completed.directWakeHint).toContain("c_builder123");

    // Review request_changes returns hint targeting assignee (inkdrop-qa-ops)
    const reviewed = await reviewAgentTask(db, {
      taskId: posted.taskId!,
      reviewerAddress: "inkdrop-builder",
      decision: "request_changes",
      notes: "Re-check edge case",
      wake: false,
    });
    expect(reviewed.targetConversationId).toBe("c_qaops456");
    expect(reviewed.directWakeHint).toContain("c_qaops456");
  });

  it("supports configurable wakeCooldownSec, higher group hop cap, and maxChars thread budget", async () => {
    const db = createMockBusDb();
    const fast = await registerAgent(db, {
      address: "main-update",
      description: "Summary listener",
      wakeMode: "email",
      wakeCooldownSec: 120,
    });
    expect(fast.wake_cooldown_sec).toBe(120);

    // Omitting wakeCooldownSec preserves existing value
    const preserved = await registerAgent(db, {
      address: "main-update",
      description: "Summary listener v2",
      wakeMode: "email",
    });
    expect(preserved.wake_cooldown_sec).toBe(120);

    // Group hop cap now allows up to 100
    const grp = await createAgentGroup(db, {
      id: "group-big-hops",
      name: "Big Hops",
      goal: "Test 60 hops",
      coordinatorAddress: "main-update",
      members: ["main-update", "peer-role"],
      maxHops: 60,
    });
    expect(grp.max_hops).toBe(60);

    // maxChars caps huge threads cleanly
    const bigBody = "x".repeat(4000);
    let tid = "";
    for (let i = 0; i < 6; i++) {
      const r = await postAgentMessage(db, {
        fromAddress: "main-update",
        toAddress: "main-update",
        ...(tid ? { threadId: tid } : {}),
        body: `msg-${i} ${bigBody}`,
        createTask: false,
        wake: false,
      });
      tid = r.threadId;
    }
    const read = await readAgentThread(db, tid, undefined, { maxChars: 9000 });
    expect(read.truncated).toBe(true);
    expect(read.messages.some((m) => m.body.includes("...[truncated]"))).toBe(true);
  });

  it("excludes main-update wrap-up wakes from incrementing hop_count while still capping peer hops", async () => {
    const db = createMockBusDb();
    await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "inkdrop-qa-ops",
      threadId: "thread-admin-dashboard",
      body: "Hop 1",
      maxHops: 2,
    });

    // Mid-thread main-update wake must NOT burn a worker hop
    const midWrapup = await postAgentMessage(db, {
      fromAddress: "inkdrop-qa-ops",
      toAddress: "main-update",
      threadId: "thread-admin-dashboard",
      body: "Wave 1 milestone update",
      createTask: false,
      wake: true,
    });
    expect(midWrapup.hopCount).toBe(1);
    expect(midWrapup.wrapupExempt).toBe(true);
    expect(midWrapup.hopLimitReached).toBe(false);
    expect(midWrapup.shouldWake).toBe(true);

    const hop2 = await postAgentMessage(db, {
      fromAddress: "inkdrop-qa-ops",
      toAddress: "inkdrop-builder",
      threadId: "thread-admin-dashboard",
      body: "Hop 2",
      maxHops: 2,
    });
    expect(hop2.hopCount).toBe(2);
    expect(hop2.hopLimitReached).toBe(false);

    // At maxHops, main-update wrap-up still succeeds without incrementing hopCount
    const wrapup = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "main-update",
      threadId: "thread-admin-dashboard",
      body: "Final summary for John",
      maxHops: 2,
      createTask: false,
      wake: true,
    });
    expect(wrapup.hopCount).toBe(2);
    expect(wrapup.wrapupExempt).toBe(true);
    expect(wrapup.hopLimitReached).toBe(false);
    expect(wrapup.shouldWake).toBe(true);

    // Peer wake past maxHops still halts as needs_human
    const overflow = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "inkdrop-qa-ops",
      threadId: "thread-admin-dashboard",
      body: "Peer hop 3 should halt",
      maxHops: 2,
    });
    expect(overflow.hopCount).toBe(3);
    expect(overflow.hopLimitReached).toBe(true);
    expect(overflow.taskStatus).toBe("needs_human");
    expect(overflow.shouldWake).toBe(false);
  });

  it("preserves the thread's highest prior max_hops when maxHops is omitted mid-thread", async () => {
    const db = createMockBusDb();
    const first = await postAgentMessage(db, {
      fromAddress: "inkdrop-builder",
      toAddress: "inkdrop-qa-ops",
      threadId: "thread-preserve-max-hops",
      body: "Wave 1 task with higher hop budget",
      maxHops: 8,
    });
    expect(first.maxHops).toBe(8);

    const omitted = await postAgentMessage(db, {
      fromAddress: "inkdrop-qa-ops",
      toAddress: "inkdrop-builder",
      threadId: "thread-preserve-max-hops",
      body: "Follow-up task omitting maxHops",
    });
    expect(omitted.maxHops).toBe(8);
  });

  it("supports frame-proposal sopTemplate and structured review riskNote/discoveryTag", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
    });
    await registerAgent(db, {
      address: "inkdrop-qa-ops",
      description: "QA",
      wakeMode: "email",
    });
    await registerAgent(db, {
      address: "main-update",
      description: "Summary feed",
      wakeMode: "email",
    });

    const posted = await postAgentMessage(db, {
      fromAddress: "inkdrop-qa-ops",
      toAddress: "inkdrop-builder",
      threadId: "thread-frame-test",
      body: "Frame billing refactor before coding",
      sopTemplate: "frame-proposal",
      requiresReview: true,
    });
    expect(posted.contract?.sopTemplate).toBe("frame-proposal");
    expect(posted.taskId).toBeTruthy();

    await claimAgentTask(db, { taskId: posted.taskId!, claimedBy: "inkdrop-builder" });
    await completeAgentTask(db, {
      taskId: posted.taskId!,
      resultSummary: "Framed approach ready",
    });

    const wokeTargets: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const raw = typeof init?.body === "string" ? init.body : "{}";
      const payload = JSON.parse(raw) as { to?: string };
      if (payload.to) wokeTargets.push(payload.to);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
      BUS_WAKE_SECRET: "secret",
    } as unknown as Env;

    const reviewed = await reviewAgentTask(
      db,
      {
        taskId: posted.taskId!,
        reviewerAddress: "inkdrop-qa-ops",
        verdict: "approve",
        notes: "Solid framing; proceed to PR.",
        riskNote: "Needs pricing tier check before shipping",
        discoveryTag: "needs_john_review",
      },
      fakeEnv,
      mockFetch,
    );
    expect(reviewed.riskNote).toBe("Needs pricing tier check before shipping");
    expect(reviewed.discoveryTag).toBe("needs_john_review");
    expect(reviewed.task.review_notes).toContain("[discovery: needs_john_review]");
    expect(reviewed.task.review_notes).toContain("Risk: Needs pricing tier check before shipping");
    expect(wokeTargets).toContain("main-update");
  });

  it("coalesces routine main-update wakes on cooldown while bypassing cooldown for needs_human and urgent", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "main-update",
      description: "Summary feed",
      wakeMode: "email",
      wakeCooldownSec: 180,
    });
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
      wakeCooldownSec: 180,
    });

    let webhookCalls = 0;
    const mockFetch: typeof fetch = async () => {
      webhookCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
      BUS_WAKE_WEBHOOK_SECRET: "secret",
    } as unknown as Env;

    const nowMs = Date.parse("2026-12-28T03:00:00.000Z");
    const makePosted = (
      toAddress: string,
      taskId: string | null,
      taskStatus: "pending" | "needs_human" | null = taskId ? "pending" : null,
    ) => ({
      threadId: "thread-cooldown-bypass",
      taskId,
      fromAddress: "inkdrop-qa-ops",
      toAddress,
      hopCount: 1,
      maxHops: 6,
      hopLimitReached: false,
      hopWarning: null,
      isWake: true,
      waveId: null,
      shouldWake: true,
      triggerTag: `[PC-BUS] to:${toAddress}`,
      taskStatus,
    });

    // Back-to-back routine pings to main-update coalesce via 180s cooldown
    const firstMain = await maybeSendBusWakePing(fakeEnv, makePosted("main-update", null), mockFetch, { db, nowMs });
    const secondMain = await maybeSendBusWakePing(fakeEnv, makePosted("main-update", null), mockFetch, { db, nowMs: nowMs + 30_000 });
    expect(firstMain.sent).toBe(true);
    expect(secondMain.sent).toBe(false);
    expect(secondMain.reason).toBe("wake_cooldown_deferred");
    expect(secondMain.wakeDeferred).toBe(true);

    // needs_human escalation to main-update still bypasses cooldown immediately
    const urgentMain = await maybeSendBusWakePing(
      fakeEnv,
      makePosted("main-update", "task-esc-1", "needs_human"),
      mockFetch,
      { db, nowMs: nowMs + 40_000 },
    );
    expect(urgentMain.sent).toBe(true);

    // Regular peer roles still enforce their 180s cooldown
    const firstPeer = await maybeSendBusWakePing(fakeEnv, makePosted("inkdrop-builder", "task-peer-1"), mockFetch, { db, nowMs });
    const secondPeer = await maybeSendBusWakePing(fakeEnv, makePosted("inkdrop-builder", "task-peer-2"), mockFetch, { db, nowMs: nowMs + 30_000 });
    expect(firstPeer.sent).toBe(true);
    expect(secondPeer.sent).toBe(false);
    expect(secondPeer.reason).toBe("wake_cooldown_deferred");
    expect(secondPeer.wakeDeferred).toBe(true);
    expect(webhookCalls).toBe(3);
  });

  it("schedules LIVE_HUB one-shot wake alarm on wake_cooldown_deferred", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
      wakeCooldownSec: 180,
    });

    const scheduledPayloads: Array<{ wakeAtMs: number }> = [];
    const fakeLiveHub = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (_url: string, init?: RequestInit) => {
          const raw = typeof init?.body === "string" ? init.body : "{}";
          scheduledPayloads.push(JSON.parse(raw) as { wakeAtMs: number });
          return Response.json({ scheduled: true });
        },
      }),
    };

    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
      BUS_WAKE_WEBHOOK_SECRET: "secret",
      LIVE_HUB: fakeLiveHub,
    } as unknown as Env;

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    const posted = {
      threadId: "thread-do-alarm",
      taskId: "task-alarm-1",
      fromAddress: "inkdrop-lead",
      toAddress: "inkdrop-builder",
      hopCount: 1,
      maxHops: 6,
      hopLimitReached: false,
      hopWarning: null,
      isWake: true,
      waveId: null,
      shouldWake: true,
      triggerTag: "[PC-BUS] to:inkdrop-builder",
      taskStatus: "pending" as const,
    };

    const first = await maybeSendBusWakePing(fakeEnv, posted, mockFetch, { db });
    expect(first.sent).toBe(true);
    expect(scheduledPayloads).toHaveLength(0);

    const second = await maybeSendBusWakePing(fakeEnv, posted, mockFetch, { db });
    expect(second.sent).toBe(false);
    expect(second.reason).toBe("wake_cooldown_deferred");
    expect(scheduledPayloads).toHaveLength(1);
    expect(scheduledPayloads[0]!.wakeAtMs).toBe(Date.parse(second.nextEligibleWakeAt!));
  });

  it("coalesces pending_review deferred wakes across multiple deferred tasks for the same reviewer", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "inkdrop-lead",
      description: "Lead reviewer",
      wakeMode: "email",
      wakeCooldownSec: 180,
    });
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
      wakeCooldownSec: 180,
    });

    const rev1 = await postAgentMessage(db, {
      fromAddress: "inkdrop-lead",
      toAddress: "inkdrop-builder",
      threadId: "thread-coalesce",
      title: "Task 1",
      body: "Build 1",
      createTask: true,
      requiresReview: true,
      wake: false,
    });
    const rev2 = await postAgentMessage(db, {
      fromAddress: "inkdrop-lead",
      toAddress: "inkdrop-builder",
      threadId: "thread-coalesce",
      title: "Task 2",
      body: "Build 2",
      createTask: true,
      requiresReview: true,
      wake: false,
    });

    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
      BUS_WAKE_WEBHOOK_SECRET: "secret",
    } as unknown as Env;

    let webhookCalls = 0;
    const mockFetch: typeof fetch = async () => {
      webhookCalls += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // First completion wakes inkdrop-lead (putting it into cooldown); second gets deferred.
    const c1 = await completeAgentTask(
      db,
      { taskId: rev1.taskId!, resultSummary: "Ready 1", status: "done", wake: true },
      fakeEnv,
      mockFetch,
    );
    const c2 = await completeAgentTask(
      db,
      { taskId: rev2.taskId!, resultSummary: "Ready 2", status: "done", wake: true },
      fakeEnv,
      mockFetch,
    );
    expect(c1.status).toBe("pending_review");
    expect(c2.status).toBe("pending_review");
    expect(webhookCalls).toBe(3);
    expect(c2.notified[0]!.wake.reason).toBe("wake_cooldown_deferred");

    // Mark both deferred to verify coalescing clears ALL pending_review rows for inkdrop-lead
    await db.prepare("UPDATE agent_tasks SET wake_deferred = 1, updated_at = datetime('now') WHERE id = ?").bind(rev1.taskId!).run();
    await db.prepare("UPDATE agent_tasks SET wake_deferred = 1, updated_at = datetime('now') WHERE id = ?").bind(rev2.taskId!).run();

    const afterCooldownMs = Date.now() + 185_000;
    const res = await runAgentBusMaintenance(db, fakeEnv, mockFetch, afterCooldownMs);
    expect(webhookCalls).toBe(4);
    expect(res.deferredWakesSent).toHaveLength(1);
    expect(res.deferredWakesSent[0]!.toAddress).toBe("inkdrop-lead");

    const remaining = await db
      .prepare("SELECT * FROM agent_tasks WHERE status = 'pending_review' AND wake_deferred = 1 ORDER BY created_at ASC")
      .all<AgentTaskRow>();
    expect(remaining.results).toHaveLength(0);
  });

  it("returns directWakeHints for all notifyAddresses recipients in completeAgentTask", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
      conversationId: "c_builder123",
    });
    await registerAgent(db, {
      address: "inkdrop-qa-ops",
      description: "QA",
      wakeMode: "email",
      conversationId: "c_qaops456",
    });
    await registerAgent(db, {
      address: "inkdrop-lead",
      description: "Lead",
      wakeMode: "email",
      conversationId: "c_lead789",
    });

    const posted = await postAgentMessage(db, {
      fromAddress: "inkdrop-lead",
      toAddress: "inkdrop-builder",
      threadId: "thread-multi-hints",
      title: "Build feature",
      body: "Implement it",
      createTask: true,
      wake: false,
    });

    const completed = await completeAgentTask(db, {
      taskId: posted.taskId!,
      resultSummary: "Done",
      status: "done",
      notifyAddresses: ["inkdrop-qa-ops", "inkdrop-lead"],
      wake: false,
    });

    expect(completed.targetConversationId).toBe("c_qaops456");
    expect(completed.directWakeHint).toContain("c_qaops456");
    expect(completed.directWakeHints).toHaveLength(2);
    expect(completed.directWakeHints?.map((h) => h.toAddress)).toEqual([
      "inkdrop-qa-ops",
      "inkdrop-lead",
    ]);
    expect(completed.directWakeHints?.map((h) => h.targetConversationId)).toEqual([
      "c_qaops456",
      "c_lead789",
    ]);
  });

  it("bypasses per-role cooldown when priority is urgent while still respecting shouldWake and maxHops", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "inkdrop-builder",
      description: "Builder",
      wakeMode: "email",
      wakeCooldownSec: 180,
    });

    let webhookCalls = 0;
    const mockFetch: typeof fetch = async () => {
      webhookCalls += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const fakeEnv = {
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
      BUS_WAKE_WEBHOOK_SECRET: "secret",
    } as unknown as Env;

    const nowMs = Date.parse("2026-12-28T03:00:00.000Z");
    const basePosted = {
      threadId: "thread-urgent",
      taskId: "task-urgent-1",
      fromAddress: "inkdrop-lead",
      toAddress: "inkdrop-builder",
      hopCount: 1,
      maxHops: 6,
      hopLimitReached: false,
      hopWarning: null,
      isWake: true,
      waveId: null,
      shouldWake: true,
      triggerTag: "[PC-BUS] to:inkdrop-builder",
      taskStatus: "pending" as const,
    };

    const first = await maybeSendBusWakePing(fakeEnv, basePosted, mockFetch, { db, nowMs });
    expect(first.sent).toBe(true);

    // Normal priority inside cooldown is deferred
    const deferred = await maybeSendBusWakePing(fakeEnv, basePosted, mockFetch, {
      db,
      nowMs: nowMs + 10_000,
      priority: "normal",
    });
    expect(deferred.sent).toBe(false);
    expect(deferred.reason).toBe("wake_cooldown_deferred");

    // Urgent priority via wakeAgentRoles bypasses cooldown without force=true
    const urgent = await wakeAgentRoles(
      db,
      fakeEnv,
      {
        toAddresses: ["inkdrop-builder"],
        threadId: "thread-urgent",
        taskId: "task-urgent-1",
        reason: "critical_hotfix",
        priority: "urgent",
      },
      mockFetch,
    );
    expect(urgent.results[0]!.wake.sent).toBe(true);
    expect(webhookCalls).toBe(2);

    // Urgent still respects shouldWake=false and hopLimitReached=true
    const blockedHop = await maybeSendBusWakePing(
      fakeEnv,
      { ...basePosted, shouldWake: false, hopLimitReached: true },
      mockFetch,
      { db, nowMs: nowMs + 20_000, priority: "urgent" },
    );
    expect(blockedHop.sent).toBe(false);
    expect(blockedHop.reason).toBe("hop_limit_reached");
    expect(webhookCalls).toBe(2);
  });
});

describe("worker-side milestone escalations & stalled-wake alerts", () => {
  it("always auto-pings main-update on completions and reviews unless wake:false, without double-pinging or looping", async () => {
    const db = createMockBusDb();
    const sent: Array<{ to: string; from: string; taskId: string | null }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        to: string;
        from: string;
        taskId: string | null;
      };
      sent.push(payload);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const fakeEnv = {
      COCKPIT_DB: db,
      BUS_WAKE_WEBHOOK_URL: "https://script.example.com/exec",
    } as unknown as Env;

    // A) Always-on default: routine done DOES auto-ping main-update unless wake: false
    const routine = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      body: "Routine helper cleanup",
      threadId: "t-routine",
      createTask: true,
    });
    await claimAgentTask(db, { claimedBy: "builder", taskId: routine.taskId! });
    sent.length = 0;
    await completeAgentTask(
      db,
      { taskId: routine.taskId!, resultSummary: "Cleaned helper", status: "done" },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    // Anti-loop: main-update sending/receiving never self-pings twice
    sent.length = 0;
    await postAgentMessage(
      db,
      {
        fromAddress: "main-update",
        toAddress: "builder",
        threadId: "t-antiloop",
        body: "Checking status",
        createTask: true,
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(0);

    // B) High-signal done (resultJson.prNumber + verdict) DOES auto-ping main-update
    const hs = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      body: "Ship PR #25",
      threadId: "t-hs",
      createTask: true,
    });
    await claimAgentTask(db, { claimedBy: "builder", taskId: hs.taskId! });
    sent.length = 0;
    await completeAgentTask(
      db,
      {
        taskId: hs.taskId!,
        resultSummary: "Opened PR #25",
        resultJson: { prNumber: 25, verdict: "approve" },
        status: "done",
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    // C) needs_human auto-pings main-update; wake:false stays silent
    const esc = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      body: "Blocked item",
      threadId: "t-esc",
      createTask: true,
    });
    await claimAgentTask(db, { claimedBy: "builder", taskId: esc.taskId! });
    sent.length = 0;
    await completeAgentTask(
      db,
      { taskId: esc.taskId!, resultSummary: "Need credentials", status: "needs_human", wake: false },
      fakeEnv,
      mockFetch,
    );
    expect(sent).toHaveLength(0);
    await completeAgentTask(
      db,
      { taskId: esc.taskId!, resultSummary: "Need credentials", status: "needs_human" },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    // D) reviewAgentTask request_changes & high-signal approve auto-ping main-update once
    const revTask = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      body: "Audit PR #25",
      threadId: "t-rev",
      createTask: true,
      requiresReview: true,
    });
    await claimAgentTask(db, { claimedBy: "builder", taskId: revTask.taskId! });
    await completeAgentTask(
      db,
      {
        taskId: revTask.taskId!,
        resultSummary: "Ready for QA",
        resultJson: { prNumber: 25 },
        wake: false,
      },
      fakeEnv,
      mockFetch,
    );
    sent.length = 0;
    await reviewAgentTask(
      db,
      {
        taskId: revTask.taskId!,
        reviewerAddress: "lead",
        verdict: "request_changes",
        notes: "Fix edge case",
        notifyAddresses: ["main-update"],
      },
      fakeEnv,
      mockFetch,
    );
    // Deduped to exactly 1 main-update ping even though notifyAddresses also included main-update
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    await claimAgentTask(db, { claimedBy: "builder", taskId: revTask.taskId! });
    await completeAgentTask(
      db,
      {
        taskId: revTask.taskId!,
        resultSummary: "Fixed edge case",
        resultJson: { prNumber: 25, verdict: "approve" },
        wake: false,
      },
      fakeEnv,
      mockFetch,
    );
    sent.length = 0;
    await reviewAgentTask(
      db,
      {
        taskId: revTask.taskId!,
        reviewerAddress: "lead",
        verdict: "approve",
        notes: "Looks good",
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);
  });

  it("alerts main-update strictly once for stalled email/poll pending tasks past threshold and ignores manual/fresh/deferred tasks", async () => {
    const db = createMockBusDb();
    await registerAgent(db, {
      address: "email-worker",
      description: "Email woken role",
      wakeMode: "email",
    });
    await registerAgent(db, {
      address: "manual-worker",
      description: "Manual role",
      wakeMode: "manual",
    });

    const emailTask = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "email-worker",
      body: "Dropped wake task",
      threadId: "t-stalled",
      createTask: true,
    });
    const manualTask = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "manual-worker",
      body: "Manual task",
      threadId: "t-manual",
      createTask: true,
    });
    expect(emailTask.taskId).toBeTruthy();
    expect(manualTask.taskId).toBeTruthy();

    const kvStore = new Map<string, string>();
    const sent: Array<{ to: string; taskId: string | null }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        to: string;
        taskId: string | null;
      };
      sent.push(payload);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const fakeEnv = {
      COCKPIT_DB: db,
      BUS_WAKE_WEBHOOK_URL: "https://script.example.com/exec",
      OAUTH_KV: {
        async get(k: string) {
          return kvStore.get(k) ?? null;
        },
        async put(k: string, v: string) {
          kvStore.set(k, v);
        },
      },
    } as unknown as Env;

    const baseNowMs = Date.parse("2026-12-23T00:00:00Z");
    // Fresh task (< threshold): zero alerts
    const freshRes = await runAgentBusMaintenance(db, fakeEnv, mockFetch, baseNowMs + 60_000);
    expect(freshRes.stalledWakesAlerted).toHaveLength(0);

    // Past threshold (>= 25 min): alerts once for email-worker only (skips manual-worker)
    const lateNowMs = baseNowMs + (STALLED_WAKE_THRESHOLD_SEC + 60) * 1000;
    const firstAlert = await runAgentBusMaintenance(db, fakeEnv, mockFetch, lateNowMs);
    expect(firstAlert.stalledWakesAlerted).toHaveLength(1);
    expect(firstAlert.stalledWakesAlerted[0]?.taskId).toBe(emailTask.taskId);
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    // Second tick: strictly deduped via KV — zero duplicate alerts
    const secondAlert = await runAgentBusMaintenance(db, fakeEnv, mockFetch, lateNowMs + 300_000);
    expect(secondAlert.stalledWakesAlerted).toHaveLength(0);
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);
  });
});

describe("orchestrator escalation auto-pings to main-update", () => {
  it("auto-pings main-update on postAgentMessage, completeAgentTask, and reviewAgentTask abstain carrying escalation markers while honoring wake:false", async () => {
    const db = createMockBusDb();
    const sent: Array<{ to: string; from: string; taskId: string | null }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        to: string;
        from: string;
        taskId: string | null;
      };
      sent.push(payload);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const fakeEnv = {
      COCKPIT_DB: db,
      BUS_WAKE_WEBHOOK_URL: "https://script.example.com/exec",
    } as unknown as Env;

    // 1. postAgentMessage with missing_connector / needs_orchestrator auto-pings main-update
    await postAgentMessage(
      db,
      {
        fromAddress: "builder",
        toAddress: "qa",
        threadId: "t-orch-post",
        body: "Hitting missing_connector on MCP; needs_orchestrator to unblock.",
        createTask: true,
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    // wake: false suppresses main-update auto-ping even with marker
    sent.length = 0;
    await postAgentMessage(
      db,
      {
        fromAddress: "builder",
        toAddress: "qa",
        threadId: "t-orch-silent",
        body: "[blocked] Passive sync note only.",
        createTask: false,
        wake: false,
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent).toHaveLength(0);

    // 2. completeAgentTask with resultJson.needsOrchestrator or [blocked] summary auto-pings main-update
    const comp = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      threadId: "t-orch-comp",
      body: "Check deploy permissions",
      createTask: true,
    });
    await claimAgentTask(db, { claimedBy: "builder", taskId: comp.taskId! });
    sent.length = 0;
    await completeAgentTask(
      db,
      {
        taskId: comp.taskId!,
        resultSummary: "[blocked] Need cross-role unblock from QA",
        resultJson: { needsOrchestrator: true },
        status: "done",
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);

    // 3. reviewAgentTask abstain carrying missing_connector auto-pings main-update
    const rev = await postAgentMessage(db, {
      fromAddress: "lead",
      toAddress: "builder",
      threadId: "t-orch-rev",
      body: "Review PR",
      createTask: true,
      requiresReview: true,
    });
    await claimAgentTask(db, { claimedBy: "builder", taskId: rev.taskId! });
    await completeAgentTask(
      db,
      { taskId: rev.taskId!, resultSummary: "Ready", wake: false },
      fakeEnv,
      mockFetch,
    );
    sent.length = 0;
    await reviewAgentTask(
      db,
      {
        taskId: rev.taskId!,
        reviewerAddress: "lead",
        verdict: "abstain",
        notes: "Abstaining — outside my domain.",
      },
      fakeEnv,
      mockFetch,
    );
    expect(sent.filter((x) => x.to === "main-update")).toHaveLength(1);
  });
});
