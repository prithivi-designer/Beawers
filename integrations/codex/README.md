# Beawers in Codex (written from Codex's docs; NOT tested, Codex is not installed on the build machine)

1. Add the Beawers office as a local MCP server, the same one Claude Desktop uses:

   codex mcp add beawers -- node /Users/apple/Documents/clude/clawders/bin/beawers-mcp.ts

   or in ~/.codex/config.toml:

   [mcp_servers.beawers]
   command = "node"
   args = ["/Users/apple/Documents/clude/clawders/bin/beawers-mcp.ts"]

   The IDE extension and the desktop app share this configuration (Settings > MCP servers).
2. Optional: copy agents/*.toml into ~/.codex/agents/ (or a project's .codex/agents/) and ask Codex to run each ready Beawers task with the matching beawers-<role> agent.
3. Same rules everywhere: claim a task, do every step, submit. The owner decides at the gates.
