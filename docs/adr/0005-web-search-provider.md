# ADR 0005: General web search provider

Status: **accepted in part.** Hosted, multi-customer web search is **blocked pending written authorization** from a provider. The provider-neutral contract, the Brave adapter and the integration are built and shipped **disabled by default**. They can be enabled only for an operator using their own Brave subscription in their own application ("operator-licensed mode").

Review date: **2026-12-09**. Reviewer: the coding assistant that wrote this slice, not a lawyer. Nothing here is legal advice. Before anyone relies on it commercially, the operator or their counsel should read the full current terms.

## Context

Slice 4 asks for `search.query({ q, types: ["webpage"] })` across the general web. The developer uses their AppPort Search key and never sees a provider key. AppPort Search does not have its own web index (Slice 3 indexes only sources an operator registers). General web results therefore have to come from a search provider. In the target model, AppPort Search calls a provider and passes the provider's results to the customers of an AppPort Search deployment. In licensing terms that is **sublicensing or redistribution of the provider's results**, and arguably **making the provider's API available to third parties**. Permission to call an API is not permission to resell or redistribute its output. The review below asks that question separately for each provider.

### How the terms were read

- Each provider's current public terms, acceptable-use policy, pricing and API reference were fetched on 2026-12-09 from the URLs listed.
- The quotations are excerpts as returned by the fetch tool. Some of them passed through a summarizing step, so they are **not guaranteed verbatim**. Check every clause against the full text before signing anything.
- Order forms, enterprise agreements and DPAs are not public and were not reviewed.
- Where the terms are silent on a question, the answer is recorded as *silent*, not as permitted.

## Providers evaluated

### Brave Search API (the implemented adapter)

**Sources**
- Terms of service, "Last updated: 1 Sep, 2026": https://api-dashboard.search.brave.com/terms-of-service
- Plans and FAQ: https://brave.com/search/api/
- API reference: https://api-dashboard.search.brave.com/api-reference/web/search/get
- Rate limiting guide: https://api-dashboard.search.brave.com/app/documentation/guides/rate-limiting

**Capabilities**
- Endpoint: `GET https://api.search.brave.com/res/v1/web/search`, with the key in the `X-Subscription-Token` header.
- Query parameters:
  - `q`: 1–600 characters, at most 75 words.
  - `count`: 1–20.
  - `offset`: a **page index** from 0 to 9.
  - `country`, `search_lang`.
  - `freshness`: `pd`, `pw`, `pm`, `py` or a date range.
  - `safesearch`.
- Result fields: `title`, `url`, `description`, `age`, `page_age`, `meta_url`, `language`, `profile`.
- Pagination: there is **no total count**; the response only says `query.more_results_available`.
- Provider score: none.
- Independent index: Brave runs its own, so results are not resold from Google or Bing.

**Pricing and limits**
- Search plan: $5 per 1,000 requests, with $5/month of free credit.
- Rate: 50 queries per second.
- Rate headers: `X-RateLimit-*`, per second and per month.
- Errors:
  - `429 RATE_LIMITED` and `429 QUOTA_LIMITED`;
  - `402 CREDIT_EXHAUSTED` and `402 USAGE_LIMIT_EXCEEDED`;
  - `422 SUBSCRIPTION_TOKEN_INVALID`;
  - `404 SUBSCRIPTION_NOT_FOUND`;
  - `OPTION_NOT_IN_PLAN`.

**Relevant terms**

| Clause | Excerpt | Effect on this product |
|---|---|---|
| §3(a) | licence is "non-transferable and non-assignable, non-sublicensable" | AppPort Search cannot pass the licence to its customers |
| §3(b)(i) | may not "store, cache, or create a database of Search Results … other than transient storage required for operation of Customer Applications" | transient only; no index ingestion and no shared cache. The terms give no duration |
| §3(b)(ii) | no "derivative works of the … Search Results" | ranking and merging are presentation, but they are **uncertain** without confirmation |
| §3(b)(iii) | may not "sell, distribute, publish, sublicense … or otherwise make available the API" | issuing AppPort keys to third-party developers is **prohibited** without an agreement |
| §3(b)(ix) | no combining with services "not authorized by Provider" | **uncertain** for merging with index results |
| §3(b)(x) | no use "to replicate or attempt to replace the functionality of the API" | a general "web search API" product is **prohibited** without an agreement |
| §3(b)(xii) | no "redistribute, resell, or sublicense the Search Results" | hosted resale is **prohibited** |
| §3(b)(xiii) | no use of results to "create, evaluate, train, re-train, fine-tune, benchmark or otherwise improve" models | no training. A ranking benchmark is **uncertain** (see Benchmark below) |
| §4(c) | "each End User is bound by a written agreement with Customer" | an operator obligation |
| §4(d) | attribution is optional; if used, "POWERED BY BRAVE" with the logo, per Brave's guidelines | not displayed by default; the attribution field is supported |
| §13(c) | on termination, "destroy, and permanently erase all copies of … Search Results" | met by design: nothing is stored |

