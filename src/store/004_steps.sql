-- Migration 4: step-by-step work. One row per finished (or started) handbook step of a task.
-- feedback_hash ties a step to the feedback the task had when it ran: a revision has new feedback, so its
-- steps start over, while a restart after a crash keeps the same feedback and resumes where it stopped.
CREATE TABLE task_step (
  task_id TEXT NOT NULL REFERENCES task(id), step_id TEXT NOT NULL, feedback_hash TEXT NOT NULL,
  step_index INTEGER NOT NULL, output TEXT, started_at TEXT NOT NULL, done_at TEXT,
  PRIMARY KEY (task_id, step_id, feedback_hash)
);
CREATE INDEX task_step_task ON task_step(task_id);
