-- Migration 5: pull model. The user's own agent claims tasks; the runtime records who, with which tools, and what evidence it produced.
ALTER TABLE task ADD COLUMN claimed_by TEXT;
ALTER TABLE task ADD COLUMN claimed_at TEXT;
ALTER TABLE task ADD COLUMN client_tools_json TEXT;
ALTER TABLE task ADD COLUMN last_agent_at TEXT;
-- Proof that a tool really ran for a task: page captures, saved logos, images, generated assets.
CREATE TABLE task_evidence (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), kind TEXT NOT NULL,
  ref TEXT, detail TEXT, at TEXT NOT NULL
);
CREATE INDEX task_evidence_task ON task_evidence(task_id, kind);
