import { execFileSync } from "node:child_process";
import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { type CompletionRequest, type CompletionResult, type ModelClass, type ModelProvider, ProviderUnavailable, type ToolCallRecord, type Usage } from "../types.ts";

/** USD per million tokens, from the published price table (Dec 2026). Kept local so cost is computed offline. */
const PRICES: Record<string, { in: number; out: number }> = {
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-fable-5-2": { in: 8, out: 40 },
};
const WEB_SEARCH_USD = 0.01; // $10 per 1,000 searches
export const KEYCHAIN_SERVICE = "beawers-anthropic";

export interface AnthropicConfig { id?: string; model?: string; effort?: "low" | "medium" | "high" | "xhigh" | "max"; classes?: ModelClass[]; maxSearchesPerCall?: number }

/**
 * The API key comes from the macOS Keychain (service "beawers-anthropic"), so the daemon finds it however
 * it was started. If that entry is absent, the SDK's normal resolution applies (ANTHROPIC_API_KEY,
 * ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile).
 */
export function keychainKey(service = KEYCHAIN_SERVICE): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    return execFileSync("security", ["find-generic-password", "-s", service, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch { return undefined; }
}

export function credentialSource(): "keychain" | "environment" | null {
  if (keychainKey()) return "keychain";
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return "environment";
  return null;
}

export class AnthropicProvider implements ModelProvider {
  readonly id: string;
  readonly classes: ModelClass[];
  readonly capabilities = { vision: true, tools: true, jsonSchema: true, maxContext: 1_000_000 };
  private client?: Anthropic;
  private model: string;
  private effort: AnthropicConfig["effort"];
  private maxSearches: number;

  constructor(cfg: AnthropicConfig = {}) {
    this.id = cfg.id ?? "anthropic";
    this.classes = cfg.classes ?? ["fast", "reasoning", "coding", "vision", "writing"];
    this.model = cfg.model ?? "claude-opus-5-5";
    this.effort = cfg.effort ?? "high";
    this.maxSearches = cfg.maxSearchesPerCall ?? 8;
  }

  /** Created on first use so a replay-only setup never needs a key. */
  private api(): Anthropic {
    if (!this.client) {
      const key = keychainKey();
      this.client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
    }
    return this.client;
  }

  async complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    const tools: Anthropic.Beta.Messages.BetaToolUnion[] = [];
    if (req.tools?.includes("web_search")) tools.push({ type: "web_search_20260318", name: "web_search", max_uses: this.maxSearches });
    if (req.tools?.includes("web_fetch")) tools.push({ type: "web_fetch_20260318", name: "web_fetch", max_uses: this.maxSearches });
    const content: Anthropic.Beta.Messages.BetaContentBlockParam[] = [
      ...(req.images ?? []).map((f) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: fs.readFileSync(f).toString("base64") } })),
      { type: "text" as const, text: req.prompt },
    ];
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: "user", content }];
    const usage: Usage = { inputTokens: 0, outputTokens: 0, webSearches: 0, webFetches: 0 };
    const toolCalls: ToolCallRecord[] = [];
    let container: string | undefined;
    try {
      for (let resume = 0; ; resume++) {
        const stream = this.api().beta.messages.stream(
          {
            model: this.model,
            max_tokens: req.maxTokens,
            system: req.system,
            messages,
            ...(tools.length ? { tools } : {}),
            ...(container ? { container } : {}),
            output_config: { effort: this.effort },
            // Server-side fallback on a policy decline, routed by refusal category.
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
          },
          { signal },
        );
        const msg = await stream.finalMessage();
        usage.inputTokens += msg.usage.input_tokens;
        usage.outputTokens += msg.usage.output_tokens;
        usage.webSearches! += msg.usage.server_tool_use?.web_search_requests ?? 0;
        usage.webFetches! += msg.usage.server_tool_use?.web_fetch_requests ?? 0;
        if (msg.container?.id) container = msg.container.id;
        for (const b of msg.content) if (b.type === "server_tool_use") toolCalls.push({ tool: b.name, input: b.input, ok: true });
        if (msg.stop_reason === "pause_turn") {
          // Long server-tool turn: send it back unchanged and the server resumes. Capped.
          if (resume >= 5) throw new Error("Model turn still paused after 5 resumes");
          messages.push({ role: "assistant", content: msg.content });
          continue;
        }
        if (msg.stop_reason === "refusal") {
          throw new Error(`Model declined the request${msg.stop_details?.category ? ` (${msg.stop_details.category})` : ""}`);
        }
        const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        return { text, usage, model: msg.model, stopReason: msg.stop_reason ?? "unknown", toolCalls };
      }
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) {
        throw new ProviderUnavailable(`${this.id}: ${(e as Error).message}`);
      }
      throw e;
    }
  }

  price(u: Usage, model: string): number {
    const p = PRICES[model] ?? PRICES[this.model] ?? { in: 0, out: 0 };
    return (u.inputTokens * p.in + u.outputTokens * p.out) / 1_000_000 + (u.webSearches ?? 0) * WEB_SEARCH_USD;
  }
}
