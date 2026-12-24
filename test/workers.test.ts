import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { serve } from "../src/ipc/server.ts";
import { REPO_ROOT } from "../src/paths.ts";
import { openRuntime, status, until } from "./helpers.ts";

const INTAKE = { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" };

test("employees run as separate Claude Code sessions and work their handbook step by step", async () => {
  const { rt, env } = await openRuntime({ PROVIDER: "workers" });
  process.env.BEAWERS_CLAUDE_BIN = path.join(REPO_ROOT, "test", "fake-claude.ts");
  for (const k of ["BEAWERS_HOME", "BEAWERS_PROJECTS", "BEAWERS_COMPANY"]) process.env[k] = env[k]!;
  const server = await serve(rt, rt.paths.socket);
  // The stand-in worker cannot open web pages, so the captures its competitor step must show are put on record for it.
  rt.store.run(`CREATE TRIGGER fake_captures AFTER INSERT ON task WHEN NEW.node_id = 'competitors' BEGIN
    INSERT INTO task_evidence (id, task_id, kind, ref, at) VALUES ('c1', NEW.id, 'capture', 'https://a.test', NEW.created_at), ('c2', NEW.id, 'capture', 'https://b.test', NEW.created_at), ('c3', NEW.id, 'capture', 'https://c.test', NEW.created_at); END`);
  try {
    await rt.handle("project.create", { name: "Worker Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "worker-co", template: "new-site" })) as any;
    const s = await until(() => status(rt, runId), (s) => s.status !== "running" || s.escalations.length > 0, 60000);
    assert.equal(s.status, "awaiting_gate", JSON.stringify(s));

    // Every work task did every step of its employee's handbook, in order.
    for (const node of ["brief", "market", "search", "tech", "synthesis"]) {
      const t = rt.store.get("SELECT id, agent_id FROM task WHERE workflow_run_id = ? AND node_id = ?", runId, node)!;
      const steps = rt.store.all("SELECT step_id, done_at FROM task_step WHERE task_id = ? ORDER BY step_index", t.id);
      const handbook = rt.registry.handbook(t.agent_id)!;
      const graph = JSON.parse(rt.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", runId)!.graph_json);
      const pick: string[] | undefined = graph.nodes.find((n: any) => n.id === node).steps;
      assert.deepEqual(steps.map((x) => x.step_id), handbook.steps.map((x) => x.id).filter((id) => !pick || pick.includes(id)), node);
      assert.ok(steps.every((x) => x.done_at));
    }
    // Checkers worked their own handbooks too, in their own sessions.
    const reviewSteps = rt.store.all("SELECT DISTINCT ts.step_id FROM task_step ts JOIN task t ON t.id = ts.task_id WHERE t.kind = 'review'").map((r) => r.step_id).sort();
    assert.deepEqual(reviewSteps, ["check-facts", "check-items", "findings", "read-work", "verdict"]);
    // The brief stage ran only the Orchestrator's planning steps, not its synthesis or gate steps.
    const briefSteps = rt.store.all("SELECT ts.step_id FROM task_step ts JOIN task t ON t.id = ts.task_id WHERE t.workflow_run_id = ? AND t.node_id = 'brief' ORDER BY ts.step_index", runId).map((r) => r.step_id);
    assert.deepEqual(briefSteps, ["client-discovery", "scope-and-success", "risks-and-assumptions", "staffing", "plan", "kick-off-briefs"]);
    // The live office sees each step start and finish.
    const ev = rt.events.since(0, undefined, 2000);
    assert.ok(ev.filter((e) => e.type === "step.done").length >= 25);
    assert.ok(ev.some((e) => e.type === "worker.clocked_in" && e.payload.role === "market-researcher"));
    const runs = rt.store.all("SELECT DISTINCT provider FROM agent_run");
    assert.deepEqual(runs.map((r) => r.provider), ["workers"]);
  } finally { server.close(); await rt.close(); delete process.env.BEAWERS_CLAUDE_BIN; }
});

test("a restarted task resumes at its first unfinished step; a revision starts over", async () => {
  const { rt } = await openRuntime();
  try {
    await rt.handle("project.create", { name: "Resume Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "resume-co", template: "new-site" })) as any;
    await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    const t = rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = 'market'", runId)!;
    rt.store.run("UPDATE task SET status = 'running', feedback_json = NULL WHERE id = ?", t.id);
    const b = (await rt.handle("office.clockIn", { taskId: t.id })) as any;
    assert.equal(b.badge.title, "Market Researcher");
    assert.equal(b.steps.length, 9);
    const s1: any = await rt.handle("office.nextStep", { taskId: t.id });
    assert.equal(s1.step.id, "frame-the-questions");
    await assert.rejects(rt.handle("office.submitStep", { taskId: t.id, stepId: "audience-research", output: "x".repeat(40) }), /current step is "frame-the-questions"/);
    await rt.handle("office.submitStep", { taskId: t.id, stepId: s1.step.id, output: "Research questions: who buys custom cakes, and why." });
    await rt.handle("office.submitStep", { taskId: t.id, stepId: "category-scan", output: "Category notes: custom cakes peak around festivals, with sources listed." });
    // A fresh session (after a crash) resumes at step 3.
    const again = (await rt.handle("office.clockIn", { taskId: t.id })) as any;
    assert.deepEqual(again.progress, { done: 2, total: 9 });
    assert.equal(((await rt.handle("office.nextStep", { taskId: t.id })) as any).step.id, "audience-research");
    // A revision (new feedback) starts the handbook over.
    rt.store.run("UPDATE task SET feedback_json = ? WHERE id = ?", JSON.stringify({ reviewer: "seo-strategist", findings: ["more specific"] }), t.id);
    assert.equal(((await rt.handle("office.nextStep", { taskId: t.id })) as any).step.id, "frame-the-questions");
  } finally { await rt.close(); }
});