**Retention and deletion**
- Transient only.
- Storage rights are available "with a custom plan" (FAQ). The Enterprise plan offers custom agreements and Zero Data Retention.

**Verdict**
- Operator-licensed use, meaning an operator's own application serving their own end users with results kept transiently, is within the standard terms as far as this review can tell.
- A hosted multi-customer API is **prohibited** without a negotiated Order Form; §14(b) says Order Forms prevail over the standard terms.

### Tavily

**Sources**
- Terms, updated May 4 2026: https://tavily.com/terms
- Acceptable-use policy, Oct 21 2026: https://www.tavily.com/acceptable-use-policy
- Pricing: https://www.tavily.com/pricing

**Terms**
- §2: the licence is "solely for Customer's internal business purposes". The API "may not be … made available to any third party … without Tavily's prior written consent".
- §3.2(ii): no "license, sublicense, resell, distribute … the Services".
- §3.2(v)–(vi): no competing product or service.
- The AUP bars automated indexing of content made available through the Services.
- Caching and storage of output: *silent*.
- §6.5: Tavily may use inputs and outputs for training.

**Technical**
- `POST /search` with at most 20 results.
- No pagination and no total.
- Each result has a provider score.
- Price: $0.008 per credit.

**Verdict:** **blocked**; written consent is required.

### Exa

**Sources**
- Terms: https://exa.ai/terms. The PDF is undated (its metadata says 2025-03-04) and still contains drafting placeholders.

**Terms**
- §4.2(a): may not "distribute, transmit, display … or offer for sale any information … obtained from or through, the Services" unless Exa permits it in writing. Copying and derivative works are also barred; the only cache allowed is a browser's display cache.
- §4.2(e): no resale without consent.
- §4.2(f): no competitive product.

**Technical**
- Up to 100 results per request.
- No pagination.
- $7 per 1,000 searches.

**Verdict:** **blocked**; an Enterprise MSA is required.

### SerpApi

**Sources**
- Terms, updated Aug 27 2026: https://serpapi.com/legal

**Terms**
- §2: "not to reproduce, duplicate, copy, sell, resell or exploit any portion of the Service … without express written permission".
- Resellers may be refused.
- SerpApi retains search data for 31 days.

**Additional risk**
- The results are Google's content, which SerpApi cannot license.
- Google sued SerpApi over scraping (N.D. Cal., under the DMCA). According to SerpApi's own blog, a party source, the amended complaint was dismissed with leave to amend on Nov 9 2026. Whether it was refiled was not checked.

**Verdict:** **blocked**.

### Others

| Provider | Finding (source) | Verdict |
|---|---|---|
| Google Custom Search JSON API | "closed to new customers"; existing users until Jan 1 2027 (developers.google.com/custom-search/v1/overview) | unavailable |
| Grounding with Google Search | own application only; no "cache, frame, syndicate, resell" (aistudio.google.com/docs/terms) | prohibited |
| Bing Search APIs | retired Aug 11 2025; Grounding with Bing and Web IQ forbid redistribution and storage | unavailable / prohibited |
| You.com | no offering "as a standalone API or service bureau" (AUP, Oct 22 2026) | prohibited |
| Linkup | no "acting as a wrapper of the Linkup APIs" | prohibited |
| Parallel | output for "one End Customer only", not cached or shared | prohibited for shared use |
| Kagi | no resale or proxying "as a standalone product … unless we agree in writing"; transient caching only (Sep 22 2026) | blocked |
| Firecrawl | no "sell, distribute, or create derivative works" | prohibited |
| Jina | no services that "compete with" Jina's | uncertain |
| Perplexity Search API | *silent* on redistribution | blocked: silence is not permission |
| **Mojeek** | "may be used in any application, including … AI agents"; commercial use "such as subscription services"; same-user cache up to 1 hour; Business plan may "retain Data indefinitely"; no attribution required; but "Do not use Data as part of any search index"; *silent* on resale (mojeek.com/about/legal/api-terms.html, undated). Price GBP 2–3 per 1,000 | **closest fit; written confirmation needed** |

