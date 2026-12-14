-- Session rotation (TASK-007): which provider's session `context_tokens`
-- measures ('claude', 'codex', 'antigravity'). A bot switched to another
-- provider starts that provider's count from 0 instead of rotating its fresh
-- session on the old one's size. NULL = unknown (nothing measured yet, or the
-- sessions were forgotten).
ALTER TABLE bot_memory ADD COLUMN context_provider TEXT;
