import fs from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function wrap(text: string, max: number, maxLines: number): string[] {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > max) { lines.push(cur); cur = w; } else cur = (cur + " " + w).trim();
    if (lines.length >= maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  if (lines.length === maxLines && words.join(" ").length > lines.join(" ").length) lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, "") + "…";
  return lines;
}

/**
 * A picture of one option, so the owner can choose by sight even when the agent had no image tool.
 * It shows the colours and the words of the option; it is a fallback, never a substitute for generated boards.
 */
export function optionCard(file: string, o: { label: string; title: string; summary?: string; tradeoffs?: string; palette?: string[]; recommended?: boolean }): string {
  const W = 1200, H = 630;
  const pal = (o.palette ?? []).filter((c) => /^#[0-9a-f]{3,8}$/i.test(c)).slice(0, 6);
  const bg = pal[1] ?? "#FAF7F2", ink = "#1b1b1b";
  let y = 70;
  const out: string[] = [`<rect width="${W}" height="${H}" fill="${bg}"/>`];
  out.push(`<text x="60" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="22" fill="#666" letter-spacing="3">${esc(o.label.toUpperCase())}${o.recommended ? "  ·  RECOMMENDED" : ""}</text>`);
  y += 80;
  for (const l of wrap(o.title, 30, 2)) { out.push(`<text x="60" y="${y}" font-family="Georgia, serif" font-size="58" font-weight="bold" fill="${ink}">${esc(l)}</text>`); y += 68; }
  y += 6;
  for (const l of wrap(o.summary ?? "", 74, 5)) { out.push(`<text x="60" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="27" fill="${ink}">${esc(l)}</text>`); y += 38; }
  if (o.tradeoffs) { y += 10; for (const l of wrap(o.tradeoffs, 90, 2)) { out.push(`<text x="60" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="22" fill="#555">${esc(l)}</text>`); y += 32; } }
  pal.forEach((c, i) => out.push(`<rect x="${60 + i * 150}" y="${H - 120}" width="140" height="70" rx="8" fill="${c}" stroke="#00000022"/><text x="${60 + i * 150}" y="${H - 28}" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#444">${esc(c)}</text>`));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${out.join("")}</svg>`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, new Resvg(svg, { font: { loadSystemFonts: true } }).render().asPng());
  return file;
}
