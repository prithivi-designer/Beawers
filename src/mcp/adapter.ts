import { fitImages } from "./images.ts";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolvePaths } from "../paths.ts";
import { RuntimeClient } from "../ipc/client.ts";
import { RUNTIME_VERSION } from "../version.ts";

const SAVE_SEARCH = "Save the results of a search you ran with your own tools (web search, Ahrefs, Search Console and so on): the phrase, the country, where you searched and what came up. The search roles need this as proof. Never save a search you did not run or a volume you did not see.";
const SEARCH_SHAPE = {
  phrase: z.string().min(2), country: z.string().min(2).describe("Where the searcher is, e.g. India"), source: z.string().min(2).describe("The search engine or data tool you used"),
  results: z.array(z.object({ title: z.string(), url: z.string() })).max(20).optional().describe("The top results in order, at least 3"),
  questions: z.array(z.string()).max(20).optional().describe("Questions shown with the results"),
  volume: z.number().nonnegative().optional().describe("Monthly searches, only when a data tool gave it"), difficulty: z.number().optional(), note: z.string().optional(),
};
const URL_IN = { url: z.string(), name: z.string().optional().describe("Short name for the folder") };
const STUDY = "Open a live website, scroll it like a visitor on desktop and phone, and see it from top to bottom: contact sheets plus what was measured (motion while scrolling, 3D, video, libraries, fonts). Reference only.";
const DRAW = [
  "Draw a picture in code and save it to the project: a logo sheet, a section design, motion frames, an illustration or a texture. Needs no image tool. Send one complete HTML document (HTML and CSS, SVG, canvas or Three.js) that fills the chosen size; Beawers opens it in a browser, takes the picture and shows it to you.",
  "It may load Google Fonts, libraries with a fixed version from cdnjs, jsDelivr or unpkg, and this project's saved pictures by path (assets/..., brand/..., design/pictures/...). If drawing takes time, set window.drawn to a promise that resolves when it is ready.",
  "Keep it short. To change a drawing, pass its source path in from with small edits instead of sending it again.",
].join(" ");
const DRAW_IN = {
  name: z.string(), size: z.enum(["sheet", "desktop", "phone", "strip", "square"]).describe("sheet 1500x1000, desktop 1440x900, phone 390x844, strip 1800x700 (motion frames side by side), square 1200x1200"),
  html: z.string().optional().describe("The complete drawing"), from: z.string().optional().describe("Source path of an earlier drawing to change"),
  edits: z.array(z.object({ find: z.string().min(1), replace: z.string() })).optional().describe("With from: exact text that occurs once, and what replaces it"),
  alsoPhone: z.boolean().optional().describe("Also save it at phone size, from the same code with your media queries"),
};

/**
 * Thin MCP adapter: holds no workflow state, forwards each tool call to beawersd over the local socket,
 * starting the daemon on first use. If Claude Desktop closes, the runtime keeps working.
 */
