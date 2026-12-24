# Beawers 2.0 — Phase 1 Foundation + Phase 2 Creative

A local agency runtime (`beawersd`) with a SQLite store, a contract-checked agent registry, a durable
parallel scheduler with write-scope leases, independent checker reviews, owner gates, a model router,
and a thin MCP adapter for Claude Desktop. Built from the *Beawers 2.0 technical architecture specification*.

`new-site` (version 0.7) runs through the approved homepage. Pictures first, code once:

1. **Intake.** The project is not created until the owner has said what the business does, who the site is for and the main goal.
2. **Discovery.** Brief → market, search, technical and competitor research in parallel → reviews → synthesis with 2 to 4 strategic options.
3. **Gate 1.** The owner picks a direction.
4. **References and logo sheet.** The Design Researcher scrolls at least 5 recent live sites and lists what is overused and what is fresh. 6 to 9 logo concepts in ONE picture, numbered by Beawers. **Gate 2:** the owner says a number, or asks for another round (3 rounds at most).
5. The chosen logo is redrawn as a clean vector. Meanwhile the **SEO Strategist** decides what the page must be found for and what it must cover, and the **AEO/GEO Specialist** writes the facts and short answers that search engines and AI assistants can quote, each with its source. The copy is written from both, then humanised.
6. **Section plan.** The Experience Planner studies more live sites for this kind of concept and plans three routes section by section: layouts that never repeat side by side, what moves, and whether 3D helps.
7. **Three home sections**, one per route, as pictures, desktop and phone, with the real logo and text. **Gate 3:** the owner picks one and sees its page order, motion and 3D. The other two are dropped; no page exists yet.
8. **The full page** for that one concept: a picture per section and the frames of each motion. **Gate 4:** the owner approves, or names the sections to redo. Only those are redone.
9. **Design lock.** The exact colours, fonts and spacing are read from the approved pictures.
10. **One build.** The page is built once, opened in a browser, and measured against the lock and the motion plan. Then Visual QA and the Design Critic review it (88 to pass).
11. **Search setup.** The Technical SEO specialist gives the title, description, structured data and small invisible fixes. Beawers puts them into the approved page and refuses anything that changes its words or look. SEO QA checks the measured result.
12. **Gate 5** shows the built page, also while it is scrolled, beside the approved pictures, with what is still open before launch. The version to publish is `seo/page/index.html`, with `robots.txt` and a sitemap when the web address is known.

**No loops.** Work that fails a review gets ONE targeted fix: one step, only what the findings name (`maxFixes` in `company/scheduler.json`).
If it fails again, nothing is made again by itself. `beawers_version_pack` shows the owner the best version and what is still wrong, and the owner
accepts it, asks for one more fix, or stops (`beawers_record_version_decision`). Problems Beawers can measure for free (broken layout, missing
pictures, wrong fonts or colours) go back to the same agent in the same sitting, before a review is spent on them. After a crash or a question, finished steps are kept.

**No image tool needed.** Every agent can draw logo sheets, section designs, motion frames and illustrations in code with `beawers_draw_picture` (HTML, SVG, canvas or Three.js). Beawers takes the picture in a browser and refuses blank, broken or overflowing drawings. The code of approved drawings goes to the builder, so the page is not started from nothing. An image tool such as Magnific is used for photos and textures when there is one.

**Photos: the owner decides per project** (`photoSource` in the intake). `auto`: the owner's photos (`beawers_add_photos`), then the agent's image tool, then open-licence photos, then drawings. `own`: only the owner's photos and drawings. `open-licence`: the owner's and free stock photos, nothing AI-made. `drawn`: no photos. The server enforces it.

**Motion is tested.** On desktop and phone the page is scrolled with a mouse wheel. It goes back to the builder when the approved motion is missing, scrolling cannot reach the end, something keeps moving or text is missing with reduced motion, the page breaks without 3D, or it loads more than 12 MB. Beawers cannot measure smoothness on a real phone; try it on one before launch.

