/**
 * Lightweight text similarity used by the `similar-descriptions` rule.
 * Cosine similarity over unigram + bigram term frequencies. Deliberately
 * dependency free; callers can plug in an embedding based function instead.
 */

const STOP = new Set(["a", "an", "the", "of", "to", "for", "and", "or", "in", "on", "with", "by", "from", "this", "that", "is", "are", "be"]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t));
}

export function termVector(text: string): Map<string, number> {
  const tokens = tokenize(text);
  const vec = new Map<string, number>();
  const bump = (k: string) => vec.set(k, (vec.get(k) ?? 0) + 1);
  for (let i = 0; i < tokens.length; i++) {
    bump(tokens[i]);
    if (i + 1 < tokens.length) bump(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return vec;
}

export function vectorNorm(vec: Map<string, number>): number {
  let sum = 0;
  for (const v of vec.values()) sum += v * v;
  return Math.sqrt(sum);
}

export function cosineWithNorms(a: Map<string, number>, normA: number, b: Map<string, number>, normB: number): number {
  if (!normA || !normB) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [k, v] of small) {
    const w = large.get(k);
    if (w) dot += v * w;
  }
  return dot / (normA * normB);
}

export function cosine(a: Map<string, number>, b: Map<string, number>): number {
  return cosineWithNorms(a, vectorNorm(a), b, vectorNorm(b));
}

export type SimilarityFn = (a: string, b: string) => number;

export const lexicalSimilarity: SimilarityFn = (a, b) => cosine(termVector(a), termVector(b));
