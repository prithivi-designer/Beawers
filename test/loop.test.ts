import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture } from "../src/models/providers/replay.ts";
import { closeRenderer, driftFindings } from "../src/render/render.ts";
import { openRuntime, status, until } from "./helpers.ts";

const INTAKE = { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" };
const page = "design/prototype/index.html";
const row = (rt: any, runId: string, node: string) => rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", runId, node)!;

async function start(rt: any, name: string, template = "new-site") {
  await rt.handle("project.create", { name, intake: INTAKE });
  return ((await rt.handle("workflow.start", { project: name.toLowerCase().replace(/ /g, "-"), template })) as any).runId as string;
}

/** Approves gates 1 to 4 with the first choices, so the page gets built. */
async function toBuild(rt: any, runId: string, project: string) {
  const choices: any[] = [{ choice: "proof" }, { choices: { logo: "1" } }, { choices: { home: "signal-tower" } }, {}];
  for (const [i, c] of choices.entries()) {
    await until(() => status(rt, runId), (s) => s.awaiting?.node === `gate-${i + 1}`, 60000);
    await rt.handle("gate.decide", { project, gate: i + 1, decision: "approve", ...c });
  }
}

test("a page that keeps failing is built twice, never a third time; the owner sees the best version and accepts it", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_FAIL_REVIEWS: "prototype:9" });
  try {
    const runId = await start(rt, "Loop Co");
    await toBuild(rt, runId, "loop-co");
    await until(() => row(rt, runId, "prototype").status, (s) => s === "blocked", 60000);
    await new Promise((r) => setTimeout(r, 1500));
    const versions = () => rt.store.get("SELECT COUNT(*) AS n FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = ?", page)!.n;
    assert.equal(versions(), 2);
    assert.match(row(rt, runId, "prototype").blocked_reason, /^owner decision needed after 2 versions/);
    // Make version 1 the better one, so accepting has to bring it back.
    rt.store.run("UPDATE review SET score = 74 WHERE reviewer_role = 'design-critic' AND artifact_version_id IN (SELECT v.id FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE v.version = 1 AND a.relative_path LIKE 'design/prototype/%')");
    const pack: any = await rt.handle("version.pack", { project: "loop-co" });
    assert.equal(pack.waiting.length, 1);
    assert.equal(pack.waiting[0].best.version, 1);
    assert.equal(pack.waiting[0].tried.length, 2);
    assert.ok(pack.waiting[0].best.stillWrong.length >= 1);
    assert.ok(pack.visuals.length >= 1 && pack.visuals.every((v: any) => fs.existsSync(v.file)));
    const res: any = await rt.handle("version.decide", { taskId: pack.waiting[0].taskId, decision: "accept" });
    assert.equal(res.fromVersion, 1);
    const s = await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-5", 20000);
    assert.equal(s.awaiting.node, "gate-5");
    const one = rt.store.all("SELECT v.version, v.sha256, v.status FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = ? ORDER BY v.version", page);
    assert.deepEqual(one.map((v: any) => v.version), [1, 2, 3]);
    assert.equal(one[2].sha256, one[0].sha256);
    assert.equal(one[2].status, "approved");
    const g5: any = await rt.handle("gate.pack", { project: "loop-co" });
    assert.ok(g5.visuals.some((v: any) => v.group === "prototype"), "the accepted version has its screenshots");
    assert.equal(((await rt.handle("gate.decide", { project: "loop-co", gate: 5, decision: "approve" })) as any).status, "completed");
  } finally { await rt.close(); await closeRenderer(); }
});

test("'fix it once more' is exactly one more version, with the owner's words, and then it asks again", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_FAIL_REVIEWS: "market:9" });
  try {
    const runId = await start(rt, "Once Co");
    await until(() => row(rt, runId, "market").status, (s) => s === "blocked", 30000);
    assert.equal(row(rt, runId, "market").attempt, 2);
    await rt.handle("version.decide", { taskId: row(rt, runId, "market").id, decision: "fix", guidance: "Name the prices" });
    await until(() => row(rt, runId, "market"), (t: any) => t.status === "blocked" && t.attempt === 3, 30000);
    const pack: any = await rt.handle("version.pack", { project: "once-co" });
    assert.equal(pack.waiting[0].tried.length, 3);
    await rt.handle("version.decide", { taskId: row(rt, runId, "market").id, decision: "stop" });
    assert.equal((await status(rt, runId)).status, "cancelled");
  } finally { await rt.close(); }
});

