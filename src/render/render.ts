import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "playwright";
import { collectSearchFacts, searchFindings, type SearchFacts, type SearchTarget } from "../search/check.ts";
import { sha256 } from "../util/ids.ts";
import { BROWSER_ARGS, checkMotion, type MotionFacts, type MotionMoment } from "./motion.ts";

const require = createRequire(import.meta.url);
const AXE_SOURCE = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

export const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "tablet", width: 1024, height: 768 },
  { name: "mobile", width: 390, height: 844 },
] as const;
export type ViewportName = (typeof VIEWPORTS)[number]["name"];

/** Stock AI phrasing the copy checklist bans (from the spec; extend in one place). */
export const BANNED_PHRASES = ["unlock", "seamless", "elevate", "in today's fast-paced world", "revolutionize", "game-changer", "cutting-edge", "unleash", "supercharge", "next-level"];

export interface RenderFinding {
  check: string; severity: "critical" | "major" | "minor"; blocking: boolean;
  viewport?: ViewportName; selector?: string; bbox?: { x: number; y: number; w: number; h: number }; description: string;
  /** Search findings: who can put it right. */
  fixBy?: "builder" | "copy" | "technical" | "owner";
  /** Fine for judging the design, but the site must not go live with it. */
  launch?: boolean;
}
export interface Screenshot { viewport: ViewportName; kind: "fold" | "full"; file: string; sha256: string }
/** What the page really uses at desktop size: share of the text per font family, and share of area or text per colour. */
export interface MeasuredStyle { fonts: { family: string; share: number; selector: string }[]; h1Font: string; backgrounds: { hex: string; share: number; selector: string }[]; textColors: { hex: string; share: number; selector: string }[] }
export interface DesignTokens { colors: { hex: string }[]; fonts: { display: string; body: string; accent?: string | null } }
export interface RenderManifest {
  source: string; renderedAt: string; screenshots: Screenshot[]; findings: RenderFinding[];
  console: string[]; networkFailures: string[]; blocking: number; style?: MeasuredStyle; search?: SearchFacts;
  /** Only for a page with an approved motion plan. Strip files show the page while it is scrolled. */
  motion?: { facts: Record<string, MotionFacts>; strips: { viewport: ViewportName; file: string }[]; megabytes: number };
}

// One shared browser; concurrent renders share the same launch (two launches would orphan one).
let browser: Promise<Browser> | null = null;
async function getBrowser(): Promise<Browser> {
  if (browser) { const b = await browser.catch(() => null); if (b?.isConnected()) return b; }
  browser = chromium.launch({ args: BROWSER_ARGS });
  return browser;
}
export async function closeRenderer() { const b = browser; browser = null; if (b) await (await b.catch(() => null))?.close().catch(() => {}); }

