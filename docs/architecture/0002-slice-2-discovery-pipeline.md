# AppPort Search — Slice 2: the first discovery pipeline

Status: implemented and tested on Node 24 with local fixtures. A separate live suite was run against public endpoints.
Nothing has been deployed or published. This document records what exists, what was reused, and what is not done.

## 1. What a run does

```
Seed (origin | document | mcp-registry)
  └─ fixed discovery rules ─► DiscoveryTask (FeltDB, deterministic id, budget reserved atomically)
        └─ AppPort Services job "search.discovery.task" (idempotency key = task id, one job tenant per run)
              └─ robots.txt check ─► Retriever (network adapter) ─► pure DocumentAdapter.parse()
                    └─ ResourceLedger.observe / recordVerification (idempotency keys derived from the task id)
                    └─ proposed follow-ups ─► filtered by approved rules, origin, depth and budget ─► new tasks
```

- **Seeds** (`packages/ingest/src/pipeline.ts`):
  - `origin` expands to five probes:
    - AppPort `/.well-known/appport`, through `@appport/client` `discoverApplication`;
    - A2A `/.well-known/agent-card.json`, falling back to `/.well-known/agent.json` only after a 404;
    - RFC 9727 `/.well-known/api-catalog`;
    - `/llms.txt`;
    - the homepage (title, meta description, JSON-LD, `link rel=service-desc`).
  - `document` is one URL retrieved with a named adapter.
  - `mcp-registry` is one page of the official MCP Registry API.
- **A document cannot schedule work.** Adapters are pure functions with no I/O. They may *propose* follow-ups of three kinds: `openapi-document`, `mcp-registry-page` and `a2a-card-legacy`. A proposal becomes a task only if:
  - the run enables that rule;
  - it stays on the proposing document's origin (unless the run sets `crossOriginFollowUps`);
  - it is within `maxDepth`, `maxRequests`, `maxHosts`, `perHostRequests` and `maxRegistryPages`.

  Every refusal is recorded with its reason in the task outcome.
- **Budgets** are reserved in the same FeltDB transaction that creates the task. The run record is guarded with `ifVersion` and the task with `requireAbsent`, so concurrent schedulers cannot overspend or double-create. An AppPort probe costs 3 requests. The hard maximum is 1000 requests per run.
- **Default policy:**

  | Setting | Default |
  |---|---|
  | requests | 50 |
  | hosts | 10 |
  | requests per host | 20 |
  | depth | 2 |
  | registry pages | 3 |
  | attempts | 3 |
  | cross-origin follow-ups | off |
  | robots.txt | honoured |
- **robots.txt** follows RFC 9309, product token `AppPortSearchBot`.
  - If robots.txt is absent, retrieval is allowed. If it is unreachable, retrieval is disallowed.
  - A retryable robots failure retries the task.
  - If the robots.txt fetch is refused by destination policy, the task fails with that category (for example `blocked-destination`) rather than being reported as a robots skip.

### Task outcomes

| Status | Meaning | Ledger effect |
|---|---|---|
| `succeeded` | retrieved and parsed | observations (+ verifications for AppPort) |
| `not-modified` | 304 to a conditional request (ETag / Last-Modified cached per scope and URL) | `retrieval` statement on the known resource |
| `absent` | 404/410, or the document was empty | `retrieval {ok:false}` statement **only on an already-known resource** |
| `failed` | terminal error: blocked destination, invalid document, 4xx, unsupported content type… | same as above; adapter findings kept on the task |
| `dead-letter` | retryable error still failing on the last attempt | same as above; full error evidence kept |
| `skipped` | robots.txt disallows | nothing |

**A failure never creates a resource.** The retrieval statement is written with `observe(..., { requireExisting: true })`, which throws before any write if the identifiers resolve to nothing. A resource whose descriptor disappears stays `active`, keeps its claims and history, and its evidence summary reports `descriptor: "unavailable"` and the label `unavailable`. It is never deleted.

**A retry never duplicates.**
- Observation idempotency keys are `${taskId}:${i}`, plus `${taskId}:retrieval` for the retrieval statement.
- Verification ids are derived from `${taskId}:v${i}`.
- Task ids are derived from run, kind, adapter and URL, and the job is enqueued with `idempotencyKey = taskId`.
- `executeTask` returns immediately for a task that is already settled.

These guarantees are tested under 3 competing workers and 2 overlapping runs, repeated 5 times, and again across a process restart on a file-backed FeltDB.

## 2. Retrieval (`@appport/search-retrieval`)

`Retriever` routes each request to the `NetworkAdapter` for its network (`web`, `tor`, `private`). Only `WebNetworkAdapter` exists; any other network returns `network-unavailable`. The web adapter enforces the following.

