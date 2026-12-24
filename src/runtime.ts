import fs from "node:fs";
import path from "node:path";
import { type Paths, isCloudSynced } from "./paths.ts";
import { Store, json, parse } from "./store/db.ts";
import { EventLog } from "./events.ts";
import { Registry } from "./registry/registry.ts";
import { ModelRouter } from "./models/router.ts";
import { Scheduler, loadSchedulerConfig } from "./scheduler/scheduler.ts";
import { DagEngine } from "./engine/dag.ts";
import { type LoadedTemplate, loadTemplates } from "./engine/templates.ts";
import { WORKSPACE_DIRS, WriteGuard, promoteAndRegister, readVersion, stagingDir, writeProjectSnapshot } from "./workspace.ts";
import { newId, now, slugify } from "./util/ids.ts";
import { OUTPUT_SCHEMAS } from "./registry/schemas.ts";
import { KEYCHAIN_SERVICE, credentialSource } from "./models/providers/anthropic.ts";
import { deskQueue } from "./models/providers/desktop.ts";
import { optionCard } from "./office/cards.ts";
import { rendersOf } from "./workers/executor.ts";
import { closeRenderer } from "./render/render.ts";
import { StepEngine } from "./office/steps.ts";
import { OfficeTools } from "./office/tools.ts";
import type { PictureSize } from "./office/studio.ts";
import { acceptVersion, triedVersions, versionPictures } from "./office/versions.ts";
import { numberedSheet, readable } from "./office/sheet.ts";
import { stepKey } from "./scheduler/scheduler.ts";
import { searchDataNames, searchSourceAdvice } from "./search/sources.ts";
import { mediaNames, mediaServers, reportsMedia } from "./office/media.ts";

/** What the agency asks the owner before a project starts. Required answers block project creation. */
export const INTAKE_QUESTIONS = [
  { key: "business", required: true, question: "What does the business do or sell?" },
  { key: "audience", required: true, question: "Who is the site for (main customers)?" },
  { key: "goal", required: true, question: "What should the site achieve first (for example orders, bookings, enquiries)?" },
  { key: "existingSite", required: false, question: "Is there an existing website? (URL)" },
  { key: "competitors", required: false, question: "Which competitors or similar businesses do you know?" },
  { key: "mustHave", required: false, question: "Anything the site must have or must avoid?" },
  { key: "brandAssets", required: false, question: "Do you have a logo, colours or fonts already?" },
  { key: "domain", required: false, question: "What web address will the site use, if you know it?" },
  { key: "countries", required: false, question: "Which countries or towns are your customers in?" },
  { key: "businessFacts", required: false, question: "Which facts should customers find: business name, address, phone, opening hours, prices?" },
  { key: "profiles", required: false, question: "Links to your Google Business Profile, social pages or listings?" },
  { key: "photoSource", required: false, question: "Which photos may the site use? auto: your own photos first, then AI-made or free stock pictures. own: only your own photos. open-licence: your own and free stock photos, nothing AI-made. drawn: no photos, only drawings and 3D." },
  { key: "deadline", required: false, question: "Any deadline or budget limits?" },
];

import { PROTOCOL_VERSION, RUNTIME_VERSION } from "./version.ts";
export { PROTOCOL_VERSION, RUNTIME_VERSION };

/** Everything beawersd owns. The IPC layer calls `handle(method, params)`. */
export class Runtime {
  readonly store: Store;
  readonly events: EventLog;
  readonly registry: Registry;
  readonly router: ModelRouter;
  readonly scheduler: Scheduler;
  readonly engine: DagEngine;
  readonly steps: StepEngine;
  readonly tools: OfficeTools;
  private snapshotTimers = new Map<string, NodeJS.Timeout>();
  /** Set by the daemon once the live office page is listening. */
  officeUrl: string | null = null;

  readonly paths: Paths;
  readonly templates: Map<string, LoadedTemplate>;

  private constructor(paths: Paths, templates: Map<string, LoadedTemplate>) {
    this.paths = paths;
    this.templates = templates;
    this.store = new Store(paths.database);
    this.events = new EventLog(this.store, paths.logs);
    this.registry = Registry.load(paths.company);
    this.registry.sync(this.store);
    this.router = new ModelRouter(this.store, paths.company);
    let engine!: DagEngine;
    this.scheduler = new Scheduler(this.store, this.events, this.registry, this.router, loadSchedulerConfig(paths.company), (t) => engine.nodeOf(t));
    engine = new DagEngine(this.store, this.events, this.registry, templates, (id) => this.scheduler.cancelInflight(id));
    this.engine = engine;
    this.steps = new StepEngine(this.store, this.events, this.registry);
    this.tools = new OfficeTools(this.store, this.events, this.registry);
    this.scheduler.onApproved = (t) => {
      const brief = parse<any[]>(t.output_versions_json, []).find((v) => v.path === "strategy/project-brief.json");
      if (!brief) return;
      try {
        const skips = JSON.parse(readVersion(this.store, brief.versionId).content)?.staffing?.skip ?? [];
        if (skips.length) this.engine.applyStaffing(t.workflow_run_id, skips);
      } catch { /* a malformed brief is caught by its schema before it gets here */ }
    };
    this.scheduler.onChange = (pid) => {
      for (const r of this.store.all("SELECT id FROM workflow_run WHERE project_id = ? AND status = 'running'", pid)) this.engine.checkFinished(r.id);
      this.snapshot(pid);
    };
  }

  static async open(paths: Paths): Promise<Runtime> {
    if (isCloudSynced(paths.projectsRoot)) throw new Error(`Refusing a cloud-synced projects folder: ${paths.projectsRoot}`);
    const templates = await loadTemplates(paths.company);
    const rt = new Runtime(paths, templates);
    rt.scheduler.recover();
    rt.events.emit("runtime.started", { version: RUNTIME_VERSION, pid: process.pid, agents: rt.registry.all().length, templates: [...templates.keys()] });
    return rt;
  }

  start() { this.scheduler.start(); }
  async close() {
    await this.scheduler.stop();
    for (const t of this.snapshotTimers.values()) clearTimeout(t);
    await closeRenderer();
    this.store.close();
  }

  private snapshot(projectId: string) {
    clearTimeout(this.snapshotTimers.get(projectId));
    this.snapshotTimers.set(projectId, setTimeout(() => { try { writeProjectSnapshot(this.store, projectId); } catch {} }, 300));
  }

  private project(ref: string) {
    const p = this.store.get("SELECT * FROM project WHERE id = ? OR slug = ?", ref, ref);
    if (!p) throw new Error(`Unknown project "${ref}"`);
    return p;
  }

  // ---------- JSON-RPC surface ----------
  async handle(method: string, params: any = {}): Promise<unknown> {
    const fn = (this.methods as any)[method];
    if (!fn) throw Object.assign(new Error(`Unknown method ${method}`), { code: -32601 });
    return fn.call(this, params ?? {});
  }