test("a page problem Beawers can measure is fixed in the same sitting, before any review is spent on it", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_BROKEN_PAGES: "prototype:1" });
  try {
    const runId = await start(rt, "Broken Co");
    await toBuild(rt, runId, "broken-co");
    await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-5" || s.escalations.length > 0, 60000);
    const t = row(rt, runId, "prototype");
    assert.deepEqual([t.status, t.attempt, t.fix_count], ["approved", 1, 0]);
    assert.equal(rt.store.get("SELECT COUNT(*) AS n FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = ? AND r.outcome = 'failed'", page)!.n, 0);
  } finally { await rt.close(); await closeRenderer(); }
});

test("a page still broken after that is failed by Visual QA, and the Design Critic never sees it", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_BROKEN_PAGES: "prototype:2" });
  try {
    const runId = await start(rt, "Qa Co");
    await toBuild(rt, runId, "qa-co");
    await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-5" || s.escalations.length > 0, 60000);
    const rows = rt.store.all(`SELECT v.version, r.reviewer_role, r.outcome FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id
      JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = ? ORDER BY v.version, r.created_at`, page);
    assert.deepEqual(rows.map((r: any) => [r.version, r.reviewer_role, r.outcome]), [[1, "visual-qa", "failed"], [2, "visual-qa", "passed"], [2, "design-critic", "passed"]]);
  } finally { await rt.close(); await closeRenderer(); }
});

test("rounds of pictures are limited to three unless the owner asks for one more", async () => {
  const { rt } = await openRuntime();
  try {
    const runId = await start(rt, "Rounds Co");
    await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-1", 30000);
    await rt.handle("gate.decide", { project: "rounds-co", gate: 1, decision: "approve", choice: "proof" });
    const again = (more = {}) => rt.handle("gate.decide", { project: "rounds-co", gate: 2, decision: "request_changes", feedback: "Simpler", ...more });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-2", 30000);
      await again();
      await until(() => row(rt, runId, "logo-sheet"), (t: any) => t.attempt === attempt + 1 && t.status === "completed", 30000);
    }
    await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-2", 30000);
    assert.deepEqual(((await rt.handle("gate.pack", { project: "rounds-co" })) as any).round, { now: 3, of: 3 });
    await assert.rejects(again() as any, /round/i);
    await again({ extraRound: true });
    await until(() => row(rt, runId, "logo-sheet"), (t: any) => t.attempt === 4, 30000);
  } finally { await rt.close(); }
});

/** Plays the owner's agent on one claimed task. */
async function doTask(rt: any, c: any, answer?: any) {
  const taskId = c.task.taskId;
  await rt.handle("office.clockIn", { taskId });
  const steps: string[] = [];
  for (;;) {
    const n: any = await rt.handle("office.nextStep", { taskId });
    if (n.done) break;
    steps.push(n.step.id);
    for (const r of n.step.requires ?? []) for (let i = 0; i < r.min; i++) rt.store.run("INSERT INTO task_evidence (id, task_id, kind, ref, at) VALUES (?, ?, ?, ?, ?)", `e_${Math.random()}`, taskId, r.evidence[0], `https://${c.task.node === "logo-sheet" ? "logosystem.co" : "minimal.gallery"}/${i}`, new Date().toISOString());
    await rt.handle("office.submitStep", { taskId, stepId: n.step.id, output: `Output for ${n.step.title}, written by the test agent.` });
  }
  const res: any = await rt.handle("desk.submit", { requestId: c.task.requestId, output: JSON.stringify(answer ?? fixture({ prompt: "", meta: { schemaId: c.task.output, projectName: "T", projectDescription: "", attempt: 1 } } as any)) });
  return { steps, res };
}
const pass = (c: any) => ({ outcome: "passed", score: 88, checklist: [...c.brief.text.matchAll(/^- \[(\S+)\]/gm)].map((m: any) => ({ id: m[1], passed: true })), findings: [] });

test("your agent: a failed review means one fix step, not the whole handbook again", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await start(rt, "Fix Co");
    const claim = (kind: string, session: string) => rt.handle("office.claim", { project: "fix-co", session, kind }) as Promise<any>;
    const first = await doTask(rt, await claim("work", "A"));
    assert.ok(first.steps.length >= 5);
    const r = await claim("review", "B");
    const last = first.steps.at(-1);
    await doTask(rt, r, { outcome: "failed", score: 50, checklist: [], weakStep: last, findings: [{ severity: "major", category: "specificity", description: "The audience is vague", expected: "Name them" }] });
    const again = await until(() => claim("work", "A"), (c) => c.claimed, 10000);
    assert.equal(again.task.node, "brief");
    assert.match(again.brief.text, /THIS IS A FIX/);
    assert.match(again.brief.text, /The audience is vague/);
    const fix = await doTask(rt, again);
    assert.deepEqual(fix.steps, ["targeted-fix"]);
    // A second failure stops and asks the owner. Nothing is claimable, and the claim answer says what to do.
    const r2 = await until(() => claim("review", "B"), (c) => c.claimed, 10000);
    await doTask(rt, r2, { outcome: "failed", score: 55, checklist: [], findings: [{ severity: "major", category: "specificity", description: "Still vague", expected: "Name them" }] });
    const none = await claim("work", "A");
    assert.equal(none.claimed, false);
    assert.equal(none.waitingForOwner.versions[0].node, "brief");
    assert.match(none.next, /beawers_version_pack/);
  } finally { await rt.close(); }
});

