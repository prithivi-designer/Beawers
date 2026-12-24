import fs from "node:fs";
import sharp from "sharp";

/** A chat app may refuse a tool result over about 1 MB, so all pictures of one answer share this many bytes (before base64). */
const TOTAL = 650_000;

/** Pictures as MCP image content, made smaller only when together they would be too big to send. The files on disk stay as they are. */
export async function fitImages(files: string[]): Promise<{ type: "image"; data: string; mimeType: string }[]> {
  const raw = files.map((f) => fs.readFileSync(f));
  const share = raw.reduce((n, b) => n + b.length, 0) <= TOTAL ? Infinity : TOTAL / files.length;
  return Promise.all(raw.map(async (buf, i) => {
    if (buf.length <= share) return { type: "image" as const, data: buf.toString("base64"), mimeType: /\.png$/i.test(files[i]) ? "image/png" : /\.webp$/i.test(files[i]) ? "image/webp" : "image/jpeg" };
    let out = buf;
    for (const [width, quality] of [[1400, 80], [1100, 74], [900, 68], [700, 60], [520, 50], [360, 40]]) {
      out = await sharp(buf).resize({ width, withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality }).toBuffer();
      if (out.length <= share) break;
    }
    return { type: "image" as const, data: out.toString("base64"), mimeType: "image/jpeg" };
  }));
}
