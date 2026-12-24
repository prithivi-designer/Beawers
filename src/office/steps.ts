import type { Store } from "../store/db.ts";
import type { EventLog } from "../events.ts";
import type { Registry } from "../registry/registry.ts";
import { now } from "../util/ids.ts";
import { stepKey } from "../scheduler/scheduler.ts";
import { REVIEW_STEPS, type Requirement } from "../registry/handbook.ts";
import { parse } from "../store/db.ts";
import { readVersion } from "../workspace.ts";
import { reportsMedia } from "./media.ts";
import { allowsGenerated, ownerPhotos, photoSource } from "./photos.ts";

const MAX_OUTPUT = 40_000;

/** The company rules every employee gets in their badge, from the eight worker rules in the spec. */
export const COMPANY_RULES = [
  "Own your deliverable: you produce your outputs, nobody else's.",
  "Evidence: every factual claim has a source URL or is labelled an assumption. Never invent numbers or links.",
  "No fake completion: only say you did something you actually did with a tool.",
  "Hand off files and structured answers, not chat summaries.",
  "Read the approved project decisions before you start.",
  "Write only through the runtime; never touch another employee's work.",
  "Your work is checked against explicit pass/fail items. Do the step fully before you submit it.",
  "If you are blocked and only the owner can unblock you, finish with a needsOwnerInput answer instead of guessing.",
];

/**
 * Step-by-step work. The runtime hands an employee one handbook step at a time and stores each step's output.
 * A task that is restarted after a crash resumes at its first unfinished step. A fix after a review, or after the owner
 * asked for a change, is one step on the version that exists; the handbook is not worked again.
 */
export class StepEngine {
  private store: Store;
  private events: EventLog;
  private registry: Registry;
  constructor(store: Store, events: EventLog, registry: Registry) {
    this.store = store;
    this.events = events;
    this.registry = registry;
  }

