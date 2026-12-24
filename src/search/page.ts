import sharp from "sharp";

export interface SearchPageAnswer {
  title: string; description: string; lang: string; canonical: string | null;
  ogTitle: string; ogDescription: string; ogImage: string | null;
  jsonLd: Record<string, unknown>[]; edits?: { find: string; replace: string }[];
  sitemap: string[]; blockAiTraining: boolean;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Everything in the head this step owns: replaced, never doubled. */
const OWNED = /<title\b[^>]*>[\s\S]*?<\/title>|<meta\b(?=[^>]*\b(?:name|property)\s*=\s*["']?(?:description|robots|googlebot|og:[\w:]+|twitter:[\w:]+)["'\s>])[^>]*>|<link\b(?=[^>]*\brel\s*=\s*["']?canonical\b)[^>]*>|<script\b(?=[^>]*ld\+json)[^>]*>[\s\S]*?<\/script>/gi;
const LD_JSON = /<script\b(?=[^>]*ld\+json)[^>]*>[\s\S]*?<\/script>/gi;

/**
 * Puts the search setup into the approved page. The runtime does this itself, so the design cannot be rewritten on the
 * way: the head tags are replaced, and the body changes only through the small edits the specialist sent.
 */
export function composeSearchPage(html: string, a: SearchPageAnswer): string {
  for (const [i, e] of (a.edits ?? []).entries()) {
    const n = html.split(e.find).length - 1;
    if (n !== 1) throw new Error(`edits.${i}: the text in "find" occurs ${n} times in the page; it must occur exactly once.`);
    html = html.replace(e.find, () => e.replace);
  }
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  if (!head) throw new Error("The page has no head element");
  // Styles and scripts are set aside first: a picture inside the CSS can hold its own <title>.
  const kept: string[] = [];
  let inner = head[1].replace(/<(style|script)\b(?![^>]*ld\+json)[^>]*>[\s\S]*?<\/\1>/gi, (m) => `<!--keep:${kept.push(m) - 1}-->`).replace(OWNED, "").replace(/\n\s*\n+/g, "\n");
  const tags = [
    `<title>${esc(a.title)}</title>`,
    `<meta name="description" content="${esc(a.description)}">`,
    a.canonical ? `<link rel="canonical" href="${esc(a.canonical)}">` : "",
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${esc(a.ogTitle)}">`,
    `<meta property="og:description" content="${esc(a.ogDescription)}">`,
    a.canonical ? `<meta property="og:url" content="${esc(a.canonical)}">` : "",
    a.ogImage ? `<meta property="og:image" content="${esc(a.ogImage)}">\n<meta name="twitter:card" content="summary_large_image">` : "",
    ...a.jsonLd.map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, "\\u003c")}</script>`),
  ].filter(Boolean).join("\n");
  // Right after the charset and viewport, so crawlers that read only the start of a page still get it.
  const first = [...inner.matchAll(/<meta\b[^>]*(?:charset|name\s*=\s*["']?viewport)[^>]*>/gi)].at(-1);
  const at = first ? first.index! + first[0].length : 0;
  inner = (inner.slice(0, at) + "\n" + tags + "\n" + inner.slice(at).replace(/^\n/, "")).replace(/<!--keep:(\d+)-->/g, (_, i) => kept[Number(i)]);
  const start = head.index! + head[0].indexOf(">") + 1;
  const body = html.slice(start + head[1].length).replace(LD_JSON, "");
  const top = html.slice(0, start).replace(/<html\b([^>]*)>/i, (_, attrs) => `<html${attrs.replace(/\s+lang\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "")} lang="${esc(a.lang)}">`);
  return top + inner + body;
}

/** The page as a search specialist needs it: every tag and word, without the styles, scripts and drawings that make it long. */
export function pageForSearch(html: string, max = 30000): string {
  const short = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "<style>/* left out */</style>")
    .replace(/<script\b(?![^>]*ld\+json)([^>]*)>[\s\S]*?<\/script>/gi, "<script$1>/* left out */</script>")
    .replace(/<(svg|noscript)\b([^>]*)>[\s\S]*?<\/\1>/gi, "<$1$2><!-- left out --></$1>")
    .replace(/data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+/g, "data:left-out")
    .replace(/\n\s*\n+/g, "\n");
  return short.length > max ? short.slice(0, max) + "\n<!-- the rest is left out -->" : short;
}

/** robots.txt and sitemap.xml, once the web address is known. */
export function crawlerFiles(a: SearchPageAnswer): Record<string, string> {
  if (!a.canonical) return {};
  const origin = new URL(a.canonical).origin;
  // Search and answer crawlers stay welcome either way; only the training crawlers are turned away when the owner asks.
  const training = a.blockAiTraining ? ["GPTBot", "ClaudeBot", "Google-Extended", "CCBot", "Applebot-Extended"].map((b) => `User-agent: ${b}`).join("\n") + "\nDisallow: /\n\n" : "";
  const urls = [...new Set([a.canonical, ...a.sitemap.map((p) => new URL(p, origin + "/").href)])].filter((u) => new URL(u).origin === origin);
  return {
    "robots.txt": `${training}User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n`,
    "sitemap.xml": `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${esc(u)}</loc></url>`).join("\n")}\n</urlset>\n`,
  };
}

/** How much of the picture differs, 0 to 1. A different height counts as a full difference of that strip. */
export async function pictureDifference(a: string, b: string): Promise<number> {
  const load = (f: string) => sharp(f).removeAlpha().resize({ width: 360 }).raw().toBuffer({ resolveWithObject: true });
  const [x, y] = await Promise.all([load(a), load(b)]);
  const rows = Math.min(x.info.height, y.info.height), all = Math.max(x.info.height, y.info.height);
  let off = (all - rows) * 360;
  for (let p = 0, end = rows * 360 * 3; p < end; p += 3) if (Math.max(Math.abs(x.data[p] - y.data[p]), Math.abs(x.data[p + 1] - y.data[p + 1]), Math.abs(x.data[p + 2] - y.data[p + 2])) > 40) off++;
  return off / (all * 360);
}
