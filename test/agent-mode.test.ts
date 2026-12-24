import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "../src/models/providers/replay.ts";
import { openRuntime, status, until } from "./helpers.ts";

const INTAKE = { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" };

/** Plays the user's own agent: claim a task, work every step, hand in the final answer. */
async function doTask(rt: any, claim: any, opts: { stopBeforeFinal?: boolean } = {}) {
  const t = claim.task;
  await rt.handle("office.clockIn", { taskId: t.taskId });
  for (;;) {
    const n: any = await rt.handle("office.nextStep", { taskId: t.taskId });
    if (n.done) break;
    // A step that needs proof of real work gets it, as a real agent would by calling the design tools.
    for (const r of n.step.requires ?? []) for (let i = 0; i < r.min; i++) rt.store.run("INSERT INTO task_evidence (id, task_id, kind, ref, at) VALUES (?, ?, ?, ?, ?)", `e_${Math.random()}`, t.taskId, r.evidence[0], `https://minimal.gallery/${i}`, new Date().toISOString());
    await rt.handle("office.submitStep", { taskId: t.taskId, stepId: n.step.id, output: `Output for ${n.step.title}: ${n.step.produce}, written by the test agent.` });
  }
  if (opts.stopBeforeFinal) return null;
  const answer = t.kind === "review"
    ? { outcome: "passed", score: 88, checklist: [...claim.brief.text.matchAll(/^- \[(\S+)\]/gm)].map((m: any) => ({ id: m[1], passed: true })), findings: [] }
    : fixture({ meta: { schemaId: t.output, projectName: "Test Project", projectDescription: "" } } as any);
  return rt.handle("desk.submit", { requestId: t.requestId, output: JSON.stringify(answer) });
}

/** Claims work under one session and reviews under another, until nothing is ready. */
async function runAll(rt: any, project: string, sessions: { work: string; review: string }) {
  for (let i = 0; i < 40; i++) {
    let c: any = await rt.handle("office.claim", { project, session: sessions.work, kind: "work" });
    if (!c.claimed) c = await rt.handle("office.claim", { project, session: sessions.review, kind: "review" });
    if (!c.claimed) return;
    await doTask(rt, c);
  }
  throw new Error("too many tasks");
}

test("your own agent claims tasks: nothing starts by itself, steps are enforced, and the run reaches Gate 1", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await rt.handle("project.create", { name: "Agent Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "agent-co", template: "new-site" })) as any;
    await new Promise((r) => setTimeout(r, 700));
    // The backend starts no model: the first task just waits to be claimed.
    assert.equal(rt.store.get("SELECT status FROM task WHERE workflow_run_id = ? AND node_id = 'brief'", runId)!.status, "ready");
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM agent_run")!.n, 0);

    const c: any = await rt.handle("office.claim", { project: "agent-co", session: "chat-1", tools: ["WebSearch", "Magnific MCP"] });
    assert.equal(c.claimed, true);
    assert.equal(c.task.role, "project-director");
    assert.deepEqual(c.yourMediaTools, ["Magnific MCP"]);
    assert.equal(rt.store.get("SELECT claimed_by FROM task WHERE id = ?", c.task.taskId)!.claimed_by, "chat-1");
    // The final answer is refused until every step is done.
    await assert.rejects(rt.handle("desk.submit", { requestId: c.task.requestId, output: "{}" }), /have not finished your steps/);
    // A step cannot be skipped or faked with a trivial output.
    const first: any = await rt.handle("office.nextStep", { taskId: c.task.taskId });
    await assert.rejects(rt.handle("office.submitStep", { taskId: c.task.taskId, stepId: first.step.id, output: "done" }), /empty or too short/);
    await doTask(rt, c);

    await runAll(rt, "agent-co", { work: "chat-1", review: "chat-1" });
    const s = await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    // One session did the work and the reviews: recorded as not independent, and the gate says so.
    assert.match(s.awaiting.reason, /same Claude Desktop chat, not independently/);
    assert.ok(rt.store.all("SELECT independent FROM review").every((r) => r.independent === 0));
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM agent_run WHERE provider <> 'agent'")!.n, 0);
  } finally { await rt.close(); }
});

test("reviews claimed in another session are independent; a self-review is flagged and can be refused", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await rt.handle("project.create", { name: "Two Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "two-co", template: "new-site" })) as any;
    const w: any = await rt.handle("office.claim", { project: "two-co", session: "A", kind: "work" });
    await doTask(rt, w);
    // The QA Lead review of the brief: session A is offered it last, with a warning, and can refuse it.
    const none: any = await rt.handle("office.claim", { project: "two-co", session: "A", kind: "review", independentOnly: true });
    assert.equal(none.claimed, false);
    const self: any = await rt.handle("office.claim", { project: "two-co", session: "A", kind: "review" });
    assert.match(self.independence, /NOT independent/);
    await rt.handle("office.release", { taskId: self.task.taskId });
    await until(() => rt.store.get("SELECT status FROM task WHERE id = ?", self.task.taskId)!.status, (x) => x === "ready", 5000);
    // Another session takes it, and the review counts.
    await runAll(rt, "two-co", { work: "A", review: "B" });
    await until(() => status(rt, runId), (s) => s.status === "awaiting_gate");
    const rows = rt.store.all("SELECT independent FROM review");
    assert.ok(rows.length >= 5 && rows.every((r) => r.independent === 1), JSON.stringify(rows));
  } finally { await rt.close(); }
});

test("a claimed task whose agent goes silent is released back to the queue", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await rt.handle("project.create", { name: "Idle Co", intake: INTAKE });
    await rt.handle("workflow.start", { project: "idle-co", template: "new-site" });
    const c: any = await rt.handle("office.claim", { project: "idle-co", session: "gone" });
    rt.store.run("UPDATE task SET last_agent_at = ? WHERE id = ?", new Date(Date.now() - 3 * 3600_000).toISOString(), c.task.taskId);
    await until(() => rt.store.get("SELECT status, claimed_by FROM task WHERE id = ?", c.task.taskId)!, (t) => t.status === "ready" && t.claimed_by === null, 8000);
    assert.ok(rt.events.since(0).some((e) => e.type === "task.released"));
    const again: any = await rt.handle("office.claim", { project: "idle-co", session: "back" });
    assert.equal(again.claimed, true);
  } finally { await rt.close(); }
});

