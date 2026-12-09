import type { ProviderResult, WebQuery, WebSearchProvider } from "./contract.js";
import { ProviderGateway, type GatewayOptions } from "./gateway.js";
import { canonicalUrl, nearKey, rankWeb } from "./rank.js";

/**
 * A reproducible web-search benchmark.
 *
 * The corpus is a file of queries with human relevance judgments. A judgment matches results
 * by URL prefix (after canonicalization), so one judgment can stand for "any page in these
 * docs". The runner sends each query through the same gateway and ranking the product uses,
 * scores the ranked list against the judgments, and returns NUMBERS ONLY: no provider titles,
 * snippets or URLs leave the run, because provider terms generally forbid storing them.
 *
 * The scores are only as good as the judgments. They are reported with the corpus version
 * and its judge, and "unjudged" results count as not relevant (the usual, pessimistic,
 * convention), so precision is a lower bound for a corpus with incomplete judgments.
 */

export type BenchCategory = "navigational" | "factual" | "current" | "technical-docs" | "long-tail" | "ambiguous" | "diversity" | "freshness";

export interface Judgment {
  /** URL prefix; a result matches when its canonical URL starts with it. */
  prefix: string;
  /** 3 = the answer, 2 = highly relevant, 1 = relevant. */
  grade: 1 | 2 | 3;
}

export interface BenchQuery {
  id: string;
  category: BenchCategory;
  q: string;
  freshness?: WebQuery["freshness"];
  /** For freshness/current queries: results published within this many days count as fresh. */
  freshWithinDays?: number;
  judgments: Judgment[];
  notes?: string;
}

export interface BenchCorpus {
  version: string;
  judgedBy: string;
  judgedAt: string;
  method: string;
  queries: BenchQuery[];
}

export interface QueryMetrics {
  id: string;
  category: BenchCategory;
  ok: boolean;
  errorCategory?: string;
  latencyMs: number;
  returned: number;
  precisionAt5: number;
  precisionAt10: number;
  recallAt10: number;
  reciprocalRank: number;
  ndcgAt10: number;
  /** Share of the provider's raw results that were exact or near duplicates of an earlier one. */
  duplicateRate: number;
  /** Distinct domains / results, over the top 10 after ranking. */
  domainDiversity: number;
  /** Share of results with a publication date; and of those, the share within freshWithinDays. */
  publishedKnownRate: number;
  freshRate?: number;
  missingTitleRate: number;
  missingSnippetRate: number;
  estimatedCostUsd?: number;
}

export interface BenchSummary {
  corpus: { version: string; judgedBy: string; judgedAt: string; queries: number };
  provider: { id: string; name: string; mode: string };
  ranAt: string;
  queries: number;
  errors: number;
  errorRate: number;
  /** Means over the queries that succeeded. */
  mean: Omit<QueryMetrics, "id" | "category" | "ok" | "errorCategory" | "freshRate" | "estimatedCostUsd" | "returned"> & { freshRate?: number; returned: number };
  latencyMs: { p50: number; p95: number; max: number };
  costPerQueryUsd?: number;
  byCategory: Record<string, { queries: number; precisionAt5: number; ndcgAt10: number; reciprocalRank: number }>;
  perQuery: QueryMetrics[];
}

/** The grade of the first judgment that matches the URL (longest prefix wins), or 0. */
export function gradeOf(url: string, judgments: readonly Judgment[]): { grade: number; judgment: number } {
  const c = canonicalUrl(url) ?? url;
  let best = { grade: 0, judgment: -1, len: -1 };
  judgments.forEach((j, i) => {
    const p = canonicalUrl(j.prefix) ?? j.prefix;
    if (c.startsWith(p) && p.length > best.len) best = { grade: j.grade, judgment: i, len: p.length };
  });
  return { grade: best.grade, judgment: best.judgment };
}

export function precisionAt(grades: readonly number[], k: number): number {
  return grades.slice(0, k).filter((g) => g > 0).length / k;
}

export function reciprocalRank(grades: readonly number[]): number {
  const i = grades.findIndex((g) => g > 0);
  return i < 0 ? 0 : 1 / (i + 1);
}

/** nDCG@k with gain 2^grade - 1. The ideal ranking uses each judgment once, best first. */
export function ndcgAt(grades: readonly number[], judgments: readonly Judgment[], k: number): number {
  const dcg = (gs: readonly number[]) => gs.slice(0, k).reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);
  const ideal = dcg([...judgments.map((j) => j.grade)].sort((a, b) => b - a));
  return ideal === 0 ? 0 : dcg(grades) / ideal;
}

