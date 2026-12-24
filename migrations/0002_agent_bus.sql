CREATE TABLE IF NOT EXISTS agent_directory (
  address TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  wake_mode TEXT NOT NULL DEFAULT 'manual',
  trigger_tag TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  title TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  depends_on TEXT,
  hop_count INTEGER NOT NULL DEFAULT 1,
  max_hops INTEGER NOT NULL DEFAULT 3,
  claimed_by TEXT,
  result_summary TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  task_id TEXT,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  body TEXT NOT NULL,
  hop_count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_to_status ON agent_tasks (to_address, status);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_thread ON agent_tasks (thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_messages_thread ON agent_messages (thread_id, id);
