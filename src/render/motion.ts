import type { Browser, Page } from "playwright";
import sharp from "sharp";
import type { RenderFinding, ViewportName } from "./render.ts";

/** Lets a headless browser draw WebGL without a graphics card. */
export const BROWSER_ARGS = ["--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"];

/** One planned movement, copied from the approved page design into the design lock. */
export interface MotionMoment { id: string; section: string; trigger: string; what: string; uses3d: boolean; reducedMotion: string; phone: string }

/** What a page does while a visitor scrolls it. Facts only; an agent decides whether the motion is any good. */
export interface MotionFacts {
  /** Changes with nobody touching the page. */
  idle: boolean;
  /** For each stop on the way down: how many elements moved, faded or changed shape, and how many times a canvas was redrawn. */
  stops: { y: number; moved: number; redraws: number }[];
  webgl: boolean; canvases: number; videos: number; sticky: number; reachesEnd: boolean; height: number; libraries: string[];
}

/** Runs in the page before its own scripts: counts canvas redraws and notes the kind of canvas. */
const WATCH = () => {
  const w = window as any;
  w.__bw = { redraws: 0, webgl: false };
  const get = HTMLCanvasElement.prototype.getContext as any;
  (HTMLCanvasElement.prototype as any).getContext = function (type: string, ...rest: any[]) {
    const ctx = get.call(this, type, ...rest);
    if (ctx && /webgl/.test(type)) w.__bw.webgl = true;
    return ctx;
  };
  for (const [P, names] of [[(window as any).WebGLRenderingContext, ["drawArrays", "drawElements"]], [(window as any).WebGL2RenderingContext, ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"]], [(window as any).CanvasRenderingContext2D, ["drawImage", "fill", "stroke", "fillRect"]]] as const) {
    for (const n of names) { const f = P?.prototype?.[n]; if (f) P.prototype[n] = function (...a: any[]) { w.__bw.redraws++; return f.apply(this, a); }; }
  }
};
export const watchMotion = (page: Page) => page.addInitScript(WATCH);

/** The look of every element that scrolling alone cannot change. */
const LOOKS = () => [...document.querySelectorAll("body *")].slice(0, 1500).map((el) => { const c = getComputedStyle(el); return `${c.transform}|${c.translate}|${c.rotate}|${c.scale}|${c.opacity}|${c.clipPath}|${c.filter}|${c.strokeDashoffset}`; });

/** Share of the pixels that differ between two screenshots. */
export async function pixelChange(a: Buffer, b: Buffer): Promise<number> {
  const raw = (x: Buffer) => sharp(x).resize({ width: 320 }).greyscale().raw().toBuffer();
  const [p, q] = [await raw(a), await raw(b)];
  let n = 0;
  for (let i = 0; i < Math.min(p.length, q.length); i++) if (Math.abs(p[i] - q[i]) > 14) n++;
  return n / Math.max(1, p.length);
}

const shot = (page: Page) => page.screenshot({ type: "jpeg", quality: 70 });

/** Scrolls a page to its end the way a visitor does, with a mouse wheel, looking at it at `stops` places. */
export async function walkPage(page: Page, stops: number): Promise<{ facts: MotionFacts; frames: Buffer[] }> {
  const view = page.viewportSize()!;
  await page.mouse.move(view.width / 2, view.height / 2);
  const first = await shot(page);
  await page.waitForTimeout(700);
  const idle = (await pixelChange(first, await shot(page))) > 0.002;
  const frames = [first];
  const list: MotionFacts["stops"] = [];
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const step = Math.max(200, Math.min(height - view.height, 14_000) / Math.max(1, stops - 1));
  for (let i = 1; i < stops; i++) {
    const before = await page.evaluate(LOOKS);
    const drawn = await page.evaluate(() => (window as any).__bw?.redraws ?? 0);
    for (let k = 0; k < 4; k++) { await page.mouse.wheel(0, step / 4); await page.waitForTimeout(60); }
    await page.waitForTimeout(450);
    const after = await page.evaluate(LOOKS);
    const now = await page.evaluate(() => ({ y: scrollY, drawn: (window as any).__bw?.redraws ?? 0 }));
    list.push({ y: Math.round(now.y), moved: after.filter((x, n) => before[n] !== undefined && x !== before[n]).length, redraws: now.drawn - drawn });
    frames.push(await shot(page));
  }
  const atEnd = () => page.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 8);
  for (let i = 0; i < 40 && !(await atEnd()); i++) { await page.mouse.wheel(0, 1500); await page.waitForTimeout(80); }
  const reachesEnd = await atEnd();
  const rest = await page.evaluate(() => {
    const w = window as any, src = [...document.scripts].map((s) => s.src).join(" ");
    const has = (name: string, there: unknown, file: RegExp) => (there || file.test(src) ? name : "");
    return {
      webgl: !!w.__bw?.webgl, canvases: document.querySelectorAll("canvas").length, videos: document.querySelectorAll("video").length,
      sticky: [...document.querySelectorAll("body *")].filter((el) => getComputedStyle(el).position === "sticky").length,
      libraries: [has("GSAP", w.gsap, /gsap/i), has("ScrollTrigger", w.ScrollTrigger, /scrolltrigger/i), has("Three.js", w.THREE || w.__THREE__, /three(\.module|\.min|@)/i), has("Lenis", w.lenis || document.documentElement.classList.contains("lenis"), /lenis/i)].filter(Boolean),
    };
  });
  return { facts: { idle, stops: list, reachesEnd, height, ...rest }, frames };
}

/** Pictures of one walk, laid out in reading order on one sheet. */
export async function filmStrip(frames: Buffer[], cols: number, cellWidth: number): Promise<Buffer> {
  const cells = await Promise.all(frames.map((f) => sharp(f).resize({ width: cellWidth }).toBuffer({ resolveWithObject: true })));
  const h = cells[0].info.height, gap = 12, rows = Math.ceil(cells.length / cols);
  return sharp({ create: { width: cols * cellWidth + (cols + 1) * gap, height: rows * h + (rows + 1) * gap, channels: 3, background: "#808080" } })
    .composite(cells.map((c, i) => ({ input: c.data, left: gap + (i % cols) * (cellWidth + gap), top: gap + Math.floor(i / cols) * (h + gap) }))).jpeg({ quality: 74 }).toBuffer();
}

const moves = (f: MotionFacts) => f.idle || f.stops.some((s) => s.moved > 0 || s.redraws > 0);
const MB = 1024 * 1024;

/**
 * Tests the built page's motion against the approved motion plan: it moves on desktop and phone, the visitor can always
 * scroll to the end, it is still and complete when the visitor asked for less motion, it works without 3D, and it is not heavy.
 */
export async function checkMotion(browser: Browser, open: (page: Page) => Promise<void>, plan: MotionMoment[]): Promise<{ findings: RenderFinding[]; facts: Record<string, MotionFacts>; strips: { viewport: ViewportName; data: Buffer }[]; megabytes: number }> {
  const findings: RenderFinding[] = [];
  const add = (check: string, severity: RenderFinding["severity"], blocking: boolean, viewport: ViewportName, description: string) => findings.push({ check, severity, blocking, viewport, description });
  const visit = async (viewport: ViewportName, width: number, height: number, how: { reduce?: boolean; no3d?: boolean }, look: (page: Page, errors: string[], bytes: () => Promise<number>) => Promise<void>) => {
    const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: how.reduce ? "reduce" : "no-preference" });
    try {
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const sizes: Promise<number>[] = [];
      page.on("response", (r) => sizes.push(r.body().then((b) => b.length, () => Number(r.headers()["content-length"] ?? 0))));
      await watchMotion(page);
      if (how.no3d) await page.addInitScript(() => { const get = HTMLCanvasElement.prototype.getContext as any; (HTMLCanvasElement.prototype as any).getContext = function (t: string, ...r: any[]) { return /webgl|webgpu/.test(t) ? null : get.call(this, t, ...r); }; });
      await open(page);
      await page.waitForTimeout(600);
      await look(page, errors, async () => (await Promise.all(sizes)).reduce((a, b) => a + b, 0));
    } finally { await ctx.close(); }
  };
  const facts: Record<string, MotionFacts> = {}, strips: { viewport: ViewportName; data: Buffer }[] = [];
  let megabytes = 0;
  // Something the visitor would see without pressing anything.
  const visible = plan.some((m) => ["load", "scroll", "ambient"].includes(m.trigger));

  await Promise.all([
    ...([["desktop", 1440, 900, 6, 3, 460], ["mobile", 390, 844, 6, 6, 230]] as const).map(([name, w, h, stops, cols, cell]) => visit(name, w, h, {}, async (page, errors, loaded) => {
      const walk = await walkPage(page, stops);
      facts[name] = walk.facts;
      strips.push({ viewport: name, data: await filmStrip(walk.frames, cols, cell) });
      if (errors.length) add("motion-errors", "critical", true, name, `Errors while the page moved: ${[...new Set(errors)].slice(0, 3).join(" | ")}`);
      if (!walk.facts.reachesEnd) add("scroll-blocked", "critical", true, name, "A visitor using the mouse wheel cannot reach the end of the page. Never take over scrolling.");
      if (visible && !moves(walk.facts)) add("motion-missing", "major", true, name, `The approved plan has motion (${plan.map((m) => m.id).join(", ")}), but nothing on the page moved while it loaded and was scrolled to the end`);
      if (name === "desktop") {
        const bytes = await loaded();
        megabytes = Math.round((bytes / MB) * 10) / 10;
        if (bytes > 5 * MB) add("page-weight", "major", bytes > 12 * MB, name, `The page loads ${megabytes} MB. Keep it under 5 MB: smaller pictures and 3D files, and load what is below the first screen later.`);
      }
    })),
    visit("desktop", 1440, 900, { reduce: true }, async (page) => {
      const a = await shot(page);
      await page.waitForTimeout(900);
      const share = await pixelChange(a, await shot(page));
      if (share > 0.01) add("reduced-motion", "major", true, "desktop", "The page keeps moving for a visitor who asked for reduced motion. Show a still version instead.");
      const hidden = await page.evaluate(() => {
        const gone = (el: Element | null): boolean => { for (let e = el; e && e !== document.body; e = e.parentElement) if (Number(getComputedStyle(e).opacity) < 0.1) return true; return false; };
        return [...document.querySelectorAll("h1,h2,h3,p,li,a,button")].filter((el) => el.textContent!.trim() && (el as HTMLElement).offsetWidth > 1 && !el.closest("[aria-hidden=true],[hidden],dialog,details:not([open])") && gone(el)).slice(0, 4).map((el) => `"${el.textContent!.trim().slice(0, 40)}"`);
      });
      if (hidden.length) add("hidden-content", "critical", true, "desktop", `With reduced motion this text never appears: ${hidden.join(", ")}`);
    }),
    visit("mobile", 390, 844, { no3d: true }, async (page, errors) => {
      if (errors.length) add("no-3d-fallback", "major", true, "mobile", `On a device without 3D the page breaks: ${errors[0]}. Check for WebGL first and show a still picture instead.`);
    }),
  ]);
  return { findings, facts, strips, megabytes };
}
