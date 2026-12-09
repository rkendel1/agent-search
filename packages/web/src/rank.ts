import type { ProviderResult } from "./contract.js";

/**
 * Deterministic, explainable ranking. No model, no randomness, no global quality scores.
 *
 * Web results keep the provider's order, with two adjustments that are recorded on each
 * result: exact duplicates are removed (the first occurrence stays), and a domain that has
 * already filled `maxPerDomain` places is deferred so other sources get a look in. Nothing
 * is reordered by popularity or by a guess about quality.
 *
 * Combined results are a stable merge of the two lists: each source keeps its own order.
 * Independently verified index resources come first, in their own tier; then, at each
 * step, the head with the better query-term coverage (computed by us, identically for both
 * sources) is taken. Provider scores never take part in the merge: they are on the
 * provider's own scale and are reported, not compared.
 */

const TRACKING = /^(utm_[a-z0-9_]+|gclid|dclid|fbclid|msclkid|mc_cid|mc_eid|yclid|_hsenc|_hsmi)$/i;

/**
 * Conservative URL normalization for duplicate detection: http(s) only; scheme and host
 * lower-cased and default ports dropped (by URL parsing); fragment removed; well-known
 * tracking parameters removed. Path, trailing slash, query order and "www." are kept:
 * changing them can name a different page.
 */
export function canonicalUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  u.hash = "";
  const keep = [...u.searchParams].filter(([k]) => !TRACKING.test(k));
  if (keep.length !== [...u.searchParams].length) {
    u.search = "";
    for (const [k, v] of keep) u.searchParams.append(k, v);
  }
  return u.href;
}

/** A looser key used only to flag possible duplicates, never to merge them. */
export function nearKey(url: string): string {
  const u = new URL(url);
  const host = u.hostname.replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "") || "/";
  return `${host}${path}${u.search}`;
}

const STOP = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "is", "it", "of", "on", "or", "the", "to", "what", "when", "where", "which", "who", "why", "with"]);

export function terms(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t && !STOP.has(t)))];
}

export interface TermMatch {
  matchedTerms: string[];
  /** Matched distinct query terms / distinct query terms, 0..1, rounded to 3 places. */
  coverage: number;
  titleMatches: number;
}

export function termMatch(queryTerms: readonly string[], title: string | undefined, text: string | undefined): TermMatch {
  if (!queryTerms.length) return { matchedTerms: [], coverage: 0, titleMatches: 0 };
  const titleTerms = new Set(terms(title ?? ""));
  const all = new Set([...titleTerms, ...terms(text ?? "")]);
  const matched = queryTerms.filter((t) => all.has(t));
  return { matchedTerms: matched, coverage: Math.round((matched.length / queryTerms.length) * 1000) / 1000, titleMatches: queryTerms.filter((t) => titleTerms.has(t)).length };
}

export interface RankedWebResult {
  result: ProviderResult;
  /** Where the provider put it. */
  providerRank: number;
  /** Ranks of exact duplicates that were removed in its favour. */
  duplicateRanks: number[];
  /** URL of an earlier result that differs only by scheme, "www." or a trailing slash. Not merged. */
  possibleDuplicateOf?: string;
  match: TermMatch;
  adjustments: string[];
}

export interface WebRankOptions {
  /** Places one domain may take before further results from it are deferred. Default 2; 0 disables. */
  maxPerDomain?: number;
}

export function rankWeb(results: readonly ProviderResult[], q: string, options: WebRankOptions = {}): { ranked: RankedWebResult[]; duplicatesRemoved: number } {
  const maxPerDomain = options.maxPerDomain ?? 2;
  const qTerms = terms(q);
  const byUrl = new Map<string, RankedWebResult>();
  const near = new Map<string, string>();
  const unique: RankedWebResult[] = [];
  let duplicatesRemoved = 0;
  for (const r of [...results].sort((a, b) => a.rank - b.rank)) {
    const existing = byUrl.get(r.url);
    if (existing) {
      existing.duplicateRanks.push(r.rank);
      duplicatesRemoved++;
      continue;
    }
    const entry: RankedWebResult = { result: r, providerRank: r.rank, duplicateRanks: [], match: termMatch(qTerms, r.title, r.snippet), adjustments: [] };
    const nk = nearKey(r.url);
    const prior = near.get(nk);
    if (prior) {
      entry.possibleDuplicateOf = prior;
      entry.adjustments.push(`possible duplicate of ${prior} (not merged)`);
    } else near.set(nk, r.url);
    byUrl.set(r.url, entry);
    unique.push(entry);
  }
  if (!maxPerDomain) return { ranked: unique, duplicatesRemoved };
  const placed: RankedWebResult[] = [];
  const deferred: RankedWebResult[] = [];
  const count = new Map<string, number>();
  for (const e of unique) {
    const d = registrableHost(e.result.domain);
    const n = count.get(d) ?? 0;
    if (n >= maxPerDomain) {
      e.adjustments.push(`domain diversity: deferred, ${n} results from ${d} already placed`);
      deferred.push(e);
    } else {
      count.set(d, n + 1);
      placed.push(e);
    }
  }
  return { ranked: [...placed, ...deferred], duplicatesRemoved };
}

/** The host without a leading "www.", for diversity counting only. Subdomains count as their own hosts. */
function registrableHost(host: string): string {
  return host.replace(/^www\./, "");
}

export interface MergeItem<T> {
  item: T;
  source: "index" | "web";
  sourcePosition: number;
  verified: boolean;
  match: TermMatch;
}

/**
 * Stable merge of two independently ordered lists. Verified items form the first tier;
 * within a tier the head with higher term coverage wins; ties go to the lower source
 * position, then to the index. Each list's internal order is preserved.
 */
export function mergeSources<T>(index: MergeItem<T>[], web: MergeItem<T>[]): (MergeItem<T> & { tier: "verified" | "unverified" })[] {
  const out: (MergeItem<T> & { tier: "verified" | "unverified" })[] = [];
  for (const tier of ["verified", "unverified"] as const) {
    const a = index.filter((x) => (tier === "verified") === x.verified);
    const b = web.filter((x) => (tier === "verified") === x.verified);
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      const x = a[i];
      const y = b[j];
      const takeIndex = !y || (x !== undefined && (x.match.coverage > y.match.coverage || (x.match.coverage === y.match.coverage && x.sourcePosition <= y.sourcePosition)));
      if (takeIndex) out.push({ ...x!, tier }), i++;
      else out.push({ ...y!, tier }), j++;
    }
  }
  return out;
}
