import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fixture, pageHtml } from "../src/models/providers/replay.ts";
import { closeRenderer, renderPage } from "../src/render/render.ts";
import { coversPhrase, hiddenFacts } from "../src/search/check.ts";
import { composeSearchPage, crawlerFiles, pageForSearch } from "../src/search/page.ts";
import { searchDataNames } from "../src/search/sources.ts";
import { openRuntime, status, until } from "./helpers.ts";

const INTAKE = { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders", businessFacts: "Call 044 5550 0142" };
const answer = (schemaId: string) => fixture({ prompt: "", meta: { schemaId, nodeId: "x", projectName: "T", projectDescription: "", attempt: 1 } } as any) as any;
const row = (rt: any, runId: string, node: string) => rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", runId, node)!;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bw-search-"));
const render = async (html: string, target = {}) => {
  const dir = tmp(), file = path.join(dir, "index.html");
  fs.writeFileSync(file, html);
  const m = await renderPage(file, path.join(dir, "out"), null, { search: target });
  return { m, checks: m.findings.filter((f) => f.check.startsWith("search:")).map((f) => f.check.slice(7)) };
};

test("search check: a good page is clean, and each planted problem is found without blocking the design", async () => {
  try {
    const target = { primaryPhrase: "custom cakes in Chennai", domain: "bakery.example" };
    const good = composeSearchPage(pageHtml("Custom Cakes Chennai", "Homepage", 3), {
      title: "Custom cakes in Chennai | Bakery", description: "Custom celebration cakes, eggless on request, ordered on WhatsApp and collected the same day.", lang: "en",
      canonical: "https://bakery.example/", ogTitle: "Bakery", ogDescription: "Cakes", ogImage: "https://bakery.example/share.jpg",
      jsonLd: [{ "@context": "https://schema.org", "@type": "Bakery", name: "Custom Cakes Chennai", address: { "@type": "PostalAddress", streetAddress: "12 High Street" } }], sitemap: [], blockAiTraining: false,
    });
    assert.deepEqual((await render(good, target)).checks, []);

    const bad = good.replace("<title>Custom cakes in Chennai | Bakery</title>", "<title>Welcome to our website</title>")
      .replace('<link rel="canonical" href="https://bakery.example/">', '<link rel="canonical" href="https://preview.example.net/"><meta name="robots" content="noindex">')
      .replace('"@type":"Bakery"', '"@type":"Bakery","telephone":"+91 98765 43210","aggregateRating":{"ratingValue":"4.9","reviewCount":"312"}')
      .replace("<h1>", `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=" alt="Cake" loading="lazy" style="width:200px;height:100px"><h1>`)
      .replace("</main>", `<h4>Prices</h4><p>From [price to be added]</p></main><script src="http://localhost:35729/livereload.js"></script>`);
    const r = await render(bad, target);
    for (const c of ["main-phrase", "canonical", "noindex", "structured-data", "hero-image", "heading-order", "placeholder", "preview-script"]) assert.ok(r.checks.includes(c), `${c} in ${r.checks}`);
    assert.ok(r.m.findings.filter((f) => f.check.startsWith("search:")).every((f) => !f.blocking));
    assert.ok(r.m.findings.some((f) => f.check === "search:placeholder" && f.launch && f.fixBy === "owner"));

    const scripted = `<!doctype html><html lang="en"><head><title>Custom cakes in Chennai</title></head><body><main id="m"></main><script>document.getElementById("m").innerHTML="<h1>Custom cakes in Chennai</h1><p>Every word of this page is written by a script.</p>"</script></body></html>`;
    assert.ok((await render(scripted)).checks.includes("text-in-html"));
  } finally { await closeRenderer(); }
});

test("search helpers: word forms, hidden facts, tool names", () => {
  assert.equal(coversPhrase("Handmade cakes, delivered in Chennai", "cake delivery Chennai"), false);
  assert.equal(coversPhrase("Bakeries in Chennai for custom cakes", "custom cake bakery in chennai"), true);
  assert.equal(coversPhrase("சென்னை கேக்", "சென்னை கேக்"), true);
  const page = { text: "Cake box ₹1,250. Call us: 98765 43210", links: [] };
  assert.deepEqual(hiddenFacts([{ telephone: "+91 9876543210", offers: { price: "1250.00" } }], page), []);
  assert.equal(hiddenFacts([{ "@graph": [{ offers: { price: 999 } }, { reviewBody: "Best ever" }] }], page).length, 2);
  assert.deepEqual(searchDataNames(["Ahrefs", "LLM Pulse", "WebSearch", "Magnific", "beawers_save_search"]), ["Ahrefs", "LLM Pulse"]);
});

