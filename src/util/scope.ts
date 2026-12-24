import path from "node:path";

/**
 * Write scopes are globs under a project workspace ("research/market/**").
 * The lease check works on the literal prefix before the first wildcard, by path segment:
 * two scopes overlap when one prefix contains the other.
 */
export function scopePrefix(glob: string): string[] {
  const norm = glob.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  const segs = norm.split("/").filter(Boolean);
  const out: string[] = [];
  for (const s of segs) {
    if (/[*?[{]/.test(s)) break;
    out.push(s);
  }
  return out;
}

export function scopesOverlap(a: string, b: string): boolean {
  const pa = scopePrefix(a), pb = scopePrefix(b);
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) if (pa[i] !== pb[i]) return false;
  return true;
}

export function anyOverlap(as: string[], bs: string[]): [string, string] | null {
  for (const a of as) for (const b of bs) if (scopesOverlap(a, b)) return [a, b];
  return null;
}

/** True when a workspace-relative file path falls inside one of the scopes. */
export function inScope(relPath: string, scopes: string[]): boolean {
  const rel = relPath.replace(/\\/g, "/");
  if (rel.startsWith("../") || path.isAbsolute(rel)) return false;
  const segs = rel.split("/").filter(Boolean);
  return scopes.some((g) => {
    const p = scopePrefix(g);
    if (p.length === 0) return false; // a bare "**" scope is never granted
    if (segs.length < p.length) return false;
    return p.every((s, i) => segs[i] === s);
  });
}
