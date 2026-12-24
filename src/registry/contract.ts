import { z } from "zod";

export const ModelClass = z.enum(["fast", "reasoning", "coding", "vision", "writing"]);
export const ConcurrencyClass = z.enum(["llm-research", "llm-design", "llm-code", "browser", "cpu", "network-crawl"]);
export const Department = z.enum(["hq", "creative", "growth", "engineering", "quality"]);

const ChecklistItem = z.object({
  id: z.string(),
  text: z.string(),
  check: z.enum(["deterministic", "reviewer"]),
  /** For deterministic items: a rule id from src/registry/checks.ts, e.g. "min-items:competitors:3". */
  rule: z.string().optional(),
  /** Output kinds this item applies to; omitted means every output of the role. */
  appliesTo: z.array(z.string()).optional(),
}).refine((i) => i.check === "reviewer" || !!i.rule, { message: "deterministic checklist items need a rule" });

/** AgentContract as written in the spec, plus `concurrencyClass` (the spec puts it on Task; the contract supplies it). */
export const AgentContract = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  department: Department,
  role: z.string(),
  reportsTo: z.string(),
  responsibilities: z.array(z.string()).min(1),
  outOfScope: z.array(z.string()).default([]),
  inputs: z.array(z.object({ kind: z.string(), schemaId: z.string(), required: z.boolean(), approvedOnly: z.boolean().default(true) })).default([]),
  outputs: z.array(z.object({ kind: z.string(), schemaId: z.string(), pathPattern: z.string(), format: z.enum(["json", "markdown", "html"]).default("json"),
    /** Made only by a workflow stage that names it in its outputs, never by default. */
    onRequest: z.boolean().default(false) })).default([]),
  readScope: z.array(z.string()).default([]),
  writeScope: z.array(z.string()).default([]),
  allowedTools: z.array(z.object({ tool: z.string(), mode: z.enum(["read", "write", "network"]) })).default([]),
  execution: z.enum(["deterministic", "llm", "hybrid"]),
  modelClass: ModelClass.optional(),
  concurrencyClass: ConcurrencyClass,
  canRunInParallel: z.boolean(),
  idempotent: z.boolean(),
  readOnly: z.boolean(),
  dependencies: z.array(z.string()).default([]),
  approvalRequired: z.enum(["none", "lead", "owner"]),
  passChecklist: z.array(ChecklistItem).default([]),
  checkerRole: z.string(),
  /** Optional first reviewer (an agent) that judges the measured checklist and render report before checkerRole. */
  preReviewRole: z.string().optional(),
  exemplars: z.array(z.string()).default([]),
  referenceSources: z.array(z.string()).default([]),
  qualityChecks: z.array(z.string()).default([]),
  acceptance: z.array(z.object({ check: z.string(), gte: z.number().optional(), lte: z.number().optional() })).default([]),
  budget: z.object({ maxTokens: z.number().int().positive(), maxUsd: z.number().nonnegative(), timeoutSec: z.number().int().positive() }),
  failurePolicy: z.object({ maxRetries: z.number().int().min(0), onExhausted: z.enum(["escalate-lead", "escalate-director", "fail-task"]) }),
  /** How the checker scores this role's output: a checklist review, or the design scorecard on rendered screenshots. */
  reviewSchema: z.enum(["checklist", "design-v1", "design-v2", "design-v3", "humaniser-v1"]).default("checklist"),
  /** Short role instructions injected into the prompt. */
  instructions: z.string().default(""),
});
export type AgentContract = z.infer<typeof AgentContract>;
