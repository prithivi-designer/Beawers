-- Migration 6: one targeted fix per task, then the owner decides.
-- fix_count: reviews that sent this task back. Kept apart from retry_count, which counts crashes and malformed answers.
ALTER TABLE task ADD COLUMN fix_count INTEGER NOT NULL DEFAULT 0;
-- step_key: which round of steps the task is in. NULL means "derived from its feedback", as before this migration.
ALTER TABLE task ADD COLUMN step_key TEXT;
-- owner_accepted: the owner took this version as it is, without a passing review.
ALTER TABLE task ADD COLUMN owner_accepted INTEGER NOT NULL DEFAULT 0;