**Address and port checks**
- Schemes are `http` and `https` only. Credentials in URLs are refused.
- Ports are limited to 80 and 443 by default.
- Refused host names: `localhost`, `metadata.google.internal`, single-label names, and the suffixes `.local`, `.internal`, `.home.arpa`, `.lan`, `.intranet`, `.corp`, `.localhost`.
- Refused addresses are the IANA special-purpose ranges:
  - IPv4: 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, documentation and benchmark ranges, multicast, 240/4.
  - IPv6: `::`, `::1`, NAT64, ULA `fc00::/7`, link-local, site-local, multicast, documentation, 6to4 and Teredo.
- IPv4-mapped and NAT64 addresses are checked through their embedded IPv4 address.

**DNS rebinding.** A host name is resolved once, and *every* answer must be allowed. The socket is pinned to the checked address through a `lookup` override, and the connected peer address is checked again after connect. Each redirect hop is re-resolved and re-checked.

**Redirects.** At most 3. An https→http downgrade is refused, and same-origin can be required per request. Conditional headers are sent on the first hop only.

**Content type** is checked before the body is read.

**Size and time limits.** 2 MiB decoded and 2 MiB on the wire. gzip, deflate and br are decompressed with byte limits and a compression-ratio limit of 50. Connect timeout is 5 s, total timeout 15 s, and the request is abortable. A request can only *tighten* the adapter's limits.

**Result.** Status, final URL, the redirect chain, remote address, media type, `sha256:` content hash, byte counts, timestamps, the adapter id and version, and an error `category` (22 categories) with `isRetryable()`.

The user agent is `AppPortSearchBot/0.1 (+https://appport.dev/search/bot)`. It is generic and never personal. **The bot information URL must actually be served before any production crawl.**

**Security finding (fixed in this slice).** Listing `::ffff:0:0/96` in the IPv6 block list blocked *every* IPv4 destination, because Node's `BlockList` matches IPv4 addresses against mapped IPv6 subnets. Fixture tests did not catch it; a live retrieval did. The range is removed (mapped addresses are unwrapped and checked as IPv4 instead), and a test now asserts that public addresses are allowed.

## 3. Protocol support — what each level means

Being able to parse a fixture is not support. Each protocol was checked at four separate levels:

| Protocol | Parsing | Discovery | Retrieval | Independent verification |
|---|---|---|---|---|
| A2A Agent Card | 1.0 (`supportedInterfaces`) and 0.3 (`url` / `additionalInterfaces`) shapes; required-field findings | `/.well-known/agent-card.json`, legacy `agent.json` after a 404 | yes (live: modelcontextprotocol.io serves a real card) | **none.** `a2a.signatures.present` is recorded and signatures are not verified (JWS/JCS not implemented); interfaces are never contacted |
| MCP Registry | `server.json` 2025-12-11 within registry pages; `deleted` status annotates only | registry seed + `nextCursor` pagination (bounded) | yes (live: registry.modelcontextprotocol.io, 2 pages) | **none.** No MCP server is ever connected; `tools/list` is not called; tools are not described and not invented |
| MCP `server.json` | yes (publisher submission) | only by submission | — | none |
| OpenAPI | 3.0 / 3.1, JSON or YAML (alias limit 100); local `$ref` resolved (depth 10, cycle-safe); remote `$ref` reported, never fetched; ≤500 operations | via api-catalog `service-desc`, llms.txt and HTML `service-desc` links, or a seed | yes (live: petstore3) | **none.** Operations are never invoked |
| AppPort | delegated to `@appport/client` `discoverApplication` (no schema of our own) | `/.well-known/appport` | yes, through the Retriever (redirects refused) | `reference-verified` → a `protocol` verification (`appport/1`, and per capability `appport/1:capability-reference`) with the discovery result as evidence. This proves reference consistency only: **not** fulfilment, publisher trust, authorization or safety (`established` is all false, and is kept) |
| llms.txt | H1, summary, links | `/llms.txt` | yes (live) | — |
| RFC 9727 api-catalog | linkset `service-desc` / `service-doc` | `/.well-known/api-catalog` | yes | — |
| HTML / JSON-LD | regex extraction of title, meta description, JSON-LD blocks and `link rel` (no DOM; scripts never run) | homepage | yes (live) | — |

**Not supported:**
- Swagger 2.0 (rejected with a finding).
- MCP Server Cards (SEP-2127): exact fields were not verified, so they are not implemented.
- MCP `initialize` / `tools/list` probing (needs D6-style opt-in and an isolated prober).
- A2A authenticated extended cards and signature verification.
- Following documentation indexes beyond llms.txt links.
- Sitemaps.
- An open-web search provider (decision D2 remains open).

