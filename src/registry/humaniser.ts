/**
 * The countable half of the humaniser score (50 of 100 points). The judged half (voice match 25, specificity 25)
 * comes from a different employee. Pass mark: 70 in total. This measures how human the copy reads; it is not an
 * AI-detector result (no reliable free detector exists).
 */
export const STOCK_PHRASES = [
  "unlock", "seamless", "seamlessly", "elevate", "game-changer", "game changer", "cutting-edge", "cutting edge", "revolutionize", "revolutionise",
  "supercharge", "next-level", "next level", "leverage", "empower", "unleash", "delve", "tapestry", "in today's fast-paced world", "in today's digital age",
  "look no further", "take it to the next level", "dive into", "navigate the", "robust", "holistic", "synergy", "elevated", "bespoke experience",
  "whether you're", "not just", "more than just", "ever-evolving", "landscape of", "at the heart of", "it's important to note", "ready to transform",
];

export interface CopyText { sections: { slot: string; text: string }[]; microcopy?: { slot: string; text: string }[]; meta?: { title: string; description: string } }

const words = (t: string) => t.match(/[A-Za-z\u00C0-\u024F\u0900-\u0DFF][A-Za-z\u00C0-\u024F\u0900-\u0DFF'’-]*/g) ?? [];
const sentences = (t: string) => t.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => words(s).length > 0);
const syllables = (w: string) => Math.max(1, (w.toLowerCase().replace(/e$/, "").match(/[aeiouy]+/g) ?? []).length);

export function humaniserMeasurements(copy: CopyText) {
  const text = [...copy.sections.map((s) => s.text), ...(copy.microcopy ?? []).map((s) => s.text), copy.meta?.description ?? ""].join("\n");
  const lower = text.toLowerCase();
  const w = words(text), sents = sentences(text);
  const lens = sents.map((s) => words(s).length);
  const mean = lens.reduce((a, b) => a + b, 0) / Math.max(1, lens.length);
  const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, lens.length));
  const cv = mean ? sd / mean : 0;                                   // how much sentence length varies
  const stockHits = STOCK_PHRASES.filter((p) => lower.includes(p));
  const stockCount = STOCK_PHRASES.reduce((n, p) => n + (lower.split(p).length - 1), 0);
  const per100 = (n: number) => (n / Math.max(1, w.length)) * 100;
  const triplets = (text.match(/\b[\w'-]+, [\w'-]+,? (and|or) [\w'-]+/gi) ?? []).length;      // "fast, simple and reliable"
  const dashes = (text.match(/—|–/g) ?? []).length;
  const syl = w.reduce((a, x) => a + syllables(x), 0);
  const flesch = 206.835 - 1.015 * (w.length / Math.max(1, sents.length)) - 84.6 * (syl / Math.max(1, w.length));
  const specifics = (text.match(/\b\d[\d,.:%]*\b|₹|\$|£|€/g) ?? []).length + (text.match(/(?<![.!?]\s)(?<!^)\b[A-Z][a-z]{2,}/gm) ?? []).length;
  const contractions = (text.match(/\b\w+['’](s|t|re|ve|ll|d|m)\b/gi) ?? []).length;
  const paragraphs = copy.sections.map((s) => words(s.text).length);

  // Points: stock-phrase free 20, natural rhythm 15, plain wording 15 = 50.
  const stockPts = Math.max(0, 20 - stockCount * 4 - Math.round(per100(triplets) * 2) - Math.max(0, dashes - 2));
  const rhythmPts = Math.round(Math.min(1, cv / 0.55) * 11 + (contractions >= 2 ? 2 : contractions ? 1 : 0) + (new Set(paragraphs.map((n) => Math.round(n / 8))).size >= 3 ? 2 : 0));
  const plainPts = Math.round(Math.max(0, Math.min(1, (flesch - 30) / 40)) * 15);
  return {
    words: w.length, sentences: sents.length, meanSentenceWords: Math.round(mean * 10) / 10, sentenceVariation: Math.round(cv * 100) / 100,
    stockPhrasesFound: stockHits, stockPhraseCount: stockCount, triplets, dashes, contractions,
    readingEase: Math.round(flesch), concreteDetails: specifics, concreteDetailsPer100Words: Math.round(per100(specifics) * 10) / 10,
    points: { stockFree: Math.min(20, stockPts), rhythm: Math.min(15, rhythmPts), plainWording: Math.min(15, plainPts) },
    measured: Math.min(20, stockPts) + Math.min(15, rhythmPts) + Math.min(15, plainPts),
  };
}

export const HUMANISER_PASS = 70;
