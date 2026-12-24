import fs from "node:fs";
import path from "node:path";
import { type Store, json } from "./store/db.ts";
import { newId, now } from "./util/ids.ts";

export interface EngineEvent {
  seq: number; id: string; projectId: string | null; taskId: string | null;
  type: string; payload: any; at: string;
}
type Listener = (e: EngineEvent) => void;

/** Durable event log: the `event` table (replayable by seq) plus a daily JSONL file. */
export class EventLog {
  private listeners = new Set<Listener>();
  private store: Store;
  private logDir: string;
  constructor(store: Store, logDir: string) {
    this.store = store;
    this.logDir = logDir;
    fs.mkdirSync(logDir, { recursive: true });
  }

  emit(type: string, payload: Record<string, unknown>, projectId: string | null = null, taskId: string | null = null): EngineEvent {
    const id = newId("evt"), at = now();
    const r = this.store.run(
      "INSERT INTO event (id, project_id, task_id, type, payload_json, at) VALUES (?, ?, ?, ?, ?, ?)",
      id, projectId, taskId, type, json(payload), at,
    );
    const e: EngineEvent = { seq: Number(r.lastInsertRowid), id, projectId, taskId, type, payload, at };
    fs.appendFileSync(path.join(this.logDir, `events-${at.slice(0, 10)}.jsonl`), JSON.stringify(e) + "\n");
    for (const l of this.listeners) { try { l(e); } catch {} }
    return e;
  }

  since(seq: number, projectId?: string, limit = 500): EngineEvent[] {
    const rows = projectId
      ? this.store.all("SELECT * FROM event WHERE seq > ? AND project_id = ? ORDER BY seq LIMIT ?", seq, projectId, limit)
      : this.store.all("SELECT * FROM event WHERE seq > ? ORDER BY seq LIMIT ?", seq, limit);
    return rows.map((r) => ({ seq: r.seq, id: r.id, projectId: r.project_id, taskId: r.task_id, type: r.type, payload: JSON.parse(r.payload_json), at: r.at }));
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
}
