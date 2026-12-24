/**
 * Workflow graph node kinds, as in the spec. `outputs` (task/join) names which of the role's output kinds the node produces.
 * `images: "required"`: the result is pictures the owner judges, made with an image tool or drawn in code; they are kept in design/pictures, apart from the files the site uses.
 * `inputs`: the input kinds this stage really needs, when that is fewer than the role's contract lists (a shorter brief costs less).
 * `changes` (gate): the stages that get the owner's change request, when that is not everything the gate waits for.
 * `maxRounds` (gate): how many times the owner is shown a new round before being asked to choose.
 */
export type AcceptanceRule = { check: string; gte?: number; lte?: number };

export type Node =
  | { kind: "task"; id: string; role: string; needs: string[]; outputs?: string[]; optional?: boolean; vars?: Record<string, string>; steps?: string[]; checker?: string; preReview?: "none"; passScore?: number; images?: "required"; inputs?: string[] }
  | { kind: "fanout"; id: string; role: string; needs: string[]; over: string; maxParallel: number; outputs?: string[] }
  | { kind: "join"; id: string; role: string; needs: string[]; policy: "merge" | "select" | "select-and-combine"; outputs?: string[]; steps?: string[]; checker?: string; preReview?: "none"; passScore?: number; images?: "required"; inputs?: string[] }
  | { kind: "gate"; id: string; gate: number; needs: string[]; presents: string[]; maxRounds?: number; changes?: string[] }
  | { kind: "loop"; id: string; needs: string[]; body: string[]; until: AcceptanceRule; maxIterations: number; onExhausted: "escalate" };

export interface WorkflowTemplate {
  id: string;
  version: string;
  description: string;
  nodes: Node[];
}

export type GateDecision = { decision: "approve" | "request_changes" | "stop"; feedback?: string; reopen?: string[]; choice?: string; sections?: string[]; extraRound?: boolean };
export type RunId = string;

/** The engine boundary from the spec. Only traversal, checkpointing and gate pauses live behind it. */
export interface WorkflowEngine {
  start(template: WorkflowTemplate, projectId: string): Promise<RunId>;
  resume(runId: RunId): Promise<void>;
  submitGateDecision(runId: RunId, gate: number, d: GateDecision): Promise<void>;
  cancel(runId: RunId): Promise<void>;
}
