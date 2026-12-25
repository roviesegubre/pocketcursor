import { describe, expect, it } from "vitest";
import {
  AgentBusError,
  buildTriggerTag,
  claimAgentTask,
  clampMaxHops,
  completeAgentTask,
  listAgentDirectory,
  normalizeAddress,
  maybeSendBusWakePing,
  postAgentMessage,
  readAgentThread,
  registerAgent,
  type AgentDirectoryEntry,
  type AgentMessageRow,
  type AgentTaskRow,
} from "../src/agent-bus";

/** Lightweight in-memory D1 mock supporting the Agent Bus queries. */
export function createMockBusDb(): D1Database {
  const directory = new Map<string, AgentDirectoryEntry>();
  const tasks = new Map<string, AgentTaskRow>();
  const messages: AgentMessageRow[] = [];
  let nextMsgId = 1;

  const makeStatement = (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    const stmt = {
      bind(...args: unknown[]) {
        return makeStatement(sql, args);
      },
      async run() {
        if (normalized.startsWith("INSERT INTO agent_directory")) {
          const [address, description, wake_mode, trigger_tag] = params as [
            string,
            string,
            AgentDirectoryEntry["wake_mode"],
            string,
          ];
          directory.set(address, {
            address,
            description,
            wake_mode,
            trigger_tag,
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
            created_at: `2026-12-23T00:00:0${tasks.size}Z`,
            updated_at: "2026-12-23T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("INSERT INTO agent_messages")) {
          const [thread_id, task_id, from_address, to_address, body, hop_count] = params as [
            string,
            string | null,
            string,
            string,
            string,
            number,
          ];
          messages.push({
            id: nextMsgId++,
            thread_id,
            task_id,
            from_address,
            to_address,
            body,
            hop_count,
            created_at: "2026-12-23T00:00:00Z",
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = 'in_progress'")) {
          const [claimed_by, id, to_address] = params as [string, string, string];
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
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith("UPDATE agent_tasks SET status = ?, result_summary = ?")) {
          const [status, result_summary, id] = params as [
            AgentTaskRow["status"],
            string,
            string,
          ];
          const existing = tasks.get(id);
          if (!existing) {
            return { success: true, meta: { changes: 0 } };
          }
          existing.status = status;
          existing.result_summary = result_summary;
          return { success: true, meta: { changes: 1 } };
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
          const threadMsgs = messages.filter((m) => m.thread_id === threadId);
          const maxHop = threadMsgs.reduce((acc, m) => Math.max(acc, m.hop_count), 0);
          return { max_hop: threadMsgs.length > 0 ? maxHop : null } as T;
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
        throw new Error(`Unhandled first SQL: ${normalized}`);
      },
      async all<T>() {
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
        if (normalized.includes("FROM agent_tasks WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const results = [...tasks.values()].filter((t) => t.thread_id === threadId);
          return { results: results as T[] };
        }
        if (normalized.includes("FROM agent_messages WHERE thread_id = ?")) {
          const [threadId] = params as [string];
          const results = messages.filter((m) => m.thread_id === threadId);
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

  it("clamps maxHops to [1, 5] with default 3", () => {
    expect(clampMaxHops(undefined)).toBe(3);
    expect(clampMaxHops(0)).toBe(1);
    expect(clampMaxHops(99)).toBe(5);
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

    // Second worker for the same role cannot double-claim an already in-progress task
    const duplicateClaim = await claimAgentTask(db, {
      claimedBy: "coder",
      taskId: first.taskId ?? undefined,
    });
    expect(duplicateClaim.claimed).toBe(false);
    expect(duplicateClaim.reason).toContain("already 'in_progress'");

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
