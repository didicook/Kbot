-- Per-bot memory (TASK-003). Kept out of `bots.config`: see PRD B.2.
--
-- WARNING: these tables reference `bots (id)` with ON DELETE CASCADE and
-- `foreign_keys` is ON while migrations run. A future migration that drops
-- and recreates `bots` would delete every bot's memory: copy these rows aside
-- first (or turn foreign keys off for that migration).

-- Per-bot memory: a running summary plus single facts. Injected into the
-- system prompt of each new CLI session (see agent::system_prompt).
CREATE TABLE bot_memory (
    bot_id          TEXT PRIMARY KEY NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    summary         TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 2400),
    -- Last message folded into memory (messages.created_at, ms); NULL = none yet.
    watermark_at    INTEGER,
    -- Bumped on every change; used for optimistic writes and to detect a
    -- session that started with an older memory.
    version         INTEGER NOT NULL DEFAULT 0,
    -- Version each provider's current session started with, as JSON:
    -- {"claude": 12, "codex": 9}. Reset when a session is forgotten.
    injected        TEXT NOT NULL DEFAULT '{}',
    -- Estimated context size of the current session (TASK-007), tokens.
    context_tokens  INTEGER NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL
);

CREATE TABLE bot_memory_items (
    id                TEXT PRIMARY KEY NOT NULL,
    bot_id            TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    kind              TEXT NOT NULL CHECK (kind IN ('profile', 'preference', 'fact', 'decision', 'task')),
    text              TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 300),
    -- 'auto' = summarizer, 'user' = typed by the user. The summarizer may
    -- not change or remove 'user' items or pinned items.
    source            TEXT NOT NULL CHECK (source IN ('auto', 'user')),
    pinned            INTEGER NOT NULL DEFAULT 0,
    importance        INTEGER NOT NULL DEFAULT 2 CHECK (importance BETWEEN 1 AND 3),
    -- Archived items are kept for undo/debugging but never injected.
    archived          INTEGER NOT NULL DEFAULT 0,
    source_message_id TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
);

CREATE INDEX bot_memory_items_bot ON bot_memory_items (bot_id, archived, pinned DESC, importance DESC, updated_at DESC);

-- Last few summaries, to undo a bad compaction. Capped at 10 rows per bot in code.
CREATE TABLE bot_memory_revisions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id      TEXT NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
    version     INTEGER NOT NULL,
    summary     TEXT NOT NULL,
    items       TEXT NOT NULL,          -- JSON snapshot of active items
    reason      TEXT NOT NULL,          -- 'auto' | 'user' | 'clear' | 'rotate'
    created_at  INTEGER NOT NULL
);
