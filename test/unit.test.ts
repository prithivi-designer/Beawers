import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inScope, scopesOverlap } from "../src/util/scope.ts";
import { WriteGuard } from "../src/workspace.ts";
import { Registry } from "../src/registry/registry.ts";
import { validateTemplate } from "../src/engine/templates.ts";
import { runDeterministic } from "../src/registry/checks.ts";
import { REPO_ROOT } from "../src/paths.ts";
import newSite from "../company/workflows/new-site.ts";

test("write scopes overlap by path prefix", () => {
  assert.equal(scopesOverlap("research/market/**", "research/**"), true);
  assert.equal(scopesOverlap("research/market/**", "research/design/**"), false);
  assert.equal(scopesOverlap("seo/keywords/**", "seo/audit/**"), false);
  assert.equal(scopesOverlap("frontend/src/**", "frontend/src/motion/**"), true);
});

test("write guard refuses paths outside the scope and traversal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-"));
  const g = new WriteGuard(dir, ["research/market/**"]);
  g.write("research/market/a.json", "{}");
  assert.throws(() => g.write("research/design/a.json", "{}"), /outside the task's write scope/);
  assert.throws(() => g.write("research/market/../../strategy/x.json", "{}"), /outside/);
  assert.throws(() => g.write("../etc/passwd", "x"), /outside/);
  assert.equal(inScope("anything", ["**"]), false, "a bare ** scope is never granted");
});

test("registry loads and the new-site template validates", () => {
  const reg = Registry.load(path.join(REPO_ROOT, "company"));
  assert.ok(reg.all().length >= 9);
  assert.deepEqual(validateTemplate(newSite, reg), []);
});

test("validator refuses parallel nodes with overlapping write scopes", () => {
  const reg = Registry.load(path.join(REPO_ROOT, "company"));
  const bad = { ...newSite, nodes: [...newSite.nodes, { kind: "task" as const, id: "market-2", role: "market-researcher", needs: ["brief"] }] };
  const errs = validateTemplate(bad, reg);
  assert.ok(errs.some((e) => /overlap/.test(e)), errs.join("\n"));
});

test("validator refuses a node whose required input has no producer upstream", () => {
  const reg = Registry.load(path.join(REPO_ROOT, "company"));
  const bad = { ...newSite, nodes: [{ kind: "task" as const, id: "market", role: "market-researcher", needs: [] }] };
  assert.ok(validateTemplate(bad, reg).some((e) => /no producer upstream/.test(e)));
});

test("registry refuses a read-only role with a write tool, and self-checking", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reg-"));
  fs.cpSync(path.join(REPO_ROOT, "company"), dir, { recursive: true });
  const f = path.join(dir, "agents", "seo-qa.yaml");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("allowedTools: []", "allowedTools:\n  - { tool: fs, mode: write }").replace("checkerRole: qa-lead", "checkerRole: seo-qa"));
  assert.throws(() => Registry.load(dir), (e: Error) => /readOnly role lists a write tool/.test(e.message) && /checkerRole must be a different role/.test(e.message));
});

test("deterministic checklist rules", () => {
  const items = [
    { id: "c3", check: "deterministic", rule: "min-items:competitors:3" },
    { id: "out", check: "deterministic", rule: "count-where:references:outsideCategory:1" },
    { id: "r", check: "reviewer" },
  ];
  const res = runDeterministic(items, { competitors: [1, 2], references: [{ outsideCategory: true }] });
  assert.deepEqual(res.map((r) => [r.id, r.passed]), [["c3", false], ["out", true]]);
});

test("humaniser: stock phrases and flat rhythm lose measured points; plain specific copy keeps them", async () => {
  const { humaniserMeasurements, HUMANISER_PASS } = await import("../src/registry/humaniser.ts");
  const good = humaniserMeasurements({ sections: [{ slot: "a", text: "Cakes made in Chennai. Ordered on WhatsApp. Ready when you said they'd be." }, { slot: "b", text: "Tell us the day, the size and who it's for. We send a sketch back within the hour." }] });
  const bad = humaniserMeasurements({ sections: [{ slot: "a", text: "Unlock a seamless, robust, game-changer experience. Elevate your celebrations with cutting-edge cakes that leverage our holistic approach." }] });
  assert.equal(HUMANISER_PASS, 70);
  assert.ok(good.measured >= 40 && good.stockPhrasesFound.length === 0);
  assert.ok(bad.measured < 25 && bad.stockPhrasesFound.length >= 4);
});
