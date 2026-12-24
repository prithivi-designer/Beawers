import { test } from "node:test";
import assert from "node:assert/strict";
import { openRuntime, status, until } from "./helpers.ts";

test("discovery runs its 3 research tasks in parallel, with independent reviews, then waits at Gate 1", async () => {
  const { rt } = await openRuntime();
  try {
    await rt.handle("project.create", { name: "Parallel Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" }, description: "test" });
    const { runId } = (await rt.handle("workflow.start", { project: "parallel-co", template: "new-site" })) as any;
    const s = await until(() => status(rt, runId), (s) => s.status !== "running" || s.escalations.length > 0);
    assert.equal(s.status, "awaiting_gate", JSON.stringify(s));
    assert.equal(s.awaiting.node, "gate-1");

    // Parallelism: the research class never exceeded its limit of 3, and reached it.
    assert.equal(rt.scheduler.peak.get("llm-research"), 3);
    const starts = rt.events.since(0).filter((e) => e.type === "task.started");
    assert.ok(starts.every((e) => e.payload.runningInClass <= 3));
    const research = ["market", "search", "tech", "competitors"];
    const firstWave = starts.filter((e) => research.includes(e.payload.node)).slice(0, 3).map((e) => e.payload.node);
    assert.equal(firstWave.length, 3);

    // Every research artifact has a passing review by a different role, marked independent.
    const reviews = rt.store.all(`SELECT r.reviewer_role, r.independent, r.outcome, a.owner_role FROM review r
      JOIN artifact_version v ON v.id = r.artifact_version_id JOIN artifact a ON a.id = v.artifact_id WHERE r.rubric_id NOT LIKE '%:qa%'`);
    assert.equal(reviews.length, 4);
    // The QA Lead agent checked the brief and the synthesis before they reach the owner.
    const qa = rt.store.all("SELECT reviewer_role, outcome FROM review WHERE rubric_id LIKE '%:qa%'");
    assert.deepEqual(qa.map((r) => [r.reviewer_role, r.outcome]), [["qa-lead", "passed"], ["qa-lead", "passed"]]);
    for (const r of reviews) { assert.equal(r.independent, 1); assert.equal(r.outcome, "passed"); assert.notEqual(r.reviewer_role, r.owner_role); }

    // Checksums: every registered version matches the bytes on disk.
    for (const a of (await rt.handle("artifact.list", { project: "parallel-co" })) as any[]) {
      const r = (await rt.handle("artifact.read", { project: "parallel-co", path: a.path })) as any;
      assert.equal(r.sha256, a.sha256);
    }
    // Handoffs were generated automatically.
    assert.ok(((await rt.handle("handoff.list", { project: "parallel-co" })) as any[]).length >= 6);

    // request_changes reopens synthesis and everything after it, with the owner's feedback.
    await rt.handle("gate.decide", { project: "parallel-co", gate: 1, decision: "request_changes", feedback: "Lean harder on custom cakes", reopen: ["synthesis"] });
    const again = await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    assert.equal(again.awaiting.node, "gate-1");
    const synth = rt.store.get("SELECT attempt FROM task WHERE workflow_run_id = ? AND node_id = 'synthesis'", runId)!;
    assert.equal(synth.attempt, 2);
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = 'strategy/synthesis.json'")!.n, 2);

    // Approving needs the owner's choice among the synthesis options.
    const pack = (await rt.handle("gate.pack", { project: "parallel-co" })) as any;
    assert.deepEqual(pack.choices.map((c: any) => c.id), ["proof", "price"]);
    assert.equal(pack.recommended, "proof");
    await assert.rejects(rt.handle("gate.decide", { project: "parallel-co", gate: 1, decision: "approve" }), /needs the owner's choice: one of proof, price/);
    // approve pins exactly the versions the owner saw, records the choice, and the run moves on to design.
    const done = (await rt.handle("gate.decide", { project: "parallel-co", gate: 1, decision: "approve", choice: "proof" })) as any;
    assert.equal(done.status, "running");
    assert.equal(rt.store.get("SELECT choice FROM gate_decision WHERE decision = 'approve'")!.choice, "proof");
    const gd = rt.store.get("SELECT approved_versions_json FROM gate_decision WHERE decision = 'approve'")!;
    const pinned = JSON.parse(gd.approved_versions_json);
    assert.equal(pinned.length, 6);
    assert.ok(pinned.every((v: any) => /^[0-9a-f]{64}$/.test(v.sha256)));
    for (const v of pinned) assert.equal(rt.store.get("SELECT status FROM artifact_version WHERE id = ?", v.versionId)!.status, "approved");
  } finally { await rt.close(); }
});

