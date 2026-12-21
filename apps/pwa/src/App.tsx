import { useEffect, useMemo, useState } from "preact/hooks";
import { DiffView } from "./DiffView";
import { parseConflicts, resolveConflicts, type ConflictChoice } from "./conflicts";

type TabId = "diff" | "conflicts" | "preview" | "agent";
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
  const [syncStatus, setSyncStatus] = useState<string>("");
  const [diffText, setDiffText] = useState(SAMPLE_MODIFIED);
  const [conflictText, setConflictText] = useState(SAMPLE_CONFLICT);
  const [choices, setChoices] = useState<Record<number, ConflictChoice>>({});
  const [previewUrl, setPreviewUrl] = useState("");
  const [viewport, setViewport] = useState<"mobile" | "desktop">("mobile");
  const [repo, setRepo] = useState("roviesegubre/pocketcursor");
  const [taskSpec, setTaskSpec] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/settings/mode");
        if (!res.ok) return;
        const data = (await res.json()) as { mode?: string };
        if (data.mode === "full" || data.mode === "guarded") {
          setAgentMode(data.mode);
          try {
            localStorage.setItem(MODE_STORAGE_KEY, data.mode);
          } catch {
            // ignore storage errors
          }
        }
      } catch {
        // offline or unauthenticated; keep local preference
      }
    })();
  }, []);

  async function toggleAgentMode() {
    const next: AgentMode = agentMode === "full" ? "guarded" : "full";
    setAgentMode(next);
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
    setSyncStatus("Saving...");
    try {
      const res = await fetch("/api/settings/mode", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
      });
      if (res.ok) {
        setSyncStatus("Synced to Worker KV");
      } else {
        setSyncStatus("Saved locally (sign in via OAuth to sync Worker KV)");
      }
    } catch {
      setSyncStatus("Saved locally");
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

  return (
    <div class="app">
      <header class="topbar">
        <span class="brand">PocketCursor</span>
        <span class={`badge ${agentMode === "full" ? "badge-full" : ""}`}>
          {agentMode === "full" ? "Full Agentic: ON · GCP Locked" : "Guarded Mode · GCP Ready"}
        </span>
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
      </main>

      <nav class="tabbar" aria-label="Primary navigation">
        <button class={tab === "diff" ? "current" : ""} onClick={() => setTab("diff")}>Diff</button>
        <button class={tab === "conflicts" ? "current" : ""} onClick={() => setTab("conflicts")}>Conflicts</button>
        <button class={tab === "preview" ? "current" : ""} onClick={() => setTab("preview")}>Preview</button>
        <button class={tab === "agent" ? "current" : ""} onClick={() => setTab("agent")}>Agent</button>
      </nav>
    </div>
  );
}
