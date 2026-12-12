-- Onboarding is never folded into memory (TASK-005, plan A.3; spec: skip
-- Setup* bodies). When a bot finishes or skips onboarding, `memory_from` is
-- set to its newest message's `created_at` (ms): user/agent messages at or
-- before it are the onboarding conversation and are never pending.
-- NULL = nothing to leave out (a bot that never went through onboarding, or
-- one set up before this migration).
ALTER TABLE bots ADD COLUMN memory_from INTEGER;