/** Share of judgments matched by at least one result in the top k (a judgment is a target). */
export function recallAt(matched: readonly number[], judgments: readonly Judgment[], k: number): number {
  if (judgments.length === 0) return 0;
  return new Set(matched.slice(0, k).filter((j) => j >= 0)).size / judgments.length;
}

export function duplicateRate(results: readonly Pick<ProviderResult, "url">[]): number {
  if (results.length === 0) return 0;
  const seen = new Set<string>();
  let dups = 0;
  for (const r of results) {
    const k = nearKey(canonicalUrl(r.url) ?? r.url);
    if (seen.has(k)) dups++;
    else seen.add(k);
  }
  return dups / results.length;
}

const ratio = (n: number, d: number) => (d === 0 ? 0 : n / d);
const mean = (xs: readonly number[]) => ratio(xs.reduce((a, b) => a + b, 0), xs.length);
function percentile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

/** Score one ranked list; pure, so it is unit-tested with hand-computed values. */
export function scoreQuery(query: BenchQuery, raw: readonly ProviderResult[], now: Date, latencyMs: number, estimatedCostUsd?: number): QueryMetrics {
  const { ranked } = rankWeb(raw, query.q);
  const top = ranked.slice(0, 10).map((r) => r.result);
  const graded = top.map((r) => gradeOf(r.url, query.judgments));
  const grades = graded.map((g) => g.grade);
  // nDCG credits each judgment once (its first match): several pages under one judged prefix
  // are each relevant for precision, but they are one target, so nDCG stays within [0, 1].
  const credited = new Set<number>();
  const targetGrades = graded.map((g) => (g.judgment < 0 || credited.has(g.judgment) ? 0 : (credited.add(g.judgment), g.grade)));
  const dated = top.filter((r) => r.published?.iso);
  const m: QueryMetrics = {
    id: query.id,
    category: query.category,
    ok: true,
    latencyMs,
    returned: ranked.length,
    precisionAt5: precisionAt(grades, 5),
    precisionAt10: precisionAt(grades, 10),
    recallAt10: recallAt(graded.map((g) => g.judgment), query.judgments, 10),
    reciprocalRank: reciprocalRank(grades),
    ndcgAt10: ndcgAt(targetGrades, query.judgments, 10),
    duplicateRate: duplicateRate(raw),
    domainDiversity: ratio(new Set(top.map((r) => r.domain)).size, top.length),
    publishedKnownRate: ratio(dated.length, top.length),
    missingTitleRate: ratio(top.filter((r) => !r.title).length, top.length),
    missingSnippetRate: ratio(top.filter((r) => !r.snippet).length, top.length),
  };
  if (query.freshWithinDays !== undefined) {
    const limit = now.getTime() - query.freshWithinDays * 86_400_000;
    m.freshRate = ratio(dated.filter((r) => Date.parse(r.published!.iso!) >= limit).length, dated.length);
  }
  if (estimatedCostUsd !== undefined) m.estimatedCostUsd = estimatedCostUsd;
  return m;
}

export interface BenchOptions {
  mode: string;
  limit?: number;
  gateway?: GatewayOptions;
  now?: () => Date;
  clock?: () => number;
}

/**
 * Run the corpus through a provider. Queries run one at a time, through the gateway's rate
 * limit, retries and breaker, so a benchmark is also a check of those. Results are scored and
 * dropped; only metrics are returned.
 */
export async function runBenchmark(corpus: BenchCorpus, provider: WebSearchProvider, options: BenchOptions): Promise<BenchSummary> {
  const now = options.now ?? (() => new Date());
  const clock = options.clock ?? (() => performance.now());
  const gateway = new ProviderGateway(provider, options.gateway ?? {});
  const perQuery: QueryMetrics[] = [];
  for (const q of corpus.queries) {
    const started = clock();
    const query: WebQuery = { q: q.q, limit: Math.min(options.limit ?? 10, provider.descriptor.maxResultsPerRequest) };
    if (q.freshness) query.freshness = q.freshness;
    const out = await gateway.search(query, { partition: "benchmark" });
    const latencyMs = Math.round(clock() - started);
    if (!out.ok) {
      perQuery.push({ id: q.id, category: q.category, ok: false, errorCategory: out.error.category, latencyMs, returned: 0, precisionAt5: 0, precisionAt10: 0, recallAt10: 0, reciprocalRank: 0, ndcgAt10: 0, duplicateRate: 0, domainDiversity: 0, publishedKnownRate: 0, missingTitleRate: 0, missingSnippetRate: 0 });
      continue;
    }
    perQuery.push(scoreQuery(q, out.page.results, now(), latencyMs, out.page.usage.estimatedCostUsd));
  }
  return summarize(corpus, provider, options.mode, perQuery, now());
}