  private methods = {
    "system.hello": (p: { protocol?: number }) => {
      if (p.protocol !== PROTOCOL_VERSION) throw new Error(`Adapter protocol ${p.protocol} does not match beawersd protocol ${PROTOCOL_VERSION}. Update the adapter and runtime together.`);
      return { version: RUNTIME_VERSION, protocol: PROTOCOL_VERSION, pid: process.pid, home: this.paths.home, projectsRoot: this.paths.projectsRoot };
    },

    // ---------- the office: what an employee's worker calls ----------
    "office.clockIn": (p: { taskId: string }) => this.steps.clockIn(p.taskId),
    "office.nextStep": (p: { taskId: string }) => this.steps.nextStep(p.taskId),
    /** Everything the live office page draws: every employee's state, open gates, recent events. */
    "office.state": (p: { project?: string }) => this.officeState(p.project),
    "office.taskSteps": (p: { taskId: string }) => {
      const t = this.store.get("SELECT id, node_id, agent_id, status, attempt, project_id FROM task WHERE id = ?", p.taskId);
      if (!t) throw new Error(`Unknown task ${p.taskId}`);
      return { task: t, steps: this.store.all("SELECT step_id, step_index, output, started_at, done_at FROM task_step WHERE task_id = ? ORDER BY done_at IS NULL, step_index", p.taskId) };
    },
    "office.url": () => ({ url: this.officeUrl ?? null, note: this.officeUrl ? "Open this link in your browser. It only works on this Mac." : "The live office is not running." }),
    "office.tools": (p: { taskId: string }) => this.tools.allowed(p.taskId),
    "office.capturePage": (p: { taskId: string; url: string; name?: string }) => this.tools.capturePage(p.taskId, p.url, p.name),
    "office.studySite": (p: { taskId: string; url: string; name?: string }) => this.tools.studySite(p.taskId, p.url, p.name),
    "office.drawPicture": (p: { taskId: string; name: string; size: PictureSize; html?: string; from?: string; edits?: { find: string; replace: string }[]; alsoPhone?: boolean }) => this.tools.drawPicture(p.taskId, p),
    "office.findImages": (p: { taskId: string; query: string; count?: number; orientation?: any }) => this.tools.findImages(p.taskId, p.query, p.count, p.orientation),
    "office.saveImage": (p: { taskId: string; source: any; id: string; name: string }) => this.tools.saveImage(p.taskId, p.source, p.id, p.name),
    "office.saveImageUrl": (p: { taskId: string; url: string; name: string; generator: string; license?: string; prompt?: string }) => this.tools.saveImageUrl(p.taskId, p.url, p.name, p.generator, p.license, p.prompt),
    "office.saveLogo": (p: { taskId: string; name: string; svg: string; variant?: string }) => this.tools.saveLogo(p.taskId, p.name, p.svg, p.variant),
    "office.saveSearch": (p: any) => { const { taskId, ...rest } = p; return this.tools.saveSearch(taskId, rest); },
    /** Image, video and audio tools the owner's Claude Code already has (for design employees). */
    "office.mediaServers": () => mediaServers(),
    "office.submitStep": (p: { taskId: string; stepId: string; output: string }) => this.steps.submitStep(p.taskId, p.stepId, p.output),

    "agents.list": () => this.registry.all().map(({ contract: c, hash }) => ({ id: c.id, version: c.version, department: c.department, role: c.role, reportsTo: c.reportsTo, checkerRole: c.checkerRole, readOnly: c.readOnly, writeScope: c.writeScope, concurrencyClass: c.concurrencyClass, modelClass: c.modelClass, hash: hash.slice(0, 12) })),

    "models.describe": () => ({ ...this.router.describe(), credential: credentialSource() }),

    /** Switch every model class between the offline replay provider and Claude. */
    "models.use": (p: { provider: "agent" | "workers" | "claude" | "replay" }) => {
      const id = p.provider === "agent" ? "agent" : p.provider === "workers" ? "workers" : p.provider === "claude" ? "anthropic" : p.provider === "replay" ? "replay" : null;
      if (!id) throw new Error('provider must be "agent" (your own agent does the work through MCP, the default), "workers" (test mode: the backend starts Claude Code sessions, which spends your plan), "claude" (API key) or "replay" (offline placeholders)');
      if (id === "anthropic" && !credentialSource()) {
        throw new Error(`No Anthropic API key found. Store one in the Keychain first:\n  security add-generic-password -a "$USER" -s ${KEYCHAIN_SERVICE} -w\n(it prompts for the key; nothing is echoed)`);
      }
      const file = path.join(this.paths.company, "models.json");
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const k of Object.keys(cfg.classes)) cfg.classes[k] = [id];
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
      this.router.reload();
      this.events.emit("models.switched", { provider: id, credential: credentialSource() });
      return { ...this.router.describe(), credential: credentialSource() };
    },

    "project.create": (p: { name: string; slug?: string; description?: string; budgetUsd?: number; intake?: Record<string, any> }) => {
      if (!p.name) throw new Error("name is required");
      const missing = INTAKE_QUESTIONS.filter((q) => q.required && !String(p.intake?.[q.key] ?? "").trim());
      if (missing.length) {
        return { created: false, needsInfo: missing.map((q) => ({ key: q.key, question: q.question })), optional: INTAKE_QUESTIONS.filter((q) => !q.required).map((q) => ({ key: q.key, question: q.question })),
          message: "Ask the owner these questions before creating the project. Then call again with the answers in intake." };
      }
      const slug = slugify(p.slug ?? p.name);
      if (this.store.get("SELECT 1 FROM project WHERE slug = ?", slug)) throw new Error(`A project with slug "${slug}" already exists`);
      const ws = path.join(this.paths.projectsRoot, slug);
      if (fs.existsSync(ws) && fs.readdirSync(ws).length) throw new Error(`Workspace folder ${ws} already exists and is not empty`);
      for (const d of WORKSPACE_DIRS) fs.mkdirSync(path.join(ws, d), { recursive: true });
      const id = newId("prj");
      this.store.run("INSERT INTO project (id, slug, name, description, workspace_path, stage, budget_usd, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'created', ?, ?, ?)",
        id, slug, p.name, p.description ?? null, ws, p.budgetUsd ?? this.defaultBudget(), now(), now());
      this.saveOwnerFile(id, ws, "decisions/intake.json", "intake", { ...p.intake, name: p.name, savedAt: now() });
      this.events.emit("project.created", { slug, workspace: ws }, id);
      writeProjectSnapshot(this.store, id);
      return { created: true, id, slug, workspace: ws };
    },

    "project.list": () => this.store.all("SELECT id, slug, name, stage, budget_usd, workspace_path, created_at, migrated_from FROM project ORDER BY created_at"),

    "project.setBudget": (p: { project: string; budgetUsd: number }) => {
      const pr = this.project(p.project);
      this.store.run("UPDATE project SET budget_usd = ?, updated_at = ? WHERE id = ?", p.budgetUsd, now(), pr.id);
      this.events.emit("budget.raised", { budgetUsd: p.budgetUsd }, pr.id);
      return { ok: true };
    },

    "project.state": (p: { project: string }) => {
      const pr = this.project(p.project);
      const runs = this.store.all("SELECT * FROM workflow_run WHERE project_id = ? ORDER BY started_at DESC", pr.id).map((r) => this.runSummary(r));
      const gates = this.store.all("SELECT gate, decision, feedback, decided_at, source FROM gate_decision WHERE project_id = ? ORDER BY decided_at", pr.id);
      return { project: pr, runs, gates, cost: this.cost(pr.id) };
    },

    "workflow.templates": () => [...this.templates.values()].map(({ template: t, hash }) => ({ id: t.id, version: t.version, description: t.description, nodes: t.nodes.map((n) => n.id), hash: hash.slice(0, 12) })),

    "workflow.start": async (p: { project: string; template: string; skip?: string[] }) => {
      const pr = this.project(p.project);
      if (!this.store.get("SELECT 1 FROM artifact WHERE project_id = ? AND relative_path = 'decisions/intake.json'", pr.id)) {
        throw new Error(`Project ${pr.slug} has no intake yet. Ask the owner: ${INTAKE_QUESTIONS.filter((q) => q.required).map((q) => q.question).join(" ")} Then save it with beawers_update_intake.`);
      }
      const t = this.templates.get(p.template);
      if (!t) throw new Error(`Unknown template "${p.template}". Known: ${[...this.templates.keys()].join(", ")}`);
      const runId = await this.engine.start(t.template, pr.id, { skip: p.skip });
      this.scheduler.tick();
      return { runId };
    },

