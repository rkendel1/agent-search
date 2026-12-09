# AppPort Search — Slice 0: architecture and reality assessment

Status: **assessment complete; Slice 1 started** (see §14 for what is implemented vs designed).
Date: 2026-12-09.

Everything in this document is labelled as one of:
**[exists]** verified in published code · **[gap]** verified absent · **[decision]** proposed, needs approval where marked ·
**[implemented]** in this repository with tests · **[designed]** not yet built.

---

## 1. What was inspected

| Source | Version / commit | How |
|---|---|---|
| `rkendel1/appport` (protocol, core, sdk, mcp, authorization, integration, schema, server, client, transports, testing) | `c34f85c` | cloned, READMEs + spec + schemas read |
| `rkendel1/appport-services` (`@appport/services`, `@appport/runtime`) | `2b4e201` | cloned, README + docs read |
| `@feltdb/core` | 0.26.0 (npm) | tarball read; behaviour first probed on Node 22 (memory + file runtimes); all later work runs on Node 24, the required minimum |
| npm `@appport/*` listing | 2026-12-09 | 36 packages listed, descriptions read |
| `rkendel1/agent-search` (this repo) | empty | — |

Not inspected (not needed for the questions below, or not reachable here): AuthBoundry, AppBoundry, `@appport/resolver*`, EVE.
Claims about those systems in this document are limited to what the AppPort / Services READMEs say about them.

---

## 2. Q1 — What existing AppPort functionality can be reused directly?

| Need in Search | Existing piece | Evidence | Use |
|---|---|---|---|
| Exposing Search as capabilities (REST + MCP + typed client) | `@appport/core` `defineCapability`, `@appport/server` (HTTP/WS), `@appport/client`, `@appport/sdk` | core/sdk READMEs **[exists]** | Search's public API is an AppPort application. Do not hand-roll a REST framework. |
| MCP interface for consumers | `@appport/mcp` `createMcpHandler` — stateless Streamable HTTP, AppPort stays the authority | mcp README **[exists]** | `search.discover` etc. become MCP tools for free. |
| Authorization model | `@appport/authorization` (`permissionAuthorizer`, `combineAuthorizers`, UNAUTHORIZED vs FORBIDDEN) | authz README **[exists]** | Permissions like `search.query`, `search.publish`, `search.network.tor`. |
| API keys (create / rotate / revoke / audit / authenticate, tenant-scoped) | `@appport/services` API Keys | services README, `docs/capabilities.md` **[exists]** | Search keys = AppPort Services keys. Do not build a second key system. |
| Durable ingestion queue, retries, leases | `@appport/services` Jobs (durable lease/retry in FeltDB) | `docs/capabilities.md` **[exists]** | Crawl / fetch / probe / re-index work items. |
| Freshness revisits | `@appport/services` Schedules | `docs/capabilities.md` **[exists]** | Recrawl and re-verification cadence. |
| Publisher change notifications | `@appport/services` Webhooks (durable, signed, replayable) | services README **[exists]** | Notify publishers of verification results / takedowns. |
| Outbound credential custody | Services Credentials + `ScopedSecretsResolver`; AuthBoundry authorizes, AppBoundry resolves | services README **[exists]** | Paid search-provider keys never live in Search's state. |
| Effect evidence by run id | `services.evidence.findByRunId` | services README **[exists]** | Evidence of ingestion job effects. |
| Durable authoritative state | `@feltdb/core`: durable acked writes, atomic multi-record transactions, `requireAbsent` / `ifVersion` guards, bounded paged queries (`eq/in/range/contains/matches`) | README + probe in this session **[exists]** | Authoritative resource ledger (see §5, §9). |
| **Discovering AppPort applications on the web** | `GET /.well-known/appport` (spec §16), `appport.public-description/1`, `AppPort.discoverApplication()` returning `not-published / unavailable / malformed / unresolved / reference-verified` and `established: { publisherTrust:false, authorization:false, approval:false, invoked:false }` | spec §16, sdk README **[exists]** | First-class ingestion adapter. Its state vocabulary is exactly the claims-vs-verification discipline Search needs; reuse it, don't restate it. |
| Capability claim evaluation | `@appport/core` `CanonicalContractRegistry`, `discoverCanonical`, `evaluateFulfillment` (`valid / unverified / stale / invalid`) | core README **[exists]** | Evaluating whether an AppPort provider's claim to fulfil a canonical capability holds. |
| Verification evidence format | `appport.verification-evidence/1` (`verified / unverified / unverifiable`, per-method `confirmed / contradicted / unavailable / not-run`) | `spec/schemas/verification-evidence.schema.json` **[exists]** | Shape of Search's capability-verification evidence for AppPort resources; Search's own record generalises it to non-AppPort protocols. |
| Capability matching helpers | `@appport/integration` `findCapabilities`, `classifyDeclarations`, `pairFields` | integration README **[exists]** | Candidate input/output schema compatibility scoring (Slice 4). Pure functions, no network. |

