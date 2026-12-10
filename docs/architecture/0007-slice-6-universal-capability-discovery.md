# Slice 6: Universal capability discovery

Status: implemented on `claude/fervent-knuth-hipw8q`; not merged, published or deployed. This
document has two parts: the inspection (section 0), recorded before any code changed, and the
implementation report (sections 1–9).

Search discovers and explains. AppPort connects and invokes. AuthBoundry determines authority.
Discovery is normalized; protocols are not. Each capability keeps its native contract, and the
common record is a projection of it.

## 0. Inspection (before changing code)

Starting point: `5b0b72a`, on top of Slice 5.5 (`f4a7af2`). ADR 0006 and its Correction 1 were
read. The AuthBoundry branch is not merged or published; its conformance test stays opt-in
(`AUTHBOUNDRY_CHECKOUT`).

Installed AppPort packages: `@appport/client` 1.2.0, `@appport/core` 1.14.0, `@appport/protocol`
1.8.0, `@appport/server` 1.5.1, `@appport/transport-http` 1.1.11, `@appport/authorization` 1.4.0,
`@appport/schema` 1.2.2, `@appport/services` 0.23.0.

### What each protocol already had

| Protocol | Already implemented (Slices 2–5) |
|---|---|
| AppPort | `discoverApplication` from `@appport/client` through Search's retriever (SSRF, size and redirect rules). Service plus one capability per published capability version. Schemas taken only from manifest bytes whose `capabilityDigest` AppPort verified. Expiring protocol checks. Retire and reactivate capabilities the manifest stops or resumes publishing. Real interop test against `@appport/server`. |
| A2A | Agent Card adapter for the 1.0 shape (`supportedInterfaces`) and the 0.3 shape (`url`, `additionalInterfaces`). Agent plus one capability per skill (`implements`). Card version, interfaces, security schemes and requirements, input and output modes, and signatures recorded as present but not verified. |
| MCP | Registry page and `server.json` adapters (server identity, remotes, packages, registry status). A `tools/list` result is accepted only as a publisher submission for a server Search already knows. One capability per tool (`exposes`), with input and output schemas and annotations recorded as the publisher's hints. No connection is ever made. |
| OpenAPI | 3.0 and 3.1, JSON or YAML. API plus one capability per operation (`exposes`). Local `$ref`s resolved with bounded depth and cycle safety; remote refs reported, never fetched. Path-level parameters merged. Operation security overrides global security. Swagger 2.0 rejected. |

### Reuse, build, gap

| Area | Reuse as is | Build or extend | Gap found (evidence) |
|---|---|---|---|
| Identity | Strong identifier schemes. `capability-ref` with native fragments (`#a2a-skill=`, `#mcp-tool=`, `#operation=`, `#capability=name@version`). Idempotent observations. | — | — |
| Evidence model | Statements with basis and source. Verifications by dimension, with expiry. Lifecycle events. `describe(at)` for point-in-time reads. | — | — |
| Native protocol identity | `observation.protocol` is stored in the ledger. | A `native` statement per resource (protocol, protocol version, native id, source document, document version), projected into the index and results. | Results and the capability detail show `protocols: ["a2a"]` but no protocol version or source document. Only the AppPort path knows its native id. |
| Relationship currency | Outgoing edges follow each source's latest observation ("a skill dropped from a card stops being current"). | Apply the same rule to incoming edges. | Incoming edges are not filtered. A skill dropped from a card still lists the agent as its provider. |
| Retirement | AppPort reconciliation in the pipeline. | The same rule for every document that advertises capabilities (Agent Card, OpenAPI, MCP `tools/list`), for crawler retrievals and publisher submissions. Never from a partial document. | A skill, operation or tool removed from its document stays `active` forever and keeps matching discovery. |
| MCP | `mcp-tools` adapter. | Record a page's `nextCursor` as partial (a finding), so nothing is retired from a partial list. Keep `execution` and `icons` as native metadata. | The MCP spec's own `tools/list` example carries `nextCursor`; the adapter treats it as complete. |
| OpenAPI | Adapter. | The specification's default server (`/` relative to the document) when `servers` is absent, marked as derived. Path-item and operation `servers` overrides. | The OAI `tictactoe` 3.1 example declares no `servers`; no connection URL is recorded. |
| A2A | Adapter. | A skill's authentication requirement: the skill's own `securityRequirements`, else the card's. | Skills have no `auth.required`, so `requiresAuth` never matches an A2A skill. |
| Index | BM25 projection, visibility partitions, generations, rebuild, change journal. | Output fields in the capability facet. `native` in documents. `INDEX_FORMAT` 2 → 3. | — |
| `search.discover` | Deterministic intent parsing, type and protocol filters, capability filters, field-by-field explanations, stable ordering, cursors bound to the generation. | Filters: `providers` (parent), `inputFields`, `outputFields`, `observedSince` (freshness). Explanation separates input and output schema matches and names a provider match. | No parent filter, no schema-field filter, no freshness filter. |
| `search.capability` | Contract with the source of each fact. Providers. Checks done and not done. History events. `asOf`. AppPort next steps. | `native`, contract conflicts between sources, contract history (one entry per distinct contract), freshness, an explicit `unknown` list, and native connection requirements for A2A, MCP and OpenAPI that state Search connected nothing. | Non-AppPort capabilities get one sentence and no connection facts. Two sources stating different schemas show only "otherSources: 1". A changed contract is not visible as a change. |
| UI | Capability mode, detail view with the five steps, text-only rendering. | Show native identity, contract history, unknowns and freshness. Show native Connect, Authorize and Use requirements as text, with no buttons that imply Search connects. A mode toggle on the `/ui` page. | The `/ui` page has no capability mode (Slice 5 "not done"). Non-AppPort steps show only "not available". |
| Tests | Adapter, index, capability, adoption (real AppPort) and AuthBoundry (opt-in) suites. | Fixtures from the published specifications. Cross-protocol, contract change, retire and reappear, partial documents, conflicts, isolation, rebuild equivalence, no invocation. | Fixtures are hand-written. There is no rebuild-equivalence test. |

