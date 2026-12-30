import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import {
  DEFAULT_SWEEP_REPOS,
  isNightlySweepWindow,
  parseSweepRepos,
  runNightlySweep,
} from "../src/nightly-sweep";
import { createMockBusDb } from "./agent-bus.test";

function createMockKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
}

describe("nightly & on-demand sweep", () => {
  it("parses default and overridden SWEEP_REPOS without duplicates", () => {
    const emptyEnv = {} as unknown as Env;
    expect(parseSweepRepos(emptyEnv)).toEqual(
      DEFAULT_SWEEP_REPOS.map((r) => {
        const [owner, repo] = r.split("/");
        return { owner, repo };
      }),
    );

    const customEnv = {
      SWEEP_REPOS: "roviesegubre/pocketcursor, invalid-entry, roviesegubre/pocketcursor, acme/app",
    } as unknown as Env;
    expect(parseSweepRepos(customEnv)).toEqual([
      { owner: "roviesegubre", repo: "pocketcursor" },
      { owner: "acme", repo: "app" },
    ]);
  });

  it("matches only the 08:00-08:14 UTC nightly window", () => {
    expect(isNightlySweepWindow(Date.parse("2026-12-28T08:00:00.000Z"))).toBe(true);
    expect(isNightlySweepWindow(Date.parse("2026-12-28T08:10:00.000Z"))).toBe(true);
    expect(isNightlySweepWindow(Date.parse("2026-12-28T08:15:00.000Z"))).toBe(false);
    expect(isNightlySweepWindow(Date.parse("2026-12-28T07:55:00.000Z"))).toBe(false);
  });

  it("skips cron outside window and deduplicates to once per UTC day", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    const env = {
      OAUTH_KV: kv,
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
    } as unknown as Env;

    const outside = await runNightlySweep(db, env, {
      trigger: "cron",
      nowMs: Date.parse("2026-12-28T10:00:00.000Z"),
      repos: [],
    });
    expect(outside.skipped).toBe("outside_window");

    // In-window run with no GitHub App credentials configured records a repo error -> notifies once
    const webhookBodies: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      webhookBodies.push(typeof init?.body === "string" ? init.body : "");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const first = await runNightlySweep(db, env, {
      trigger: "cron",
      nowMs: Date.parse("2026-12-28T08:00:00.000Z"),
      fetchImpl: mockFetch,
    });
    expect(first.skipped).toBeUndefined();
    expect(first.needsAttention).toBe(true);
    expect(first.repoErrors.length).toBeGreaterThan(0);
    expect(first.notifiedMainUpdate).toBe(true);
    expect(webhookBodies.length).toBe(1);
    expect(webhookBodies[0]).toContain('"to":"main-update"');

    const second = await runNightlySweep(db, env, {
      trigger: "cron",
      nowMs: Date.parse("2026-12-28T08:05:00.000Z"),
      fetchImpl: mockFetch,
    });
    expect(second.skipped).toBe("already_ran_today");
    expect(webhookBodies.length).toBe(1);
  });

  it("stays silent when clean and uses Workers AI scout summary when issues exist", async () => {
    const db = createMockBusDb();
    const kv = createMockKv();
    let webhookCalls = 0;
    const mockFetch: typeof fetch = async () => {
      webhookCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const cleanEnv = {
      OAUTH_KV: kv,
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
    } as unknown as Env;

    const clean = await runNightlySweep(db, cleanEnv, {
      trigger: "manual",
      notify: true,
      fetchImpl: mockFetch,
      repos: ["invalid-no-slash"],
    });
    expect(clean.needsAttention).toBe(false);
    expect(clean.notifiedMainUpdate).toBe(false);
    expect(webhookCalls).toBe(0);

    const aiEnv = {
      OAUTH_KV: kv,
      BUS_WAKE_WEBHOOK_URL: "https://example.test/wake",
      AI: {
        run: async () => ({ response: "- Check repo token access for pocketcursor." }),
      },
    } as unknown as Env;

    const alerted = await runNightlySweep(db, aiEnv, {
      trigger: "manual",
      notify: true,
      fetchImpl: mockFetch,
      precomputedMaintenance: {
        checkedAt: "2026-12-28T08:00:00.000Z",
        expiredLeasesRequeued: ["task-stale-1"],
        deferredWakesSent: [],
        stalledWakesAlerted: [],
      },
      repos: ["invalid-no-slash"],
    });
    expect(alerted.needsAttention).toBe(true);
    expect(alerted.notifiedMainUpdate).toBe(true);
    expect(alerted.summary).toContain("Check repo token access");
    expect(alerted.summary).toContain("task-stale-1");
    expect(webhookCalls).toBe(1);
  });
});
