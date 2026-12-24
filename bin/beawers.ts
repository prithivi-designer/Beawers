#!/usr/bin/env node
/** Small CLI over the same socket API the MCP adapter uses. */
import { resolvePaths } from "../src/paths.ts";
import { RuntimeClient } from "../src/ipc/client.ts";

const [cmd, ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
const args: string[] = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) { const k = rest[i].slice(2); flags[k] = rest[i + 1] && !rest[i + 1].startsWith("--") ? rest[++i] : "true"; }
  else args.push(rest[i]);
}
const usage = `beawers <command>
  hello                                   runtime version and paths
  office                                  link to the live office page
  agents-pack [--out dir]                 write the Claude Code subagent files (one per employee) and the /beawers-run command
  stop                                    stop beawersd (it restarts on the next Claude Desktop tool call)
  refs <project> <url> [--note text]      add a reference site for a project
  models                                  which provider each model class uses, and whether a key is found
  models use agent|workers|claude|replay  agent = your own agent via MCP (default); workers = backend-started Claude Code sessions (test mode, spends your plan); claude = API key; replay = offline
  desk                                    tasks waiting for Claude Desktop
  agents                                  list the agent registry
  create <name> [--description d] [--budget usd]
  projects
  start <project> [--template new-site]
  status <project>                        project state, runs, gates, cost
  tasks <runId>
  gate <project> <gate> approve|request_changes|stop [--feedback text] [--reopen a,b]
  retry <taskId> [--guidance text]
  artifacts <project>
  read <project> <path>
  cost <project>
  events [--project p] [--since seq] [--follow]
  wait <runId> [--timeout sec]            block until the run waits at a gate or ends`;

if (cmd === "agents-pack") {
  const { writeSubagents } = await import("../src/integrations/subagents.ts");
  const { REPO_ROOT } = await import("../src/paths.ts");
  const path = await import("node:path");
  const r = writeSubagents(resolvePaths().company, flags.out ?? path.join(REPO_ROOT, "integrations", "claude-code"));
  console.log(`${r.roles.length} subagent files and /beawers-run written to ${r.dir}\nCopy agents/ and commands/ into ~/.claude/ (all projects) or a project's .claude/ folder.`);
  process.exit(0);
}
const c = await RuntimeClient.connect(resolvePaths(), { autostart: flags.autostart === "true" });
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));
try {
  switch (cmd) {
    case "hello": out(await c.call("system.hello", { protocol: 1 })); break;
    case "models": out(args[0] === "use" ? await c.call("models.use", { provider: args[1] }) : await c.call("models.describe")); break;
    case "desk": out(await c.call("desk.list", { project: args[0] })); break;
    case "office": out(await c.call("office.url")); break;
    case "stop": out(await c.call("system.stop")); break;
    case "refs": out(await c.call("project.addReferences", { project: args[0], references: [{ url: args[1], note: flags.note }] })); break;
    case "agents": out(await c.call("agents.list")); break;
    case "create": out(await c.call("project.create", { name: args[0], description: flags.description, budgetUsd: flags.budget ? Number(flags.budget) : undefined })); break;
    case "projects": out(await c.call("project.list")); break;
    case "start": out(await c.call("workflow.start", { project: args[0], template: flags.template ?? "new-site" })); break;
    case "status": out(await c.call("project.state", { project: args[0] })); break;
    case "tasks": out(await c.call("task.list", { runId: args[0] })); break;
    case "gate": out(await c.call("gate.decide", { project: args[0], gate: Number(args[1]), decision: args[2], feedback: flags.feedback, reopen: flags.reopen?.split(",") })); break;
    case "retry": out(await c.call("task.retry", { taskId: args[0], guidance: flags.guidance })); break;
    case "artifacts": out(await c.call("artifact.list", { project: args[0] })); break;
    case "read": { const r = await c.call("artifact.read", { project: args[0], path: args[1] }); console.log(r.content); console.error(`v${r.version} ${r.status} sha256:${r.sha256.slice(0, 12)}`); break; }
    case "cost": out(await c.call("cost.report", { project: args[0] })); break;
    case "events": {
      const since = Number(flags.since ?? 0);
      if (flags.follow) {
        c.onEvent = (e) => console.log(`${e.seq}\t${e.at.slice(11, 19)}\t${e.type}\t${JSON.stringify(e.payload)}`);
        await c.call("events.subscribe", { sinceSeq: since, project: flags.project });
        await new Promise(() => {});
      }
      for (const e of await c.call("events.since", { sinceSeq: since, project: flags.project })) console.log(`${e.seq}\t${e.at.slice(11, 19)}\t${e.type}\t${JSON.stringify(e.payload)}`);
      break;
    }
    case "wait": {
      const deadline = Date.now() + Number(flags.timeout ?? 120) * 1000;
      for (;;) {
        const s = await c.call("workflow.status", { runId: args[0] });
        if (s.status !== "running" || s.escalations.length || Date.now() > deadline) { out({ ...s, tasks: undefined }); break; }
        await new Promise((r) => setTimeout(r, 500));
      }
      break;
    }
    default: console.log(usage);
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  c.close();
}