  private task(taskId: string) {
    const t = this.store.get("SELECT * FROM task WHERE id = ?", taskId);
    if (!t) throw new Error(`Unknown task ${taskId}`);
    if (t.status !== "running" && t.status !== "leased") throw new Error(`Task ${taskId} is ${t.status}; only a running task can do steps`);
    return t;
  }
  /** Pages the employee may count as reference captures: its assigned galleries plus the owner's own links. */
  private referenceHosts(t: any): string[] {
    const lib = this.registry.references;
    const assigned: string[] = lib?.assignments?.[t.agent_id] ?? [];
    const ids = assigned.includes("*") ? (lib?.sources ?? []).map((s: any) => s.id) : assigned;
    const hosts = (lib?.sources ?? []).filter((s: any) => ids.includes(s.id)).map((s: any) => new URL(s.url).hostname.replace(/^www\./, ""));
    const own = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE a.project_id = ? AND a.relative_path = 'decisions/owner-references.json' ORDER BY v.version DESC LIMIT 1`, t.project_id);
    if (own) for (const r of JSON.parse(readVersion(this.store, own.id).content).references ?? []) { try { hosts.push(new URL(r.url).hostname.replace(/^www\./, "")); } catch {} }
    return [...new Set<string>(hosts)];
  }

  /** null when the step's evidence is in; otherwise what is missing, in words the agent can act on. */
  private missingEvidence(t: any, requires: Requirement[]): string | null {
    // An image tool the owner does not want used on this site is treated as not there.
    const media = reportsMedia(parse<string[]>(t.client_tools_json, [])) && allowsGenerated(photoSource(this.store, t.project_id));
    const TOOL: Record<string, string> = { capture: "beawers_capture_page", logo: "beawers_save_logo", image: "beawers_find_image then beawers_save_image", generated: "beawers_save_image_url (with your image tool's result)", drawn: "beawers_draw_picture", study: "beawers_study_site", search: "beawers_save_search (after you really ran the search)" };
    for (const r of requires) {
      if (r.whenMedia !== undefined && r.whenMedia !== media) continue;
      if (r.unless === "owner-photos" && ownerPhotos(this.store, t.project_id).length) continue;
      let rows = this.store.all(`SELECT kind, ref FROM task_evidence WHERE task_id = ? AND at >= ? AND kind IN (${r.evidence.map(() => "?").join(",")})`, t.id, (r as any).since ?? "", ...r.evidence);
      let where = "";
      if (r.from === "references") {
        const hosts = this.referenceHosts(t);
        rows = rows.filter((x) => { try { const h = new URL(x.ref).hostname.replace(/^www\./, ""); return hosts.some((a) => h === a || h.endsWith("." + a)); } catch { return false; } });
        where = ` from your reference galleries or the owner's links (${hosts.join(", ")})`;
      }
      if (r.evidence.includes("study")) {
        rows = [...new Map(rows.map((x) => [new URL(x.ref).hostname.replace(/^www\./, ""), x])).values()];
        where = " of different sites";
      }
      if (rows.length < r.min) {
        const kinds = r.evidence.join(" or ");
        return `This step needs at least ${r.min} ${kinds} record${r.min > 1 ? "s" : ""}${where}; the runtime has ${rows.length}. Do the real work with ${r.evidence.map((k) => TOOL[k]).join(" or ")}, then submit again.`;
      }
    }
    return null;
  }

  /** The next unfinished step, or null when every step is done. */
  nextUnfinished(taskId: string): { id: string; title: string } | null {
    const t = this.store.get("SELECT * FROM task WHERE id = ?", taskId);
    if (!t) return null;
    const finished = new Set(this.done(t).map((d) => d.step_id));
    return this.steps(t).find((s) => !finished.has(s.id)) ?? null;
  }

  touch(taskId: string) { this.store.run("UPDATE task SET last_agent_at = ? WHERE id = ?", now(), taskId); }

  private fh(t: any) { return stepKey(t); }
  /** The single step of a fix, with the instructions of the weak step the reviewer named. */
  private fixStep(fb: any, all: any[], node: any) {
    const weak = all.find((s) => s.id === fb.weakStep);
    const pictures = node?.images === "required";
    return [{
      id: "targeted-fix", title: weak ? `Fix: ${weak.title}` : "Fix what was named", activity: weak?.activity ?? "draw",
      do: `Open your current version in the brief. Change only what the feedback names${fb.sections?.length ? ` (sections: ${fb.sections.join(", ")})` : ""} and leave everything else exactly as it is. Do not start over.${weak ? ` The step to redo: ${weak.do}` : ""}${pictures ? " Make the changed pictures again with beawers_draw_picture (pass the drawing's source in from, with small edits) or with your image tool and beawers_save_image_url, and look at them." : ""}`,
      output: "A list of what you changed, one line per finding",
      requires: pictures ? [{ evidence: ["generated", "drawn"], min: 1, since: fb.at }] : [],
    }];
  }
  /** The steps for this task: the reviewer steps for a check, or the subset of the handbook its workflow node names. */
  private steps(t: any): { id: string; title: string; activity: any; do: string; output: string; requires?: Requirement[] }[] {
    const hb = this.registry.handbook(t.agent_id);
    if (t.kind === "review") return hb?.reviewSteps ?? REVIEW_STEPS;
    if (hb) {
      const run = this.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", t.workflow_run_id);
      const node = run ? JSON.parse(run.graph_json).nodes.find((n: any) => n.id === t.node_id) : null;
      const pick: string[] | undefined = node?.steps;
      const all = pick ? hb.steps.filter((s) => pick.includes(s.id)) : hb.steps;
      const fb = parse<any>(t.feedback_json, null);
      return fb?.fix && parse<any[]>(t.output_versions_json, []).length ? this.fixStep(fb, all, node) as any : all;
    }
    return [{ id: "do-the-task", title: "Do the task", activity: "think" as const, do: "Do the task as briefed.", output: "The task output" }];
  }
  private done(t: any) {
    return this.store.all("SELECT step_id, step_index, output FROM task_step WHERE task_id = ? AND feedback_hash = ? AND done_at IS NOT NULL ORDER BY step_index", t.id, this.fh(t));
  }

  clockIn(taskId: string) {
    const t = this.task(taskId);
    this.touch(t.id);
    const hb = this.registry.handbook(t.agent_id);
    const c = this.registry.get(t.agent_id).contract;
    const steps = this.steps(t);
    const finished = this.done(t);
    this.events.emit("worker.clocked_in", { node: t.node_id, role: t.agent_id, title: hb?.title ?? c.role, total: steps.length, resumedAt: finished.length }, t.project_id, t.id);
    const need = steps.filter((x) => x.requires?.length).map((x) => `${x.title}: ${x.requires!.map((r) => `${r.min}+ ${r.evidence.join("/")}${r.from ? " from references" : ""}${r.whenMedia === true ? " (when you have a media tool)" : r.whenMedia === false ? " (when you have none)" : ""}`).join("; ")}`);
    return {
      evidenceRequired: need,
      badge: { role: t.agent_id, title: hb?.title ?? c.role, department: hb?.department ?? c.department, summary: hb?.summary ?? "", reportsTo: c.reportsTo, principles: hb?.notes ?? [] },
      rules: COMPANY_RULES,
      neverDo: c.outOfScope,
      steps: steps.map((s, i) => ({ n: i + 1, id: s.id, title: s.title, output: s.output })),
      progress: { done: finished.length, total: steps.length },
      resumeFrom: finished.map((f) => ({ step: f.step_id, output: f.output })),
      next: "Call beawers_next_step.",
    };
  }

  nextStep(taskId: string) {
    const t = this.task(taskId);
    this.touch(t.id);
    const steps = this.steps(t);
    const fh = this.fh(t);
    const finished = new Set(this.done(t).map((d) => d.step_id));
    const index = steps.findIndex((s) => !finished.has(s.id));
    if (index < 0) return { done: true, progress: { done: steps.length, total: steps.length }, message: "Every step is done. Now give your final answer: one JSON object exactly as the brief's schema asks (or needsOwnerInput if you are blocked). Do not call another step tool." };
    const s = steps[index];
    this.store.run(`INSERT INTO task_step (task_id, step_id, feedback_hash, step_index, started_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task_id, step_id, feedback_hash) DO UPDATE SET started_at = excluded.started_at`, t.id, s.id, fh, index, now());
    this.events.emit("step.started", { node: t.node_id, role: t.agent_id, stepIndex: index + 1, total: steps.length, step: s.id, title: s.title, activity: s.activity, output: s.output }, t.project_id, t.id);
    return { done: false, step: { n: index + 1, of: steps.length, id: s.id, title: s.title, do: s.do, produce: s.output, requires: s.requires ?? [] }, message: `Do this step now. When it is finished, call beawers_submit_step with stepId "${s.id}" and your output for it.` };
  }

  submitStep(taskId: string, stepId: string, output: string) {
    const t = this.task(taskId);
    const steps = this.steps(t);
    const fh = this.fh(t);
    const finished = new Set(this.done(t).map((d) => d.step_id));
    const index = steps.findIndex((s) => !finished.has(s.id));
    if (index < 0) throw new Error("All steps are already done. Give your final answer.");
    this.touch(t.id);
    if (steps[index].id !== stepId) throw new Error(`The current step is "${steps[index].id}", not "${stepId}". Steps go in order; call beawers_next_step.`);
    const text = String(output ?? "").trim();
    if (text.length < 20) throw new Error(`The output for "${steps[index].title}" is empty or too short. Do the step and submit what you produced (${steps[index].output}).`);
    const missing = this.missingEvidence(t, steps[index].requires ?? []);
    if (missing) throw new Error(missing);
    this.store.run(`INSERT INTO task_step (task_id, step_id, feedback_hash, step_index, output, started_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id, step_id, feedback_hash) DO UPDATE SET output = excluded.output, done_at = excluded.done_at`,
      t.id, stepId, fh, index, text.slice(0, MAX_OUTPUT), now(), now());
    const s = steps[index];
    this.events.emit("step.done", { node: t.node_id, role: t.agent_id, stepIndex: index + 1, total: steps.length, step: s.id, title: s.title, activity: s.activity, output: s.output }, t.project_id, t.id);
    const left = steps.length - index - 1;
    return { saved: true, progress: { done: index + 1, total: steps.length }, next: left ? "Call beawers_next_step." : "That was the last step. Call beawers_next_step once more, then give your final answer." };
  }

  /** What each running task is doing right now: for the live office. */
  current(t: any): { stepIndex: number; total: number; title: string; activity: string } | null {
    const steps = this.steps(t);
    const fh = this.fh(t);
    const rows = this.store.all("SELECT step_id, done_at FROM task_step WHERE task_id = ? AND feedback_hash = ? ORDER BY step_index", t.id, fh);
    const finished = new Set(rows.filter((r) => r.done_at).map((r) => r.step_id));
    const index = steps.findIndex((s) => !finished.has(s.id));
    if (index < 0) return { stepIndex: steps.length, total: steps.length, title: "Writing the final answer", activity: "type" };
    return { stepIndex: index + 1, total: steps.length, title: steps[index].title, activity: steps[index].activity };
  }
}
