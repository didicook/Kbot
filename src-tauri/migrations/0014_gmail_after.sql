-- TASK-021: when a scheduled job's last email search that counted happened, in ms
-- (a run that got its emails and finished, or a search that matched nothing).
-- "Unread since the last run" searches after it. NULL = never searched (the first
-- run reads the last 24 hours).
ALTER TABLE bots ADD COLUMN gmail_after INTEGER;
