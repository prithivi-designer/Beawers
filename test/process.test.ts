import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { REPO_ROOT, resolvePaths } from "../src/paths.ts";
import { RuntimeClient } from "../src/ipc/client.ts";
import { tempEnv, until } from "./helpers.ts";

function startDaemon(env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, [path.join(REPO_ROOT, "bin", "beawersd.ts")], { env, stdio: "ignore" });
}
async function connect(env: NodeJS.ProcessEnv) {
  const paths = resolvePaths(env);
  return until(async () => { try { return await RuntimeClient.connect(paths); } catch { return null; } }, (c) => !!c, 10000) as Promise<RuntimeClient>;
}

test("runtime survives SIGKILL at random points and resumes without lost, duplicated or double-billed work", async () => {
  const env = tempEnv({ BEAWERS_REPLAY_DELAY_MS: "700" });
  let d = startDaemon(env);
  let c = await connect(env);
  await c.call("project.create", { name: "Crash Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" } });
  const { runId } = await c.call("workflow.start", { project: "crash-co", template: "new-site" });
  let kills = 0;
  for (const delay of [1100, 900, 1300]) {
    await sleep(delay);
    const s = await c.call("workflow.status", { runId });
    if (s.status !== "running") break;
    c.close();
    d.kill("SIGKILL");
    await new Promise((r) => d.once("exit", r));
    kills++;
    d = startDaemon(env); // stale lock and socket are taken over
    c = await connect(env);
  }
  assert.ok(kills >= 2, `killed ${kills} times`);
  const s = await until(() => c.call("workflow.status", { runId }), (s: any) => s.status === "awaiting_gate", 30000);
  assert.equal(s.escalations.length, 0);
  const events = await c.call("events.since", { sinceSeq: 0, limit: 2000 });
  assert.ok(events.some((e: any) => e.type === "task.recovered"), "some task was recovered after a kill");
  // Every artifact's latest version reads back with a matching checksum.
  for (const a of await c.call("artifact.list", { project: "crash-co" })) await c.call("artifact.read", { project: "crash-co", path: a.path });
  c.close();
  d.kill("SIGTERM");
  await new Promise((r) => d.once("exit", r));

  const db = new DatabaseSync(resolvePaths(env).database, { readOnly: true });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM agent_run WHERE status = 'running'").get() as any).n, 0);
  // Billing only for completed calls: no ledger row points at an abandoned run.
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM cost_ledger c JOIN agent_run r ON r.id = c.agent_run_id WHERE r.status <> 'ok'").get() as any).n, 0);
  // One approved version per research artifact; nothing approved twice.
  const dup = db.prepare(`SELECT a.relative_path, COUNT(*) AS n FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE v.status = 'approved' GROUP BY a.id HAVING n > 1`).all();
  assert.deepEqual(dup, []);
  const approved = db.prepare(`SELECT COUNT(DISTINCT a.id) AS n FROM artifact_version v JOIN artifact a ON a.id = v.artifact_id WHERE v.status = 'approved' AND a.owner_role <> 'owner'`).get() as any;
  assert.equal(approved.n, 4); // market, search, tech, competitors (reviewed); brief and synthesis wait for the owner at Gate 1
  // No task is left half-done: each work node has output pinned.
  const pending = db.prepare(`SELECT node_id FROM task WHERE workflow_run_id = ? AND kind = 'work' AND node_id IN ('brief','market','search','tech','competitors','synthesis') AND output_versions_json IS NULL`).all(runId);
  assert.deepEqual(pending, []);
  db.close();
});