test("your agent: finished steps survive an owner question and an unusable answer", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await start(rt, "Keep Co");
    const c: any = await rt.handle("office.claim", { project: "keep-co", session: "A" });
    const { steps } = await doTask(rt, c, { needsOwnerInput: { questions: ["Delivery or collection?"] } });
    assert.ok(steps.length > 1);
    await rt.handle("task.answer", { taskId: c.task.taskId, answers: "Collection" });
    const again: any = await until(() => rt.handle("office.claim", { project: "keep-co", session: "A" }) as any, (x: any) => x.claimed, 10000);
    assert.deepEqual((await doTask(rt, again)).steps, []);
  } finally { await rt.close(); }
});

test("your agent: a picture stage takes real pictures, drawn in code or from an image tool, and nothing else", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    const runId = await start(rt, "Pics Co");
    // Put the run after Gate 1 by hand.
    const ready = (node: string) => rt.store.run("UPDATE task SET status = 'ready' WHERE workflow_run_id = ? AND node_id = ?", runId, node);
    rt.store.run("UPDATE task SET status = 'approved' WHERE workflow_run_id = ? AND node_id IN ('brief','market','search','tech','competitors','synthesis','gate-1','design-refs')", runId);
    ready("logo-sheet");
    const claim = (tools: string[]) => rt.handle("office.claim", { project: "pics-co", session: "A", tools }) as Promise<any>;
    const yes = await claim(["WebSearch"]);
    assert.match(yes.howToWork.join(" "), /no image tool, and you do not need one/);
    assert.equal(yes.task.node, "logo-sheet");
    // An answer that names a picture nobody made is refused.
    const { res } = await doTask(rt, yes);
    assert.match(JSON.stringify(res), /no such picture/);
    // A picture generated on the agent's own computer can be saved by its path or as data; a drawing cannot.
    const png = path.join(rt.paths.projectsRoot, "..", "sheet.png");
    const { default: sharp } = await import("sharp");
    await sharp({ create: { width: 1200, height: 800, channels: 3, background: "#FFF7EC" } }).png().toFile(png);
    const saved: any = await rt.handle("office.saveImageUrl", { taskId: yes.task.taskId, url: png, name: "logo sheet", generator: "Magnific", prompt: "a sheet of nine logos" });
    assert.match(JSON.stringify(saved), /design\/pictures\/logo-sheet\//);
    await assert.rejects(rt.handle("office.saveImageUrl", { taskId: yes.task.taskId, url: png, name: "x", generator: "drawn as SVG", prompt: "p" }) as any, /beawers_draw_picture/);
    await assert.rejects(rt.handle("office.saveImageUrl", { taskId: yes.task.taskId, url: `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>").toString("base64")}`, name: "x", generator: "Magnific", prompt: "p" }) as any);
    // The same stage without any image tool: draw the sheet in code, and the answer is accepted.
    const cells = Array.from({ length: 6 }, (_, i) => `<circle cx="${250 + (i % 3) * 500}" cy="${250 + Math.floor(i / 3) * 500}" r="${80 + i * 12}" fill="#7A3E1D"/>`).join("");
    const drawn: any = await rt.handle("office.drawPicture", { taskId: yes.task.taskId, name: "logo sheet", size: "sheet", html: `<!doctype html><body style="margin:0;background:#FFF7EC"><svg width="1500" height="1000">${cells}</svg></body>` });
    const [{ requestId }] = (await rt.handle("desk.list", {})) as any[];
    const answer = { ...(fixture({ prompt: "", meta: { schemaId: "logo-sheet@1", projectName: "T", projectDescription: "", attempt: 1 } } as any) as any), sheetImage: drawn.picture };
    const done: any = await rt.handle("desk.submit", { requestId, output: JSON.stringify(answer) });
    assert.equal(done.outcome.result, "task.output", JSON.stringify(done));
  } finally { await rt.close(); }
});

