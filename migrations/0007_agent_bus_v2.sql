-- Agent Bus v2 Upgrades:
-- 1) Deduplicated wave prompt storage on agent_group_waves
-- 2) Task leases (lease_expires_at) & deferred wake tracking (wake_deferred)
-- 3) Typed task contracts (contract_json), structured results (result_json), and review verdicts (review_verdict)
-- 4) Artifact optimistic locking (version) & ownership (owner_address)
-- 5) Multi-parent DAG task dependencies (agent_task_dependencies)

ALTER TABLE agent_group_waves ADD COLUMN prompt_body TEXT;

ALTER TABLE agent_tasks ADD COLUMN lease_expires_at TEXT;
ALTER TABLE agent_tasks ADD COLUMN wake_deferred INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_tasks ADD COLUMN contract_json TEXT;
ALTER TABLE agent_tasks ADD COLUMN result_json TEXT;
ALTER TABLE agent_tasks ADD COLUMN review_verdict TEXT;

ALTER TABLE agent_group_artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agent_group_artifacts ADD COLUMN owner_address TEXT;

CREATE TABLE IF NOT EXISTS agent_task_dependencies (
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_task_id)
);

CREATE INDEX IF NOT EXISTS idx_agent_task_deps_parent ON agent_task_dependencies (depends_on_task_id);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_lease ON agent_tasks (status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_deferred ON agent_tasks (status, wake_deferred);
