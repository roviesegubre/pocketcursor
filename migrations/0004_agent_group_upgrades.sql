-- P0 + P1 Grouped Agent Bus Corporate-Org Upgrades:
-- 1) Review/sign-off columns on agent_tasks for role-gated approval gates
-- 2) Index on agent_tasks(depends_on, status) for fast dependent auto-wake lookups
-- 3) Shared group artifact registry table (agent_group_artifacts)

ALTER TABLE agent_tasks ADD COLUMN requires_review INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_tasks ADD COLUMN reviewed_by TEXT;
ALTER TABLE agent_tasks ADD COLUMN review_notes TEXT;

CREATE INDEX IF NOT EXISTS idx_agent_tasks_depends_on ON agent_tasks (depends_on, status);

CREATE TABLE IF NOT EXISTS agent_group_artifacts (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  artifact_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'url',
  title TEXT NOT NULL,
  uri TEXT NOT NULL,
  summary TEXT,
  pinned_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(group_id, artifact_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_group_artifacts_group ON agent_group_artifacts (group_id, updated_at);
