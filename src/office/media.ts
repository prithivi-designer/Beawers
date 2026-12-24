import { execFile } from "node:child_process";

/** An MCP server the user's Claude Code can already use that makes images, video or audio. */
export interface MediaServer { name: string; tools: string }

export const MEDIA = /magnific|image|video|flux|comfy|fal\b|replicate|stability|ideogram|midjourney|runway|luma|kling|dall|recraft|leonardo|pika|heygen|clip|audio|music/i;
let cache: { at: number; servers: MediaServer[] } | null = null;

/** True when any tool or server name the agent reported looks like an image, video or logo generator. */
export const reportsMedia = (names: string[] = []) => names.some((n) => MEDIA.test(n)) || makesImages(names);
/**
 * True when the agent can make a new picture: an image MCP such as Magnific, or an agent with image generation built in.
 * Tools that only find, read or save pictures do not count, and neither do Beawers' own tools.
 */
const MAKES_IMAGES = /magnific|flux|comfy|\bfal\b|replicate|stability|ideogram|midjourney|dall|recraft|leonardo|imagen|banana|firefly|seedream|image[-_ ]?(gen|creat|mak|edit|model)|(gen|creat|mak)\w*[-_ ]?images?|gpt[-_ ]?image/i;
const NOT_A_MAKER = /beawers|stock|search|upscale/i;
export const makesImages = (names: string[] = []) => names.some((n) => MAKES_IMAGES.test(n) && !NOT_A_MAKER.test(n));
export const mediaNames = (names: string[] = []) => names.filter((n) => MEDIA.test(n));

/** Claude Code turns a server name into its tool prefix: anything but letters, digits, _ and - becomes _. */
export const toolPrefix = (name: string) => `mcp__${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/**
 * Asks Claude Code which MCP servers are connected (`claude mcp list`) and keeps the ones that look like media
 * generators. Cached for an hour. BEAWERS_MEDIA_SERVERS (comma-separated names) overrides the detection.
 */
export async function mediaServers(bin = process.env.BEAWERS_CLAUDE_BIN ?? "claude"): Promise<MediaServer[]> {
  if (process.env.BEAWERS_MEDIA_SERVERS !== undefined) {
    return process.env.BEAWERS_MEDIA_SERVERS.split(",").map((s) => s.trim()).filter(Boolean).map((name) => ({ name, tools: toolPrefix(name) }));
  }
  if (cache && Date.now() - cache.at < 3600_000) return cache.servers;
  const out = await new Promise<string>((resolve) => {
    execFile(bin, ["mcp", "list"], { timeout: 60_000, cwd: "/tmp" }, (_e, stdout) => resolve(String(stdout ?? "")));
  });
  const servers: MediaServer[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^(.+?): .* - ✔ Connected/);
    if (m && MEDIA.test(m[1])) servers.push({ name: m[1], tools: toolPrefix(m[1]) });
  }
  cache = { at: Date.now(), servers };
  return servers;
}
