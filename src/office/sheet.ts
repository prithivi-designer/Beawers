import fs from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

export interface Grid { cols: number; rows: number }

/** Width and height from the file header (PNG or JPEG). */
export function imageSize(file: string): { w: number; h: number } {
  const b = fs.readFileSync(file);
  if (b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  for (let i = 2; i < b.length - 9;) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
    i += m === 0x01 || (m >= 0xd0 && m <= 0xd9) ? 2 : 2 + b.readUInt16BE(i + 2);
  }
  throw new Error(`Cannot read the size of ${path.basename(file)}`);
}

/** The JPG or PNG copy of a saved picture (every saved picture has a JPG next to its WebP), at about 1200 px when there is one. */
export function readable(abs: string): string | null {
  const base = abs.replace(/(-1200|-640)?\.(jpe?g|png|webp)$/i, "");
  return [`${base}-1200.jpg`, `${base}.jpg`, `${base}.png`, `${base}.jpeg`].find((f) => fs.existsSync(f)) ?? null;
}

const embed = (file: string, w: number, h: number) => `<image x="0" y="0" width="${w}" height="${h}" href="data:image/${/\.png$/i.test(file) ? "png" : "jpeg"};base64,${fs.readFileSync(file).toString("base64")}"/>`;
const write = (svg: string, out: string, width: number) => {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { loadSystemFonts: true } }).render().asPng());
  return out;
};

/** The logo sheet with a number on each cell, so the owner can say "number 4". Image tools draw numbers badly; this never misses. */
export function numberedSheet(file: string, grid: Grid, count: number, out: string): string {
  const { w, h } = imageSize(file);
  const cw = w / grid.cols, ch = h / grid.rows, r = Math.min(cw, ch) * 0.075;
  const badges = Array.from({ length: count }, (_, i) => {
    const x = (i % grid.cols) * cw + r * 1.7, y = Math.floor(i / grid.cols) * ch + r * 1.7;
    return `<circle cx="${x}" cy="${y}" r="${r}" fill="#111" stroke="#fff" stroke-width="${r * 0.12}"/><text x="${x}" y="${y + r * 0.38}" font-size="${r * 1.1}" font-family="Helvetica, Arial, sans-serif" font-weight="bold" text-anchor="middle" fill="#fff">${i + 1}</text>`;
  }).join("");
  return write(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${embed(file, w, h)}${badges}</svg>`, out, Math.min(w, 1500));
}

/** One concept cut out of the sheet (index from 0). */
export function sheetCell(file: string, grid: Grid, index: number, out: string): string {
  const { w, h } = imageSize(file);
  const cw = w / grid.cols, ch = h / grid.rows;
  const x = (index % grid.cols) * cw, y = Math.floor(index / grid.cols) * ch;
  return write(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${cw} ${ch}" width="${cw}" height="${ch}">${embed(file, w, h)}</svg>`, out, 700);
}
