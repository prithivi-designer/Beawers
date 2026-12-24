import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isCloudSynced } from "../paths.ts";
import { now } from "../util/ids.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = ["001_spec_schema.sql", "002_runtime_extensions.sql", "003_phase2.sql", "004_steps.sql", "005_pull.sql", "006_fix_limits.sql"];

export type Row = Record<string, any>;

/**
 * The single SQLite writer. Only beawersd holds an instance; workers never see it.
 */
export class Store {
  readonly db: DatabaseSync;
  private depth = 0;

  constructor(file: string) {
    if (isCloudSynced(file)) {
      throw new Error(`Refusing to open the database in a cloud-synced folder: ${file}. Move BEAWERS_HOME to a local disk.`);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  private migrate() {
    const has = this.get("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migration'");
    const applied = new Set<number>(has ? this.all("SELECT version FROM schema_migration").map((r) => r.version) : []);
    MIGRATIONS.forEach((file, i) => {
      const version = i + 1;
      if (applied.has(version)) return;
      const sql = fs.readFileSync(path.join(HERE, file), "utf8");
      this.tx(() => {
        this.db.exec(sql);
        this.run("INSERT INTO schema_migration (version, applied_at) VALUES (?, ?)", version, now());
      });
    });
  }

  get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  /** Nested calls join the outer transaction. BEGIN IMMEDIATE takes the write lock up front. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try { return fn(); } finally { this.depth--; }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.depth = 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth = 0;
    }
  }

  meta(key: string): string | undefined {
    return this.get("SELECT value FROM runtime_meta WHERE key = ?", key)?.value;
  }
  setMeta(key: string, value: string) {
    this.run("INSERT INTO runtime_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  /** Nightly backup with VACUUM INTO; keeps the newest 14. */
  backup(dir: string, keep = 14): string {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `beawers-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
    this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite")).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f));
    this.setMeta("last_backup_at", now());
    return target;
  }

  close() { this.db.close(); }
}

export const json = (v: unknown) => JSON.stringify(v ?? null);
export const parse = <T = any>(s: string | null | undefined, fallback: T): T => (s ? (JSON.parse(s) as T) : fallback);
