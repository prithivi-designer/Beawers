import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import type { Store } from "../store/db.ts";
import { parse } from "../store/db.ts";
import type { Registry } from "../registry/registry.ts";
import { DesignReviewOutput, HTML_SCHEMAS, HumaniserReviewOutput, IMAGE_PATHS, OUTPUT_SCHEMAS, PageEdits, ReviewOutput } from "../registry/schemas.ts";
import { HUMANISER_PASS, humaniserMeasurements } from "../registry/humaniser.ts";
import { runDeterministic, type CheckResult } from "../registry/checks.ts";
import type { ModelRouter } from "../models/router.ts";
import type { Node, WorkflowTemplate } from "../engine/types.ts";
import { nodeOutputs, nodeVars } from "../engine/templates.ts";
import { WriteGuard, readVersion, stagingDir, workspaceOf } from "../workspace.ts";
import { colourDistance, type DesignTokens, renderPage, type RenderManifest } from "../render/render.ts";
import { coversPhrase, type SearchTarget } from "../search/check.ts";
import { composeSearchPage, crawlerFiles, pageForSearch, pictureDifference } from "../search/page.ts";
import type { MotionMoment } from "../render/motion.ts";
import { ownerPhotos, photoBrief } from "../office/photos.ts";
import { readable, sheetCell } from "../office/sheet.ts";

export type WorkResult = {
  kind: "work";
  staged: Map<string, string>;
  kinds: Map<string, { kind: string; schemaId: string }>;
  values: Map<string, any>;
  checks: CheckResult[];
  inputVersions: string[];
  /** rel path of an HTML output → its render (screenshots + deterministic findings), still in staging */
  renders: Map<string, { dir: string; manifest: RenderManifest }>;
};
export type ReviewFinding = ReviewOutput["findings"][number] & { viewport?: string; region?: { x: number; y: number; w: number; h: number } };
export type ReviewResult = {
  kind: "review"; review: Omit<ReviewOutput, "findings"> & { findings: ReviewFinding[] }; reviewedVersions: string[];
  checks: CheckResult[]; scorecard?: { id: string; score: number; why: string }[]; rubric?: string;
};

const MAX_HTML_IN_PACK = 24000;
/** Most text of approved drawings handed to the builder of the page. */
const MAX_DRAWINGS_IN_PACK = 60000;
/** This many signs of AI-made design on one page fail it. */
const AI_TELLS_FAIL = 3;
/** All a page fix needs besides the page itself and the findings. */
const PAGE_FIX_INPUTS = ["design-lock", "art-direction", "humanised-copy", "logo-system"];
/** A gate choice is one id, or a JSON object of ids for gates with several choices (logo and UI at Gate 2). */
const choiceText = (c: string) => { try { const o = JSON.parse(c); return typeof o === "object" && o ? Object.entries(o).map(([k, v]) => `${k} = "${v}"`).join(", ") : `"${c}"`; } catch { return `"${c}"`; } };
const ASK_OWNER = `If you truly cannot do this without information only the owner has, answer {"needsOwnerInput": {"questions": ["..."]}} instead of the output. Do not ask about anything the brief already answers or that has a default (such as the reference library).`;

/** The distinct colours in some pictures, coarsely. */
async function palettePixels(files: string[]): Promise<string[]> {
  const out = new Set<string>();
  for (const f of files) {
    const { data, info } = await sharp(f).flatten({ background: "#ffffff" }).resize({ width: 160, kernel: "nearest" }).raw().toBuffer({ resolveWithObject: true });
    for (let i = 0; i < data.length; i += info.channels) out.add("#" + [data[i], data[i + 1] ?? data[i], data[i + 2] ?? data[i]].map((x) => (x & 0xf8).toString(16).padStart(2, "0")).join(""));
  }
  return [...out];
}

/** Screenshots of an artifact version, if it was rendered. */
export function rendersOf(store: Store, versionId: string): { manifest: RenderManifest; dir: string } | null {
  const r = store.get("SELECT manifest_path FROM render WHERE artifact_version_id = ? ORDER BY created_at DESC LIMIT 1", versionId);
  if (!r || !fs.existsSync(r.manifest_path)) return null;
  return { manifest: JSON.parse(fs.readFileSync(r.manifest_path, "utf8")), dir: path.dirname(r.manifest_path) };
}

const shots = (m: RenderManifest, dir: string, kinds: ("fold" | "full")[], viewports?: string[]) =>
  m.screenshots.filter((s) => kinds.includes(s.kind) && (!viewports || viewports.includes(s.viewport))).map((s) => path.join(dir, path.basename(s.file)));

/** The page photographed while it was scrolled, when it has a motion plan. */
const strips = (m: RenderManifest, dir: string) => (m.motion?.strips ?? []).map((s) => path.join(dir, path.basename(s.file)));

/**
 * Runs one task. It never touches SQLite for writes except through the router's run ledger,
 * and it can only write files through the write guard. Validation and registration happen in the scheduler.
 */
export class Executor {
  private store: Store;
  private registry: Registry;
  private router: ModelRouter;
  constructor(store: Store, registry: Registry, router: ModelRouter) {
    this.store = store;
    this.registry = registry;
    this.router = router;
  }

  async run(task: any, node: Node, signal: AbortSignal): Promise<WorkResult | ReviewResult> {
    return task.kind === "review" ? this.review(task, signal) : this.work(task, node, signal);
  }

  private project(task: any) {
    return this.store.get("SELECT * FROM project WHERE id = ?", task.project_id)!;
  }

