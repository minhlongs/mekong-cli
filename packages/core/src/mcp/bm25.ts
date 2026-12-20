export interface SearchableDocument {
  readonly id: string;
  readonly text: string;
  readonly tags?: readonly string[];
}

export interface Bm25Hit<T extends SearchableDocument> {
  readonly item: T;
  readonly score: number;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export function bm25Search<T extends SearchableDocument>(
  docs: readonly T[],
  query: string,
  options: { limit?: number; tag?: string; k1?: number; b?: number } = {},
): Bm25Hit<T>[] {
  const limit = options.limit ?? 5;
  const k1 = options.k1 ?? 1.5;
  const b = options.b ?? 0.75;

  const filtered = options.tag ? docs.filter((d) => (d.tags ?? []).includes(options.tag!)) : docs;

  if (filtered.length === 0) return [];

  const queryTerms = tokenize(query);
  if (queryTerms.length === 0) {
    return filtered.slice(0, limit).map((item) => ({ item, score: 1 }));
  }

  const tokenizedDocs = filtered.map((item) => ({
    item,
    tokens: tokenize(item.text),
  }));

  const avgLen =
    tokenizedDocs.reduce((sum, d) => sum + d.tokens.length, 0) / tokenizedDocs.length || 1;
  const docFreq = new Map<string, number>();

  for (const term of new Set(queryTerms)) {
    let df = 0;
    for (const d of tokenizedDocs) {
      if (d.tokens.includes(term)) df++;
    }
    docFreq.set(term, df);
  }

  const scored: Bm25Hit<T>[] = [];
  for (const d of tokenizedDocs) {
    const tfMap = new Map<string, number>();
    for (const tok of d.tokens) {
      tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1);
    }

    let score = 0;
    for (const term of queryTerms) {
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (filtered.length - df + 0.5) / (df + 0.5));
      const denom = tf + k1 * (1 - b + (b * d.tokens.length) / avgLen);
      score += idf * ((tf * (k1 + 1)) / denom);
    }

    if (score > 0) {
      scored.push({ item: d.item, score });
    }
  }

  scored.sort((a, bHit) => bHit.score - a.score);
  return scored.slice(0, limit);
}