## 3. Q2 — What needs to be created?

| Piece | Why it does not exist | Slice |
|---|---|---|
| Universal resource ledger (identity, identifiers, observations, statements, relationships, verification, lifecycle, visibility) | Nothing in AppPort models third-party resources; `ApplicationRegistry` tracks *your own* applications' manifests | 1 **[implemented, see §14]** |
| Search projection (lexical index + filters + type-specific rankers) | **[gap]** FeltDB queries are deterministic filters; its `semantic` clause re-ranks a page and "is never enlarged or refilled" — it is not a retrieval index | 2 / 5 |
| Protocol ingestion adapters: A2A Agent Card, MCP (`initialize` + `tools/list`), OpenAPI, AppPort well-known, llms.txt, JSON-LD/schema.org, HTML | none exist | 2, 4 |
| Safe fetcher (SSRF guard, redirect policy, byte/time limits, robots.txt, content-type allow-list) | AppPort's `discoverApplication` has redirect/origin/size limits for its own documents only | 2 |
| Web discovery provider adapter (purchased) | none | 2 |
| Publisher API (register / update / retire / ownership verification) | none | 3 |
| Per-key rate limits and quotas, usage metering, cost accounting | **[gap]** `appport-services/docs/api-keys.md`: "Rate limits and usage quotas are **not** implemented per key" | 5, 7 |
| Billing | **[gap]** no billing boundary in any inspected package | 7 |
| Python SDK | none | 5 |
| Tor fetcher (isolated egress) | none | 6 |

Recommendation: per-key quotas/metering belong in **AppPort Services** (every AppPort API product needs them), not in Search. That is a cross-repo decision → **D4**.

## 4. Q3 — Canonical resource identity model **[implemented]**

Principles (all enforced in `packages/core`):

1. **Resource id is opaque and minted by Search** (`res_…`). It is never derived from a URL, hostname, or name, so it survives URL changes, ownership changes and re-hosting.
2. **Identifiers are typed** `(scheme, value)` pairs, normalised deterministically. Schemes are *strong* (may establish identity) or *weak* (may only suggest duplicates):
   - strong: `url`, `a2a-agent-card`, `mcp-endpoint`, `openapi-document`, `appport-origin`, `api-endpoint`, `did`, `doi`, `publisher-ref` (`<publisherId>/<localId>`)
   - weak: `hostname`, `name`
   **Sharing a hostname never merges resources** — `hostname` is weak by construction.
3. **Identifier uniqueness is enforced by the database**, not by application logic: the identifier record's key is `sha256(scope, resourceType, scheme, value)` and is claimed with a FeltDB `requireAbsent` guard in the same atomic transaction that creates the resource. Two concurrent ingests of the same thing cannot create two resources (verified in tests).
4. Keys include the **resource type**, so an `mcp_server` and the `agent` that uses it may share an endpoint URL and remain two resources joined by a relationship.
5. Keys include the **visibility scope**, so a private organisation's resource can never attach to, or reveal, a public one (and vice versa).
6. **Resolution is deterministic:** 0 strong matches → new resource; 1 → attach; >1 → **identity conflict**: the observation is preserved, nothing is attached, the candidates are reported. Search never auto-merges on ambiguity.
7. **Merge is explicit** (`mergeResources`): the loser becomes `merged` with `mergedInto`, its identifiers are re-pointed, its statements stay under its own id and are read through the winner. Nothing is deleted. Old ids keep resolving.
8. **Lifecycle** (`active / retired / suspended / merged`) changes are append-only events with actor and reason.

## 5. Q4 — How public discovery and registered publishing coexist

Both are just **sources of observations** into the same ledger; neither owns a resource.