export function summarize(corpus: BenchCorpus, provider: WebSearchProvider, mode: string, perQuery: QueryMetrics[], ranAt: Date): BenchSummary {
  const ok = perQuery.filter((m) => m.ok);
  const avg = (f: (m: QueryMetrics) => number) => round(mean(ok.map(f)));
  const fresh = ok.filter((m) => m.freshRate !== undefined);
  const costs = ok.filter((m) => m.estimatedCostUsd !== undefined).map((m) => m.estimatedCostUsd!);
  const byCategory: BenchSummary["byCategory"] = {};
  for (const cat of [...new Set(ok.map((m) => m.category))].sort()) {
    const ms = ok.filter((m) => m.category === cat);
    byCategory[cat] = { queries: ms.length, precisionAt5: round(mean(ms.map((m) => m.precisionAt5))), ndcgAt10: round(mean(ms.map((m) => m.ndcgAt10))), reciprocalRank: round(mean(ms.map((m) => m.reciprocalRank))) };
  }
  const latencies = perQuery.map((m) => m.latencyMs);
  const summary: BenchSummary = {
    corpus: { version: corpus.version, judgedBy: corpus.judgedBy, judgedAt: corpus.judgedAt, queries: corpus.queries.length },
    provider: { id: provider.descriptor.id, name: provider.descriptor.name, mode },
    ranAt: ranAt.toISOString(),
    queries: perQuery.length,
    errors: perQuery.length - ok.length,
    errorRate: round(ratio(perQuery.length - ok.length, perQuery.length)),
    mean: {
      latencyMs: avg((m) => m.latencyMs),
      returned: avg((m) => m.returned),
      precisionAt5: avg((m) => m.precisionAt5),
      precisionAt10: avg((m) => m.precisionAt10),
      recallAt10: avg((m) => m.recallAt10),
      reciprocalRank: avg((m) => m.reciprocalRank),
      ndcgAt10: avg((m) => m.ndcgAt10),
      duplicateRate: avg((m) => m.duplicateRate),
      domainDiversity: avg((m) => m.domainDiversity),
      publishedKnownRate: avg((m) => m.publishedKnownRate),
      missingTitleRate: avg((m) => m.missingTitleRate),
      missingSnippetRate: avg((m) => m.missingSnippetRate),
    },
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), max: Math.max(0, ...latencies) },
    byCategory,
    perQuery,
  };
  if (fresh.length) summary.mean.freshRate = round(mean(fresh.map((m) => m.freshRate!)));
  if (costs.length) summary.costPerQueryUsd = round(mean(costs), 6);
  return summary;
}

function round(x: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Structural validation of a corpus file, so a malformed corpus fails loudly. */
export function validateCorpus(c: unknown): BenchCorpus {
  const cats = new Set(["navigational", "factual", "current", "technical-docs", "long-tail", "ambiguous", "diversity", "freshness"]);
  const o = c as BenchCorpus;
  if (!o || typeof o.version !== "string" || typeof o.judgedBy !== "string" || !Array.isArray(o.queries)) throw new Error("corpus: version, judgedBy and queries are required");
  const ids = new Set<string>();
  for (const q of o.queries) {
    if (!q.id || ids.has(q.id)) throw new Error(`corpus: missing or duplicate id ${q.id}`);
    ids.add(q.id);
    if (!cats.has(q.category)) throw new Error(`corpus: ${q.id} has unknown category ${q.category}`);
    if (!q.q?.trim()) throw new Error(`corpus: ${q.id} has no query`);
    if (!Array.isArray(q.judgments) || q.judgments.length === 0) throw new Error(`corpus: ${q.id} has no judgments`);
    for (const j of q.judgments) {
      if (![1, 2, 3].includes(j.grade) || !canonicalUrl(j.prefix)) throw new Error(`corpus: ${q.id} has an invalid judgment ${JSON.stringify(j)}`);
    }
  }
  return o;
}
