import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openRuntime } from "./helpers.ts";

const INTAKE = { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" };

async function runningTask(rt: any, node: string) {
  await rt.handle("project.create", { name: "Tools Co", intake: INTAKE });
  const { runId } = (await rt.handle("workflow.start", { project: "tools-co", template: "new-site" })) as any;
  const t = rt.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ?", runId, node);
  rt.store.run("UPDATE task SET status = 'running' WHERE id = ?", t.id);
  return { t, ws: path.join(rt.paths.projectsRoot, "tools-co") };
}

test("logo pipeline: clean SVG, PNG sizes, favicon, PDF and previews, recorded as assets", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_DELAY_MS: "60000" });
  try {
    const { t, ws } = await runningTask(rt, "logo-final");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><circle cx="100" cy="100" r="80" fill="#7A3E1D"/><path d="M60 110 Q100 40 140 110" stroke="#FFF7EC" stroke-width="14" fill="none"/></svg>`;
    const r: any = await rt.handle("office.saveLogo", { taskId: t.id, name: "Warm workshop", svg });
    for (const f of ["logo.svg", "logo-1024.png", "logo-16.png", "logo.pdf", "preview-light.png", "preview-dark.png", "preview-favicon.png", "preview-mono.png"]) {
      assert.ok(fs.existsSync(path.join(ws, r.files[f])), f);
    }
    assert.ok(fs.readFileSync(path.join(ws, r.files["logo.pdf"])).subarray(0, 4).toString() === "%PDF");
    assert.equal(r.folder, "brand/logo/warm-workshop/primary");
    assert.ok(rt.store.get("SELECT COUNT(*) AS n FROM asset WHERE kind = 'logo'")!.n >= 12);
    await assert.rejects(rt.handle("office.saveLogo", { taskId: t.id, name: "x", svg: `<svg><script>alert(1)</script></svg>` }), /cannot contain scripts/);
  } finally { await rt.close(); }
});

test("tools are granted per employee, and private addresses are refused", async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_DELAY_MS: "60000" });
  try {
    const { t } = await runningTask(rt, "market");
    assert.deepEqual(await rt.handle("office.tools", { taskId: t.id }), []);
    await assert.rejects(rt.handle("office.capturePage", { taskId: t.id, url: "https://example.com" }), /not allowed to use capture_page/);
    const d = rt.store.get("SELECT * FROM task WHERE node_id = 'design-refs'")!;
    rt.store.run("UPDATE task SET status = 'running' WHERE id = ?", d.id);
    assert.deepEqual(await rt.handle("office.tools", { taskId: d.id }), ["capture_page", "study_site"]);
    await assert.rejects(rt.handle("office.capturePage", { taskId: d.id, url: "http://127.0.0.1:4747/" }), /private or local address/);
    await assert.rejects(rt.handle("office.capturePage", { taskId: d.id, url: "file:///etc/passwd" }), /Only http and https/);
  } finally { await rt.close(); }
});

test("page capture and open-licence image search work against the real web", { skip: process.env.BEAWERS_OFFLINE ? "offline" : false }, async () => {
  const { rt } = await openRuntime({ BEAWERS_REPLAY_DELAY_MS: "60000" });
  try {
    const { ws } = await runningTask(rt, "design-refs");
    const d = rt.store.get("SELECT * FROM task WHERE node_id = 'design-refs'")!;
    const cap: any = await rt.handle("office.capturePage", { taskId: d.id, url: "https://example.com", name: "example" });
    assert.equal(cap.folder, "research/design/captures/example");
    assert.equal(cap.screenshots.length, 4);
    assert.ok(cap.screenshots.every((f: string) => fs.existsSync(f)));
    // The page builder searches Openverse and saves one image with its credit.
    const v = rt.store.get("SELECT * FROM task WHERE node_id = 'prototype'")!;
    rt.store.run("UPDATE task SET status = 'running' WHERE id = ?", v.id);
    const found: any = await rt.handle("office.findImages", { taskId: v.id, query: "birthday cake", count: 3 });
    assert.ok(found.results.length > 0, "Openverse returned results");
    assert.ok(found.results.every((x: any) => x.license && x.credit));
    const saved: any = await rt.handle("office.saveImage", { taskId: v.id, source: found.results[0].source, id: found.results[0].id, name: "hero cake" });
    assert.ok(saved.saved.some((f: string) => f.endsWith(".webp")));
    assert.match(fs.readFileSync(path.join(ws, "assets", "CREDITS.md"), "utf8"), /hero-cake/);
  } finally { await rt.close(); }
});