## Decision

1. **Hosted multi-customer web search is blocked.** Pending written authorization, AppPort Search must not be operated so that third parties receive provider results under their own AppPort keys. That applies to every provider reviewed.
2. **Where to seek authorization.** Two providers are recommended:
   - **Brave**: an independent index, a published custom storage plan and Zero Data Retention.
   - **Mojeek**: the most permissive standard terms. Ask for written confirmation that the intermediary model is permitted.
3. **Operator-licensed mode is implemented, with Brave as the only adapter.** Web search turns on only when all three of these are set:
   - `APPPORT_SEARCH_WEB_PROVIDER=brave`;
   - `APPPORT_SEARCH_BRAVE_API_KEY` (the operator's own subscription);
   - `APPPORT_SEARCH_WEB_TERMS_ACK=brave-search-api-tos-2026-09-01`. This records that the operator read the terms version the adapter was built against. A new terms version means a new acknowledgement string.

   The operator is responsible for using it only within their own application and for binding their end users as required by §4(c).

   **The code cannot tell an operator's own application from resale.** Issuing `search.web` keys to third parties is the step the terms prohibit.
4. **Retention is enforced in code from the descriptor.** The adapter declares `cacheSeconds: 0`, `durableStorage: false` and `shareAcrossCustomers: false`. In practice:
   - provider results never reach the ledger, the index, logs or usage records;
   - the gateway's cache is in memory, partitioned by credential and disabled for Brave;
   - every web result in the API is labelled `retention.storage: "transient"`.
5. **No live test and no live benchmark were run.** There is no credential, and §3(b)(xiii) and §3(b)(i) leave a benchmark using live results uncertain. The live mode exists and is gated, so an operator whose agreement permits it can run it.

## Provider-independent decisions

These hold whichever provider is eventually authorized.

- **One contract.** Every adapter implements `WebSearchProvider`, which has a `ProviderDescriptor` and `search(query, {http, signal})`.
  - The descriptor carries the provider's limits, features, score semantics and retention terms.
  - A new provider is a new adapter plus a terms review. The public API does not change.
- **Normalized results with the original kept apart.** Adapters normalize to `ProviderResult`.
  - The bounded provider record stays in `original`, which is **never** part of the public output.
  - Fields the provider did not supply stay absent. A relative age such as "3 days ago" is not turned into a date.
- **Provider scores are not comparable.** A score appears only with its declared semantics, and ranking never uses it.
- **Provider results are unverified.**
  - Each result is labelled `provider-result` and `unverified`.
  - `evidence.verified` is empty, and the source kind is `search-provider`.
  - In combined queries, index results are in a `verified` tier above every web result, and the response says so.
- **No fabricated totals.** Web responses report `moreAvailable`, or nothing, and never an invented total.
- **Retrieval is a separate act.** `search.retrieve` fetches a page through the existing retriever's boundaries (robots, network policy and size limits), and needs its own permission and budget. Its evidence is reported separately from the provider's metadata.
- **Keys are separate.**
  - Provider keys come only from the environment; `config.json` refuses them.
  - Customers authenticate with AppPort keys that carry the `search.web` permission.
  - Neither kind of key appears in responses, errors or logs, and query text is not logged.

## Consequences

- The brief's target developer experience works end to end in operator-licensed mode. As a third-party product it cannot launch until an agreement is signed.
- When an agreement is signed:
  - update the adapter's `retention` and `commercialUse` from the agreement;
  - add a new terms version and acknowledgement string;
  - revisit this ADR.

  If storage rights are granted, the gateway cache TTL can be raised. Results still never enter the ledger: they are not evidence.
- Pricing figures are as published on the review date. Usage records estimate cost only when the operator sets `priceUsdPerRequest`.

## Benchmark

The benchmark is in `benchmarks/web`, and its README describes the method. The corpus judgments were drafted by the assistant and have not been reviewed by a person. Only the synthetic harness check has been run. No quality numbers for any provider exist yet.