**Search is measured.** For free, on every built page, Beawers reads what a search engine can read: title, description, language, canonical address, indexing rules, sharing tags, one h1, the main phrase, picture alt text, structured data that matches the visible page, and leftover placeholders. Each finding goes to the employee who can fix it. Nobody can promise a ranking or a mention by an AI assistant.

**Search evidence.** The search roles must save the searches they really ran (`beawers_save_search`). Beawers refuses a search volume that no saved data tool gave. A search data tool such as Ahrefs, OpenSEO or LLM Pulse is used when the agent has one; web search is enough without.

**The AI-look check.** The Design Critic uses the `design-v3` scorecard, with a list of signs that a design was made by AI. Three or more on one page fail it. The server counts the ones it can (small capital labels, 01/02/03 numbering, equal card rows, one coloured word in the headline, repeated section layouts).

**Separate design reviewer.** The session that built a page cannot claim its reviews (`designReviewNeedsSeparateSession`). Session names are reported by the agent, so this is a rule the agent has to follow honestly, not a proof.

**Who checks what.** Agents judge every check. The server only measures, and enforces the hard rules: the answer's format, each role's write folders, budgets, the gate rules, and the score arithmetic.
- The server measures the checklist facts, renders the page and produces a render report.
- **Visual QA** (an agent) looks at the screenshots and the report, and decides whether a page is broken.
- The **Design Critic** scores the page on the scorecard.
- **Checker roles** decide the pass/fail checklist for documents.
- The **QA Lead** checks the brief and the synthesis before they reach the owner at a gate.

Any role can pause with a question for the owner (`needsOwnerInput`). `beawers_answer_question` sends the owner's reply into the role's next attempt.

## Run it

Needs Node 24 or later (uses the built-in `node:sqlite` and native TypeScript type stripping; no build step).

```bash
npm install
npm test                 # unit, workflow, workers, step resume, agent mode, design flow, fix limits, SIGKILL recovery, MCP
npx playwright install chromium   # once: the browser used for page renders
npm run daemon           # start beawersd in the foreground
```

In another terminal:

```bash
node bin/beawers.ts create "Acme Bakery" --description "Neighbourhood bakery taking cake orders"
node bin/beawers.ts start acme-bakery          # prints a runId
node bin/beawers.ts wait <runId>               # returns when Gate 1 is waiting
node bin/beawers.ts events --project acme-bakery
node bin/beawers.ts gate acme-bakery 1 approve
```

### Connect Claude Desktop

Add this to `~/Library/Application Support/Claude/claude_desktop_config.json` under `mcpServers`.
It sits beside the Clawders 1.3.5 extension, under a separate server name.

```json
"beawers": {
  "command": "node",
  "args": ["/Users/apple/Documents/clude/beawers/bin/beawers-mcp.ts"]
}
```

The adapter starts `beawersd` on first use and the daemon keeps running when Claude Desktop closes.

## Where things live

| What | Path |
|---|---|
| Runtime home (DB, logs, socket, lock, backups) | `~/.beawers/` (override `BEAWERS_HOME`) |
| SQLite database (WAL, single writer) | `~/.beawers/database/beawers.sqlite` |
| Event log (daily JSONL) | `~/.beawers/logs/events-YYYY-MM-DD.jsonl` |
| Socket | `~/.beawers/run/beawersd.sock` (mode 0600); named pipe on Windows |
| Agent contracts, workflows, `scheduler.json`, `models.json` | `company/` in this repo (override `BEAWERS_COMPANY`) |
| 2.0 project workspaces | `~/Beawers/projects/<slug>/` (override `BEAWERS_PROJECTS`) |

**Name and folders:** the product was renamed from Clawders to Beawers on 2026-12-17. The previous
version, Clawders 1.3.5, keeps its projects in `~/Clawders/projects/`; Beawers writes only to
`~/Beawers/projects/`, so nothing in the 1.3.5 folders is touched. Contracts live in the repo so they are reviewed in git.

## Code map

