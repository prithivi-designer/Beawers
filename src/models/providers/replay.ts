import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Resvg } from "@resvg/resvg-js";
import type { CompletionRequest, CompletionResult, ModelClass, ModelProvider } from "../types.ts";

export interface ReplayConfig {
  id?: string;
  delayMs?: number;
  /** nodeId → number of reviews of that node that should fail before one passes (exercises the revision loop). */
  failReviews?: Record<string, number>;
}

/**
 * Offline provider for development and engine benchmarks: deterministic outputs per output schema,
 * zero cost, configurable latency. It measures the runtime, not a model. Every figure it produces
 * is labelled as an assumption, and nothing it returns is real research.
 */
export class ReplayProvider implements ModelProvider {
  readonly id: string;
  readonly classes: ModelClass[] = ["fast", "reasoning", "coding", "vision", "writing"];
  readonly capabilities = { vision: true, tools: false, jsonSchema: true, maxContext: 200_000 };
  private delayMs: number;
  private failReviews: Record<string, number>;
  private reviewsSeen = new Map<string, number>();

  constructor(cfg: ReplayConfig = {}) {
    this.id = cfg.id ?? "replay";
    this.delayMs = Number(process.env.BEAWERS_REPLAY_DELAY_MS ?? cfg.delayMs ?? 1500);
    this.failReviews = cfg.failReviews ?? parseFail(process.env.BEAWERS_REPLAY_FAIL_REVIEWS);
  }

  async complete(req: CompletionRequest, signal: AbortSignal): Promise<CompletionResult> {
    await sleep(this.delayMs, undefined, { signal });
    const body = req.meta.schemaId === "design-review@1" ? this.designReview(req)
      : req.meta.schemaId === "humaniser-review@1" ? { voiceMatch: 20, specificity: 20, voiceWhy: "Replay: close to the owner's words", specificityWhy: "Replay: names real places", factsPreserved: true, findings: [] }
      : req.meta.schemaId === "visual-qa@1" ? visualQaFixture(req.prompt)
      : req.meta.review ? this.review(req) : this.work(req);
    const text = JSON.stringify(body, null, 2);
    return { text, usage: { inputTokens: Math.ceil((req.system.length + req.prompt.length) / 4), outputTokens: Math.ceil(text.length / 4) }, model: "replay-v1", stopReason: "end_turn" };
  }

  price() { return 0; }

  private pagesSeen = new Map<string, number>();
  private work(req: CompletionRequest) {
    const out: any = fixture(req);
    if (typeof out?.html === "string" || req.meta.schemaId === "search-page@1") {
      const seen = (this.pagesSeen.get(req.meta.nodeId) ?? 0) + 1;
      this.pagesSeen.set(req.meta.nodeId, seen);
      const broken = parseFail(process.env.BEAWERS_REPLAY_BROKEN_PAGES)[req.meta.nodeId] ?? 0;
      if (seen <= broken && !out.html) out.edits = [{ find: "<h1>", replace: `<h1 style="font-size:200px">` }]; // a "fix" that changes the design
      else if (seen <= broken) out.html = out.html.replace("</main>", `<div style="width:2400px">A strip that is far too wide</div></main>`);
    }
    return out;
  }

  private designReview(req: CompletionRequest) {
    const seen = (this.reviewsSeen.get(req.meta.nodeId) ?? 0) + 1;
    this.reviewsSeen.set(req.meta.nodeId, seen);
    return designReviewFixture(seen <= (this.failReviews[req.meta.nodeId] ?? 0));
  }

  private review(req: CompletionRequest) {
    const seen = (this.reviewsSeen.get(req.meta.nodeId) ?? 0) + 1;
    this.reviewsSeen.set(req.meta.nodeId, seen);
    const fail = seen <= (this.failReviews[req.meta.nodeId] ?? 0);
    const ids = [...req.prompt.matchAll(/^- \[(\S+)\]/gm)].map((m) => m[1]);
    return fail
      ? { outcome: "failed", score: 58, checklist: ids.map((id) => ({ id, passed: false, note: "too generic" })),
          findings: [{ severity: "major", category: "specificity", description: "Claims are generic and could describe any competitor.", expected: "Name concrete differences per item." }] }
      : { outcome: "passed", score: 88, checklist: ids.map((id) => ({ id, passed: true })), findings: [{ severity: "note", category: "replay", description: "Replay review: no model was asked." }] };
  }
}

