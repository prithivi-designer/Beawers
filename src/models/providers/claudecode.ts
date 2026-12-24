import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "../../paths.ts";
import type { CompletionRequest, CompletionResult, ModelClass, ModelProvider } from "../types.ts";
import { mediaServers, type MediaServer } from "../../office/media.ts";
import { OFFICE_TOOL_IDS } from "../../office/tools.ts";

export interface ClaudeCodeConfig {
  id?: string;
  /** The Claude Code binary; BEAWERS_CLAUDE_BIN overrides (tests use a fake). */
  bin?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

const OFFICE = "beawers-office";
const OFFICE_TOOLS = ["beawers_clock_in", "beawers_next_step", "beawers_submit_step"].map((t) => `mcp__${OFFICE}__${t}`);

/** Instructions every worker gets on top of its role brief: how to work the handbook through the office tools. */
export function officeInstructions(images: string[], design: string[] = [], media: MediaServer[] = [], mediaGranted = false): string {
  const tools: string[] = [];
  if (design.includes("capture_page")) tools.push("- beawers_capture_page: screenshot a real reference or competitor page into the project, then open the screenshots with Read. Describe only what you see in them.");
  if (mediaGranted && media.length) tools.push(`- Your media tools (first choice for images, illustrations and video): ${media.map((m) => m.name).join(", ")}. Save what they make with beawers_save_image_url.`);
  if (design.includes("find_image")) tools.push(`- beawers_find_image and beawers_save_image: free open-licence photos (Openverse, and Unsplash when a key is set)${mediaGranted && media.length ? ", when your media tools cannot do it" : ""}. Credits are recorded for you.`);
  if (design.includes("study_site")) tools.push("- beawers_study_site: scroll a live site on desktop and phone and see it from top to bottom, with its motion measured.");
  if (design.includes("draw_picture")) tools.push("- beawers_draw_picture: draw a logo sheet, a section design, motion frames or an illustration in code and save it as a picture. Look at it with Read, then improve it with small edits.");
  if (design.includes("save_logo")) tools.push("- beawers_save_logo: save each logo as clean SVG. Check its previews (light, dark, favicon, black and white) with Read before you move on. Generated images are for exploration only; the final logo is always vector.");
  return [
    "## How you work at Beawers",
    "You are one employee in a digital agency. You work in your own session; other employees do the other jobs.",
    "1. Call beawers_clock_in to get your badge: your role, the company rules and your handbook steps. If it lists finished steps (resumeFrom), continue after them.",
    "2. Call beawers_next_step. Do exactly that step, using the brief below and your tools (web search and fetch for real facts; Read to look at screenshots).",
    "3. Call beawers_submit_step with the step id and what you produced for that step, in full. Then call beawers_next_step again.",
    "4. When beawers_next_step says every step is done, give your final answer: one JSON object exactly as the brief's schema asks, and nothing else.",
    "Never skip a step, never submit a step you did not do, and never write files yourself: the runtime saves your work.",
    tools.length ? `Your design tools:\n${tools.join("\n")}` : "",
    images.length ? `Screenshots for this task (open each with the Read tool):\n${images.map((f) => `- ${f}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * Runs one task as its own headless Claude Code session on the owner's Claude plan. The session gets a fresh
 * context, the role's brief, the Beawers office tools for its task only, and read-only web and file tools.
 */
export class ClaudeCodeProvider implements ModelProvider {
  readonly id: string;
  readonly classes: ModelClass[] = ["fast", "reasoning", "coding", "vision", "writing"];
  readonly capabilities = { vision: true, tools: true, jsonSchema: false, maxContext: 200_000 };
  private cfg: ClaudeCodeConfig;

  constructor(cfg: ClaudeCodeConfig = {}) {
    this.id = cfg.id ?? "claudecode";
    this.cfg = cfg;
  }

  async complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    const taskId = req.meta.taskId;
    if (!taskId) throw new Error("Claude Code workers need a task id");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "beawers-worker-"));
    const mcpConfig = path.join(work, "mcp.json");
    const env: Record<string, string> = { BEAWERS_TASK_ID: taskId };
    for (const k of ["BEAWERS_HOME", "BEAWERS_PROJECTS", "BEAWERS_COMPANY"]) if (process.env[k]) env[k] = process.env[k]!;
    fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { [OFFICE]: { command: process.execPath, args: [path.join(REPO_ROOT, "bin", "beawers-mcp.ts")], env } } }));
    const images = req.images ?? [];
    const granted = (req.meta.officeTools ?? []).filter((t) => (OFFICE_TOOL_IDS as readonly string[]).includes(t));
    const media = req.meta.media ? await mediaServers(this.cfg.bin ?? "claude").catch(() => []) : [];
    const dirs = [...new Set([...images.map((f) => path.dirname(f)), ...(req.meta.workspace ? [req.meta.workspace] : [])])];
    const builtIn = ["WebSearch", "WebFetch", "Read"];
    const allowed = [...OFFICE_TOOLS, ...granted.map((t) => `mcp__${OFFICE}__beawers_${t}`), ...builtIn, ...media.map((m) => m.tools)];
    const args = [
      "-p", "--output-format", "stream-json", "--verbose",
      // Media employees keep the owner's own MCP servers (only the media ones are allowed); everyone else gets the office only.
      "--mcp-config", mcpConfig, ...(media.length ? [] : ["--strict-mcp-config"]),
      "--append-system-prompt", req.system,
      "--tools", builtIn.join(","),
      "--allowedTools", allowed.join(","),
      "--permission-mode", "dontAsk",
      "--setting-sources", "project",
      "--disable-slash-commands",
      "--no-session-persistence",
      ...(this.cfg.model ? ["--model", this.cfg.model] : []),
      ...(this.cfg.effort ? ["--effort", this.cfg.effort] : []),
      ...dirs.flatMap((d) => ["--add-dir", d]),
    ];
    const bin = process.env.BEAWERS_CLAUDE_BIN ?? this.cfg.bin ?? "claude";
    const prompt = `${officeInstructions(images, granted, media, !!req.meta.media)}\n\n## Your brief\n\n${req.prompt}`;
    try {
      return await new Promise<CompletionResult>((resolve, reject) => {
        const child = spawn(bin, args, { cwd: work, env: { ...process.env, ...env }, signal, stdio: ["pipe", "pipe", "pipe"] });
        let buf = "", err = "", result: any = null;
        child.stdout.on("data", (d) => {
          buf += d.toString("utf8");
          let i: number;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue;
            try { const m = JSON.parse(line); if (m.type === "result") result = m; } catch {}
          }
        });
        child.stderr.on("data", (d) => { err = (err + d.toString("utf8")).slice(-4000); });
        child.on("error", (e) => reject(e));
        child.on("close", (code) => {
          if (result && !result.is_error && typeof result.result === "string") {
            const u = result.usage ?? {};
            resolve({ text: result.result, model: `claude-code${this.cfg.model ? ":" + this.cfg.model : ""}`, stopReason: result.subtype ?? "success",
              usage: { inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0 } });
          } else {
            reject(new Error(`Claude Code worker ended without an answer (exit ${code}${result?.subtype ? `, ${result.subtype}` : ""}): ${(result?.result ?? err).toString().slice(-800)}`));
          }
        });
        child.stdin.end(prompt);
      });
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /** Runs on the owner's Claude plan: no per-call charge is recorded. Token counts are still logged. */
  price() { return 0; }
}
