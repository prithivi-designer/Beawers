-- Migration 2: columns the milestone-1 runtime needs that the spec schema leaves implicit.
-- kind: work | review | gate. A review task scores another task's output with a fresh context.
ALTER TABLE task ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';
ALTER TABLE task ADD COLUMN reviews_task TEXT REFERENCES task(id);
ALTER TABLE task ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
-- Feedback carried into the next attempt: failed checklist items, critic findings or owner gate feedback.
ALTER TABLE task ADD COLUMN feedback_json TEXT;
ALTER TABLE task ADD COLUMN output_versions_json TEXT;
ALTER TABLE task ADD COLUMN next_attempt_at TEXT;
ALTER TABLE agent_run ADD COLUMN usage_json TEXT;
CREATE INDEX task_run ON task(workflow_run_id, node_id);
CREATE INDEX event_project ON event(project_id, seq);
CREATE TABLE runtime_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
