import type { WorkflowTemplate } from "../../src/engine/types.ts";

/**
 * new-site through the approved homepage, version 0.6: pictures first, code once.
 *   Brief (the Orchestrator chooses the team) → discovery in parallel → synthesis → Gate 1 (strategy)
 *   → what the page must be found for and the facts and answers it must give (search plan, answer sheet), while the owner looks at
 *   → one sheet of logo concepts → Gate 2 (the owner picks a logo by looking, or asks for another round)
 *   → that logo as clean vector, and the real copy
 *   → the page planned section by section in three routes, with motion and 3D (Experience Planner)
 *   → the home section of each route as pictures → Gate 3 (the owner picks one)
 *   → the rest of the page for that one concept, a picture per section and frames of each motion → Gate 4 (approve; only rejected sections are redone)
 *   → the exact colours, type and spacing are locked → the page is built in code once, checked against the lock and the motion plan
 *   → the search setup goes into that page without changing how it looks, checked by SEO QA → Gate 5.
 * Pictures are drawn in code or made with an image tool; no image tool is needed.
 * The owner is the reviewer of every picture, so no AI critic runs until there is a built page.
 * Site build, release QA and the launch gate come in a later version.
 */
const template: WorkflowTemplate = {
  id: "new-site",
  version: "0.7.0",
  description: "New website: strategy, search plan, logo sheet, section plan, home section concepts, full page design by section, one build, then its search setup",
  nodes: [
    { kind: "task", id: "brief", role: "project-director", needs: [], outputs: ["project-brief"], steps: ["client-discovery", "scope-and-success", "risks-and-assumptions", "staffing", "plan", "kick-off-briefs"] },
    { kind: "task", id: "market", role: "market-researcher", needs: ["brief"] },
    { kind: "task", id: "search", role: "keyword-researcher", needs: ["brief"] },
    { kind: "task", id: "tech", role: "technical-seo", needs: ["brief"], optional: true, outputs: ["tech-discovery"], steps: ["technical-discovery", "build-requirements"] },
    { kind: "task", id: "competitors", role: "competitor-analyst", needs: ["brief"], optional: true, steps: ["watch-list", "capture", "teardown", "messaging", "search-snapshot", "gaps", "report"] },
    { kind: "join", id: "synthesis", role: "project-director", needs: ["market", "search", "tech", "competitors"], policy: "merge", outputs: ["synthesis"], steps: ["run-and-unblock", "synthesis", "gate-preparation"] },
    { kind: "gate", id: "gate-1", gate: 1, needs: ["synthesis"], presents: ["brief", "synthesis", "market", "search", "tech", "competitors"] },

    { kind: "task", id: "page-plan", role: "seo-strategist", needs: ["gate-1"], outputs: ["search-plan"], steps: ["goals-for-search", "search-landscape", "choose-targets", "seo-page-brief", "content-requirements"] },
    { kind: "task", id: "answers", role: "aeo-geo-specialist", needs: ["page-plan"], outputs: ["answer-sheet"], steps: ["question-research", "entity-map", "answer-blocks", "citation-readiness"] },
    { kind: "task", id: "design-refs", role: "design-researcher", needs: ["gate-1"] },
    { kind: "task", id: "logo-sheet", role: "brand-identity-designer", needs: ["gate-1"], outputs: ["logo-sheet"], images: "required", checker: "owner", steps: ["brand-discovery-and-brief", "research-and-visual-exploration", "logo-concept-sheet"] },
    { kind: "gate", id: "gate-2", gate: 2, needs: ["logo-sheet"], presents: ["logo-sheet"], maxRounds: 3 },

    { kind: "task", id: "logo-final", role: "brand-identity-designer", needs: ["gate-2"], outputs: ["logo-system"], steps: ["digital-construction", "typography-selection", "colour-exploration", "refinement-and-validation", "final-delivery"] },
    { kind: "task", id: "copy", role: "ux-writer", needs: ["gate-2", "answers"], steps: ["read-the-inputs", "voice-and-tone", "message-hierarchy", "slot-map", "headline-options", "write-the-sections", "microcopy", "voice-and-fact-check", "hand-off"] },
    { kind: "task", id: "humanise", role: "humaniser", needs: ["copy"] },

    { kind: "task", id: "experience", role: "experience-planner", needs: ["design-refs", "logo-final", "humanise"], checker: "owner", preReview: "none" },
    { kind: "task", id: "home-concepts", role: "ui-ux-designer", needs: ["experience"], outputs: ["home-concepts"], images: "required", checker: "owner", preReview: "none", inputs: ["project-brief", "experience-plan", "logo-system", "humanised-copy"], steps: ["visitor-and-goal", "signature-ideas", "home-section-concepts"] },
    { kind: "gate", id: "gate-3", gate: 3, needs: ["home-concepts"], presents: ["logo-final", "experience", "home-concepts"], maxRounds: 3 },

    { kind: "task", id: "page-design", role: "ui-ux-designer", needs: ["gate-3"], outputs: ["page-design"], images: "required", checker: "owner", preReview: "none", inputs: ["project-brief", "logo-system", "humanised-copy", "home-concepts"], steps: ["information-architecture", "page-sections", "motion-storyboard"] },
    { kind: "gate", id: "gate-4", gate: 4, needs: ["page-design"], presents: ["page-design"], maxRounds: 3 },

    { kind: "task", id: "design-lock", role: "creative-director", needs: ["gate-4"], outputs: ["design-lock"], checker: "owner", preReview: "none", inputs: ["logo-system", "page-design", "home-concepts"], steps: ["lock-the-design"] },
    { kind: "task", id: "prototype", role: "ui-ux-designer", needs: ["design-lock"], outputs: ["prototype"], inputs: ["design-lock", "page-design", "logo-system", "humanised-copy", "search-plan"], steps: ["page-assets", "build-the-page", "motion-and-3d", "states-and-motion", "responsive", "accessibility-pass"] },
    { kind: "task", id: "search-setup", role: "technical-seo", needs: ["prototype"], outputs: ["search-page"], inputs: ["search-plan", "answer-sheet", "prototype"], steps: ["read-the-page", "crawl", "audit", "head-and-markup", "performance", "launch-list"] },
    { kind: "gate", id: "gate-5", gate: 5, needs: ["prototype", "search-setup"], presents: ["logo-final", "page-plan", "answers", "humanise", "page-design", "design-lock", "prototype", "search-setup"], changes: ["prototype"] },
  ],
};
export default template;
