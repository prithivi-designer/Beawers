import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Store, json, parse } from "../store/db.ts";
import type { EventLog } from "../events.ts";
import type { Registry } from "../registry/registry.ts";
import type { Node } from "../engine/types.ts";
import { Executor, type ReviewResult, type WorkResult } from "../workers/executor.ts";
import { promoteAndRegister, stagingDir, workspaceOf } from "../workspace.ts";
import { newId, now, sha256 } from "../util/ids.ts";
import { anyOverlap } from "../util/scope.ts";
import { BudgetExceeded, type ModelRouter } from "../models/router.ts";
import { OwnerQuestion } from "../models/types.ts";
import { deskQueue, type DeskRequest } from "../models/providers/desktop.ts";

export interface SchedulerConfig {
  limits: Record<string, number | string>;
  projectMaxRunning: number;
  heartbeatSec: number;
  missedHeartbeats: number;
  backoffSec: number[];
  budgetWarnAt: number;
  /** Chat mode: accept reviews done in the same Claude Desktop session at gates, and say so to the owner. */
  allowSameChatReviews?: boolean;
  /** How many times a review may send a task back before the owner is shown the best version and decides. */
  maxFixes?: number;
  /** Refuse a review of a designed page from the session that made it. */
  designReviewNeedsSeparateSession?: boolean;
  /** A claimed task whose agent has been silent this long goes back to the queue. */
  agentIdleMinutes?: number;
}

export function loadSchedulerConfig(companyDir: string): SchedulerConfig {
  const cfg = JSON.parse(fs.readFileSync(path.join(companyDir, "scheduler.json"), "utf8"));
  const scale = Number(process.env.BEAWERS_BACKOFF_SCALE ?? 1);
  return { ...cfg, backoffSec: cfg.backoffSec.map((s: number) => s * scale) };
}

const ACTIVE = ["leased", "running"];

/** The round of steps a task is in. Before migration 6 this was a hash of its feedback. */
export const stepKey = (t: any): string => t.step_key ?? sha256(t.feedback_json ?? "").slice(0, 12);

/**
 * Durable SQLite-backed scheduler: promote → admit → lease → run → validate → route.
 * The DB is the checkpoint; this object only holds in-flight AbortControllers.
 */
export class Scheduler {
  readonly instance = newId("inst");
  private inflight = new Map<string, { abort: AbortController; heartbeat: NodeJS.Timeout }>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private executor: Executor;
  onChange: (projectId: string) => void = () => {};
  /** Max concurrent running per class, observed. Used by tests and the benchmark. */
  readonly peak = new Map<string, number>();

  private store: Store;
  private events: EventLog;
  private registry: Registry;
  private cfg: SchedulerConfig;
  private nodeOf: (task: any) => Node;
  private router: ModelRouter;
  constructor(store: Store, events: EventLog, registry: Registry, router: ModelRouter, cfg: SchedulerConfig, nodeOf: (task: any) => Node) {
    this.router = router;
    this.store = store;
    this.events = events;
    this.registry = registry;
    this.cfg = cfg;
    this.nodeOf = nodeOf;
    this.executor = new Executor(store, registry, router);
  }

  limit(cls: string): number {
    const v = this.cfg.limits[cls];
    if (v === "cores-2") return Math.max(1, os.cpus().length - 2);
    return typeof v === "number" ? v : 1;
  }

  start(intervalMs = 200) {
    this.timer = setInterval(() => this.tick(), intervalMs);
    this.tick();
  }