| Spec section | Code |
|---|---|
| SQLite schema | `src/store/001_spec_schema.sql` (verbatim), `002_runtime_extensions.sql` (task kind, attempt, feedback) |
| AgentContract + registry validator | `src/registry/contract.ts`, `registry.ts`, `company/agents/*.yaml` |
| Pass/fail checklists (deterministic items) | `src/registry/checks.ts`; reviewer items go to the checker role |
| Output schemas, evidence classes | `src/registry/schemas.ts` |
| Workflow graphs, engine boundary | `src/engine/types.ts`, `dag.ts` (custom typed DAG), `templates.ts`, `company/workflows/new-site.ts` |
| Scheduler: promote → admit → lease → run → validate → route | `src/scheduler/scheduler.ts` |
| Write guard, artifact registry, checksums, project.json | `src/workspace.ts` |
| Context packs, independent reviews | `src/workers/executor.ts` |
| Model router, providers, cost ledger | `src/models/router.ts`, `providers/replay.ts`, `providers/anthropic.ts` |
| JSON-RPC over the socket | `src/ipc/server.ts`, `client.ts` |
| MCP adapter | `src/mcp/adapter.ts` |
| Render service and deterministic design checks | `src/render/render.ts` (Playwright + axe-core) |
| Search checks, search setup, search data sources | `src/search/check.ts`, `page.ts`, `sources.ts` |
| Design scorecard | `company/rubrics/design-v1.json`; the engine computes the weighted total in `src/workers/executor.ts` |
| Reference library | `company/references.json` |
| Intake questions, gate packs with options | `src/runtime.ts` (`INTAKE_QUESTIONS`, `gatePack`) |

## Employees, handbooks and workers

Beawers is a digital organisation of 22 employees. Each one has a handbook in `company/handbooks/<id>.yaml`:
a job summary and the steps it follows, in order, with one output per step (the Brand Identity Designer follows the
10-step professional logo process). A workflow node can pick the steps that belong to its stage
(`steps: [...]` in `company/workflows/new-site.ts`); an employee checking someone else's work follows the
4-step review routine (read the work, check each item, write findings, verdict).

**Who does the work: your own agent.** Beawers is an MCP office. Your agent (Claude Desktop first; Claude Code, Codex and
ChatGPT through the same MCP) works as the employees, in its own interface and with its own tools. The backend never runs a
model. The loop an agent follows:

1. `beawers_claim_task` hands it the next ready task: the employee, the brief and how to work. It reports the tools it really
   has (for example an image MCP such as Magnific) and a session name.
2. `beawers_clock_in`, then `beawers_next_step` and `beawers_submit_step` for every handbook step, using its own tools and the
   Beawers design tools. The runtime saves each step and **refuses a step whose evidence is missing**: page captures from the
   employee's assigned reference galleries (or the owner's links), a saved logo, an image or, when the agent reported a media
   tool, an asset generated with it.
3. `beawers_submit_task` hands in the final answer, only after every step is done. It is validated against the role's schema
   as before, then a checker's task is queued.

Tasks stay `ready` until claimed, so a restart never starts work or spends anything. A claimed task whose agent is silent for
45 minutes goes back to the queue (`agentIdleMinutes` in `scheduler.json`), and `beawers_release_task` gives one back.

**Independent review by session.** Every claim records its session. A review claimed under a different session than the work
is independent. Claude Desktop shares one session across chats unless the agent passes its own name, so a Desktop-only run
records its reviews as not independent and the gate says so. For an independent review use a new session name, a separate
chat or a Claude Code subagent.

**Test mode (off by default).** `node bin/beawers.ts models use workers` makes the backend start a Claude Code session per
task (`claude -p`) with the same office tools. It spends the owner's Claude plan, so it is only for testing the workflow.
Switch back with `models use agent`.

## Design tools

Employees get only the tools their contract grants (`allowedTools` in `company/agents/<id>.yaml`). Tools run in
the runtime, save into the project and record every file in the `asset` table with its source and licence.

