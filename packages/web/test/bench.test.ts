import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BRAVE_DESCRIPTOR, duplicateRate, gradeOf, ndcgAt, precisionAt, reciprocalRank, recallAt, runBenchmark, scoreQuery, validateCorpus, type BenchCorpus, type ProviderResult, type WebSearchProvider } from "../src/index.js";

const r = (url: string, rank: number, extra: Partial<ProviderResult> = {}): ProviderResult => ({ url, providerUrl: url, domain: new URL(url).hostname, rank, title: "t", snippet: "s", original: {}, ...extra });

test("bench: metric functions match hand-computed values", () => {
  assert.equal(precisionAt([3, 0, 1, 0, 0], 5), 0.4);
  assert.equal(precisionAt([3], 10), 0.1, "short lists are not rewarded: P@k divides by k");
  assert.equal(reciprocalRank([0, 0, 2]), 1 / 3);
  assert.equal(reciprocalRank([0, 0]), 0);
  // DCG of [3,0,1] = 7/log2(2) + 0 + 1/log2(4) = 7.5; ideal over grades [3,1] = 7 + 1/log2(3)
  const j = [{ prefix: "https://a.test/", grade: 3 as const }, { prefix: "https://b.test/", grade: 1 as const }];
  assert.ok(Math.abs(ndcgAt([3, 0, 1], j, 10) - 7.5 / (7 + 1 / Math.log2(3))) < 1e-12);
  assert.equal(ndcgAt([3, 1], j, 10), 1);
  assert.equal(recallAt([0, 0, -1], j, 10), 0.5, "the same judgment matched twice counts once");
  assert.equal(duplicateRate([r("https://a.test/x", 1), r("https://www.a.test/x/", 2), r("https://b.test/", 3), r("https://a.test/x", 4)]), 0.5);
  assert.equal(duplicateRate([r("https://a.test/x", 1), r("https://a.test/x?utm_source=y", 2)]), 0.5, "tracking variants are duplicates");
});

test("bench: judgments match by canonical prefix, longest wins, and never across hosts", () => {
  const j = [{ prefix: "https://docs.test/", grade: 1 as const }, { prefix: "https://docs.test/api/fetch", grade: 3 as const }];
  assert.deepEqual(gradeOf("https://docs.test/api/fetch?utm_source=x#top", j), { grade: 3, judgment: 1 });
  assert.deepEqual(gradeOf("https://docs.test/guide", j), { grade: 1, judgment: 0 });
  assert.deepEqual(gradeOf("https://docs.test.evil.example/api/fetch", j), { grade: 0, judgment: -1 });
});

test("bench: scoreQuery reports missing metadata and freshness without inventing dates", () => {
  const q = { id: "f", category: "freshness" as const, q: "release notes", freshWithinDays: 7, judgments: [{ prefix: "https://rel.test/", grade: 3 as const }] };
  const now = new Date("2026-12-09T00:00:00Z");
  const m = scoreQuery(q, [
    r("https://rel.test/notes", 1, { published: { value: "2026-12-05", iso: "2026-12-05T00:00:00.000Z" } }),
    r("https://old.test/notes", 2, { published: { value: "2026-01-01", iso: "2026-01-01T00:00:00.000Z" } }),
    r("https://nodate.test/notes", 3, { title: undefined, snippet: undefined, published: { value: "3 days ago" } }),
  ], now, 12);
  assert.equal(m.precisionAt5, 0.2);
  const twice = scoreQuery(q, [r("https://rel.test/a", 1), r("https://rel.test/b", 2)], now, 1);
  assert.equal(twice.precisionAt5, 0.4, "both pages are relevant");
  assert.equal(twice.ndcgAt10, 1, "but one judgment earns gain once, so nDCG never exceeds 1");
  assert.equal(m.reciprocalRank, 1);
  assert.equal(m.publishedKnownRate, 2 / 3, "a relative date with no ISO form is not counted as known");
  assert.equal(m.freshRate, 0.5);
  assert.equal(m.missingTitleRate, 1 / 3);
  assert.equal(m.missingSnippetRate, 1 / 3);
});

test("bench: the repository corpus is valid and covers every category", () => {
  const path = fileURLToPath(new URL("../../../../benchmarks/web/corpus.json", import.meta.url));
  const c = validateCorpus(JSON.parse(readFileSync(path, "utf8")));
  assert.deepEqual([...new Set(c.queries.map((q) => q.category))].sort(), ["ambiguous", "current", "diversity", "factual", "freshness", "long-tail", "navigational", "technical-docs"]);
  assert.throws(() => validateCorpus({ ...c, queries: [{ ...c.queries[0]!, judgments: [] }] }), /no judgments/);
});

test("bench: runBenchmark keeps numbers only, counts errors, and never returns provider text", async () => {
  const corpus: BenchCorpus = { version: "t", judgedBy: "test", judgedAt: "2026-12-09", method: "unit", queries: [
    { id: "ok", category: "factual", q: "alpha", judgments: [{ prefix: "https://a.test/", grade: 3 }] },
    { id: "bad", category: "factual", q: "boom", judgments: [{ prefix: "https://a.test/", grade: 3 }] },
  ] };
  const provider: WebSearchProvider = {
    descriptor: { ...BRAVE_DESCRIPTOR, id: "unit", name: "Unit" },
    search: async (q) => {
      if (q.q === "boom") throw new Error("SECRET-PROVIDER-TEXT");
      return { results: [r("https://a.test/1", 1, { title: "SECRET-PROVIDER-TEXT" }), r("https://z.test/", 2)], retrievedAt: "x", warnings: [], usage: { requests: 1, estimatedCostUsd: 0.005 } };
    },
  };
  let t = 0;
  const s = await runBenchmark(corpus, provider, { mode: "unit", gateway: { ratePerSecond: 1000, maxAttempts: 1 }, clock: () => (t += 5), now: () => new Date("2026-12-09T00:00:00Z") });
  assert.equal(s.errors, 1);
  assert.equal(s.errorRate, 0.5);
  assert.equal(s.perQuery[1]!.errorCategory, "invalid-response", "an adapter exception is an invalid response, and its text is not kept");
  assert.equal(s.mean.reciprocalRank, 1);
  assert.equal(s.costPerQueryUsd, 0.005);
  assert.ok(!JSON.stringify(s).includes("SECRET-PROVIDER-TEXT"), "no provider text in the summary");
  assert.ok(!JSON.stringify(s).includes("a.test"), "no result URLs in the summary");
});