## 4. Durable jobs: reuse of AppPort Services

Discovery tasks run on **AppPort Services Jobs** on the ledger's FeltDB instance. No second job system was built. Services owns the durable queue, leases, retry backoff (1 s × 2^attempt) and idempotent enqueue. Search owns the task records, the evidence, and dead-letter outcomes.

- **Production configuration:** the host passes its own `createServices({ db, application, authorizer })`, using its AuthBoundry authorizer, together with an `operator` identity. Each job is enqueued by that identity, branded through `services.identify` for the run's job tenant.
  - In this mode the handler receives a full execution context, including lease renewal. Tested with an authorizer in `publishing.test.ts`.
- **Local default:** `trustedLocalJobs: true`. This is for development and tests only.

Findings in `@appport/services` 0.23.0 (upstream; not modified from here):
1. Without an authorizer (`trustedLocalJobs`), the handler receives no execution context, so there is no lease renewal. In the same mode, `JobTerminalError` is not honoured (the job retries). Search therefore never relies on `JobTerminalError`: terminal outcomes are settled in Search's own task record, and the job completes.
2. With an authorizer configured, `trustedLocalJobs` no longer applies: `enqueue` requires a verified principal.
3. `listDueJobs(tenant)` reads the whole tenant through an unbounded `find`, which FeltDB refuses above 1000 matching records. Search uses **one job tenant per run** (≤ 1000 tasks per run, matching the hard budget). A long-lived worker needs a bounded due-job query upstream.

`DiscoveryWorker.drain(runId)` drives one run with bounded concurrency (default 4) and at most one in-flight retrieval per host. There is **no long-running multi-run worker daemon yet**: a host calls `drain` (as the tests and live suite do) or `executeJob` itself.

## 5. Evidence and provenance

Every observation records the following:
- **Where and how it was found:** source (kind, id, adapter, adapter version, original URL), network and visibility.
- **What was retrieved:** observed time, retrieval time, protocol name and version, the content hash, and (for descriptors) a reference to the retained original.
- **Why it was retrieved:** the discovery provenance `{ runId, taskId, rule, depth, discoveredFrom }`.

Original descriptors (Agent Card, OpenAPI, llms.txt, api-catalog) are kept content-addressed in FeltDB collection `source_documents` when they are ≤ 1 MiB and the run enables retention. Rights retention is `full` only when an original is stored, and `metadata-only` otherwise. Task outcomes hold the retrieval summary, adapter findings, accepted and refused follow-ups, and the error category with its retryability.

## 6. Publisher registration (`packages/ingest/src/publishing.ts`)

- **Authentication reuses AppPort Services API keys.** Each publisher is a Services tenant (tenant id = publisher id). The host operator issues keys, and AuthBoundry authorizes `apikeys.create` and `apikeys.revoke`. `authenticate(secret)` maps the key principal's tenant to an active publisher. A revoked key stops authenticating.
- **Ownership of a resource is the ledger's registration record.** It was added in this slice to `@appport/search-core`.
  - The first publisher to register a resource holds it.
  - Registration is atomic with the observation. Another publisher's register, update, submit, retire, reactivate or challenge is `FORBIDDEN` and writes nothing.
  - Merging resources registered by different publishers is refused.
  - Crawling never registers, and the crawler keeps observing registered resources. Crawler and publisher claims sit side by side, each attributed to its source.
- **Operations:**
  - `register` covers the resource, its interfaces (`api-endpoint` identifiers plus an `interfaces` claim) and its capabilities (`publisher-ref` ids, each registered).
  - `submitDocument` handles an Agent Card, OpenAPI document or MCP `server.json`, parsed by the crawler's own adapters. The submission is not fetched and nothing in it is contacted.
  - `update`, `retire` and `reactivate` are available to the registrant only.
- **Publishing never confers verification.** Ownership verification is **opt-in**:
  1. The registrant requests a challenge for an origin that belongs to one of the resource's identifiers.
  2. It serves `appport-search-verification=<token>` at `/.well-known/appport-search-verification.txt`.
  3. `verifyOwnership` retrieves the file through the Retriever (destination policy, same-origin redirects, 4 KiB limit).
  4. Success or failure is recorded as an `ownership` verification whose target is `publisher:<id>`, with the retrieval as evidence. A success expires after 30 days.

  No endpoint, protocol or capability label follows from ownership.

## 7. Network boundary: Tor and private networks

