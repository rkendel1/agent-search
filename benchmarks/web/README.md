# Web search benchmark

A reproducible way to measure general web search quality through the same gateway and ranking the product uses: `ProviderGateway`, then `rankWeb`, both from `@appport/search-web`.

## Files

| File | What it is |
|---|---|
| `corpus.json` | 24 queries, 3 for each category: navigational, factual, current, technical-docs, long-tail, ambiguous, diversity, freshness. Each query has graded URL-prefix judgments. |
| `results/2026-12-09-fixture-harness-check.json` | Output of the **synthetic** fixture run. It checks the harness and is **not** a quality measurement. |

## Three kinds of evidence, kept apart

1. **Fixture tests** (`packages/web/test/bench.test.ts`, which runs in `npm test`):
   - every metric is checked against hand-computed values;
   - the corpus file is validated;
   - a check confirms that no provider text or URL reaches the output.
2. **Synthetic harness run** (`--mode fixture`). A fake provider derived from the corpus returns a fixed pattern for every query:
   - a judged page at rank 1;
   - two unjudged pages;
   - a tracking-parameter duplicate of the judged page;
   - a second judged page if there is one;
   - unjudged filler.

   Every third result has no date, and every fourth has no title. So the expected values are known: MRR 1, a duplicate rate of 0.1, and nDCG at most 1. The run shows the pipeline and the metrics work end to end. **It says nothing about any provider.**
3. **Live runs** (`--mode brave`) are **not run**. There are two reasons:
   - No credential is available in this environment.
   - The run is legally uncertain. Brave's terms §3(b)(xiii) prohibit using search results to "create, evaluate, train, re-train, fine-tune, benchmark or otherwise improve" models, and §3(b)(i) prohibits storing results. This harness evaluates a ranking, not a model, and stores no results, but that reading has not been confirmed with Brave.

   An operator whose agreement permits it can run:

```bash
APPPORT_SEARCH_BENCH_LIVE=1 APPPORT_SEARCH_WEB_TERMS_ACK=brave-search-api-tos-2026-09-01 APPPORT_SEARCH_BRAVE_API_KEY=... npm run bench -w @appport/search-web -- --mode brave --out /tmp/brave-run.json
```

The output holds only numbers and query ids. Results are scored in memory and dropped. The rate is 1 query per second. Cost is estimated at $0.005 per request, about $0.12 for the corpus.

**Manual judgments** are the corpus itself.
- They were **drafted by the coding assistant from general knowledge of well-known reference sites**, without looking at any provider's results.
- **No person has reviewed them.** Review them, and add the pages a provider actually returns, before trusting a score.
- `current` and `freshness` judgments decay. Re-judge them before a run more than a few months after `judgedAt`.

## Metrics

All metrics are computed on the top 10 after ranking, unless stated otherwise.

| Metric | Definition |
|---|---|
| P@5, P@10 | Judged-relevant results in the top k, divided by k. Unjudged results count as not relevant, so these are lower bounds. |
| R@10 | Share of judgments matched by at least one top-10 result. |
| MRR | 1 / rank of the first relevant result; 0 if there is none. |
| nDCG@10 | Gain 2^grade − 1 with a log2 discount. Each judgment earns gain once, at its first match. The ideal ranking uses each judgment once. |
| Duplicate rate | Share of the provider's **raw** results that are exact or near duplicates of an earlier result. Before comparing, URLs are canonicalized: tracking parameters and fragments are dropped, and `www.` and trailing slashes are ignored. |
| Domain diversity | Distinct hosts divided by the number of results. |
| Dated / fresh | Share of results with an ISO publication date. Of those, the share within the query's `freshWithinDays`. Relative ages such as "3 days ago" are not turned into dates. |
| Missing title / snippet | Share of results without them. |
| Latency | Per query, through the gateway (includes retries and the local rate limit); p50, p95 and max. |
| Error rate | Failed queries divided by all queries, by gateway error category. |
| Cost per query | From the gateway's usage record (`priceUsdPerRequest` × requests). An estimate, not a bill. |

## Run the harness check

```bash
npm run bench -w @appport/search-web -- --mode fixture
```

The 2026-12-09 harness check reported, for the synthetic provider only:
- P@5 0.3667, R@10 0.7458, MRR 1 and nDCG@10 0.8164;
- duplicate rate 0.1, diversity 0.9722, dated 0.6667, missing title 0.1111;
- errors 0/24.

These match the injected pattern. They are not search-quality results.

## Not measured

- **The Search index on this corpus.** The index holds only sources an operator registers, not the general web. Scoring it against these general-web judgments would measure coverage that the index was never meant to have.
- **Any provider's quality, latency or cost.** No live run has been made.
