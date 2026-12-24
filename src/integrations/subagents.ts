import fs from "node:fs";
import path from "node:path";
import { Registry } from "../registry/registry.ts";

const SERVER = "beawers"; // the name used in `claude mcp add beawers ...`
const T = (name: string) => `mcp__${SERVER}__${name}`;
const CORE = ["beawers_claim_task", "beawers_release_task", "beawers_clock_in", "beawers_next_step", "beawers_submit_step", "beawers_submit_task"];
const DESIGN: Record<string, string[]> = {
  capture_page: ["beawers_capture_page"], find_image: ["beawers_find_image"], save_image: ["beawers_save_image"], save_image_url: ["beawers_save_image_url"], save_logo: ["beawers_save_logo"], study_site: ["beawers_study_site"], draw_picture: ["beawers_draw_picture"], save_search: ["beawers_save_search"],
};

/** One Claude Code subagent per employee that has a contract, so Claude Code can run employees in parallel from its own interface. */
export function buildSubagents(companyDir: string): { files: Record<string, string>; roles: string[] } {
  const reg = Registry.load(companyDir);
  const files: Record<string, string> = {};
  const roles: string[] = [];
  for (const { contract: c } of reg.all()) {
    const hb = reg.handbook(c.id);
    if (!hb) continue;
    const tools = [...CORE.map(T), ...c.allowedTools.flatMap((g) => (DESIGN[g.tool] ?? []).map(T)), "WebSearch", "WebFetch", "Read"];
    const wantsMedia = c.allowedTools.some((g) => g.tool === "media");
    const desc = `${hb.title} at Beawers. ${hb.summary} Use when the Beawers workflow has a ready task for the ${hb.title} role: it claims the task, works every handbook step, and hands in the result.`;
    const body = [
      `You are the ${hb.title} at Beawers, a digital agency of specialist employees. You work ONE task as this employee, in your own context, then report back.`,
      "",
      `## Your job`, hb.summary, "",
      ...(c.outOfScope.length ? [`## You never`, ...c.outOfScope.map((x) => `- ${x}`), ""] : []),
      `## How to work`,
      `1. Call \`${T("beawers_claim_task")}\` with the role "${c.id}", the project you were given, and a session name that is unique to you (for example "${c.id}-" plus a few random characters). List the tools you really have in \`tools\`${wantsMedia ? ", including any image, video or logo MCP such as Magnific, if you have one" : ""}. If nothing is ready, report that and stop.`,
      `2. Call \`${T("beawers_clock_in")}\` with the taskId, then loop \`${T("beawers_next_step")}\` and \`${T("beawers_submit_step")}\` until every step is done. Do the real work in each step with your own tools. The agency refuses a step whose evidence is missing.`,
      `3. Call \`${T("beawers_submit_task")}\` with the requestId and your final answer: one JSON object exactly as the brief's schema says. If it is sent back, fix only what it names and submit again with the new requestId; do not start over.`,
      "4. If you cannot continue, call the release tool so another session can take the task. Reply to the parent with two lines: what you handed in, and anything the owner must decide.",
      "",
      `## Rules for every Beawers employee`,
      "- Every claim has a source URL or is labelled an assumption. Never invent numbers, links, quotes or testimonials.",
      "- Only say you did something you actually did with a tool.",
      "- Every site must be 100% unique and never follow a generic UI style.",
      "- If you review someone's work, judge it and never rewrite it.", "",
      `## Your steps (the agency hands them out one at a time)`,
      ...hb.steps.map((s, i) => `${i + 1}. **${s.title}** → ${s.output}`),
      ...(hb.notes.length ? ["", "## Standing principles", ...hb.notes.map((n) => `- ${n}`)] : []),
    ].join("\n");
    // A role that makes pictures gets every tool you have: a fixed list would hide your image MCP from it.
    files[`beawers-${c.id}.md`] = `---\nname: beawers-${c.id}\ndescription: ${JSON.stringify(desc)}\n${wantsMedia ? "" : `tools: ${tools.join(", ")}\n`}model: inherit\n---\n\n${body}\n`;
    roles.push(c.id);
  }
  files["beawers-run.md"] = `---
description: Run a Beawers project with its employees as parallel subagents
argument-hint: <project slug>
---

You are the dispatcher for the Beawers project "$ARGUMENTS". You do not do the employees' work yourself; the \`beawers-<role>\` subagents do.

Repeat until the workflow waits at a gate or finishes:
1. Call \`${T("beawers_workflow_status")}\` and \`${T("beawers_list_tasks")}\` for the project. Collect the tasks whose status is \`ready\`.
2. For each ready task, start the subagent \`beawers-<role>\` for that task's role, **in parallel** for independent tasks. Give it the project slug and tell it to claim its own task. Each subagent uses its own session name, so reviews are independent.
3. When they return, repeat from step 1.
4. When a gate is waiting, call \`${T("beawers_gate_pack")}\`, show the owner the work and images, offer the choices as 2 to 4 options with the recommended one marked, and record only what the owner picks with \`${T("beawers_record_gate_decision")}\`. Never decide a gate yourself.
5. If a role asks the owner a question (\`${T("beawers_open_questions")}\`), ask the owner and pass the answer with \`${T("beawers_answer_question")}\`.
6. If work is blocked after its one fix, do not retry it. Call \`${T("beawers_version_pack")}\`, show the owner the best version and what is still wrong, and record their decision with \`${T("beawers_record_version_decision")}\`.
7. Never start a second subagent for a task that is already running, and never work a gate or a blocked task yourself.
`;
  return { files, roles };
}

/** The same employees as Codex custom agents (TOML, one per file). Untested here: Codex is not installed on this machine. */
export function buildCodexAgents(companyDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [file, text] of Object.entries(buildSubagents(companyDir).files)) {
    if (file === "beawers-run.md") continue;
    const m = text.match(/^---\nname: (.+)\ndescription: (.+)(?:\ntools: .*)?\nmodel: inherit\n---\n\n([\s\S]*)$/);
    if (!m) continue;
    const body = m[3].replaceAll("mcp__beawers__", "").replaceAll('"""', "'''");
    out[file.replace(/\.md$/, ".toml")] = `name = ${JSON.stringify(m[1])}\ndescription = ${m[2]}\ndeveloper_instructions = """\n${body}"""\n`;
  }
  return out;
}

export function writeSubagents(companyDir: string, outDir: string) {
  const { files, roles } = buildSubagents(companyDir);
  const agents = path.join(outDir, "agents"), commands = path.join(outDir, "commands");
  fs.mkdirSync(agents, { recursive: true }); fs.mkdirSync(commands, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(name === "beawers-run.md" ? commands : agents, name), text);
  const codex = path.join(path.dirname(outDir), "codex", "agents");
  fs.mkdirSync(codex, { recursive: true });
  for (const [name, text] of Object.entries(buildCodexAgents(companyDir))) fs.writeFileSync(path.join(codex, name), text);
  return { roles, dir: outDir };
}