test("search setup goes into the head once, leaves the styles alone and cannot break out of its tag", () => {
  const css = `body{background:url("data:image/svg+xml,<svg><title>Icon</title></svg>")}`;
  const html = `<!doctype html><html class="a" lang="fr"><head><meta charset="utf-8"><title>Old</title><meta name="description" content="old"><meta property="og:title" content="old"><style>${css}</style></head><body><h1>Hi</h1><script type="application/ld+json">{"old":1}</script></body></html>`;
  const a = { ...answer("search-page@1"), title: `Cakes & "more" <b>`, canonical: "https://bakery.example/", jsonLd: [{ name: "</script><script>alert(1)</script>" }] };
  const out = composeSearchPage(html, a);
  assert.equal(composeSearchPage(out, a), out, "running it again changes nothing");
  assert.equal((out.replace(css, "").match(/<title>/g) ?? []).length, 1);
  assert.ok(out.includes(css) && out.includes("Cakes &amp; &quot;more&quot; &lt;b&gt;") && !out.includes('{"old":1}') && !out.includes("<script>alert(1)"));
  assert.match(out, /<html class="a" lang="en">/);
  assert.throws(() => composeSearchPage(html, { ...a, edits: [{ find: "nope", replace: "" }] }), /occurs 0 times/);
  assert.ok(!pageForSearch(html).includes("background"));
  const files = crawlerFiles({ ...a, blockAiTraining: true, sitemap: ["/menu", "https://elsewhere.example/"] });
  assert.match(files["robots.txt"], /User-agent: GPTBot[\s\S]*Disallow: \/\n\nUser-agent: \*\nAllow: \//);
  assert.ok(!files["robots.txt"].includes("OAI-SearchBot"));
  assert.ok(files["sitemap.xml"].includes("https://bakery.example/menu") && !files["sitemap.xml"].includes("elsewhere"));
  assert.deepEqual(crawlerFiles({ ...a, canonical: null }), {});
});

test("offline run: plan and answers reach the writer, the built page gets its search setup, and a design change goes to the designer", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_BROKEN_PAGES: "search-setup:1" });
  try {
    await rt.handle("project.create", { name: "Seek Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "seek-co", template: "new-site" })) as any;
    for (const [i, c] of [{ choice: "proof" }, { choices: { logo: "1" } }, { choices: { home: "signal-tower" } }, {}].entries()) {
      await until(() => status(rt, runId), (s) => s.awaiting?.node === `gate-${i + 1}`, 60000);
      await rt.handle("gate.decide", { project: "seek-co", gate: i + 1, decision: "approve", ...c });
    }
    const s = await until(() => status(rt, runId), (x) => x.awaiting?.node === "gate-5" || x.escalations.length > 0, 60000);
    assert.equal(s.awaiting?.node, "gate-5", JSON.stringify(s));
    const pack = (t: any) => (rt.scheduler as any).executor.contextPack(t).text as string;
    for (const f of ["search-plan.json", "answer-sheet.json"]) assert.ok(pack(row(rt, runId, "copy")).includes(f), f);
    for (const f of ["search-plan.json", "answer-sheet.json"]) assert.ok(pack(row(rt, runId, "experience")).includes(f), `experience: ${f}`);
    assert.match(pack(row(rt, runId, "prototype")), /search-plan\.json/);
    const setup = pack(row(rt, runId, "search-setup"));
    assert.ok(/<h1>Seek Co<\/h1>/.test(setup) && !setup.includes("box-sizing") && !setup.includes("APPROVED DESIGN"));
    const page = fs.readFileSync(path.join(rt.paths.projectsRoot, "seek-co", "seo", "page", "index.html"), "utf8");
    assert.ok(page.includes("<title>Seek Co | Custom cakes in Chennai</title>") && page.includes('"@type":"Bakery"'));
    // The first answer tried to restyle the headline. It went back in the same sitting and never reached the owner's page.
    assert.ok(!page.includes("200px"));
    assert.match(rt.store.all("SELECT error FROM agent_run WHERE task_id = ?", row(rt, runId, "search-setup").id).map((r: any) => r.error).join(), /changed the approved design/);
    assert.equal(rt.store.get("SELECT r.reviewer_role FROM review r JOIN artifact_version v ON v.id = r.artifact_version_id JOIN artifact a ON a.id = v.artifact_id WHERE a.relative_path = 'seo/page/index.html'")!.reviewer_role, "seo-qa");
    const g5: any = await rt.handle("gate.pack", { project: "seek-co" });
    const todo = JSON.stringify(g5.beforeLaunch);
    assert.ok(/phone number/.test(todo) && /web address is not known/.test(todo) && /Search Console/.test(todo), todo);

    await rt.handle("gate.decide", { project: "seek-co", gate: 5, decision: "request_changes", feedback: "Bigger cakes" });
    assert.match(row(rt, runId, "prototype").feedback_json, /Bigger cakes/);
    assert.equal(row(rt, runId, "search-setup").feedback_json, null);
    await until(() => status(rt, runId), (x) => x.awaiting?.node === "gate-5", 60000);
    assert.equal(row(rt, runId, "search-setup").attempt, 2);
    assert.equal(((await rt.handle("gate.decide", { project: "seek-co", gate: 5, decision: "approve" })) as any).status, "completed");
  } finally { await rt.close(); await closeRenderer(); }
});

