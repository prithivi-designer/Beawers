import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";

/** What a step looks like in the live office: which animation the employee plays. */
export const Activity = z.enum(["read", "think", "type", "draw", "build", "review", "talk"]);

/** Proof the runtime must hold before it accepts a step: a record that a tool really ran. */
export const EvidenceKind = z.enum(["capture", "study", "logo", "image", "generated", "drawn", "search"]);
export const Requirement = z.object({
  evidence: z.array(EvidenceKind).min(1),
  min: z.number().int().min(1),
  /** capture: only pages from the employee's assigned reference galleries (or the owner's own links) count. */
  from: z.enum(["references"]).optional(),
  /** true: applies only when the agent reported a media tool and the owner allows generated pictures; false: only when not. */
  whenMedia: z.boolean().optional(),
  /** "owner-photos": not asked for when the owner has given their own photos. */
  unless: z.enum(["owner-photos"]).optional(),
});
export type Requirement = z.infer<typeof Requirement>;
export type Activity = z.infer<typeof Activity>;

/** An employee's handbook: who they are and the steps they follow, in order, with one output per step. */
export const Handbook = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string(),
  department: z.enum(["hq", "research", "creative", "search", "engineering", "quality"]),
  summary: z.string(),
  /** Standing principles shown on the employee's badge (for example the logo designer's seven principles). */
  notes: z.array(z.string()).default([]),
  steps: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    title: z.string(),
    activity: Activity,
    do: z.string(),
    output: z.string(),
    requires: z.array(Requirement).default([]),
  })).min(1),
  /** Steps this employee follows when it checks someone else's work. Defaults to REVIEW_STEPS. */
  reviewSteps: z.array(z.object({ id: z.string(), title: z.string(), activity: Activity, do: z.string(), output: z.string() })).optional(),
});

/** How any employee checks another employee's work, unless its handbook says otherwise. */
export const REVIEW_STEPS = [
  { id: "read-work", title: "Read the work", activity: "read" as const, do: "Read the work under review, the brief it answers and every input it was given.", output: "Notes on what the work claims and covers" },
  { id: "check-items", title: "Check each item", activity: "review" as const, do: "Judge every checklist item, using the runtime's measurements as evidence, not as the verdict.", output: "A pass or fail with a reason for every item" },
  { id: "findings", title: "Write findings", activity: "type" as const, do: "Write each problem as a finding with its severity, where it is and what the fix must achieve. Never fix the work yourself.", output: "Findings list" },
  { id: "verdict", title: "Verdict", activity: "review" as const, do: "Decide pass or fail and give the score.", output: "Verdict and score" },
];
export type Handbook = z.infer<typeof Handbook>;

export function loadHandbooks(companyDir: string): { handbooks: Map<string, Handbook>; errors: string[] } {
  const dir = path.join(companyDir, "handbooks");
  const handbooks = new Map<string, Handbook>();
  const errors: string[] = [];
  if (!fs.existsSync(dir)) return { handbooks, errors };
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort()) {
    const parsed = Handbook.safeParse(YAML.parse(fs.readFileSync(path.join(dir, f), "utf8")));
    if (!parsed.success) { errors.push(`handbooks/${f}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`); continue; }
    const h = parsed.data;
    if (`${h.id}.yaml` !== f) errors.push(`handbooks/${f}: file name must match id "${h.id}"`);
    const ids = h.steps.map((s) => s.id);
    if (new Set(ids).size !== ids.length) errors.push(`handbooks/${f}: duplicate step ids`);
    handbooks.set(h.id, h);
  }
  return { handbooks, errors };
}