### Not in scope (explicit non-goals)

Remote MCP connections and tool execution, A2A invocation, AppPort grants, authorization inside
Search, publisher ownership verification, new providers, embeddings or LLM ranking, federation,
billing, unrestricted crawling, Tor. Swagger 2.0 and remote `$ref` resolution stay unsupported:
no concrete compatibility requirement was found.

## 1. What was built

The slice extends the existing ledger, adapters, index and API. No new service, store or
search system was introduced. The guide is
[universal capability discovery](../guides/universal-capability-discovery.md); it holds the
protocol support matrix and an example per protocol.

| Area | Change |
|---|---|
| Ledger (`@appport/search-core`) | Incoming edges follow the same currency rule as outgoing ones, and dropped edges are re-projected. `describe(at)` states the status the resource had at that time; before this it showed the current status. Hash indexes on the fields every read filters by (section 7). |
| Adapters (`@appport/search-ingest`, all 0.2.0) | A `native` statement on every agent, skill, server, tool, API, operation, application and capability. `AdapterOutput.complete` is set only when nothing was truncated or paged. A2A: skill `auth.required` from the skill, else the card. MCP: `tools/list` pages (`nextCursor`) are partial, attributed to their own adapter id so they never supersede the full list; `execution` and `icons` are kept. OpenAPI: the specification's default server when none is declared, and path-item and operation `servers` overrides, each with `serverSource`. |
| Reconciliation (`reconcile.ts`) | A complete document retires the capabilities its source no longer lists (reason `document: …`) and reactivates them when listed again. It does this for crawler retrievals and publisher submissions alike. It only undoes its own retirements. The crawler never retires what a publisher registered. AppPort keeps its own rule (`appport: …`). |
| Index (`@appport/search-index`, `INDEX_FORMAT` 3) | `native` and capability `outputs` in each document. A provider is an incoming `exposes`/`implements` edge or an outgoing `available_through` edge. Output-field terms are weighted lower. |
| `search.discover` | New filters: `providers`, `inputFields`, `outputFields`, `observedSince`, all validated and part of the cursor fingerprint. Results gain `native` and `evidence.stale`. Explanations gain `input`/`output` fields, `relatedMatches`, and evidence `stale`/`lastObservedAt`. |
| `search.capability` | New fields: `native`, `contract.outputs`, `contract.conflicts`, `contract.selection`, `contract.history` (with exactly one `current` entry), `freshness`, `unknown`, and stated provider facts. `next` is `path: "appport"` or `path: "native"` (A2A, MCP, OpenAPI requirements and steps as text) and always carries `searchConnects: false`. |
| UI | The detail shows native identity, outputs, conflicts, contract history, freshness and unknowns. For A2A, MCP and OpenAPI, Connect, Authorize and Use show the stated requirements as text with "Search has not connected", and no buttons. The `/ui` page has a Capabilities mode. |
| Fixtures | Six documents from the published specifications (A2A 1.0 and 0.3 samples, MCP 2025-11-25 `tools/list`, OAI petstore-expanded 3.0, OAI tictactoe 3.1). Sources and licenses are in `packages/ingest/test/fixtures/spec/README.md`. |
| Benchmark | `benchmarks/capability-discovery.mjs`. |

