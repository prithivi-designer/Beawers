/** Search data tools an agent may have connected. They are optional: web search is always enough to do the work. */
const SEARCH_DATA = /ahrefs|semrush|open ?seo|dataforseo|\bmoz\b|sistrix|serp|keyword|search[-_ ]?console|\bgsc\b|webmaster|llm[-_ ]?pulse|profound|peec|otterly/i;
export const searchDataNames = (names: string[] = []) => names.filter((n) => SEARCH_DATA.test(n) && !/beawers/i.test(n));

/** What a search employee is told about its sources when it claims a task. */
export function searchSourceAdvice(names: string[] = []): string {
  const have = searchDataNames(names);
  return have.length
    ? `You reported search data tools (${have.join(", ")}). Use them for the phrases you shortlisted, not for every idea: they can spend the owner's paid allowance. Use web search for the rest.`
    : "You reported no search data tool, so use web search. That is enough: never state a search volume, and write that demand is unknown.";
}