    "workflow.status": (p: { runId: string }) => {
      const r = this.store.get("SELECT * FROM workflow_run WHERE id = ?", p.runId);
      if (!r) throw new Error(`Unknown workflow run ${p.runId}`);
      return this.runSummary(r, true);
    },

    "workflow.cancel": async (p: { runId: string }) => { await this.engine.cancel(p.runId); return { ok: true }; },

    "task.list": (p: { runId?: string; project?: string }) => {
      const rows = p.runId
        ? this.store.all("SELECT * FROM task WHERE workflow_run_id = ? ORDER BY created_at", p.runId)
        : this.store.all("SELECT * FROM task WHERE project_id = ? ORDER BY created_at", this.project(p.project!).id);
      return rows.map((t) => this.taskView(t));
    },

    /** Work that used up its fix and waits for the owner: the best version to look at, and what is still wrong with it. */
    "version.pack": (p: { project: string; taskId?: string }) => {
      const pr = this.project(p.project);
      const waiting = this.store.all(`SELECT t.* FROM task t JOIN workflow_run w ON w.id = t.workflow_run_id WHERE t.project_id = ? AND t.kind = 'work' AND t.status = 'blocked'
        AND w.status IN ('running','awaiting_gate') ${p.taskId ? "AND t.id = ?" : ""} ORDER BY t.created_at`, pr.id, ...(p.taskId ? [p.taskId] : []));
      const visuals: { label: string; group: string; optionId?: string; file: string }[] = [];
      const items = waiting.map((t) => ({ t, tried: triedVersions(this.store, t.id) })).filter((x) => x.tried.length).map(({ t, tried }) => {
        const best = tried[0];
        for (const file of versionPictures(this.store, best)) visuals.push({ label: `${t.node_id}: best version (v${best.version}, score ${best.score})`, group: t.node_id, optionId: `v${best.version}`, file });
        return {
          taskId: t.id, node: t.node_id, role: t.agent_id, reason: t.blocked_reason, passMark: (this.engine.nodeOf(t) as any).passScore ?? this.registry.get(t.agent_id).contract.acceptance.find((a) => a.gte)?.gte ?? null,
          best: { version: best.version, score: best.score, files: best.files.map((f) => f.path), stillWrong: best.findings },
          tried: tried.map((v) => ({ version: v.version, score: v.score, by: v.reviewer, critical: v.critical })).sort((a, b) => a.version - b.version),
        };
      });
      return {
        waiting: items, visuals,
        decisions: items.length ? [
          { decision: "accept", note: "Take the best version as it is and continue. Pass version to take another one." },
          { decision: "fix", note: "One more targeted fix, with the owner's words in guidance. This spends more of the owner's plan." },
          { decision: "stop", note: "Stop the workflow; everything made so far is kept." },
        ] : [],
        howToAsk: items.length ? "Show the owner the best version and, in plain words, what is still wrong. Then ask: accept it, fix it once more (and what to change), or stop. Record only what the owner says, with beawers_record_version_decision. Do not decide for them and do not retry by yourself." : "Nothing is waiting for this decision.",
      };
    },

    "version.decide": async (p: { taskId: string; decision: "accept" | "fix" | "stop"; version?: number; guidance?: string }) => {
      const t = this.store.get("SELECT * FROM task WHERE id = ?", p.taskId);
      if (!t) throw new Error(`Unknown task ${p.taskId}`);
      if (t.status !== "blocked" || t.kind !== "work") throw new Error(`Task is ${t.status}; it is not waiting for a decision`);
      if (p.decision === "stop") { await this.engine.cancel(t.workflow_run_id, `stopped by the owner at ${t.node_id}`); return { ok: true, stopped: true }; }
      if (p.decision === "fix") return (this.methods as any)["task.retry"].call(this, { taskId: t.id, guidance: p.guidance });
      const tried = triedVersions(this.store, t.id);
      const v = p.version === undefined ? tried[0] : tried.find((x) => x.version === p.version);
      if (!v) throw new Error(tried.length ? `No reviewed version ${p.version}. Versions: ${tried.map((x) => x.version).join(", ")}` : "This task has no finished version to accept");
      const versions = acceptVersion(this.store, t, v);
      this.events.emit("task.accepted_by_owner", { node: t.node_id, version: v.version, score: v.score }, t.project_id, t.id);
      this.scheduler.onApproved(this.store.get("SELECT * FROM task WHERE id = ?", t.id));
      this.scheduler.tick();
      this.snapshot(t.project_id);
      return { ok: true, accepted: versions.map((x: any) => x.path), fromVersion: v.version, score: v.score };
    },

    /** Owner action for an escalated or failed task: give it one more attempt, optionally with guidance. */
    "task.retry": (p: { taskId: string; guidance?: string }) => {
      const t = this.store.get("SELECT * FROM task WHERE id = ?", p.taskId);
      if (!t) throw new Error(`Unknown task ${p.taskId}`);
      if (!["blocked", "failed"].includes(t.status) || t.kind === "gate") throw new Error(`Task is ${t.status}; only escalated or failed work can be retried`);
      // Reviewed work is fixed, not made again. Work that never got finished carries on from its first unfinished step.
      const fix = t.kind === "work" && triedVersions(this.store, t.id).length > 0;
      const fb = { ...parse<any>(t.feedback_json, {}), ownerGuidance: p.guidance ?? null, ...(fix ? { fix: true, at: now() } : {}) };
      this.store.run("UPDATE task SET status = 'queued', attempt = attempt + 1, max_retries = max_retries + 1, feedback_json = ?, step_key = ?, fix_count = MAX(fix_count, 1), blocked_reason = NULL, next_attempt_at = NULL WHERE id = ?", json(fb), fix ? newId("stp") : stepKey(t), t.id);
      this.events.emit("task.retry_by_owner", { node: t.node_id, guidance: p.guidance ?? null }, t.project_id, t.id);
      this.scheduler.tick();
      return { ok: true };
    },

    "gate.decide": async (p: { project: string; runId?: string; gate: number; decision: "approve" | "request_changes" | "stop"; choice?: string; choices?: Record<string, string>; feedback?: string; reopen?: string[]; sections?: string[]; extraRound?: boolean }) => {
      const pr = this.project(p.project);
      const runId = p.runId ?? this.store.get("SELECT id FROM workflow_run WHERE project_id = ? AND status = 'awaiting_gate' ORDER BY started_at DESC", pr.id)?.id;
      if (!runId) throw new Error(`Project ${pr.slug} has no workflow waiting at a gate`);
      const open = this.store.get("SELECT 1 FROM task WHERE workflow_run_id = ? AND kind = 'gate' AND status = 'blocked' AND blocked_reason LIKE 'awaiting owner%'", runId);
      if (p.decision === "approve" && open) {
        const pack = this.gatePack(pr, runId);
        for (const g of (pack.choiceGroups ?? []).filter((x: any) => !x.optional)) {
          const ids = g.options.map((o: any) => o.id);
          const picked = p.choices?.[g.id];
          if (!picked) throw new Error(`Gate ${p.gate} needs the owner's "${g.id}" choice (${g.question}): one of ${ids.join(", ")} (recommended: ${g.recommended}). Ask the owner, then pass choices: { ${(pack.choiceGroups ?? []).filter((x: any) => !x.optional).map((x: any) => `${x.id}: "..."`).join(", ")} }.`);
          if (!ids.includes(picked)) throw new Error(`Unknown ${g.id} choice "${picked}". Options: ${ids.join(", ")}`);
        }
        const ids = pack.choices.map((c: any) => c.id);
        if (ids.length && !p.choice) throw new Error(`Gate ${p.gate} needs the owner's choice: one of ${ids.join(", ")} (recommended: ${pack.recommended}). Ask the owner which one.`);
        if (p.choice && ids.length && !ids.includes(p.choice)) throw new Error(`Unknown choice "${p.choice}". Options: ${ids.join(", ")}`);
      }
      if (p.decision === "request_changes" && open && p.sections?.length) {
        const known = (this.gatePack(pr, runId).sections ?? []).map((s: any) => s.id);
        const wrong = p.sections.filter((s) => !known.includes(s));
        if (wrong.length) throw new Error(known.length ? `Unknown section ${wrong.join(", ")}. Sections: ${known.join(", ")}` : `Gate ${p.gate} has no sections to redo`);
      }
      await this.engine.submitGateDecision(runId, p.gate, { decision: p.decision, feedback: p.feedback, reopen: p.reopen, sections: p.sections, extraRound: p.extraRound, choice: p.choices ? JSON.stringify(p.choices) : p.choice });
      this.scheduler.tick();
      this.snapshot(pr.id);
      return this.runSummary(this.store.get("SELECT * FROM workflow_run WHERE id = ?", runId)!);
    },