function parseFail(s?: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (s ?? "").split(",").filter(Boolean)) { const [k, v] = part.split(":"); out[k] = Number(v ?? 1); }
  return out;
}

const CRUST = "#7A3E1D", CREAM = "#FFF7EC", INK = "#1D1A17";

/** Stands in for an image tool offline: a flat labelled picture in the approved colours. Returns its project path. */
function placeholder(req: CompletionRequest, name: string, w: number, h: number, label: string, cells?: { cols: number; rows: number }): string {
  const rel = `design/pictures/${req.meta.nodeId}/${name}-r${req.meta.attempt ?? 1}.png`;
  if (!req.meta.workspace) return rel;
  const text = (x: number, y: number, size: number, fill: string, t: string) => `<text x="${x}" y="${y}" font-size="${size}" font-family="Helvetica, Arial, sans-serif" text-anchor="middle" fill="${fill}">${t.replace(/[<&]/g, "")}</text>`;
  const body = cells
    ? Array.from({ length: cells.cols * cells.rows }, (_, i) => {
      const cw = w / cells.cols, ch = h / cells.rows, x = (i % cells.cols) * cw + cw / 2, y = Math.floor(i / cells.cols) * ch + ch / 2;
      return `<circle cx="${x}" cy="${y - 20}" r="${ch / 5}" fill="${i % 2 ? INK : CRUST}"/>${text(x, y + ch / 3, ch / 12, INK, `Concept ${String.fromCharCode(65 + i)}`)}`;
    }).join("")
    : `<rect width="${w}" height="${h * 0.12}" fill="${INK}"/><rect x="${w * 0.1}" y="${h * 0.65}" width="${w * 0.8}" height="${h * 0.2}" fill="${CRUST}"/>${text(w / 2, h / 2, w / 18, INK, label)}`;
  const file = path.join(req.meta.workspace, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${CREAM}"/>${body}</svg>`, { font: { loadSystemFonts: true } }).render().asPng());
  return rel;
}

/** On an owner's section redo, the version in the brief: every section that was not named goes back unchanged. */
function pageDesign(req: CompletionRequest) {
  const redo = req.prompt?.match(/Redo ONLY these sections: ([^.]+)\./)?.[1].split(", ");
  const make = (id: string, name: string, purpose: string) => ({
    id, name, purpose, layout: `Replay layout for ${id}`, copySlots: [id], prompt: `replay prompt ${id}`, tool: "replay",
    desktopImage: placeholder(req, `${id}-desktop`, 1440, 900, `${name}, round ${req.meta.attempt ?? 1}`), mobileImage: placeholder(req, `${id}-phone`, 390, 844, name),
  });
  const plan: [string, string, string][] = [["hero", "Home section", "Say what this is"], ["how", "How ordering works", "Remove doubt"], ["cakes", "The cakes", "Show the work"], ["visit", "Visit us", "Get them to order"]];
  const current = redo && req.prompt.match(/#### Your current version: design\/ideas\/page-design\.json\n(\{[\s\S]*?\n\})/)?.[1];
  const old = current ? JSON.parse(current).sections as any[] : [];
  return { conceptId: (req.prompt?.match(/Home section concept "([^"]+)"/)?.[1] ?? "Signal tower").toLowerCase().replace(/ /g, "-"), claims: [A("Replay page design")],
    motion: [{ id: "tiers-stack", section: "how", trigger: "scroll", what: "The tiers of the cake stack one by one, one per ordering step", frames: placeholder(req, "tiers-stack-frames", 1800, 700, "Start, middle, end"), uses3d: false, reducedMotion: "All tiers are in place", phone: "The same, smaller" }],
    sections: plan.map(([id, name, purpose]) => (redo && !redo.includes(id) && old.find((o) => o.id === id)) || make(id, name, purpose)) };
}

const A = (text: string) => ({ text, kind: "assumption" as const });

export function fixture(req: CompletionRequest): unknown {
  const name = req.meta.projectName;
  switch (req.meta.schemaId) {
    case "project-brief@1":
      return {
        goal: `Launch a website for ${name} that turns visitors into qualified enquiries`,
        audience: req.meta.projectDescription || "Owner to confirm",
        successMetric: "Enquiry form completions per month (baseline to be measured after launch)",
        constraints: ["Local-first build", "Owner approves all four gates"],
        budgetUsd: null,
        staffing: { skip: [] },
        taskPlan: [
          { node: "market", owner: "market-researcher", why: "Positioning against named competitors" },
          { node: "search", owner: "keyword-researcher", why: "Demand and intent" },
          { node: "design-refs", owner: "design-researcher", why: "Reference board for direction" },
          { node: "tech", owner: "technical-seo", why: "Technical starting point" },
        ],
        claims: [A("Replay output: the audience comes from the project description, not research")],
      };
    case "market-research@1":
      return {
        summary: `Replay market scan for ${name}. Not real research.`,
        competitors: ["Alpha", "Beta", "Gamma"].map((c) => ({ name: `${c} Example`, url: `https://${c.toLowerCase()}.example.com`, positioning: `${c} positioning placeholder`, pricing: "Unknown (replay)", sources: [`https://${c.toLowerCase()}.example.com/pricing`] })),
        gaps: ["Replay gap: no competitor shows rendered proof of quality"],
        claims: [A("Replay competitors are placeholders")],
      };
    case "keyword-clusters@1":
      return {
        summary: "Replay clusters. No search volume was measured.",
        clusters: [
          { label: `${name} pricing`, intent: "commercial", keywords: [`${name} price`, `${name} cost`], volumeSource: null },
          { label: `what is ${name}`, intent: "informational", keywords: [`what is ${name}`], volumeSource: null },
          { label: `${name} login`, intent: "navigational", keywords: [`${name} login`], volumeSource: null },
        ],
        competitorGaps: ["Replay: competitor comparison pages"],
        claims: [A("No volumes: none were measured")],
      };
    case "reference-board@1":
      return {
        summary: "Replay reference board.",
        references: Array.from({ length: 6 }, (_, i) => ({ id: `ref-${i + 1}`, url: `https://minimal.gallery/example-${i + 1}`, sourceGallery: i < 3 ? "minimal-gallery" : "saas-landing", outsideCategory: i === 5, whyItWorks: "Replay: strong type hierarchy", avoid: "Replay: stock hero gradient", screenshot: null })),
        claims: [A("Replay references are placeholders; screenshots arrive with the render service")],
      };
    case "tech-discovery@1":
      return {
        summary: "Replay technical discovery.",
        stack: ["Next.js (static export)"],
        risks: [{ issue: "No crawl run yet", severity: "minor", evidence: "Crawler lands in Phase 3" }],
        claims: [A("Stack assumed from the 1.3.5 default")],
      };
    case "synthesis@1":
      return {
        direction: `Position ${name} on proof of quality; lead with the commercial cluster`,
        decisions: ["Proceed to brand stage after Gate 1"],
        contradictions: [{ between: ["market", "search"], detail: "Replay: none found", resolution: "n/a" }],
        assumptions: ["All discovery inputs are replay fixtures"],
        options: [
          { id: "proof", title: "Lead with proof of quality", summary: "Show the cakes and the ordering flow first", tradeoffs: "Needs real photography", recommended: true },
          { id: "price", title: "Lead with price and speed", summary: "Same-day ordering front and centre", tradeoffs: "Competes on price", recommended: false },
        ],
        evidenceUsed: ["market", "search", "design-refs", "tech"],
        claims: [A("Synthesis of replay inputs")],
      };
    case "brand-direction@1":
      return {
        seed: { users: "Families ordering celebration cakes", material: "Sugar, flour, hand lettering", verbs: ["bake", "decorate", "deliver"], onlyThisProduct: `Replay: ${name} as a neighbourhood workshop` },
        notList: ["Not a supermarket chain", "Not pastel-generic"],
        routes: [
          { id: "warm-workshop", name: "Warm workshop", personality: "Hands-on, honest", palette: [{ name: "Crust", hex: "#7A3E1D" }, { name: "Cream", hex: "#FFF7EC" }, { name: "Ink", hex: "#1D1A17" }], typePairing: { display: "Georgia", body: "system-ui" }, logoIdea: "Hand-lettered wordmark", voice: "Friendly, plain", rationale: "Matches the proof direction", recommended: true },
          { id: "bold-sprinkle", name: "Bold sprinkle", personality: "Playful", palette: [{ name: "Berry", hex: "#B0124F" }, { name: "Paper", hex: "#FFFFFF" }, { name: "Night", hex: "#141414" }], typePairing: { display: "Impact", body: "Arial" }, logoIdea: "Sprinkle monogram", voice: "Upbeat", rationale: "Stands out", recommended: false },
        ],
        claims: [A("Replay brand routes")],
      };
    case "visual-concept@1":
      return { constraintSeed: req.meta.vars?.seed ?? "replay", signatureIdea: `Replay signature idea for concept ${req.meta.vars?.slot ?? ""}: the page is built around one distinctive move`, routeUsed: "logo=bubble-tier, ui=signal-tower", bansChecked: ["No three-card row: sections alternate widths", "No gradient blobs: flat colour fields", "Type pairing made for this brand"], html: pageHtml(name, `Concept ${req.meta.vars?.slot ?? ""}`, 2), referenceIds: ["ref-1", "ref-6"], assetsUsed: [], rationale: "Replay concept", claims: [A("Replay concept")] };
    case "logo-sheet@1":
      return {
        sheetImage: placeholder(req, "logo-sheet", 1500, 1000, "Logo concepts", { cols: 3, rows: 2 }), grid: { cols: 3, rows: 2 },
        concepts: ["Bubble Tier", "Piped Letter", "Woven Tier", "Sugar Seal", "Tin Stamp", "Open Box"].map((n, i) => ({ name: n, idea: `Replay idea for the ${n} logo`, recommended: i === 0 })),
        notList: ["Not a supermarket chain", "Not pastel-generic"], prompt: "replay sheet prompt", tool: "replay", claims: [A("Replay logo sheet")],
      };
    case "experience-plan@1":
      return {
        studied: [1, 2].map((n) => ({ url: `https://studied-${n}.example.com`, takeaway: "Replay: each section changes the layout", motion: "Replay: a pinned scene" })),
        overused: ["Centred headline over three cards", "Fade-up on every section", "Logo strip"],
        routes: ([["signal-tower", "Signal tower", "tall-column", "The page scrolls up a tiered cake, one tier per step of ordering"], ["label-wall", "Label wall", "sticker-wall", "A wall of cake-box stickers that opens into each section"], ["chat-thread", "Chat thread", "conversation", "The whole page is a chat with the baker, ending in the order"]] as const).map(([id, title, open, idea], i) => ({
          id, name: title, signatureIdea: idea, whyOnlyThisBrand: "Only a cake shop that sells in a chat has this object to build on",
          sections: ([["hero", "Home section", open], ["how", "How ordering works", "pinned-scroll-scene"], ["cakes", "The cakes", "full-bleed-photo"], ["visit", "Visit us", "map"]] as const).map(([sid, name, layoutType]) => ({
            id: sid, name, purpose: `Replay question for ${sid}`, content: `Copy slot ${sid}`, layoutType, layout: `Replay composition for ${sid} in one sentence`, carriesIdea: "One more tier", depth: "drawn", motion: sid === "how" ? "Tiers stack" : "still" })),
          motionPrinciple: "Things stack, nothing else moves", phone: "One tier per screen", threeD: { use: false, what: "", why: "A drawing explains it better", fallback: "" }, recommended: i === 0,
        })),
        claims: [A("Replay experience plan")],
      };
    case "home-concepts@1":
      return {
        concepts: ([["signal-tower", "Signal tower", "The page scrolls up a tiered cake, one tier per step of ordering"], ["label-wall", "Label wall", "A wall of cake-box stickers that opens into each section"], ["chat-thread", "Chat thread", "The whole page is a chat with the baker, ending in the order"]] as const).map(([id, title, idea], i) => ({
          id, name: title, signatureIdea: idea, whyOnlyThisBrand: "Only a cake shop that sells in a chat has this object to build on", layoutIdea: "One tall column", typeTreatment: "Hand-cut capitals with a quiet serif",
          palette: [CRUST, CREAM, INK], motionIdea: "Tiers stack as you scroll", desktopImage: placeholder(req, `${id}-desktop`, 1440, 900, title), mobileImage: placeholder(req, `${id}-phone`, 390, 844, title),
          prompt: `replay home prompt ${i + 1}`, tool: "replay", bansAvoided: ["No three-card row", "No gradient blobs", "No default font"], recommended: i === 0,
        })),
        claims: [A("Replay home concepts")],
      };
    case "page-design@1": return pageDesign(req);
    case "design-lock@1":
      return {
        tokens: { colors: [{ name: "Crust", hex: CRUST, use: "Buttons and links" }, { name: "Cream", hex: CREAM, use: "Background" }, { name: "Ink", hex: INK, use: "Text" }], fonts: { display: "Georgia", body: "system-ui", accent: null },
          typeScale: ["56px", "28px", "16px"], grid: "12 columns, 24px gutter", spacing: [8, 16, 32], corners: "6px on buttons, square elsewhere" },
        sections: ["hero", "how", "cakes", "visit"].map((id) => ({ id, mustMatch: "Same order, proportions and picture as approved" })), motion: "Tiers stack as you scroll; still when reduced motion is on",
        claims: [A("Replay design lock")],
      };
    case "logo-ideas@1":
      return {
        seed: { users: "Families ordering celebration cakes", material: "Sugar, flour, hand lettering", verbs: ["bake", "decorate", "deliver"], onlyThisProduct: `Replay: ${name} as a neighbourhood workshop` },
        notList: ["Not a supermarket chain", "Not pastel-generic"],
        ideas: [
          { id: "bubble-tier", name: "Bubble Tier", direction: "A chat bubble holding a tiered cake", prompt: "replay prompt 1", tool: "replay", assetPaths: [], recommended: true },
          { id: "piped-k", name: "Piped K", direction: "A single piped icing stroke forming the initial", prompt: "replay prompt 2", tool: "replay", assetPaths: [], recommended: false },
          { id: "zari-tier", name: "Zari Tier", direction: "A tiered cake edged like a woven border", prompt: "replay prompt 3", tool: "replay", assetPaths: [], recommended: false },
        ],
        claims: [A("Replay logo ideas")],
      };
    case "ui-ideas@1":
      return {
        directions: [
          { id: "signal-tower", name: "Signal tower", signatureIdea: "The page scrolls up a tiered cake, one tier per step of ordering", whyOnlyThisBrand: "Only a cake shop that sells on WhatsApp has tiers and chat steps to scroll", layoutIdea: "A single tall column of tiers", typeTreatment: "Hand-cut display capitals with a quiet serif", palette: ["#7A3E1D", "#FFF7EC", "#1D1A17"], motionIdea: "Tiers stack as you scroll", prompt: "replay board 1", tool: "replay", boardImages: [], bansAvoided: ["No three-card row", "No gradient blobs", "No default font"], recommended: true },
          { id: "label-wall", name: "Label wall", signatureIdea: "A wall of cake-box stickers that opens into each section", whyOnlyThisBrand: "The cake-box sticker is the one object every customer already keeps", layoutIdea: "A sticker grid that expands", typeTreatment: "Stamped sticker lettering", palette: ["#B0124F", "#FFFFFF", "#141414"], motionIdea: "Stickers peel open", prompt: "replay board 2", tool: "replay", boardImages: [], bansAvoided: ["No three-card row", "No gradient blobs", "No default font"], recommended: false },
          { id: "chat-thread", name: "Chat thread", signatureIdea: "The whole page is a WhatsApp conversation with the baker, ending in the order", whyOnlyThisBrand: "The order really is agreed in a chat, so the page rehearses it", layoutIdea: "Message bubbles as sections", typeTreatment: "Rounded chat type with a script accent", palette: ["#2F7D4F", "#FFF7EC", "#222222"], motionIdea: "Messages type in", prompt: "replay board 3", tool: "replay", boardImages: [], bansAvoided: ["No three-card row", "No gradient blobs", "No default font"], recommended: false },
        ],
        claims: [A("Replay UI ideas")],
      };
    case "logo-system@1":
      return {
        chosenIdea: "bubble-tier", logoFolder: "brand/logo/bubble-tier/primary", variants: ["primary", "symbol"], lockup: "Symbol left, wordmark right",
        palette: [{ name: "Crust", hex: "#7A3E1D" }, { name: "Cream", hex: "#FFF7EC" }, { name: "Ink", hex: "#1D1A17" }], typePairing: { display: "Georgia", body: "system-ui" }, voice: "Friendly, plain",
        principlesCheck: { simplicity: "Two shapes", memorability: "A cake in a bubble", scalability: "Reads at 16 px", relevance: "Cake ordered in chat", versatility: "Works in one colour", timelessness: "No trend styling", distinctiveness: "No bakery uses a chat bubble" },
        claims: [A("Replay logo system")],
      };
    case "competitor-report@1":
      return {
        competitors: ["Alpha", "Beta", "Gamma"].map((c) => ({ name: `${c} Example`, url: `https://${c.toLowerCase()}.example.com`, structure: "Hero, three cards, testimonials", offer: "Custom cakes", proof: "Reviews", weakness: "Generic layout" })),
        toBeat: ["Slow replies"], toAvoid: ["Stock photo heroes"], claims: [A("Replay competitors")],
      };
    case "search-plan@1":
      return {
        summary: "Replay search plan. No search was run.", countries: ["India"], language: "en", domain: null,
        page: { primaryPhrase: "custom cakes chennai", secondaryPhrases: ["eggless cakes chennai"], intent: "commercial", whatRanksNow: "Replay: marketplaces and directories, none of which show how ordering works",
          title: `${name} | Custom cakes in Chennai`, description: "Custom celebration cakes, eggless on request, ordered on WhatsApp.", h1: "Custom cakes in Chennai, ordered on WhatsApp", demand: { volume: null, source: null } },
        questions: ["How far ahead do I order?", "Can it be eggless?", "Where do I collect it?"].map((question) => ({ question, seenIn: "Replay" })),
        mustCover: ["How ordering works", "Eggless baking", "Where the shop is"].map((topic) => ({ topic, why: "Replay" })), otherPages: [], avoid: [], claims: [A("Replay search plan")],
      };
    case "answer-sheet@1":
      return {
        entity: { name, type: "Bakery", oneLine: `${name} is a bakery that makes custom celebration cakes to order`, address: null, phone: null, hours: null, areaServed: ["Chennai"], profiles: [{ platform: "Google Business Profile", url: null, status: "to create" }] },
        facts: [{ fact: "Every cake can be made without eggs", source: "owner", sourceUrl: null }],
        answers: ["How far ahead do I order?", "Can it be eggless?", "Where do I collect it?"].map((question) => ({ question, shortAnswer: `Replay answer in one plain sentence to: ${question}`, placeIn: "how" })),
        missingFacts: [{ fact: "Phone number", askOwner: "Which phone number should customers use?", neededFor: "contact details" }], visibilityToday: [], claims: [A("Replay answer sheet")],
      };
    case "search-page@1":
      return {
        title: `${name} | Custom cakes in Chennai`, description: "Custom celebration cakes, eggless on request, ordered on WhatsApp.", lang: "en", canonical: null,
        ogTitle: name, ogDescription: "Custom celebration cakes, ordered on WhatsApp.", ogImage: null,
        jsonLd: [{ "@context": "https://schema.org", "@type": "Bakery", name }], sitemap: [], blockAiTraining: false,
        checked: ["Title", "Description", "Structured data", "Text in the HTML", "Crawling"].map((item) => ({ item, result: "ok", evidence: "Replay" })),
        beforeLaunch: [{ what: "Add the site to Search Console", who: "owner" }], claims: [A("Replay search setup")],
      };
    case "copy-deck@1":
      return { sections: replayCopy(), microcopy: [{ slot: "cta", text: "Order on WhatsApp" }], meta: { title: `${name} | Custom cakes in Chennai`, description: "Custom celebration cakes, eggless on request, ordered on WhatsApp." }, claims: [A("Replay copy")] };
    case "humanised-copy@1":
      return { sections: replayCopy(), microcopy: [{ slot: "cta", text: "Order on WhatsApp" }], meta: { title: `${name} | Custom cakes in Chennai`, description: "Custom celebration cakes, eggless on request, ordered on WhatsApp." }, changes: [{ slot: "hero", why: "Shortened and made specific" }], rounds: 1, selfScore: 75, claims: [A("Replay humanised copy")] };
    case "art-direction@1":
      return {
        selected: "a", carriedOver: ["Product photo strip from b"],
        comparison: [{ criterion: "originality", verdict: "a" }, { criterion: "layout", verdict: "a" }, { criterion: "storytelling", verdict: "b" }],
        rationale: "Replay selection",
        tokens: { colors: [{ name: "Crust", hex: "#7A3E1D" }, { name: "Cream", hex: "#FFF7EC" }, { name: "Ink", hex: "#1D1A17" }], typeScale: ["48px", "28px", "18px", "16px"], fonts: { display: "Georgia", body: "system-ui" }, grid: "12 columns, 24px gutter", spacing: [4, 8, 16, 32, 64] },
        claims: [A("Replay tokens")],
      };
    case "prototype@1":
      return { html: pageHtml(name, "Homepage", 4).replace("</head>", REPLAY_MOTION), sections: ["hero", "how ordering works", "cakes", "visit us"], referenceIds: ["ref-1"], resolvedFindings: [], claims: [A("Replay prototype")] };
    default:
      throw new Error(`replay provider has no fixture for ${req.meta.schemaId}`);
  }
}

/** A tier that slides in on scroll, and stays put for visitors who asked for less motion. */
const REPLAY_MOTION = `<style>@media (prefers-reduced-motion: no-preference){section{translate:calc((1 - var(--p,0)) * 24px) 0}}</style><script>addEventListener("scroll",()=>document.querySelectorAll("section").forEach(s=>s.style.setProperty("--p",Math.max(0,Math.min(1,1.4-s.getBoundingClientRect().top/innerHeight)))),{passive:true})</script></head>`;

/** A small accessible page that passes the deterministic render checks. */
export function pageHtml(name: string, label: string, sections: number): string {
  const sec = Array.from({ length: sections }, (_, i) => `<section aria-labelledby="s${i}"><h2 id="s${i}">Section ${i + 1}</h2><p>Replay content for ${label}. Fresh bakes every morning, ordered online and collected the same day.</p></section>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${name} — ${label}</title>
<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,sans-serif;color:#1D1A17;background:#FFF7EC;line-height:1.5}
header,main,footer{max-width:1100px;margin:0 auto;padding:24px}nav a{color:#7A3E1D;display:inline-block;padding:12px;min-height:44px}
h1{font-family:Georgia,serif;font-size:clamp(32px,6vw,56px);margin:0 0 12px}a.cta{background:#7A3E1D;color:#fff;padding:14px 22px;border-radius:6px;text-decoration:none;display:inline-block}
a:focus-visible{outline:3px solid #1D1A17;outline-offset:2px}section{padding:32px 0;border-top:1px solid #e5d8c6}</style></head>
<body><header><nav aria-label="Main"><a href="#s0">Cakes</a> <a href="#s1">Order</a></nav></header>
<main><h1>${name}</h1><p>${label}: hand-decorated cakes for every celebration.</p><a class="cta" href="#s1">Order a cake</a>${sec}</main>
<footer><p>${name}, 12 High Street</p></footer></body></html>`;
}

export const replayCopy = () => [
  { slot: "hero", text: "Cakes made in Chennai. Ordered on WhatsApp. Ready when you said they'd be." },
  { slot: "how", text: "Tell us the day, the size and who it's for. We send a sketch back within the hour, and you change anything you like before we bake. Pay when you collect." },
  { slot: "eggless", text: "Eggless? Say so in your first message. Every cake can be made without eggs, and we use a separate set of tins." },
  { slot: "visit", text: "Find us in Kanchipuram Street, behind the bus stand. Open daily, 8 to 8." },
];

export function designReviewFixture(fail: boolean) {
  const ids = ["originality", "signature", "sections", "motion", "craft", "typography", "layout", "storytelling", "brand", "responsive", "interaction", "accessibility", "content"];
  return {
    criteria: ids.map((id) => ({ id, score: fail ? 3 : id === "content" ? 4 : 5, why: "Replay score" })),
    findings: fail ? [{ severity: "major", category: "layout", criterion: "layout", viewport: "mobile", region: { x: 0, y: 0, w: 390, h: 300 }, description: "Hero stacks awkwardly on mobile", expected: "Designed mobile hero" }] : [],
    priorFindingsResolved: [],
  };
}

/** Stands in for the Visual QA agent offline: fails a page whose render report flags anything. */
export function visualQaFixture(prompt: string) {
  const flagged = (prompt.match(/"flagged": true[^}]*"description": "([^"]*)"/g) ?? []).map((m) => m.replace(/.*"description": "/, "").replace(/"$/, ""));
  return flagged.length
    ? { outcome: "failed", score: 40, checklist: [], findings: flagged.map((d) => ({ severity: "critical", category: "rendering", description: d, expected: "Fix before review" })) }
    : { outcome: "passed", score: 90, checklist: [...prompt.matchAll(/^- \[(\S+)\]/gm)].map((m) => ({ id: m[1], passed: true })), findings: [] };
}