| Tool | Who | What it does |
| --- | --- | --- |
| `beawers_study_site` | Design Researcher, Experience Planner | Scrolls a live site on desktop and phone: contact sheets, plus measured motion, 3D, libraries and fonts. |
| `beawers_draw_picture` | Brand, UI/UX, Visual | Saves a drawing made in code as a picture, and keeps its source for small edits. |
| `beawers_capture_page` | Design Researcher, Brand, Visual, UI/UX | Screenshots a public page at desktop and mobile size (fold and full). Reference only. Private and local addresses are refused. |
| `beawers_find_image`, `beawers_save_image` | Visual Designer, UI/UX | Searches Openverse (no key) and Unsplash (free key); saves the pick as WebP and JPG at 2400, 1200 and 640 px, and writes the credit to `assets/CREDITS.md`. |
| `beawers_save_image_url` | Brand, Visual | Saves an image or video that one of the owner's own media MCP tools generated. |
| `beawers_save_search` | Keyword Researcher, SEO Strategist, AEO/GEO Specialist | Keeps the results of a search the agent ran with its own tools, with country, source and date. The runtime cannot see the search itself, so the reviewer checks it. |
| `beawers_save_logo` | Brand Identity Designer | Cleans the drawn SVG (SVGO), exports PNG sizes, a favicon, PDF, and light, dark, favicon and black-and-white previews to check. EPS is added when Inkscape is installed. |

**The owner's own media tools come first.** For employees allowed to use media, the runtime asks Claude Code which
MCP servers are connected (`claude mcp list`) and lets that employee use the ones that make images, video or audio
(Magnific, Flux, ComfyUI, Runway and similar). Free sources are the fallback. Set `BEAWERS_MEDIA_SERVERS=name1,name2`
to choose them by hand. Add a free Unsplash key to search Unsplash too:
`security add-generic-password -a "$USER" -s beawers-unsplash -w` (or set `BEAWERS_UNSPLASH_KEY`).

## Live office

`beawersd` serves a live office page on `http://127.0.0.1:4747` (next free port if taken), protected by a secret
token. Get the link with `node bin/beawers.ts office` or the `beawers_open_office` tool. Each employee is a pixel
character at a desk in its department's room; it types, reads, draws, builds or reviews according to the step it is
on, shows `!` when it needs your answer, and the gate room lights up when a decision waits for you. Hover for the
current step, click for that task's step outputs. The page only reads the event log; nothing leaves the Mac.

![Live office](docs/live-office.png)

## Model providers

### Background agents through the API (optional, later)

1. Create an API key at https://platform.claude.com (Settings → API keys).
2. Store it in the macOS Keychain. This prompts for the key and echoes nothing:
   ```bash
   security add-generic-password -a "$USER" -s beawers-anthropic -w
   ```
3. Start (or restart) the daemon: `npm run daemon`
4. Switch every role to Claude (refused if no key is found):
   ```bash
   node bin/beawers.ts models use claude
   ```
   `node bin/beawers.ts models` shows the current routing; `models use chat` switches back.

Claude runs as `claude-opus-5-5` (effort `high`, server-side refusal fallback). Roles whose contract grants
`web_search` or `web_fetch` get Anthropic's server-side web tools, and every search is logged in `tool_call`
and priced in the cost ledger ($10 per 1,000 searches plus tokens). Not yet run against the live API.

Set a default budget for new projects with `defaultProjectBudgetUsd` in `company/scheduler.json`
(80% of budget emits a warning, 100% pauses new model tasks until `beawers_set_budget`).

## Notes on version 0.7

* Projects started with 0.6 or earlier keep their stages (no search plan, answer sheet or search setup), but built pages get the free search check.
* Projects started with 0.5 keep their stages (no section plan or motion test), but can draw pictures without an image tool.
* Projects started before 0.5 keep their old stages (idea boards, three coded concepts), with the new limits on fixes.
* Pictures from an image tool are saved with `beawers_save_image_url` (a web address, a file path on this computer, or a data URL).
* Humaniser: our own 100-point score (50 measured by the runtime, 50 judged by the UX Writer), pass at 70. It is not an AI-detector result.
* Agent packs: `node bin/beawers.ts agents-pack` writes `integrations/claude-code` (subagents and `/beawers-run`) and `integrations/codex` (untested).
# Beawers
