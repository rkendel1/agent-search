# Slice 8 — Verification and ecosystem intelligence

Status: implementation on branch `claude/slice-8-verification`, starting from Slice 7
(`3e80d45` implementation, `1947eb9` verification record). Not merged, published or deployed.

Section 0 was written from the inspection, before any code changed. Later sections record
what was built and what was measured.

## 0. Inspection: what exists, what is reused, what is built, what is a gap

### 0.1 What the checkout already has

| Area | Existing, verified in code | Where |
|---|---|---|
| Verification records | Append-only `verifications` collection. `recordVerification(input, viewer, {idempotencyKey})` writes a record with `dimension` (ownership, endpoint, protocol, capability, corroboration), `target`, `outcome` (`verified`/`failed`/`unverifiable`), `method`, `verifier: SourceRef`, `checkedAt`, `expiresAt`, and `evidence {kind, digest, ref, data}`. Each write also writes a change-journal entry, so the index re-projects. | `packages/core/src/ledger.ts:685`, `model.ts` |
| Evidence summary | `summarizeEvidence` keeps the latest record per (dimension, target) and derives `expired` from `expiresAt`. It also derives `availability` from observed `retrieval` statements and produces labels (`protocol-verified`, `unverified`, `unavailable` and others). | `packages/core/src/evidence.ts` |
| Protocol verification that exists today | **AppPort only.** Discovery runs `@appport/protocol` public discovery and records `protocol` verifications for the service (`appport/1`) and for each capability (`appport/1:capability-reference`), with a 7-day TTL. | `packages/ingest/src/adapters/appport.ts:190-215` |
| Ownership verification | Slice 7: HTTPS well-known and DNS TXT. Recorded as dimension `ownership`, target `publisher:<id>`. Kept separate from protocol. | `publications.ts:765`, `publishing.ts:381` |
| Safe retrieval | `Retriever` is **GET only** (`web.ts:344`), with a destination policy (no private ranges), redirect limits, a size limit, a timeout and conditional requests. | `packages/retrieval` |
| Durable work | `DiscoveryService`: one run → tasks → AppPort Services jobs (leases, retry, dead-letter), per-run request/host budgets, robots.txt. Task outcomes keep the retrieval summary, adapter status, findings, protocol, observation ids, `contentRef` (retained original ≤ 1 MiB) and the retrieval's content hash. | `packages/ingest/src/pipeline.ts` |
| Contract parsing | Pure adapters: A2A card (0.3 and 1.x), OpenAPI 3.0/3.1 (local `$ref` only; Swagger 2.0 refused), MCP `server.json`/registry, MCP `tools/list` (publisher-submitted only), llms.txt, api-catalog, HTML. | `packages/ingest/src/adapters` |
| Change detection | Publication refresh compares the **content hash** of the re-retrieved document with the previous one. It does not compare contracts. | `publications.ts:945` |
| Contract history (read side) | `contractVersions` / `digestOf` group a capability's observations by the digest of its contract statements. | `packages/index/src/api.ts:695-740` |
| Relationships | Observation relationships (`exposes`, `implements`, `links_to`, `describes`, `has_documentation`, ...) with currency rules. **Duplicate candidates** come from shared weak identifiers (hostname, name) and are recorded at observe time. | `ledger.ts` |
| Ranking | BM25 over the projection. Labels and availability are filters only; evidence does not change scores. | `packages/index/src/reader.ts:300` |
| Scheduler | `PublicationService.tick()` reads **every** in-flight and every published publication on each worker pass (`pollMs` 500). Measured in Slice 7: 1.4 / 9.6 / 49 ms at 100 / 500 / 2000 publications (memory), so the cost grows faster than linearly. | `publications.ts:915` |
| Services delayed jobs | `CreateJobInput.runAt` exists, but `listDue(tenant)` reads **every job the tenant ever had**, completed ones included (`@appport/services/dist/src/jobs/store.js:36`). This is why discovery uses one job tenant per run. | upstream |
| FeltDB sorted index | Declared with `type: "sorted"`. Measured: `query({where: lte, orderBy, limit})` still plans a full scan (`access_method: full-scan`, 20,000 rows examined for 10 returned, with or without the index). A sorted index cannot drive a due-time query through the query API. | measured in this inspection |
| Authorization | Permissions: `search.read`, `search.web`, `search.ingest`, `search.browse`, `search.admin`, `search.publish`. Publisher keys hold `search.read` and `search.publish`, matched to the resource's `publisher` attribute by the policy point. Every capability goes through `services.authorize`. | `packages/search/src/authority.ts`, `app.ts` |
| Not present | `STATUS.md` and `docs/EVIDENCE.md` do not exist in this checkout. The roadmap the brief refers to (Slice 8 verification, Slice 9 federation, Slice 10 hosted platform) is not in the repository. Both files are created in this slice. | — |

