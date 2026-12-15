-- Onboarding is never folded into memory (TASK-005, code review r1). Each
-- message now records whether it was posted while its bot was being set up
-- (`setup_state = 'pending'`): onboarding = 1 is never pending for memory.
-- This replaces `bots.memory_from` (0009), which left out everything up to
-- the end of onboarding: after a "Redo setup", chat from before the redo
-- that memory hadn't folded in yet was lost. `memory_from` is no longer
-- read or written.
ALTER TABLE messages ADD COLUMN onboarding INTEGER NOT NULL DEFAULT 0;

-- Keep what 0009 left out, and the chat of bots being set up right now.
UPDATE messages SET onboarding = 1
WHERE created_at <= COALESCE((SELECT memory_from FROM bots WHERE bots.id = messages.bot_id), -9223372036854775808)
   OR bot_id IN (SELECT id FROM bots WHERE setup_state = 'pending');
