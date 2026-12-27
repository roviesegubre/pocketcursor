import { useEffect, useMemo, useState } from "preact/hooks";
import { DiffView } from "./DiffView";
import { parseConflicts, resolveConflicts, type ConflictChoice } from "./conflicts";

type TabId = "diff" | "conflicts" | "preview" | "agent" | "team";

interface BusAgent {
  address: string;
  description: string;
  wake_mode: string;
  trigger_tag: string;
  last_woken_at?: string | null;
  wake_cooldown_sec?: number;
}

interface BusTask {
  id: string;
  thread_id: string;
  from_address: string;
  to_address: string;
  title: string;
  status: string;
  hop_count: number;
  max_hops: number;
  wave_id?: string | null;
  result_summary: string | null;
}

interface BusMessage {
  id: number;
  thread_id: string;
  from_address: string;
  to_address: string;
  body: string;
  hop_count: number;
}
type AgentMode = "guarded" | "full";

const MODE_STORAGE_KEY = "pocketcursor:agent_mode";

const SAMPLE_ORIGINAL = `export function greeting(name: string): string {
  return "Hello, " + name;
}
`;

const SAMPLE_MODIFIED = `export function greeting(name: string): string {
  return \`Hello, \${name}! Ready to ship?\`;
}
`;

const SAMPLE_CONFLICT = `export const mode =
<<<<<<< HEAD
  "mobile-first";
=======
  "zero-cost-pwa";
>>>>>>> agent/pwa-config
`;

function loadSavedMode(): AgentMode {
  try {
    return localStorage.getItem(MODE_STORAGE_KEY) === "full" ? "full" : "guarded";
  } catch {
    return "guarded";
  }
}

