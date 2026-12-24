/**
 * Deterministic checklist rules. Code computes these; no model is asked.
 * Rule ids are strings so contracts can reference them from YAML:
 *   min-items:<field>:<n>     array at <field> (dot path) has at least n items
 *   field-present:<field>     value at <field> is a non-empty string / array / number
 *   claims-sourced            every numeric claim is tagged as estimate/hypothesis/assumption or has a source
 *   count-where:<field>:<flag>:<n>  at least n items in array <field> have truthy <flag>
 */
export interface CheckResult { id: string; passed: boolean; detail: string }

type Rule = (out: any) => { passed: boolean; detail: string };

const at = (obj: any, dotted: string) => dotted.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

export const CHECK_RULES = {
  parse(rule: string): Rule | null {
    const [name, ...args] = rule.split(":");
    switch (name) {
      case "min-items": {
        const [field, n] = [args[0], Number(args[1])];
        if (!field || !Number.isFinite(n)) return null;
        return (o) => { const v = at(o, field); const len = Array.isArray(v) ? v.length : 0; return { passed: len >= n, detail: `${field} has ${len}, needs ${n}` }; };
      }
      case "field-present": {
        const field = args[0];
        if (!field) return null;
        return (o) => {
          const v = at(o, field);
          const ok = typeof v === "number" || (typeof v === "string" && v.trim().length > 0) || (Array.isArray(v) && v.length > 0);
          return { passed: ok, detail: ok ? `${field} present` : `${field} missing or empty` };
        };
      }
      case "count-where": {
        const [field, flag, n] = [args[0], args[1], Number(args[2])];
        if (!field || !flag || !Number.isFinite(n)) return null;
        return (o) => { const v = at(o, field); const c = Array.isArray(v) ? v.filter((x) => !!x?.[flag]).length : 0; return { passed: c >= n, detail: `${c} of ${field} have ${flag}, needs ${n}` }; };
      }
      case "claims-sourced":
        return (o) => {
          const bad = (o?.claims ?? []).filter((c: any) => /\d/.test(c.text) && ["measured", "public_source"].includes(c.kind) && !c.source_url);
          return { passed: bad.length === 0, detail: bad.length ? `${bad.length} numeric claims lack a source` : "all numeric claims tagged" };
        };
      default:
        return null;
    }
  },
};

export function runDeterministic(items: { id: string; check: string; rule?: string; appliesTo?: string[] }[], output: unknown, kind?: string): CheckResult[] {
  return items.filter((i) => i.check === "deterministic" && (!i.appliesTo || !kind || i.appliesTo.includes(kind))).map((i) => {
    const rule = CHECK_RULES.parse(i.rule!);
    if (!rule) return { id: i.id, passed: false, detail: `unknown rule ${i.rule}` };
    const r = rule(output);
    return { id: i.id, ...r };
  });
}
