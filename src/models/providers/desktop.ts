import type { CompletionRequest, CompletionResult, ModelClass, ModelProvider } from "../types.ts";
import { newId, now } from "../../util/ids.ts";

export interface DeskRequest {
  requestId: string;
  createdAt: string;
  projectId: string;
  taskId: string;
  node: string;
  role: string;
  kind: "work" | "review";
  attempt: number;
  schemaId: string;
  system: string;
  prompt: string;
  images: string[];
}
interface Pending { req: DeskRequest; resolve: (r: CompletionResult) => void; reject: (e: Error) => void }

/**
 * Work queue for chat mode. Survives a models.json reload; lost on daemon restart, where the
 * scheduler's recovery re-queues the task and a fresh request appears.
 */
class DeskQueue {
  private pending = new Map<string, Pending>();
  private waiters = new Set<() => void>();

  add(req: DeskRequest, signal: AbortSignal): Promise<CompletionResult> {
    return new Promise((resolve, reject) => {
      const onAbort = () => { this.pending.delete(req.requestId); reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason))); };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(req.requestId, {
        req,
        resolve: (r) => { signal.removeEventListener("abort", onAbort); resolve(r); },
        reject: (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
      });
      for (const w of this.waiters) w();
    });
  }

  list(projectId?: string): DeskRequest[] {
    return [...this.pending.values()].map((p) => p.req)
      .filter((r) => !projectId || r.projectId === projectId)
      .sort((a, b) => (a.kind === b.kind ? a.createdAt.localeCompare(b.createdAt) : a.kind === "review" ? -1 : 1));
  }

  /** Wait up to ms for a request to exist. */
  async next(projectId: string | undefined, ms: number): Promise<DeskRequest | undefined> {
    const first = this.list(projectId)[0];
    if (first || ms <= 0) return first;
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); this.waiters.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
    return this.list(projectId)[0];
  }

  /** Wait up to ms for the request a claimed task's executor creates. */
  async waitForTask(taskId: string, ms: number): Promise<DeskRequest | undefined> {
    const find = () => [...this.pending.values()].map((p) => p.req).find((r) => r.taskId === taskId);
    if (find() || ms <= 0) return find();
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); this.waiters.delete(done); resolve(); };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
    });
    return find();
  }
  byTask(taskId: string): DeskRequest | undefined { return [...this.pending.values()].map((p) => p.req).find((r) => r.taskId === taskId); }

  submit(requestId: string, text: string): DeskRequest {
    const p = this.pending.get(requestId);
    if (!p) throw new Error(`No open task request ${requestId}. It may have been answered, cancelled, or the runtime restarted; call beawers_claim_task to continue.`);
    this.pending.delete(requestId);
    p.resolve({ text, model: "user-agent", stopReason: "end_turn", usage: { inputTokens: Math.ceil((p.req.system.length + p.req.prompt.length) / 4), outputTokens: Math.ceil(text.length / 4) } });
    return p.req;
  }
}

export const deskQueue = new DeskQueue();

/**
 * The user's own agent (Claude Desktop, Claude Code, Codex, ChatGPT through MCP) does the work. Beawers calls no model:
 * the request waits until the agent claims the task with beawers_claim_task and answers with beawers_submit_task.
 * It runs on the user's own plan and tools; no API key, no backend spend.
 */
export class DesktopProvider implements ModelProvider {
  readonly id: string;
  readonly classes: ModelClass[] = ["fast", "reasoning", "coding", "vision", "writing"];
  readonly capabilities = { vision: true, tools: true, jsonSchema: false, maxContext: 200_000 };
  readonly humanPaced = true;

  constructor(cfg: { id?: string } = {}) { this.id = cfg.id ?? "agent"; }

  complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    const m = req.meta;
    return deskQueue.add({
      requestId: newId("req"), createdAt: now(), projectId: m.projectId ?? "", taskId: m.taskId ?? "", node: m.nodeId, role: m.role,
      kind: m.review ? "review" : "work", attempt: m.attempt, schemaId: m.schemaId, system: req.system, prompt: req.prompt, images: req.images ?? [],
    }, signal);
  }

  price() { return 0; }
}
