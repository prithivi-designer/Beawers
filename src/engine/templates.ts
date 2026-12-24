import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "../util/ids.ts";
import type { Registry } from "../registry/registry.ts";
import { anyOverlap } from "../util/scope.ts";
import type { Node, WorkflowTemplate } from "./types.ts";

export interface LoadedTemplate { template: WorkflowTemplate; hash: string }

export async function loadTemplates(companyDir: string): Promise<Map<string, LoadedTemplate>> {
  const dir = path.join(companyDir, "workflows");
  const out = new Map<string, LoadedTemplate>();
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".ts")).sort()) {
    const file = path.join(dir, f);
    const mod = await import(pathToFileURL(file).href);
    const t: WorkflowTemplate = mod.default;
    out.set(t.id, { template: t, hash: sha256(fs.readFileSync(file)) });
  }
  return out;
}

const ancestors = (nodes: Map<string, Node>, id: string, acc = new Set<string>()): Set<string> => {
  for (const n of nodes.get(id)?.needs ?? []) if (!acc.has(n)) { acc.add(n); ancestors(nodes, n, acc); }
  return acc;
};

/**
 * The registry validator from the spec: refuses a workflow when two parallel nodes have overlapping
 * writeScope, when a readOnly role lists a write tool, or when a required input has no producer upstream.
 * Also refuses cycles, unknown roles and gates that present nodes they do not depend on.
 */
export function validateTemplate(t: WorkflowTemplate, reg: Registry): string[] {
  const errs: string[] = [];
  const nodes = new Map(t.nodes.map((n) => [n.id, n]));
  if (nodes.size !== t.nodes.length) errs.push("duplicate node ids");
  for (const n of t.nodes) {
    if (n.kind === "loop" || n.kind === "fanout") { errs.push(`${n.id}: ${n.kind} nodes are not supported in milestone 1`); continue; }
    for (const d of n.needs) if (!nodes.has(d)) errs.push(`${n.id}: needs unknown node "${d}"`);
    if (ancestors(nodes, n.id).has(n.id)) errs.push(`${n.id}: dependency cycle`);
    if (n.kind === "gate") {
      const up = ancestors(nodes, n.id);
      for (const p of n.presents) if (!up.has(p)) errs.push(`${n.id}: presents "${p}" which is not upstream`);
      continue;
    }
    if (!reg.has(n.role)) { errs.push(`${n.id}: unknown role "${n.role}"`); continue; }
    const c = reg.get(n.role).contract;
    const hb = reg.handbook(n.role);
    for (const sid of (n as any).steps ?? []) if (!hb?.steps.some((s) => s.id === sid)) errs.push(`${n.id}: step "${sid}" is not in the ${n.role} handbook`);
    if (c.readOnly && (c.writeScope.length || c.allowedTools.some((x) => x.mode === "write"))) errs.push(`${n.id}: readOnly role "${c.id}" has write access`);
    for (const k of n.outputs ?? []) if (!c.outputs.some((o) => o.kind === k)) errs.push(`${n.id}: role ${c.id} has no output kind "${k}"`);
    const up = ancestors(nodes, n.id);
    const produced = new Set<string>();
    for (const u of up) {
      const un = nodes.get(u)!;
      if (un.kind === "gate" || un.kind === "loop") continue;
      for (const o of nodeOutputs(un, reg)) produced.add(o.kind);
    }
    for (const i of c.inputs) if (i.required && !produced.has(i.kind)) errs.push(`${n.id}: required input "${i.kind}" has no producer upstream`);
  }
  // Parallel = neither node is an ancestor of the other.
  const work = t.nodes.filter((n) => n.kind === "task" || n.kind === "join") as Exclude<Node, { kind: "gate" | "loop" }>[];
  for (let i = 0; i < work.length; i++) for (let j = i + 1; j < work.length; j++) {
    const a = work[i], b = work[j];
    if (ancestors(nodes, a.id).has(b.id) || ancestors(nodes, b.id).has(a.id)) continue;
    if (!reg.has(a.role) || !reg.has(b.role)) continue;
    const hit = anyOverlap(nodeWriteScope(a, reg), nodeWriteScope(b, reg));
    if (hit) errs.push(`${a.id} and ${b.id} can run in parallel but their write scopes overlap (${hit[0]} / ${hit[1]})`);
  }
  return errs;
}

/** Replace {name} placeholders (e.g. {slot}) in scopes and paths with the node's vars. */
export const applyVars = (s: string, vars?: Record<string, string>) => s.replace(/\{(\w+)\}/g, (m, k) => vars?.[k] ?? m);
export const nodeVars = (n: Node) => (n.kind === "task" ? n.vars : undefined);

export function nodeOutputs(n: Node, reg: Registry) {
  if (n.kind === "gate" || n.kind === "loop") return [];
  const all = reg.get(n.role).contract.outputs.map((o) => ({ ...o, pathPattern: applyVars(o.pathPattern, nodeVars(n)) }));
  return n.outputs ? all.filter((o) => n.outputs!.includes(o.kind)) : all.filter((o) => !o.onRequest);
}

export function nodeWriteScope(n: Node, reg: Registry): string[] {
  if (n.kind === "gate" || n.kind === "loop") return [];
  return reg.get(n.role).contract.writeScope.map((s) => applyVars(s, nodeVars(n)));
}
