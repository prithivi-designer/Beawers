# Beawers in Claude Code

claude mcp add beawers -- node /Users/apple/Documents/clude/clawders/bin/beawers-mcp.ts
node bin/beawers.ts agents-pack     # regenerates these files from the handbooks
cp agents/*.md ~/.claude/agents/ && cp commands/beawers-run.md ~/.claude/commands/

Then run /beawers-run <project>. It starts the employees as parallel subagents, each with its own session name so reviews stay independent, and stops at every gate for the owner. Not yet run end to end with a real model.