### 0.2 Per verification type

"Observation" means Search saw something. "Assertion" means the publisher (or the document)
says so. "Verified" means Search checked a stated property against what it retrieved, by a
method it can repeat.

| Check | Evidence that exists already | Owning service | Safe with existing network client? | Authority, credentials or access needed | Result is |
|---|---|---|---|---|---|
| A2A Agent Card retrievable, parseable and identifying the same agent | Card retrieval and parsing by discovery. `retrieval` statements. Content hash. Retained original. | DiscoveryService (retrieval), new VerificationService (decision) | **Yes**: one GET of the card URL through the Retriever | None. Public card only. | Verified (descriptor) |
| A2A card contract change (skills, interfaces, protocol versions) | Observations per skill and card | VerificationService | Yes (same GET) | None | Verified fingerprint, plus a change record |
| A2A extended card, card signatures | Signatures are recorded as present, not verified | — | **No.** The extended card needs authentication. Signature checks need JWKS retrieval and JCS canonicalization, which Search does not implement. | Credentials (extended card), a new crypto path | **Gap**: reported as not checked |
| A2A endpoint liveness or behaviour | None | — | **No.** It needs a JSON-RPC/gRPC/REST call to the agent. | Invocation | **Out of scope** (never) |
| OpenAPI document retrievable, valid 3.x, version, servers, operation count, fingerprint | OpenAPI adapter output. `openapi.operationCount` and `servers` statements. Retained original. | DiscoveryService plus VerificationService | **Yes**: one GET. Local `$ref` only. | None | Verified (document) |
| OpenAPI remote `$ref` | Reported as a finding, never fetched | — | Not inside the current retrieval boundary (one document per run, no follow-ups) | More retrievals, possibly cross-origin | **Gap**: the contract is marked incomplete |
| OpenAPI Swagger 2.0 | The adapter refuses it | — | The GET works; there is no parser | — | **Unsupported**: recorded as `unverifiable` |
| OpenAPI operations callable | None | — | No | Invocation | **Out of scope** (never) |
| MCP tool list observed independently | Tool lists are publisher-submitted only (`mcp-tools` adapter) | — | **No.** `tools/list` needs a POST JSON-RPC session after `initialize`. The Retriever is GET only, and many servers need credentials. | A new POST client that creates server-side sessions | **Gap**: publisher-asserted only. A request is recorded as `unverifiable` with the reason. |
| MCP `server.json` / registry entry | Registry retrieval by discovery | DiscoveryService | Yes | None | Observation (directory), not verification |
| AppPort description and manifest against the protocol contract | **Exists**: `appport.discoverApplication` reference verification, capability digests | DiscoveryService (AppPort adapter) | Yes (3 bounded GETs) | None. No capability is called. | Verified (existing). Slice 8 adds scheduling, history, unavailability and change detection on top. |
| Declared vs observed consistency | Publisher claims and crawler claims kept side by side per source; `advertisedBy(source)` | VerificationService (new comparison) | No network: a ledger read | None | Verified comparison of two recorded sources |
| Availability history | `retrieval` statements (observed), task outcomes | VerificationService (read) | — | — | Observation |
| Duplicates (same contract, same endpoint) | Weak-identifier duplicate candidates only | VerificationService (relate), ledger (associations) | No network | None | Observation (with strength) |

### 0.3 Reuse / build / gap

