-- Migration 1: the schema exactly as written in the Beawers 2.0 spec (Workspace layout and SQLite schema → Tables).
CREATE TABLE schema_migration (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE project (
  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  description TEXT, workspace_path TEXT NOT NULL, stage TEXT NOT NULL,
  budget_usd REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  migrated_from TEXT                       -- e.g. '1.3.5:project-state.json'
);

CREATE TABLE agent (                       -- registry snapshot
  id TEXT NOT NULL, version TEXT NOT NULL, department TEXT NOT NULL,
  contract_json TEXT NOT NULL, contract_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (id, version)
);

CREATE TABLE workflow_run (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id),
  template TEXT NOT NULL, template_hash TEXT NOT NULL, graph_json TEXT NOT NULL,
  status TEXT NOT NULL, checkpoint_json TEXT, started_at TEXT, finished_at TEXT
);

CREATE TABLE task (
  id TEXT PRIMARY KEY, workflow_run_id TEXT NOT NULL REFERENCES workflow_run(id),
  project_id TEXT NOT NULL REFERENCES project(id), node_id TEXT NOT NULL,
  agent_id TEXT NOT NULL, contract_version TEXT NOT NULL,
  status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, concurrency_class TEXT NOT NULL,
  write_scope_json TEXT NOT NULL, worktree TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL, idempotent INTEGER NOT NULL,
  lease_owner TEXT, lease_expires_at TEXT, heartbeat_at TEXT,
  timeout_sec INTEGER NOT NULL, budget_usd REAL, spent_usd REAL NOT NULL DEFAULT 0,
  checkpoint TEXT, blocked_reason TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT
);
CREATE INDEX task_ready ON task(status, priority DESC) WHERE status IN ('queued','ready');

CREATE TABLE task_dependency (task_id TEXT REFERENCES task(id), depends_on TEXT REFERENCES task(id),
  PRIMARY KEY (task_id, depends_on));

CREATE TABLE write_lease (
  scope_glob TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES task(id),
  expires_at TEXT NOT NULL, PRIMARY KEY (project_id, scope_glob)
);

CREATE TABLE agent_run (                   -- one row per model or tool execution inside a task
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), attempt INTEGER NOT NULL,
  provider TEXT, model TEXT, role_prompt_hash TEXT, context_pack_hash TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
  status TEXT NOT NULL, error TEXT, started_at TEXT NOT NULL, finished_at TEXT
);

CREATE TABLE tool_call (                   -- proof that a tool actually ran
  id TEXT PRIMARY KEY, agent_run_id TEXT NOT NULL REFERENCES agent_run(id),
  tool TEXT NOT NULL, args_hash TEXT NOT NULL, result_hash TEXT, ok INTEGER NOT NULL,
  duration_ms INTEGER, at TEXT NOT NULL
);

CREATE TABLE artifact (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL, schema_id TEXT, relative_path TEXT NOT NULL, owner_role TEXT NOT NULL,
  UNIQUE (project_id, relative_path)
);
CREATE TABLE artifact_version (
  id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL REFERENCES artifact(id), version INTEGER NOT NULL,
  sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, produced_by_task TEXT REFERENCES task(id),
  status TEXT NOT NULL,                    -- draft | in_review | approved | superseded
  created_at TEXT NOT NULL, UNIQUE (artifact_id, version)
);
CREATE TABLE artifact_input (task_id TEXT REFERENCES task(id), artifact_version_id TEXT REFERENCES artifact_version(id),
  PRIMARY KEY (task_id, artifact_version_id));

CREATE TABLE claim (                       -- evidence ledger
  id TEXT PRIMARY KEY, artifact_version_id TEXT NOT NULL REFERENCES artifact_version(id),
  text TEXT NOT NULL, kind TEXT NOT NULL,  -- measured | public_source | estimate | hypothesis | assumption
  source_url TEXT, source_tool_call TEXT REFERENCES tool_call(id), confidence REAL
);