/** Office mode: a worker session for one task gets only the step tools, bound to that task. */
async function runOfficeAdapter(taskId: string) {
  const client = await RuntimeClient.connect(resolvePaths());
  const server = new McpServer({ name: "beawers-office", version: RUNTIME_VERSION }, {
    instructions: "Beawers office. Clock in, then work your handbook one step at a time: beawers_next_step, do the step, beawers_submit_step. When every step is done, give your final answer.",
  });
  const tool = (name: string, description: string, shape: z.ZodRawShape, method: string) => {
    server.registerTool(name, { description, inputSchema: shape }, async (args: any) => {
      try {
        return { content: [{ type: "text" as const, text: JSON.stringify(await client.call(method, { taskId, ...args }), null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: String((e as Error).message ?? e) }] };
      }
    });
  };
  tool("beawers_clock_in", "Start work: your badge, the company rules, your handbook steps and any steps already finished.", {}, "office.clockIn");
  tool("beawers_next_step", "The next step of your handbook to do now, or a note that all steps are done.", {}, "office.nextStep");
  tool("beawers_submit_step", "Hand in what you produced for the current step. Steps go in order.", { stepId: z.string(), output: z.string().describe("Your full output for this step") }, "office.submitStep");
  // Design tools, only those this employee's contract grants.
  const allowed: string[] = await client.call("office.tools", { taskId });
  if (allowed.includes("capture_page")) tool("beawers_capture_page", "Screenshot a public web page at desktop and mobile size into the project (reference only). Returns the screenshot paths to open with Read.",
    { url: z.string(), name: z.string().optional().describe("Short name for the capture folder") }, "office.capturePage");
  if (allowed.includes("find_image")) tool("beawers_find_image", "Search free, open-licence images (Openverse; Unsplash too when a key is set). Returns candidates with licence and credit.",
    { query: z.string(), count: z.number().int().min(1).max(20).optional(), orientation: z.enum(["landscape", "portrait", "square"]).optional() }, "office.findImages");
  if (allowed.includes("save_image")) tool("beawers_save_image", "Download one image found with beawers_find_image into the project's assets, resized and compressed, with its licence and credit recorded.",
    { source: z.enum(["openverse", "unsplash"]), id: z.string(), name: z.string().describe("File name, e.g. hero-cake") }, "office.saveImage");
  if (allowed.includes("save_image_url")) tool("beawers_save_image_url", "Save an image or video that one of your media tools generated (by its URL) into the project's assets, recorded as generated.",
    { url: z.string(), name: z.string(), generator: z.string().describe("The tool that made it"), license: z.string().optional() }, "office.saveImageUrl");
  if (allowed.includes("study_site")) tool("beawers_study_site", STUDY + " Open the pictures with Read.", URL_IN, "office.studySite");
  if (allowed.includes("draw_picture")) tool("beawers_draw_picture", DRAW + " Open the picture with Read.", DRAW_IN, "office.drawPicture");
  if (allowed.includes("save_logo")) tool("beawers_save_logo", "Save a logo drawn as one SVG document. The runtime cleans it and exports PNG sizes, a favicon, PDF, and light, dark, favicon and black-and-white previews to check with Read.",
    { name: z.string().describe("Route or concept name"), svg: z.string().describe("The complete <svg> document"), variant: z.string().optional().describe("primary, horizontal, symbol, ...") }, "office.saveLogo");
  if (allowed.includes("save_search")) tool("beawers_save_search", SAVE_SEARCH, SEARCH_SHAPE, "office.saveSearch");
  await server.connect(new StdioServerTransport());
}

export async function runAdapter() {
  if (process.env.BEAWERS_TASK_ID) return runOfficeAdapter(process.env.BEAWERS_TASK_ID);
  const paths = resolvePaths();
  let client: RuntimeClient | null = null;
  const rpc = async (method: string, params: unknown) => {
    if (!client) {
      client = await RuntimeClient.connect(paths, { autostart: true });
      client.onClose = () => { client = null; };
    }
    return client.call(method, params);
  };

  const server = new McpServer({ name: "beawers", version: RUNTIME_VERSION }, {
    instructions: [
      "Beawers is a digital organisation of specialist employees. YOU are the agent that does their work, in your own interface and with your own tools. Beawers keeps the project state, hands out tasks one step at a time, saves files, checks evidence and holds the gates. It never runs a model itself.",
      "1. Ask first. Before creating a project, ask the owner for what they have not told you: what the business does, who the site is for, the main goal, plus (optional) existing site, competitors, must-haves, brand assets, deadline, web address, the countries or towns they serve, the business facts customers look for (address, phone, hours, prices) and their public profiles. Use their words only; never invent intake answers. Save reference sites they give with beawers_add_references, and their own photos with beawers_add_photos.",
      "2. Work as employees. beawers_start_workflow (new-site), then loop: beawers_claim_task (list the tools you really have, such as an image MCP) → beawers_clock_in → beawers_next_step / beawers_submit_step for every step, using your own tools and the Beawers design tools → beawers_submit_task with the final answer. The runtime refuses a step whose evidence is missing, so do the real work: capture the reference pages, study live sites, make the pictures, run the searches, save logos as SVG.",
      "3. Reviews. When you claim a review you are the checker, not the author: judge, never rewrite. You cannot review a page you built: use a separate subagent or chat with its own session name. Other reviews of your own work are recorded as not independent.",
      "4. Decide. When the workflow waits at a gate, call beawers_gate_pack, show the owner the work, the images and the screenshots, and offer the choices as 2 to 4 options with the recommended one marked and a one-line trade-off each, plus 'request changes' and 'stop'. Record only what the owner picks, with beawers_record_gate_decision (pass choice). If a role needs the owner's answer, ask them and pass it with beawers_answer_question.",
      "5. Pictures first, code once. Logo concepts, home section concepts and page sections are pictures the owner looks at. Draw them with beawers_draw_picture, which works without any image tool; if you have an image tool (such as Magnific), use it for photos and textures and save those with beawers_save_image_url. Never describe a design in words instead of showing it, and build no page before the owner has approved its pictures. Follow the project's photo setting, and never pass off a made picture as a real product, place or person. Every design must be unique and never follow a generic UI style.",
      "6. Protect the owner's plan. Failed work gets ONE targeted fix: change only what the findings name. If it fails again, stop, call beawers_version_pack, show the owner the best version and let them decide. Never retry on your own.",
      "References: each design brief lists the owner's links and the Beawers reference library; the library is the default. Do not ask the owner where references should come from, and do not list the library's galleries back to them.",
    ].join("\n"),
  });

  const tool = (name: string, description: string, shape: z.ZodRawShape, method: string, map: (a: any) => unknown = (a) => a) => {
    server.registerTool(name, { description, inputSchema: shape }, async (args: any) => {
      try {
        const res: any = await rpc(method, map(args));
        // Screenshots travel as image content so Claude can see the rendered page.
        const wanted: string[] = [
          ...(Array.isArray(res?.images) ? res.images : []),
          ...(Array.isArray(res?.screenshots) ? res.screenshots.filter((f: string) => /fold\.jpg$/.test(f)) : []), // page captures: the above-the-fold views
          ...(Array.isArray(res?.previews) ? res.previews : []),                                                   // logo previews to check
        ];
        // A gate pack labels every picture; each is sent right after its label so the agent can show it beside its option.
        if (Array.isArray(res?.visuals) && res.visuals.length) {
          const content: any[] = [{ type: "text" as const, text: JSON.stringify({ ...res, visuals: res.visuals.map((v: any) => ({ label: v.label, group: v.group, optionId: v.optionId, file: String(v.file).split("/").slice(-3).join("/") })), images: undefined }, null, 2) + "\n\nShow the owner EVERY picture below next to its option (images follow, each after its label). Do not ask them to choose from words alone." }];
          const shown = res.visuals.filter((v: any) => fs.existsSync(v.file)).slice(0, 24);
          const sent = await fitImages(shown.map((v: any) => v.file));
          for (const [i, v] of shown.entries()) content.push({ type: "text" as const, text: `▶ ${v.label}` }, sent[i]);
          return { content };
        }
        const images = wanted.filter((f) => typeof f === "string" && fs.existsSync(f)).slice(0, 20);
        if (images.length && Array.isArray(res?.images)) res.images = images.map((f) => f.split("/").slice(-3).join("/"));
        return { content: [
          { type: "text" as const, text: JSON.stringify(res, null, 2) },
          ...await fitImages(images),
        ] };
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: String((e as Error).message ?? e) }] };
      }
    });
  };

  const project = z.string().describe("Project slug or id");
  // 1.3.5-compatible names
  const intake = z.object({
    business: z.string().optional().describe("What the business does or sells"),
    audience: z.string().optional().describe("Who the site is for"),
    goal: z.string().optional().describe("What the site should achieve first"),
    existingSite: z.string().optional(), competitors: z.string().optional(), mustHave: z.string().optional(),
    photoSource: z.enum(["auto", "own", "open-licence", "drawn"]).optional().describe("Which photos the site may use: auto (own, then AI-made or free stock), own (only the owner's), open-licence (own and free stock, nothing AI-made), drawn (no photos)"),
    brandAssets: z.string().optional(), deadline: z.string().optional(),
    domain: z.string().optional().describe("The site's web address, if the owner has or wants one"), countries: z.string().optional().describe("Countries or towns the customers are in"),
    businessFacts: z.string().optional().describe("Name as registered, address, phone, opening hours, prices, years in business: exactly as the owner says them"), profiles: z.string().optional().describe("Links to their Google Business Profile, social pages and listings"),
  }).describe("The owner's own answers. Never fill these in yourself; ask the owner.");
  tool("beawers_create_project", "Create a project. Needs the owner's intake answers (business, audience, goal); if any are missing it returns the questions to ask instead of creating.",
    { name: z.string(), description: z.string().optional(), budgetUsd: z.number().optional().describe("Project model budget in USD; 80% warns, 100% pauses model tasks"), intake: intake.optional() }, "project.create");
  tool("beawers_update_intake", "Add or correct the owner's intake answers for a project.", { project, intake }, "project.updateIntake");
  tool("beawers_add_references", "Save reference sites the owner gave for a project. The design roles study these before the Beawers library.",
    { project, references: z.array(z.object({ url: z.string(), note: z.string().optional().describe("What the owner likes about it, in their words") })).min(1) }, "project.addReferences");
  tool("beawers_add_photos", "Save the OWNER's own photos (products, place, people) in a project. The design roles use them before any other picture.",
    { project, photos: z.array(z.object({ path: z.string().describe("Full path of the photo on this computer, or its web address"), note: z.string().optional().describe("What it shows, in the owner's words") })).min(1).max(40) }, "project.addPhotos");
  tool("beawers_version_pack", "Work that failed its review twice and now waits for the owner: the best version with its pictures, its score and what is still wrong.", { project, taskId: z.string().optional() }, "version.pack");
  tool("beawers_record_version_decision", "Record the OWNER's decision on work from beawers_version_pack: accept it as it is, one more targeted fix, or stop. Only call when the owner explicitly decided.",
    { taskId: z.string(), decision: z.enum(["accept", "fix", "stop"]), version: z.number().int().optional().describe("Accept this version instead of the best one"), guidance: z.string().optional().describe("For a fix: what the owner wants changed, in their words") }, "version.decide");
  tool("beawers_gate_pack", "Everything the owner needs to decide the open gate: the work presented, review scores, screenshots, and the options with one recommended.", { project, runId: z.string().optional() }, "gate.pack");
  tool("beawers_open_questions", "Questions a role is waiting on the owner to answer.", { project: project.optional() }, "questions.open");
  tool("beawers_answer_question", "Pass the OWNER's answers to a role that paused with questions. Only the owner's own words.", { taskId: z.string(), answers: z.string() }, "task.answer");
  tool("beawers_list_projects", "List projects known to the 2.0 runtime.", {}, "project.list");
  tool("beawers_get_project_state", "Project state: workflow runs, node status, gates, cost.", { project }, "project.state");
  tool("beawers_record_gate_decision", "Record the OWNER's gate decision. Only call when the owner explicitly decided in this conversation.",
    { project, gate: z.number().int().min(1).max(9), decision: z.enum(["approve", "request_changes", "stop"]), choice: z.string().optional().describe("The option id the owner picked (from beawers_gate_pack)"), choices: z.record(z.string(), z.string()).optional().describe("The owner's pick by group, as beawers_gate_pack lists them, e.g. { logo: \"4\" } or { home: <id> }"), feedback: z.string().optional(), reopen: z.array(z.string()).optional().describe("Node ids to reopen with request_changes; leave out to change what the gate shows"),
      sections: z.array(z.string()).optional().describe("Page design gate: only these sections are redone"), extraRound: z.boolean().optional().describe("Only when the round limit is reached and the owner clearly asked for one more round") }, "gate.decide");
  tool("beawers_save_artifact", "Save an artifact manually as a role, through the write guard (the path must be inside that role's write scope).",
    { project, role: z.string(), path: z.string(), content: z.string() }, "artifact.save");
  tool("beawers_read_artifact", "Read an artifact (latest version unless one is given), with its checksum and independent reviews.", { project, path: z.string(), version: z.number().int().optional() }, "artifact.read");
  tool("beawers_list_artifacts", "List artifacts with latest version, status and independent review score.", { project }, "artifact.list");
  tool("beawers_list_handoffs", "List handoffs between roles (generated automatically at task completion).", { project }, "handoff.list");
  // New in 2.0
  tool("beawers_start_workflow", "Start a workflow template for a project (new-site: brief through the approved homepage).", { project, template: z.string().default("new-site") }, "workflow.start");
  tool("beawers_workflow_status", "Status of a workflow run, its tasks, any escalations and the gate it waits at.", { runId: z.string() }, "workflow.status");
  tool("beawers_list_tasks", "List tasks for a run or project.", { runId: z.string().optional(), project: project.optional() }, "task.list");
  tool("beawers_retry_task", "Give a task that failed or crashed another attempt, only when the OWNER asks. For work that failed its reviews use beawers_version_pack instead.", { taskId: z.string(), guidance: z.string().optional() }, "task.retry");
  tool("beawers_cancel_workflow", "Cancel a workflow run. Artifacts are kept.", { runId: z.string() }, "workflow.cancel");
  tool("beawers_cost_report", "Spend by department and class, budget, and retries as a share of spend.", { project }, "cost.report");
  tool("beawers_events", "Events since a sequence number (progress, reviews, gates, escalations). Pass the last seq you saw.", { sinceSeq: z.number().int().default(0), project: project.optional() }, "events.since");
  tool("beawers_list_agents", "The agent registry: roles, versions, checkers, write scopes.", {}, "agents.list");
  // The session id tells the runtime who did the work, so it can tell whether a review is independent.
  // One Claude Desktop app shares one adapter process, so every chat gets the same id unless the agent passes its own.
  const SESSION = process.env.BEAWERS_SESSION ?? `agent-${randomUUID().slice(0, 8)}`;
  const taskId = z.string().describe("The taskId returned by beawers_claim_task");
  tool("beawers_claim_task", "Claim the next task for you to work as one employee of the agency. Returns the employee, the brief and how to work. Report the tools you have so the agency knows whether to expect media-tool work. Call again for the next task.",
    { project: project.optional(), role: z.string().optional().describe("Claim only this employee's tasks, e.g. a reviewer role"), kind: z.enum(["work", "review"]).optional(),
      tools: z.array(z.string()).optional().describe("Names of the MCP servers or tools you have (for example Magnific, WebSearch). List what you really have."),
      session: z.string().optional().describe("A name for this chat or subagent. Reviews are independent only when claimed under a different session than the work."),
      independentOnly: z.boolean().optional().describe("Skip reviews of work you did in this session") },
    "office.claim", (a) => ({ ...a, session: a.session ?? SESSION }));
  tool("beawers_release_task", "Give a claimed task back to the queue if you cannot finish it.", { taskId, reason: z.string().optional() }, "office.release");
  tool("beawers_clock_in", "Start work on a claimed task: your badge, the company rules, your steps, and the evidence some steps need.", { taskId }, "office.clockIn");
  tool("beawers_next_step", "The next step to do now on the claimed task, or a note that every step is done.", { taskId }, "office.nextStep");
  tool("beawers_submit_step", "Hand in what you produced for the current step. Steps go in order, and the runtime refuses a step whose evidence is missing.", { taskId, stepId: z.string(), output: z.string().describe("Your full output for this step") }, "office.submitStep");
  tool("beawers_submit_task", "Hand in the final answer once every step is done: one JSON object exactly as the brief's schema asks (or needsOwnerInput). Use the requestId from beawers_claim_task, or the new one if the runtime asks for a fix.",
    { requestId: z.string(), output: z.string().describe("The JSON object, as text") }, "desk.submit");
  // Design tools: the runtime does the file and network work and records proof it happened.
  tool("beawers_capture_page", "Screenshot a public web page at desktop and mobile size into the project (reference only). Open the screenshots with your own image viewing to study them. Counts as reference evidence when the page is from your assigned galleries.",
    { taskId, url: z.string(), name: z.string().optional() }, "office.capturePage");
  tool("beawers_find_image", "Search free open-licence images (Openverse; Unsplash too when a key is set).", { taskId, query: z.string(), count: z.number().int().min(1).max(20).optional(), orientation: z.enum(["landscape", "portrait", "square"]).optional() }, "office.findImages");
  tool("beawers_save_image", "Download one image found with beawers_find_image into the project's assets, resized, with its licence and credit recorded.", { taskId, source: z.enum(["openverse", "unsplash"]), id: z.string(), name: z.string() }, "office.saveImage");
  tool("beawers_save_image_url", "Save a picture or video that YOUR image tool generated into the project. Record the tool and the prompt you used. Use the path it returns in your answer.",
    { taskId, url: z.string().describe("The picture's web address; or, for a picture you generated on this computer, its full file path or a data:image/... URL"), name: z.string(), generator: z.string().describe("The image tool that made it, e.g. Magnific"), prompt: z.string().optional(), license: z.string().optional() }, "office.saveImageUrl");
  tool("beawers_study_site", STUDY, { taskId, ...URL_IN }, "office.studySite");
  tool("beawers_draw_picture", DRAW, { taskId, ...DRAW_IN }, "office.drawPicture");
  tool("beawers_save_logo", "Save a logo you drew as one SVG document. The runtime cleans it and exports PNG sizes, a favicon, PDF and light, dark, favicon and black-and-white previews to check.",
    { taskId, name: z.string(), svg: z.string(), variant: z.string().optional() }, "office.saveLogo");
  tool("beawers_save_search", SAVE_SEARCH, { taskId, ...SEARCH_SHAPE }, "office.saveSearch");
  tool("beawers_models", "Which provider each model class uses (replay or Claude) and whether an API key is found.", {}, "models.describe");
  tool("beawers_open_office", "The link to the live office page, where the owner watches every employee work. Give the owner the link.", {}, "office.url");
  tool("beawers_set_budget", "Set or raise a project's budget (only when the owner asks).", { project, budgetUsd: z.number() }, "project.setBudget");

  await server.connect(new StdioServerTransport());
}
