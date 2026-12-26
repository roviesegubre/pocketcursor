-- Optional dynamic Gemini conversation wake address per registered role.
-- Enables direct task-to-task handoffs while keeping Gmail PC-BUS wake as fallback.
ALTER TABLE agent_directory ADD COLUMN conversation_id TEXT;