export function App() {
  const [tab, setTab] = useState<TabId>("agent");
  const [agentMode, setAgentMode] = useState<AgentMode>(loadSavedMode);
  const [authUser, setAuthUser] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<string>("");
  const [diffText, setDiffText] = useState(SAMPLE_MODIFIED);
  const [conflictText, setConflictText] = useState(SAMPLE_CONFLICT);
  const [choices, setChoices] = useState<Record<number, ConflictChoice>>({});
  const [previewUrl, setPreviewUrl] = useState("");
  const [viewport, setViewport] = useState<"mobile" | "desktop">("mobile");
  const [repo, setRepo] = useState("roviesegubre/pocketcursor");
  const [taskSpec, setTaskSpec] = useState("");
  const [copied, setCopied] = useState(false);
  const [busAgents, setBusAgents] = useState<BusAgent[]>([]);
  const [busTasks, setBusTasks] = useState<BusTask[]>([]);
  const [busMessages, setBusMessages] = useState<BusMessage[]>([]);
  const [busStatus, setBusStatus] = useState<string>("");
  const [busTo, setBusTo] = useState("reviewer");
  const [busBody, setBusBody] = useState("");

  useEffect(() => {
    void (async () => {
      try {
        const meRes = await fetch("/auth/me", { credentials: "same-origin" });
        if (meRes.ok) {
          const me = (await meRes.json()) as { authenticated?: boolean; login?: string };
          setAuthUser(me.authenticated && me.login ? me.login : null);
        }
      } catch {
        setAuthUser(null);
      }

      try {
        const res = await fetch("/api/settings/mode", { credentials: "same-origin" });
        if (!res.ok) {
          if (res.status === 401) {
            setSyncStatus("Not signed in — sign in with GitHub to sync live Worker mode.");
          }
          return;
        }
        const data = (await res.json()) as { mode?: string };
        if (data.mode === "full" || data.mode === "guarded") {
          setAgentMode(data.mode);
          setSyncStatus("Synced with live Worker KV");
          try {
            localStorage.setItem(MODE_STORAGE_KEY, data.mode);
          } catch {
            // ignore storage errors
          }
        }
      } catch {
        setSyncStatus("Offline — unable to reach Worker.");
      }
    })();
  }, []);

  async function handleSignOut() {
    await fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
    setAuthUser(null);
    setSyncStatus("Signed out — sign in with GitHub to sync live Worker mode.");
  }

  async function toggleAgentMode() {
    const prev = agentMode;
    const next: AgentMode = prev === "full" ? "guarded" : "full";
    setSyncStatus("Saving to Worker KV...");
    try {
      const res = await fetch("/api/settings/mode", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
      });
      if (res.ok) {
        setAgentMode(next);
        try {
          localStorage.setItem(MODE_STORAGE_KEY, next);
        } catch {
          // ignore storage errors
        }
        setSyncStatus("Synced to live Worker KV");
      } else if (res.status === 401) {
        setAgentMode(prev);
        setSyncStatus("Not signed in (HTTP 401) — tap Sign in with GitHub first.");
      } else {
        setAgentMode(prev);
        setSyncStatus(`Failed to save mode (HTTP ${res.status}).`);
      }
    } catch {
      setAgentMode(prev);
      setSyncStatus("Network error — mode not changed on Worker.");
    }
  }

  const hunks = useMemo(() => parseConflicts(conflictText), [conflictText]);
  const resolved = useMemo(
    () => resolveConflicts(conflictText, choices),
    [conflictText, choices],
  );

  const generatedPrompt = useMemo(() => {
    const task = taskSpec.trim() || "<describe the feature or fix>";
    const isFull = agentMode === "full";
    return [
      "Act as my hands-off agentic coding engineer using `github-task-coder`.",
      `Mode: ${isFull ? "Full Agentic (hands-off GitHub: any feature branch, create/edit files up to 50 files / 2 MiB, Ready PR; Google Cloud LOCKED)" : "Guarded (agent/ branch prefix, Draft PR, 20 files / 512 KiB; Google Cloud UNLOCKED with IAM & Billing blocked)"}`,
      `Repo: ${repo.trim() || "roviesegubre/pocketcursor"}`,
      isFull
        ? "Branch: cut a feature branch (`feat/<slug>` or `fix/<slug>`), run full verification, open a Ready PR, and keep secrets/workflows untouched."
        : "Branch: cut a new `agent/<slug>` branch (never push to `main`) and open a Draft PR.",
      "Verify: run `pnpm exec oxlint --type-aware --type-check && pnpm exec vitest run && pnpm build`.",
      `Task: ${task}`,
    ].join("\n");
  }, [agentMode, repo, taskSpec]);

  async function copyPrompt() {
    await navigator.clipboard.writeText(generatedPrompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  async function refreshBus() {
    setBusStatus("Loading...");
    try {
      const res = await fetch("/api/bus/overview");
      if (!res.ok) {
        setBusStatus("Sign in via OAuth to view live Agent Bus data.");
        return;
      }
      const data = (await res.json()) as {
        agents?: BusAgent[];
        tasks?: BusTask[];
        messages?: BusMessage[];
      };
      setBusAgents(data.agents ?? []);
      setBusTasks(data.tasks ?? []);
      setBusMessages(data.messages ?? []);
      setBusStatus("");
    } catch {
      setBusStatus("Unable to reach /api/bus/overview.");
    }
  }

  useEffect(() => {
    if (tab === "team") {
      void refreshBus();
    }
  }, [tab]);

  const pendingWaveIds = useMemo(() => {
    const ids = new Set<string>();
    for (const t of busTasks) {
      if (t.status === "pending" && t.wave_id) ids.add(t.wave_id);
    }
    return [...ids];
  }, [busTasks]);

  async function repingWave(waveId: string) {
    setBusStatus(`Re-pinging ${waveId}...`);
    try {
      const res = await fetch(`/api/bus/waves/${encodeURIComponent(waveId)}/reping`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ onlyPending: true }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setBusStatus(err.error ?? "Failed to re-ping wave.");
        return;
      }
      const data = (await res.json()) as { sentCount?: number; deferredCount?: number; attempted?: number };
      setBusStatus(
        `Wave ${waveId}: sent ${data.sentCount ?? 0}, deferred ${data.deferredCount ?? 0} of ${data.attempted ?? 0}.`,
      );
      await refreshBus();
    } catch {
      setBusStatus("Failed to reach Worker.");
    }
  }

  async function sendBusMessage() {
    if (!busTo.trim() || !busBody.trim()) return;
    setBusStatus("Sending...");
    try {
      const res = await fetch("/api/bus/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromAddress: "human",
          toAddress: busTo.trim(),
          body: busBody.trim(),
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setBusStatus(err.error ?? "Failed to send (OAuth required).");
        return;
      }
      setBusBody("");
      setBusStatus("Queued on Agent Bus.");
      await refreshBus();
    } catch {
      setBusStatus("Failed to reach Worker.");
    }
  }

  return (
    <div class="app">
      <header class="topbar">
        <span class="brand">PocketCursor</span>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <span class={`badge ${agentMode === "full" ? "badge-full" : ""}`}>
            {agentMode === "full" ? "Full Agentic: ON · GCP Locked" : "Guarded Mode · GCP Ready"}
          </span>
          {authUser ? (
            <button type="button" class="badge" onClick={() => void handleSignOut()} title="Sign out">
              @{authUser} · Sign out
            </button>
          ) : (
            <a class="badge" href="/auth/login" style={{ textDecoration: "none" }}>
              Sign in with GitHub
            </a>
          )}
        </div>
      </header>

      <main class="main">
        {tab === "diff" && (
          <section class="card">
            <h2>Unified Touch Diff</h2>
            <p class="muted">
              CodeMirror 6 unified merge view with Gboard-friendly editing and thumb-sized accept/reject controls.
            </p>
            <DiffView original={SAMPLE_ORIGINAL} modified={diffText} onChange={setDiffText} />
          </section>
        )}

        {tab === "conflicts" && (
          <section class="card">
            <h2>3-Way Conflict Resolver</h2>
            <p class="muted">
              Paste conflicted Git file text below and tap Ours, Theirs, or Both for each hunk.
            </p>
            <textarea
              value={conflictText}
              onInput={(e) => {
                setConflictText((e.currentTarget as HTMLTextAreaElement).value);
                setChoices({});
              }}
              aria-label="Conflicted file input"
            />
            {hunks.length === 0 ? (
              <p class="muted">No conflict markers detected.</p>
            ) : (
              hunks.map((hunk) => (
                <div class="card" key={hunk.id}>
                  <strong>Hunk #{hunk.id + 1}</strong>
                  <div class="muted">Ours ({hunk.oursLabel})</div>
                  <div class="code-block">{hunk.ours}</div>
                  <div class="muted">Theirs ({hunk.theirsLabel})</div>
                  <div class="code-block">{hunk.theirs}</div>
                  <div class="btn-row">
                    {(["ours", "theirs", "both"] as const).map((option) => (
                      <button
                        key={option}
                        class={choices[hunk.id] === option ? "active" : ""}
                        onClick={() => setChoices((prev) => ({ ...prev, [hunk.id]: option }))}
                      >
                        {option === "ours" ? "Accept Ours" : option === "theirs" ? "Accept Theirs" : "Keep Both"}
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
            <h2>Merged Output</h2>
            <div class="code-block">{resolved}</div>
          </section>
        )}

        {tab === "preview" && (
          <section class="card">
            <h2>Live PR Preview</h2>
            <p class="muted">
              Paste a Cloudflare Worker Preview URL from a Pull Request to test it at phone or desktop width.
            </p>
            <input
              type="url"
              placeholder="https://pr-preview.workers.dev"
              value={previewUrl}
              onInput={(e) => setPreviewUrl((e.currentTarget as HTMLInputElement).value)}
            />
            <div class="btn-row">
              <button
                class={viewport === "mobile" ? "primary" : ""}
                onClick={() => setViewport("mobile")}
              >
                Mobile (390px)
              </button>
              <button
                class={viewport === "desktop" ? "primary" : ""}
                onClick={() => setViewport("desktop")}
              >
                Desktop
              </button>
            </div>
            {previewUrl.startsWith("https://") ? (
              <div class={`preview-frame-wrap ${viewport}`}>
                <iframe src={previewUrl} title="Live PR preview" sandbox="allow-scripts allow-same-origin allow-forms" />
              </div>
            ) : (
              <p class="muted">Enter an HTTPS preview URL to load the live frame.</p>
            )}
          </section>
        )}

        {tab === "agent" && (
          <>
            <section class="card">
              <div class="toggle-row">
                <div>
                  <h2>Full Agentic Coding Mode</h2>
                  <p class="muted" style={{ margin: 0 }}>
                    {agentMode === "full"
                      ? "ON: Hands-off GitHub (any feature branch, create files, Ready PRs, 50 files / 2 MiB). Google Cloud access is LOCKED."
                      : "OFF (Guarded): GitHub guarded (agent/ branch, Draft PRs). Google Cloud access is UNLOCKED (IAM & Billing blocked)."}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={agentMode === "full"}
                  class={`switch-btn ${agentMode === "full" ? "on" : ""}`}
                  onClick={() => void toggleAgentMode()}
                >
                  {agentMode === "full" ? "ON" : "OFF"}
                </button>
              </div>
              {syncStatus && <p class="muted" style={{ marginTop: "8px", marginBottom: 0 }}>{syncStatus}</p>}
            </section>

            <section class="card">
              <h2>Agent Deck Prompt Builder</h2>
              <p class="muted">
                Generates a ready-to-paste Gemini Task prompt matched to your active mode.
              </p>
              <input
                type="text"
                value={repo}
                onInput={(e) => setRepo((e.currentTarget as HTMLInputElement).value)}
                aria-label="Repository name"
              />
              <div style={{ height: "8px" }} />
              <textarea
                placeholder="Describe the feature or bug fix..."
                value={taskSpec}
                onInput={(e) => setTaskSpec((e.currentTarget as HTMLTextAreaElement).value)}
                aria-label="Task specification"
              />
              <div class="code-block">{generatedPrompt}</div>
              <div class="btn-row">
                <button class="primary" onClick={() => void copyPrompt()}>
                  {copied ? "Copied!" : "Copy Task Prompt"}
                </button>
              </div>
            </section>
          </>
        )}
        {tab === "team" && (
          <>
            <section class="card">
              <div class="bus-item-header">
                <h2 style={{ margin: 0 }}>Agent Bus &amp; Swarm Queue</h2>
                <button type="button" onClick={() => void refreshBus()}>Refresh</button>
              </div>
              <p class="muted">
                Shared D1 directory, task queue, and mailbox across your Gemini chats and Workers AI scout.
              </p>
              {busStatus && <p class="muted">{busStatus}</p>}
              <input
                type="text"
                placeholder="To address (e.g. reviewer, planner)"
                value={busTo}
                onInput={(e) => setBusTo((e.currentTarget as HTMLInputElement).value)}
                aria-label="Target agent address"
              />
              <div style={{ height: "8px" }} />
              <textarea
                placeholder="Drop a task or handoff message onto the Agent Bus..."
                value={busBody}
                onInput={(e) => setBusBody((e.currentTarget as HTMLTextAreaElement).value)}
                aria-label="Agent Bus message"
              />
              <div class="btn-row">
                <button type="button" class="primary" onClick={() => void sendBusMessage()}>
                  Post to Bus
                </button>
              </div>
            </section>

            <section class="card">
              <h2>Registered Roles ({busAgents.length})</h2>
              {busAgents.length === 0 ? (
                <p class="muted">No roles registered yet. Use agent_register from Gemini to add roles.</p>
              ) : (
                busAgents.map((a) => (
                  <div class="bus-item" key={a.address}>
                    <div class="bus-item-header">
                      <strong>@{a.address}</strong>
                      <span class="pill">{a.wake_mode}</span>
                    </div>
                    <div class="muted">{a.description}</div>
                    <div class="muted" style={{ fontSize: "12px", marginTop: "4px" }}>
                      Tag: {a.trigger_tag}
                    </div>
                  </div>
                ))
              )}
            </section>

            <section class="card">
              <div class="bus-item-header">
                <h2 style={{ margin: 0 }}>Recent Tasks ({busTasks.length})</h2>
                {pendingWaveIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const waveId = pendingWaveIds[0];
                      if (waveId) void repingWave(waveId);
                    }}
                  >
                    Re-ping pending
                  </button>
                )}
              </div>
              {busTasks.length === 0 ? (
                <p class="muted">No tasks on the queue yet.</p>
              ) : (
                busTasks.map((t) => (
                  <div class="bus-item" key={t.id}>
                    <div class="bus-item-header">
                      <strong>{t.title}</strong>
                      <span class={`pill ${t.status}`}>{t.status}</span>
                    </div>
                    <div class="muted" style={{ fontSize: "12px" }}>
                      @{t.from_address} → @{t.to_address} · thread {t.thread_id} · hop {t.hop_count}/{t.max_hops}
                    </div>
                    {t.result_summary && (
                      <div class="muted" style={{ marginTop: "4px" }}>{t.result_summary}</div>
                    )}
                  </div>
                ))
              )}
            </section>

            {busMessages.length > 0 && (
              <section class="card">
                <h2>Recent Mailbox Messages ({busMessages.length})</h2>
                {busMessages.slice(0, 10).map((m) => (
                  <div class="bus-item" key={m.id}>
                    <div class="bus-item-header">
                      <strong>@{m.from_address} → @{m.to_address}</strong>
                      <span class="pill">hop {m.hop_count}</span>
                    </div>
                    <div class="muted">{m.body}</div>
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </main>

      <nav class="tabbar" aria-label="Primary navigation">
        <button class={tab === "diff" ? "current" : ""} onClick={() => setTab("diff")}>Diff</button>
        <button class={tab === "conflicts" ? "current" : ""} onClick={() => setTab("conflicts")}>Conflicts</button>
        <button class={tab === "preview" ? "current" : ""} onClick={() => setTab("preview")}>Preview</button>
        <button class={tab === "agent" ? "current" : ""} onClick={() => setTab("agent")}>Agent</button>
        <button class={tab === "team" ? "current" : ""} onClick={() => setTab("team")}>Team</button>
      </nav>
    </div>
  );
}
