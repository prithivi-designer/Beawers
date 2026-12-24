import { execFile } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { chromium } from "playwright";
import sharp from "sharp";
import { optimize } from "svgo";
import { Resvg } from "@resvg/resvg-js";
import type { Store } from "../store/db.ts";
import type { EventLog } from "../events.ts";
import type { Registry } from "../registry/registry.ts";
import { newId, now, sha256, slugify } from "../util/ids.ts";
import { scopePrefix } from "../util/scope.ts";
import { keychainKey } from "../models/providers/anthropic.ts";
import { drawPicture, PICTURE_SIZES, type PictureSize, studySite } from "./studio.ts";
import { allowsGenerated, allowsStock, type OwnerPhoto, ownerPhotos, photoSource } from "./photos.ts";

/** Office tools an employee can be granted in its contract's allowedTools. */
export const OFFICE_TOOL_IDS = ["capture_page", "study_site", "find_image", "save_image", "save_image_url", "draw_picture", "save_logo", "save_search"] as const;
export type OfficeToolId = (typeof OFFICE_TOOL_IDS)[number];

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const UA = "BeawersAgency/2.0 (local design research)";

/** Refuse anything that is not a public http(s) address, so a worker cannot reach the owner's machine or network. */
async function publicUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`Not a valid web address: ${raw}`); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only http and https addresses are allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  for (const a of addrs) {
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a) || a === "::1" || /^f[cd]/i.test(a) || /^fe80/i.test(a)) {
      throw new Error(`Refused: ${u.hostname} is a private or local address`);
    }
  }
  return u;
}

function unsplashKey(): string | undefined {
  return process.env.BEAWERS_UNSPLASH_KEY || keychainKey("beawers-unsplash");
}

/**
 * The runtime side of the design tools. Workers call these through the office MCP; the runtime does the
 * network and file work, saves into the project, and records every asset with its source and licence.
 */
export class OfficeTools {
  private store: Store;
  private events: EventLog;
  private registry: Registry;
  constructor(store: Store, events: EventLog, registry: Registry) {
    this.store = store;
    this.events = events;
    this.registry = registry;
  }

  private task(taskId: string) {
    const t = this.store.get("SELECT t.*, p.workspace_path FROM task t JOIN project p ON p.id = t.project_id WHERE t.id = ?", taskId);
    if (!t) throw new Error(`Unknown task ${taskId}`);
    if (!["running", "leased"].includes(t.status)) throw new Error(`Task ${taskId} is ${t.status}; tools work only while it runs`);
    return t;
  }

  /** Which office tools this task's employee may use, from its contract. */
  allowed(taskId: string): OfficeToolId[] {
    const t = this.store.get("SELECT agent_id FROM task WHERE id = ?", taskId);
    if (!t) return [];
    const c = this.registry.get(t.agent_id).contract;
    return OFFICE_TOOL_IDS.filter((id) => c.allowedTools.some((g) => g.tool === id));
  }
  private need(t: any, id: OfficeToolId) {
    if (!this.allowed(t.id).includes(id)) throw new Error(`${t.agent_id} is not allowed to use ${id}`);
  }

  /** The task's own folder for files the runtime saves for it: the first write scope, e.g. research/design. */
  private home(t: any): string {
    const scopes: string[] = JSON.parse(t.write_scope_json ?? "[]");
    if (!scopes.length) throw new Error("This task has no folder to save into (reviewers cannot save files)");
    return scopePrefix(scopes[0]).join("/");
  }

  private evidence(t: any, kind: string, ref: string, detail?: string) {
    this.store.run("INSERT INTO task_evidence (id, task_id, kind, ref, detail, at) VALUES (?, ?, ?, ?, ?, ?)", newId("evd"), t.id, kind, ref, detail ?? null, now());
    this.store.run("UPDATE task SET last_agent_at = ? WHERE id = ?", now(), t.id);
  }

