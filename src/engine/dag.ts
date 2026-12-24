import type { Store } from "../store/db.ts";
import { json, parse } from "../store/db.ts";
import type { EventLog } from "../events.ts";
import type { Registry } from "../registry/registry.ts";
import { newId, now } from "../util/ids.ts";
import type { GateDecision, Node, RunId, WorkflowEngine, WorkflowTemplate } from "./types.ts";
import { type LoadedTemplate, nodeWriteScope, validateTemplate } from "./templates.ts";

/**
 * Custom typed-DAG engine (the spec's leaning). Instantiates a template into task rows; the scheduler
 * drives them. The workflow_run and task tables are the checkpoint, so resume is a no-op beyond recovery.
 */
export class DagEngine implements WorkflowEngine {
  private store: Store;
  private events: EventLog;
  private registry: Registry;
  private templates: Map<string, LoadedTemplate>;
  private cancelTask: (id: string) => void;
  constructor(store: Store, events: EventLog, registry: Registry, templates: Map<string, LoadedTemplate>, cancelTask: (id: string) => void) {
    this.store = store;
    this.events = events;
    this.registry = registry;
    this.templates = templates;
    this.cancelTask = cancelTask;
}

  nodeOf(task: any): Node {
    const run = this.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", task.workflow_run_id)!;
    const t: WorkflowTemplate = JSON.parse(run.graph_json);
    const id = String(task.node_id).replace(/#(review|qa)$/, "");
    const n = t.nodes.find((x) => x.id === id);
    if (!n) throw new Error(`Node ${id} not found in run ${task.workflow_run_id}`);
    return n;
  }

  async start(template: WorkflowTemplate, projectId: string, opts: { skip?: string[] } = {}): Promise<RunId> {
    const loaded = this.templates.get(template.id);
    // The Director may drop optional nodes, never a gate or a review.
    for (const s of opts.skip ?? []) {
      const n = template.nodes.find((x) => x.id === s);
      if (!n || n.kind !== "task" || !n.optional) throw new Error(`Node "${s}" cannot be dropped (only optional task nodes can)`);
    }
    const nodes = template.nodes.filter((n) => !(opts.skip ?? []).includes(n.id)).map((n) => ({ ...n, needs: n.needs.filter((d) => !(opts.skip ?? []).includes(d)) }));
    const graph: WorkflowTemplate = { ...template, nodes };
    const errs = validateTemplate(graph, this.registry);
    if (errs.length) throw new Error(`Workflow "${template.id}" is invalid:\n  ${errs.join("\n  ")}`);
    const active = this.store.get("SELECT id FROM workflow_run WHERE project_id = ? AND template = ? AND status IN ('running','awaiting_gate')", projectId, template.id);
    if (active) throw new Error(`Project already has an active ${template.id} run (${active.id}). Cancel it first.`);
    const runId = newId("wfr");
    this.store.tx(() => {
      this.store.run("INSERT INTO workflow_run (id, project_id, template, template_hash, graph_json, status, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?)",
        runId, projectId, template.id, loaded?.hash ?? "inline", json(graph), now());
      const ids = new Map<string, string>();
      for (const n of nodes) ids.set(n.id, newId("tsk"));
      for (const n of nodes) {
        const tid = ids.get(n.id)!;
        if (n.kind === "gate") {
          this.store.run(`INSERT INTO task (id, workflow_run_id, project_id, node_id, agent_id, contract_version, status, concurrency_class, write_scope_json, max_retries, idempotent, timeout_sec, created_at, kind)
            VALUES (?, ?, ?, ?, 'owner', '-', 'queued', 'cpu', '[]', 0, 1, 0, ?, 'gate')`, tid, runId, projectId, n.id, now());
        } else if (n.kind === "task" || n.kind === "join") {
          const c = this.registry.get(n.role).contract;
          this.store.run(`INSERT INTO task (id, workflow_run_id, project_id, node_id, agent_id, contract_version, status, priority, concurrency_class, write_scope_json,
            max_retries, idempotent, timeout_sec, budget_usd, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, 'work')`,
            tid, runId, projectId, n.id, c.id, c.version, c.concurrencyClass, json(nodeWriteScope(n, this.registry)), c.failurePolicy.maxRetries, c.idempotent ? 1 : 0, c.budget.timeoutSec, c.budget.maxUsd, now());
        }
        for (const d of n.needs) this.store.run("INSERT INTO task_dependency (task_id, depends_on) VALUES (?, ?)", tid, ids.get(d)!);
      }
      this.store.run("UPDATE project SET stage = ?, updated_at = ? WHERE id = ?", `${template.id}:running`, now(), projectId);
    });
    this.events.emit("workflow.started", { runId, template: template.id, version: template.version, nodes: nodes.map((n) => n.id) }, projectId);
    return runId;
  }

  async resume(_runId: RunId): Promise<void> { /* state lives in SQLite; Scheduler.recover() re-queues interrupted tasks */ }

  async submitGateDecision(runId: RunId, gate: number, d: GateDecision): Promise<void> {
    const run = this.store.get("SELECT * FROM workflow_run WHERE id = ?", runId);
    if (!run) throw new Error(`Unknown workflow run ${runId}`);
    const graph: WorkflowTemplate = JSON.parse(run.graph_json);
    const gnode = graph.nodes.find((n) => n.kind === "gate" && n.gate === gate) as Extract<Node, { kind: "gate" }> | undefined;
    if (!gnode) throw new Error(`Run ${runId} has no Gate ${gate}`);
    const gt = this.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ?", runId, gnode.id)!;
    if (!(gt.status === "blocked" && String(gt.blocked_reason).startsWith("awaiting owner"))) {
      throw new Error(`Gate ${gate} is not open for a decision (status: ${gt.status}${gt.blocked_reason ? `, ${gt.blocked_reason}` : ""})`);
    }
    if (d.decision === "request_changes" && !d.feedback) throw new Error("request_changes needs feedback for the reopened nodes");
    if (d.decision === "request_changes" && gnode.maxRounds && !d.extraRound) {
      const used = 1 + (this.store.get("SELECT COUNT(*) AS n FROM gate_decision WHERE workflow_run_id = ? AND gate = ? AND decision = 'request_changes'", runId, gate)?.n ?? 0);
      if (used >= gnode.maxRounds) throw new Error(`The owner has now seen ${used} rounds at Gate ${gate}, which is the limit. Ask the owner to choose one of them. Only if the owner clearly asks for one more round, call again with extraRound: true.`);
    }
    // Pin exactly what the owner saw: every presented node's current versions and checksums.
    const approved = gnode.presents.flatMap((nid) => {
      const t = this.store.get("SELECT output_versions_json FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", runId, nid);
      return parse<any[]>(t?.output_versions_json, []).map((v) => ({ node: nid, ...v }));
    });
    this.store.tx(() => {
      this.store.run("INSERT INTO gate_decision (id, project_id, gate, workflow_run_id, decision, feedback, approved_versions_json, decided_at, source, choice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner', ?)",
        newId("gd"), run.project_id, gate, runId, d.decision, d.feedback ?? null, json(d.decision === "approve" ? approved : []), now(), d.choice ?? null);
      if (d.decision === "approve") {
        this.store.run("UPDATE task SET status = 'approved', blocked_reason = NULL, finished_at = ? WHERE id = ?", now(), gt.id);
        for (const v of approved) this.store.run("UPDATE artifact_version SET status = 'approved' WHERE id = ? AND status = 'in_review'", v.versionId);
        // Owner-reviewed nodes (checkerRole: owner) become approved by this decision.
        for (const nid of gnode.presents) this.store.run("UPDATE task SET status = 'approved' WHERE workflow_run_id = ? AND node_id = ? AND status = 'completed' AND kind = 'work'", runId, nid);
        this.store.run("UPDATE workflow_run SET status = 'running' WHERE id = ?", runId);
      } else if (d.decision === "request_changes") {
        const reopen = d.reopen?.length ? d.reopen : gnode.changes ?? gnode.needs;
        for (const nid of reopen) if (!gnode.presents.includes(nid) && !gnode.needs.includes(nid)) throw new Error(`Gate ${gate} cannot reopen "${nid}"`);
        const toReset = this.downstream(graph, reopen);
        for (const nid of toReset) {
          const t = this.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind IN ('work','gate')", runId, nid);
          if (!t) continue;
          // Something already made is changed, not made again: the role gets its last version, the owner's words and one step.
          const made = parse<any[]>(t.output_versions_json, []).length > 0;
          const fb = reopen.includes(nid) ? json({ fix: made, at: now(), owner: d.feedback, gate, ...(d.sections?.length ? { sections: d.sections } : {}) }) : null;
          // The owner rejected what was shown; those versions will never be approved.
          if (reopen.includes(nid)) for (const v of parse<any[]>(t.output_versions_json, [])) this.store.run("UPDATE artifact_version SET status = 'superseded' WHERE id = ? AND status = 'in_review'", v.versionId);
          this.store.run("UPDATE task SET status = 'queued', attempt = attempt + 1, feedback_json = ?, fix_count = 0, owner_accepted = 0, step_key = ?, blocked_reason = NULL, next_attempt_at = NULL WHERE id = ?", fb, newId("stp"), t.id);
        }
        this.store.run("UPDATE workflow_run SET status = 'running' WHERE id = ?", runId);
        this.events.emit("gate.changes_requested", { gate, reopened: reopen, reset: toReset, feedback: d.feedback }, run.project_id, gt.id);
      }
    });
    if (d.decision === "stop") { await this.cancel(runId, `stopped by owner at Gate ${gate}`); return; }
    this.events.emit("gate.decided", { gate, decision: d.decision, choice: d.choice ?? null, runId }, run.project_id, gt.id);
    this.checkFinished(runId);
  }

  /** The named nodes plus everything that depends on them. */
  private downstream(graph: WorkflowTemplate, roots: string[]): string[] {
    const out = new Set(roots);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of graph.nodes) if (!out.has(n.id) && n.needs.some((x) => out.has(x))) { out.add(n.id); grew = true; }
    }
    return graph.nodes.map((n) => n.id).filter((id) => out.has(id));
  }

  async cancel(runId: RunId, reason = "cancelled by owner"): Promise<void> {
    const run = this.store.get("SELECT * FROM workflow_run WHERE id = ?", runId);
    if (!run) throw new Error(`Unknown workflow run ${runId}`);
    if (["completed", "cancelled"].includes(run.status)) return;
    const running = this.store.all("SELECT id FROM task WHERE workflow_run_id = ? AND status IN ('leased','running')", runId);
    this.store.tx(() => {
      this.store.run("UPDATE task SET status = 'cancelled', blocked_reason = ? WHERE workflow_run_id = ? AND status NOT IN ('approved','completed','failed','cancelled','skipped')", reason, runId);
      this.store.run("UPDATE workflow_run SET status = 'cancelled', finished_at = ? WHERE id = ?", now(), runId);
      this.store.run("UPDATE project SET stage = ?, updated_at = ? WHERE id = ?", `${run.template}:cancelled`, now(), run.project_id);
    });
    for (const r of running) this.cancelTask(r.id);
    this.events.emit("workflow.cancelled", { runId, reason, artifactsKept: true }, run.project_id);
  }

  /**
   * The Orchestrator's staffing decision: optional stages the project does not need are left out, each with a reason.
   * Only nodes the template marks optional can be skipped; anything else is ignored and recorded.
   */
  applyStaffing(runId: string, skips: { node: string; why: string }[]) {
    const run = this.store.get("SELECT * FROM workflow_run WHERE id = ?", runId);
    if (!run) return { skipped: [], refused: skips };
    const graph: WorkflowTemplate = JSON.parse(run.graph_json);
    const skipped: string[] = [], refused: any[] = [];
    for (const sk of skips) {
      const n: any = graph.nodes.find((x) => x.id === sk.node);
      const t = this.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", runId, sk.node);
      if (!n || n.kind !== "task" || !n.optional || !t || !["queued", "ready"].includes(t.status) || !String(sk.why ?? "").trim()) { refused.push(sk); continue; }
      this.store.run("UPDATE task SET status = 'skipped', blocked_reason = ? WHERE id = ?", `left out by the Orchestrator: ${sk.why}`, t.id);
      skipped.push(sk.node);
    }
    this.events.emit("staffing.applied", { runId, skipped, refused }, run.project_id);
    return { skipped, refused };
  }

  checkFinished(runId: string) {
    const left = this.store.get("SELECT COUNT(*) AS n FROM task WHERE workflow_run_id = ? AND kind IN ('work','gate') AND status NOT IN ('approved','completed','skipped')", runId)?.n ?? 1;
    const run = this.store.get("SELECT * FROM workflow_run WHERE id = ?", runId);
    if (left === 0 && run && run.status === "running") {
      this.store.tx(() => {
        this.store.run("UPDATE workflow_run SET status = 'completed', finished_at = ? WHERE id = ?", now(), runId);
        this.store.run("UPDATE project SET stage = ?, updated_at = ? WHERE id = ?", `${run.template}:completed`, now(), run.project_id);
      });
      this.events.emit("workflow.completed", { runId, template: run.template }, run.project_id);
    }
  }
}
