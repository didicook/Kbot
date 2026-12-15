-- `bots.memory_from` (0009) has not been read or written since 0010 replaced
-- it with `messages.onboarding`; 0010's backfill is its last reader and always
-- runs before this (same run, version order). Needs SQLite 3.35+ (the bundled
-- SQLite is newer). Nothing indexes or references the column.
ALTER TABLE bots DROP COLUMN memory_from;