test("MCP adapter starts the daemon, lists tools and drives a workflow over stdio", async () => {
  const env = tempEnv({ BEAWERS_REPLAY_DELAY_MS: "100" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(REPO_ROOT, "bin", "beawers-mcp.ts")], env: env as Record<string, string> });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["beawers_create_project", "beawers_get_project_state", "beawers_record_gate_decision", "beawers_start_workflow", "beawers_workflow_status", "beawers_cost_report"]) assert.ok(names.includes(n), n);
    const text = (r: any) => JSON.parse(r.content[0].text);
    await client.callTool({ name: "beawers_create_project", arguments: { name: "Mcp Co", intake: { business: "Neighbourhood bakery", audience: "Local families", goal: "Online cake orders" } } });
    const { runId } = text(await client.callTool({ name: "beawers_start_workflow", arguments: { project: "mcp-co", template: "new-site" } }));
    await until(async () => text(await client.callTool({ name: "beawers_workflow_status", arguments: { runId } })), (s: any) => s.status === "awaiting_gate");
    const after = text(await client.callTool({ name: "beawers_record_gate_decision", arguments: { project: "mcp-co", gate: 1, decision: "approve", choice: "proof" } }));
    assert.equal(after.status, "running");
    const bad = await client.callTool({ name: "beawers_save_artifact", arguments: { project: "mcp-co", role: "market-researcher", path: "strategy/hack.json", content: "{}" } });
    assert.equal(bad.isError, true);
    assert.match((bad.content as any)[0].text, /outside the task's write scope/);
  } finally {
    await client.close();
    const c = await RuntimeClient.connect(resolvePaths(env));
    const { pid } = await c.call("system.hello", { protocol: 1 });
    c.close();
    process.kill(pid, "SIGTERM");
  }
});

test("MCP, as Claude Desktop sees it: claim a task, work a step, and the final answer is refused until the steps are done", async () => {
  const env = tempEnv({ PROVIDER: "agent" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(REPO_ROOT, "bin", "beawers-mcp.ts")], env: env as Record<string, string> });
  const client = new Client({ name: "desktop-like", version: "0" });
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["beawers_claim_task", "beawers_clock_in", "beawers_next_step", "beawers_submit_step", "beawers_submit_task", "beawers_release_task", "beawers_capture_page", "beawers_save_logo", "beawers_save_image_url", "beawers_gate_pack", "beawers_add_references", "beawers_version_pack", "beawers_record_version_decision"]) assert.ok(names.includes(n), n);
    assert.ok(!names.includes("beawers_next_task"));
    const text = (r: any) => JSON.parse(r.content[0].text);
    await client.callTool({ name: "beawers_create_project", arguments: { name: "Desk Co", intake: { business: "Bakery", audience: "Families", goal: "Orders" } } });
    await client.callTool({ name: "beawers_start_workflow", arguments: { project: "desk-co", template: "new-site" } });
    const claim = text(await client.callTool({ name: "beawers_claim_task", arguments: { project: "desk-co", tools: ["Magnific"] } }));
    assert.equal(claim.claimed, true);
    assert.equal(claim.task.role, "project-director");
    assert.match(claim.howToWork.join("\n"), /Magnific/);
    const taskId = claim.task.taskId;
    const badge = text(await client.callTool({ name: "beawers_clock_in", arguments: { taskId } }));
    assert.equal(badge.badge.title, "Orchestrator (Project Director)");
    const step = text(await client.callTool({ name: "beawers_next_step", arguments: { taskId } }));
    assert.equal(step.step.id, "client-discovery");
    const early = await client.callTool({ name: "beawers_submit_task", arguments: { requestId: claim.task.requestId, output: "{}" } });
    assert.equal(early.isError, true);
    assert.match((early.content as any)[0].text, /have not finished your steps/);
    const noTool = await client.callTool({ name: "beawers_save_logo", arguments: { taskId, name: "x", svg: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'/>" } });
    assert.equal(noTool.isError, true);
    assert.match((noTool.content as any)[0].text, /not allowed to use save_logo/);
  } finally {
    await client.close();
    const c = await RuntimeClient.connect(resolvePaths(env));
    const { pid } = await c.call("system.hello", { protocol: 1 });
    c.close();
    process.kill(pid, "SIGTERM");
  }
});
