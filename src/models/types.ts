export type ModelClass = "fast" | "reasoning" | "coding" | "vision" | "writing";

export interface Usage { inputTokens: number; outputTokens: number; webSearches?: number; webFetches?: number }

export interface CompletionRequest {
  modelClass: ModelClass;
  system: string;
  prompt: string;
  maxTokens: number;
  /** Server-side research tools the role's contract grants (allowedTools with mode "network"). */
  tools?: ("web_search" | "web_fetch")[];
  /** Local screenshot files (JPEG) to show the model, e.g. renders for the Design Critic. */
  images?: string[];
  /** Structured details the replay provider uses to produce fixtures; real providers ignore them. */
  meta: { schemaId: string; nodeId: string; role: string; attempt: number; projectName: string; projectDescription: string; review?: boolean; taskId?: string; projectId?: string; vars?: Record<string, string>;
    /** Office design tools the contract grants, whether it may use the owner's media tools, and the project folder (read-only). */
    officeTools?: string[]; media?: boolean; workspace?: string };
}

/** A tool the provider actually ran, so the runtime can log proof in tool_call. */
export interface ToolCallRecord { tool: string; input: unknown; ok: boolean }
export interface CompletionResult { text: string; usage: Usage; model: string; stopReason: string; toolCalls?: ToolCallRecord[] }

/** Provider-neutral adapter, as in the spec. */
export interface ModelProvider {
  id: string;
  classes: ModelClass[];
  capabilities: { vision: boolean; tools: boolean; jsonSchema: boolean; maxContext: number };
  complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult>;
  price(usage: Usage, model: string): number;
}

/** Thrown for failures that should move to another provider in the same class without counting as a task retry. */
export class ProviderUnavailable extends Error {}

/** A role answered with questions only the owner can answer; the task pauses until the owner replies. */
export class OwnerQuestion extends Error {
  questions: string[];
  constructor(questions: string[]) { super(`Question for the owner: ${questions.join(" | ")}`); this.questions = questions; }
}