    "artifact.list": (p: { project: string }) => {
      const pr = this.project(p.project);
      return this.store.all(`SELECT a.relative_path AS path, a.kind, a.schema_id, a.owner_role, v.id AS versionId, v.version, v.status, v.sha256, v.size_bytes, v.created_at,
          (SELECT MAX(score) FROM review r WHERE r.artifact_version_id = v.id AND r.independent = 1) AS independentScore
        FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id AND v.version = (SELECT MAX(version) FROM artifact_version WHERE artifact_id = a.id)
        WHERE a.project_id = ? ORDER BY a.relative_path`, pr.id);
    },

    "artifact.read": (p: { project: string; path: string; version?: number }) => {
      const pr = this.project(p.project);
      const v = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE a.project_id = ? AND a.relative_path = ?
        ${p.version ? "AND v.version = ?" : ""} ORDER BY v.version DESC LIMIT 1`, pr.id, p.path, ...(p.version ? [p.version] : []));
      if (!v) throw new Error(`No artifact at ${p.path}`);
      const meta = this.store.get("SELECT * FROM artifact_version WHERE id = ?", v.id)!;
      const reviews = this.store.all("SELECT id, reviewer_role, independent, score, outcome, created_at FROM review WHERE artifact_version_id = ?", v.id)
        .map((r) => ({ ...r, findings: this.store.all("SELECT severity, category, description, expected, status FROM finding WHERE review_id = ?", r.id) }));
      return { ...readVersion(this.store, v.id), version: meta.version, status: meta.status, sha256: meta.sha256, reviews };
    },

    /** Manual save (1.3.5 compatibility). Goes through the same write guard and ownership rule as a task. */
    "artifact.save": (p: { project: string; role: string; path: string; content: string; kind?: string }) => {
      const pr = this.project(p.project);
      const c = this.registry.get(p.role).contract;
      if (c.readOnly) throw new Error(`${c.id} is read-only and cannot save artifacts`);
      const tid = newId("man");
      const guard = new WriteGuard(stagingDir(pr.workspace_path, tid, 1), c.writeScope);
      guard.write(p.path, p.content);
      const out = c.outputs.find((o) => o.pathPattern === p.path);
      if (out && p.path.endsWith(".json")) {
        const ok = OUTPUT_SCHEMAS[out.schemaId].safeParse(JSON.parse(p.content));
        if (!ok.success) throw new Error(`Content does not match ${out.schemaId}: ${ok.error.issues.map((i) => i.message).join("; ")}`);
      }
      const versions = this.store.tx(() => promoteAndRegister(this.store, {
        projectId: pr.id, taskId: null as any, ownerRole: c.id, staged: guard.written,
        kinds: new Map([[p.path.replace(/\\/g, "/"), { kind: out?.kind ?? p.kind ?? "manual", schemaId: out?.schemaId ?? "" }]]), status: "in_review", claims: new Map(),
      }));
      this.events.emit("artifact.saved_manually", { role: c.id, versions }, pr.id);
      return versions[0];
    },

    // ---------- the user's own agent does the work: claim, work the steps, hand in ----------
    "office.claim": async (p: { session?: string; tools?: string[]; project?: string; role?: string; kind?: "work" | "review"; taskId?: string; independentOnly?: boolean }) => {
      const session = p.session ?? "default";
      const r = await this.scheduler.claim({ session, tools: p.tools, project: p.project ? this.project(p.project).slug : undefined, role: p.role, kind: p.kind, taskId: p.taskId, independentOnly: p.independentOnly });
      if ("none" in r) {
        const runs = this.store.all(`SELECT p.slug, w.id AS runId, w.status FROM workflow_run w JOIN project p ON p.id = w.project_id WHERE w.status IN ('running','awaiting_gate')`);
        const gates = this.store.all(`SELECT p.slug, t.node_id AS gate FROM task t JOIN project p ON p.id = t.project_id WHERE t.kind = 'gate' AND t.status = 'blocked' AND t.blocked_reason LIKE 'awaiting owner%'`);
        const asks = this.store.all(`SELECT p.slug, t.node_id AS node FROM task t JOIN project p ON p.id = t.project_id WHERE t.status = 'blocked' AND t.blocked_reason LIKE 'question for owner%'`);
        const versions = this.store.all(`SELECT p.slug, t.node_id AS node FROM task t JOIN project p ON p.id = t.project_id JOIN workflow_run w ON w.id = t.workflow_run_id
          WHERE w.status IN ('running','awaiting_gate') AND t.kind = 'work' AND t.status = 'blocked' AND (t.blocked_reason LIKE 'owner decision needed%' OR t.blocked_reason LIKE 'escalated to%')`);
        return { claimed: false, message: r.reason, waitingForOwner: { gates, questions: asks, versions }, runs,
          next: versions.length ? "Some work used up its one fix. Stop, call beawers_version_pack and let the owner decide. Do not retry it yourself." : gates.length ? "A gate is waiting for the owner: call beawers_gate_pack and show the owner." : asks.length ? "A role asked the owner a question: call beawers_open_questions." : runs.length ? "Nothing is ready right now. Call beawers_workflow_status." : "No workflow is running." };
      }
      const t = r.task, req = r.request;
      const proj = this.store.get("SELECT slug, name FROM project WHERE id = ?", t.project_id);
      const hb = this.registry.handbook(t.agent_id);
      const media = reportsMedia(p.tools ?? []);
      const searches = req.kind !== "review" && this.registry.get(t.agent_id).contract.allowedTools.some((g) => g.tool === "save_search");
      return {
        claimed: true,
        task: { taskId: t.id, requestId: req.requestId, project: proj?.slug, node: req.node, role: req.role, title: hb?.title ?? req.role, kind: req.kind, attempt: req.attempt, output: req.schemaId },
        independence: req.kind === "review" ? (r.sameSession ? "NOT independent: this session made the work it is reviewing. It will be recorded that way. For an independent review, claim reviews from another session (a new chat, or a separate Claude Code subagent)." : "Independent: a different session made the work.") : undefined,
        yourSearchTools: searches ? searchDataNames(p.tools) : undefined,
        yourMediaTools: media ? mediaNames(p.tools) : [],
        howToWork: [
          `You are now the ${hb?.title ?? req.role}. Work only as this employee.`,
          "1. Call beawers_clock_in with the taskId. Read your badge, the rules and the evidence the steps need.",
          "2. Loop: beawers_next_step, do exactly that step with your own tools, then beawers_submit_step with your output. The runtime refuses a step whose evidence is missing (for example page captures, or a saved logo).",
          media ? `3. You reported media tools (${mediaNames(p.tools).join(", ")}). Use them for photos, textures and mood, and save what they make with beawers_save_image_url, with the prompt. Draw layouts with real text with beawers_draw_picture; a drawing can use the pictures you saved.` : "3. You reported no image tool, and you do not need one: draw logo sheets, section designs and illustrations in code with beawers_draw_picture.",
          ...(searches ? [`Search data: ${searchSourceAdvice(p.tools)} Save every search you rely on with beawers_save_search.`] : []),
          "4. When every step is done, call beawers_submit_task with the requestId and your final answer: one JSON object as the brief's schema says.",
          "If you are blocked on something only the owner knows, finish with a needsOwnerInput answer. If you cannot continue, call beawers_release_task.",
        ],
        brief: { instructions: req.system, text: req.prompt },
        images: req.images,
        steps: (hb?.steps ?? []).filter(() => req.kind !== "review").map((x, i) => ({ n: i + 1, id: x.id, title: x.title })),
      };
    },

    "office.release": (p: { taskId: string; reason?: string }) => { this.scheduler.release(p.taskId, p.reason); return { released: true, note: "The task is back in the queue for another claim." }; },

    "desk.submit": async (p: { requestId: string; output: string }) => {
      const pending = [...deskQueue.list()].find((x) => x.requestId === p.requestId);
      if (pending) {
        let asks = false;
        try { asks = !!JSON.parse(String(p.output).slice(String(p.output).indexOf("{"), String(p.output).lastIndexOf("}") + 1))?.needsOwnerInput; } catch {}
        const left = asks ? null : this.steps.nextUnfinished(pending.taskId);
        if (left) throw new Error(`You have not finished your steps. The next one is "${left.title}". Call beawers_next_step, do it, and submit it, then give your final answer.`);
        this.steps.touch(pending.taskId);
      }
      const req = deskQueue.submit(p.requestId, typeof p.output === "string" ? p.output : JSON.stringify(p.output));
      const since = this.store.get("SELECT COALESCE(MAX(seq),0) AS s FROM event")!.s;
      // Report what the runtime did with it: validation, checklist, review routing, or a repair request.
      const outcome = await new Promise<any>((resolve) => {
        const end = setTimeout(() => { un(); resolve(null); }, 45_000); // a page is opened in a browser first
        const check = () => {
          const repair = deskQueue.list().find((x) => x.taskId === req.taskId);
          if (repair) return { result: "needs_fix", message: "Your answer was sent back. You still hold this task: fix only the problems listed here and call beawers_submit_task again with the new requestId. Do not start over and do not claim the task again.", problems: repair.prompt.split("Your previous answer did not validate:\n").at(-1)!.replace(/\nReturn only the corrected JSON\.$/, ""), requestId: repair.requestId };
          const evs = this.events.since(since, undefined, 200).filter((e) => e.taskId === req.taskId || e.payload?.node === req.node);
          const ev = evs.find((e) => ["task.output", "task.retry", "review.recorded", "task.escalated", "task.failed", "task.question"].includes(e.type));
          return ev ? { result: ev.type, details: ev.payload } : null;
        };
        // A repair request raises no event, so poll briefly as well as checking events.
        const poll = setInterval(() => { const r = check(); if (r) { clearTimeout(end); un(); resolve(r); } }, 100);
        const un = () => clearInterval(poll);
        const first = check(); if (first) { clearTimeout(end); un(); resolve(first); }
      });
      return { accepted: true, task: { node: req.node, role: req.role, kind: req.kind }, outcome: outcome ?? { result: "processing" }, next: outcome?.result === "needs_fix" ? "Fix the problems and submit again with the new requestId." : "Call beawers_claim_task for the next task, or beawers_workflow_status if none is ready." };
    },

    "desk.list": (p: { project?: string }) => deskQueue.list(p.project ? this.project(p.project).id : undefined).map(({ system, prompt, ...r }) => r),

    /** The owner's own reference sites for a project. Design roles use these before the library. */
    "project.addReferences": (p: { project: string; references: { url: string; note?: string }[] }) => {
      const pr = this.project(p.project);
      const rel = "decisions/owner-references.json";
      const prev = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE a.project_id = ? AND a.relative_path = ? ORDER BY v.version DESC LIMIT 1`, pr.id, rel);
      const existing: { url: string; note?: string }[] = prev ? JSON.parse(readVersion(this.store, prev.id).content).references : [];
      for (const r of p.references ?? []) {
        if (!/^https?:\/\//.test(r.url)) throw new Error(`Not a web address: ${r.url}`);
        if (!existing.some((e) => e.url === r.url)) existing.push({ url: r.url, note: r.note });
      }
      const v = this.saveOwnerFile(pr.id, pr.workspace_path, rel, "owner-references", { references: existing });
      this.events.emit("references.added", { count: existing.length }, pr.id);
      return { references: existing, version: v.version };
    },