test("evidence rules: reference pages must come from the assigned galleries, and a media tool must be used when the agent has one", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent", OLD_TEMPLATE: "1" });
  try {
    await rt.handle("project.create", { name: "Evidence Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "evidence-co", template: "new-site-0-4" })) as any;
    // Hand-drive two design tasks as if the owner had passed the gates.
    const put = (node: string, tools: string[]) => {
      const t = rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ?", runId, node)!;
      rt.store.run("UPDATE task SET status = 'running', claimed_by = 's', client_tools_json = ? WHERE id = ?", JSON.stringify(tools), t.id);
      return t.id as string;
    };
    const evidence = (taskId: string, kind: string, ref: string) =>
      rt.store.run("INSERT INTO task_evidence (id, task_id, kind, ref, at) VALUES (?, ?, ?, ?, ?)", `e_${Math.random()}`, taskId, kind, ref, new Date().toISOString());
    const walk = async (taskId: string, until_: string) => {
      for (;;) {
        const n: any = await rt.handle("office.nextStep", { taskId });
        if (n.step.id === until_) return n;
        await rt.handle("office.submitStep", { taskId, stepId: n.step.id, output: `Output for ${n.step.title}, written by the test agent.` });
      }
    };

    // Design Researcher: the capture step needs 2 pages from its galleries or the owner's links, and 5 different live sites studied.
    const d = put("design-refs", []);
    await walk(d, "capture");
    for (const u of ["https://minimal.gallery/a"]) evidence(d, "capture", u);
    for (const u of ["https://example.com/1", "https://competitor.test/2", "https://random.site/3"]) evidence(d, "capture", u);
    await assert.rejects(rt.handle("office.submitStep", { taskId: d, stepId: "capture", output: "Captured eight pages for the board." }), /at least 2 capture records from your reference galleries[\s\S]*has 1/);
    evidence(d, "capture", "https://minimal.gallery/f");
    for (const u of ["https://a.test/", "https://b.test/", "https://c.test/", "https://d.test/", "https://www.a.test/again"]) evidence(d, "study", u);
    await assert.rejects(rt.handle("office.submitStep", { taskId: d, stepId: "capture", output: "Studied five pages for the board." }), /at least 5 study records of different sites[\s\S]*has 4[\s\S]*beawers_study_site/);
    evidence(d, "study", "https://e.test/");
    assert.equal(((await rt.handle("office.submitStep", { taskId: d, stepId: "capture", output: "Captured eight pages for the board." })) as any).saved, true);

    // Visual Designer with a media tool: the produce step needs a generated asset, not a stock photo.
    const a = put("concept-a", ["WebSearch", "Magnific MCP"]);
    const clock: any = await rt.handle("office.clockIn", { taskId: a });
    assert.ok(clock.evidenceRequired.some((x: string) => /generated/.test(x)));
    await walk(a, "produce");
    evidence(a, "image", "unsplash:abc");
    await assert.rejects(rt.handle("office.submitStep", { taskId: a, stepId: "produce", output: "Produced the hero and product images." }), /generated or drawn record[\s\S]*beawers_save_image_url/);
    evidence(a, "generated", "https://cdn.example.com/hero.png");
    assert.equal(((await rt.handle("office.submitStep", { taskId: a, stepId: "produce", output: "Produced the hero and product images." })) as any).saved, true);

    // The same step without any media tool needs a free stock image instead.
    const b = put("concept-b", ["WebSearch"]);
    await walk(b, "produce");
    await assert.rejects(rt.handle("office.submitStep", { taskId: b, stepId: "produce", output: "Produced the hero and product images." }), /image or drawn record/);
    evidence(b, "image", "openverse:xyz");
    assert.equal(((await rt.handle("office.submitStep", { taskId: b, stepId: "produce", output: "Produced the hero and product images." })) as any).saved, true);
  } finally { await rt.close(); }
});
