CREATE TABLE IF NOT EXISTS agent_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT NOT NULL,
  coordinator_address TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  max_hops INTEGER NOT NULL DEFAULT 5,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_group_members (
  group_id TEXT NOT NULL,
  agent_address TEXT NOT NULL,
  role_in_group TEXT NOT NULL DEFAULT 'member',
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_id, agent_address)
);

CREATE INDEX IF NOT EXISTS idx_agent_groups_status_updated ON agent_groups (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_agent_group_members_agent ON agent_group_members (agent_address);