    /** The owner's own photos. Design roles see them and use them before any other picture. */
    "project.addPhotos": async (p: { project: string; photos: { path: string; note?: string }[] }) => {
      const pr = this.project(p.project);
      const photos = await this.tools.addPhotos({ id: pr.id, workspace_path: pr.workspace_path }, p.photos ?? []);
      this.saveOwnerFile(pr.id, pr.workspace_path, "decisions/owner-photos.json", "owner-photos", { photos });
      this.events.emit("photos.added", { count: photos.length }, pr.id);
      return { photos };
    },

    "project.updateIntake": (p: { project: string; intake: Record<string, any> }) => {
      const pr = this.project(p.project);
      const prev = this.store.get(`SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE a.project_id = ? AND a.relative_path = 'decisions/intake.json' ORDER BY v.version DESC LIMIT 1`, pr.id);
      const merged = { ...(prev ? JSON.parse(readVersion(this.store, prev.id).content) : {}), ...p.intake, savedAt: now() };
      const missing = INTAKE_QUESTIONS.filter((q) => q.required && !String(merged[q.key] ?? "").trim());
      if (missing.length) return { saved: false, needsInfo: missing.map((q) => ({ key: q.key, question: q.question })) };
      const v = this.saveOwnerFile(pr.id, pr.workspace_path, "decisions/intake.json", "intake", merged);
      return { saved: true, version: v.version };
    },

    "intake.questions": () => INTAKE_QUESTIONS,

    /** A role paused with questions; the owner's answers go into its next attempt. */
    "task.answer": (p: { taskId: string; answers: string }) => {
      const t = this.store.get("SELECT * FROM task WHERE id = ?", p.taskId);
      if (!t) throw new Error(`Unknown task ${p.taskId}`);
      if (!(t.status === "blocked" && String(t.blocked_reason).startsWith("question for owner"))) throw new Error("That task is not waiting for an answer");
      const fb = { ...parse<any>(t.feedback_json, {}), ownerAnswers: p.answers };
      this.store.run("UPDATE task SET status = 'queued', attempt = attempt + 1, feedback_json = ?, step_key = ?, blocked_reason = NULL, next_attempt_at = NULL WHERE id = ?", json(fb), stepKey(t), t.id);
      this.events.emit("task.answered", { node: t.node_id }, t.project_id, t.id);
      this.scheduler.tick();
      return { ok: true };
    },

    "questions.open": (p: { project?: string }) => this.store.all(`SELECT t.id AS taskId, p.slug AS project, t.node_id AS node, t.agent_id AS role, t.feedback_json FROM task t JOIN project p ON p.id = t.project_id
      WHERE t.status = 'blocked' AND t.blocked_reason LIKE 'question for owner%' ${p.project ? "AND p.slug = ?" : ""}`, ...(p.project ? [p.project] : [])).map((r) => ({ ...r, questions: parse<any>(r.feedback_json, {}).questionsForOwner, feedback_json: undefined })),