  private asset(t: any, rel: string, kind: string, provenance: string, license: string, generator: string | null, prompt?: string) {
    const file = path.join(t.workspace_path, rel);
    this.store.run("INSERT INTO asset (id, project_id, relative_path, kind, provenance, license, generator, prompt_hash, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      newId("ast"), t.project_id, rel, kind, provenance, license, generator, prompt ? sha256(prompt) : null, sha256(fs.readFileSync(file)), now());
  }

  async capturePage(taskId: string, url: string, name?: string) {
    const t = this.task(taskId); this.need(t, "capture_page");
    const u = await publicUrl(url);
    const slug = slugify(name ?? `${u.hostname}${u.pathname}`).slice(0, 50);
    const relDir = path.posix.join(this.home(t), "captures", slug);
    const dir = path.join(t.workspace_path, relDir);
    fs.mkdirSync(dir, { recursive: true });
    const browser = await chromium.launch();
    const files: string[] = [];
    let title = "";
    try {
      for (const vp of [{ n: "desktop", w: 1440, h: 900 }, { n: "mobile", w: 390, h: 844 }]) {
        const page = await browser.newPage({ viewport: { width: vp.w, height: vp.h }, userAgent: UA });
        await page.goto(u.href, { waitUntil: "domcontentloaded", timeout: 30000 });
        await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
        title ||= await page.title();
        for (const [kind, full] of [["fold", false], ["full", true]] as const) {
          const f = path.join(dir, `${vp.n}-${kind}.jpg`);
          const height = full ? Math.min(await page.evaluate(() => document.documentElement.scrollHeight), 8000) : vp.h;
          await page.screenshot({ path: f, type: "jpeg", quality: 70, clip: { x: 0, y: 0, width: vp.w, height } });
          files.push(f);
          this.asset(t, path.relative(t.workspace_path, f), "reference-capture", `capture:${u.href}`, "reference only, not for reuse", "playwright");
        }
        await page.close();
      }
    } finally { await browser.close(); }
    this.evidence(t, "capture", u.href, JSON.stringify({ folder: relDir, title }));
    fs.writeFileSync(path.join(dir, "source.json"), JSON.stringify({ url: u.href, title, capturedAt: now(), capturedBy: t.agent_id }, null, 2));
    this.events.emit("tool.capture_page", { node: t.node_id, role: t.agent_id, url: u.href }, t.project_id, t.id);
    return { url: u.href, title, folder: relDir, screenshots: files, note: "Open the screenshots with the Read tool. Captures are for reference only and are never reused in the site." };
  }

  /**
   * Keep the results of a search the agent ran with its own tools. The runtime cannot see that search, so this is the
   * agent's record of it, with the date, the country and the addresses, for the reviewer and the owner to check.
   */
  saveSearch(taskId: string, p: { phrase: string; country: string; source: string; results?: { title: string; url: string }[]; questions?: string[]; volume?: number | null; difficulty?: number | null; note?: string }) {
    const t = this.task(taskId); this.need(t, "save_search");
    if (/^\s*(beawers|claude|chatgpt|gpt|memory|my own|own knowledge|training|guess|estimate|none)\b/i.test(p.source)) throw new Error("source must name the search engine or data tool you really used, for example web search, Ahrefs or Search Console");
    const results = (p.results ?? []).filter((r) => /^https?:\/\/[^\s/]+\.[^\s/]+/.test(r.url));
    const measured = typeof p.volume === "number";
    if (results.length < 3 && !measured) throw new Error("Save at least 3 results with their full web addresses (or the number a search data tool gave)");
    if (measured && /^\s*(web ?search|google|bing|duckduckgo|brave)\s*$/i.test(p.source)) throw new Error("A results page does not show search volume. Leave volume out, or name the data tool the number came from.");
    const rec = { phrase: p.phrase.trim(), country: p.country.trim(), source: p.source.trim(), date: now().slice(0, 10), results, questions: p.questions ?? [], volume: p.volume ?? null, difficulty: p.difficulty ?? null, note: p.note ?? null };
    const rel = path.posix.join(this.home(t), "searches", `${slugify(`${rec.phrase} ${rec.country} ${rec.source}`).slice(0, 60)}-${sha256(`${rec.phrase}|${rec.country}|${rec.source}`).slice(0, 8)}.json`);
    fs.mkdirSync(path.dirname(path.join(t.workspace_path, rel)), { recursive: true });
    fs.writeFileSync(path.join(t.workspace_path, rel), JSON.stringify(rec, null, 2) + "\n");
    // The same search saved twice is one piece of evidence, brought up to date.
    const ref = `${rec.source}: ${rec.phrase} (${rec.country})`;
    this.store.run("DELETE FROM task_evidence WHERE task_id = ? AND kind = 'search' AND ref = ?", t.id, ref);
    this.evidence(t, "search", ref, JSON.stringify({ file: rel, source: rec.source, phrase: rec.phrase, volume: rec.volume }));
    this.events.emit("tool.save_search", { node: t.node_id, role: t.agent_id, phrase: rec.phrase, source: rec.source }, t.project_id, t.id);
    return { saved: rel, date: rec.date, results: results.length, note: "Use what you saved in your answer. Cite the result addresses for any fact you take from them." };
  }

  /** Scroll a live site like a visitor and show what it does on the way down: contact sheets plus measured motion. */
  async studySite(taskId: string, url: string, name?: string) {
    const t = this.task(taskId); this.need(t, "study_site");
    const u = await publicUrl(url);
    const relDir = path.posix.join(this.home(t), "studies", slugify(name ?? u.hostname).slice(0, 50));
    const { title, facts, pictures } = await studySite(u.href, path.join(t.workspace_path, relDir), UA);
    for (const f of pictures) this.asset(t, path.relative(t.workspace_path, f), "reference-capture", `capture:${u.href}`, "reference only, not for reuse", "playwright");
    this.evidence(t, "study", u.href, JSON.stringify({ folder: relDir, title }));
    fs.writeFileSync(path.join(t.workspace_path, relDir, "source.json"), JSON.stringify({ url: u.href, title, facts, capturedAt: now(), capturedBy: t.agent_id }, null, 2));
    this.events.emit("tool.study_site", { node: t.node_id, role: t.agent_id, url: u.href }, t.project_id, t.id);
    return { url: u.href, title, folder: relDir, facts, previews: pictures,
      note: "The pictures show the page from top to bottom while it was scrolled, on desktop and phone. In facts, 'moved' counts elements that changed by themselves at that point and 'redraws' counts canvas or 3D drawing. Study the principle; never copy the page." };
  }

  async findImages(taskId: string, query: string, count = 8, orientation?: "landscape" | "portrait" | "square") {
    const t = this.task(taskId); this.need(t, "find_image");
    this.stockAllowed(t);
    const results: any[] = [];
    const n = Math.min(Math.max(count, 1), 20);
    const key = unsplashKey();
    if (key) {
      const q = new URL("https://api.unsplash.com/search/photos");
      q.searchParams.set("query", query); q.searchParams.set("per_page", String(n));
      if (orientation) q.searchParams.set("orientation", orientation === "square" ? "squarish" : orientation);
      const r = await fetch(q, { headers: { Authorization: `Client-ID ${key}`, "Accept-Version": "v1" } });
      if (r.ok) for (const p of ((await r.json()) as any).results ?? []) results.push({
        source: "unsplash", id: p.id, title: p.alt_description ?? p.description ?? "", creator: p.user?.name, width: p.width, height: p.height,
        thumb: p.urls?.small, license: "Unsplash License (free to use, credit appreciated)", credit: `Photo by ${p.user?.name} on Unsplash`,
      });
    }
    const o = new URL("https://api.openverse.org/v1/images/");
    o.searchParams.set("q", query); o.searchParams.set("page_size", String(n)); o.searchParams.set("license_type", "commercial,modification");
    if (orientation) o.searchParams.set("aspect_ratio", orientation === "landscape" ? "wide" : orientation === "portrait" ? "tall" : "square");
    const r = await fetch(o, { headers: { "User-Agent": UA } });
    if (r.ok) for (const p of ((await r.json()) as any).results ?? []) results.push({
      source: "openverse", id: p.id, title: p.title ?? "", creator: p.creator, width: p.width, height: p.height, thumb: p.thumbnail,
      license: `CC ${String(p.license ?? "").toUpperCase()} ${p.license_version ?? ""}`.trim(), credit: p.attribution ?? `${p.title} by ${p.creator}`,
    });
    this.events.emit("tool.find_image", { node: t.node_id, role: t.agent_id, query, found: results.length }, t.project_id, t.id);
    return {
      query, results,
      sources: key ? ["unsplash", "openverse"] : ["openverse"],
      note: key ? "Pick by id, then call beawers_save_image." : "Openverse only. Add a free Unsplash key to search Unsplash as well. Pick by id, then call beawers_save_image.",
    };
  }

  /** Download one image by its id (metadata is looked up again here, never taken from the worker), resize and record it. */
  async saveImage(taskId: string, source: "openverse" | "unsplash", id: string, name: string) {
    const t = this.task(taskId); this.need(t, "save_image");
    this.stockAllowed(t);
    let url: string, license: string, credit: string;
    if (source === "unsplash") {
      const key = unsplashKey();
      if (!key) throw new Error("No Unsplash key is set");
      const r = await fetch(`https://api.unsplash.com/photos/${encodeURIComponent(id)}`, { headers: { Authorization: `Client-ID ${key}` } });
      if (!r.ok) throw new Error(`Unsplash photo ${id} not found`);
      const p: any = await r.json();
      url = p.urls.raw + "&w=2400&fm=jpg&q=85";
      license = "Unsplash License"; credit = `Photo by ${p.user?.name} on Unsplash (${p.links?.html})`;
      if (p.links?.download_location) fetch(p.links.download_location, { headers: { Authorization: `Client-ID ${key}` } }).catch(() => {}); // Unsplash asks apps to report downloads
    } else {
      const r = await fetch(`https://api.openverse.org/v1/images/${encodeURIComponent(id)}/`, { headers: { "User-Agent": UA } });
      if (!r.ok) throw new Error(`Openverse image ${id} not found`);
      const p: any = await r.json();
      url = p.url; license = `CC ${String(p.license).toUpperCase()} ${p.license_version ?? ""} (${p.license_url})`.trim(); credit = p.attribution ?? `${p.title} by ${p.creator} (${p.foreign_landing_url})`;
    }
    const out = await this.store_(t, url, name, `${source}:${id}`, license, credit, source);
    this.evidence(t, "image", `${source}:${id}`, JSON.stringify({ license, files: out.saved }));
    return out;
  }

  /** Save an image or video a media tool produced (by its URL), recorded as generated. */
  async saveImageUrl(taskId: string, url: string, name: string, generator: string, license = "generated for this project", prompt?: string) {
    const t = this.task(taskId); this.need(t, "save_image_url");
    if (/^\s*(beawers|claude|svg|hand|drawn|self|me|none)\b/i.test(generator)) throw new Error("generator must name the image tool that made this picture. To draw a picture yourself, use beawers_draw_picture.");
    if (!this.isPictureStage(t) && !allowsGenerated(photoSource(this.store, t.project_id))) throw new Error("The owner does not want AI-generated pictures on this site. Use the photo sources named in your brief, or draw the picture with beawers_draw_picture.");
    const out = await this.store_(t, url, name, `generated:${generator}`, license, `Generated with ${generator}${prompt ? `. Prompt: ${prompt}` : ""}`, generator, prompt);
    this.evidence(t, "generated", url, JSON.stringify({ generator, prompt: prompt ?? null, files: out.saved }));
    return out;
  }

  private stockAllowed(t: any) {
    if (!allowsStock(photoSource(this.store, t.project_id))) throw new Error("The owner does not want stock photos on this site. Use the owner's own photos, or draw the picture with beawers_draw_picture.");
  }

  /**
   * Draw a picture in code (HTML, SVG, canvas or 3D) and save it like any other picture. Works for every agent, with or
   * without an image tool. The source is kept, so a change is a few replacements instead of a new drawing.
   */
  async drawPicture(taskId: string, p: { name: string; size: PictureSize; html?: string; from?: string; edits?: { find: string; replace: string }[]; alsoPhone?: boolean }) {
    const t = this.task(taskId); this.need(t, "draw_picture");
    let html = p.html ?? "";
    if (p.from) {
      const file = path.resolve(t.workspace_path, p.from);
      if (!/^(design\/pictures|assets\/images)\/.+\.html$/.test(path.posix.normalize(p.from)) || !file.startsWith(path.resolve(t.workspace_path) + path.sep) || !fs.existsSync(file)) throw new Error(`There is no drawing at ${p.from}. Use the source path beawers_draw_picture returned.`);
      html = fs.readFileSync(file, "utf8");
      for (const [i, e] of (p.edits ?? []).entries()) {
        const n = html.split(e.find).length - 1;
        if (n !== 1) throw new Error(`edits.${i}: the text in "find" occurs ${n} times in the drawing; it must occur exactly once`);
        html = html.replace(e.find, () => e.replace);
      }
    }
    if (html.trim().length < 80) throw new Error("Send the drawing as a complete HTML document in html, or name an earlier drawing in from");
    const size = PICTURE_SIZES[p.size];
    if (!size) throw new Error(`size must be one of ${Object.keys(PICTURE_SIZES).join(", ")}`);
    const jobs: [string, readonly [number, number]][] = [[p.name, size]];
    if (p.alsoPhone) jobs.push([`${p.name}-phone`, PICTURE_SIZES.phone]);
    // Draw everything first, so nothing is saved when one size fails.
    const drawn: { name: string; png: Buffer }[] = [];
    for (const [name, [width, height]] of jobs) drawn.push({ name, png: await drawPicture(html, { width, height }, t.workspace_path) });
    const pictures: { path: string; saved: string[] }[] = [];
    for (const d of drawn) {
      const saved = await this.writePicture(t, d.png, "image/png", d.name, "drawn:code", "owned by the client", t.agent_id);
      pictures.push({ path: saved.find((f) => f.endsWith(".jpg"))!, saved });
    }
    const source = pictures[0].path.replace(/\.jpg$/, ".html");
    fs.writeFileSync(path.join(t.workspace_path, source), html);
    this.evidence(t, "drawn", pictures[0].path, JSON.stringify({ source, files: pictures.flatMap((x) => x.saved) }));
    if (pictures[1]) this.evidence(t, "drawn", pictures[1].path, JSON.stringify({ source, files: pictures[1].saved }));
    this.events.emit("tool.draw_picture", { node: t.node_id, role: t.agent_id, files: pictures.map((x) => x.path) }, t.project_id, t.id);
    return { picture: pictures[0].path, phonePicture: pictures[1]?.path, source, previews: pictures.map((x) => path.join(t.workspace_path, x.path)),
      note: "LOOK at the picture before you go on. To improve it, call again with from (the source path) and edits instead of sending the whole drawing again. Use the picture path in your answer." };
  }

  /** The owner's own photos, copied into the project so every design role can use them. */
  async addPhotos(project: { id: string; workspace_path: string }, photos: { path: string; note?: string }[]): Promise<OwnerPhoto[]> {
    const out: OwnerPhoto[] = [];
    const t = { project_id: project.id, workspace_path: project.workspace_path };
    for (const p of photos) {
      const { buf, type } = await this.fetchPicture(p.path);
      if (type.startsWith("video/")) throw new Error(`${p.path} is a video; add photos only`);
      const name = p.path.startsWith("data:") ? "photo" : path.basename(p.path.split(/[?#]/)[0]).replace(/\.\w+$/, "") || "photo";
      const saved = await this.writePicture(t, buf, type, name, "owner", "owned by the client", "owner", undefined, "assets/photos");
      out.push({ path: saved.find((f) => f.endsWith(".jpg"))!, note: p.note });
    }
    return [...ownerPhotos(this.store, project.id), ...out];
  }

  private isPictureStage(t: any): boolean {
    const run = this.store.get("SELECT graph_json FROM workflow_run WHERE id = ?", t.workflow_run_id);
    return !!run && JSON.parse(run.graph_json).nodes.some((n: any) => n.id === t.node_id && n.images === "required");
  }

  /** A public web address, or a picture an agent made on this computer: a data: URL or the full path of an image file. */
  private async fetchPicture(raw: string): Promise<{ buf: Buffer; type: string }> {
    const data = raw.match(/^data:(image\/(?:png|jpe?g|webp));base64,(.+)$/s);
    if (data) return { buf: Buffer.from(data[2], "base64"), type: data[1] };
    if (path.isAbsolute(raw)) {
      // Only real bitmap files, and only their re-encoded pixels are kept, so this cannot copy other files into a project.
      if (!/\.(png|jpe?g|webp)$/i.test(raw) || !fs.existsSync(raw)) throw new Error(`No PNG, JPG or WebP file at ${raw}`);
      if (fs.statSync(raw).size > MAX_IMAGE_BYTES) throw new Error("File is over 15 MB");
      const buf = fs.readFileSync(raw);
      const format = (await sharp(buf).metadata().catch(() => null))?.format;
      if (!format || !["png", "jpeg", "webp"].includes(format)) throw new Error("That file is not a PNG, JPG or WebP picture");
      return { buf, type: `image/${format}` };
    }
    const r = await fetch(await publicUrl(raw), { headers: { "User-Agent": UA }, redirect: "follow" });
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    return { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get("content-type") ?? "" };
  }

  private async store_(t: any, rawUrl: string, name: string, provenance: string, license: string, credit: string, generator: string, prompt?: string) {
    const { buf, type } = await this.fetchPicture(rawUrl);
    // Design pictures are kept apart from the files the site uses.
    const saved = await this.writePicture(t, buf, type, name, provenance, license, generator, prompt);
    fs.appendFileSync(path.join(t.workspace_path, "assets", "CREDITS.md"), `- ${saved[0]}: ${credit}. Licence: ${license}.\n`);
    this.events.emit("tool.save_image", { node: t.node_id, role: t.agent_id, files: saved, license }, t.project_id, t.id);
    return { saved, license, credit, note: "Use these paths in the page (relative to the project). The credit is recorded in assets/CREDITS.md." };
  }

  /** Resize, compress and record one picture. Returns the project paths of every size and format. */
  private async writePicture(t: any, buf: Buffer, type: string, name: string, provenance: string, license: string, generator: string, prompt?: string, folder?: string): Promise<string[]> {
    if (buf.length > MAX_IMAGE_BYTES) throw new Error("File is over 15 MB");
    const relDir = folder ?? (this.isPictureStage(t) ? `design/pictures/${t.node_id}` : "assets/images");
    // Never overwrite: an earlier picture may already be approved, or be the better round.
    const base = slugify(name).slice(0, 46);
    let slug = base;
    for (let i = 2; [".webp", ".jpg", ".html"].some((x) => fs.existsSync(path.join(t.workspace_path, relDir, slug + x))); i++) slug = `${base}-v${i}`;
    const dir = path.join(t.workspace_path, relDir);
    fs.mkdirSync(dir, { recursive: true });
    const saved: string[] = [];
    if (type.startsWith("video/")) {
      const rel = path.posix.join("assets/video", `${slug}.${type.split("/")[1] || "mp4"}`);
      fs.mkdirSync(path.join(t.workspace_path, "assets/video"), { recursive: true });
      fs.writeFileSync(path.join(t.workspace_path, rel), buf);
      this.asset(t, rel, "video", provenance, license, generator, prompt);
      saved.push(rel);
    } else {
      const img = sharp(buf).rotate();
      const meta = await img.metadata();
      if (!meta.width) throw new Error("That file is not an image");
      if (meta.format === "svg") throw new Error("Save a PNG, JPG or WebP picture here, not an SVG drawing");
      for (const [w, suffix] of [[2400, ""], [1200, "-1200"], [640, "-640"]] as const) {
        if (suffix && meta.width < w) continue;
        for (const fmt of ["webp", "jpg"] as const) {
          const rel = path.posix.join(relDir, `${slug}${suffix}.${fmt}`);
          const pipe = sharp(buf).rotate().resize({ width: Math.min(w, meta.width), withoutEnlargement: true });
          await (fmt === "webp" ? pipe.webp({ quality: 80 }) : pipe.jpeg({ quality: 82, mozjpeg: true })).toFile(path.join(t.workspace_path, rel));
          this.asset(t, rel, "image", provenance, license, generator, prompt);
          saved.push(rel);
        }
      }
    }
    return saved;
  }

  /**
   * Save a logo drawn as SVG: clean it, export PNG sizes, a favicon, PDF, and light/dark previews the designer
   * can look at. The vector stays the master file.
   */
  async saveLogo(taskId: string, name: string, svg: string, variant = "primary") {
    const t = this.task(taskId); this.need(t, "save_logo");
    const src = String(svg).trim();
    if (!/^<svg[\s>]/i.test(src.replace(/^<\?xml[^>]*>\s*/i, ""))) throw new Error("The logo must be one <svg> document");
    if (/<script|<foreignObject|\son\w+=|href=["']https?:/i.test(src)) throw new Error("Logos cannot contain scripts, foreignObject, event handlers or external links");
    const clean = optimize(src, { multipass: true }).data;
    const relDir = path.posix.join("brand", "logo", slugify(name).slice(0, 40), variant);
    const dir = path.join(t.workspace_path, relDir);
    fs.mkdirSync(dir, { recursive: true });
    const out: Record<string, string> = {};
    const save = (file: string, data: Buffer | string) => { fs.writeFileSync(path.join(dir, file), data); out[file] = path.posix.join(relDir, file); this.asset(t, out[file], "logo", "drawn", "owned by the client", t.agent_id); };
    save("logo.svg", clean);
    const png = (s: string, width: number) => Buffer.from(new Resvg(s, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: true } }).render().asPng());
    for (const w of [1024, 512, 180, 64, 32, 16]) save(`logo-${w}.png`, png(clean, w));
    const vb = clean.match(/viewBox=["']([\d.\s-]+)["']/)?.[1]?.split(/\s+/).map(Number) ?? [0, 0, 512, 512];
    const [, , vw, vh] = vb;
    const onBg = (bg: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${vw * 1.6}" height="${vh * 1.6}" viewBox="0 0 ${vw * 1.6} ${vh * 1.6}"><rect width="100%" height="100%" fill="${bg}"/><g transform="translate(${vw * 0.3} ${vh * 0.3})">${clean.replace(/^<svg/, "<svg")}</g></svg>`;
    save("preview-light.png", png(onBg("#ffffff"), 800));
    save("preview-dark.png", png(onBg("#111111"), 800));
    // Favicon check: the 16 px render, scaled up so the designer can judge it.
    save("preview-favicon.png", await sharp(png(clean, 16)).resize(256, 256, { kernel: "nearest" }).png().toBuffer());
    // Black-and-white reproduction check.
    save("preview-mono.png", await sharp(png(clean, 512)).grayscale().threshold(140).png().toBuffer());
    // Vector PDF via Chromium's print; EPS needs Inkscape, used only if installed.
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`<html><body style="margin:0">${clean}</body></html>`);
      save("logo.pdf", await page.pdf({ width: `${vw}px`, height: `${vh}px`, printBackground: true, pageRanges: "1" }));
    } finally { await browser.close(); }
    const eps = await new Promise<boolean>((resolve) => execFile("inkscape", [path.join(dir, "logo.svg"), "--export-type=eps", `--export-filename=${path.join(dir, "logo.eps")}`], { timeout: 60000 }, (e) => resolve(!e)));
    if (eps) { out["logo.eps"] = path.posix.join(relDir, "logo.eps"); this.asset(t, out["logo.eps"], "logo", "drawn", "owned by the client", t.agent_id); }
    this.evidence(t, "logo", relDir, JSON.stringify({ name, variant }));
    this.events.emit("tool.save_logo", { node: t.node_id, role: t.agent_id, name, variant, files: Object.keys(out).length }, t.project_id, t.id);
    return {
      files: out, folder: relDir,
      previews: ["preview-light.png", "preview-dark.png", "preview-favicon.png", "preview-mono.png"].map((f) => path.join(dir, f)),
      eps: eps ? "saved" : "skipped: Inkscape is not installed",
      note: "Open the previews with the Read tool to validate the logo at small size, in black and white, and on light and dark backgrounds.",
    };
  }
}