## 2. API and schema changes

All changes are additive, except that `next.available` for non-AppPort capabilities now means
"a native path is stated and usable", where before it was always `false`.

**Ledger statements**
- New `native` statement.
- New MCP statements: `mcp.execution`, `icons`, `mcp.toolListPartial`.
- OpenAPI interface entries gain `serverSource`.
- A2A skills gain `auth.required` and `auth.basis`.

**`QueryFilters` / `DiscoverFilters`**
- Added `providers`, `inputFields`, `outputFields` and `observedSince`.

**`SearchResult`**
- Added `native` and `evidence.stale`.

**`MatchExplanation`**
- `fields` gains `input` and `output`.
- Added `relatedMatches`.
- Evidence gains `stale` and `lastObservedAt`.

**`CapabilityView`**
- Added `native`, `freshness` and `unknown`.
- `contract` gains `outputs`, `conflicts`, `selection` and `history`.
- `next` is a union over `path`: `appport`, `native` or `none`.

**Library and operations**
- `SearchApiOptions.staleAfterDays` (default 30) is a library option, not a configuration variable.
- The AppPort operation descriptions for `search.discover` and `search.capability` are updated and fit AppPort's 500-character public limit.
- `INDEX_FORMAT` changed from 2 to 3. A running instance rebuilds its index on start, from the ledger, with no data loss.

## 3. Tests and results

| Suite | Result |
|---|---|
| `@appport/search-core` | 37/37 |
| `@appport/search-retrieval` | 13/13 |
| `@appport/search-ingest` | 51/51 |
| `@appport/search-index` | 17/17 |
| `@appport/search-browser` | 12 passed, 1 skipped (environment-gated CDP test) |
| `@appport/search-web` | 20/20 |
| `@appport/search` | 52 passed, 1 skipped (opt-in AuthBoundry conformance) |
| **Workspace `npm test`** | **204 tests: 202 passed, 0 failed, 2 skipped** |
| AuthBoundry conformance, opt-in (`AUTHBOUNDRY_CHECKOUT`, AuthBoundry `b41ffaa`, real local server) | 10/10 |
| Live, opt-in (`npm run test:live`, real public sources) | 3/3 |

**New coverage**

| Requirement | Test |
|---|---|
| A2A, MCP and OpenAPI from the specifications' own documents | `ingest/test/universal.test.ts` (10 tests) |
| Real AppPort | `search/test/universal.test.ts` uses the real example application (`@appport/core`, `@appport/server`), in addition to the Slice 5 `adoption.test.ts` |
| Cross-protocol, related but distinct (MCP `get_weather` vs OpenAPI `getWeather`) | universal: "related but distinct…" |
| One API, native identity per protocol | universal: "one API across…" |
| OpenAPI with several operations and shared schemas (`allOf`) | ingest universal (petstore); universal: "capability detail…" |
| Changed contract and its history (A → B → A) | universal: "a changed contract…" |
| Retired and reappearing, `asOf` | universal: "a changed contract…"; ingest `pipeline.test.ts` (A2A skill, OpenAPI operation, operator retirement never undone); `publishing.test.ts` (MCP complete list vs page) |
| Missing or malformed schemas | ingest universal (malformed MCP `inputSchema`; A2A has no schema and none is invented); `unknown` asserted in universal |
| Conflicting claims (crawler vs publisher) | universal: "conflicting claims…" |
| Idempotent duplicate ingestion | universal: "duplicate ingestion…" (same ids, no new versions or events) |
| Public/private isolation, including the parent filter | universal: "public and private…" |
| Explanations | universal: "related but distinct…" (fields, input fields, evidence) |
| Stable pagination and rebuild equivalence | universal: "pagination is stable…" (pages of 3 equal one list; results and details identical after a full rebuild) |
| No invocation, no grants | universal: "Search never contacts…": every endpoint the documents advertise points at a loopback server that recorded only document GETs without credentials; the AppPort application recorded GETs only and no calls; no Search credential appears in any record. |
| UI | `ui.test.ts` capability mode, extended for the native A2A path |

## 4. Clean-install verification