test("your agent: the session that built a page cannot claim its reviews", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    const runId = await start(rt, "Own Co");
    // Put the run just before the build by hand.
    rt.store.run("UPDATE task SET status = 'approved' WHERE workflow_run_id = ? AND node_id NOT IN ('prototype','gate-5')", runId);
    rt.store.run("UPDATE task SET status = 'ready' WHERE workflow_run_id = ? AND node_id = 'prototype'", runId);
    const built = await doTask(rt, await rt.handle("office.claim", { project: "own-co", session: "A" }));
    assert.equal(built.res.outcome.result, "task.output", JSON.stringify(built.res));
    const own: any = await rt.handle("office.claim", { project: "own-co", session: "A" });
    assert.equal(own.claimed, false);
    assert.match(own.message, /cannot review your own page/);
    const other: any = await rt.handle("office.claim", { project: "own-co", session: "B", kind: "review" });
    assert.deepEqual([other.task.node, other.task.kind, other.task.role], ["prototype", "review", "visual-qa"]);
  } finally { await rt.close(); await closeRenderer(); }
});

test("drift: a page in other fonts or colours than the approved design is flagged; the approved ones are not", () => {
  const lock: any = { colors: [{ name: "a", hex: "#7A3E1D" }, { name: "b", hex: "#FFF7EC" }, { name: "c", hex: "#1D1A17" }], fonts: { display: "Fraunces", body: "Karla", accent: null } };
  const text = [{ hex: "#1e1b18", share: 1, selector: "p" }];
  const good: any = { h1Font: "fraunces", fonts: [{ family: "fraunces", share: 0.2, selector: "h1" }, { family: "karla", share: 0.8, selector: "p" }], backgrounds: [{ hex: "#fff7ec", share: 0.9, selector: "body" }, { hex: "#abcdef", share: 0.02, selector: ".tiny" }], textColors: text };
  assert.deepEqual(driftFindings(good, lock), []);
  const bad: any = { h1Font: "inter", fonts: [{ family: "inter", share: 1, selector: "h1" }], backgrounds: [{ hex: "#6d28d9", share: 0.4, selector: ".hero" }], textColors: text };
  assert.deepEqual(driftFindings(bad, lock).map((f) => [f.check, f.selector, f.blocking]), [["approved-font", "h1", true], ["approved-font", "h1", true], ["approved-colour", ".hero", true]]);
});

test("reference links the owner gives are saved and reach the design roles", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    const runId = await start(rt, "Refs Co");
    await rt.handle("project.addReferences", { project: "refs-co", references: [{ url: "https://example.com/lovely", note: "the big type" }] });
    const text = (rt.scheduler as any).executor.referencesFor("design-researcher", row(rt, runId, "brief").project_id);
    assert.match(text, /https:\/\/example\.com\/lovely — the big type/);
  } finally { await rt.close(); }
});

test("a project started before version 0.5 still runs to its end, with its old idea boards at Gate 2", async () => {
  const { rt } = await openRuntime({ OLD_TEMPLATE: "1", BEAWERS_REPLAY_FAIL_REVIEWS: "concept-b:9" });
  try {
    const runId = await start(rt, "Old Co", "new-site-0-4");
    await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-1", 30000);
    await rt.handle("gate.decide", { project: "old-co", gate: 1, decision: "approve", choice: "proof" });
    await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-2", 60000);
    const pack: any = await rt.handle("gate.pack", { project: "old-co" });
    assert.deepEqual(pack.choiceGroups.map((g: any) => g.id), ["logo", "ui", "references"]);
    for (const o of pack.choiceGroups[1].options) assert.ok(pack.visuals.some((v: any) => v.optionId === o.id && fs.existsSync(v.file)), o.id);
    await rt.handle("gate.decide", { project: "old-co", gate: 2, decision: "approve", choices: { logo: "bubble-tier", ui: "signal-tower" } });
    // Bela's situation: a concept was given up on in the old wording. The owner can now take its best version.
    const b = await until(() => row(rt, runId, "concept-b"), (t: any) => t.status === "blocked", 90000);
    rt.store.run("UPDATE task SET blocked_reason = 'escalated to creative-director: independent review failed (score 60)' WHERE id = ?", b.id);
    assert.equal(((await rt.handle("version.pack", { project: "old-co" })) as any).waiting[0].node, "concept-b");
    await rt.handle("version.decide", { taskId: b.id, decision: "accept" });
    const s = await until(() => status(rt, runId), (s) => s.awaiting?.node === "gate-3" || s.escalations.length > 0, 90000);
    assert.equal(s.awaiting?.node, "gate-3", JSON.stringify(s));
    assert.match((rt.scheduler as any).executor.approvedDirection(row(rt, runId, "prototype")).text, /Signal tower/);
    assert.equal(((await rt.handle("gate.decide", { project: "old-co", gate: 3, decision: "approve" })) as any).status, "completed");
  } finally { await rt.close(); await closeRenderer(); }
});
