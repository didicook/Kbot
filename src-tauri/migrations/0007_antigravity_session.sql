-- Antigravity keeps its own conversation per bot, next to the Claude and
-- Codex sessions, so switching providers doesn't lose any of them.
ALTER TABLE bots ADD COLUMN antigravity_session_id TEXT;
