/**
 * Deterministic text analysis shared by indexing and querying. No model, no
 * language detection: lowercase, Unicode word split, stopwords, a light suffix
 * stemmer. The same function runs on both sides, so it only has to be consistent.
 */

const STOPWORDS = new Set(
  "a an and are as at be but by can could do does for from has have how i if in into is it its me my of on or our please should so some than that the their them then there these this those to us was we what when where which while who will with would you your find show give get need want looking look search me".split(
    " ",
  ),
);

export function stem(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  return w;
}

export function tokenize(text: string, options: { keepStopwords?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const raw of text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw || raw.length > 64) continue;
    if (!options.keepStopwords && STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

/** Weighted term frequencies for a document built from weighted fields. */
export function termFrequencies(fields: { text: string; weight: number }[]): { terms: Record<string, number>; length: number } {
  const terms: Record<string, number> = {};
  let length = 0;
  for (const f of fields) {
    for (const t of tokenize(f.text)) {
      terms[t] = (terms[t] ?? 0) + f.weight;
      length += f.weight;
    }
  }
  return { terms, length };
}