  /** Every work node upstream of this one in the run's graph (through gates). */
  private upstream(task: any): any[] {
    const run = this.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", task.workflow_run_id)!;
    const g: WorkflowTemplate = JSON.parse(run.graph_json);
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    const walk = (id: string) => { for (const d of (byId.get(id) as any)?.needs ?? []) if (!seen.has(d)) { seen.add(d); walk(d); } };
    walk(String(task.node_id).replace(/#(review|qa)$/, ""));
    if (!seen.size) return [];
    return this.store.all(`SELECT * FROM task WHERE workflow_run_id = ? AND kind = 'work' AND node_id IN (${[...seen].map(() => "?").join(",")}) ORDER BY created_at`, task.workflow_run_id, ...seen);
  }

  /**
   * Context pack: the owner's intake and decisions, references, the upstream outputs this role's contract
   * asks for (approved ones where the contract says so), and feedback from the last attempt.
   */
  private contextPack(task: any): { text: string; inputVersions: string[]; images: string[] } {
    const c = this.registry.get(task.agent_id).contract;
    const node = this.nodeFor(task);
    const fb = parse<any>(task.feedback_json, null);
    const prev = fb ? parse<any[]>(task.output_versions_json, []) : [];
    const fixing = !!fb?.fix && prev.length > 0;
    const search = c.department === "growth"; // its fix is a new set of values, not a new page
    const fixingPage = fixing && !search && prev.some((v) => v.path.endsWith(".html"));
    // A stage may need less than the role's full list of inputs, and a fix to a page needs less still.
    const wanted = new Map(c.inputs.filter((i) => (!node?.inputs || node.inputs.includes(i.kind)) && (!fixingPage || PAGE_FIX_INPUTS.includes(i.kind))).map((i) => [i.kind, i]));
    const inputVersions: string[] = [];
    const images: string[] = [];
    const parts: string[] = [];
    const ups = this.upstream(task);
    for (const d of ups) {
      for (const v of parse<any[]>(d.output_versions_json, [])) {
        const meta = this.store.get("SELECT a.kind, v.status FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE v.id = ?", v.versionId);
        if (!meta) continue;
        const baseKind = String(meta.kind).replace(/-meta$/, "");
        const want = wanted.get(baseKind);
        if ((wanted.size || fixingPage) && !want) continue;
        if (fixing && !search && v.path.endsWith(".html")) continue;
        if (!wanted.size && !ups.length) continue;
        if (want?.approvedOnly && meta.status !== "approved") continue;
        const { path: p, content } = readVersion(this.store, v.versionId);
        inputVersions.push(v.versionId);
        const body = p.endsWith(".html") && search ? pageForSearch(content) : p.endsWith(".html") ? (content.length > MAX_HTML_IN_PACK ? content.slice(0, MAX_HTML_IN_PACK) + "\n<!-- truncated -->" : content) : content;
        parts.push(`### Input from ${d.node_id} (${d.agent_id}): ${p} v${v.version}\n${body}`);
        const r = rendersOf(this.store, v.versionId);
        if (r) images.push(...shots(r.manifest, r.dir, ["fold"]));
      }
    }
    const decisions = this.store.all("SELECT gate, decision, choice, feedback FROM gate_decision WHERE project_id = ? ORDER BY decided_at", task.project_id);
    if (decisions.length) parts.unshift(`### Owner decisions so far (binding)\n${decisions.map((d) => `- Gate ${d.gate}: ${d.decision}${d.choice ? `, chose ${choiceText(d.choice)}` : ""}${d.feedback ? ` — "${d.feedback}"` : ""}`).join("\n")}`);
    if (c.outputs.some((o) => o.kind === "project-brief")) {
      const run = this.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", task.workflow_run_id);
      const optional = run ? (JSON.parse(run.graph_json) as WorkflowTemplate).nodes.filter((n: any) => n.optional).map((n: any) => `${n.id} (${n.role})`) : [];
      if (optional.length) parts.push(`### Staffing: stages you may leave out\nThese stages are optional: ${optional.join(", ")}. If the project does not need one, list it in staffing.skip with the reason. Every other stage always runs.`);
    }
    const dir = this.approvedDirection(task);
    if (dir) { parts.unshift(dir.text); images.unshift(...dir.images); }
    // Roles that make or place pictures are told where this project's pictures may come from.
    if (c.allowedTools.some((x) => x.tool === "draw_picture")) {
      parts.unshift(photoBrief(this.store, task.project_id));
      const ws = workspaceOf(this.store, task.project_id);
      if (!fixing) images.push(...ownerPhotos(this.store, task.project_id).slice(0, 8).map((x) => readable(path.join(ws, x.path))).filter(Boolean) as string[]);
    }
    if (c.outputs.some((o) => o.kind === "prototype") && node?.outputs?.includes("prototype") && !fixing) { const d = this.approvedDrawings(task); if (d) parts.push(d); }
    const refs = fixing ? null : this.referencesFor(task.agent_id, task.project_id);
    if (refs) parts.unshift(refs);
    const intake = this.intakeOf(task.project_id);
    if (intake) parts.unshift(`### Owner intake (what the owner told us)\n${intake}`);
    if (fixing) {
      const cur = prev.filter((v) => !search || v.path.endsWith(".json")).map((v) => readVersion(this.store, v.versionId));
      const { fix: _f, at: _a, ...say } = fb;
      parts.push([
        `### THIS IS A FIX, not a new attempt`,
        `Your current version is below. Change only what the feedback names and keep everything else exactly as it is. Do not start over and do not improve other parts.`,
        fb.sections?.length ? `The owner approved the other sections. Redo ONLY these sections: ${fb.sections.join(", ")}. Return every other section unchanged, with the same pictures.` : "",
        `#### What to fix\n${JSON.stringify(say, null, 2)}`,
        ...cur.map((x) => `#### Your current version: ${x.path}\n${x.content}`),
      ].filter(Boolean).join("\n\n"));
      for (const v of prev) for (const p of this.picturesIn(v, task.project_id)) images.push(p);
    } else if (fb) parts.push(`### Feedback on your previous attempt (fix every item, in redline order where given)\n${JSON.stringify(fb, null, 2)}`);
    if (fb) {
      // On a revision, the role sees its own last render.
      for (const v of prev) { const r = rendersOf(this.store, v.versionId); if (r) images.push(...shots(r.manifest, r.dir, ["fold"])); }
    }
    return { text: parts.join("\n\n"), inputVersions, images };
  }

  /**
   * After Gate 2 the owner has picked a logo and a UI direction by looking at idea boards. Every later design role gets
   * that choice, the boards themselves (as pictures) and the rule to build THIS, so the build cannot drift into a default look.
   */
  private approvedDirection(task: any): { text: string; images: string[] } | null {
    if (["ui-ideas", "logo-ideas", "logo-sheet", "design-refs"].includes(task.node_id)) return null;
    if (this.registry.get(task.agent_id).contract.department === "growth") return null; // search work does not judge or copy pictures
    const picks = this.picks(task);
    if (!Object.keys(picks).length) return null;
    const proj = this.store.get("SELECT workspace_path FROM project WHERE id = ?", task.project_id)!;
    const read = (rel: string) => {
      const v = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE a.project_id = ? AND a.relative_path = ? ORDER BY v.version DESC LIMIT 1`, task.project_id, rel);
      return v ? JSON.parse(readVersion(this.store, v.id).content) : null;
    };
    const ui = read("design/ideas/ui-ideas.json")?.directions?.find((d: any) => d.id === picks.ui);
    const logo = read("brand/logo-ideas.json")?.ideas?.find((d: any) => d.id === picks.logo);
    if (!ui && !logo) return this.approvedPictures(task, picks, read, proj.workspace_path);
    const pic = (rel: string) => { const a = path.join(proj.workspace_path, rel); const big = a.replace(/\.(jpe?g|png|webp)$/i, "-1200.$1"); const f = fs.existsSync(big) ? big : a; return fs.existsSync(f) ? f : null; };
    const images = [...(ui?.boardImages ?? []), ...(logo?.assetPaths ?? [])].map(pic).filter(Boolean) as string[];
    const text = [
      `### APPROVED DESIGN DIRECTION (the owner chose this by looking at the boards; binding)`,
      ui ? `UI direction "${ui.name}": signature idea: ${ui.signatureIdea}. Why only this brand: ${ui.whyOnlyThisBrand}. Layout: ${ui.layoutIdea}. Type: ${ui.typeTreatment}. Palette: ${(ui.palette ?? []).join(", ")}. Motion: ${ui.motionIdea}.` : "",
      logo ? `Logo idea "${logo.name}": ${logo.direction}.` : "",
      images.length ? `The approved boards are attached as pictures. LOOK at them before you write any code.` : "",
      `Rules: build THIS direction. Match the boards' composition, type character, palette, spacing and mood. Do not substitute a default or "clean modern" layout, a system or Inter-style font stack, rounded white cards on a grey page, or anything from the ban list. If the board shows something you cannot build, say so and make the closest distinctive version; never fall back to a generic pattern. If your page could belong to any other business, it is wrong.`,
    ].filter(Boolean).join("\n");
    return { text, images };
  }

  /** The output of an approved or finished stage of this run, by the end of its path. */
  private stageOutput(task: any, suffix: string): any {
    for (const u of this.upstream(task)) for (const v of parse<any[]>(u.output_versions_json, [])) if (v.path.endsWith(suffix)) return JSON.parse(readVersion(this.store, v.versionId).content);
    return null;
  }
  /** The route the owner chose at Gate 3, or null in runs without an experience plan. */
  private chosenRoute(task: any): any {
    const home = this.picks(task).home;
    return home ? this.stageOutput(task, "experience-plan.json")?.routes.find((r: any) => r.id === home) ?? null : null;
  }

  /** Approved pictures that were drawn in code come with that code, so the page is built from it and not guessed from a picture. */
  private approvedDrawings(task: any): string | null {
    const ws = workspaceOf(this.store, task.project_id);
    let room = MAX_DRAWINGS_IN_PACK;
    const parts: string[] = [];
    for (const s of this.stageOutput(task, "page-design.json")?.sections ?? []) {
      const file = path.join(ws, String(s.desktopImage).replace(/(-1200|-640)?\.\w+$/, ".html"));
      if (!fs.existsSync(file)) continue;
      const code = fs.readFileSync(file, "utf8");
      if (code.length > room) continue;
      room -= code.length;
      parts.push(`#### Section "${s.id}"\n${code}`);
    }
    return parts.length ? `### The code behind the approved pictures\nThese sections were drawn in code. Build the page from this code: merge the styles, make it responsive and add the motion. Do not start again.\n\n${parts.join("\n\n")}` : null;
  }

  /** Version 0.5 runs: the logo, home section and page sections the owner approved, as pictures. */
  private approvedPictures(task: any, picks: Record<string, string>, read: (rel: string) => any, ws: string): { text: string; images: string[] } | null {
    const lines: string[] = [], images: string[] = [];
    const add = (label: string, rel: string | null | undefined) => { const f = rel ? readable(path.join(ws, rel)) : null; if (f) { images.push(f); lines.push(`- Picture ${images.length}: ${label}`); } };
    const done = (nid: string) => !!this.store.get("SELECT 1 FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work' AND status = 'approved'", task.workflow_run_id, nid);
    const sheet = read("brand/logo-sheet.json"), n = Number(picks.logo);
    const logo = sheet?.concepts?.[n - 1];
    const system = done("logo-final") ? read("brand/logo-system.json") : null;
    if (logo) {
      lines.push(`Logo: number ${n}, "${logo.name}": ${logo.idea}`);
      const src = readable(path.join(ws, sheet.sheetImage));
      if (system) add("the locked vector logo", `${system.logoFolder}/preview-light.png`);
      else if (src) { images.push(sheetCell(src, sheet.grid, n - 1, path.join(ws, "decisions", "cards", `logo-chosen-${n}-${path.basename(src, path.extname(src))}.png`))); lines.push(`- Picture ${images.length}: the logo concept the owner chose. Redraw this one; do not redesign it.`); }
    }
    const home = picks.home ? read("design/ideas/home-concepts.json")?.concepts?.find((c: any) => c.id === picks.home) : null;
    if (home) {
      lines.push(`Home section concept "${home.name}": signature idea: ${home.signatureIdea}. Layout: ${home.layoutIdea}. Type: ${home.typeTreatment}. Palette: ${home.palette.join(", ")}. Motion: ${home.motionIdea}.`);
      const route = this.chosenRoute(task);
      if (route) lines.push(
        `Section plan of the chosen route:\n${route.sections.map((s: any, i: number) => `  ${i + 1}. ${s.id} (${s.name}): ${s.purpose} Layout: ${s.layout} Signature idea: ${s.carriesIdea} Motion: ${s.motion} Depth: ${s.depth}.`).join("\n")}`,
        `Motion rule: ${route.motionPrinciple}. Phone: ${route.phone}.`,
        route.threeD.use ? `3D: ${route.threeD.what} (${route.threeD.why}). Without 3D: ${route.threeD.fallback}.` : `No 3D on this page: ${route.threeD.why}`);
      add("the approved home section, desktop", home.desktopImage);
      add("the approved home section, phone", home.mobileImage);
    }
    const page = done("page-design") ? read("design/ideas/page-design.json") : null;
    for (const s of page?.sections ?? []) { if (s.desktopImage !== home?.desktopImage) add(`approved section "${s.id}" (${s.name}), desktop`, s.desktopImage); if (s.mobileImage && s.mobileImage !== home?.mobileImage) add(`approved section "${s.id}", phone`, s.mobileImage); }
    for (const m of page?.motion ?? []) {
      lines.push(`Approved motion "${m.id}" in section "${m.section}" (${m.trigger}${m.uses3d ? ", 3D" : ""}): ${m.what} Reduced motion: ${m.reducedMotion} Phone: ${m.phone}`);
      add(`frames of the motion "${m.id}"`, m.frames);
    }
    if (!lines.length) return null;
    const writes = this.registry.get(task.agent_id).contract.allowedTools.length > 0 || this.registry.get(task.agent_id).contract.modelClass === "vision";
    const text = [
      `### APPROVED DESIGN (the owner chose this by looking at the pictures; binding)`, ...lines,
      writes ? `LOOK at the attached pictures before you start. Match their composition, type character, palette, spacing and mood. Do not substitute a default or "clean modern" layout, a system or Inter-style font, rounded white cards on a grey page, or anything from the ban list. If something in a picture cannot be built, say so and make the closest distinctive version.` : "",
    ].filter(Boolean).join("\n");
    return { text, images: writes ? images : [] };
  }

  /** The design values this page must match: the design lock, or the art direction in runs started before version 0.5. */
  private lockFor(task: any): DesignTokens | null {
    for (const u of this.upstream(task)) for (const v of parse<any[]>(u.output_versions_json, [])) {
      if (!/design\/direction\/(design-lock|art-direction)\.json$/.test(v.path)) continue;
      try { return JSON.parse(readVersion(this.store, v.versionId).content).tokens; } catch { return null; }
    }
    return null;
  }

  /** The newest upstream answer at this path, or null. */
  private upstreamJson(task: any, file: string): any {
    for (const u of this.upstream(task).reverse()) for (const v of parse<any[]>(u.output_versions_json, [])) {
      if (v.path === file) return JSON.parse(readVersion(this.store, v.versionId).content);
    }
    return null;
  }

  /** What the page is planned to be found for; empty in runs without a search plan. */
  private targetFor(task: any): SearchTarget {
    const plan = this.upstreamJson(task, "seo/plan/search-plan.json");
    const intake = JSON.parse(this.intakeOf(task.project_id) ?? "{}");
    return { primaryPhrase: plan?.page.primaryPhrase, domain: plan?.domain ?? (String(intake.domain ?? "").includes(".") ? String(intake.domain) : null) };
  }

  /** Free checks on the search answers: numbers have a saved source, business details come from the owner, the main phrase is used. */
  private verifySearch(task: any, schemaId: string, value: any, own: boolean): string[] {
    const bad: string[] = [];
    const saved = this.store.all("SELECT e.detail FROM task_evidence e JOIN task t ON t.id = e.task_id WHERE t.project_id = ? AND e.kind = 'search'", task.project_id).map((r) => parse<any>(r.detail, {}));
    const backed = (volume: number | null, source: string | null, phrases: string[]) => volume === null || (!!source && saved.some((s) => s.volume === volume && String(s.source).toLowerCase() === source.toLowerCase() && phrases.some((p) => p.toLowerCase() === String(s.phrase).toLowerCase())));
    if (schemaId === "keyword-clusters@1") {
      for (const c of value.clusters) if (own && !backed(c.volume, c.volumeSource, c.keywords)) bad.push(`cluster "${c.label}": no saved search gives the volume ${c.volume} for one of its phrases. Save it with beawers_save_search, or set volume and volumeSource to null.`);
    }
    if (schemaId === "search-plan@1") {
      const p = value.page;
      if (own && !backed(p.demand.volume, p.demand.source, [p.primaryPhrase])) bad.push(`page.demand: no saved search gives ${p.demand.volume} for "${p.primaryPhrase}". Save it with beawers_save_search, or set volume and source to null.`);
      if (!coversPhrase(p.title, p.primaryPhrase)) bad.push(`page.title: it does not contain the words of the main phrase "${p.primaryPhrase}"`);
    }
    if (schemaId === "copy-deck@1" || schemaId === "humanised-copy@1") {
      const phrase = this.targetFor(task).primaryPhrase;
      if (phrase && !coversPhrase(value.meta.title, phrase)) bad.push(`meta.title: it must contain the words people search for, "${phrase}", in natural wording (see the search plan)`);
    }
    if (schemaId === "answer-sheet@1") {
      const told = (this.intakeOf(task.project_id) ?? "").replace(/\D/g, "") + JSON.stringify(parse<any>(task.feedback_json, {})?.ownerAnswers ?? "").replace(/\D/g, "");
      const published = value.facts.filter((f: any) => f.sourceUrl).map((f: any) => f.fact.replace(/\D/g, "")).join(" ");
      const phone = String(value.entity.phone ?? "").replace(/\D/g, "");
      if (phone && !told.includes(phone.slice(-8)) && !published.includes(phone.slice(-8))) bad.push("entity.phone: the owner did not give this number and no fact with a source shows it. Set it to null and list it in missingFacts.");
    }
    return bad;
  }

  private nodeFor(task: any): any {
    const run = this.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", task.workflow_run_id);
    return run ? JSON.parse(run.graph_json).nodes.find((n: any) => n.id === String(task.node_id).replace(/#(review|qa)$/, "")) : null;
  }

  /** Files on disk for the pictures an answer points to. */
  private picturesIn(v: { path: string; versionId: string }, projectId: string): string[] {
    const schema = this.store.get("SELECT a.schema_id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE v.id = ?", v.versionId)?.schema_id;
    if (!IMAGE_PATHS[schema]) return [];
    const ws = workspaceOf(this.store, projectId);
    return IMAGE_PATHS[schema](JSON.parse(readVersion(this.store, v.versionId).content)).map((p) => readable(path.join(ws, p))).filter(Boolean) as string[];
  }

  /**
   * Free checks before anything is handed in: the pictures exist and were really generated, untouched sections stayed
   * untouched, and a page is not broken or off the approved design. What fails goes straight back to the same agent, in
   * the same sitting, without using up its fix or an AI review.
   */
  private async verifyOutput(task: any, schemaId: string, value: any): Promise<string | null> {
    const ws = workspaceOf(this.store, task.project_id);
    const pics = IMAGE_PATHS[schemaId]?.(value) ?? [];
    const own = this.router.isHumanPaced(this.registry.get(task.agent_id).contract.modelClass);
    const bad: string[] = [];
    for (const p of new Set(pics)) {
      const abs = path.resolve(ws, p);
      if (!abs.startsWith(path.resolve(ws) + path.sep) || !readable(abs)) { bad.push(`${p}: there is no such picture in the project. Draw it with beawers_draw_picture, or generate it with your image tool and save it with beawers_save_image_url. Use the path that returns.`); continue; }
      if (own && !this.store.get("SELECT 1 FROM asset WHERE project_id = ? AND relative_path = ? AND (provenance LIKE 'generated:%' OR provenance LIKE 'drawn:%')", task.project_id, p)) bad.push(`${p}: this picture was not made for this design. Use a path that beawers_draw_picture or beawers_save_image_url returned.`);
    }
    const fb = parse<any>(task.feedback_json, null);
    const prevV = fb?.fix ? parse<any[]>(task.output_versions_json, [])[0] : null;
    if (schemaId === "home-concepts@1") {
      const routes = this.stageOutput(task, "experience-plan.json")?.routes.map((r: any) => r.id) as string[] | undefined;
      if (routes && value.concepts.some((c: any) => !routes.includes(c.id))) bad.push(`concepts: make one for each planned route and use its id (${routes.join(", ")})`);
    }
    if (schemaId === "page-design@1") {
      const planned = this.chosenRoute(task)?.sections.map((s: any) => s.id) as string[] | undefined;
      const ids = value.sections.map((s: any) => s.id);
      // After the owner asked for changes, their words count more than the plan.
      if (planned && !fb && planned.join() !== ids.join()) bad.push(`sections: the plan the owner chose has these sections in this order: ${planned.join(", ")}`);
      if (this.nodeFor(task)?.steps?.includes("motion-storyboard") && !value.motion.length) bad.push("motion: show the owner at least one planned motion, with its frames");
      for (const m of value.motion) if (!ids.includes(m.section)) bad.push(`motion "${m.id}": there is no section "${m.section}"`);
      const chosen = this.picks(task).home;
      if (chosen && value.conceptId !== chosen) bad.push(`conceptId: the owner chose "${chosen}"`);
      if (prevV && fb.sections?.length) {
        const before = JSON.parse(readVersion(this.store, prevV.versionId).content).sections as any[];
        for (const b of before) {
          const a = value.sections.find((x: any) => x.id === b.id);
          if (fb.sections.includes(b.id)) { if (a && a.desktopImage === b.desktopImage) bad.push(`section "${b.id}": the owner rejected this picture; make a new one`); }
          else if (!a || a.desktopImage !== b.desktopImage || a.mobileImage !== b.mobileImage) bad.push(`section "${b.id}": the owner approved it; return it unchanged`);
        }
      }
    }
    if (schemaId === "design-lock@1") {
      const seen = await palettePixels(this.approvedDirection(task)?.images ?? []);
      const strange = seen.length ? value.tokens.colors.filter((c: any) => !seen.some((s) => colourDistance(s, c.hex.toLowerCase()) <= 36)) : [];
      if (strange.length > value.tokens.colors.length / 3) bad.push(`tokens.colors: ${strange.map((c: any) => c.hex).join(", ")} do not appear in the approved pictures. Read the colours from the pictures.`);
    }
    bad.push(...this.verifySearch(task, schemaId, value, own));
    return bad.length ? bad.join("\n") : null;
  }

  /** What the owner chose so far in this run, by group: { logo, home } (or { logo, ui } in runs started before version 0.5). */
  private picks(task: any): Record<string, string> {
    const out: Record<string, string> = {};
    for (const g of this.store.all("SELECT choice FROM gate_decision WHERE workflow_run_id = ? AND decision = 'approve' AND choice IS NOT NULL ORDER BY decided_at", task.workflow_run_id)) {
      try { const o = JSON.parse(g.choice); if (o && typeof o === "object") Object.assign(out, o); } catch { /* a single id: the strategy choice */ }
    }
    return out;
  }

  private intakeOf(projectId: string): string | null {
    const v = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id
      WHERE a.project_id = ? AND a.relative_path = 'decisions/intake.json' ORDER BY v.version DESC LIMIT 1`, projectId);
    return v ? readVersion(this.store, v.id).content : null;
  }

  /** The owner's reference links for this project, then the library galleries assigned to this role. */
  private referencesFor(role: string, projectId: string): string | null {
    const c = this.registry.get(role).contract;
    const lib = this.registry.references;
    const assigned = lib?.assignments?.[role] ?? c.referenceSources;
    const ids: string[] = assigned?.includes("*") ? lib.sources.map((s: any) => s.id) : [...new Set([...(assigned ?? []), ...c.referenceSources])];
    const owner = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id
      WHERE a.project_id = ? AND a.relative_path = 'decisions/owner-references.json' ORDER BY v.version DESC LIMIT 1`, projectId);
    if (!ids.length && !owner) return null;
    const lines: string[] = [];
    if (owner) {
      const r = JSON.parse(readVersion(this.store, owner.id).content);
      lines.push(`Reference sites the owner gave for this project (use these first):\n${r.references.map((x: any) => `- ${x.url}${x.note ? ` — ${x.note}` : ""}`).join("\n")}`);
    }
    const srcs = (lib?.sources ?? []).filter((s: any) => ids.includes(s.id));
    if (srcs.length) lines.push(`Beawers reference library, the default source for your role (owner-chosen galleries; open them and pick from them, no need to ask the owner and no need to list them back to the owner):\n${srcs.map((s: any) => `- [${s.id}] ${s.name}: ${s.url} (${s.kind})${s.optional ? " optional" : ""}`).join("\n")}`);
    return `### References\n${lines.join("\n\n")}`;
  }

  private async work(task: any, node: Node, signal: AbortSignal): Promise<WorkResult> {
    const { contract: c } = this.registry.get(task.agent_id);
    const p = this.project(task);
    const ws = workspaceOf(this.store, task.project_id);
    const staging = stagingDir(ws, task.id, task.attempt);
    const guard = new WriteGuard(staging, parse<string[]>(task.write_scope_json, []));
    const pack = this.contextPack(task);
    const vars = nodeVars(node);
    const kinds = new Map<string, { kind: string; schemaId: string }>();
    const values = new Map<string, any>();
    const checks: CheckResult[] = [];
    const renders = new Map<string, { dir: string; manifest: RenderManifest }>();
    const system = [
      `You are the ${c.role} at Beawers, a website agency. ${c.instructions}`,
      `Responsibilities:\n${c.responsibilities.map((r) => `- ${r}`).join("\n")}`,
      `You never do:\n${c.outOfScope.map((r) => `- ${r}`).join("\n")}`,
      `Every claim carries an evidence class: measured, public_source (both need source_url), estimate, hypothesis or assumption.`,
      c.allowedTools.some((t) => t.tool === "web_search") ? `Use web search for facts about real companies and pages; cite the URLs you used. Never invent a URL.` : "",
      ASK_OWNER,
      `Answer with one JSON object only.`,
    ].filter(Boolean).join("\n\n");
    for (const out of nodeOutputs(node, this.registry)) {
      const isPage = HTML_SCHEMAS.has(out.schemaId);
      const prevPage = isPage && out.schemaId !== "search-page@1" && parse<any>(task.feedback_json, null)?.fix ? parse<any[]>(task.output_versions_json, []).find((v) => v.path === out.pathPattern) : null;
      // A page fix is sent as small replacements, so the agent does not write the whole page out again.
      const schema = prevPage ? (OUTPUT_SCHEMAS[out.schemaId] as any).extend({ html: z.string().min(200).optional(), edits: PageEdits.optional() }) : OUTPUT_SCHEMAS[out.schemaId];
      const lock = isPage ? this.lockFor(task) : null;
      const target = isPage ? this.targetFor(task) : undefined;
      const isSearchPage = out.schemaId === "search-page@1";
      // The page the search setup goes into: the approved one, exactly as the designer handed it in.
      const base = isSearchPage ? this.upstream(task).flatMap((u) => parse<any[]>(u.output_versions_json, [])).reverse().find((v) => v.path.endsWith(".html")) : null;
      if (isSearchPage && !base) throw new Error("There is no built page to add the search setup to");
      const motion: MotionMoment[] = isPage ? this.stageOutput(task, "page-design.json")?.motion ?? [] : [];
      let rendered: { dir: string; manifest: RenderManifest } | null = null;
      const verify = async (value: any): Promise<{ problem: string; soft?: boolean } | null> => {
        if (!isPage) { const p = await this.verifyOutput(task, out.schemaId, value); return p ? { problem: p } : null; }
        if (prevPage && value.edits) {
          let html = readVersion(this.store, prevPage.versionId).content;
          for (const [i, e] of value.edits.entries()) {
            const n = html.split(e.find).length - 1;
            if (n !== 1) return { problem: `edits.${i}: the text in "find" occurs ${n} times in the page; it must occur exactly once. All edits are applied in order to your current version.` };
            html = html.replace(e.find, () => e.replace);
          }
          value.html = html;
        }
        if (isSearchPage) {
          try { value.html = composeSearchPage(readVersion(this.store, base.versionId).content, value); } catch (e) { return { problem: (e as Error).message }; }
        }
        if (!value.html) return { problem: "Send edits (preferred for a fix) or the whole page in html." };
        guard.write(out.pathPattern, value.html);
        const dir = path.join(staging, ".renders", out.pathPattern.replace(/[\\/]/g, "__"));
        fs.rmSync(dir, { recursive: true, force: true });
        rendered = { dir, manifest: await renderPage(guard.written.get(out.pathPattern)!, dir, lock, { site: { workspace: ws, path: out.pathPattern }, motion, search: target }) };
        const before = base ? rendersOf(this.store, base.versionId) : null;
        const known = new Set((before?.manifest.findings ?? []).map((f) => `${f.check}|${f.viewport}|${f.selector ?? ""}`));
        // The designer fixes what is wrong in the page body, the search specialist what is wrong in its search setup.
        const mine = (f: RenderManifest["findings"][number]) => (f.blocking && !known.has(`${f.check}|${f.viewport}|${f.selector ?? ""}`)) || (f.fixBy === (isSearchPage ? "technical" : "builder") && f.severity !== "minor");
        const blocking = rendered.manifest.findings.filter(mine);
        if (isSearchPage && value.edits?.length && before) {
          const changed: string[] = [];
          if (before.manifest.search && before.manifest.search.text !== rendered.manifest.search?.text) changed.push("the words on the page changed");
          for (const s of rendered.manifest.screenshots.filter((x) => x.kind === "full" && x.viewport !== "tablet")) {
            const was = path.join(before.dir, path.basename(s.file));
            const diff = fs.existsSync(was) ? await pictureDifference(was, s.file) : 0;
            if (diff > 0.01) changed.push(`the ${s.viewport} view looks ${Math.round(diff * 100)}% different`);
          }
          if (changed.length) return { problem: `Your edits changed the approved design: ${changed.join("; ")}. Keep only edits a visitor cannot see (alt text, width and height, loading, heading level with the same look).` };
        }
        return blocking.length ? { soft: true, problem: `Beawers opened your page in a browser and measured these problems. Fix them now, before anyone reviews it:\n${blocking.map((f) => `- ${f.check} (${f.viewport}${f.selector ? `, ${f.selector}` : ""}): ${f.description}`).join("\n")}` } : null;
      };
      const prompt = [
        `Project: ${p.name}\nDescription: ${p.description ?? "(none)"}`,
        vars?.seed ? `### Your constraint seed for this concept\n${vars.seed}. Stay inside it; the other concept gets a different seed.` : "",
        pack.text,
        `Produce the "${out.kind}" output. Your work is checked against this list:\n${c.passChecklist.filter((i) => !i.appliesTo || i.appliesTo.includes(out.kind)).map((i) => `- [${i.id}] ${i.text}`).join("\n")}`,
        prevPage ? `Send your changes in "edits": a list of { find, replace } applied in order to your current version above. Each find must be exact text that occurs once. Leave out "html" unless most of the page has to change.` : "",
        lock ? `The page is measured against the approved design: fonts ${[lock.fonts.display, lock.fonts.body, lock.fonts.accent].filter(Boolean).join(", ")}; colours ${lock.colors.map((x) => x.hex).join(", ")}. Any other font or colour covering a real part of the page is sent back.` : "",
        motion.length && !isSearchPage ? `The page's motion is tested in a browser on desktop and phone: the approved motion (${motion.map((m) => m.id).join(", ")}) runs, the mouse wheel reaches the end of the page, nothing moves and no text is missing with prefers-reduced-motion, the page works without WebGL, and it loads less than 12 MB (aim for 5).` : "",
        isSearchPage ? `Beawers puts your values into the approved page, opens it in a browser and measures what search engines can read. Leave out "html" and never send new words or styles. The search check looks at: title, description, language, canonical address, indexing rules, sharing tags, structured data that matches the visible page, the main phrase, pictures and leftover placeholders.` : HTML_SCHEMAS.has(out.schemaId) ? `Saved pictures are used by their path from the page, for example ${"../".repeat(out.pathPattern.split("/").length - 1)}assets/images/name.webp. The page is rendered at 1440, 1024 and 390 px. The Visual QA agent then checks the screenshots and the measured render report before the Design Critic sees it, looking for: no horizontal overflow, no broken images or failed requests, no console errors, fonts load, WCAG AA contrast and no serious axe issues, no lorem ipsum, none of the stock phrases "unlock", "seamless", "elevate", "game-changer", "cutting-edge".` : "",
        `JSON schema of the answer:\n${JSON.stringify(z.toJSONSchema(schema, { io: "input" }))}`,
      ].filter(Boolean).join("\n\n");
      const { value } = await this.router.completeJson(
        { projectId: task.project_id, taskId: task.id, attempt: task.attempt },
        { modelClass: c.modelClass ?? "fast", system, prompt, maxTokens: c.budget.maxTokens, images: pack.images,
          tools: c.allowedTools.filter((t) => t.mode === "network" && (t.tool === "web_search" || t.tool === "web_fetch")).map((t) => t.tool as "web_search" | "web_fetch"),
          meta: { schemaId: out.schemaId, nodeId: task.node_id, role: c.id, attempt: task.attempt, projectName: p.name, projectDescription: p.description ?? "", taskId: task.id, projectId: task.project_id, vars,
            officeTools: c.allowedTools.map((g) => g.tool), media: c.allowedTools.some((g) => g.tool === "media"), workspace: ws } },
        schema, c.budget, signal, verify,
      );
      if (HTML_SCHEMAS.has(out.schemaId)) {
        // The page itself, plus a sidecar with everything else the role said about it.
        const { html, edits, ...said } = value as any;
        const rest = isSearchPage ? { ...said, edits: edits ?? [] } : said;
        guard.write(out.pathPattern, html);
        const side = out.pathPattern.replace(/\.html$/, ".json");
        guard.write(side, JSON.stringify(rest, null, 2) + "\n");
        if (isSearchPage) for (const [name, text] of Object.entries(crawlerFiles(rest))) {
          const file = path.posix.join(path.posix.dirname(out.pathPattern), name);
          guard.write(file, text);
          kinds.set(file, { kind: "crawler-file", schemaId: "" });
        }
        kinds.set(out.pathPattern, { kind: out.kind, schemaId: out.schemaId });
        kinds.set(side, { kind: `${out.kind}-meta`, schemaId: out.schemaId });
        values.set(out.pathPattern, value);
        values.set(side, rest);
        const { dir, manifest } = rendered!; // verify rendered this exact page
        renders.set(out.pathPattern, { dir, manifest });
        const blocking = manifest.findings.filter((f) => f.blocking);
        checks.push({ id: "render-checks", passed: blocking.length === 0, detail: blocking.length ? JSON.stringify(blocking.map((f) => ({ check: f.check, viewport: f.viewport, selector: f.selector, description: f.description }))) : "no blocking render findings" });
      } else {
        guard.write(out.pathPattern, JSON.stringify(value, null, 2) + "\n");
        kinds.set(out.pathPattern, { kind: out.kind, schemaId: out.schemaId });
        values.set(out.pathPattern, value);
      }
      checks.push(...runDeterministic(c.passChecklist, value, out.kind));
    }
    return { kind: "work", staged: guard.written, kinds, values, checks, inputVersions: pack.inputVersions, renders };
  }

  /** Independent review: a fresh context with only the output, the brief and the producer's checklist or scorecard. */
  private async review(task: any, signal: AbortSignal): Promise<ReviewResult> {
    const target = this.store.get("SELECT * FROM task WHERE id = ?", task.reviews_task)!;
    const producer = this.registry.get(target.agent_id).contract;
    if (String(task.node_id).endsWith("#qa")) return this.qaReview(task, target, signal);
    const versions0 = parse<any[]>(target.output_versions_json, []);
    if (producer.reviewSchema === "humaniser-v1") return this.humaniserReview(task, target, signal);
    if (producer.reviewSchema.startsWith("design-") && versions0.some((v) => v.path.endsWith(".html"))) return this.designReview(task, target, signal);
    const { contract: checker } = this.registry.get(task.agent_id);
    const p = this.project(task);
    const versions = parse<any[]>(target.output_versions_json, []);
    const docs = versions.map((v) => { const r = readVersion(this.store, v.versionId); return `### ${r.path} v${v.version}\n${r.path.endsWith(".html") ? pageForSearch(r.content) : r.content}`; });
    const page = versions.find((v) => v.path.endsWith(".html"));
    const found = page ? rendersOf(this.store, page.versionId)?.manifest.findings.filter((f) => f.check.startsWith("search:")) : undefined;
    // The plan and facts the work had to follow, so the check is against them and not against taste.
    const against = checker.department === "quality" || checker.department === "growth" ? ["seo/plan/search-plan.json", "seo/answers/answer-sheet.json"].filter((f) => producer.inputs.some((i) => producer.id !== "seo-strategist" && f.endsWith(`${i.kind}.json`))).map((f) => [f, this.upstreamJson(target, f)] as const).filter(([, x]) => x) : [];
    const kinds = new Set(versions.map((v) => producer.outputs.find((o) => o.pathPattern === v.path)?.kind));
    const reviewerItems = producer.passChecklist.filter((i) => !i.appliesTo || i.appliesTo.some((k) => kinds.has(k)));
    const measured = versions[0]?.measurements ?? [];
    const system = [
      `You are the ${checker.role} at Beawers. ${checker.instructions}`,
      `You are reviewing work by the ${producer.role}. You did not produce it. Do not rewrite it; score it and file findings.`,
      `Answer with one JSON object only.`,
    ].join("\n\n");
    const prompt = [
      `Project: ${p.name}\nDescription: ${p.description ?? "(none)"}`,
      against.length ? `What it had to follow:\n${against.map(([f, x]) => `### ${f}\n${JSON.stringify(x, null, 2)}`).join("\n\n")}` : "",
      `Work under review:\n${docs.join("\n\n")}`,
      found ? `### Search check, measured in a browser by the runtime\n${found.length ? JSON.stringify(found.map((f) => ({ check: f.check, severity: f.severity, fixBy: f.fixBy, beforeLaunchOnly: !!f.launch, description: f.description })), null, 2) : "Nothing found."}\nFacts still missing from the owner (fixBy owner) never fail this work: they are listed for the launch.` : "",
      `Judge every checklist item; you decide pass or fail:\n${reviewerItems.map((i) => `- [${i.id}] ${i.text}`).join("\n")}`,
      measured.length ? `### Measured by the runtime (facts to help you; the decision is yours)\n${JSON.stringify(measured.map((m: any) => ({ item: m.id, measuredOk: m.passed, detail: m.detail })), null, 2)}` : "",
      `Passing needs outcome "passed", every item passed and no critical finding.`,
      this.weakStepAsk(target),
      `JSON schema of the answer:\n${JSON.stringify(z.toJSONSchema(ReviewOutput, { io: "input" }))}`,
    ].filter(Boolean).join("\n\n");
    const { value } = await this.router.completeJson(
      { projectId: task.project_id, taskId: task.id, attempt: task.attempt },
      { modelClass: checker.modelClass ?? "reasoning", system, prompt, maxTokens: checker.budget.maxTokens, meta: { schemaId: "review@1", nodeId: target.node_id, role: checker.id, attempt: task.attempt, projectName: p.name, projectDescription: p.description ?? "", review: true, taskId: task.id, projectId: task.project_id } },
      ReviewOutput, checker.budget, signal,
    );
    return { kind: "review", review: value, reviewedVersions: versions.map((v) => v.versionId), checks: [] };
  }

  /** Lets the checker point at the one step that went wrong, so a fix redoes that and not the whole handbook. */
  private weakStepAsk(target: any): string {
    const hb = this.registry.handbook(target.agent_id), pick: string[] | undefined = this.nodeFor(target)?.steps;
    const steps = (hb?.steps ?? []).filter((s) => !pick || pick.includes(s.id));
    return steps.length ? `If it fails, name in weakStep the one step whose work needs redoing: ${steps.map((s) => `${s.id} (${s.title})`).join(", ")}.` : "";
  }

  /**
   * Humaniser review. The runtime measures half the score (stock phrases, rhythm, plain wording); the checker, a different
   * employee, judges voice match and specificity, and whether every fact was preserved. The engine adds them: 70 passes.
   */
  private async humaniserReview(task: any, target: any, signal: AbortSignal): Promise<ReviewResult> {
    const { contract: checker } = this.registry.get(task.agent_id);
    const p = this.project(task);
    const versions = parse<any[]>(target.output_versions_json, []);
    const copyV = versions.find((v) => v.path.endsWith(".json"));
    if (!copyV) throw new Error("No humanised copy to review");
    const copy = JSON.parse(readVersion(this.store, copyV.versionId).content);
    const m = humaniserMeasurements(copy);
    // The draft it was made from, so the checker can compare facts.
    const ups = this.upstream(target);
    const draftV = ups.flatMap((u) => parse<any[]>(u.output_versions_json, [])).find((v) => v.path.endsWith("copy-deck.json"));
    const draft = draftV ? readVersion(this.store, draftV.versionId).content : "(the draft is not available)";
    const system = [`You are the ${checker.role} at Beawers. ${checker.instructions}`, `You are checking the Humaniser's work. You did not produce it. Judge it; never rewrite it.`, `Answer with one JSON object only.`].join("\n\n");
    const prompt = [
      `Project: ${p.name}`,
      `### Original draft\n${draft}`,
      `### Humanised copy under review\n${JSON.stringify(copy, null, 2)}`,
      `### Measured by the runtime (50 points, already counted; do not score these again)\n${JSON.stringify(m, null, 2)}`,
      `### You score the other 50 points\n- voiceMatch (0 to 25): does it sound like this business and the owner's and customers' own words?\n- specificity (0 to 25): concrete details, names, places and numbers from real facts, not generic claims.\n- factsPreserved: every fact, number and keyword heading from the draft is still there and nothing was invented (no fake quotes, testimonials or stories). If false, it fails whatever the score.`,
      `The total is the measured points plus your two scores. ${HUMANISER_PASS} or more passes.`,
      `JSON schema of the answer:\n${JSON.stringify(z.toJSONSchema(HumaniserReviewOutput, { io: "input" }))}`,
    ].join("\n\n");
    const { value } = await this.router.completeJson(
      { projectId: task.project_id, taskId: task.id, attempt: task.attempt },
      { modelClass: checker.modelClass ?? "writing", system, prompt, maxTokens: checker.budget.maxTokens,
        meta: { schemaId: "humaniser-review@1", nodeId: target.node_id, role: checker.id, attempt: task.attempt, projectName: p.name, projectDescription: p.description ?? "", review: true, taskId: task.id, projectId: task.project_id } },
      HumaniserReviewOutput, checker.budget, signal,
    );
    const total = Math.round((m.measured + value.voiceMatch + value.specificity) * 10) / 10;
    const critical = value.findings.some((f) => f.severity === "critical") || !value.factsPreserved;
    const findings: ReviewFinding[] = [
      ...(value.factsPreserved ? [] : [{ severity: "critical" as const, category: "facts", description: "A fact, number or keyword heading was changed or invented", expected: "Preserve every fact from the draft" }]),
      ...m.stockPhrasesFound.map((ph) => ({ severity: "major" as const, category: "stock-phrase", description: `Stock phrase still in the copy: "${ph}"`, expected: "A specific, plain alternative" })),
      ...value.findings.map((f) => ({ severity: f.severity, category: "voice", description: f.slot ? `[${f.slot}] ${f.description}` : f.description, expected: f.expected })),
    ];
    return {
      kind: "review", reviewedVersions: versions.map((v) => v.versionId), checks: [], rubric: "humaniser-v1",
      review: { outcome: total >= HUMANISER_PASS && !critical ? "passed" : "failed", score: total, checklist: [], findings },
      scorecard: [
        { id: "stock-phrase-free", score: m.points.stockFree, why: `of 20; ${m.stockPhraseCount} stock phrase(s) found` },
        { id: "natural-rhythm", score: m.points.rhythm, why: `of 15; sentence variation ${m.sentenceVariation}, ${m.contractions} contractions` },
        { id: "plain-wording", score: m.points.plainWording, why: `of 15; reading ease ${m.readingEase}` },
        { id: "voice-match", score: value.voiceMatch, why: `of 25; ${value.voiceWhy}` },
        { id: "specificity", score: value.specificity, why: `of 25; ${value.specificityWhy}` },
      ],
    };
  }

  /**
   * QA agent review (Visual QA for pages, QA Lead for owner-checked documents): judges the measured checklist and,
   * for pages, the render report and screenshots. Decides what blocks; the runtime only measured.
   */
  private async qaReview(task: any, target: any, signal: AbortSignal): Promise<ReviewResult> {
    const producer = this.registry.get(target.agent_id).contract;
    const { contract: qa } = this.registry.get(task.agent_id);
    const p = this.project(task);
    const versions = parse<any[]>(target.output_versions_json, []);
    const docs = versions.filter((v) => !v.path.endsWith(".html")).map((v) => { const r = readVersion(this.store, v.versionId); return `### ${r.path} v${v.version}\n${r.content}`; });
    const page = versions.find((v) => v.path.endsWith(".html"));
    const r = page ? rendersOf(this.store, page.versionId) : null;
    const images = r ? [...shots(r.manifest, r.dir, ["fold"]), ...shots(r.manifest, r.dir, ["full"], ["mobile"]), ...strips(r.manifest, r.dir)] : [];
    const kinds = new Set(versions.map((v) => producer.outputs.find((o) => o.pathPattern === v.path)?.kind));
    const items = producer.passChecklist.filter((i) => !i.appliesTo || i.appliesTo.some((k) => kinds.has(k)));
    const measured = versions[0]?.measurements ?? [];
    const system = [
      `You are the ${qa.role} at Beawers. ${qa.instructions}`,
      `You are checking work by the ${producer.role} before it goes further. You did not produce it. Never fix it; decide and file findings.`,
      `Answer with one JSON object only.`,
    ].join("\n\n");
    const prompt = [
      `Project: ${p.name}`,
      docs.length ? `Work under check:\n${docs.join("\n\n")}` : "",
      items.length ? `Checklist, judge every item:\n${items.map((i) => `- [${i.id}] ${i.text}`).join("\n")}` : "",
      measured.length ? `### Measured by the runtime (facts; you decide what they mean)\n${JSON.stringify(measured.map((m: any) => ({ item: m.id, measuredOk: m.passed, detail: m.detail })), null, 2)}` : "",
      r ? `### Render report (1440, 1024 and 390 px). Screenshots attached: ${images.map((f) => path.basename(f, ".jpg")).join(", ")}\n${JSON.stringify(r.manifest.findings.filter((f) => !f.check.startsWith("search:")).map((f) => ({ check: f.check, flagged: f.blocking, severity: f.severity, viewport: f.viewport, selector: f.selector, description: f.description })), null, 2)}` : "",
      r ? `Fail the page for anything that breaks it for a visitor: content wider than the screen, broken images or requests, errors, fonts not loading, text that fails WCAG AA contrast, serious accessibility problems, placeholder or stock AI copy. Report-only items (tap targets, h1 count) never fail it on their own. Look at the screenshots, not just the report.` : "",
      `Passing needs outcome "passed", every checklist item passed and no critical finding.`,
      `JSON schema of the answer:\n${JSON.stringify(z.toJSONSchema(ReviewOutput, { io: "input" }))}`,
    ].filter(Boolean).join("\n\n");
    const { value } = await this.router.completeJson(
      { projectId: task.project_id, taskId: task.id, attempt: task.attempt },
      { modelClass: qa.modelClass ?? "vision", system, prompt, maxTokens: qa.budget.maxTokens, images,
        meta: { schemaId: r ? "visual-qa@1" : "review@1", nodeId: target.node_id, role: qa.id, attempt: task.attempt, projectName: p.name, projectDescription: p.description ?? "", review: true, taskId: task.id, projectId: task.project_id } },
      ReviewOutput, qa.budget, signal,
    );
    return { kind: "review", review: value, reviewedVersions: versions.map((v) => v.versionId), checks: [], rubric: `${qa.id}:qa` };
  }

  /**
   * Design Critic review of a rendered page: screenshots, deterministic findings, the approved brand and
   * direction, and prior findings. The model scores criteria 1 to 5; the engine computes the weighted total.
   */
  private async designReview(task: any, target: any, signal: AbortSignal): Promise<ReviewResult> {
    const producer = this.registry.get(target.agent_id).contract;
    const { contract: critic } = this.registry.get(task.agent_id);
    const rubric = this.registry.rubric(producer.reviewSchema);
    const p = this.project(task);
    const versions = parse<any[]>(target.output_versions_json, []);
    const htmlVersion = versions.find((v) => v.path.endsWith(".html"));
    const sideVersion = versions.find((v) => v.path.endsWith(".json"));
    const r = htmlVersion ? rendersOf(this.store, htmlVersion.versionId) : null;
    if (!r) throw new Error(`No render found for ${target.node_id}; the design critic only judges rendered pages`);
    const images = [...shots(r.manifest, r.dir, ["fold"]), ...shots(r.manifest, r.dir, ["full"], ["desktop", "mobile"]), ...strips(r.manifest, r.dir)];
    const approved = this.approvedDirection(target)?.images ?? [];
    const pack = this.contextPack({ ...target, feedback_json: null, output_versions_json: null, agent_id: target.agent_id });
    const prior = this.store.all(`SELECT f.severity, f.category, f.description, f.viewport FROM finding f JOIN review rv ON rv.id = f.review_id
      WHERE rv.reviewer_task IN (SELECT id FROM task WHERE reviews_task = ?) AND f.severity <> 'note'`, target.id);
    const gte = producer.acceptance.find((a) => a.check === "design-score")?.gte ?? 85;
    const system = [
      `You are the ${critic.role} at Beawers. ${critic.instructions}`,
      `You are reviewing work by the ${producer.role}. You did not produce it. You have no write access; never rewrite it.`,
      `Answer with one JSON object only.`,
    ].join("\n\n");
    const prompt = [
      `Project: ${p.name}`,
      `Screenshots attached, in order: ${images.map((f) => path.basename(f, ".jpg")).join(", ")} (fold = above the fold; full = full page, with reduced motion; motion = the moving page while a visitor scrolls it, in reading order).${approved.length ? ` After them come the ${approved.length} pictures the owner approved, in the order listed under the approved design. Compare the built page with them.` : ""}`,
      `### What the designer said about it\n${sideVersion ? readVersion(this.store, sideVersion.versionId).content : "(nothing)"}`,
      `### Render report measured by the runtime (the Visual QA agent already passed it)\n${JSON.stringify(r.manifest.findings.filter((f) => !f.check.startsWith("search:")).map((f) => ({ check: f.check, severity: f.severity, viewport: f.viewport, selector: f.selector, description: f.description })), null, 2)}`,
      prior.length ? `### Findings from earlier reviews: say for each whether it is resolved\n${JSON.stringify(prior, null, 2)}` : "",
      `### Brief, brand and direction the design must follow\n${pack.text}`,
      rubric.principle ? `### The rule that matters most\n${rubric.principle}` : "",
      rubric.banList ? `### Ban list of generic patterns. Any match goes in banListMatches and is a critical finding:\n${rubric.banList.map((b: string) => `- ${b}`).join("\n")}` : "",
      rubric.aiTells ? `### Signs that a design was made by AI. List every one you see in aiTells, with where it is:\n${rubric.aiTells.map((b: string) => `- ${b}`).join("\n")}\nThe runtime counted some of them under "ai-look" in the render report. ${AI_TELLS_FAIL} or more fail the page.` : "",
      r.manifest.motion ? `### Motion measured on the running page\n${JSON.stringify({ megabytes: r.manifest.motion.megabytes, ...r.manifest.motion.facts })}` : "",
      `### Scorecard (${rubric.id}). Score every criterion 1 to 5 against these anchors:\n${rubric.criteria.map((c: any) => `- ${c.id} (${Math.round(c.weight * 100)}%): 1 = ${c.anchors["1"]}; 3 = ${c.anchors["3"]}; 5 = ${c.anchors["5"]}`).join("\n")}`,
      `Every finding needs a viewport and a region (a box in screenshot pixels). Order findings: ${rubric.redlineOrder.join(", ")}. A critical finding (broken function, brand violation, mobile overflow, accessibility blocker) fails the page whatever the score. The page passes at ${gte} or more.`,
      `JSON schema of the answer:\n${JSON.stringify(z.toJSONSchema(DesignReviewOutput, { io: "input" }))}`,
    ].filter(Boolean).join("\n\n");
    const { value } = await this.router.completeJson(
      { projectId: task.project_id, taskId: task.id, attempt: task.attempt },
      { modelClass: critic.modelClass ?? "vision", system, prompt, maxTokens: critic.budget.maxTokens, images: [...images, ...approved],
        meta: { schemaId: "design-review@1", nodeId: target.node_id, role: critic.id, attempt: task.attempt, projectName: p.name, projectDescription: p.description ?? "", review: true, taskId: task.id, projectId: task.project_id } },
      DesignReviewOutput.refine((v) => rubric.criteria.every((c: any) => v.criteria.some((x) => x.id === c.id)), { message: `score every criterion: ${rubric.criteria.map((c: any) => c.id).join(", ")}` }),
      critic.budget, signal,
    );
    const score = Math.round(rubric.criteria.reduce((sum: number, c: any) => sum + c.weight * (value.criteria.find((x) => x.id === c.id)!.score / 5) * 100, 0) * 10) / 10;
    const banned = value.banListMatches ?? [];
    const tells = rubric.aiTells ? value.aiTells ?? [] : [];
    const critical = value.findings.some((f) => f.severity === "critical") || banned.length > 0 || tells.length >= AI_TELLS_FAIL;
    const findings: ReviewFinding[] = [...banned.map((b) => ({ severity: "critical" as const, category: "originality" as const, criterion: "originality", description: `Matches a generic pattern on the ban list: ${b}`, expected: "A distinctive solution built on the signature idea", viewport: "desktop" as const, region: { x: 0, y: 0, w: 1440, h: 900 } })),
      ...tells.map((t) => ({ severity: tells.length >= AI_TELLS_FAIL ? "critical" as const : "major" as const, category: "originality" as const, criterion: "originality", description: `Looks AI-made: ${t.tell} (${t.where})`, expected: "A choice made for this brand instead", viewport: "desktop" as const, region: { x: 0, y: 0, w: 1440, h: 900 } })),
      ...value.findings].map((f) => ({
      severity: f.severity, category: f.category, criterion: f.criterion, description: f.description, expected: f.expected, viewport: f.viewport, region: f.region,
    }));
    return {
      kind: "review",
      review: { outcome: score >= gte && !critical ? "passed" : "failed", score, checklist: [], findings },
      reviewedVersions: versions.map((v) => v.versionId), checks: [], scorecard: value.criteria, rubric: rubric.id,
    };
  }
}