async function measureStyle(page: Page): Promise<MeasuredStyle> {
  return page.evaluate(() => {
    const sel = (el: Element) => (el.id ? `#${el.id}` : el.tagName.toLowerCase() + (el.getAttribute("class") ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join(""));
    const first = (el: Element) => getComputedStyle(el).fontFamily.split(",")[0].replace(/["']/g, "").trim().toLowerCase();
    /** Solid colours only: a see-through layer or a picture has no single colour to compare. */
    const solid = (c: string) => { const m = c.match(/^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/); return m && (m[4] === undefined || Number(m[4]) > 0.95) ? "#" + [m[1], m[2], m[3]].map((x) => Math.round(Number(x)).toString(16).padStart(2, "0")).join("") : null; };
    const tally = (into: Map<string, { n: number; selector: string; top: number }>, key: string, n: number, el: Element) => { const e = into.get(key) ?? { n: 0, selector: "", top: 0 }; e.n += n; if (n > e.top) { e.top = n; e.selector = sel(el); } into.set(key, e); };
    const fonts = new Map(), text = new Map(), bg = new Map();
    // Screen area is counted once per point, for the element that actually paints it.
    const W = document.documentElement.clientWidth, H = Math.min(document.documentElement.scrollHeight, 12000);
    for (const el of document.querySelectorAll("body, body *")) {
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (!r.width || !r.height || cs.visibility === "hidden" || cs.display === "none") continue;
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent!.trim()).join("").length;
      if (own) { tally(fonts, first(el), own, el); const c = solid(cs.color); if (c) tally(text, c, own, el); }
    }
    const painter = (x: number, y: number): [string, Element] | null => {
      for (const el of document.elementsFromPoint(x, y)) {
        if (/^(img|picture|video|canvas|svg|path|circle|rect|g|use|text|polygon|line|ellipse)$/i.test(el.tagName)) return null;
        const cs = getComputedStyle(el);
        if (cs.backgroundImage !== "none") return null;
        const c = solid(cs.backgroundColor);
        if (c) return [c, el];
        if (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent") return null;
      }
      return ["#ffffff", document.documentElement];
    };
    const view = innerHeight;
    for (let top = 0; top < H; top += view) {
      scrollTo({ top, behavior: "instant" as ScrollBehavior });
      const offset = scrollY;
      for (let y = top + 20; y < Math.min(top + view, H); y += 40) for (let x = 20; x < W; x += 40) { const p = painter(x, y - offset); if (p) tally(bg, p[0], 1, p[1]); }
    }
    scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
    const out = (m: Map<string, any>) => { const total = [...m.values()].reduce((s, e) => s + e.n, 0) || 1; return [...m].map(([k, e]) => ({ k, share: Math.round((e.n / total) * 1000) / 1000, selector: e.selector })).sort((a, b) => b.share - a.share).slice(0, 24); };
    const h1 = document.querySelector("h1");
    return {
      fonts: out(fonts).map(({ k, ...e }) => ({ family: k, ...e })), h1Font: h1 ? first(h1) : "",
      backgrounds: out(bg).map(({ k, ...e }) => ({ hex: k, ...e })), textColors: out(text).map(({ k, ...e }) => ({ hex: k, ...e })),
    };
  });
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
export const colourDistance = (a: string, b: string) => { const x = rgb(a), y = rgb(b); return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]); };
const family = (f: string) => f.split(",")[0].replace(/["']/g, "").trim().toLowerCase();
/** Closer than this (of 441) reads as the same colour. */
const SAME_COLOUR = 28;

/**
 * Compares what the page uses with what the owner approved. Pure measurement: a small amount of anything is allowed,
 * a font or colour that covers a real share of the page is reported with where it is.
 */
export function driftFindings(style: MeasuredStyle, lock: DesignTokens): RenderFinding[] {
  const out: RenderFinding[] = [];
  const add = (check: string, selector: string, description: string) => out.push({ check, severity: "major", blocking: true, viewport: "desktop", selector, description });
  const allowed = [lock.fonts.display, lock.fonts.body, lock.fonts.accent].filter(Boolean).map((f) => family(f!));
  for (const f of style.fonts) if (f.share > 0.05 && !allowed.includes(f.family)) add("approved-font", f.selector, `${Math.round(f.share * 100)}% of the text uses "${f.family}", which is not an approved font (${allowed.join(", ")})`);
  if (style.h1Font && !allowed.includes(style.h1Font)) add("approved-font", "h1", `The main heading uses "${style.h1Font}", not the approved display font "${family(lock.fonts.display)}"`);
  const palette = lock.colors.map((c) => c.hex.toLowerCase());
  const known = (hex: string) => palette.some((p) => colourDistance(p, hex) <= SAME_COLOUR);
  for (const c of style.backgrounds) if (c.share > 0.04 && !known(c.hex)) add("approved-colour", c.selector, `${Math.round(c.share * 100)}% of the page background is ${c.hex}, which is not in the approved palette (${palette.join(", ")})`);
  for (const c of style.textColors) if (c.share > 0.08 && !known(c.hex)) add("approved-colour", c.selector, `${Math.round(c.share * 100)}% of the text is ${c.hex}, which is not in the approved palette (${palette.join(", ")})`);
  return out;
}

/** Where the page will live in its project, so that ../../assets/... works before the page is moved there. */
export interface PageSite { workspace: string; path: string }
const SITE = "http://site.beawers";
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", woff2: "font/woff2", glb: "model/gltf-binary", mp4: "video/mp4", webm: "video/webm" };

/** Opens the page at its project address. Only the project's own assets and brand files are served next to it. */
function pageOpener(htmlFile: string, site?: PageSite) {
  return async (page: Page) => {
    let url = pathToFileURL(htmlFile).href;
    if (site) {
      url = `${SITE}/${site.path}`;
      await page.route(`${SITE}/**`, (route) => {
        const rel = decodeURIComponent(new URL(route.request().url()).pathname).slice(1);
        if (rel === site.path) return route.fulfill({ path: htmlFile, contentType: "text/html; charset=utf-8" });
        const file = path.resolve(site.workspace, rel), type = MIME[path.extname(rel).slice(1).toLowerCase()];
        const own = ["assets", "brand"].some((d) => file.startsWith(path.resolve(site.workspace, d) + path.sep));
        return own && type && fs.existsSync(file) ? route.fulfill({ path: file, contentType: type }) : route.fulfill({ status: 404, body: "" });
      });
    }
    await page.goto(url, { waitUntil: "load", timeout: 30000 });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
  };
}

/** Patterns that make a page look AI-made and can be counted. The Design Critic decides what they mean. */
const aiLook = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  const seen = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const heads = [...document.querySelectorAll("h1,h2,h3")].filter(seen);
  const labels = heads.filter((h) => { const p = h.previousElementSibling; if (!p || !seen(p)) return false; const c = getComputedStyle(p), t = p.textContent!.trim(); return t.length > 0 && t.length < 40 && parseFloat(c.fontSize) < 17 && parseFloat(c.letterSpacing) > 0.5 && (c.textTransform === "uppercase" || t === t.toUpperCase()); });
  if (labels.length >= 2) out.push(`${labels.length} headings have a small spaced capital label above them`);
  const numbers = [...document.querySelectorAll("section *, main *")].filter((e) => !e.children.length && /^(0\d|\d\d)[.\/]?$/.test(e.textContent!.trim()) && seen(e));
  if (numbers.length >= 3) out.push(`${numbers.length} decorative numbers such as "${numbers[0].textContent!.trim()}"`);
  const rows = [...document.querySelectorAll("section *, main *")].filter((e) => {
    const k = [...e.children].filter(seen).map((x) => x.getBoundingClientRect());
    return k.length >= 3 && k.length <= 4 && k[0].width > 180 && k[0].height > 120 && k.every((r) => Math.abs(r.width - k[0].width) < 4 && Math.abs(r.top - k[0].top) < 4) && [...e.children].every((x) => x.querySelector("h3,h4,p"));
  });
  if (rows.length) out.push(`${rows.length} row${rows.length > 1 ? "s" : ""} of three or four equal cards`);
  const h1 = document.querySelector("h1"), part = h1 && [...h1.querySelectorAll("em,i,span,strong")].find((x) => { const a = getComputedStyle(x), b = getComputedStyle(h1); return x.textContent!.trim() && x.textContent!.trim() !== h1.textContent!.trim() && (a.color !== b.color || a.fontStyle !== b.fontStyle || a.backgroundClip === "text"); });
  if (part) out.push(`one part of the main headline ("${part.textContent!.trim().slice(0, 30)}") is set in another colour or in italics`);
  const shapes = [...document.querySelectorAll("main > section, main > * > section, body > section")].filter(seen).map((s) => { const h = s.querySelector("h2,h3"); if (!h) return ""; const r = h.getBoundingClientRect(), p = s.getBoundingClientRect(); return `${getComputedStyle(h).textAlign}|${Math.round((r.left - p.left) / 40)}|${Math.round((r.top - p.top) / 40)}|${getComputedStyle(h).fontSize}`; });
  const same = shapes.filter((x, i) => x && x === shapes[i - 1]).length;
  if (same >= 2) out.push(`${same + 1} sections place their heading in exactly the same way`);
  return out;
});

/**
 * Render a self-contained HTML page at the three spec viewports, take screenshots and run the
 * deterministic checks (no model). Blocking findings send the work back before any critic sees it.
 */
export async function renderPage(htmlFile: string, outDir: string, lock?: DesignTokens | null, o: { site?: PageSite; motion?: MotionMoment[]; search?: SearchTarget } = {}): Promise<RenderManifest> {
  fs.mkdirSync(outDir, { recursive: true });
  const b = await getBrowser();
  const findings: RenderFinding[] = [];
  const consoleErrors: string[] = [];
  const networkFailures: string[] = [];
  const screenshots: Screenshot[] = [];
  const open = pageOpener(htmlFile, o.site);
  let style: MeasuredStyle | undefined;
  let search: SearchFacts | undefined;

  for (const vp of VIEWPORTS) {
    const ctx = await b.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    if (vp.name === "desktop") {
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
      page.on("pageerror", (e) => consoleErrors.push(String(e.message)));
      page.on("requestfailed", (r) => networkFailures.push(`${r.url()} (${r.failure()?.errorText})`));
      page.on("response", (r) => { if (r.status() >= 400) networkFailures.push(`${r.url()} (HTTP ${r.status()})`); });
    }
    await open(page);
    await page.addStyleTag({ content: "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}" });

    const facts = await page.evaluate((banned: string[]) => {
      const sel = (el: Element) => {
        if (el.id) return `#${el.id}`;
        const cls = (el.getAttribute("class") ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("");
        return el.tagName.toLowerCase() + cls;
      };
      const box = (el: Element) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) }; };
      const de = document.documentElement;
      const overflow = de.scrollWidth > de.clientWidth + 1;
      const wide = overflow ? [...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > de.clientWidth + 1).slice(0, 5).map((el) => ({ selector: sel(el), bbox: box(el) })) : [];
      const brokenImages = [...document.images].filter((i) => i.complete && i.naturalWidth === 0).map((i) => ({ selector: sel(i), src: i.currentSrc || i.src, bbox: box(i) }));
      const noAlt = [...document.images].filter((i) => !i.hasAttribute("alt")).map((i) => ({ selector: sel(i), bbox: box(i) }));
      const fontErrors = [...document.fonts].filter((f) => f.status === "error").map((f) => f.family);
      const small = [...document.querySelectorAll("a, button, [role=button], input, select")].filter((el) => {
        const r = el.getBoundingClientRect(); return r.width > 0 && (r.width < 44 || r.height < 44);
      }).slice(0, 8).map((el) => ({ selector: sel(el), bbox: box(el) }));
      const text = (document.body?.innerText ?? "").toLowerCase();
      const phrases = banned.filter((p) => new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(text));
      const fam = (el: Element | null) => (el ? getComputedStyle(el).fontFamily.split(",")[0].replace(/["']/g, "").trim().toLowerCase() : "");
      const h1font = fam(document.querySelector("h1")), bodyfont = fam(document.body);
      const h1 = document.querySelectorAll("h1").length;
      const lorem = /lorem ipsum/i.test(text);
      return { overflow, wide, brokenImages, noAlt, fontErrors, small, phrases, h1, lorem, h1font, bodyfont, height: de.scrollHeight };
    }, BANNED_PHRASES);

    if (facts.overflow) for (const w of facts.wide.length ? facts.wide : [{ selector: "html", bbox: undefined as any }])
      findings.push({ check: "horizontal-overflow", severity: "critical", blocking: true, viewport: vp.name, selector: w.selector, bbox: w.bbox, description: `Content wider than the ${vp.width}px viewport` });
    if (vp.name === "desktop") {
      for (const i of facts.brokenImages) findings.push({ check: "broken-image", severity: "critical", blocking: true, viewport: vp.name, selector: i.selector, bbox: i.bbox, description: `Image failed to load: ${i.src}` });
      for (const i of facts.noAlt) findings.push({ check: "missing-alt", severity: "major", blocking: false, viewport: vp.name, selector: i.selector, bbox: i.bbox, description: "Image has no alt attribute" });
      for (const f of facts.fontErrors) findings.push({ check: "font-loading", severity: "major", blocking: true, viewport: vp.name, description: `Font "${f}" failed to load` });
      for (const p of facts.phrases) findings.push({ check: "banned-phrase", severity: "major", blocking: true, viewport: vp.name, description: `Stock AI phrase in copy: "${p}"` });
      if (facts.lorem) findings.push({ check: "placeholder-copy", severity: "major", blocking: true, viewport: vp.name, description: "Lorem ipsum placeholder text" });
      const DEFAULT_FONTS = ["inter", "roboto", "arial", "helvetica", "helvetica neue", "system-ui", "-apple-system", "segoe ui", "sans-serif", "ui-sans-serif", "sf pro text", "sf pro display", "open sans"];
      if (facts.h1font && facts.h1font === facts.bodyfont && DEFAULT_FONTS.includes(facts.h1font)) {
        findings.push({ check: "default-type", severity: "major", blocking: false, viewport: vp.name, description: `One default font (${facts.h1font}) is used for headings and body text. Choose a type pairing made for this brand.` });
      }
      if (facts.h1 !== 1) findings.push({ check: "h1-count", severity: "minor", blocking: false, viewport: vp.name, description: `Page has ${facts.h1} h1 elements (expected 1)` });

      search = await collectSearchFacts(page, fs.readFileSync(htmlFile, "utf8"));
      findings.push(...searchFindings(search, o.search));

      style = await measureStyle(page);
      if (lock) findings.push(...driftFindings(style, lock));

      for (const d of await aiLook(page)) findings.push({ check: "ai-look", severity: "minor", blocking: false, viewport: vp.name, description: d });

      // axe-core accessibility run; serious and critical rules block (contrast is "serious").
      await page.addScriptTag({ content: AXE_SOURCE });
      const axe: any = await page.evaluate(async () => (window as any).axe.run(document, { resultTypes: ["violations"] }));
      for (const v of axe.violations) {
        const blocking = v.impact === "serious" || v.impact === "critical";
        for (const n of v.nodes.slice(0, 3)) findings.push({ check: `axe:${v.id}`, severity: blocking ? "critical" : "minor", blocking, viewport: vp.name, selector: String(n.target?.[0] ?? ""), description: `${v.help} (${v.impact})` });
      }
    }
    if (vp.name === "mobile") for (const s of facts.small) findings.push({ check: "tap-target", severity: "minor", blocking: false, viewport: vp.name, selector: s.selector, bbox: s.bbox, description: "Tap target smaller than 44×44 px" });

    const fold = path.join(outDir, `${vp.name}-fold.jpg`);
    await page.screenshot({ path: fold, type: "jpeg", quality: 70 });
    screenshots.push({ viewport: vp.name, kind: "fold", file: fold, sha256: sha256(fs.readFileSync(fold)) });
    const full = path.join(outDir, `${vp.name}-full.jpg`);
    await page.screenshot({ path: full, type: "jpeg", quality: 60, fullPage: true, clip: { x: 0, y: 0, width: vp.width, height: Math.min(facts.height, 6000) } });
    screenshots.push({ viewport: vp.name, kind: "full", file: full, sha256: sha256(fs.readFileSync(full)) });
    await ctx.close();
  }
  if (consoleErrors.length) findings.push({ check: "console-errors", severity: "critical", blocking: true, viewport: "desktop", description: `Console errors: ${consoleErrors.slice(0, 3).join(" | ")}` });
  for (const n of networkFailures.slice(0, 5)) findings.push({ check: "network-failure", severity: "major", blocking: true, viewport: "desktop", description: `Request failed: ${n}` });

  let motion: RenderManifest["motion"];
  if (o.motion?.length) {
    const m = await checkMotion(b, open, o.motion);
    findings.push(...m.findings);
    motion = { facts: m.facts, megabytes: m.megabytes, strips: m.strips.map((s) => {
      const file = path.join(outDir, `motion-${s.viewport}.jpg`);
      fs.writeFileSync(file, s.data);
      return { viewport: s.viewport, file };
    }) };
  }

  const manifest: RenderManifest = {
    source: htmlFile, renderedAt: new Date().toISOString(), screenshots, findings, console: consoleErrors, networkFailures,
    blocking: findings.filter((f) => f.blocking).length, style, search, motion,
  };
  fs.writeFileSync(path.join(outDir, "render-manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}
