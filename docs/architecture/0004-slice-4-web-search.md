# Slice 4: universal web search — provider, retrieval and relevance

Date: 2026-12-09.
- Branch: `claude/fervent-knuth-hipw8q`.
- Implementation commit: `770232a`. This report is in the commit after it.
- Nothing has been published to npm or deployed.

## Summary

The web search API, its contract, its safeguards and the benchmark harness are built and tested against local synthetic providers. **No provider is commercially approved.**

The rights review ([ADR 0005](../adr/0005-web-search-provider.md)) found that every provider reviewed either prohibits, or requires written permission for, what a hosted multi-customer search API does with their results. Those providers are Brave, Tavily, Exa, SerpApi, Google, Bing/Microsoft, You.com, Linkup, Parallel, Kagi, Firecrawl, Jina, Perplexity and Mojeek; what they forbid is redistribution, resale, sublicensing, or replicating the provider's API. So:

- **Blocked:** hosted resale to third-party developers, pending written authorization. Recommended for negotiation: Brave and Mojeek.
- **Implemented, off by default:** operator-licensed mode. An operator uses their own Brave subscription in their own application, with transient results only. It turns on only with the provider name, the key and an explicit terms-version acknowledgement.
- **Not run:** live provider tests and live benchmarks. There is no credential, and benchmarking with Brave results is uncertain under its terms.

## 1. Inspection: reuse, change or leave untouched

| Need | Decision | What |
|---|---|---|
| Capability, authorization, keys, usage, errors | **Reuse** | Every check already in place: the AppPort app and `services.authorize` (now with a `search.web` operation declared in the Services extension), Services API keys and grants, `UsageRecorder` for budgets, and the `AppPortError` / `SearchError` mapping |
| Page retrieval for selected results | **Reuse** | The Slice 1 `Retriever`: SSRF and DNS-rebinding protection, size and redirect limits. `robotsAllows` comes from the discovery pipeline and `htmlAdapter` from ingest |
| `search.query` | **Change** | Adds `sources` and `web` options. Index-only output stays byte-for-byte the same shape apart from `source: "index"` on each item |
| Provider contract, gateway, ranking | **Build** (`@appport/search-web`, no runtime dependencies) | No equivalent existed in the AppPort packages |
| Ledger, index, ingest, browser | **Untouched** | Web results never enter them: they are not evidence, and the provider's terms forbid storing them |

## 2. What was built

| Area | Files |
|---|---|
| Contract: `WebSearchProvider`, `ProviderDescriptor` with `RetentionTerms`, `ProviderResult` with the original kept separately, error categories | `packages/web/src/contract.ts` |
| Bounded transport: https only, no redirects, streamed size cap, no secrets in errors | `packages/web/src/http.ts` |
| Gateway: timeout, bounded retries with backoff and Retry-After, token bucket, concurrency cap, circuit breaker, cancellation, partitioned in-memory cache that is off when the terms forbid caching | `packages/web/src/gateway.ts` |
| Ranking: conservative canonicalization, exact-only dedup with near-duplicates flagged, domain diversity (defers, never drops), stable verified-first merge | `packages/web/src/rank.ts` |
| Public result shape | `packages/web/src/public.ts` |
| Brave adapter | `packages/web/src/providers/brave.ts` |
| Benchmark harness and runner | `packages/web/src/bench.ts`, `bench-cli.ts`, `benchmarks/web/` |
| Product integration: sources, cursor binding, partial failure, budgets, usage records without query text | `packages/search/src/web.ts`, `app.ts`, `http.ts`, `runtime.ts`, `config.ts`, `authority.ts` |
| `search.retrieve` | `packages/search/src/retrieve.ts` |
| Client, CLI, UI widget | `client.ts`, `cli.ts`, `ui/appport-search.js` |
| Docs | ADR 0005; ADR 0004 (the `search.web` permission); the deployment, integration, package and root READMEs |

## 3. API

```bash
curl -s localhost:8787/v1/search -H "authorization: Bearer $APPPORT_SEARCH_API_KEY" -H 'content-type: application/json' -d '{"q":"best approaches to durable agent memory","types":["webpage"],"limit":10}'
```

```ts
await search.query({ q: "best approaches to durable agent memory", types: ["webpage"], limit: 10 }); // sources defaults to ["web"]
await search.query({ q: "agent memory", sources: ["index", "web"] }); // verified index tier first, then web
await search.query({ q: "agent memory" }); // unchanged: index only, same response as Slice 3
await search.retrieve(url); // a separate, bounded fetch; nothing stored
```

A web result looks like this. The values are illustrative of the shape and are not real output:

```json
{ "source": "web", "id": "web_…", "type": "webpage", "url": "https://…", "title": "…", "description": "…", "domain": "…",
  "provider": { "id": "brave", "name": "Brave Search", "rank": 1, "retrievedAt": "…" },
  "labels": ["provider-result", "unverified"],
  "evidence": { "indexed": null, "verified": [], "sourceKinds": ["search-provider"], "contentRetrieved": false, "browserRendered": false, "…": "…" },
  "retention": { "storage": "transient", "cacheSeconds": 0, "sharedAcrossCustomers": false } }
```

