import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { fixture } from "../src/models/providers/replay.ts";
import { drawPicture, studySite } from "../src/office/studio.ts";
import { OUTPUT_SCHEMAS } from "../src/registry/schemas.ts";
import { closeRenderer, renderPage } from "../src/render/render.ts";
import { openRuntime, until } from "./helpers.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "beawers-studio-"));
const SIZE = { width: 600, height: 400 };
const MOTION = [{ id: "m", section: "s", trigger: "scroll", what: "The panel slides in", uses3d: false, reducedMotion: "still", phone: "same" }];

/** A small page that passes the other checks; `extra` holds the motion under test. */
const page = (extra: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>T</title><style>body{margin:0;font-family:Georgia;background:#fff;color:#111}section{min-height:900px;padding:40px}</style></head><body><main><h1>Title</h1><section id="s"><h2>One</h2><p id="p">Text one</p></section><section><h2>Two</h2><p>Text two</p></section></main>${extra}</body></html>`;
async function render(extra: string) {
  const dir = tmp(), file = path.join(dir, "index.html");
  fs.writeFileSync(file, page(extra));
  const m = await renderPage(file, path.join(dir, "out"), null, { motion: MOTION });
  return { m, blocking: [...new Set(m.findings.filter((f) => f.blocking).map((f) => f.check))].sort() };
}

test("a drawing becomes a picture; blank, broken, oversized and outside-reaching drawings are refused", async () => {
  const ws = tmp();
  fs.mkdirSync(path.join(ws, "assets"));
  fs.writeFileSync(path.join(ws, "secret.txt"), "x");
  await sharp({ create: { width: 60, height: 60, channels: 3, background: "#ff0000" } }).png().toFile(path.join(ws, "assets", "red.png"));
  const png = await drawPicture(`<body style="margin:0;background:#fff"><img src="assets/red.png" style="width:300px;height:400px">`, SIZE, ws);
  const { data } = await sharp(png).extract({ left: 100, top: 100, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.subarray(0, 3)], [255, 0, 0]);
  const gl = `<body style="margin:0;background:#fff"><canvas width="600" height="400"></canvas><script>const g=document.querySelector("canvas").getContext("webgl",{preserveDrawingBuffer:true});g.enable(g.SCISSOR_TEST);g.scissor(0,0,300,400);g.clearColor(0,0.5,0,1);g.clear(g.COLOR_BUFFER_BIT)</script>`;
  assert.ok((await drawPicture(gl, SIZE, ws)).length > 500, "3D drawing works without a graphics card");
  const bad = (html: string, why: RegExp) => assert.rejects(drawPicture(html, SIZE, ws), why);
  await bad(`<body style="background:#eee">`, /one flat colour/);
  await bad(`<body><h1>x</h1><script>nope()</script>`, /error in the drawing: nope/);
  await bad(`<body><h1>x</h1><div style="width:900px">w</div>`, /wider than the picture/);
  await bad(`<body><h1>x</h1><img src="secret.txt">`, /no project picture at secret\.txt/);
  await bad(`<body><h1>x</h1><img src="http://127.0.0.1:1/a.png">`, /127\.0\.0\.1 cannot be used/);
});

test("the motion check passes good motion and catches missing, forced, hidden and scroll-stealing motion", async () => {
  try {
    const slide = `<style>@media (prefers-reduced-motion:no-preference){#s{translate:var(--x,40px) 0}}</style><script>addEventListener("scroll",()=>document.getElementById("s").style.setProperty("--x",Math.max(0,40-scrollY/10)+"px"),{passive:true})</script>`;
    const good = await render(slide);
    assert.deepEqual(good.blocking, [], JSON.stringify(good.m.findings));
    assert.ok(good.m.motion!.strips.every((s) => fs.existsSync(s.file)));
    assert.deepEqual((await render("")).blocking, ["motion-missing"]);
    const spin = `<style>@keyframes k{to{translate:600px 0}}#b{width:300px;height:300px;background:#111;position:fixed;top:300px;left:0;animation:k 1s linear infinite alternate}</style><div id="b" aria-hidden="true"></div>`;
    assert.ok((await render(spin)).blocking.includes("reduced-motion"));
    const hidden = `<style>#p{opacity:0}</style><script>if(!matchMedia("(prefers-reduced-motion:reduce)").matches)document.getElementById("p").animate([{opacity:0},{opacity:1}],{duration:200,fill:"forwards"})</script>`;
    assert.ok((await render(hidden)).blocking.includes("hidden-content"));
    assert.ok((await render(slide + `<script>addEventListener("wheel",e=>e.preventDefault(),{passive:false})</script>`)).blocking.includes("scroll-blocked"));
    assert.ok((await render(slide + `<script>if(!document.createElement("canvas").getContext("webgl"))throw new Error("needs 3D")</script>`)).blocking.includes("no-3d-fallback"));
  } finally { await closeRenderer(); }
});

test("a page finds the project's own pictures before it is saved, and nothing outside them", async () => {
  const ws = tmp(), stage = path.join(tmp(), "index.html");
  fs.mkdirSync(path.join(ws, "assets", "images"), { recursive: true });
  fs.mkdirSync(path.join(ws, "decisions"));
  for (const f of ["assets/images/a.png", "decisions/b.png"]) await sharp({ create: { width: 9, height: 9, channels: 3, background: "#ff0000" } }).png().toFile(path.join(ws, f));
  fs.writeFileSync(stage, page(`<img alt="a" src="../../assets/images/a.png"><img alt="b" src="../../decisions/b.png">`));
  try {
    const m = await renderPage(stage, path.join(path.dirname(stage), "out"), null, { site: { workspace: ws, path: "design/prototype/index.html" } });
    assert.deepEqual(m.findings.filter((f) => f.check === "broken-image").map((f) => f.description.split("/").pop()), ["b.png"]);
  } finally { await closeRenderer(); }
});

test("pages that look AI-made are reported, not blocked", async () => {
  const label = `<p style="text-transform:uppercase;letter-spacing:2px;font-size:12px">Our story</p>`;
  const cards = `<div style="display:flex">${"<div style='flex:1;height:200px'><h3>Card</h3><p>Text</p></div>".repeat(3)}</div>`;
  const dir = tmp(), file = path.join(dir, "index.html");
  fs.writeFileSync(file, page(`<section>${label}<h2>A</h2>${cards}</section><section>${label}<h2>B</h2></section>`));
  try {
    const ai = (await renderPage(file, path.join(dir, "out"))).findings.filter((f) => f.check === "ai-look");
    assert.ok(ai.every((f) => !f.blocking));
    assert.match(ai.map((f) => f.description).join("; "), /2 headings have a small spaced capital label[\s\S]*1 row of three or four equal cards/);
  } finally { await closeRenderer(); }
});

test("a live site study shows the page scrolled and says what moved", async () => {
  const srv = http.createServer((_q, r) => r.setHeader("content-type", "text/html").end(page(`<script>addEventListener("scroll",()=>{document.getElementById("s").style.transform="translateX("+scrollY/20+"px)"})</script>`)));
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  try {
    const s = await studySite(`http://127.0.0.1:${(srv.address() as any).port}/`, tmp());
    assert.equal(s.pictures.length, 2);
    assert.ok(s.facts.desktop.stops.some((x) => x.moved > 0) && !s.facts.desktop.idle && s.facts.desktop.reachesEnd);
  } finally { srv.close(); }
});

test("the section plan refuses neighbours that look alike and three routes that open the same way", () => {
  const good: any = () => fixture({ prompt: "", meta: { schemaId: "experience-plan@1", projectName: "T", projectDescription: "" } } as any);
  const errors = (v: any) => OUTPUT_SCHEMAS["experience-plan@1"].safeParse(v).error?.issues.map((i: any) => i.message).join("; ") ?? "";
  assert.equal(errors(good()), "");
  const twins = good(); twins.routes[0].sections[1].layoutType = twins.routes[0].sections[0].layoutType;
  assert.match(errors(twins), /neighbouring sections/);
  const same = good(); same.routes[1].sections[0].layoutType = same.routes[0].sections[0].layoutType;
  assert.match(errors(same), /open with three different/);
});

test("the owner's photo choice is enforced, and their own photos reach the designers", async () => {
  const { rt } = await openRuntime({ PROVIDER: "agent" });
  try {
    await rt.handle("project.create", { name: "Photo Co", intake: { business: "Potter", audience: "Homes", goal: "Orders", photoSource: "own" } });
    const { runId } = (await rt.handle("workflow.start", { project: "photo-co", template: "new-site" })) as any;
    const file = path.join(rt.paths.projectsRoot, "..", "Front Shop.png");
    await sharp({ create: { width: 1300, height: 900, channels: 3, background: "#884422" } }).png().toFile(file);
    const { photos } = (await rt.handle("project.addPhotos", { project: "photo-co", photos: [{ path: file, note: "our shop" }] })) as any;
    assert.deepEqual(photos, [{ path: "assets/photos/front-shop.jpg", note: "our shop" }]);
    rt.store.run("UPDATE task SET status = 'approved' WHERE workflow_run_id = ? AND node_id NOT IN ('prototype','gate-5')", runId);
    rt.store.run("UPDATE task SET status = 'ready' WHERE workflow_run_id = ? AND node_id = 'prototype'", runId);
    const c: any = await until(() => rt.handle("office.claim", { project: "photo-co", session: "A" }) as any, (x: any) => x.claimed, 10000);
    assert.match(c.brief.text, /allows only their own photos[\s\S]*assets\/photos\/front-shop\.jpg: our shop/);
    assert.ok(c.images.some((f: string) => /front-shop/.test(f)));
    const taskId = c.task.taskId;
    await assert.rejects(rt.handle("office.saveImageUrl", { taskId, url: file, name: "x", generator: "Magnific" }) as any, /does not want AI-generated/);
    await assert.rejects(rt.handle("office.findImages", { taskId, query: "pots" }) as any, /does not want stock photos/);
    const first: any = await rt.handle("office.drawPicture", { taskId, name: "Glaze", size: "square", alsoPhone: true, html: `<body style="margin:0;background:#fff"><div style="width:50vw;height:100vh;background:#884422"></div>` });
    assert.deepEqual([first.picture, first.phonePicture, first.source], ["assets/images/glaze.jpg", "assets/images/glaze-phone.jpg", "assets/images/glaze.html"]);
    const next: any = await rt.handle("office.drawPicture", { taskId, name: "Glaze", size: "square", from: first.source, edits: [{ find: "#884422", replace: "#224488" }] });
    assert.equal(next.picture, "assets/images/glaze-v2.jpg");
    await assert.rejects(rt.handle("office.drawPicture", { taskId, name: "x", size: "square", from: "../../etc/passwd" }) as any, /no drawing at/);
  } finally { await rt.close(); }
});