```
 crawler / provider / protocol probe ─┐
                                      ├─► Observation (source, network, rights, time, parser version, content hash)
 publisher API / SDK / manifest ──────┘        └─► Statements (predicate, value, basis) ─► Resource (by identity resolution)
```

- A crawled A2A card and a publisher registration for the same card URL resolve to **one** resource with **two sets of claims**, each attributed.
- Each statement carries its **basis**: `declared` (asserted by the resource's operator — a registration, an Agent Card, an MCP `tools/list`), `extracted` (our parser derived it from content), `observed` (we witnessed it independent of claims — status code, content hash, response time).
- Publishers get a `publisher-ref` identifier so they can update a resource without relying on our crawler, and an ownership verification record (§8) once proven.
- Conflicting claims are **kept side by side**; the read view shows all of them, and only *display* selection is deterministic (precedence: ownership-verified publisher declaration > observed > other declared > extracted; then most recent).

## 6. Q5 — Normalising A2A, MCP, OpenAPI, AppPort and machine-readable sites **[implemented in Slice 2, except MCP probing; see 0002]**

One adapter per protocol; each emits `ObservationInput` (the Slice 1 contract) and stores the original document's hash (and the document itself where retention rights allow). No new protocol is invented.

| Source | Discovery entry point | Resource(s) | Key statements | Relationships |
|---|---|---|---|---|
| A2A | `/.well-known/agent-card.json` (A2A spec; legacy `agent.json`) | `agent` (id: `a2a-agent-card`) | name, description, skills[], input/output modes, auth schemes, provider | agent `implements` capability (one `capability` resource per skill, `publisher-ref`-style id `card#skill`) |
| MCP | endpoint URL from registries / manifests / publisher; `initialize` + `tools/list` (read-only, **no `tools/call` ever**) | `mcp_server` (id: `mcp-endpoint`) | serverInfo, protocolVersion, tools[] with input schemas | server `exposes` capability per tool |
| OpenAPI | `openapi.json/yaml`, links from docs, APIs.guru-style directories | `api` (id: `openapi-document`) | info, servers, securitySchemes, operations | api `exposes` capability per operationId |
| AppPort | `/.well-known/appport` via `AppPort.discoverApplication()` | `service` (id: `appport-origin`) | manifest capabilities, `contractDigest`, discovery state verbatim | service `exposes` capability; capability `fulfills` canonical capability (claim status from `evaluateFulfillment`) |
| llms.txt | `/llms.txt` | `website` | summary, linked docs | website `has_documentation` document |
| JSON-LD / schema.org | `<script type="application/ld+json">` | by `@type` (Organization, Dataset, SoftwareApplication, WebAPI…) | mapped properties | `published_by` organization |
| HTML | fetch | `document` (id: `url`) | title, description, language (extracted) | link graph (observed) |

The `capability` resource is the unit agents search on: name, description, input schema, output schema, protocol, the interface that reaches it, and its verification state.

## 7. Q6 — Ranking information vs agents vs capabilities **[designed]**

One retrieval stage, **per-type rankers**, and **verification is a filter and a separate field, never blended into relevance**.

1. **Candidate retrieval** (type-agnostic): BM25 over name/description/skills/tool docs + structured filters (type, protocol, network, auth scheme, status, visibility) evaluated *in the index query*. Optional embedding recall when a model is configured; keyword path always works.
2. **Type rankers** (deterministic features, explainable):
   - *information*: lexical relevance, freshness, source quality signal, duplicate collapse.
   - *agent / capability / api / mcp_server*: lexical/semantic match on capability text, **schema compatibility** (requested input/output vs declared schemas, via `@appport/integration` field pairing), protocol compatibility, constraint match (region, language, auth), endpoint availability recency.
3. **Response** returns, per result: `score` (relevance only), `explanation` (feature contributions), and an **independent** `evidence` object: `{ declared, ownership, endpoint, protocol, capability, corroborated, availability }`. Callers can require `minimum evidence` (e.g. `endpoint: "verified"`) as a hard filter.

Popularity is not used as a reliability signal; registration earns nothing in ranking.

## 8. Q7 — Claims vs independent verification **[implemented: model; designed: verifiers]**

Three separate record kinds, never collapsed:

| Fact | Record | Example |
|---|---|---|
| Someone *says* X | `Statement` with `basis: "declared"` and the source | publisher says endpoint supports `check_availability` |
| We *saw* X | `Statement` with `basis: "observed"` | MCP server answered `initialize` in 140 ms |
| We *checked* X deliberately | `VerificationRecord` `{dimension, target, outcome, method, verifier, evidence, checkedAt, expiresAt}` | `tools/list` contained `check_availability` with a matching schema |

Dimensions: `ownership`, `endpoint`, `protocol`, `capability`, `corroboration`. Outcomes: `verified`, `failed`, `unverifiable`. Verification **expires**. The derived summary maps to the requested vocabulary: *self-declared, ownership verified, endpoint verified, protocol verified, capability verified, independently corroborated, unverified, unavailable, suspended*. A verified endpoint does not imply capability verified; nothing implies authorization.

"Capability verified" in the strong sense (the capability *behaves* correctly) requires executing it. Search does **not** do that by default (§11). Where a publisher supplies a declared, side-effect-free verification method (the AppPort `verification` model), it can be run under an explicit, separately authorized policy → **D6**.

## 9. Q8 — Preventing private resource leakage **[implemented in the ledger; designed for the index]**

- Every record (resource, identifier, observation, statement, relationship, verification, event) carries its **visibility scope** (`public` or `organization:<id>`).
- Every read takes a **Viewer** (the set of scopes the API key may see). For every *list/query* read the scope is a **predicate inside the FeltDB query**, not a post-filter. Point reads by id (`describe`, `history`, lifecycle operations) check the record's scope immediately after the key lookup and report `NOT_FOUND`, indistinguishable from non-existence; nothing is returned or derived before that check.
- Identifier keys include the scope (§4.5), so cross-scope identity resolution is impossible.
- The search projection (Slice 2/5) will use **physically separate indexes per private organisation** plus one public index; a query fans out only to the indexes the key is scoped to. Separate indexes remove the "forgot the filter" class of bug entirely.
- Private sources are ingested only through customer-authorized adapters with their own egress (Slice 6).

## 10. Q9 — Initial public API contract **[designed]**

Exposed as AppPort capabilities (so REST, WebSocket and MCP come from existing packages). Versioned `v1`.

| Capability | Input (abridged) | Output |
|---|---|---|
| `search.discover@1` | `intent` or `query`, `types[]`, `protocols[]`, `networks[]` (default `["web"]`), `filters`, `minimumEvidence`, `limit` (≤50), `cursor`, `timeoutMs` | `results[]: { resource, score, explanation, evidence, interfaces, freshness, provenance }`, `nextCursor`, `usage` |
| `search.web@1` | `query`, `limit`, `cursor`, `freshness` | same shape, `types` fixed to information types |
| `search.agents@1` | `intent`, `protocols`, `inputSchema?`, `outputSchema?`, constraints | same shape, `types: ["agent"]` |
| `search.capabilities@1` | `intent`, `protocols`, schema hints | capabilities with the interface that reaches each |
| `search.resource.get@1` | `id`, `at?` (point in time) | full `ResourceView` (all claims, history) |
| `search.publish@1` / `search.publish.update@1` / `search.publish.retire@1` | resource declaration | resource id + resolution outcome |
| `search.report@1` | resource id, `kind` (impersonation, malicious, unavailable, unauthorized listing), details | report id |

Interfaces in results are **descriptions** (`{ protocol, endpoint, auth: { schemes } }`); Search never forwards credentials and has no `invoke` capability.
The TypeScript SDK is a thin typed wrapper over `@appport/client` (`new Search({ apiKey }).discover(...)`, as in the brief); Python SDK is generated from the same JSON Schemas.

## 11. Discovery ≠ authorization ≠ execution

Search's permissions stop at `search.*`. Probing is limited to read-only protocol introspection (`GET` of descriptors, MCP `initialize`/`tools/list`, A2A card fetch). Search never sends caller credentials to a discovered endpoint, never calls a discovered tool, never submits a form. Execution belongs to the caller's runtime, authorized by AuthBoundry/AppPort bindings. EVE (optional consumer) does: `search.agents` → choose → AppPort/AuthBoundry authorization → invoke. **No EVE, FeltKit or model-provider dependency** in any Search package (enforced by `package.json`).

## 12. Q10 — Own vs buy

| Own (product asset) | Buy / rent (replaceable adapter) |
|---|---|
| Resource ledger, identity resolution, provenance, verification records | Web search results for open-web recall (Brave Search API / Bing-replacement / Exa / Tavily — choose by licence terms permitting storage, **D2**) |
| Protocol adapters (A2A, MCP, OpenAPI, AppPort, llms.txt, JSON-LD) and verifiers | Embedding model for optional semantic recall (any provider or local model behind one interface) |
| Safe fetcher, focused crawler for machine-readable endpoints | Bulk web corpus (Common Crawl) for seeding `.well-known` probes — free, licence-check per use |
| Search projection and type rankers | Lexical engine: start with an embedded BM25 index for the first release; move to OpenSearch / Tantivy / Postgres FTS when corpus size requires (**D3**) |
| Publisher API, evidence and reporting workflow | Tor connectivity (run our own Tor client in an isolated egress; no third-party gateway) |

Do **not** build a general-purpose web crawler in year one. Own the *machine-facing* crawl (well-known endpoints, manifests, specs) where existing engines are weak; rent human-web recall.

## 13. Q11 — Licensing, operational and security implications

**Conventional web**
- Honour `robots.txt` (RFC 9309) per user-agent, crawl-delay, `noindex`/`nosnippet`, and opt-out headers; identify the crawler with a stable UA and contact page (generic, not personal).
- Store **metadata + content hash** by default; store full content only where rights allow (`rights.retention` on every observation is implemented now). Snippets in results are short and attributed.
- Paid search-provider terms frequently **forbid storing results** or building an index from them. Provider results must be marked `retention: "no-store"` or `"metadata-only"` per contract — **D2 blocks Slice 2's provider choice**.
- Takedown / removal requests: retire + suppress from index; ledger keeps a minimal tombstone (id, reason, time) — legal review of retention needed (**D5**).

**Security (all slices that fetch)**
- SSRF: resolve DNS ourselves, refuse private/loopback/link-local/metadata ranges, re-check after every redirect, cap redirects (≤3), same-scheme only, bytes ≤ 2 MiB default, total time ≤ 10 s, content-type allow-list, no cookies, no credentials, no JS execution.
- All retrieved text is **untrusted data**. It is never placed in an instruction position of any model prompt; adapters parse it as data. Prompt-injection text in descriptions is indexed as text and flagged, not obeyed.
- Malicious manifests: schema-validate, size-cap, depth-cap; refuse `$ref` to remote documents during parsing.

**Tor**
- Separate egress workers (own network namespace, Tor SOCKS only, no clearnet route), separate queues, separate resource scope tagging (`network: "tor"`), never mixed into default results; requires explicit `networks: ["tor"]` **and** a key permission `search.network.tor`.
- Text-only retrieval, no media download, aggressive size caps, content classification before indexing, a deny-list for known abuse categories, and a reporting path. Legal exposure (storing/serving illegal material, jurisdiction) requires counsel sign-off **before** any Tor fetching — **D7 (blocking for Slice 6 only)**.

## 14. Q12 — Smallest production-usable first release

**"Machine-readable resource search"** — not a web search engine:

1. Ledger (Slice 1, done) persisted on FeltDB.
2. Adapters: A2A Agent Card, MCP (`initialize` + `tools/list`), OpenAPI, AppPort well-known. Seeds: publisher submissions + a curated list of public registries/directories + `.well-known` probes over a bounded host list.
3. Publisher API: register / update / retire, DNS-TXT or `.well-known` ownership proof.
4. Verifiers: endpoint, protocol, ownership (capability = "declared tool present with schema" only).
5. `search.discover`, `search.agents`, `search.capabilities`, `search.resource.get` over a BM25 projection, public scope only.
6. Auth via AppPort Services API keys; per-key quotas (D4).
7. TypeScript SDK + MCP endpoint.

Out of v1: open-web recall (until D2), Tor (D7), private sources, Python SDK, billing UI.

---

## 15. Decisions requiring approval

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| D1 | Repository layout: npm workspaces; packages `@appport/search-core` (ledger, server-side), later `@appport/search` (client SDK), `@appport/search-server` | as recommended | nothing (reversible) |
| D2 | Web search provider for open-web recall, chosen on **storage/indexing licence terms** first, price second | evaluate Brave, Exa, Tavily, Bing-successor terms; no provider until terms reviewed | Slice 2 open-web adapter |
| D3 | Lexical engine for the projection | embedded BM25 for v1 (rebuildable from ledger), interface allows OpenSearch/Tantivy later | Slice 2/5 scale only |
| D4 | Where per-key quotas, rate limits and usage metering live | add to **AppPort Services** (shared by every AppPort API product) | Slice 5 |
| D5 | Retention of removed/taken-down content and tombstones | legal review | Slice 3 removal flow |
| D6 | Whether Search may ever run publisher-declared verification methods (side-effect-free) | only under explicit per-publisher opt-in, isolated, metered | capability-verified state beyond "tool present" |
| D7 | Tor retrieval: legal sign-off, hosting jurisdiction, abuse policy | do not fetch until signed off | Slice 6 |
| D8 | Publishing `@appport/search-*` to npm | not until Slice 5; packages are `private: true` now | release |
| D9 | Hosting (Hetzner host via `@appport/hetzner-deploy`, as other AppPort services?) and managed FeltDB vs local file runtime | managed FeltDB in production | first deployment |

**No decision blocks Slice 1**, so Slice 1 was started.

## 16. Implementation status (as of this commit)

| Item | State |
|---|---|
| Canonical resource model, typed identifiers, normalisation | **implemented + tested** |
| DB-enforced identifier uniqueness, concurrent ingest safety | **implemented + tested** |
| Identity resolution (new / attach / conflict), weak-identifier duplicate candidates | **implemented + tested** |
| Observations with provenance, rights, parser version, content hash; idempotent replay | **implemented + tested** |
| Statements with basis; history preserved; point-in-time reads; explicit retraction | **implemented + tested** |
| Relationships with provenance (targets resolved or created by identity) | **implemented + tested** |
| Verification records + derived evidence summary with expiry | **implemented + tested** |
| Lifecycle: retire / suspend / reactivate / explicit merge, append-only events | **implemented + tested** |
| Durable file-backed ledger survives reopen | **implemented + tested** |
| Visibility scopes enforced inside every ledger query | **implemented + tested** |
| Publisher records, registration ownership guard, API-key authentication (AppPort Services), opt-in ownership challenge | **implemented + tested (Slice 2)** |
| Safe retrieval (`@appport/search-retrieval`): SSRF, DNS rebinding, redirects, limits, conditional GET | **implemented + tested (Slice 2)** |
| Protocol adapters: A2A, MCP Registry / server.json, OpenAPI 3.x, AppPort (via `@appport/client`), llms.txt, api-catalog, HTML/JSON-LD | **implemented + tested (Slice 2); verification levels in 0002 §3** |
| Discovery runs on AppPort Services Jobs: budgets, robots.txt, idempotent retries, dead letters | **implemented + tested (Slice 2)** |
| Network adapter boundary (web / tor / private) | **web implemented; Tor and private refused (see 0002 §7)** |
| Search index, search API, SDKs, MCP probing, billing | **designed only (Slice 3+)** |

Slice 2 is documented in [`0002-slice-2-discovery-pipeline.md`](0002-slice-2-discovery-pipeline.md).

### Known limitations of the Slice 1 implementation

- **No FeltDB indexes are declared yet.** FeltDB reports `full-scan` plans for the ledger's queries. Correct, but read cost grows with the
  ledger. Declaring indexes (or a state contract) on `resourceId`, `scopeKey`, `from`, `to`, `key` is required before corpus growth; measure first.
- **Reads of one resource are capped at 10,000 records per collection** and fail with `TOO_LARGE` rather than truncating.
- **Ordering within one millisecond across processes is undefined.** Ids are monotonic within a process only.
- **`lastObservedAt` is derived** from observations in the view, not stored: attaching an observation never writes the resource row, so
  concurrent ingests of one resource do not contend (a stored field made 12 concurrent attaches exhaust retries in testing).
- **Ownership verification target convention**: an `ownership` verification's `target` is the source key it proves (`publisher:<id>`).
  The `.well-known` token proof flow was implemented in Slice 2; DNS TXT proof is not implemented.
- **Node 24 is the minimum** (required by `@feltdb/core`), enforced by `engines`, `engine-strict`, `.nvmrc` and CI. An early Slice 1 run on
  Node 22 passed, but that is not a compatibility claim and Node 22 is not supported.
