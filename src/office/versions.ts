import fs from "node:fs";
import path from "node:path";
import type { Store } from "../store/db.ts";
import { json, parse } from "../store/db.ts";
import { newId, now } from "../util/ids.ts";
import { promoteAndRegister, readVersion, stagingDir, workspaceOf } from "../workspace.ts";
import { rendersOf } from "../workers/executor.ts";

export interface TriedVersion {
  version: number; score: number; reviewer: string; stage: "qa" | "review"; critical: boolean;
  files: { path: string; versionId: string }[]; findings: { severity: string; description: string; expected: string | null }[];
}

/**
 * Every version of a task's work that was reviewed, best first. A page that got past Visual QA beats one that did not,
 * then one without a critical finding, then the higher score. The latest review of a version counts.
 */
export function triedVersions(store: Store, taskId: string): TriedVersion[] {
  const byVersion = new Map<string, TriedVersion>();
  for (const rt of store.all("SELECT id, node_id FROM task WHERE reviews_task = ? ORDER BY finished_at", taskId)) {
    const rows = store.all(`SELECT r.id, r.score, r.reviewer_role, v.id AS vid, v.version, a.relative_path FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id
      JOIN artifact a ON a.id = v.artifact_id WHERE r.reviewer_task = ? ORDER BY r.rowid`, rt.id);
    if (!rows.length) continue;
    const findings = store.all(`SELECT severity, description, expected FROM finding WHERE review_id IN (${rows.map(() => "?").join(",")}) AND severity <> 'note'`, ...rows.map((r) => r.id)) as any[];
    byVersion.set(rows[0].vid, {
      version: rows[0].version, score: rows[0].score, reviewer: rows[0].reviewer_role, stage: String(rt.node_id).endsWith("#qa") ? "qa" : "review",
      critical: findings.some((f) => f.severity === "critical"), files: rows.map((r) => ({ path: r.relative_path, versionId: r.vid })), findings,
    });
  }
  const rank = (v: TriedVersion) => [v.stage === "review" ? 1 : 0, v.critical ? 0 : 1, v.score, v.version];
  return [...byVersion.values()].sort((a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; });
}

/** Screenshots of a version for the owner to look at. */
export function versionPictures(store: Store, v: TriedVersion): string[] {
  const page = v.files.find((f) => f.path.endsWith(".html"));
  const r = page && rendersOf(store, page.versionId);
  return r ? r.manifest.screenshots.filter((s) => (s.kind === "full" && s.viewport === "desktop") || (s.kind === "fold" && s.viewport === "mobile")).map((s) => path.join(r.dir, path.basename(s.file))) : [];
}

/**
 * The owner takes a version as it is. If it is not the newest one, it is registered again as the newest, so the file in
 * the project folder and everything later in the workflow use the version the owner chose.
 */
export function acceptVersion(store: Store, task: any, v: TriedVersion) {
  const ws = workspaceOf(store, task.project_id);
  const staging = stagingDir(ws, newId("acc"), 1);
  const staged = new Map<string, string>(), kinds = new Map<string, { kind: string; schemaId: string }>();
  for (const f of v.files) {
    const file = path.join(staging, f.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, readVersion(store, f.versionId).content);
    staged.set(f.path, file);
    const a = store.get("SELECT a.kind, a.schema_id FROM artifact a JOIN artifact_version x ON x.artifact_id = a.id WHERE x.id = ?", f.versionId)!;
    kinds.set(f.path, { kind: a.kind, schemaId: a.schema_id });
  }
  return store.tx(() => {
    const current = parse<any[]>(task.output_versions_json, []);
    const isNewest = v.files.every((f) => current.some((c) => c.versionId === f.versionId));
    const versions = isNewest ? current : promoteAndRegister(store, { projectId: task.project_id, taskId: task.id, ownerRole: task.agent_id, staged, kinds, status: "approved", claims: new Map() });
    for (const n of versions) {
      store.run("UPDATE artifact_version SET status = 'superseded' WHERE artifact_id = (SELECT artifact_id FROM artifact_version WHERE id = ?) AND id <> ? AND status IN ('approved','in_review')", n.versionId, n.versionId);
      store.run("UPDATE artifact_version SET status = 'approved' WHERE id = ?", n.versionId);
      const old = v.files.find((f) => f.path === n.path)!;
      const r = isNewest ? null : store.get("SELECT manifest_path, blocking, findings FROM render WHERE artifact_version_id = ?", old.versionId);
      if (r) store.run("INSERT INTO render (id, artifact_version_id, manifest_path, blocking, findings, created_at) VALUES (?, ?, ?, ?, ?, ?)", newId("rnd"), n.versionId, r.manifest_path, r.blocking, r.findings, now());
    }
    store.run("UPDATE task SET status = 'approved', owner_accepted = 1, output_versions_json = ?, feedback_json = NULL, blocked_reason = NULL, finished_at = ? WHERE id = ?", json(versions), now(), task.id);
    return versions;
  });
}
