import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { closeRenderer } from "../src/render/render.ts";
import { openRuntime, status, until } from "./helpers.ts";

const INTAKE = { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" };

test("intake: a project is not created until the owner's required answers are in", async () => {
  const { rt } = await openRuntime();
  try {
    const r = (await rt.handle("project.create", { name: "No Info Co" })) as any;
    assert.equal(r.created, false);
    assert.deepEqual(r.needsInfo.map((q: any) => q.key), ["business", "audience", "goal"]);
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM project")!.n, 0);
    const ok = (await rt.handle("project.create", { name: "Info Co", intake: INTAKE })) as any;
    assert.equal(ok.created, true);
  } finally { await rt.close(); }
});

test("a role can pause with a question; the owner's answer goes into the next attempt", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await rt.handle("project.create", { name: "Ask Co", intake: INTAKE });
    await rt.handle("workflow.start", { project: "ask-co", template: "new-site" });
    const c: any = await rt.handle("office.claim", { project: "ask-co", session: "s1" });
    assert.equal(c.task.node, "brief");
    const res: any = await rt.handle("desk.submit", { requestId: c.task.requestId, output: JSON.stringify({ needsOwnerInput: { questions: ["Do you deliver or is it collection only?"] } }) });
    assert.equal(res.outcome.result, "task.question");
    const q = (await rt.handle("questions.open", { project: "ask-co" })) as any[];
    assert.deepEqual(q[0].questions, ["Do you deliver or is it collection only?"]);
    await rt.handle("task.answer", { taskId: q[0].taskId, answers: "Collection only, within 5 miles" });
    const again: any = await rt.handle("office.claim", { project: "ask-co", session: "s1" });
    assert.equal(again.task.node, "brief");
    assert.match(again.brief.text, /Collection only, within 5 miles/);
    assert.match(again.brief.text, /Owner intake[\s\S]*Neighbourhood bakery/);
  } finally { await rt.close(); }
});