| Need | Decision |
|---|---|
| Verification model | **Reuse and extend** the ledger's verification records. No parallel ledger. Add outcomes `inconclusive` and `unavailable` (`verified` = passed). Add optional `protocol`, `startedAt`, `correlationId`, `contract {fingerprint, version, complete, items}`, `failure {category, detail}` and `references {observations, content, run, task}` fields. Add a history read. `expired` stays derived from `expiresAt`, never stored. |
| Running checks | **Reuse** `DiscoveryService` runs (Retriever, robots, budgets, Services jobs, retry, dead-letter). Each check is a bounded one-document run, the same shape as a publication refresh. The new `VerificationService` only *decides*. It compares the run's outcome and the ledger's records, and writes verification records. |
| Published resources | **Reuse** the publication refresh. When a publication's refresh or publish run settles, the verifier evaluates that same run, so a published document is not fetched twice. |
| Scheduling | **Build the smallest fix**: a durable *earliest-due watermark* per schedule kind. A pass reads nothing when nothing is due. When something is due, it reads the due set; it settles in-flight work through a hash-indexed `inFlight` field. Applied to both publication refresh and verification. No second scheduler. The scheduling records live with the work they schedule, and the jobs are still AppPort Services jobs. Services' `runAt` is not used, because its due listing reads a tenant's whole job history (an upstream gap). |
| Contract fingerprint | **Build**: digest of the run's observations (statements and relationships, without times), read back from the ledger by observation id. The item map makes added, removed and changed items explicit. |
| Relationships | **Reuse** observation relationships and weak-identifier candidates (read through). **Build** an `associations` collection for evidence Search derives itself: `same-contract` (exact) and `shares-endpoint` (strong). Each association has first and last observed times, evidence references, status (current, superseded, or disputed when different publishers hold the two resources) and history. Never a merge. |
| Ranking | **Build** a bounded, documented evidence factor applied after BM25, with per-result signal explanations. Ownership and registration have weight 0. |
| Surfaces | **Extend** the existing AppPort capability set, REST routes, CLI and capability detail UI. No new application. |

### 0.4 Plan and order

1. Core: extend the verification model, add a history read, add associations and an observation read by id.
2. Ingest: VerificationService (subject resolution, request, tick, evaluate per protocol, change detection, relate), the publication refresh hook, and the watermark scheduler for publications and verification.
3. Index: evidence signals in the projection, the ranking factor and its explanation.
4. Product: capabilities, REST, CLI and UI.
5. Tests, documentation, measurements and the report.

## 1. What was built

| Part | Where | State |
|---|---|---|
| Verification record extensions (inconclusive, unavailable, protocol, start time, correlation, contract, failure, references; expiry only on a pass) | `packages/core/src/model.ts`, `ledger.ts` `recordVerification` | implemented, tested |
| History reads: `verifications`, `verificationsByFingerprint`, `observations(ids)` | `ledger.ts` | implemented, tested |
| Associations collection (`same-contract`, `shares-endpoint`; current, superseded, disputed; history; change-journal entry) | `ledger.ts` `associate`/`associations` | implemented, tested |
| Labels `verification-failed`, `declared-mismatch`; targets carry `lastVerifiedAt` | `packages/core/src/evidence.ts` | implemented, tested |
| `VerificationService`: subject resolution, enrol, request, tick, evaluation per protocol, declared consistency, change detection, relate, reads | `packages/ingest/src/verification.ts` | implemented, tested |
| Earliest-due watermark + hash-indexed `inFlight` for publication refresh and verification | `packages/ingest/src/due.ts`, `publications.ts` | implemented, tested, measured |
| Publication runs evaluated as verifications (no second fetch); publish enrols | `publications.ts` `#settle`, `#finishPublish` | implemented, tested |
| Evidence ranking factor with per-result explanation | `packages/index/src/reader.ts` `evidenceRanking` | implemented, tested |
| `assurance` on capability and resource views; provider verification targets | `packages/index/src/api.ts` | implemented, tested |
| 8 AppPort capabilities, 8 REST routes | `packages/search/src/app.ts`, `http.ts` | implemented, tested |
| CLI: `verify` (operator), `publish verify` / `publish verification` (publisher) | `cli.ts`, `publish-cli.ts` | implemented, tested |
| UI: verification block in the capability panel, details on request | `packages/search/ui/appport-search.js` | implemented, browser-tested |
| Publisher dashboard verification view | — | **not built** (the dashboard links to nothing new; the CLI and REST cover publishers) |