    /** Everything the owner needs to decide the open gate: what is presented, scores, and the options with a recommendation. */
    "gate.pack": (p: { project: string; runId?: string }) => this.gatePack(this.project(p.project), p.runId),

    "system.stop": () => { setTimeout(() => process.kill(process.pid, "SIGTERM"), 100); return { stopping: true, note: "In-flight tasks go back to the queue and resume on the next start." }; },

    "handoff.list": (p: { project: string }) => this.store.all("SELECT * FROM handoff WHERE project_id = ? ORDER BY created_at", this.project(p.project).id),

    "cost.report": (p: { project: string }) => this.cost(this.project(p.project).id),

    "events.since": (p: { sinceSeq?: number; project?: string; limit?: number }) =>
      this.events.since(p.sinceSeq ?? 0, p.project ? this.project(p.project).id : undefined, p.limit ?? 200),

    "search.memory": (p: { project: string; query: string }) =>
      this.store.all("SELECT path, artifact_version_id, snippet(memory_fts, 4, '[', ']', '…', 12) AS snippet FROM memory_fts WHERE memory_fts MATCH ? AND project_id = ? LIMIT 10", p.query, this.project(p.project).id),
  };

  private defaultBudget(): number | null {
    const cfg = JSON.parse(fs.readFileSync(path.join(this.paths.company, "scheduler.json"), "utf8"));
    return typeof cfg.defaultProjectBudgetUsd === "number" ? cfg.defaultProjectBudgetUsd : null;
  }

  private officeState(projectRef?: string) {
    const pid = projectRef ? this.project(projectRef).id : null;
    const where = pid ? "AND t.project_id = ?" : "";
    const args = pid ? [pid] : [];
    const active = this.store.all(`SELECT t.*, p.slug, p.name AS project_name FROM task t JOIN project p ON p.id = t.project_id JOIN workflow_run w ON w.id = t.workflow_run_id
      WHERE w.status IN ('running','awaiting_gate') AND t.kind IN ('work','review') AND t.status IN ('leased','running','blocked','ready','queued') ${where} ORDER BY t.created_at`, ...args);
    const recent = this.store.all(`SELECT t.agent_id, t.node_id, t.finished_at, p.slug FROM task t JOIN project p ON p.id = t.project_id
      WHERE t.finished_at > ? AND t.kind IN ('work','review') ${where}`, new Date(Date.now() - 90_000).toISOString(), ...args);
    const employees = [...this.registry.handbooks.values()].map((h) => {
      const mine = active.filter((t) => t.agent_id === h.id);
      const running = mine.find((t) => t.status === "running" || t.status === "leased");
      const forOwner = (t: any) => /^(question for owner|owner decision needed)/.test(String(t.blocked_reason));
      const asking = mine.find((t) => t.status === "blocked" && forOwner(t));
      const stuck = mine.find((t) => t.status === "blocked" && !forOwner(t));
      const waiting = mine.find((t) => t.status === "ready");
      const done = recent.find((r) => r.agent_id === h.id);
      const t = running ?? asking ?? stuck;
      const cur = running ? this.steps.current(running) : null;
      const state = running ? "working" : asking ? "asking" : stuck ? "blocked" : done ? "done" : waiting ? "waiting" : "idle";
      return {
        id: h.id, title: h.title, department: h.department, state,
        activity: cur?.activity ?? null,
        step: cur ? { n: cur.stepIndex, of: cur.total, title: cur.title } : null,
        task: t ? { id: t.id, node: String(t.node_id), kind: t.kind, project: t.slug, attempt: t.attempt, reason: t.blocked_reason ?? null } : null,
        queued: mine.filter((x) => ["ready", "queued"].includes(x.status)).length,
        inRoster: this.registry.has(h.id),
      };
    });
    const gates = this.store.all(`SELECT t.id, t.node_id, t.blocked_reason, p.slug, w.id AS run_id FROM task t JOIN workflow_run w ON w.id = t.workflow_run_id JOIN project p ON p.id = t.project_id
      WHERE t.kind = 'gate' AND t.status = 'blocked' ${where}`, ...args).map((g) => ({ gate: g.node_id, project: g.slug, runId: g.run_id, waiting: g.blocked_reason }));
    const runs = this.store.all(`SELECT w.id, w.status, w.template, p.slug, p.name FROM workflow_run w JOIN project p ON p.id = w.project_id WHERE w.status IN ('running','awaiting_gate') ${pid ? "AND w.project_id = ?" : ""}`, ...args);
    const events = this.events.since(Math.max(0, (this.store.get("SELECT MAX(seq) AS s FROM event")?.s ?? 0) - 40), pid ?? undefined, 40);
    return { at: now(), employees, gates, runs, events, lastSeq: events.at(-1)?.seq ?? 0 };
  }

  /** Owner-provided files (intake, reference links) are registered artifacts owned by "owner". */
  private saveOwnerFile(projectId: string, ws: string, rel: string, kind: string, value: unknown) {
    const guard = new WriteGuard(stagingDir(ws, newId("man"), 1), [rel]);
    guard.write(rel, JSON.stringify(value, null, 2) + "\n");
    return this.store.tx(() => promoteAndRegister(this.store, { projectId, taskId: null as any, ownerRole: "owner", staged: guard.written,
      kinds: new Map([[rel, { kind, schemaId: "" }]]), status: "approved", claims: new Map() }))[0];
  }

  /** Facts only the owner has, and measured problems that must not go live. */
  private beforeLaunch(runId: string): { what: string; who: "owner" | "beawers" }[] {
    const versions = (nid: string) => parse<any[]>(this.store.get("SELECT output_versions_json FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", runId, nid)?.output_versions_json, []);
    const value = (nid: string) => { const v = versions(nid).find((x) => x.path.endsWith(".json")); return v ? JSON.parse(readVersion(this.store, v.versionId).content) : null; };
    const page = versions("search-setup").find((v) => v.path.endsWith(".html"));
    const measured = (page ? rendersOf(this.store, page.versionId)?.manifest.findings ?? [] : []).filter((f) => f.launch).map((f) => ({ what: f.description, who: f.fixBy === "owner" ? "owner" as const : "beawers" as const }));
    const asked = (value("answers")?.missingFacts ?? []).map((m: any) => ({ what: `${m.askOwner} (needed for ${m.neededFor})`, who: "owner" as const }));
    return [...asked, ...measured, ...(value("search-setup")?.beforeLaunch ?? [])];
  }

  private gatePack(pr: any, runId?: string): any {
    const run = runId ? this.store.get("SELECT * FROM workflow_run WHERE id = ?", runId)
      : this.store.get("SELECT * FROM workflow_run WHERE project_id = ? AND status = 'awaiting_gate' ORDER BY started_at DESC", pr.id);
    if (!run) throw new Error(`Project ${pr.slug} has no workflow waiting at a gate`);
    const gt = this.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND kind = 'gate' AND status = 'blocked' AND blocked_reason LIKE 'awaiting owner%'", run.id);
    if (!gt) throw new Error("No gate is open in this run");
    const graph = JSON.parse(run.graph_json);
    const node = graph.nodes.find((n: any) => n.id === gt.node_id);
    const items: any[] = [];
    const images: string[] = [];
    const read = (nid: string, suffix: string) => {
      const t = this.store.get("SELECT output_versions_json FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", run.id, nid);
      const v = parse<any[]>(t?.output_versions_json, []).find((x) => x.path.endsWith(suffix));
      return v ? { v, value: JSON.parse(readVersion(this.store, v.versionId).content) } : null;
    };
    for (const nid of node.presents) {
      const t = this.store.get("SELECT * FROM task WHERE workflow_run_id = ? AND node_id = ? AND kind = 'work'", run.id, nid);
      for (const v of parse<any[]>(t?.output_versions_json, [])) {
        const rv = this.store.get("SELECT score, independent, rubric_id, scorecard_json FROM review WHERE artifact_version_id = ? ORDER BY created_at DESC LIMIT 1", v.versionId);
        const rr = rendersOf(this.store, v.versionId);
        items.push({ node: nid, role: t?.agent_id, path: v.path, version: v.version,
          review: rv ? { score: rv.score, independent: !!rv.independent, sameChat: String(rv.rubric_id).endsWith(":same-chat"), scorecard: parse(rv.scorecard_json, null) } : null,
          render: rr ? { blockingFindings: rr.manifest.blocking, screenshots: rr.manifest.screenshots.map((s: any) => path.relative(pr.workspace_path, path.join(rr.dir, path.basename(s.file)))) } : null });
        if (rr && (node.presents.includes("prototype") ? nid === "prototype" : true)) images.push(...rr.manifest.screenshots.filter((s: any) => s.kind === "fold").map((s: any) => path.join(rr.dir, path.basename(s.file))));
      }
    }
    let choices: any[] = [];
    let choiceGroups: any[] = [];
    let question = "";
    let sections: { id: string; name: string; purpose: string }[] = [];
    /** Everything the owner should SEE, in order, each with a label so the agent can show it next to its option. */
    const visuals: { label: string; group: string; optionId?: string; file: string }[] = [];
    const usable = (rel: string) => {
      const abs = path.isAbsolute(rel) ? rel : path.join(pr.workspace_path, rel);
      const sized = abs.replace(/\.(jpe?g|png|webp)$/i, "-1200.$1");
      const f = fs.existsSync(sized) ? sized : abs;
      return fs.existsSync(f) && /\.(png|jpe?g|webp)$/i.test(f) ? f : null;
    };
    /** An option's own pictures if the agent made some; otherwise a card showing its colours and words. */
    const visualFor = (group: string, o: any, own: string[], palette?: string[]) => {
      const files = own.map(usable).filter(Boolean) as string[];
      if (!files.length) files.push(optionCard(path.join(pr.workspace_path, "decisions", "cards", `gate${node.gate}-${group}-${o.id}.png`), { label: `${group} option`, title: o.title, summary: o.summary, tradeoffs: o.tradeoffs, palette, recommended: o.recommended }));
      for (const f of files) { visuals.push({ label: `${group.toUpperCase()} option "${o.id}": ${o.title}${o.recommended ? " (recommended)" : ""}`, group, optionId: o.id, file: f }); }
      o.images = files.map((f) => path.relative(pr.workspace_path, f));
    };
    if (node.gate === 1) {
      const syn = read("synthesis", "synthesis.json");
      choices = (syn?.value.options ?? []).map((o: any) => ({ id: o.id, title: o.title, summary: o.summary, tradeoffs: o.tradeoffs, recommended: o.recommended }));
      for (const c of choices) visualFor("direction", c, []);
      const comp = read("competitors", "competitor-report.json");
      for (const f of (comp?.value.competitors ?? []).map((c: any) => c.screenshot).filter(Boolean).slice(0, 3)) { const u = usable(f); if (u) visuals.push({ label: "Competitor, for context", group: "context", file: u }); }
      question = "Which strategic direction should the site take?";
    } else if (node.presents.includes("logo-sheet")) {
      const s = read("logo-sheet", "logo-sheet.json")!.value;
      const src = readable(path.join(pr.workspace_path, s.sheetImage))!;
      const sheet = numberedSheet(src, s.grid, s.concepts.length, path.join(pr.workspace_path, "decisions", "cards", `logo-sheet-${path.basename(src, path.extname(src))}.png`));
      visuals.push({ label: `Logo concepts, numbered 1 to ${s.concepts.length}. Recommended: number ${s.concepts.findIndex((c: any) => c.recommended) + 1}.`, group: "logo", file: sheet });
      choiceGroups = [{ id: "logo", question: "Which logo should we build? Say its number, or say what to change for another round.", recommended: String(s.concepts.findIndex((c: any) => c.recommended) + 1),
        options: s.concepts.map((c: any, i: number) => ({ id: String(i + 1), title: c.name, summary: c.idea, recommended: c.recommended })) }];
      question = "Which logo should we build?";
    } else if (node.presents.includes("home-concepts")) {
      const h = read("home-concepts", "home-concepts.json")!.value;
      const plan = read("experience", "experience-plan.json")?.value;
      choiceGroups = [{ id: "home", question: "Which home section should the whole site follow? Pick one, or say what to change for another round.", recommended: h.concepts.find((c: any) => c.recommended).id,
        options: h.concepts.map((c: any) => {
          const r = plan?.routes.find((x: any) => x.id === c.id);
          return { id: c.id, title: c.name, summary: c.signatureIdea, recommended: c.recommended,
            ...(r ? { page: r.sections.map((s: any, i: number) => `${i + 1}. ${s.name}: ${s.layout}`), motion: r.motionPrinciple, threeD: r.threeD.use ? r.threeD.what : `none: ${r.threeD.why}` } : {}) };
        }) }];
      for (const c of h.concepts) for (const [size, rel] of [["desktop", c.desktopImage], ["phone", c.mobileImage]]) { const u = readable(path.join(pr.workspace_path, rel)); if (u) visuals.push({ label: `HOME option "${c.id}": ${c.name}, ${size}${c.recommended ? " (recommended)" : ""}`, group: "home", optionId: c.id, file: u }); }
      question = "Which home section should the whole site follow? The other two are dropped, and the rest of the page is designed for this one only." + (plan ? " Tell the owner each option's page order, motion and 3D. If they want a different page plan, not only a different look, request changes with reopen: [\"experience\"]." : "");
    } else if (node.presents.includes("page-design") && !node.presents.includes("prototype")) {
      const d = read("page-design", "page-design.json")!.value;
      sections = d.sections.map((s: any) => ({ id: s.id, name: s.name, purpose: s.purpose }));
      for (const [i, s] of d.sections.entries()) for (const [size, rel] of [["desktop", s.desktopImage], ["phone", s.mobileImage]]) { const u = rel && readable(path.join(pr.workspace_path, rel)); if (u) visuals.push({ label: `Section ${i + 1}, "${s.id}": ${s.name}, ${size}`, group: "section", optionId: s.id, file: u }); }
      for (const m of d.motion ?? []) { const u = readable(path.join(pr.workspace_path, m.frames)); if (u) visuals.push({ label: `Motion in "${m.section}" (${m.trigger}): ${m.what}`, group: "motion", optionId: m.section, file: u }); }
      question = "Is every section right? Approve the page, or name the sections to redo and what to change. Approved sections are kept. No code is written before you approve.";
    } else if (node.gate === 2) {
      const logo = read("logo-ideas", "logo-ideas.json"), ui = read("ui-ideas", "ui-ideas.json");
      choiceGroups = [
        { id: "logo", question: "Which logo idea should we build as the final vector logo?", recommended: (logo?.value.ideas ?? []).find((x: any) => x.recommended)?.id ?? null,
          options: (logo?.value.ideas ?? []).map((x: any) => ({ id: x.id, title: x.name, summary: x.direction, tradeoffs: `Made with ${x.tool}. Prompt: ${x.prompt}`, recommended: x.recommended })) },
        { id: "ui", question: "Which UI direction should the concepts be built on?", recommended: (ui?.value.directions ?? []).find((x: any) => x.recommended)?.id ?? null,
          options: (ui?.value.directions ?? []).map((x: any) => ({ id: x.id, title: x.name, summary: `${x.signatureIdea}. Layout: ${x.layoutIdea}. Type: ${x.typeTreatment}. Motion: ${x.motionIdea}`, tradeoffs: `Why only this brand: ${x.whyOnlyThisBrand}. Made with ${x.tool}.`, recommended: x.recommended })) },
      ];
      const ideaById = new Map<string, any>([...(logo?.value.ideas ?? []), ...(ui?.value.directions ?? [])].map((x: any) => [x.id, x]));
      for (const g of choiceGroups) for (const o of g.options) {
        const src = ideaById.get(o.id);
        visualFor(g.id, o, g.id === "logo" ? (src?.assetPaths ?? []) : (src?.boardImages ?? []), g.id === "ui" ? src?.palette : undefined);
      }
      const refs = read("design-refs", "reference-board.json");
      choiceGroups.push({ id: "references", question: "These are the references behind the directions (shown for context; you do not pick one).", optional: true, options: [] });
      for (const r of (refs?.value.references ?? []).slice(0, 6)) { const u = r.screenshot && usable(r.screenshot); if (u) visuals.push({ label: `Reference ${r.url}: ${r.whyItWorks}`, group: "references", file: u }); }
      question = "Confirm the logo direction and the UI direction before anything is built.";
    } else if (node.presents.includes("prototype")) {
      for (const nid of ["logo-final", "prototype"]) for (const it of items.filter((x) => x.node === nid)) for (const sc of (it.render?.screenshots ?? []).filter((f: string) => /fold/.test(f)).slice(0, 2)) { const u = usable(sc); if (u) visuals.push({ label: `${nid} (${sc.split("/").pop()})`, group: nid, file: u }); }
      question = "Is the homepage design ready to build?";
      const approved = read("page-design", "page-design.json")?.value;
      if (approved) {
        // Version 0.5: the page is already built, so the owner compares it with the pictures they approved.
        visuals.length = 0;
        const shots = items.filter((x) => x.node === "prototype").flatMap((it) => it.render?.screenshots ?? []) as string[];
        for (const [size, name] of [["whole page, desktop", "desktop-full"], ["whole page, phone", "mobile-full"]]) { const f = shots.find((x) => x.includes(name)); const u = f && usable(f); if (u) visuals.push({ label: `The built page: ${size}`, group: "prototype", file: u }); }
        const page = parse<any[]>(this.store.get("SELECT output_versions_json FROM task WHERE workflow_run_id = ? AND node_id = 'prototype' AND kind = 'work'", run.id)?.output_versions_json, []).find((v) => v.path.endsWith(".html"));
        const live = page && rendersOf(this.store, page.versionId);
        for (const s of live?.manifest.motion?.strips ?? []) visuals.push({ label: `The built page while it is scrolled, ${s.viewport === "mobile" ? "phone" : "desktop"}`, group: "prototype", file: path.join(live!.dir, path.basename(s.file)) });
        for (const [i, sec] of approved.sections.entries()) { const u = readable(path.join(pr.workspace_path, sec.desktopImage)); if (u) visuals.push({ label: `What you approved, section ${i + 1}: ${sec.name}`, group: "approved", file: u }); }
        question = "Does the built page match what you approved? Approve it, or say what to change.";
      }
    }
    const recommended = choices.find((c) => c.recommended)?.id ?? null;
    // What still stands between this page and going live. It never holds up the design decision.
    const beforeLaunch = node.presents.includes("search-setup") ? this.beforeLaunch(run.id) : undefined;
    return {
      beforeLaunch,
      gate: node.gate, runId: run.id, waiting: gt.blocked_reason, question, choices, choiceGroups, sections, recommended, presented: items,
      round: node.maxRounds ? { now: 1 + (this.store.get("SELECT COUNT(*) AS n FROM gate_decision WHERE workflow_run_id = ? AND gate = ? AND decision = 'request_changes'", run.id, node.gate)?.n ?? 0), of: node.maxRounds } : undefined,
      decisions: [
        { decision: "approve", note: choiceGroups.length ? `Approve with the owner's choices (pass choices: { ${choiceGroups.filter((g) => !g.optional).map((g) => g.id).join(", ")} }).` : choices.length ? "Approve with the owner's choice (pass choice)." : "Approve and continue." },
        { decision: "request_changes", note: sections.length ? "Redo only the sections the owner names: pass sections (their ids) and feedback (the owner's words)." : `Change what the owner asks for: pass feedback in their words (it goes to ${(node.changes ?? node.needs).join(", ")}).` },
        { decision: "stop", note: "Stop the workflow; all artifacts are kept." },
      ],
      howToAsk: "Show the owner the presented work and the screenshots, then offer the choices as options with the recommended one marked, plus 'request changes' and 'stop'. Record only what the owner picks." + (beforeLaunch?.length ? " Then list beforeLaunch in plain words: the owner can approve the design now, but these must be done before the site goes live." : ""),
      visuals,
      images: visuals.length ? visuals.map((v) => v.file) : images.slice(0, 10),
    };
  }

  private runSummary(r: any, withTasks = false) {
    const tasks = this.store.all("SELECT * FROM task WHERE workflow_run_id = ? ORDER BY created_at", r.id);
    const counts: Record<string, number> = {};
    for (const t of tasks) if (t.kind !== "review") counts[t.status] = (counts[t.status] ?? 0) + 1;
    const gate = tasks.find((t) => t.kind === "gate" && t.status === "blocked");
    return {
      runId: r.id, template: r.template, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at,
      nodes: counts, awaiting: gate ? { node: gate.node_id, reason: gate.blocked_reason } : null,
      escalations: tasks.filter((t) => t.kind !== "gate" && ["blocked", "failed"].includes(t.status)).map((t) => ({ taskId: t.id, node: t.node_id, status: t.status, reason: t.blocked_reason })),
      ...(withTasks ? { tasks: tasks.map((t) => this.taskView(t)) } : {}),
    };
  }

  private taskView(t: any) {
    return { taskId: t.id, node: t.node_id, kind: t.kind, role: t.agent_id, status: t.status, attempt: t.attempt, retries: `${t.retry_count}/${t.max_retries}`,
      class: t.concurrency_class, spentUsd: t.spent_usd, blockedReason: t.blocked_reason, outputs: parse(t.output_versions_json, []), startedAt: t.started_at, finishedAt: t.finished_at };
  }

  private cost(projectId: string) {
    const total = this.store.get("SELECT COALESCE(SUM(usd),0) AS usd, COUNT(*) AS calls FROM cost_ledger WHERE project_id = ?", projectId)!;
    const byDept = this.store.all(`SELECT a.department, ROUND(SUM(c.usd), 6) AS usd, COUNT(*) AS calls FROM cost_ledger c JOIN task t ON t.id = c.task_id
      JOIN agent a ON a.id = t.agent_id AND a.version = t.contract_version WHERE c.project_id = ? GROUP BY a.department`, projectId);
    const byClass = this.store.all(`SELECT t.concurrency_class AS class, ROUND(SUM(c.usd), 6) AS usd FROM cost_ledger c JOIN task t ON t.id = c.task_id WHERE c.project_id = ? GROUP BY t.concurrency_class`, projectId);
    const retries = this.store.get(`SELECT COALESCE(SUM(c.usd),0) AS usd FROM cost_ledger c JOIN agent_run r ON r.id = c.agent_run_id WHERE c.project_id = ? AND r.attempt > 1`, projectId)!;
    const p = this.store.get("SELECT budget_usd FROM project WHERE id = ?", projectId)!;
    return { spentUsd: total.usd, modelCalls: total.calls, budgetUsd: p.budget_usd, byDepartment: byDept, byClass, retryShareOfSpend: total.usd ? retries.usd / total.usd : 0 };
  }
}
