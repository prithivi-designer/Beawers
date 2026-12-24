#!/usr/bin/env node
/**
 * Stands in for `claude -p` in tests: reads the prompt from stdin, starts the MCP servers from --mcp-config,
 * clocks in, works every handbook step through the office tools, then prints a stream-json result like Claude Code.
 */
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { designReviewFixture, fixture, visualQaFixture } from "../src/models/providers/replay.ts";

const args = process.argv.slice(2);
const arg = (name: string) => args[args.indexOf(name) + 1];
const prompt = fs.readFileSync(0, "utf8");
const system = arg("--append-system-prompt") ?? "";
const cfg = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8"));
const [name, server] = Object.entries<any>(cfg.mcpServers)[0];
const client = new Client({ name: "fake-claude", version: "0" });
await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...server.env } as any }));
const call = async (tool: string, a: any = {}) => JSON.parse(((await client.callTool({ name: tool, arguments: a })) as any).content[0].text);

const log = (m: unknown) => process.stdout.write(JSON.stringify(m) + "\n");
log({ type: "system", subtype: "init", mcp_servers: [{ name, status: "connected" }] });
await call("beawers_clock_in");
for (;;) {
  const n = await call("beawers_next_step");
  if (n.done) break;
  if (process.env.BEAWERS_FAKE_STEP_MS) await new Promise((r) => setTimeout(r, Number(process.env.BEAWERS_FAKE_STEP_MS)));
  // The search steps want saved searches as proof; the stand-in saves made-up ones through the real tool.
  for (const r of (n.step.requires ?? []).filter((x: any) => x.evidence.includes("search"))) for (let i = 0; i < r.min; i++)
    await call("beawers_save_search", { phrase: `test phrase ${i}`, country: "Testland", source: "web search", results: [1, 2, 3].map((x) => ({ title: `Result ${x}`, url: `https://example.com/${x}` })) });
  await call("beawers_submit_step", { stepId: n.step.id, output: `Fake worker output for "${n.step.title}": ${n.step.produce}.` });
}
await client.close();

let answer: unknown;
if (/Scorecard \(design-v1\)/.test(prompt)) answer = designReviewFixture(false);
else if (/Render report \(1440/.test(prompt)) answer = visualQaFixture(prompt);
else if (/You are (reviewing|checking) work/.test(system)) answer = { outcome: "passed", score: 88, checklist: [...prompt.matchAll(/^- \[(\S+)\]/gm)].map((m) => ({ id: m[1], passed: true })), findings: [] };
else {
  const kind = prompt.match(/Produce the "([^"]+)" output/)?.[1];
  const vars = { slot: prompt.match(/design\/concepts\/(\w)\//)?.[1] ?? "a", seed: "fake" };
  answer = fixture({ meta: { schemaId: `${kind}@1`, projectName: prompt.match(/^Project: (.*)$/m)?.[1] ?? "Project", projectDescription: "", vars } } as any);
}
log({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(answer), usage: { input_tokens: 100, output_tokens: 50 } });
