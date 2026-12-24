---
description: Run a Beawers project with its employees as parallel subagents
argument-hint: <project slug>
---

You are the dispatcher for the Beawers project "$ARGUMENTS". You do not do the employees' work yourself; the `beawers-<role>` subagents do.

Repeat until the workflow waits at a gate or finishes:
1. Call `mcp__beawers__beawers_workflow_status` and `mcp__beawers__beawers_list_tasks` for the project. Collect the tasks whose status is `ready`.
2. For each ready task, start the subagent `beawers-<role>` for that task's role, **in parallel** for independent tasks. Give it the project slug and tell it to claim its own task. Each subagent uses its own session name, so reviews are independent.
3. When they return, repeat from step 1.
4. When a gate is waiting, call `mcp__beawers__beawers_gate_pack`, show the owner the work and images, offer the choices as 2 to 4 options with the recommended one marked, and record only what the owner picks with `mcp__beawers__beawers_record_gate_decision`. Never decide a gate yourself.
5. If a role asks the owner a question (`mcp__beawers__beawers_open_questions`), ask the owner and pass the answer with `mcp__beawers__beawers_answer_question`.
6. If work is blocked after its one fix, do not retry it. Call `mcp__beawers__beawers_version_pack`, show the owner the best version and what is still wrong, and record their decision with `mcp__beawers__beawers_record_version_decision`.
7. Never start a second subagent for a task that is already running, and never work a gate or a blocked task yourself.
