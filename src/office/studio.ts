import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import sharp from "sharp";
import { BROWSER_ARGS, filmStrip, type MotionFacts, walkPage, watchMotion } from "../render/motion.ts";

/** Libraries and fonts a drawing or a page may load. */
export const CDN_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "unpkg.com"];
/** Project files a drawing may use, by their project path (for example assets/photos/front.jpg). */
const PROJECT_FILES = /^(assets|brand|design\/pictures)\/[^?#]+\.(png|jpe?g|webp|svg|woff2?|glb|gltf|hdr|json)$/i;
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml", woff: "font/woff", woff2: "font/woff2", glb: "model/gltf-binary", gltf: "model/gltf+json", hdr: "application/octet-stream", json: "application/json" };
const ORIGIN = "http://drawing.beawers";

/** Picture sizes a designer can ask for by name. */
export const PICTURE_SIZES = { sheet: [1500, 1000], desktop: [1440, 900], phone: [390, 844], strip: [1800, 700], square: [1200, 1200] } as const;
export type PictureSize = keyof typeof PICTURE_SIZES;

/**
 * Turns a drawing written in HTML, SVG, canvas or WebGL into a picture. The drawing runs in an empty browser that can
 * reach this project's own pictures and the font and library hosts above, and nothing else.
 */
export async function drawPicture(html: string, size: { width: number; height: number }, workspace: string): Promise<Buffer> {
  const browser = await chromium.launch({ args: BROWSER_ARGS });
  try {
    const page = await browser.newPage({ viewport: size, deviceScaleFactor: size.width < 800 ? 2 : 1, reducedMotion: "no-preference" });
    const problems = new Set<string>();
    page.on("pageerror", (e) => problems.add(`error in the drawing: ${e.message}`));
    await page.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      if (u.origin === ORIGIN) {
        const rel = decodeURIComponent(u.pathname).slice(1);
        if (rel === "") return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
        const file = path.resolve(workspace, rel);
        if (PROJECT_FILES.test(rel) && file.startsWith(path.resolve(workspace) + path.sep) && fs.existsSync(file)) return route.fulfill({ body: fs.readFileSync(file), contentType: TYPES[path.extname(rel).slice(1).toLowerCase()], headers: { "access-control-allow-origin": "*" } });
        if (rel !== "favicon.ico") problems.add(`there is no project picture at ${rel}`);
        return route.abort();
      }
      if (["data:", "blob:"].includes(u.protocol) || (u.protocol === "https:" && CDN_HOSTS.includes(u.hostname))) return route.continue();
      problems.add(`${u.hostname} cannot be used in a drawing (allowed: project pictures, data: URLs, ${CDN_HOSTS.join(", ")})`);
      return route.abort();
    });
    await page.goto(ORIGIN + "/", { waitUntil: "load", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.race([(window as any).drawn, new Promise((r) => setTimeout(r, 10_000))])); // optional promise for drawings that take time
    await page.waitForTimeout(500);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (over > 1) problems.add(`the drawing is ${over}px wider than the picture`);
    if (problems.size) throw new Error(`The picture was not saved:\n- ${[...problems].slice(0, 6).join("\n- ")}`);
    const png = await page.screenshot({ type: "png" });
    const { channels } = await sharp(png).stats();
    if (channels.slice(0, 3).every((c) => c.stdev < 2)) throw new Error("The picture was not saved: it is one flat colour, so nothing was drawn");
    return png;
  } finally { await browser.close(); }
}

/** Opens a live site, scrolls it like a visitor on desktop and phone, and reports what moves and how. */
export async function studySite(url: string, outDir: string, userAgent?: string): Promise<{ title: string; facts: { desktop: MotionFacts; phone: MotionFacts; fonts: string[]; sections: number }; pictures: string[] }> {
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ args: BROWSER_ARGS });
  try {
    const visit = async (width: number, height: number, stops: number, cols: number, cell: number, name: string) => {
      const page = await browser.newPage({ viewport: { width, height }, userAgent });
      await watchMotion(page);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1000);
      const title = await page.title();
      const { fonts, sections } = await page.evaluate(() => ({
        fonts: [...new Set([...document.querySelectorAll("h1,h2,h3,p,a,button")].slice(0, 300).map((e) => getComputedStyle(e).fontFamily.split(",")[0].replace(/["']/g, "").trim()))].slice(0, 6),
        sections: document.querySelectorAll("section, main > div, body > div > div").length,
      }));
      const walk = await walkPage(page, stops);
      const file = path.join(outDir, name);
      fs.writeFileSync(file, await filmStrip(walk.frames, cols, cell));
      await page.close();
      return { title, fonts, sections, facts: walk.facts, file };
    };
    const [d, p] = await Promise.all([visit(1440, 900, 9, 3, 480, "scroll-desktop.jpg"), visit(390, 844, 5, 5, 260, "scroll-phone.jpg")]);
    return { title: d.title, facts: { desktop: d.facts, phone: p.facts, fonts: d.fonts, sections: d.sections }, pictures: [d.file, p.file] };
  } finally { await browser.close(); }
}