## 2. Protocol results, as implemented

| Run outcome | Recorded result | Failure category |
|---|---|---|
| Parsed, same subject | `verified` with contract | — |
| Not modified (304) | `verified` with the previous contract | — |
| Parsed, OpenAPI with remote `$ref` | `verified`, `contract.complete: false` | — |
| Final URL on another origin | `failed` | `cross-origin-redirect` |
| Not parsed / empty | `failed` | `invalid-document` / `empty-document` |
| Parsed, but describes another resource | `failed` | `identity-mismatch` |
| Parsed, sources conflict on identity | `inconclusive` | `identity-conflict` |
| AppPort reference check of this run failed | `failed` | `appport-reference-failed` |
| 404 / 410 | `failed` | `descriptor-absent` |
| robots.txt disallows | `inconclusive` | `robots` |
| Destination refused by policy | `inconclusive` | `destination-refused` |
| Dead-lettered after retries (timeouts, 5xx) | `unavailable` | the retrieval category |
| Swagger 2.0 | `unverifiable` (schedule stops) | `unsupported-version` |
| MCP / web request | `unverifiable` | `protocol-not-inspectable` |

## 3. Security invariants

| # | Invariant | How it holds | Test |
|---|---|---|---|
| 1 | Verification mints no grant | The verifier has no access to keys or grants; key count unchanged across publish and verify | search `verification.test.ts` test 1 |
| 2 | Verification invokes nothing | Runs are GET-only Retriever runs, depth 0, no follow-ups; the fixture records every request | ingest `verification.test.ts`; search test "nothing was invoked" (the agent's `/a2a` endpoint is never requested) |
| 3 | No publisher credentials are used | The Retriever sends no Authorization or Cookie | both suites assert no Authorization/Cookie on any fixture request |
| 4 | Ownership is distinct from protocol verification | Separate dimensions, separate fields in every view; the status read states it | search test 1 |
| 5 | Publishers cannot write evidence | No write route; the request input schema accepts only `{id, reason}` (`400` otherwise); `PUT`/`DELETE` are `404`/`405` | search test 3 |
| 6 | Publishers cannot suppress failures | Records are append-only; the request queues a new check and cannot remove one | search tests 3–4 |
| 7 | A publisher may only request its own resources | Registration checked in the service; other publishers `403`; readers `403` (no `search.publish`) | search test 3; ingest test |
| 8 | Visibility is preserved | All reads go through the ledger viewer; a private resource is `404` from another scope on every route | search test 5 |
| 9 | Revocation and failure keep history | New records only; `lastPassedAt` kept; superseded associations keep history | ingest and search tests |
| 10 | Temporary failure is not withdrawal | `unavailable` backs off; resource and capabilities stay `active`; `availability.withdrawn: false` | search test 4; ingest test |
| 11 | Retrieval is bounded | 4 requests, 1 host, size and time limits, per-pass/host/publisher budgets | ingest budget test |
| 12 | Ranking implies no authorization | Bounded factor, ownership weight 0, stated on `/v1/verification/ranking` and in the UI note | index `ranking.test.ts`; search test 2 |

**Security finding (fixed for verification, recorded for discovery).** Before the fix, a
descriptor that redirected to another origin was evaluated against the redirected document.
That document attached a second identifier, so it could "verify" content from another
origin. Evaluation now uses the run's seed URL and fails `cross-origin-redirect`. Discovery
itself (Retriever default `sameOriginRedirects: false`) still follows cross-origin redirects
for documents, and such content can attach to an existing agent through interface-URL
identity. That behaviour predates Slice 8 and was not changed here; see limitations.

## 4. Slice 7 limitations, classified

| Slice 7 limitation | Slice 8 status |
|---|---|
| Scheduler pass reads all active publications | **Fixed**: watermark gate + `inFlight` index (section 5) |
| No public-internet verification | **Unchanged**: loopback only; no live run was authorized |
| Drafts and stored documents not garbage-collected | **Unchanged**, still bounded |
| Challenge token stored | **Unchanged**, by design |
| Revalidation needs the original token | **Unchanged** |
| AuthBoundry policy for `search.publish` not shipped | **Unchanged**; also covers `search.verification.request`. Conformance still 10/10 against AuthBoundry `b41ffaa` |
| AppPort HTTP binding 64 KiB body limit | **Unchanged** |
| Operator transfer skips recipient proof | **Unchanged** |
| Endpoint challenges and signing keys | **Unchanged** (not built) |
| Contract change detected only by content hash | **Fixed**: contract fingerprints and item diffs |

## 5. Measurements

`node benchmarks/publication-tick.mjs` (nothing due, so bookkeeping only; each gated pass is
asserted to have skipped the scan and each forced pass to have scanned). Median of 7.

| Records | Publication tick, gated | Publication tick, forced scan | Verification tick, gated | Verification tick, forced scan |
|---|---|---|---|---|
| 100 (memory) | 0.0 ms | 0.6 ms | 0.0 ms | 0.5 ms |
| 500 (memory) | 0.0 ms | 2.8 ms | 0.0 ms | 1.6 ms |
| 2000 (memory) | 0.0 ms | 14.3 ms | 0.0 ms | 8.1 ms |
| 2000 (disk) | 0.0 ms | 11.1 ms | 0.0 ms | 12.8 ms |

The Slice 7 baseline was 1.4 / 9.6 / 49 ms at 100 / 500 / 2000 for *every* pass. The gated
pass reads one watermark record. A forced scan still grows with record count; it now runs
only when something is due (or after a restart), not every 500 ms. The forced scan is
cheaper than the Slice 7 pass because in-flight work is read through the index. This
comparison is not exact: the record shapes differ slightly from the Slice 7 benchmark.

## 6. Tests

| Suite | Result |
|---|---|
| core | 40/40 |
| retrieval | 13/13 |
| ingest | 64/64 (13 new verification tests) |
| index | 20/20 (3 new ranking tests) |
| browser | 13 (12 pass, 1 skipped: as before) |
| web | 20/20 |
| search | 85: 84 pass, 1 skipped (AuthBoundry opt-in). The first full run failed 1 (the UI "nothing to press" assertion, which now excludes the read-only verification-details button). 10 new verification tests. |
| AuthBoundry conformance (`AUTHBOUNDRY_CHECKOUT`, AuthBoundry `b41ffaa`) | 10/10 |

## 7. Known limitations

- **MCP is not verified.** Tool lists remain publisher-asserted (section 0.2).
- **Signatures, extended cards and remote `$ref` are not checked**; reported as such.
- **Discovery follows cross-origin redirects for documents** (pre-existing; section 3).
- **Declared consistency needs a publisher document.** URL publications record no
  consistency target.
- **Associations are per scope.** Nothing is associated across visibility scopes.
- **Verification limits are runtime options**, not environment configuration.
- **No live public-internet verification was run.** All protocol tests use loopback
  fixtures built from the specifications' samples.
- **The publisher dashboard does not show verification.** REST, the CLI and the search UI
  do.

## 8. Verification record

- Implementation commit: `9ea4a55` on `claude/slice-8-verification`. Not merged, published
  or deployed.
- **Clean clone** of `9ea4a55`, Node v24.22.3: `npm ci` exit 0, `npm test` exit 0.
  core 40/40, retrieval 13/13, ingest 64/64, index 20/20, browser 12 + 1 skipped, web 20/20,
  search 84 + 1 skipped (AuthBoundry opt-in). Total 254: 252 pass, 2 skipped, 0 fail.
- **Repeats**: the ingest (13) and search (10) verification suites passed 3 out of 3 runs.
- **Restart**: the search suite closes and reopens the runtime on the same data directory.
  History and schedules survive, and a full index rebuild returns identical results and
  ranking factors. Container replacement was not exercised separately: the clean clone is
  the closest equivalent.
- **AuthBoundry conformance** (`AUTHBOUNDRY_CHECKOUT=/home/user/authboundry`, AuthBoundry
  `b41ffaa`): 10/10.
- **Not done**: live public-internet verification, a publisher dashboard view, and an
  example project for verification (the guide's commands cover it).