test("your agent: search steps need saved searches, and invented numbers are sent back", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await rt.handle("project.create", { name: "Proof Co", intake: INTAKE });
    const { runId } = (await rt.handle("workflow.start", { project: "proof-co", template: "new-site" })) as any;
    rt.store.run("UPDATE task SET status = 'approved' WHERE workflow_run_id = ? AND node_id IN ('brief','market','tech','competitors')", runId);
    rt.store.run("UPDATE task SET status = 'ready' WHERE workflow_run_id = ? AND node_id = 'search'", runId);
    const c: any = await rt.handle("office.claim", { project: "proof-co", session: "A", role: "keyword-researcher", tools: ["WebSearch", "Ahrefs"] });
    assert.deepEqual(c.yourSearchTools, ["Ahrefs"]);
    assert.match(c.howToWork.join("\n"), /spend the owner's paid allowance/);
    const taskId = c.task.taskId;
    await rt.handle("office.clockIn", { taskId });
    const step = async () => { const n: any = await rt.handle("office.nextStep", { taskId }); return n.done ? null : n.step.id; };
    const submit = (stepId: string) => rt.handle("office.submitStep", { taskId, stepId, output: "Notes on what this step produced." });
    await submit((await step())!);
    assert.equal(await step(), "expand");
    await assert.rejects(submit("expand") as any, /at least 5 search records/);
    const results = [1, 2, 3].map((i) => ({ title: `Result ${i}`, url: `https://example.com/${i}` }));
    const save = (phrase: string, more = {}) => rt.handle("office.saveSearch", { taskId, phrase, country: "India", source: "web search", results, ...more }) as Promise<any>;
    await assert.rejects(save("cakes", { source: "my own knowledge" }), /really used/);
    await assert.rejects(save("cakes", { results: [] }), /at least 3 results/);
    await assert.rejects(save("cakes", { volume: 900 }), /does not show search volume/);
    for (const p of ["cakes", "cakes", "custom cakes", "eggless cakes", "cake shop"]) await save(p);
    await assert.rejects(submit("expand") as any, /the runtime has 4/);
    const kept = await save("T price", { source: "Ahrefs", volume: 900 });
    assert.equal(JSON.parse(fs.readFileSync(path.join(rt.paths.projectsRoot, "proof-co", kept.saved), "utf8")).volume, 900);
    for (let id: string | null = "expand"; id; id = await step()) await submit(id);

    const out = answer("keyword-clusters@1");
    Object.assign(out.clusters[1], { volume: 5000, volumeSource: "Ahrefs" });
    Object.assign(out.clusters[0], { volume: 900, volumeSource: "Ahrefs" });
    const back: any = await rt.handle("desk.submit", { requestId: c.task.requestId, output: JSON.stringify(out) });
    assert.equal(back.outcome.result, "needs_fix");
    assert.match(back.outcome.problems, /no saved search gives the volume 5000/);
    assert.ok(!/volume 900/.test(back.outcome.problems));

    // The owner's phone number passes, any other is sent back.
    const t = row(rt, runId, "answers"), ex = (rt.scheduler as any).executor;
    const sheet = answer("answer-sheet@1");
    assert.equal(await ex.verifyOutput(t, "answer-sheet@1", { ...sheet, entity: { ...sheet.entity, phone: "+91 44 5550 0142" } }), null);
    assert.match(await ex.verifyOutput(t, "answer-sheet@1", { ...sheet, entity: { ...sheet.entity, phone: "+91 98765 43210" } }), /entity\.phone/);
  } finally { await rt.close(); }
});
