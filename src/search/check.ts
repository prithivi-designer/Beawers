import type { Page } from "playwright";
import type { RenderFinding } from "../render/render.ts";

/**
 * The free search check: what search engines and AI assistants can read on a built page. Pure measurement, no model.
 * Rules follow Google's own guidance (a page must be crawlable, indexable and honest; there is no special AI markup) and
 * were informed by the MIT-licensed claude-seo toolkit (c) 2026 agricidaniel. Title and description lengths are display
 * guides, not ranking rules, so they are only ever minor.
 */
export interface SearchFacts {
  title: string; description: string; lang: string; canonical: string | null; robots: string;
  h1: string[]; intro: string; headings: { level: number; text: string }[];
  og: Record<string, string>; jsonLd: string[]; scripts: string[]; links: string[];
  images: { selector: string; lazy: boolean; sized: boolean; inFold: boolean }[];
  /** What a visitor sees. */
  text: string;
  /** Share of the visible sentences that are already in the HTML the server sends, before any script runs. */
  textInHtml: number;
}
/** What the page was planned to be found for. */
export interface SearchTarget { primaryPhrase?: string; domain?: string | null }

const STOP = new Set(["a", "an", "the", "in", "on", "at", "of", "for", "to", "and", "or", "near", "me", "with", "your", "my", "is", "are", "how", "what"]);
const stem = (w: string) => (w.length > 3 ? w.replace(/(?:ies|y)$/, "i").replace(/s$/, "") : w);
export const words = (s: string) => (s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).map(stem);
/** True when every meaningful word of the phrase is in the text, in any order. Word forms such as cake and cakes count as one. */
export function coversPhrase(text: string, phrase: string): boolean {
  const have = new Set(words(text));
  const want = (phrase.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w)).map(stem);
  return want.every((w) => have.has(w));
}

/** Text left for later: "[to be added]", "TBC", "lorem ipsum" and the like. */
export const PLACEHOLDER = /\[[^\]\n]{0,40}\b(?:to be|tbc|tbd|insert|placeholder|your|add|coming|confirm)\b[^\]\n]{0,60}\]|\bTB[CD]\b|\blorem ipsum\b|\bX{3,}[- ]?X{3,}\b/gi;
const PREVIEW_SCRIPT = /\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)|livereload|browser-sync|@vite\/client|webpack-hmr/i;

