import { z } from "zod";

/** Evidence classes from the spec. measured and public_source need a source. */
export const Claim = z.object({
  text: z.string().min(1),
  kind: z.enum(["measured", "public_source", "estimate", "hypothesis", "assumption"]),
  source_url: z.string().url().optional(),
  confidence: z.number().min(0).max(1).optional(),
}).refine((c) => !["measured", "public_source"].includes(c.kind) || !!c.source_url, {
  message: "measured and public_source claims need a source_url",
});
export type Claim = z.infer<typeof Claim>;

const claims = z.array(Claim).default([]);

/** A fix to a page may be sent as small text replacements instead of the whole page again. */
export const PageEdits = z.array(z.object({
  find: z.string().min(1).describe("Exact text from the current page. It must occur exactly once."),
  replace: z.string(),
})).min(1);

export const OUTPUT_SCHEMAS: Record<string, z.ZodType<any>> = {
  "project-brief@1": z.object({
    goal: z.string().min(1),
    audience: z.string().min(1),
    successMetric: z.string().min(1),
    constraints: z.array(z.string()),
    budgetUsd: z.number().nonnegative().nullable(),
    taskPlan: z.array(z.object({ node: z.string(), owner: z.string(), why: z.string() })),
    /** Optional stages this project does not need, each with a reason. Only stages marked optional can be left out. */
    staffing: z.object({ skip: z.array(z.object({ node: z.string(), why: z.string().min(5) })).default([]) }).default({ skip: [] }),
    claims,
  }),
  "market-research@1": z.object({
    summary: z.string(),
    competitors: z.array(z.object({ name: z.string(), url: z.string().url(), positioning: z.string(), pricing: z.string(), sources: z.array(z.string().url()).min(1) })),
    gaps: z.array(z.string()),
    claims,
  }),
  "keyword-clusters@1": z.object({
    summary: z.string(),
    clusters: z.array(z.object({ label: z.string(), intent: z.enum(["informational", "navigational", "commercial", "transactional"]), keywords: z.array(z.string()).min(1),
      volume: z.number().nonnegative().nullable().default(null).describe("Monthly searches for the main phrase, only when a search data tool gave the number; otherwise null"),
      volumeSource: z.string().nullable().describe("The tool the number came from, as saved with beawers_save_search; null when demand is unknown") })),
    competitorGaps: z.array(z.string()),
    claims,
  }),
  "reference-board@1": z.object({
    summary: z.string(),
    references: z.array(z.object({ id: z.string(), url: z.string().url(), sourceGallery: z.string(), outsideCategory: z.boolean(), whyItWorks: z.string(), avoid: z.string(), screenshot: z.string().nullable(),
      launched: z.string().nullable().default(null).describe("When the site was launched or redesigned, with where you saw that; null if you could not find out"),
      motion: z.string().default("").describe("What moves, when, and what it is for; only what you saw") })),
    overused: z.array(z.string()).default([]).describe("Layouts and effects you saw again and again: old by now, so we avoid them"),
    fresh: z.array(z.string()).default([]).describe("New ideas you saw work that few sites use yet"),
    claims,
  }),
  "tech-discovery@1": z.object({
    summary: z.string(),
    stack: z.array(z.string()),
    risks: z.array(z.object({ issue: z.string(), severity: z.enum(["critical", "major", "minor"]), evidence: z.string() })),
    claims,
  }),
  "synthesis@1": z.object({
    direction: z.string().min(1),
    /** Strategic directions the owner chooses between at Gate 1. Exactly one is recommended. */
    options: z.array(z.object({ id: z.string(), title: z.string(), summary: z.string(), tradeoffs: z.string(), recommended: z.boolean() })).min(2).max(4)
      .refine((o) => o.filter((x) => x.recommended).length === 1, { message: "exactly one option must be recommended" }),
    decisions: z.array(z.string()),
    contradictions: z.array(z.object({ between: z.array(z.string()), detail: z.string(), resolution: z.string() })),
    assumptions: z.array(z.string()),
    evidenceUsed: z.array(z.string()),
    claims,
  }),
  "logo-ideas@1": z.object({
    seed: z.object({ users: z.string(), material: z.string(), verbs: z.array(z.string()).min(1), onlyThisProduct: z.string().min(1) }),
    notList: z.array(z.string()).min(2),
    ideas: z.array(z.object({
      id: z.string(), name: z.string(), direction: z.string().min(10),
      /** The prompt and tool behind the picture, or how a drawn sketch was made. */
      prompt: z.string(), tool: z.string(),
      /** Project-relative image paths saved with the design tools. */
      assetPaths: z.array(z.string()).default([]),
      recommended: z.boolean(),
    })).min(3).max(10).refine((r) => r.filter((x) => x.recommended).length === 1, { message: "exactly one idea must be recommended" }),
    claims,
  }),
  "ui-ideas@1": z.object({
    directions: z.array(z.object({
      id: z.string(), name: z.string(),
      signatureIdea: z.string().min(20), whyOnlyThisBrand: z.string().min(20),
      layoutIdea: z.string(), typeTreatment: z.string(), palette: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).min(3), motionIdea: z.string(),
      prompt: z.string(), tool: z.string(),
      boardImages: z.array(z.string()).default([]),
      bansAvoided: z.array(z.string()).min(3),
      recommended: z.boolean(),
    })).length(3).refine((r) => r.filter((x) => x.recommended).length === 1, { message: "exactly one direction must be recommended" })
      .refine((r) => new Set(r.map((x) => x.signatureIdea.toLowerCase())).size === 3, { message: "the three directions need three different signature ideas" }),
    claims,
  }),
  /** One picture with every logo concept on it. The owner chooses by number; the runtime draws the numbers on. */
  "logo-sheet@1": z.object({
    sheetImage: z.string().describe("Project path of the saved sheet picture, as beawers_save_image_url returned it"),
    grid: z.object({ cols: z.number().int().min(2).max(4), rows: z.number().int().min(2).max(4) }).describe("How the concepts are laid out on the sheet"),
    concepts: z.array(z.object({ name: z.string(), idea: z.string().min(10).describe("One plain sentence"), recommended: z.boolean() })).min(6).max(9)
      .describe("In reading order: left to right, then down. The first is number 1.")
      .refine((r) => r.filter((x) => x.recommended).length === 1, { message: "exactly one concept must be recommended" }),
    notList: z.array(z.string()).min(2).describe("What this brand is not"),
    prompt: z.string(), tool: z.string(),
    claims,
  }).refine((v) => v.concepts.length <= v.grid.cols * v.grid.rows, { message: "the grid has fewer cells than there are concepts" }),
  /** The page planned section by section, three ways, before anything is drawn. The owner picks one of them by looking at its home section. */
  "experience-plan@1": z.object({
    studied: z.array(z.object({ url: z.string().url(), takeaway: z.string().min(10), motion: z.string() })).min(2),
    overused: z.array(z.string()).min(3).describe("What sites for this kind of concept keep doing; none of the routes may do it"),
    routes: z.array(z.object({
      id: z.string().regex(/^[a-z0-9-]+$/), name: z.string(),
      signatureIdea: z.string().min(20), whyOnlyThisBrand: z.string().min(20),
      sections: z.array(z.object({
        id: z.string().regex(/^[a-z0-9-]+$/), name: z.string(),
        purpose: z.string().describe("The visitor's question this section answers"),
        content: z.string().describe("Which copy, facts and pictures it shows"),
        layoutType: z.string().regex(/^[a-z0-9-]+$/).describe("Short name for the kind of layout, e.g. pinned-scroll-scene, index-list, full-bleed-photo, split-type, map, timeline"),
        layout: z.string().min(20).describe("The composition in one or two sentences"),
        carriesIdea: z.string().describe("How the signature idea shows up here"),
        depth: z.enum(["flat", "photo", "drawn", "3d"]),
        motion: z.string().describe("What moves and why, or 'still'"),
      })).min(4).max(10)
        .refine((s) => new Set(s.map((x) => x.id)).size === s.length, { message: "section ids must be different" })
        .refine((s) => s.every((x, i) => !i || x.layoutType !== s[i - 1].layoutType), { message: "two neighbouring sections have the same layoutType; give one of them a different layout" })
        .refine((s) => new Set(s.map((x) => x.layoutType)).size >= s.length - 1, { message: "a layoutType may be used twice at most once on the page; vary the layouts" }),
      motionPrinciple: z.string().describe("The one rule all motion on the page follows, and what a visitor with reduced motion sees"),
      phone: z.string().describe("What changes on a phone, beyond stacking"),
      threeD: z.object({ use: z.boolean(), what: z.string(), why: z.string().describe("What 3D explains that a picture cannot, or why the page is better without it"), fallback: z.string() }),
      recommended: z.boolean(),
    })).length(3).refine((r) => r.filter((x) => x.recommended).length === 1, { message: "exactly one route must be recommended" })
      .refine((r) => new Set(r.map((x) => x.id)).size === 3, { message: "the three routes need three different ids" })
      .refine((r) => new Set(r.map((x) => x.sections[0]?.layoutType)).size === 3, { message: "the three routes must open with three different layoutTypes" }),
    claims,
  }),
  /** Three designs of the home section as pictures. No code is written for any of them. */
  "home-concepts@1": z.object({
    concepts: z.array(z.object({
      id: z.string().regex(/^[a-z0-9-]+$/), name: z.string(),
      signatureIdea: z.string().min(20), whyOnlyThisBrand: z.string().min(20),
      layoutIdea: z.string(), typeTreatment: z.string(), palette: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).min(3), motionIdea: z.string(),
      desktopImage: z.string(), mobileImage: z.string(),
      prompt: z.string(), tool: z.string(), bansAvoided: z.array(z.string()).min(3), recommended: z.boolean(),
    })).length(3).refine((r) => r.filter((x) => x.recommended).length === 1, { message: "exactly one concept must be recommended" })
      .refine((r) => new Set(r.map((x) => x.id)).size === 3, { message: "the three concepts need three different ids" })
      .refine((r) => new Set(r.map((x) => x.signatureIdea.toLowerCase())).size === 3, { message: "the three concepts need three different signature ideas" }),
    claims,
  }),
  /** The whole page for the chosen home concept: one picture per section, in page order. */
  "page-design@1": z.object({
    conceptId: z.string().describe("The home concept the owner chose"),
    sections: z.array(z.object({
      id: z.string().regex(/^[a-z0-9-]+$/), name: z.string(), purpose: z.string(), layout: z.string(),
      copySlots: z.array(z.string()).default([]),
      desktopImage: z.string(), mobileImage: z.string().nullable().default(null),
      prompt: z.string(), tool: z.string(),
    })).min(3).max(10).refine((r) => new Set(r.map((x) => x.id)).size === r.length, { message: "section ids must be different" }),
    /** What moves on the page, approved by the owner as pictures and tested on the built page. */
    motion: z.array(z.object({
      id: z.string().regex(/^[a-z0-9-]+$/), section: z.string().describe("Section id"),
      trigger: z.enum(["load", "scroll", "hover", "tap", "ambient"]), what: z.string().min(10).describe("What moves, from where to where, how long, and what it explains"),
      frames: z.string().describe("Project path of one picture showing its start, middle and end side by side"),
      uses3d: z.boolean().default(false), reducedMotion: z.string().describe("The still version"), phone: z.string().describe("What happens on a phone"),
    })).max(6).default([]).refine((r) => new Set(r.map((x) => x.id)).size === r.length, { message: "motion ids must be different" }),
    claims,
  }),
  /** The exact values the built page is measured against. */
  "design-lock@1": z.object({
    tokens: z.object({
      colors: z.array(z.object({ name: z.string(), hex: z.string().regex(/^#[0-9a-fA-F]{6}$/), use: z.string() })).min(3).max(14).describe("Every colour the page may use, including text and backgrounds"),
      fonts: z.object({ display: z.string(), body: z.string(), accent: z.string().nullable().default(null) }).describe("Font family names only, e.g. Fraunces"),
      typeScale: z.array(z.string()).min(3), grid: z.string(), spacing: z.array(z.number()).min(3), corners: z.string(),
    }),
    sections: z.array(z.object({ id: z.string(), mustMatch: z.string() })).min(3),
    motion: z.string(),
    claims,
  }),
  "logo-system@1": z.object({
    chosenIdea: z.string(),
    logoFolder: z.string().describe("Folder returned by beawers_save_logo, e.g. brand/logo/bubble-tier/primary"),
    variants: z.array(z.string()).min(1),
    lockup: z.string(), palette: z.array(z.object({ name: z.string(), hex: z.string().regex(/^#[0-9a-fA-F]{6}$/) })).min(3),
    typePairing: z.object({ display: z.string(), body: z.string() }), voice: z.string(),
    principlesCheck: z.object({ simplicity: z.string(), memorability: z.string(), scalability: z.string(), relevance: z.string(), versatility: z.string(), timelessness: z.string(), distinctiveness: z.string() }),
    claims,
  }),
  "competitor-report@1": z.object({
    competitors: z.array(z.object({ name: z.string(), url: z.string().url(), captureFolder: z.string().optional(), structure: z.string(), offer: z.string(), proof: z.string(), weakness: z.string() })).min(3),
    toBeat: z.array(z.string()).min(1), toAvoid: z.array(z.string()).min(1),
    claims,
  }),
  /** What the page should be found for and must answer. Written before the words and the design. */
  "search-plan@1": z.object({
    summary: z.string(),
    countries: z.array(z.string()).min(1), language: z.string().describe("Language code of the page, e.g. en or en-IN"),
    domain: z.string().nullable().describe("The owner's web address, or null when it is not known"),
    page: z.object({
      primaryPhrase: z.string().min(2), secondaryPhrases: z.array(z.string()).max(6),
      intent: z.enum(["informational", "navigational", "commercial", "transactional"]),
      whatRanksNow: z.string().min(20).describe("What kind of pages the results show today, and what they leave unanswered"),
      title: z.string().min(10).max(70), description: z.string().min(40).max(180), h1: z.string().min(3).describe("Reads like a sentence a person would say, and works as the headline of the page"),
      demand: z.object({ volume: z.number().nonnegative().nullable(), source: z.string().nullable() }).describe("Both null unless a search data tool gave the number"),
    }),
    questions: z.array(z.object({ question: z.string(), seenIn: z.string().describe("Where people ask it: the results page, a forum, the owner's customers") })).min(3).max(12),
    mustCover: z.array(z.object({ topic: z.string(), why: z.string() })).min(3).max(10).describe("What the page has to say, not how it looks or in which order"),
    otherPages: z.array(z.object({ path: z.string(), primaryPhrase: z.string(), why: z.string(), when: z.enum(["launch", "later"]) })).default([]).describe("Only pages with their own purpose and content. Never one page per wording of the same question."),
    avoid: z.array(z.string()).default([]),
    claims,
  }).refine((v) => new Set([v.page.primaryPhrase, ...v.otherPages.map((p) => p.primaryPhrase)].map((p) => p.trim().toLowerCase())).size === 1 + v.otherPages.length, { message: "every page needs its own main phrase" }),
  /** The facts and short answers that search engines and AI assistants can quote, with a source for each. */
  "answer-sheet@1": z.object({
    entity: z.object({
      name: z.string(), type: z.string().describe("The closest schema.org type, e.g. Bakery, LocalBusiness, SoftwareApplication, Organization"),
      oneLine: z.string().min(20).describe("What it is, for whom and where, in one sentence that is true on its own"),
      address: z.string().nullable(), phone: z.string().nullable(), hours: z.string().nullable(), areaServed: z.array(z.string()).default([]),
      profiles: z.array(z.object({ platform: z.string(), url: z.string().url().nullable(), status: z.enum(["owner confirmed", "found, ask the owner", "to create"]) })).default([]),
    }),
    facts: z.array(z.object({ fact: z.string(), source: z.enum(["owner", "public"]), sourceUrl: z.string().url().nullable().default(null) })
      .refine((x) => x.source === "owner" || !!x.sourceUrl, { message: "a public fact needs its sourceUrl" })).min(1),
    answers: z.array(z.object({ question: z.string(), shortAnswer: z.string().min(20).refine((s) => s.split(/\s+/).length <= 70, { message: "keep a short answer under 70 words" }), placeIn: z.string().describe("The part of the page where it belongs") })).min(3).max(12),
    missingFacts: z.array(z.object({ fact: z.string(), askOwner: z.string(), neededFor: z.string() })).default([]).describe("Real facts only the owner has. Never fill these in yourself."),
    visibilityToday: z.array(z.object({
      query: z.string(), type: z.enum(["brand", "category", "use-case"]), askedIn: z.string().describe("The search engine or assistant you really asked"),
      appeared: z.boolean(), cited: z.array(z.string()), wrongFacts: z.array(z.string()).default([]),
    })).default([]).describe("Only checks you really ran. Leave empty for a business that has no website or mentions yet."),
    claims,
  }),
  /** The approved page with its search setup. The runtime puts these values into the page; the specialist never rewrites it. */
  "search-page@1": z.object({
    html: z.string().optional().describe("Leave out. Beawers builds the page from the approved one."),
    title: z.string().min(10).max(70), description: z.string().min(40).max(180), lang: z.string().min(2),
    canonical: z.string().url().nullable().describe("The full address of this page; null when the owner's web address is not known"),
    ogTitle: z.string(), ogDescription: z.string(), ogImage: z.string().url().nullable().describe("Full web address of the sharing picture, or null when it is not known yet"),
    jsonLd: z.array(z.record(z.string(), z.unknown())).min(1).max(4).describe("schema.org blocks. Every fact in them must be visible on the page."),
    edits: PageEdits.optional().describe("Small invisible fixes only: alt text, width and height, loading, heading level. Never words or styles."),
    sitemap: z.array(z.string()).default([]).describe("Paths of other pages that exist now"),
    blockAiTraining: z.boolean().default(false).describe("true only when the owner asked to keep AI training crawlers out. Search and answer crawlers stay allowed."),
    checked: z.array(z.object({ item: z.string(), result: z.enum(["ok", "fixed", "open"]), evidence: z.string() })).min(5),
    beforeLaunch: z.array(z.object({ what: z.string(), who: z.enum(["owner", "beawers"]) })).default([]),
    claims,
  }),
  "copy-deck@1": z.object({
    sections: z.array(z.object({ slot: z.string(), text: z.string().min(1), maxChars: z.number().int().positive().optional() })).min(3),
    microcopy: z.array(z.object({ slot: z.string(), text: z.string().min(1) })).default([]),
    meta: z.object({ title: z.string(), description: z.string() }),
    claims,
  }),
  "humanised-copy@1": z.object({
    sections: z.array(z.object({ slot: z.string(), text: z.string().min(1) })).min(3),
    microcopy: z.array(z.object({ slot: z.string(), text: z.string().min(1) })).default([]),
    meta: z.object({ title: z.string(), description: z.string() }),
    changes: z.array(z.object({ slot: z.string(), why: z.string() })).min(1),
    rounds: z.number().int().min(1).max(3),
    selfScore: z.number().min(0).max(100).describe("Your own estimate; the runtime measures it again"),
    claims,
  }),
  "brand-direction@1": z.object({
    seed: z.object({ users: z.string(), material: z.string(), verbs: z.array(z.string()).min(1), onlyThisProduct: z.string().min(1) }),
    notList: z.array(z.string()).min(2),
    routes: z.array(z.object({
      id: z.string(), name: z.string(), personality: z.string(),
      palette: z.array(z.object({ name: z.string(), hex: z.string().regex(/^#[0-9a-fA-F]{6}$/) })).min(3),
      typePairing: z.object({ display: z.string(), body: z.string() }),
      logoIdea: z.string(), voice: z.string(), rationale: z.string(), recommended: z.boolean(),
      /** Folder beawers_save_logo returned, e.g. brand/logo/warm-workshop/primary */
      logoFolder: z.string().optional(),
    })).min(2).max(3).refine((r) => r.filter((x) => x.recommended).length === 1, { message: "exactly one route must be recommended" }),
    claims,
  }),
  "visual-concept@1": z.object({
    constraintSeed: z.string(),
    /** The ONE distinctive idea the whole page is built around, in a sentence. A concept without one is sent back. */
    signatureIdea: z.string().min(20),
    /** Which confirmed logo direction and UI direction this concept builds on. */
    routeUsed: z.string(),
    /** For each generic pattern on the ban list, how this concept avoids it. */
    bansChecked: z.array(z.string()).min(3),
    html: z.string().min(200).describe("A complete, self-contained HTML document: hero plus one content section, inline CSS, no external JS"),
    referenceIds: z.array(z.string()).min(2),
    rationale: z.string(),
    /** Project-relative paths of the images the page uses (from assets/). */
    assetsUsed: z.array(z.string()).default([]),
    claims,
  }),
  "art-direction@1": z.object({
    selected: z.string(),
    carriedOver: z.array(z.string()),
    comparison: z.array(z.object({ criterion: z.string(), verdict: z.string() })).min(3),
    rationale: z.string(),
    tokens: z.object({
      colors: z.array(z.object({ name: z.string(), hex: z.string().regex(/^#[0-9a-fA-F]{6}$/) })).min(3),
      typeScale: z.array(z.string()).min(3), fonts: z.object({ display: z.string(), body: z.string() }), grid: z.string(), spacing: z.array(z.number()).min(3),
    }),
    claims,
  }),
  "prototype@1": z.object({
    html: z.string().min(500).describe("The full homepage as one HTML document with inline CSS and JavaScript, using the approved tokens"),
    sections: z.array(z.string()).min(3),
    referenceIds: z.array(z.string()).min(1),
    resolvedFindings: z.array(z.string()).default([]),
    claims,
  }),
};

/** Outputs that are pictures: the project paths each answer points to. The runtime refuses an answer whose pictures do not exist. */
export const IMAGE_PATHS: Record<string, (v: any) => string[]> = {
  "logo-sheet@1": (v) => [v.sheetImage],
  "home-concepts@1": (v) => v.concepts.flatMap((c: any) => [c.desktopImage, c.mobileImage]),
  "page-design@1": (v) => v.sections.flatMap((s: any) => [s.desktopImage, s.mobileImage]).concat((v.motion ?? []).map((m: any) => m.frames)).filter(Boolean),
};

/** Outputs whose `html` field is written as a page and rendered. */
export const HTML_SCHEMAS = new Set(["visual-concept@1", "prototype@1", "search-page@1"]);

/** Design Critic output, scored against the role's rubric. The engine computes the total, not the model. */
export const DesignReviewOutput = z.object({
  criteria: z.array(z.object({ id: z.string(), score: z.number().int().min(1).max(5), why: z.string().min(1) })).min(9),
  /** Ban-list patterns the page matches. Any one is a critical finding. */
  banListMatches: z.array(z.string()).default([]),
  /** Signs of AI-made design from the scorecard's list. Three or more on one page is a critical finding. */
  aiTells: z.array(z.object({ tell: z.string(), where: z.string() })).default([]),
  findings: z.array(z.object({
    severity: z.enum(["critical", "major", "minor"]),
    category: z.enum(["spacing", "colour", "icons", "copy", "type", "layout", "details", "visuals", "motion", "rendering", "accessibility", "brand", "originality"]),
    criterion: z.string(),
    viewport: z.enum(["desktop", "tablet", "mobile"]),
    region: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).describe("Box in screenshot pixels"),
    description: z.string(),
    expected: z.string(),
  })),
  priorFindingsResolved: z.array(z.object({ description: z.string(), resolved: z.boolean() })).default([]),
});
export type DesignReviewOutput = z.infer<typeof DesignReviewOutput>;

/** What an independent checker returns. Stored in review/finding rows, never written to the workspace. */
export const ReviewOutput = z.object({
  outcome: z.enum(["passed", "failed", "not_reviewable"]),
  score: z.number().min(0).max(100),
  checklist: z.array(z.object({ id: z.string(), passed: z.boolean(), note: z.string().optional() })),
  findings: z.array(z.object({
    severity: z.enum(["critical", "major", "minor", "note"]),
    category: z.string(),
    criterion: z.string().optional(),
    description: z.string(),
    expected: z.string().optional(),
  })),
  weakStep: z.string().optional(),
});
export type ReviewOutput = z.infer<typeof ReviewOutput>;

/** The judged half of the humaniser score; the runtime measures the other half and adds them. */
export const HumaniserReviewOutput = z.object({
  voiceMatch: z.number().min(0).max(25), specificity: z.number().min(0).max(25),
  voiceWhy: z.string(), specificityWhy: z.string(),
  factsPreserved: z.boolean(),
  findings: z.array(z.object({ severity: z.enum(["critical", "major", "minor", "note"]), slot: z.string().optional(), description: z.string(), expected: z.string().optional() })),
});
export type HumaniserReviewOutput = z.infer<typeof HumaniserReviewOutput>;
