export type AgentMode = "guarded" | "full";

export const AGENT_MODE_KV_KEY = "settings:agent_mode";

export interface AgentModePolicy {
  mode: AgentMode;
  requireBranchPrefix: boolean;
  allowCreateFiles: boolean;
  draftPr: boolean;
  maxFilesPerPatch: number;
  maxFileBytes: number;
}

export const GUARDED_POLICY: AgentModePolicy = {
  mode: "guarded",
  requireBranchPrefix: true,
  allowCreateFiles: false,
  draftPr: true,
  maxFilesPerPatch: 20,
  maxFileBytes: 512 * 1024, // 512 KiB
};

export const FULL_AGENTIC_POLICY: AgentModePolicy = {
  mode: "full",
  requireBranchPrefix: false,
  allowCreateFiles: true,
  draftPr: false,
  maxFilesPerPatch: 50,
  maxFileBytes: 2 * 1024 * 1024, // 2 MiB
};

export function parseAgentMode(raw: string | null | undefined): AgentMode {
  return raw?.trim().toLowerCase() === "full" ? "full" : "guarded";
}

export function getPolicyForMode(mode: AgentMode): AgentModePolicy {
  return mode === "full" ? FULL_AGENTIC_POLICY : GUARDED_POLICY;
}

export async function getAgentMode(kv: KVNamespace): Promise<AgentMode> {
  const raw = await kv.get(AGENT_MODE_KV_KEY);
  return parseAgentMode(raw);
}

export async function setAgentMode(kv: KVNamespace, mode: AgentMode): Promise<AgentMode> {
  const normalized = parseAgentMode(mode);
  await kv.put(AGENT_MODE_KV_KEY, normalized);
  return normalized;
}