export async function collectSearchFacts(page: Page, source: string): Promise<SearchFacts> {
  return page.evaluate((html: string) => {
    const attr = (q: string, a: string) => document.querySelector(q)?.getAttribute(a)?.trim() ?? "";
    const flat = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    const sel = (el: Element) => (el.id ? `#${el.id}` : el.tagName.toLowerCase() + (el.getAttribute("class") ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join(""));
    const shown = document.body?.innerText ?? "";
    const raw = new DOMParser().parseFromString(html, "text/html");
    raw.querySelectorAll("script, style, template").forEach((e) => e.remove());
    const squash = (s: string) => s.toLowerCase().replace(/\s+/g, "");
    const sent = squash(raw.body?.textContent ?? "");
    const lines = shown.split("\n").map((l) => l.trim()).filter((l) => l.length > 20);
    const h1 = document.querySelector("h1");
    let intro = "";
    if (h1) {
      const after = document.createRange();
      after.setStartAfter(h1);
      after.setEnd(document.body, document.body.childNodes.length);
      const part = after.cloneContents();
      part.querySelectorAll("script, style").forEach((e) => e.remove());
      // Keep words of neighbouring blocks apart.
      part.querySelectorAll("*").forEach((e) => e.append(" "));
      intro = flat(part.textContent).split(" ").slice(0, 60).join(" ");
    }
    const og: Record<string, string> = {};
    document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]').forEach((m) => { og[(m.getAttribute("property") ?? m.getAttribute("name"))!] = m.getAttribute("content")?.trim() ?? ""; });
    return {
      title: flat(document.title), description: attr('meta[name="description" i]', "content"), lang: document.documentElement.lang,
      canonical: document.querySelector('link[rel="canonical" i]')?.getAttribute("href") ?? null,
      robots: [...document.querySelectorAll('meta[name="robots" i], meta[name="googlebot" i]')].map((m) => m.getAttribute("content") ?? "").join(", "),
      h1: [...document.querySelectorAll("h1")].map((h) => flat(h.textContent)), intro,
      headings: [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((h) => ({ level: Number(h.tagName[1]), text: flat(h.textContent) })),
      og, jsonLd: [...document.querySelectorAll('script[type="application/ld+json" i]')].map((s) => s.textContent ?? ""),
      scripts: [...document.querySelectorAll("script")].filter((s) => !/ld\+json/i.test(s.type)).map((s) => (s.src || (s.textContent ?? "").slice(0, 4000))),
      links: [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")!),
      images: [...document.images].map((i) => {
        const r = i.getBoundingClientRect(), cs = getComputedStyle(i);
        return { selector: sel(i), lazy: i.loading === "lazy", inFold: r.width > 0 && r.top + scrollY < innerHeight && r.bottom + scrollY > 0,
          sized: (i.hasAttribute("width") && i.hasAttribute("height")) || cs.aspectRatio.replace("auto", "").trim() !== "" || cs.position === "absolute" };
      }),
      text: shown.slice(0, 60000),
      textInHtml: lines.length ? lines.filter((l) => sent.includes(squash(l))).length / lines.length : 1,
    };
  }, source);
}

const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
const nodesOf = (v: any): any[] => (Array.isArray(v) ? v.flatMap(nodesOf) : v && typeof v === "object" ? [v, ...Object.values(v).flatMap(nodesOf)] : []);

/** Facts in the structured data that a visitor cannot see on the page. Search engines treat those as misleading. */
export function hiddenFacts(blocks: any[], f: Pick<SearchFacts, "text" | "links">): string[] {
  const out = new Set<string>();
  const seen = f.text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
  const seenDigits = digits(f.text + " " + f.links.filter((l) => /^(tel:|https:\/\/wa\.me|https:\/\/api\.whatsapp)/i.test(l)).join(" "));
  const has = (s: unknown) => seen.includes(String(s).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim());
  for (const n of nodesOf(blocks)) {
    if (n.telephone && !seenDigits.includes(digits(n.telephone).slice(-8))) out.add(`telephone ${n.telephone}`);
    if (typeof n.streetAddress === "string" && !has(n.streetAddress)) out.add(`street address "${n.streetAddress}"`);
    if (n.price !== undefined && Number(n.price) > 0 && !seen.replace(/(\d),(?=\d)/g, "$1").includes(String(Number(n.price)))) out.add(`price ${n.price}`);
    for (const k of ["ratingValue", "reviewCount", "ratingCount"]) if (n[k] !== undefined && !has(n[k])) out.add(`${k} ${n[k]}`);
    if (typeof n.reviewBody === "string" && !has(n.reviewBody)) out.add("a review that is not on the page");
    if (n["@type"] === "Question" && n.name && !has(n.name)) out.add(`question "${n.name}"`);
  }
  return [...out];
}

export function searchFindings(f: SearchFacts, target: SearchTarget = {}): RenderFinding[] {
  const out: RenderFinding[] = [];
  /** fixBy: who can put it right. "owner" means a fact or a decision is missing, so it waits for launch, not for the design. */
  const add = (check: string, severity: RenderFinding["severity"], fixBy: NonNullable<RenderFinding["fixBy"]>, description: string, more: Partial<RenderFinding> = {}) =>
    out.push({ check: `search:${check}`, severity, blocking: false, viewport: "desktop", fixBy, description, ...more });
  const len = (s: string) => [...s].length;

  if (!f.title) add("title", "major", "technical", "The page has no title");
  else if (len(f.title) > 65 || len(f.title) < 15) add("title", "minor", "technical", `The title is ${len(f.title)} characters; 15 to 65 usually shows in full`);
  if (!f.description) add("description", "major", "technical", "The page has no meta description");
  else if (len(f.description) > 170 || len(f.description) < 50) add("description", "minor", "technical", `The description is ${len(f.description)} characters; 50 to 170 usually shows in full`);
  if (!f.lang) add("language", "major", "technical", "The html element does not say which language the page is in");
  if (f.h1.length !== 1) add("main-heading", "major", "builder", `The page has ${f.h1.length} main headings (h1); it needs exactly one`);
  else if (!f.h1[0]) add("main-heading", "major", "builder", "The main heading (h1) has no text. If it is a picture or a logo, give it real text.");
  for (const [i, h] of f.headings.entries()) if (i && h.level > f.headings[i - 1].level + 1) { add("heading-order", "minor", "builder", `Heading level jumps from h${f.headings[i - 1].level} to h${h.level} at "${h.text.slice(0, 60)}"`); break; }
  if (target.primaryPhrase) {
    if (f.title && !coversPhrase(f.title, target.primaryPhrase)) add("main-phrase", "major", "technical", `The title does not contain the words people search for: "${target.primaryPhrase}"`);
    if (!coversPhrase(`${f.h1.join(" ")} ${f.intro}`, target.primaryPhrase)) add("main-phrase", "major", "copy", `Neither the main heading nor the text right after it says "${target.primaryPhrase}"`);
  }
  if (f.textInHtml < 0.7) add("text-in-html", "major", "builder", `Only ${Math.round(f.textInHtml * 100)}% of the text is in the page itself; the rest appears after scripts run, and most AI crawlers do not run scripts`);
  for (const i of f.images.filter((x) => x.inFold && x.lazy).slice(0, 3)) add("hero-image", "major", "builder", "A picture at the top of the page loads lazily, which slows down the first view. Remove loading=\"lazy\" from it.", { selector: i.selector });
  const loose = f.images.filter((x) => !x.sized);
  if (loose.length) add("image-size", "minor", "builder", `${loose.length} picture(s) have no width and height, so the page can jump while loading`, { selector: loose[0].selector });

  if (/\b(noindex|none)\b/i.test(f.robots)) add("noindex", "critical", "technical", "The page tells search engines not to list it (noindex)", { launch: true });
  if (/\bnosnippet\b|max-snippet:\s*0\b/i.test(f.robots)) add("no-snippet", "major", "technical", "The page forbids text snippets, which also keeps it out of Google's AI answers", { launch: true });
  let url: URL | null = null;
  try { url = f.canonical ? new URL(f.canonical) : null; } catch { /* relative or broken */ }
  if (!f.canonical) add("canonical", "major", target.domain ? "technical" : "owner", target.domain ? "The page has no canonical address" : "The page has no canonical address because the web address is not known yet", { launch: true });
  else if (!url) add("canonical", "major", "technical", `The canonical address must be a full web address: ${f.canonical}`, { launch: true });
  else if (target.domain && bare(url.hostname) !== bare(target.domain)) add("canonical", "major", "technical", `The canonical address points to ${url.hostname}, not ${target.domain}`, { launch: true });
  const missing = ["og:title", "og:description", "og:image"].filter((k) => !f.og[k]);
  if (missing.length) add("share-tags", "minor", missing.length === 1 && missing[0] === "og:image" && !target.domain ? "owner" : "technical", `Sharing previews are missing ${missing.join(", ")}`, { launch: true });

  const blocks: any[] = [];
  for (const j of f.jsonLd) { try { blocks.push(JSON.parse(j)); } catch { add("structured-data", "major", "technical", "A structured data block is not valid JSON"); } }
  if (!f.jsonLd.length) add("structured-data", "major", "technical", "There is no structured data that says what this business or page is");
  for (const h of hiddenFacts(blocks, f)) add("structured-data", "critical", "technical", `The structured data states something visitors cannot see on the page: ${h}`);

  const left = [...new Set([f.title, f.description, f.text, ...f.jsonLd].flatMap((t) => t.match(PLACEHOLDER) ?? []))];
  if (left.length) add("placeholder", "major", "owner", `Facts still to be filled in: ${left.slice(0, 8).join(", ")}`, { launch: true });
  if (f.scripts.some((s) => PREVIEW_SCRIPT.test(s))) add("preview-script", "major", "builder", "A preview or live-reload script is still in the page", { launch: true });
  return out;
}

export const bare = (host: string) => host.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "");