- `Network = "web" | "tor" | "private"` is stored on every record. The Retriever routes by network.
- `WebNetworkAdapter` refuses `.onion` with `network-mismatch`.
- `DiscoveryService.startRun` refuses any network other than `web`.

**No Tor adapter exists, and no `.onion` retrieval happens in this slice.**

Before a Tor adapter may be written or enabled (decision D7), all of the following are required:
- **Legal:** written sign-off for the hosting jurisdiction, covering retrieval and storage of onion content, CSAM and illegal-content handling, mandatory reporting duties, and the retention/takedown policy (D5).
- **Operational:**
  - An isolated egress host (never the web crawler's).
  - A pinned Tor client with stream isolation per task.
  - No clearnet fallback.
  - Hidden-service-aware rate limits far below the web defaults.
  - Separate storage namespace, with `network: "tor"` records invisible to web viewers by default.
- **Abuse:**
  - Seeds only from an allow-list reviewed by a person (no link following across onion services).
  - Content-type allow-list limited to machine-readable descriptors; no media.
  - Hash-matching against known-illegal content before any retention.
  - A kill switch, and audit of every run.

The `private` network (enterprise intranets) needs a customer-hosted adapter. The service must not reach private addresses from its own infrastructure.

## 8. Changes to Slice 1 (backward compatible)

- **New strong identifier scheme `capability-ref`** (document URL plus a fragment that is part of the identity).
  - *Bug found by the pipeline tests:* `url` normalization drops fragments. Every A2A skill, OpenAPI operation and AppPort capability of one document therefore collapsed into **one** capability resource.
  - Adapters now use `capability-ref`. Existing `url` semantics are unchanged.
- **`describe()` relationships are now current, not cumulative.**
  - Outgoing relationships are those asserted by the latest observation of each (source, adapter). Incoming relationships are the latest assertion per (kind, from, source).
  - Previously, re-observing a card doubled its edges, and a skill removed from a card stayed listed. All relationship records remain in history.
- **Added to the ledger:**
  - `observe(input, { requireExisting, registrant })`;
  - registrations;
  - the `FORBIDDEN` error code;
  - idempotent `recordVerification`;
  - `protocol` and `discovery` provenance on observations;
  - evidence `descriptor` availability.

## 9. Infrastructure dependencies

- **Runtime:** Node **24+**, required by `@feltdb/core`. The minimum is enforced by `engines`, `.npmrc` `engine-strict`, `.nvmrc`, and a CI step that fails on Node < 24. Node 22 was used for an early experiment only and is **not** a supported runtime.
- **Packages:** `@feltdb/core` 0.26.0, `@appport/services` 0.23.0, `@appport/client` 1.2.0 and `yaml` (runtime). The test-only fixtures use `@appport/protocol` 1.8.0, `@appport/core` 1.14.0, `@appport/server` 1.5.1, `@appport/authorization` 1.4.0 and `@appport/schema` 1.2.2, so the AppPort fixture is a real AppPort server.
- **Network:** outbound HTTPS to public hosts, with DNS. The live suite also needs `registry.modelcontextprotocol.io`, `petstore3.swagger.io` and `modelcontextprotocol.io`.

## 10. Known limitations

- **Read cost:** no FeltDB indexes are declared. `tasks(runId)` and the registry page count read every task of the run.
- **robots.txt** is cached in memory per process only.
- **Leases:** a job whose lease expires mid-task (30 s; the worst-case task is about 30 s) can run twice. Ledger writes are idempotent; the second settle overwrites the same outcome. Lease renewal is not called yet.
- **Retained originals** are stored base64 in FeltDB. AppPort Services' FeltDB object store (`files`) is the better long-term home.
- **HTML extraction** uses regular expressions over at most 2 MiB. It is good enough for `<title>`, meta, JSON-LD and `link`, and not a general HTML parser.
- **Duplicate detection across protocols** (the same agent seen via an A2A card and an MCP registry entry) still depends on shared strong identifiers. Otherwise it yields only weak duplicate candidates, as designed.
- **No search, ranking or index yet:** that is Slice 3.

## 11. Next slice

**Slice 3: a working search API over discovered resources.**
- A rebuildable search-index abstraction, fed from the ledger (the ledger stays authoritative; the index ranks).
- Lexical search first (D3), with capability-oriented fields: name, description, tags, input/output schema terms, protocol, availability and evidence labels.
- `search.discover({ intent, types, filters })` returning resources with their evidence, so the following call returns agents discovered from the internet by this pipeline:

  ```ts
  search.discover({ intent: "Find an agent that can research and arrange travel", types: ["agent", "capability"] })
  ```
- Visibility filtering inside the index query.
- A long-running multi-run worker, and a scheduled re-discovery of known resources.
