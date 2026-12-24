import fs from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { type Store, json } from "../store/db.ts";
import { newId, now, sha256 } from "../util/ids.ts";
import { AnthropicProvider } from "./providers/anthropic.ts";
import { ReplayProvider } from "./providers/replay.ts";
import { DesktopProvider } from "./providers/desktop.ts";
import { ClaudeCodeProvider } from "./providers/claudecode.ts";
import { type CompletionRequest, type ModelClass, type ModelProvider, OwnerQuestion, ProviderUnavailable } from "./types.ts";

interface ModelsConfig {
  providers: Record<string, { kind: "replay" | "anthropic" | "desktop" | "claudecode"; [k: string]: unknown }>;
  classes: Record<ModelClass, string[]>;
}

export interface RouteContext { projectId: string; taskId: string; attempt: number }

export class BudgetExceeded extends Error {}

/**
 * Tasks ask for a class, not a model. The router picks the first available provider for the class,
 * falls back on provider outages, validates structured output (one repair attempt), and writes
 * agent_run and cost_ledger rows for every call.
 */
export class ModelRouter {
  private providers = new Map<string, ModelProvider>();
  private classes!: ModelsConfig["classes"];
  private companyDir: string;

  private store: Store;
  constructor(store: Store, companyDir: string) {
    this.store = store;
    this.companyDir = companyDir;
    this.reload();
  }

  /** Re-read models.json (after `beawers models use ...`) without restarting the daemon. */
  reload() {
    const companyDir = this.companyDir;
    this.providers.clear();
    const cfg: ModelsConfig = JSON.parse(fs.readFileSync(path.join(companyDir, "models.json"), "utf8"));
    for (const [id, p] of Object.entries(cfg.providers)) {
      this.providers.set(id, p.kind === "anthropic" ? new AnthropicProvider({ id, ...(p as any) }) : p.kind === "desktop" ? new DesktopProvider({ id }) : p.kind === "claudecode" ? new ClaudeCodeProvider({ id, ...(p as any) }) : new ReplayProvider({ id, ...(p as any) }));
    }
    this.classes = cfg.classes;
  }

  /** True when the class is served by a person-paced provider (chat mode): no timeouts, reviews are not independent. */
  isHumanPaced(cls: string | undefined): boolean {
    const pid = cls ? this.classes[cls as ModelClass]?.[0] : undefined;
    return !!pid && !!(this.providers.get(pid) as any)?.humanPaced;
  }
  isHumanPacedProvider(pid: string | null | undefined): boolean { return !!pid && !!(this.providers.get(pid) as any)?.humanPaced; }

  describe() { return { classes: this.classes, providers: [...this.providers.keys()] }; }

  async completeJson<T>(ctx: RouteContext, req: CompletionRequest, schema: z.ZodType<T>, budget: { maxUsd: number }, signal: AbortSignal,
    /** Free checks on a well-formed answer (files exist, the page is not broken). `soft` problems are sent back once, then left to the reviewer. */
    verify?: (value: T) => Promise<{ problem: string; soft?: boolean } | null>): Promise<{ value: T; costUsd: number }> {
    const chain = this.classes[req.modelClass] ?? [];
    if (!chain.length) throw new Error(`No provider is configured for model class "${req.modelClass}"`);
    let spent = 0;
    let lastErr: unknown;
    for (const pid of chain) {
      const provider = this.providers.get(pid);
      if (!provider) continue;
      let prompt = req.prompt;
      // Correcting the format in the same sitting is far cheaper than redoing the task, so the user's own agent gets more tries.
      const tries = (provider as any).humanPaced ? 4 : 2;
      let softSent = false;
      for (let repair = 0; repair < tries; repair++) {
        const runId = newId("run");
        this.store.run(
          "INSERT INTO agent_run (id, task_id, attempt, provider, role_prompt_hash, context_pack_hash, status, started_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)",
          runId, ctx.taskId, ctx.attempt, pid, sha256(req.system), sha256(prompt), now(),
        );
        try {
          const res = await provider.complete({ ...req, prompt }, signal);
          const cost = provider.price(res.usage, res.model);
          spent += cost;
          this.store.tx(() => {
            this.store.run("UPDATE agent_run SET model = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, status = 'ok', finished_at = ?, usage_json = ? WHERE id = ?",
              res.model, res.usage.inputTokens, res.usage.outputTokens, cost, now(), json(res.usage), runId);
            this.store.run("INSERT INTO cost_ledger (id, project_id, task_id, agent_run_id, category, provider, units, unit, usd, at) VALUES (?, ?, ?, ?, 'model', ?, ?, 'tokens', ?, ?)",
              newId("cost"), ctx.projectId, ctx.taskId, runId, pid, res.usage.inputTokens + res.usage.outputTokens, cost, now());
            this.store.run("UPDATE task SET spent_usd = spent_usd + ? WHERE id = ?", cost, ctx.taskId);
          });
          for (const tc of res.toolCalls ?? []) {
            this.store.run("INSERT INTO tool_call (id, agent_run_id, tool, args_hash, result_hash, ok, at) VALUES (?, ?, ?, ?, NULL, ?, ?)",
              newId("tc"), runId, tc.tool, sha256(JSON.stringify(tc.input)), tc.ok ? 1 : 0, now());
          }
          if (spent > budget.maxUsd) throw new BudgetExceeded(`Task spent $${spent.toFixed(4)}, over its $${budget.maxUsd} budget`);
          const parsed = extractJson(res.text);
          const q = parsed.ok ? (parsed.value as any)?.needsOwnerInput?.questions : null;
          if (Array.isArray(q) && q.length) throw new OwnerQuestion(q.map(String));
          const check = parsed.ok ? schema.safeParse(parsed.value) : null;
          const failed = check?.success && verify ? await verify(check.data) : null;
          if (check?.success && (!failed || (failed.soft && (softSent || repair === tries - 1)))) return { value: check.data, costUsd: spent };
          if (failed?.soft) softSent = true;
          const problem = failed ? failed.problem : parsed.ok ? check!.error!.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("\n") : parsed.error;
          this.store.run("UPDATE agent_run SET status = 'invalid_output', error = ? WHERE id = ?", problem.slice(0, 2000), runId);
          lastErr = new Error(`Invalid structured output: ${problem}`);
          prompt = `${req.prompt}\n\nYour previous answer did not validate:\n${problem}\nReturn only the corrected JSON.`;
        } catch (e: any) {
          if (!(e instanceof BudgetExceeded)) this.store.run("UPDATE agent_run SET status = 'error', error = ?, finished_at = ? WHERE id = ? AND status = 'running'", String(e?.message ?? e).slice(0, 2000), now(), runId);
          if (e instanceof OwnerQuestion) { this.store.run("UPDATE agent_run SET status = 'ok' WHERE id = ?", runId); throw e; }
          if (e instanceof ProviderUnavailable) { lastErr = e; break; } // next provider in the class
          throw e;
        }
      }
      if (!(lastErr instanceof ProviderUnavailable)) break; // invalid output after repair: stop, the task retry policy decides
    }
    throw lastErr ?? new Error("No provider produced a result");
  }
}

function extractJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end < start) return { ok: false, error: "No JSON object found in the answer" };
  try { return { ok: true, value: JSON.parse(text.slice(start, end + 1)) }; } catch (e: any) { return { ok: false, error: `JSON parse error: ${e.message}` }; }
}