test("pictures first, code once: logo sheet, home concepts, page sections, design lock, one build, five gates", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_FAIL_REVIEWS: "prototype:1" });
  const ws = path.join(rt.paths.projectsRoot, "design-co");
  const at = (runId: string, gate: string) => until(() => status(rt, runId), (s) => (s.status !== "running" && s.awaiting?.node === gate) || s.escalations.length > 0, 90000).then((s) => { assert.equal(s.awaiting?.node, gate, JSON.stringify(s)); return s; });
  const pages = () => rt.store.get("SELECT COUNT(*) AS n FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path LIKE '%.html'")!.n;
  const decide = (gate: number, more: object = {}) => rt.handle("gate.decide", { project: "design-co", gate, decision: "approve", ...more }) as Promise<any>;
  const pack = () => rt.handle("gate.pack", { project: "design-co" }) as Promise<any>;
  try {
    await rt.handle("project.create", { name: "Design Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "design-co", template: "new-site" })) as any;
    await at(runId, "gate-1");
    await decide(1, { choice: "proof" });

    // Gate 2 is one numbered picture; the owner answers with a number.
    await at(runId, "gate-2");
    const g2 = await pack();
    assert.equal(g2.visuals.length, 1);
    assert.ok(fs.existsSync(g2.visuals[0].file) && g2.visuals[0].file.endsWith(".png"));
    assert.deepEqual(g2.choiceGroups.map((g: any) => [g.id, g.options.map((o: any) => o.id)]), [["logo", ["1", "2", "3", "4", "5", "6"]]]);
    assert.deepEqual(g2.round, { now: 1, of: 3 });
    await assert.rejects(decide(2), /needs the owner's "logo" choice/);
    await assert.rejects(decide(2, { choices: { logo: "9" } }), /Unknown logo choice/);
    await decide(2, { choices: { logo: "2" } });

    // Gate 3 is three home sections as pictures, each on desktop and phone.
    await at(runId, "gate-3");
    const g3 = await pack();
    assert.deepEqual(g3.choiceGroups.map((g: any) => g.id), ["home"]);
    assert.equal(g3.visuals.filter((v: any) => v.group === "home").length, 6);
    assert.deepEqual([g3.choiceGroups[0].options[0].page.length, g3.choiceGroups[0].options[0].motion], [4, "Things stack, nothing else moves"]);
    await decide(3, { choices: { home: "label-wall" } });

    // Gate 4 is the rest of the page for that one concept. The owner rejects one section; the others are kept.
    await at(runId, "gate-4");
    const g4 = await pack();
    assert.deepEqual(g4.sections.map((s: any) => s.id), ["hero", "how", "cakes", "visit"]);
    assert.equal(g4.visuals.filter((v: any) => v.group === "section").length, 8);
    assert.equal(g4.visuals.filter((v: any) => v.group === "motion").length, 1);
    const design = () => JSON.parse(fs.readFileSync(path.join(ws, "design", "ideas", "page-design.json"), "utf8"));
    const before = design();
    assert.equal(before.conceptId, "label-wall");
    await assert.rejects(rt.handle("gate.decide", { project: "design-co", gate: 4, decision: "request_changes", feedback: "x", sections: ["nope"] }), /Unknown section nope/);
    await rt.handle("gate.decide", { project: "design-co", gate: 4, decision: "request_changes", feedback: "Show real cakes", sections: ["cakes"] });
    await until(() => design(), (d) => JSON.stringify(d) !== JSON.stringify(before), 30000);
    await at(runId, "gate-4");
    const after = design();
    assert.deepEqual(after.sections.filter((s: any, i: number) => s.desktopImage !== before.sections[i].desktopImage).map((s: any) => s.id), ["cakes"]);
    assert.deepEqual((await pack()).round, { now: 2, of: 3 });
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM task WHERE workflow_run_id = ? AND node_id = 'home-concepts' AND attempt > 1", runId)!.n, 0);

    // Nothing was written in code while the owner was still choosing.
    assert.equal(pages(), 0);
    await decide(4);

    await at(runId, "gate-5");
    const t = rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = 'prototype' AND kind = 'work'", runId)!;
    const d = (rt.scheduler as any).executor.approvedDirection(t);
    assert.match(d.text, /APPROVED DESIGN/);
    assert.match(d.text, /Label wall/);
    assert.match(d.text, /number 2/);
    assert.match(d.text, /Section plan of the chosen route:\n  1\. hero/);
    assert.match(d.text, /Approved motion "tiers-stack"/);
    assert.ok(d.images.length >= 8);
    // One build and one fix: the critic failed it once (60) and passed the fix (99.6).
    const reviews = rt.store.all(`SELECT r.score, r.outcome, r.scorecard_json, r.rubric_id FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id
      JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = 'design/prototype/index.html' AND r.reviewer_role = 'design-critic' ORDER BY v.version`);
    assert.deepEqual(reviews.map((r) => [r.score, r.outcome]), [[60, "failed"], [99.6, "passed"]]);
    assert.ok(reviews.every((r) => r.rubric_id === "design-v3"));
    assert.equal(t.fix_count, 1);
    assert.equal(pages(), 3); // two builds, and the approved one with its search setup
    const m = JSON.parse(fs.readFileSync(path.join(ws, "qa", "renders", "prototype", "v2", "render-manifest.json"), "utf8"));
    assert.equal(m.blocking, 0, JSON.stringify(m.findings));
    assert.ok(m.motion.facts.desktop.stops.some((x: any) => x.moved > 0) && m.motion.strips.length === 2, JSON.stringify(m.motion));
    // The Humaniser's copy was scored: runtime-measured points plus the checker's judged points, 70 passes.
    const hum = rt.store.get(`SELECT r.score, r.outcome, r.reviewer_role, r.scorecard_json FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id
      JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = 'content/humanised/humanised-copy.json'`)!;
    assert.deepEqual([hum.reviewer_role, hum.outcome, hum.score], ["ux-writer", "passed", 90]);

    const g5 = await pack();
    assert.deepEqual(g5.visuals.map((v: any) => v.group), ["prototype", "prototype", "prototype", "prototype", "approved", "approved", "approved", "approved"]);
    assert.equal((await decide(5)).status, "completed");
    assert.deepEqual(rt.store.all("SELECT gate, decision, choice FROM gate_decision ORDER BY decided_at").map((x) => [x.gate, x.decision, x.choice]),
      [[1, "approve", "proof"], [2, "approve", JSON.stringify({ logo: "2" })], [3, "approve", JSON.stringify({ home: "label-wall" })], [4, "request_changes", null], [4, "approve", null], [5, "approve", null]]);
  } finally { await rt.close(); await closeRenderer(); }
});

test("the Orchestrator can leave out optional stages with a reason, and nothing else", async () => {
  const { rt } = await openRuntime({});
  try {
    await rt.handle("project.create", { name: "Lean Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "lean-co", template: "new-site" })) as any;
    const r = rt.engine.applyStaffing(runId, [
      { node: "tech", why: "No existing site to audit" },
      { node: "competitors", why: "" },
      { node: "market", why: "not needed" },
    ]);
    assert.deepEqual(r.skipped, ["tech"]);
    assert.equal(r.refused.length, 2); // no reason given, and market is not optional
    const s = await until(() => status(rt, runId), (s) => s.status === "awaiting_gate", 40000);
    assert.equal(s.awaiting?.node, "gate-1");
    const tech = rt.store.get("SELECT status FROM task WHERE workflow_run_id = ? AND node_id = 'tech'", runId);
    assert.equal(tech!.status, "skipped");
  } finally { await rt.close(); await closeRenderer(); }
});