  private running = new Set<Promise<void>>();
  private stopped = false;
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const [, f] of this.inflight) { f.abort.abort(new Error("runtime shutting down")); clearInterval(f.heartbeat); }
    await Promise.allSettled([...this.running]);
  }

  /** Startup recovery: work left leased/running by a dead runtime goes back to the queue (or fails if not idempotent). */
  recover() {
    this.store.tx(() => {
      const stale = this.store.all(`SELECT * FROM task WHERE status IN ('leased','running')`);
      for (const t of stale) {
        if (t.idempotent) {
          this.store.run("UPDATE task SET status = 'queued', attempt = attempt + 1, lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL, claimed_by = NULL WHERE id = ?", t.id);
          this.events.emit("task.recovered", { node: t.node_id, kind: t.kind, from: t.status }, t.project_id, t.id);
        } else {
          this.store.run("UPDATE task SET status = 'failed', blocked_reason = 'runtime stopped while running; not idempotent' WHERE id = ?", t.id);
          this.events.emit("task.failed", { node: t.node_id, reason: "interrupted, not idempotent" }, t.project_id, t.id);
        }
        try { fs.rmSync(stagingDir(workspaceOf(this.store, t.project_id), t.id, t.attempt), { recursive: true, force: true }); } catch {}
      }
      this.store.run("UPDATE agent_run SET status = 'abandoned', finished_at = ? WHERE status = 'running'", now());
      this.store.run("DELETE FROM write_lease");
    });
  }

  tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      this.expireLeases();
      this.expireIdleAgents();
      this.promote();
      this.admit();
    } catch (e) {
      this.events.emit("runtime.error", { where: "scheduler.tick", error: String((e as Error).stack ?? e) });
    } finally {
      this.ticking = false;
    }
  }

  private expireLeases() {
    const cutoff = new Date(Date.now() - this.cfg.heartbeatSec * this.cfg.missedHeartbeats * 1000).toISOString();
    for (const t of this.store.all(`SELECT * FROM task WHERE status IN ('leased','running') AND heartbeat_at < ?`, cutoff)) {
      if (this.inflight.has(t.id)) continue;
      this.store.tx(() => {
        this.store.run("DELETE FROM write_lease WHERE task_id = ?", t.id);
        this.store.run("UPDATE task SET status = ?, lease_owner = NULL WHERE id = ?", t.idempotent ? "queued" : "failed", t.id);
      });
      this.events.emit("task.lease_expired", { node: t.node_id }, t.project_id, t.id);
    }
  }

  /** Who checks this node's output: the node's own choice, else its contract's checker. */
  private checkerOf(t: any): string {
    const node: any = this.nodeOf(t);
    return node?.checker ?? this.registry.get(t.agent_id).contract.checkerRole;
  }
  private preReviewOf(t: any): string | undefined {
    const node: any = this.nodeOf(t);
    return node?.preReview === "none" ? undefined : this.registry.get(t.agent_id).contract.preReviewRole;
  }

  /** Staffing, afterwards: a task whose output was approved may change the plan (the Orchestrator's brief skips optional stages). */
  onApproved: (task: any) => void = () => {};

  private depsSatisfied(taskId: string): boolean {
    const r = this.store.get(`SELECT COUNT(*) AS n FROM task_dependency d JOIN task t ON t.id = d.depends_on
      WHERE d.task_id = ? AND t.status NOT IN ('approved','completed','skipped')`, taskId);
    return (r?.n ?? 1) === 0;
  }

  private promote() {
    const queued = this.store.all(`SELECT t.* FROM task t JOIN workflow_run w ON w.id = t.workflow_run_id
      WHERE t.status = 'queued' AND w.status IN ('running','awaiting_gate')`);
    for (const t of queued) {
      if (t.next_attempt_at && t.next_attempt_at > now()) continue;
      if (!this.depsSatisfied(t.id)) continue;
      if (t.kind === "gate") { this.openGate(t); continue; }
      this.store.run("UPDATE task SET status = 'ready' WHERE id = ? AND status = 'queued'", t.id);
    }
  }

  /** A gate is ready only when every presented node passed an independent review in this iteration. */
  private openGate(t: any) {
    const node = this.nodeOf(t) as Extract<Node, { kind: "gate" }>;
    const missing: string[] = [];
    const sameChat: string[] = [];
    for (const nid of node.presents) {
      const pt = this.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", t.workflow_run_id, nid);
      if (!pt) { missing.push(`${nid}: no task`); continue; }
      if (pt.status === "skipped") continue; // the Orchestrator left this stage out, with a reason
      const checker = this.checkerOf(pt);
      if (checker === "owner" || pt.owner_accepted) continue; // the owner reviews it at this gate, or already took it as it is
      for (const v of parse<any[]>(pt.output_versions_json, [])) {
        if (v.path.endsWith(".json") && parse<any[]>(pt.output_versions_json, []).some((x) => x.path.endsWith(".html"))) continue; // sidecar of a reviewed page
        const ok = this.store.get("SELECT 1 FROM review WHERE artifact_version_id = ? AND reviewer_role = ? AND independent = 1 AND outcome = 'passed'", v.versionId, checker);
        if (ok) continue;
        const chat = this.cfg.allowSameChatReviews && this.store.get("SELECT 1 FROM review WHERE artifact_version_id = ? AND reviewer_role = ? AND outcome = 'passed' AND rubric_id LIKE '%:same-chat'", v.versionId, checker);
        if (chat) sameChat.push(nid);
        else missing.push(`${nid}: ${v.path} v${v.version} has no passing independent review`);
      }
    }
    if (missing.length) {
      this.store.run("UPDATE task SET status = 'blocked', blocked_reason = ? WHERE id = ?", `gate cannot open: ${missing.join("; ")}`, t.id);
      this.events.emit("gate.refused", { gate: node.gate, missing }, t.project_id, t.id);
      return;
    }
    this.store.tx(() => {
      const note = sameChat.length ? ` (reviews of ${sameChat.join(", ")} were done in the same Claude Desktop chat, not independently)` : "";
      this.store.run("UPDATE task SET status = 'blocked', blocked_reason = ? WHERE id = ?", `awaiting owner decision at Gate ${node.gate}${note}`, t.id);
      this.store.run("UPDATE workflow_run SET status = 'awaiting_gate' WHERE id = ?", t.workflow_run_id);
    });
    this.events.emit("gate.ready", { gate: node.gate, runId: t.workflow_run_id, presents: node.presents, sameChatReviews: sameChat }, t.project_id, t.id);
    this.onChange(t.project_id);
  }

  private count(sql: string, ...p: any[]): number { return this.store.get(sql, ...p)?.n ?? 0; }

  private admit() {
    const ready = this.store.all(`SELECT t.* FROM task t JOIN workflow_run w ON w.id = t.workflow_run_id
      WHERE t.status = 'ready' AND w.status IN ('running','awaiting_gate') ORDER BY t.priority DESC, t.created_at`);
    for (const t of ready) {
      if (this.isPull(t)) continue; // the user's own agent starts it by claiming it
      if (this.count(`SELECT COUNT(*) AS n FROM task WHERE concurrency_class = ? AND status IN ('leased','running')`, t.concurrency_class) >= this.limit(t.concurrency_class)) continue;
      if (this.count(`SELECT COUNT(*) AS n FROM task WHERE project_id = ? AND status IN ('leased','running')`, t.project_id) >= this.cfg.projectMaxRunning) continue;
      if (!this.budgetAllows(t)) continue;
      if (!this.lease(t)) continue;
      const p = this.dispatch(t.id).finally(() => this.running.delete(p));
      this.running.add(p);
    }
  }

  /** Pull tasks wait for an agent to claim them; the runtime never starts a model for them. */
  isPull(t: any): boolean {
    return this.router.isHumanPaced(this.registry.get(t.agent_id).contract.modelClass);
  }

  private canStart(t: any): boolean {
    return this.count(`SELECT COUNT(*) AS n FROM task WHERE concurrency_class = ? AND status IN ('leased','running')`, t.concurrency_class) < this.limit(t.concurrency_class)
      && this.count(`SELECT COUNT(*) AS n FROM task WHERE project_id = ? AND status IN ('leased','running')`, t.project_id) < this.cfg.projectMaxRunning
      && this.budgetAllows(t);
  }

  /**
   * An agent claims one ready task: it gets a lease and the task's brief. The agent's session id and the tools it
   * reports are recorded; a review claimed by the session that made the work is flagged as not independent.
   */
  async claim(o: { session: string; tools?: string[]; taskId?: string; project?: string; role?: string; kind?: "work" | "review"; independentOnly?: boolean }):
    Promise<{ task: any; request: DeskRequest; sameSession: boolean } | { none: true; reason: string }> {
    const rows = this.store.all(`SELECT t.* FROM task t JOIN workflow_run w ON w.id = t.workflow_run_id JOIN project p ON p.id = t.project_id
      WHERE t.status = 'ready' AND w.status IN ('running','awaiting_gate') ${o.taskId ? "AND t.id = ?" : ""} ${o.project ? "AND (p.slug = ? OR p.id = ?)" : ""}
      ORDER BY CASE t.kind WHEN 'review' THEN 0 ELSE 1 END, t.priority DESC, t.created_at`,
      ...(o.taskId ? [o.taskId] : []), ...(o.project ? [o.project, o.project] : []));
    const sameSessionOf = (t: any) => {
      if (t.kind !== "review") return false;
      const target = this.store.get("SELECT claimed_by FROM task WHERE id = ?", t.reviews_task);
      return !!target?.claimed_by && target.claimed_by === o.session;
    };
    const cands = rows.filter((t) => this.isPull(t) && (!o.role || t.agent_id === o.role) && (!o.kind || t.kind === o.kind));
    // Prefer tasks this session can do independently; a self-review is offered last, and not at all if independentOnly.
    cands.sort((a, b) => Number(sameSessionOf(a)) - Number(sameSessionOf(b)));
    let blocked = 0, ownDesign = 0;
    for (const t of cands) {
      const same = sameSessionOf(t);
      if (same && this.isDesignReview(t)) { ownDesign++; continue; }
      if (same && o.independentOnly) { blocked++; continue; }
      if (!this.canStart(t) || !this.lease(t)) { blocked++; continue; }
      this.store.run("UPDATE task SET claimed_by = ?, claimed_at = ?, client_tools_json = ?, last_agent_at = ? WHERE id = ?", o.session, now(), json(o.tools ?? []), now(), t.id);
      this.events.emit("task.claimed", { node: t.node_id, role: t.agent_id, kind: t.kind, session: o.session, selfReview: same }, t.project_id, t.id);
      const p = this.dispatch(t.id).finally(() => this.running.delete(p));
      this.running.add(p);
      const request = await deskQueue.waitForTask(t.id, 20_000);
      if (!request) {
        const now_ = this.store.get("SELECT status, blocked_reason FROM task WHERE id = ?", t.id);
        return { none: true, reason: `The task could not be prepared (${now_?.status}${now_?.blocked_reason ? `: ${now_.blocked_reason}` : ""}).` };
      }
      return { task: this.store.get("SELECT * FROM task WHERE id = ?", t.id), request, sameSession: same };
    }
    if (ownDesign) return { none: true, reason: "The page you built is waiting for its design review, and you cannot review your own page. Start a separate reviewer: a Claude Code subagent, or a new chat that passes its own session name to beawers_claim_task." };
    return { none: true, reason: cands.length ? (blocked ? "Tasks exist but cannot start yet (limits, a busy folder, or only reviews of your own work)." : "No task is ready.") : "No task is ready for you." };
  }

  /** A Visual QA or Design Critic review of a page (work scored on a design rubric). */
  private isDesignReview(t: any): boolean {
    if (!this.cfg.designReviewNeedsSeparateSession || t.kind !== "review") return false;
    const target = this.store.get("SELECT agent_id, output_versions_json FROM task WHERE id = ?", t.reviews_task);
    return !!target && this.registry.get(target.agent_id).contract.reviewSchema.startsWith("design-") && parse<any[]>(target.output_versions_json, []).some((v) => v.path.endsWith(".html"));
  }

  release(taskId: string, reason = "released by the agent") {
    if (!this.inflight.has(taskId)) throw new Error("That task is not claimed");
    this.inflight.get(taskId)!.abort.abort(new Error(`released: ${reason}`));
  }

  private expireIdleAgents() {
    const mins = this.cfg.agentIdleMinutes ?? 45;
    const cutoff = new Date(Date.now() - mins * 60_000).toISOString();
    for (const t of this.store.all("SELECT id FROM task WHERE status = 'running' AND claimed_by IS NOT NULL AND last_agent_at < ?", cutoff)) {
      if (this.inflight.has(t.id)) this.release(t.id, `no activity for ${mins} minutes`);
    }
  }

  private budgetAllows(t: any): boolean {
    const p = this.store.get("SELECT budget_usd FROM project WHERE id = ?", t.project_id);
    if (p?.budget_usd == null) return true;
    const spent = this.count("SELECT COALESCE(SUM(usd),0) AS n FROM cost_ledger WHERE project_id = ?", t.project_id);
    if (spent >= p.budget_usd) {
      if (!this.store.get("SELECT 1 FROM event WHERE project_id = ? AND type = 'budget.exhausted' AND seq > COALESCE((SELECT MAX(seq) FROM event WHERE project_id = ? AND type = 'budget.raised'), 0)", t.project_id, t.project_id)) {
        this.events.emit("budget.exhausted", { budgetUsd: p.budget_usd, spentUsd: spent, message: "New model tasks wait until the owner raises the budget or stops the workflow." }, t.project_id);
      }
      return false;
    }
    if (spent >= p.budget_usd * this.cfg.budgetWarnAt && !this.store.get("SELECT 1 FROM event WHERE project_id = ? AND type = 'budget.warning' AND seq > COALESCE((SELECT MAX(seq) FROM event WHERE project_id = ? AND type = 'budget.raised'), 0)", t.project_id, t.project_id)) {
      this.events.emit("budget.warning", { budgetUsd: p.budget_usd, spentUsd: spent, notify: "project-director", message: `Spend has reached ${Math.round((spent / p.budget_usd) * 100)}% of the budget.` }, t.project_id);
    }
    return true;
  }

  /** Exclusive write-scope lease, taken in one transaction. Overlap is checked by path prefix. */
  private lease(t: any): boolean {
    const scopes = parse<string[]>(t.write_scope_json, []);
    return this.store.tx(() => {
      const held = this.store.all("SELECT scope_glob, task_id FROM write_lease WHERE project_id = ? AND expires_at > ?", t.project_id, now());
      if (anyOverlap(scopes, held.map((h) => h.scope_glob))) return false;
      const exp = new Date(Date.now() + this.cfg.heartbeatSec * this.cfg.missedHeartbeats * 1000).toISOString();
      this.store.run("DELETE FROM write_lease WHERE project_id = ? AND expires_at <= ?", t.project_id, now());
      for (const s of scopes) this.store.run("INSERT INTO write_lease (scope_glob, project_id, task_id, expires_at) VALUES (?, ?, ?, ?)", s, t.project_id, t.id, exp);
      const r = this.store.run("UPDATE task SET status = 'leased', lease_owner = ?, lease_expires_at = ?, heartbeat_at = ? WHERE id = ? AND status = 'ready'", this.instance, exp, now(), t.id);
      return Number(r.changes) === 1;
    });
  }

  private async dispatch(taskId: string) {
    const t = this.store.get("SELECT * FROM task WHERE id = ?", taskId)!;
    const abort = new AbortController();
    // In chat mode the task waits for a person-paced Claude Desktop chat, so it has no timeout.
    const humanPaced = this.router.isHumanPaced(this.registry.get(t.agent_id).contract.modelClass);
    const timeout = humanPaced ? undefined : setTimeout(() => abort.abort(new Error(`timed out after ${t.timeout_sec}s`)), t.timeout_sec * 1000);
    const heartbeat = setInterval(() => {
      const exp = new Date(Date.now() + this.cfg.heartbeatSec * this.cfg.missedHeartbeats * 1000).toISOString();
      this.store.tx(() => {
        this.store.run("UPDATE task SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ?", now(), exp, taskId);
        this.store.run("UPDATE write_lease SET expires_at = ? WHERE task_id = ?", exp, taskId);
      });
    }, this.cfg.heartbeatSec * 1000);
    this.inflight.set(taskId, { abort, heartbeat });
    this.store.run("UPDATE task SET status = 'running', started_at = COALESCE(started_at, ?), heartbeat_at = ? WHERE id = ?", now(), now(), taskId);
    const running = this.count("SELECT COUNT(*) AS n FROM task WHERE concurrency_class = ? AND status = 'running'", t.concurrency_class);
    this.peak.set(t.concurrency_class, Math.max(this.peak.get(t.concurrency_class) ?? 0, running));
    this.events.emit("task.started", { node: t.node_id, kind: t.kind, role: t.agent_id, attempt: t.attempt, runningInClass: running }, t.project_id, taskId);
    try {
      const result = await this.executor.run(t, this.nodeOf(t), abort.signal);
      if (abort.signal.aborted) throw abort.signal.reason;
      if (result.kind === "work") this.completeWork(t, result);
      else this.completeReview(t, result);
    } catch (e: any) {
      this.fail(t, e, abort.signal.aborted);
    } finally {
      if (timeout) clearTimeout(timeout);
      clearInterval(heartbeat);
      this.inflight.delete(taskId);
      this.store.run("DELETE FROM write_lease WHERE task_id = ?", taskId);
      this.onChange(t.project_id);
      if (this.timer) setImmediate(() => this.tick());
    }
  }

  cancelInflight(taskId: string) { this.inflight.get(taskId)?.abort.abort(new Error("cancelled")); }

  /**
   * A review failed. The task gets one targeted fix (maxFixes): its last version, the findings and a single step.
   * After that nothing is made again by itself: the owner sees the best version and decides.
   */
  private fixOrAsk(t: any, feedback: Record<string, unknown>, reason: string) {
    const max = this.cfg.maxFixes ?? 1;
    if (t.fix_count < max) {
      this.store.run(`UPDATE task SET status = 'queued', fix_count = fix_count + 1, attempt = attempt + 1, feedback_json = ?, step_key = ?, next_attempt_at = NULL, lease_owner = NULL WHERE id = ?`,
        json({ fix: true, at: now(), ...feedback }), newId("stp"), t.id);
      this.events.emit("task.retry", { node: t.node_id, reason, retry: t.fix_count + 1, of: max, targeted: true }, t.project_id, t.id);
      return;
    }
    const tries = t.fix_count + 1;
    this.store.run("UPDATE task SET status = 'blocked', blocked_reason = ?, feedback_json = ? WHERE id = ?", `owner decision needed after ${tries} version${tries > 1 ? "s" : ""}: ${reason}`, json({ fix: true, at: now(), ...feedback }), t.id);
    this.events.emit("task.escalated", { node: t.node_id, to: "owner", reason, ownerAction: "beawers_version_pack" }, t.project_id, t.id);
  }

  /** A crash, a timeout or an unusable answer. Finished steps are kept: only the review of finished work starts a new round. */
  private retryOrEscalate(t: any, feedback: unknown, reason: string, backoff: boolean) {
    const c = this.registry.get(t.agent_id).contract;
    if (t.retry_count < t.max_retries) {
      const delay = backoff ? (this.cfg.backoffSec[Math.min(t.retry_count, this.cfg.backoffSec.length - 1)] ?? 30) : 0;
      this.store.run(`UPDATE task SET status = 'queued', retry_count = retry_count + 1, attempt = attempt + 1, feedback_json = ?, step_key = ?, next_attempt_at = ?, lease_owner = NULL WHERE id = ?`,
        json({ ...parse<any>(t.feedback_json, {}), ...(feedback as any) }), stepKey(t), new Date(Date.now() + delay * 1000).toISOString(), t.id);
      this.events.emit("task.retry", { node: t.node_id, reason, retry: t.retry_count + 1, of: t.max_retries, inSec: delay }, t.project_id, t.id);
      return;
    }
    let to = c.failurePolicy.onExhausted === "fail-task" ? null : c.failurePolicy.onExhausted === "escalate-lead" ? c.reportsTo : "project-director";
    if (to === c.id) to = "owner"; // the Director escalates to the owner
    if (to) {
      this.store.run("UPDATE task SET status = 'blocked', blocked_reason = ?, feedback_json = ? WHERE id = ?", `escalated to ${to} after ${t.max_retries} retries: ${reason}`, json(feedback), t.id);
      this.events.emit("task.escalated", { node: t.node_id, to, reason, ownerAction: "beawers_retry_task or beawers_cancel_workflow" }, t.project_id, t.id);
    } else {
      this.store.run("UPDATE task SET status = 'failed', blocked_reason = ? WHERE id = ?", reason, t.id);
      this.events.emit("task.failed", { node: t.node_id, reason }, t.project_id, t.id);
    }
  }

  private fail(t: any, e: any, aborted: boolean) {
    const msg = String(e?.message ?? e);
    const current = this.store.get("SELECT status FROM task WHERE id = ?", t.id);
    if (current?.status === "cancelled") return;
    if (aborted && /^released/.test(msg)) {
      this.store.run("UPDATE task SET status = 'ready', claimed_by = NULL, client_tools_json = NULL, lease_owner = NULL WHERE id = ? AND status IN ('running','leased')", t.id);
      this.events.emit("task.released", { node: t.node_id, role: t.agent_id, reason: msg }, t.project_id, t.id);
      return;
    }
    if (aborted && /cancelled|shutting down/.test(msg)) {
      if (/shutting down/.test(msg)) this.store.run("UPDATE task SET status = 'queued', lease_owner = NULL WHERE id = ?", t.id);
      return;
    }
    if (e instanceof OwnerQuestion) {
      this.store.run("UPDATE task SET status = 'blocked', blocked_reason = ?, feedback_json = ?, step_key = ? WHERE id = ?", `question for owner: ${e.questions.join(" | ")}`, json({ ...parse<any>(t.feedback_json, {}), questionsForOwner: e.questions }), stepKey(t), t.id);
      this.events.emit("task.question", { node: t.node_id, role: t.agent_id, questions: e.questions, ownerAction: "beawers_answer_question" }, t.project_id, t.id);
      return;
    }
    if (e instanceof BudgetExceeded) {
      this.store.run("UPDATE task SET status = 'blocked', blocked_reason = ? WHERE id = ?", msg, t.id);
      this.events.emit("task.escalated", { node: t.node_id, to: "owner", reason: msg }, t.project_id, t.id);
      return;
    }
    if (t.idempotent) this.retryOrEscalate(t, { error: msg }, msg, true);
    else {
      this.store.run("UPDATE task SET status = 'failed', blocked_reason = ? WHERE id = ?", msg, t.id);
      this.events.emit("task.failed", { node: t.node_id, reason: msg }, t.project_id, t.id);
    }
  }

  /**
   * The runtime registers the output and hands it to the reviewing agents. It measures (checklist facts, render
   * report) but does not judge: pass or fail is decided by the pre-review agent and the checker agent.
   */
  private completeWork(t: any, r: WorkResult) {
    const c = this.registry.get(t.agent_id).contract;
    const checkerRole = this.checkerOf(t), preRole = this.preReviewOf(t);
    const reviewed = checkerRole !== "owner" || !!preRole;
    this.store.tx(() => {
      const claims = new Map([...r.values].map(([k, v]) => [k, v?.claims ?? []]));
      const versions: any[] = promoteAndRegister(this.store, { projectId: t.project_id, taskId: t.id, ownerRole: c.id, staged: r.staged, kinds: r.kinds, status: "in_review", claims });
      for (const v of versions) {
        const rr = r.renders.get(v.path);
        if (!rr) continue;
        const dest = path.join(workspaceOf(this.store, t.project_id), "qa", "renders", t.node_id, `v${v.version}`);
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(rr.dir, dest);
        const manifestPath = path.join(dest, "render-manifest.json");
        this.store.run("INSERT INTO render (id, artifact_version_id, manifest_path, blocking, findings, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          newId("rnd"), v.versionId, manifestPath, rr.manifest.blocking, rr.manifest.findings.length, now());
        for (const sh of rr.manifest.screenshots) {
          const file = path.join(dest, path.basename(sh.file));
          this.store.run("INSERT INTO asset (id, project_id, relative_path, kind, provenance, license, generator, prompt_hash, sha256, created_at) VALUES (?, ?, ?, 'screenshot', 'render', 'internal', 'playwright', NULL, ?, ?)",
            newId("ast"), t.project_id, path.relative(workspaceOf(this.store, t.project_id), file), sh.sha256, now());
        }
        v.render = { manifest: path.relative(workspaceOf(this.store, t.project_id), manifestPath), flagged: rr.manifest.blocking, findings: rr.manifest.findings.length };
      }
      if (versions.length) versions[0].measurements = r.checks; // facts for the reviewing agents
      for (const v of r.inputVersions) this.store.run("INSERT OR IGNORE INTO artifact_input (task_id, artifact_version_id) VALUES (?, ?)", t.id, v);
      this.store.run("UPDATE task SET status = ?, output_versions_json = ?, finished_at = ?, feedback_json = NULL WHERE id = ?", reviewed ? "review" : "completed", json(versions), now(), t.id);
      this.events.emit("task.output", { node: t.node_id, role: c.id, versions, checklist: r.checks }, t.project_id, t.id);
      if (reviewed) {
        if (preRole) this.createReview(t, preRole, "qa", versions);
        else this.createReview(t, checkerRole, "review", versions);
      }
    });
  }

  private createReview(t: any, role: string, stage: "qa" | "review", versions: any) {
    const reviewer = this.registry.get(role).contract;
    this.store.run(`INSERT INTO task (id, workflow_run_id, project_id, node_id, agent_id, contract_version, status, priority, concurrency_class, write_scope_json,
      max_retries, idempotent, timeout_sec, budget_usd, created_at, kind, reviews_task, attempt) VALUES (?, ?, ?, ?, ?, ?, 'ready', 10, ?, '[]', ?, 1, ?, ?, ?, 'review', ?, 1)`,
      newId("tsk"), t.workflow_run_id, t.project_id, `${t.node_id}#${stage}`, reviewer.id, reviewer.version, reviewer.concurrencyClass, reviewer.failurePolicy.maxRetries, reviewer.budget.timeoutSec, reviewer.budget.maxUsd, now(), t.id);
    this.handoff(t, this.registry.get(t.agent_id).contract.id, reviewer.id, versions, stage === "qa" ? "Output ready for the QA agent's checks" : "Output ready for independent review");
  }

  private completeReview(rt: any, r: ReviewResult) {
    const target = this.store.get("SELECT * FROM task WHERE id = ?", rt.reviews_task)!;
    const producer = this.registry.get(target.agent_id).contract;
    // Independent only when a different role reviewed it in its own task (fresh context by construction).
    // A review answered in the Claude Desktop chat shares that chat's history with the work: never independent.
    // For the user's own agent: independent only when a different session claimed the review than the one that made the work.
    const lastRun = this.store.get("SELECT provider FROM agent_run WHERE task_id = ? AND status = 'ok' ORDER BY started_at DESC LIMIT 1", rt.id);
    const sameChat = this.router.isHumanPacedProvider(lastRun?.provider) && (!rt.claimed_by || !target.claimed_by || rt.claimed_by === target.claimed_by);
    const independent = rt.agent_id !== target.agent_id && rt.id !== target.id && !sameChat ? 1 : 0;
    const qaStage = String(rt.node_id).endsWith("#qa");
    const gte = qaStage ? 0 : (this.nodeOf(target) as any)?.passScore ?? producer.acceptance.find((a) => ["review-score", "design-score", "humaniser-score"].includes(a.check))?.gte ?? 0;
    const critical = r.review.findings.some((f) => f.severity === "critical");
    const itemsFailed = r.review.checklist.filter((i) => !i.passed);
    const passed = r.review.outcome === "passed" && r.review.score >= gte && !critical && itemsFailed.length === 0;
    this.store.tx(() => {
      for (const vid of r.reviewedVersions) {
        const reviewId = newId("rev");
        this.store.run("INSERT INTO review (id, artifact_version_id, reviewer_role, reviewer_task, independent, rubric_id, score, outcome, created_at, scorecard_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          reviewId, vid, rt.agent_id, rt.id, independent, `${r.rubric ?? `${producer.id}@${producer.version}:checklist`}${sameChat ? ":same-chat" : ""}`, r.review.score, passed ? "passed" : r.review.outcome === "not_reviewable" ? "not_reviewable" : "failed", now(), r.scorecard ? json(r.scorecard) : null);
        if (vid !== r.reviewedVersions[0]) continue; // findings are filed once, on the first version (the page)
        for (const f of r.review.findings) {
          this.store.run(`INSERT INTO finding (id, review_id, severity, category, criterion, viewport, bbox_json, description, expected, assigned_role, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
            newId("fnd"), reviewId, f.severity, f.category, f.criterion ?? null, (f as any).viewport ?? null, (f as any).region ? json((f as any).region) : null, f.description, f.expected ?? null, producer.id);
        }
        if (qaStage && passed) continue; // the version stays in review for the next reviewer
        this.store.run("UPDATE artifact_version SET status = ? WHERE id = ?", passed ? "approved" : "superseded", vid);
        if (passed) {
          this.store.run(`UPDATE artifact_version SET status = 'superseded' WHERE artifact_id = (SELECT artifact_id FROM artifact_version WHERE id = ?) AND id <> ? AND status = 'approved'`, vid, vid);
          this.store.run("UPDATE finding SET status = 'resolved', resolved_by_version = ? WHERE assigned_role = ? AND status = 'open' AND review_id IN (SELECT id FROM review WHERE artifact_version_id IN (SELECT id FROM artifact_version WHERE artifact_id = (SELECT artifact_id FROM artifact_version WHERE id = ?)))", vid, producer.id, vid);
        }
      }
      this.store.run("UPDATE task SET status = 'completed', finished_at = ? WHERE id = ?", now(), rt.id);
      this.events.emit("review.recorded", { node: target.node_id, reviewer: rt.agent_id, independent: !!independent, sameChat, score: r.review.score, passThreshold: gte, passed, findings: r.review.findings.length, scorecard: r.scorecard ?? null }, rt.project_id, rt.id);
      if (passed && qaStage) {
        // QA agent passed it: on to the checker, or to the owner at the gate.
        if (this.checkerOf(target) === "owner") {
          this.store.run("UPDATE task SET status = 'completed' WHERE id = ?", target.id);
          this.events.emit("task.ready_for_owner", { node: target.node_id, checkedBy: rt.agent_id }, target.project_id, target.id);
          this.onApproved(target);
        } else this.createReview(target, this.checkerOf(target), "review", parse(target.output_versions_json, []));
      } else if (passed) {
        this.store.run("UPDATE task SET status = 'approved' WHERE id = ?", target.id);
        this.events.emit("task.approved", { node: target.node_id, by: rt.agent_id }, target.project_id, target.id);
        this.onApproved(target);
        const next = this.store.all(`SELECT DISTINCT t.agent_id FROM task_dependency d JOIN task t ON t.id = d.task_id WHERE d.depends_on = ? AND t.kind = 'work'`, target.id);
        for (const n of next) this.handoff(target, producer.id, n.agent_id, parse(target.output_versions_json, []), "Approved output handed to the next role");
      } else {
        const findings = r.review.findings.filter((f) => f.severity !== "note");
        this.fixOrAsk(target, { reviewer: rt.agent_id, score: r.review.score, failedItems: itemsFailed, findings, weakStep: r.review.weakStep }, qaStage ? `QA agent ${rt.agent_id} failed it` : `independent review failed (score ${r.review.score}${gte ? `, passes at ${gte}` : ""})`);
      }
    });
  }

  private handoff(t: any, from: string, to: string, versions: any, summary: string) {
    this.store.run(`INSERT INTO handoff (id, project_id, from_role, to_role, task_id, summary, artifacts_json, evidence_json, decisions_consumed_json, gaps_json, blockers_json, acceptance_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, '[]', '[]', ?, ?)`,
      newId("hnd"), t.project_id, from, to, t.id, summary, json(versions),
      json(this.store.all("SELECT id FROM gate_decision WHERE project_id = ?", t.project_id).map((d) => d.id)), summary.startsWith("Approved") ? "approved" : "in_review", now());
  }
}