test("a failed independent review sends the work back with findings; the second attempt passes", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_FAIL_REVIEWS: "market:1" });
  try {
    await rt.handle("project.create", { name: "Loop Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" } });
    const { runId } = (await rt.handle("workflow.start", { project: "loop-co", template: "new-site" })) as any;
    await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    const market = rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = 'market'", runId)!;
    assert.equal(market.attempt, 2);
    assert.equal(market.status, "approved");
    const reviews = rt.store.all(`SELECT r.outcome, r.score, v.version FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id
      JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = 'research/market/market-research.json' ORDER BY v.version`);
    assert.deepEqual(reviews.map((r) => [r.version, r.outcome]), [[1, "failed"], [2, "passed"]]);
    const f = rt.store.get("SELECT status, resolved_by_version FROM finding WHERE severity = 'major'")!;
    assert.equal(f.status, "resolved");
    const v1 = rt.store.get("SELECT v.status FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = 'research/market/market-research.json' AND v.version = 1")!;
    assert.equal(v1.status, "superseded");
  } finally { await rt.close(); }
});

test("a gate decision is refused before the gate is open, and stop cancels but keeps artifacts", async () => {
  const { rt } = await openRuntime();
  try {
    await rt.handle("project.create", { name: "Gate Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" } });
    const { runId } = (await rt.handle("workflow.start", { project: "gate-co", template: "new-site" })) as any;
    await assert.rejects(rt.handle("gate.decide", { project: "gate-co", runId, gate: 1, decision: "approve" }), /not open for a decision/);
    await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    await rt.handle("gate.decide", { project: "gate-co", gate: 1, decision: "stop" });
    const s = await status(rt, runId);
    assert.equal(s.status, "cancelled");
    assert.ok(((await rt.handle("artifact.list", { project: "gate-co" })) as any[]).length >= 6);
  } finally { await rt.close(); }
});

test("the gate refuses to open when a presented output lacks a passing independent review", async () => {
  const { rt } = await openRuntime();
  try {
    await rt.handle("project.create", { name: "Self Review Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" } });
    const { runId } = (await rt.handle("workflow.start", { project: "self-review-co", template: "new-site" })) as any;
    // Simulate a 1.3.5-style self-review: once market is approved, downgrade its review to non-independent.
    await until(() => rt.store.get("SELECT status FROM task WHERE workflow_run_id = ? AND node_id = 'market'", runId)!.status, (s) => s === "approved");
    rt.store.run(`UPDATE review SET independent = 0 WHERE artifact_version_id IN (SELECT v.id FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path LIKE 'research/market/%')`);
    const g = await until(() => rt.store.get("SELECT status, blocked_reason FROM task WHERE workflow_run_id = ? AND node_id = 'gate-1'", runId)!, (t) => t.status === "blocked");
    assert.match(g.blocked_reason, /gate cannot open: market/);
    assert.notEqual((await status(rt, runId)).status, "awaiting_gate");
  } finally { await rt.close(); }
});

test("at 100% of budget, model tasks wait until the owner raises it", async () => {
  const { rt } = await openRuntime();
  try {
    await rt.handle("project.create", { name: "Budget Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" }, budgetUsd: 0 });
    const { runId } = (await rt.handle("workflow.start", { project: "budget-co", template: "new-site" })) as any;
    await until(() => rt.events.since(0).some((e) => e.type === "budget.exhausted"), Boolean);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM agent_run")!.n, 0);
    await rt.handle("project.setBudget", { project: "budget-co", budgetUsd: 5 });
    await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
  } finally { await rt.close(); }
});

test("the class limit holds: with llm-research limited to 2, the third research task waits", async () => {
  const { rt } = await openRuntime({ LIMIT_RESEARCH: "2" });
  try {
    await rt.handle("project.create", { name: "Limit Co", intake: { business: "b", audience: "a", goal: "g" } });
    const { runId } = (await rt.handle("workflow.start", { project: "limit-co", template: "new-site" })) as any;
    await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    assert.equal(rt.scheduler.peak.get("llm-research"), 2);
    assert.ok(rt.events.since(0).filter((e) => e.type === "task.started").every((e) => e.payload.runningInClass <= 2));
  } finally { await rt.close(); }
});