CREATE TABLE review (
  id TEXT PRIMARY KEY, artifact_version_id TEXT NOT NULL REFERENCES artifact_version(id),
  reviewer_role TEXT NOT NULL, reviewer_task TEXT REFERENCES task(id), independent INTEGER NOT NULL,
  rubric_id TEXT, score REAL, outcome TEXT NOT NULL, -- passed | failed | not_reviewable
  created_at TEXT NOT NULL
);
CREATE TABLE finding (
  id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES review(id),
  severity TEXT NOT NULL,                  -- critical | major | minor | note
  category TEXT NOT NULL, criterion TEXT, viewport TEXT, selector TEXT, bbox_json TEXT,
  screenshot_path TEXT, description TEXT NOT NULL, expected TEXT,
  assigned_role TEXT NOT NULL, status TEXT NOT NULL, resolved_by_version TEXT
);

CREATE TABLE gate_decision (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id), gate INTEGER NOT NULL,
  workflow_run_id TEXT, decision TEXT NOT NULL, feedback TEXT,
  approved_versions_json TEXT, decided_at TEXT NOT NULL, source TEXT NOT NULL -- 'owner' | 'migrated'
);

CREATE TABLE handoff (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, from_role TEXT NOT NULL, to_role TEXT NOT NULL,
  task_id TEXT, summary TEXT NOT NULL, artifacts_json TEXT, evidence_json TEXT,
  decisions_consumed_json TEXT, gaps_json TEXT, blockers_json TEXT, acceptance_status TEXT, created_at TEXT NOT NULL
);

CREATE TABLE cost_ledger (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT, agent_run_id TEXT,
  category TEXT NOT NULL,                  -- model | api | image | other
  provider TEXT, units REAL, unit TEXT, usd REAL NOT NULL, at TEXT NOT NULL
);

CREATE TABLE event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, project_id TEXT,
  task_id TEXT, type TEXT NOT NULL, payload_json TEXT NOT NULL, at TEXT NOT NULL
);

CREATE TABLE asset (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, relative_path TEXT NOT NULL, kind TEXT NOT NULL,
  provenance TEXT NOT NULL, license TEXT, generator TEXT, prompt_hash TEXT, sha256 TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE seo_crawl (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, start_url TEXT NOT NULL,
  config_json TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, pages INTEGER);
CREATE TABLE seo_page (crawl_id TEXT REFERENCES seo_crawl(id), url TEXT NOT NULL, status INTEGER,
  canonical TEXT, indexable INTEGER, title TEXT, meta_description TEXT, h1_count INTEGER,
  word_count INTEGER, rendered_diff_ratio REAL, facts_json TEXT, PRIMARY KEY (crawl_id, url));
CREATE TABLE seo_issue (id TEXT PRIMARY KEY, crawl_id TEXT REFERENCES seo_crawl(id), url TEXT,
  rule_id TEXT NOT NULL, severity TEXT NOT NULL, evidence_json TEXT NOT NULL, status TEXT NOT NULL);
CREATE TABLE search_metric (project_id TEXT, source TEXT NOT NULL, date TEXT NOT NULL,
  page TEXT, query TEXT, clicks INTEGER, impressions INTEGER, ctr REAL, position REAL,
  PRIMARY KEY (project_id, source, date, page, query));

CREATE TABLE competitor_signal (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, competitor TEXT NOT NULL,
  signal TEXT NOT NULL, source_url TEXT, observed_at TEXT NOT NULL);
CREATE TABLE growth_observation (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, metric TEXT,
  observation TEXT NOT NULL, evidence_json TEXT, kind TEXT NOT NULL, observed_at TEXT NOT NULL);

CREATE VIRTUAL TABLE memory_fts USING fts5(
  project_id UNINDEXED, artifact_version_id UNINDEXED, path UNINDEXED, heading, body,
  tokenize = 'porter unicode61'
);
