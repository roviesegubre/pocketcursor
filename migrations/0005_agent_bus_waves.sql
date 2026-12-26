-- Field Review P0/P1 Fixes for Grouped Agent Bus:
-- 1) Separate wake-hop accounting from silent messages (agent_messages.is_wake)
-- 2) Wave scoping on tasks/messages (wave_id)
-- 3) Wave metadata & atomic fan-in quorum coordinator notification (agent_group_waves)

ALTER TABLE agent_tasks ADD COLUMN wave_id TEXT;
ALTER TABLE agent_messages ADD COLUMN wave_id TEXT;
ALTER TABLE agent_messages ADD COLUMN is_wake INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS agent_group_waves (
  wave_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  coordinator_address TEXT NOT NULL,
  title TEXT,
  on_wave_complete_wake INTEGER NOT NULL DEFAULT 0,
  coordinator_notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_wave ON agent_tasks (wave_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_messages_wave ON agent_messages (wave_id, id);
CREATE INDEX IF NOT EXISTS idx_agent_group_waves_group ON agent_group_waves (group_id, created_at);