See section 9: a fresh clone of the commit, `npm ci`, build and `npm test`.

## 5. Index rebuild verification

- **Rebuild equivalence.** The rebuild test compares discover results, field by field (explanations and native identity included), before and after `projector.rebuild()`. It ignores only the generation stamp. It does the same for every capability's detail, history included.
- **Format change.** `INDEX_FORMAT` 3 makes an existing instance rebuild on start. The CLI test exercises a rebuild requested through the API and executed by the worker.

## 6. Real-source integration evidence

The live suite ran on 2026-12-10, against real public sources, all passing:

- **MCP Registry, first page.** Recorded as MCP server resources; no server was contacted.
- **Swagger Petstore v3, a public OpenAPI 3 document.** Recorded as an API with operation capabilities, none invoked. Each operation keeps its native identity, for example:
  ```json
  {"protocol":"openapi","protocolVersion":"3.0.4","kind":"operation","id":"createUser","operationId":"createUser","method":"POST","path":"/user","document":"https://petstore3.swagger.io/api/v3/openapi.json","documentVersion":"1.0.27"}
  ```
- **A bounded origin probe of a documentation site.** robots.txt was honoured.

No public A2A Agent Card with a stable URL was found for a live test. A2A is covered by the specification's own sample cards.

## 7. Performance

`node benchmarks/capability-discovery.mjs` builds a corpus served on loopback and records it through the real pipeline and the publishing service:

- 40 OpenAPI documents × 25 operations;
- 50 A2A cards × 10 skills;
- 20 MCP servers × 25 tools.

That is 2,110 documents, 2,000 of them capabilities. Run on Node 24.22.3, in-memory store:

| Measure | Result |
|---|---|
| Crawl of 90 documents | 2.7 s |
| Publishing 20 server + 20 tool lists | 0.4 s |
| Full index rebuild, 2,110 documents | 13.3 s |
| `discover`, intent only (200 queries) | p50 0.92 ms, p95 1.46 ms, max 5.4 ms |
| `discover`, with protocol filter | p50 0.76 ms, p95 1.06 ms |
| `discover`, with input field and auth filters | p50 0.76 ms, p95 1.04 ms |
| `capability` detail | p50 0.56 ms, p95 0.82 ms |

**The benchmark found a scaling defect that predates this slice.** The ledger declared no
indexes, so every resource read scanned whole collections and a rebuild was quadratic.

| Corpus, rebuild time | Before (base `5b0b72a`) | Slice 6 without indexes | Slice 6 with indexes |
|---|---|---|---|
| 400 documents, in-memory | 36.1 s | 42.4 s | 3.2 s |
| 400 documents, on disk | — | 191.8 s | 4.1 s |
| 1,040 documents, in-memory | — | 262 s | — |
| 2,110 documents, in-memory | — | — | 13.3 s |

Capability detail fell from about 17 ms to 0.6 ms. The fix declares FeltDB hash indexes, a
store feature, on the eight fields the ledger filters by. Query results are identical, since an
index is a projection FeltDB keeps of the same records. Slice 6's own cost before the fix was
about +17% on rebuild, from the incoming-edge currency check.

## 8. Known limitations

- **No connection, no checks of capabilities.** A2A, MCP and OpenAPI capabilities are never contacted, so nothing about them is verified. `next.available` means a path is stated, not that it works.
- **MCP tool lists come only from publishers.** Search does not open MCP sessions.
- **The A2A extended card is not read**, and A2A signatures are not verified.
- **OpenAPI:** Swagger 2.0 and remote `$ref`s are unsupported. Output fields come from the first 2xx JSON response only.
- **Matching is lexical**, BM25 over the projection. Synonyms are not matched: "forecast" does not find "weather".
- **Staleness has no configuration variable.** `staleAfterDays` is a library option; the product uses the default of 30 days.
- **Conflicts are reported for the input schema, output schema, native identity and description only.** Other predicates, such as names, tags and security, show the selected value and a count of other sources.
- **A crawl that fails is never a removal.** Retirement needs a complete, parsed document. A capability whose document disappears for good stays active until an operator retires it.
- **The relatedness check in one test is conditional.** In the "related but distinct" test, the `relatedMatches` assertion for the server-name query runs only when the result's match kind is `related`.

## 9. Delivery

The commit, branch and clean-clone results are given in the final report message for the
change. This document is part of that commit and cannot name its own hash. Search never
executes discovered capabilities, never connects to their endpoints and never issues grants.
The tests in section 3 check this.
