import type { WorkflowTemplate } from "../../src/engine/types.ts";

/**
 * new-site through Gate 3, version 0.4.
 *   Brief (the Orchestrator chooses the team) → discovery in parallel → synthesis → Gate 1 (strategy)
 *   → references, logo ideas and UI ideas in parallel → Gate 2 (the owner confirms the logo and UI directions from idea boards)
 *   → final vector logo and the copy → the Humaniser → three concepts, each with its own signature idea → selection
 *   → the full page, scored on the uniqueness bar → Gate 3 (final logo and design together).
 * Build, SEO integration, release QA and Gate 4 come in a later version.
 */
const template: WorkflowTemplate = {
  id: "new-site-0-4",
  version: "0.4.0",
  description: "New website: brief and team, discovery, Gate 1, idea boards, Gate 2, logo and copy, concepts, page, Gate 3",
  nodes: [
    { kind: "task", id: "brief", role: "project-director", needs: [], outputs: ["project-brief"], steps: ["client-discovery", "scope-and-success", "risks-and-assumptions", "staffing", "plan", "kick-off-briefs"] },
    { kind: "task", id: "market", role: "market-researcher", needs: ["brief"] },
    { kind: "task", id: "search", role: "keyword-researcher", needs: ["brief"] },
    { kind: "task", id: "tech", role: "technical-seo", needs: ["brief"], optional: true },
    { kind: "task", id: "competitors", role: "competitor-analyst", needs: ["brief"], optional: true, steps: ["watch-list", "capture", "teardown", "messaging", "search-snapshot", "gaps", "report"] },
    { kind: "join", id: "synthesis", role: "project-director", needs: ["market", "search", "tech", "competitors"], policy: "merge", outputs: ["synthesis"], steps: ["run-and-unblock", "synthesis", "gate-preparation"] },
    { kind: "gate", id: "gate-1", gate: 1, needs: ["synthesis"], presents: ["brief", "synthesis", "market", "search", "tech", "competitors"] },

    { kind: "task", id: "design-refs", role: "design-researcher", needs: ["gate-1"] },
    { kind: "task", id: "logo-ideas", role: "brand-identity-designer", needs: ["gate-1"], outputs: ["logo-ideas"], steps: ["brand-discovery-and-brief", "research-and-visual-exploration", "concept-development", "sketching-and-ideation"] },
    { kind: "task", id: "ui-ideas", role: "ui-ux-designer", needs: ["design-refs"], outputs: ["ui-ideas"], checker: "creative-director", preReview: "none", passScore: 75, steps: ["read-the-inputs", "visitor-and-goal", "signature-ideas", "ui-direction-boards"] },
    { kind: "gate", id: "gate-2", gate: 2, needs: ["logo-ideas", "ui-ideas"], presents: ["design-refs", "logo-ideas", "ui-ideas"] },

    { kind: "task", id: "logo-final", role: "brand-identity-designer", needs: ["gate-2"], outputs: ["logo-system"], steps: ["digital-construction", "typography-selection", "colour-exploration", "refinement-and-validation", "brand-presentation", "final-delivery"] },
    { kind: "task", id: "copy", role: "ux-writer", needs: ["gate-2"], steps: ["read-the-inputs", "voice-and-tone", "message-hierarchy", "slot-map", "headline-options", "write-the-sections", "microcopy", "voice-and-fact-check", "hand-off"] },
    { kind: "task", id: "humanise", role: "humaniser", needs: ["copy"] },

    { kind: "task", id: "concept-a", role: "visual-designer", needs: ["logo-final"], steps: ["asset-list", "art-direct-each-asset", "choose-how-to-make-each-one", "style-frames", "produce", "retouch-for-consistency", "optimise", "licence-record"], vars: { slot: "a", seed: "emphasis within the approved direction: let the typography and lettering carry the signature idea" } },
    { kind: "task", id: "concept-b", role: "visual-designer", needs: ["logo-final"], steps: ["asset-list", "art-direct-each-asset", "choose-how-to-make-each-one", "style-frames", "produce", "retouch-for-consistency", "optimise", "licence-record"], vars: { slot: "b", seed: "emphasis within the approved direction: let the product, shown working, carry the signature idea" } },
    { kind: "task", id: "concept-c", role: "visual-designer", needs: ["logo-final"], steps: ["asset-list", "art-direct-each-asset", "choose-how-to-make-each-one", "style-frames", "produce", "retouch-for-consistency", "optimise", "licence-record"], vars: { slot: "c", seed: "emphasis within the approved direction: let the layout and motion built from the logo's own shapes carry the signature idea" } },
    { kind: "join", id: "selection", role: "creative-director", needs: ["concept-a", "concept-b", "concept-c"], policy: "select-and-combine", outputs: ["art-direction"], steps: ["critique-the-concepts", "select-and-combine", "lock-the-art-direction"] },
    { kind: "task", id: "prototype", role: "ui-ux-designer", needs: ["selection", "humanise"], outputs: ["prototype"], steps: ["information-architecture", "wireframes", "design-system", "full-page", "states-and-motion", "responsive", "accessibility-pass", "revise"] },
    { kind: "gate", id: "gate-3", gate: 3, needs: ["prototype"], presents: ["logo-final", "humanise", "selection", "prototype", "concept-a", "concept-b", "concept-c"] },
  ],
};
export default template;
