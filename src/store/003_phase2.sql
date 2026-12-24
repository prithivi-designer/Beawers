-- Migration 3 (Phase 2): the option the owner picked at a gate, and render manifests per artifact version.
ALTER TABLE gate_decision ADD COLUMN choice TEXT;
CREATE TABLE render (
  id TEXT PRIMARY KEY, artifact_version_id TEXT NOT NULL REFERENCES artifact_version(id),
  manifest_path TEXT NOT NULL, blocking INTEGER NOT NULL, findings INTEGER NOT NULL, created_at TEXT NOT NULL
);
ALTER TABLE review ADD COLUMN scorecard_json TEXT;
