import fs from "node:fs";
import path from "node:path";
import { type Store, json } from "./store/db.ts";
import { newId, now, sha256 } from "./util/ids.ts";
import { inScope } from "./util/scope.ts";

export const WORKSPACE_DIRS = ["decisions", "research", "strategy", "brand", "design", "content", "seo", "frontend", "qa", "reports", "assets"];
const INTERNAL = ".beawers"; // staging and version copies inside each workspace

export function workspaceOf(store: Store, projectId: string): string {
  const p = store.get("SELECT workspace_path FROM project WHERE id = ?", projectId);
  if (!p) throw new Error(`Unknown project ${projectId}`);
  return p.workspace_path;
}

export function stagingDir(ws: string, taskId: string, attempt: number) {
  return path.join(ws, INTERNAL, "staging", `${taskId}-${attempt}`);
}

/**
 * The write guard. A worker gets one of these instead of filesystem access: every write is checked
 * against the task's leased write scope and lands in a staging folder. Only the runtime promotes it.
 */
export class WriteGuard {
  readonly written = new Map<string, string>(); // rel path → staged file
  private staging: string;
  private scopes: string[];
  constructor(staging: string, scopes: string[]) {
    this.staging = staging;
    this.scopes = scopes;
}

  write(rel: string, content: string) {
    const norm = path.posix.normalize(rel.replace(/\\/g, "/"));
    if (!inScope(norm, this.scopes)) throw new Error(`Write refused: ${rel} is outside the task's write scope (${this.scopes.join(", ") || "none"})`);
    const file = path.join(this.staging, norm);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    this.written.set(norm, file);
  }
}

/**
 * Promote staged files into the workspace and register each as a new artifact version.
 * Runs inside the caller's transaction for the DB part; file moves happen first so a crash
 * leaves either the old state or an unregistered file that the next registration overwrites.
 */
export function promoteAndRegister(store: Store, opts: {
  projectId: string; taskId: string; ownerRole: string; staged: Map<string, string>;
  kinds: Map<string, { kind: string; schemaId: string }>; status: "in_review" | "approved"; claims: Map<string, any[]>;
}): { path: string; versionId: string; version: number; sha256: string }[] {
  const ws = workspaceOf(store, opts.projectId);
  const out: { path: string; versionId: string; version: number; sha256: string }[] = [];
  for (const [rel, file] of opts.staged) {
    const data = fs.readFileSync(file);
    const digest = sha256(data);
    const meta = opts.kinds.get(rel)!;
    let art = store.get("SELECT * FROM artifact WHERE project_id = ? AND relative_path = ?", opts.projectId, rel);
    if (art && art.owner_role !== opts.ownerRole) throw new Error(`Ownership conflict: ${rel} belongs to ${art.owner_role}, not ${opts.ownerRole}`);
    if (!art) {
      const id = newId("art");
      store.run("INSERT INTO artifact (id, project_id, kind, schema_id, relative_path, owner_role) VALUES (?, ?, ?, ?, ?, ?)", id, opts.projectId, meta.kind, meta.schemaId, rel, opts.ownerRole);
      art = { id };
    }
    const version = (store.get("SELECT MAX(version) AS v FROM artifact_version WHERE artifact_id = ?", art.id)?.v ?? 0) + 1;
    const target = path.join(ws, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const keep = path.join(ws, INTERNAL, "versions", `${rel}@v${version}`);
    fs.mkdirSync(path.dirname(keep), { recursive: true });
    fs.copyFileSync(file, keep);
    fs.renameSync(file, target);
    const versionId = newId("ver");
    store.run("INSERT INTO artifact_version (id, artifact_id, version, sha256, size_bytes, produced_by_task, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      versionId, art.id, version, digest, data.length, opts.taskId, opts.status, now());
    for (const c of opts.claims.get(rel) ?? []) {
      store.run("INSERT INTO claim (id, artifact_version_id, text, kind, source_url, confidence) VALUES (?, ?, ?, ?, ?, ?)",
        newId("clm"), versionId, c.text, c.kind, c.source_url ?? null, c.confidence ?? null);
    }
    indexForSearch(store, opts.projectId, versionId, rel, data.toString("utf8"));
    out.push({ path: rel, versionId, version, sha256: digest });
  }
  return out;
}

function indexForSearch(store: Store, projectId: string, versionId: string, rel: string, body: string) {
  store.run("INSERT INTO memory_fts (project_id, artifact_version_id, path, heading, body) VALUES (?, ?, ?, ?, ?)", projectId, versionId, rel, path.basename(rel), body);
}

/** Read the bytes of an artifact version and verify its checksum. */
export function readVersion(store: Store, versionId: string): { path: string; content: string } {
  const v = store.get(`SELECT v.*, a.relative_path, a.project_id FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE v.id = ?`, versionId);
  if (!v) throw new Error(`Unknown artifact version ${versionId}`);
  const ws = workspaceOf(store, v.project_id);
  const keep = path.join(ws, INTERNAL, "versions", `${v.relative_path}@v${v.version}`);
  const data = fs.readFileSync(fs.existsSync(keep) ? keep : path.join(ws, v.relative_path));
  if (sha256(data) !== v.sha256) throw new Error(`Checksum mismatch for ${v.relative_path} v${v.version}`);
  return { path: v.relative_path, content: data.toString("utf8") };
}

/** Human-readable snapshot, regenerated from SQLite. Never read back by the runtime. */
export function writeProjectSnapshot(store: Store, projectId: string) {
  const p = store.get("SELECT * FROM project WHERE id = ?", projectId);
  if (!p) return;
  const runs = store.all("SELECT id, template, status, started_at, finished_at FROM workflow_run WHERE project_id = ? ORDER BY started_at", projectId);
  const tasks = store.all("SELECT node_id, agent_id, kind, status, attempt, blocked_reason FROM task WHERE project_id = ? ORDER BY created_at", projectId);
  const artifacts = store.all(`SELECT a.relative_path AS path, a.owner_role, v.version, v.status, v.sha256 FROM artifact a
    JOIN artifact_version v ON v.artifact_id = a.id AND v.version = (SELECT MAX(version) FROM artifact_version WHERE artifact_id = a.id) WHERE a.project_id = ?`, projectId);
  const gates = store.all("SELECT gate, decision, feedback, decided_at, source FROM gate_decision WHERE project_id = ? ORDER BY decided_at", projectId);
  const spend = store.get("SELECT COALESCE(SUM(usd), 0) AS usd FROM cost_ledger WHERE project_id = ?", projectId)?.usd ?? 0;
  const snap = { note: "Generated from ~/.beawers/database/beawers.sqlite. Edits here are overwritten.", generatedAt: now(), project: p, runs, tasks, artifacts, gates, spendUsd: spend };
  fs.writeFileSync(path.join(p.workspace_path, "project.json"), JSON.stringify(snap, null, 2));
}

export { json };
