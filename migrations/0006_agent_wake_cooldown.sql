-- Wake cooldown metadata for Gemini email-triggered Scheduled Action coalescing (~15 min window).
-- Allows recording when a role was last woken so callers know whether a wake ping is inside cooldown.
ALTER TABLE agent_directory ADD COLUMN last_woken_at TEXT;
ALTER TABLE agent_directory ADD COLUMN wake_cooldown_sec INTEGER NOT NULL DEFAULT 900;