Web and combined responses have `sources.{index,web}` reports, `partial`, `ordering`, `notice` and `nextCursor`. They have **no `total`**.

## 4. Status: implemented and tested / designed / blocked / not tested

### Implemented and tested against synthetic providers

| # | Acceptance | Test |
|---|---|---|
| 1, 8 | Adapter normalizes; missing metadata stays missing | web: "1/8 …", "relative ages are kept as stated …" |
| 2 | No provider structures in public output | web: "2: the public result exposes only normalized fields …" |
| 3 | Index-only is backward compatible | search: "3: index-only requests are answered exactly as before"; all Slice 3 product, UI and CLI tests still pass |
| 4, 6, 7 | Web-only; provenance; not presented as verification | search: "4/6/7 …" |
| 5, 22 | Combined; private isolation | search: "5/22 …" |
| 9, 10 | Failures observable; a partial failure corrupts nothing | web: "9 …"; search: "9/10 …", which compares ledger changes and index document counts before and after |
| 11 | Timeouts and cancellation | web: "11 …"; search: "11: a slow provider times out …" |
| 12 | Bounded retry | web: "12 …" |
| 13 | Rate limits and budgets | web: "13 …" (local rate and concurrency); search: "13 …" (per-key hourly budget from durable usage records) |
| 14, 15, 16 | Keys never reach clients; retention; no persistence | search: "14/15/16 …" scans responses, logs and the data directory for the token, the query and the result text; web: "15 …" |
| 17 | Retrieval separate from provider metadata | search: "17 …" |
| 18 | Dedup does not merge unrelated results | web: "18 …" and "domain diversity defers …" |
| 19 | No false totals; pagination | search: "19 …"; Brave paging is by whole pages, capped at page 9 |
| 20 | No model required | No model SDK appears in `npm ls --all`; every suite runs without one. There is no dedicated test |
| 21 | Restart and durability tests | Slice 3 `product.test.ts` #17 and `cli.test.ts` pass unchanged |
| 23 | UI and client | ui: "23: the widget searches the web when asked …"; search: "23/24: the typed client …" |
| 24 | Contract tests | web: "24: any adapter honouring the contract works …" |
| — | Circuit breaker, transport limits, merge | web: named tests |
| — | Benchmark metrics | web `bench.test.ts`: 5 tests with hand-computed values |

### Test counts

These come from the clean clone of `770232a`, with `npm ci` then `npm test` run twice on Node 24.22.3. Both runs gave the same result.

| Package | Tests | Pass | Skipped |
|---|---|---|---|
| core | 37 | 37 | 0 |
| retrieval | 13 | 13 | 0 |
| ingest | 32 | 32 | 0 |
| index | 10 | 10 | 0 |
| browser | 13 | 12 | 1 (opt-in external CDP engine, unchanged from Slice 3) |
| web (new) | 20 | 20 | 0 |
| search | 32 | 32 | 0 |
| **Total** | **157** | **156** | **1** |

There were 0 failures.

### Benchmark

The method, corpus and metrics are in [`benchmarks/web/README.md`](../../benchmarks/web/README.md).
- The corpus has 24 queries across all 8 categories.
- Its judgments were **drafted by the assistant and have not been reviewed by a person**.
- The only run so far is the synthetic harness check. Its values match the injected pattern: MRR 1, duplicate rate 0.1, nDCG@10 0.8164. It is **not a quality result**.
- The harness check caught two bugs in the harness itself before any numbers were recorded: nDCG could exceed 1, and the duplicate rate missed tracking variants. Both are fixed and covered by regression tests.

### Designed, not built

- Adapters for other providers. The contract is ready for them; they wait on terms.
- Attribution display, for when an agreement requires it. The field exists and the UI does not render it yet.
- Storage-permitted caching. Setting the descriptor's `cacheSeconds` enables it; for Brave it stays 0.

### Blocked

- Hosted multi-customer web search, for every provider, pending written authorization (ADR 0005).
- The live provider test and the live benchmark: there is no credential, and Brave §3(b)(xiii) and §3(b)(i) leave them uncertain.

### Not tested

- Against the real Brave API. The adapter follows the published API reference, but the fixtures are hand-written, not recorded.
- Whether the AppPort HTTP server aborts the handler's `signal` when a client disconnects. Handler-side cancellation is tested; transport-side cancellation is not.
- The gateway's limits across several API processes. They are per process; budgets are durable and hold across processes.

## 5. Limitations and unresolved decisions

- **Who may hold `search.web` keys is an operator decision the code cannot enforce.** Under standard terms, issuing them to third parties is the prohibited step.
- **Whether ranking and merging Brave results is a "derivative work" (§3(b)(ii)), or "combining with unauthorized services" (§3(b)(ix)), is uncertain.** Ask Brave to confirm.
- **The rights review relied on fetched excerpts, some of them summarized.** Verify the clauses against the full text before signing anything.
- **The corpus judgments need human review, and the `current` and `freshness` items decay.**
- **Ranking is deliberately simple.** Within each source the provider's order is kept, apart from exact-duplicate removal and domain diversity. Across sources, term coverage decides. No quality claim is made until a live, reviewed benchmark exists.
