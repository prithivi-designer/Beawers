import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { type Store, json } from "../store/db.ts";
import { sha256 } from "../util/ids.ts";
import { AgentContract } from "./contract.ts";
import { CHECK_RULES } from "./checks.ts";
import { type Handbook, loadHandbooks } from "./handbook.ts";
import { OUTPUT_SCHEMAS } from "./schemas.ts";

/** Roles that exist outside the registry (people, not agents). */
export const NON_AGENT_ROLES = new Set(["owner"]);

export interface LoadedContract { contract: AgentContract; hash: string; file: string }

export class Registry {
  private byId = new Map<string, LoadedContract>();
  /** company/references.json: the owner's reference library and per-role assignments. */
  references: any = null;
  private rubrics = new Map<string, any>();
  /** Step-by-step workflows (company/handbooks/<id>.yaml). Every employee has one. */
  handbooks = new Map<string, Handbook>();
  handbook(id: string): Handbook | undefined { return this.handbooks.get(id); }
  rubric(id: string): any {
    const r = this.rubrics.get(id);
    if (!r) throw new Error(`Rubric ${id} not found in company/rubrics/`);
    return r;
  }

  static load(companyDir: string): Registry {
    const reg = new Registry();
    const dir = path.join(companyDir, "agents");
    const errors: string[] = [];
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort()) {
      const raw = fs.readFileSync(path.join(dir, f), "utf8");
      const parsed = AgentContract.safeParse(YAML.parse(raw));
      if (!parsed.success) { errors.push(`${f}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`); continue; }
      const c = parsed.data;
      if (`${c.id}.yaml` !== f) errors.push(`${f}: file name must match id "${c.id}"`);
      reg.byId.set(c.id, { contract: c, hash: sha256(raw), file: f });
    }
    const hb = loadHandbooks(companyDir);
    reg.handbooks = hb.handbooks;
    errors.push(...hb.errors);
    const refFile = path.join(companyDir, "references.json");
    if (fs.existsSync(refFile)) reg.references = JSON.parse(fs.readFileSync(refFile, "utf8"));
    const rubricDir = path.join(companyDir, "rubrics");
    if (fs.existsSync(rubricDir)) for (const f of fs.readdirSync(rubricDir).filter((f) => f.endsWith(".json"))) {
      const r = JSON.parse(fs.readFileSync(path.join(rubricDir, f), "utf8"));
      const total = r.criteria.reduce((s: number, c: any) => s + c.weight, 0);
      if (Math.abs(total - 1) > 1e-6) errors.push(`rubrics/${f}: weights add up to ${total}, not 1`);
      reg.rubrics.set(r.id, r);
    }
    errors.push(...reg.validate());
    if (errors.length) throw new Error("Agent registry is invalid:\n  " + errors.join("\n  "));
    return reg;
  }

  /** Static contract checks that do not depend on a workflow. */
  private validate(): string[] {
    const errs: string[] = [];
    const known = (id: string) => this.byId.has(id) || NON_AGENT_ROLES.has(id);
    for (const { contract: c } of this.byId.values()) {
      if (c.checkerRole === c.id) errs.push(`${c.id}: checkerRole must be a different role than the producer`);
      if (!known(c.checkerRole)) errs.push(`${c.id}: checkerRole "${c.checkerRole}" is not in the registry`);
      if (this.handbooks.size && !this.handbooks.has(c.id)) errs.push(`${c.id}: no handbook in company/handbooks/${c.id}.yaml`);
      if (c.preReviewRole && (c.preReviewRole === c.id || !this.byId.has(c.preReviewRole))) errs.push(`${c.id}: preReviewRole "${c.preReviewRole}" must be another agent in the registry`);
      if (!known(c.reportsTo)) errs.push(`${c.id}: reportsTo "${c.reportsTo}" is not in the registry`);
      if (c.readOnly && c.writeScope.length) errs.push(`${c.id}: readOnly role declares a writeScope`);
      if (c.readOnly && c.allowedTools.some((t) => t.mode === "write")) errs.push(`${c.id}: readOnly role lists a write tool`);
      if (c.execution !== "deterministic" && !c.modelClass) errs.push(`${c.id}: ${c.execution} role needs a modelClass`);
      for (const o of c.outputs) {
        if (!OUTPUT_SCHEMAS[o.schemaId]) errs.push(`${c.id}: output schema "${o.schemaId}" is not defined`);
        if (!c.writeScope.some((s) => o.pathPattern.startsWith(s.replace(/\*+$/, "").replace(/\/$/, "")))) errs.push(`${c.id}: output ${o.pathPattern} is outside its writeScope`);
      }
      const refIds = new Set((this.references?.sources ?? []).map((s: any) => s.id));
      for (const r of c.referenceSources) if (this.references && !refIds.has(r)) errs.push(`${c.id}: reference source "${r}" is not in references.json`);
      if (c.reviewSchema.startsWith("design-") && !this.rubrics.has(c.reviewSchema)) errs.push(`${c.id}: rubric "${c.reviewSchema}" not found`);
      for (const i of c.passChecklist) if (i.rule && !CHECK_RULES.parse(i.rule)) errs.push(`${c.id}: unknown checklist rule "${i.rule}"`);
    }
    return errs;
  }

  get(id: string): LoadedContract {
    const c = this.byId.get(id);
    if (!c) throw new Error(`Unknown agent role "${id}"`);
    return c;
  }
  has(id: string) { return this.byId.has(id); }
  all(): LoadedContract[] { return [...this.byId.values()]; }

  /** Snapshot into the `agent` table so each run can record the exact contract version it used. */
  sync(store: Store) {
    store.tx(() => {
      store.run("UPDATE agent SET active = 0");
      for (const { contract: c, hash } of this.byId.values()) {
        store.run(
          `INSERT INTO agent (id, version, department, contract_json, contract_hash, active) VALUES (?, ?, ?, ?, ?, 1)
           ON CONFLICT(id, version) DO UPDATE SET contract_json = excluded.contract_json, contract_hash = excluded.contract_hash, active = 1`,
          c.id, c.version, c.department, json(c), hash,
        );
      }
    });
  }
}
