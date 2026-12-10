# Slice 7: Publisher onboarding, ownership and registration

Status: implemented on `claude/fervent-knuth-hipw8q`; not merged, published or deployed.
Section 0 was recorded before any code changed; sections 1 onward report what was built and
measured.

The publisher owns its claims. Search owns its observations. Independent verification is a
separate source of evidence. Publishing never decides what is trustworthy, never changes
ranking, and never grants authority to execute anything.

## 0. Inspection (before changing code)

Starting point: `6572b16` (Slice 6), working tree clean, branch `claude/fervent-knuth-hipw8q`.

Read:

- ADR 0006 (capability discovery and AppPort adoption) and its Correction 1;
- the Slice 6 report (`docs/architecture/0007-…`) and the universal capability discovery guide;
- ADR 0004 (authorization).

**There is no ADR 0007.** The brief names one; the Slice 6 decisions are recorded in its
architecture report, not as an ADR.

### What exists, and whether a user can reach it

| Primitive | Where | Reachable through the product? |
|---|---|---|
| Publisher record (`name`, `visibility`, `contact`, `status`) | `ResourceLedger.createPublisher` / `getPublisher` | No. No REST route, AppPort capability or CLI command. |
| Publisher authentication: one AppPort Services tenant per publisher, a Services API key per tenant | `PublishingService.enrollPublisher` / `issueKey` / `authenticate` | No. This is also a second key system beside the product's `KeyManager` (Search keys with grants). |
| Registration guard: the first registrant holds a resource; others get `FORBIDDEN` | `ledger.observe(…, { registrant })`, `registrations` collection | Only as a library. |
| `register` (declared resource, interfaces, capabilities) | `PublishingService.register` | Library only. |
| `submitDocument` (A2A card, OpenAPI, MCP `server.json`, MCP `tools/list`; parsed by the crawler's adapters; complete documents reconcile) | `PublishingService.submitDocument` | Library only. AppPort manifests and web pages cannot be submitted. |
| `update`, `retire`, `reactivate` by the registrant | `PublishingService` + ledger `#transition` with `registrant` | Library only. |
| Ownership challenge, HTTP well-known token, 7-day challenge, 30-day ownership | `requestOwnershipChallenge` / `verifyOwnership` | Library only. Bound to an existing ledger resource, so a challenge can only follow registration. The token is single-use and same-origin redirects only. No DNS method, no revalidation, no revocation, no transfer, and no record of failed attempts on the challenge. |
| Ownership evidence: an `ownership` verification whose target is the publisher's source key; the `ownership-verified` label with expiry | `recordVerification`, `summarizeEvidence`, `effectiveLabels` | Yes, as labels on results, once something writes it. |
| Durable jobs: queue, leases, retries with exponential backoff, idempotent enqueue, `runAt` scheduling | AppPort Services `JobService` (via `DiscoveryService`) | Yes: discovery runs use it, and `SearchWorker` drives it. |
| Bounded, safe retrieval: SSRF and destination policy, size limits, same-origin redirects, robots | `Retriever`, `DiscoveryService` runs and budgets | Yes, through `search.ingest` (search.ingest permission). |
| Reconciliation of complete documents; a partial document never retires | `reconcile.ts` (Slice 6) | Yes. |
| Keys and grants: create, list, revoke, rotate; local policy or AuthBoundry via `services.authorize` | `KeyManager`, `localPolicyAuthorizer`, `app.ts` `op()` | Yes, operator CLI. A grant has no notion of a publisher. |
| Visibility scopes (public, `org:<id>`), enforced in every ledger read and index partition | ledger, index | Yes. A resource's scope is fixed when it is created. |
| Ranking | BM25 in `IndexReader` | Labels do not change scores. Verified, registered or publisher-claimed resources get no boost. |
| UI | search widget and capability detail | No publisher view, and no publisher or ownership block on capability detail. |

### Test coverage measured

- **Library:** `packages/ingest/test/publishing.test.ts` has 11 tests. They cover key authentication, registration, cross-publisher refusal, concurrent registration, crawler and publisher claims side by side, document submission, the HTTP ownership challenge (success only), organization isolation, MCP tool attachment, and retirement by complete lists.
- **Product:** nothing. No REST, AppPort or CLI test touches publishing; the product does not expose it.
- **Not covered anywhere:** failed, expired or replayed challenges, DNS, transfer, revocation, change detection, publisher key rotation, and audit.

### Reuse, build, gap

| Area | Reuse as is | Build or extend | Gap (evidence) |
|---|---|---|---|
| Publisher identity | Ledger publisher record and scopes | `kind` (individual or organization) and `organizationId`; the scopes a publisher may publish into; publisher credentials as Search keys whose grant names the publisher | Publishers cannot be created through the product. Two key systems would be a parallel authorization path, so publisher keys must be Search keys. |
| Authorization | `KeyManager` grants, `services.authorize` (AuthBoundry in a managed deployment), `op()` wrapper | A `search.publish` permission. Grants carry `publisherId`. Resource-level ownership is checked against the publication record and the ledger registration guard. | No publisher-scoped permission exists. |
| Publication record and lifecycle | Ledger lifecycle events (retired, suspended, reactivated); registrations | A publication record: canonical URL, source (URL or submitted document), state (draft, pending-verification, published, verification-expired, suspended, retired), ownership, refresh status, errors. Drafts stay outside the ledger until publication. | The ledger has no draft or pending state. Anything observed is immediately discoverable in its scope. |
| Native publication | All `DOCUMENT_ADAPTERS`; `submitDocument`; discovery runs | URL publications retrieved through a discovery run (Search's own observation). Submitted documents recorded as the publisher's claims. A preview parse that writes nothing. An AppPort-only seed so an AppPort publication probes only AppPort. | AppPort manifests cannot be submitted (correct: AppPort's own discovery reads them). Web resources need a URL publication. |
| Binding to the publisher | Registration guard | `ledger.register` for a resource Search observed; `transferRegistration` with a durable registration history | A URL-observed resource cannot be registered after the fact, and registrations are overwritten without history. |
| Ownership verification | HTTP well-known token over the Retriever, verification records with expiry | Challenges bound to the publication and its canonical identity. Methods: HTTPS well-known and DNS TXT (through a configurable resolver). Attempt limits; recorded failures; single use; https required outside local development. Revalidation before expiry; revocation; recorded on the published resource. | No DNS. No revalidation, revocation or failure records. Challenges require an existing resource. |
| Change detection | Discovery runs (durable jobs, retries and backoff, budgets, robots, reconciliation, partial safety) and the projector | A refresh schedule on each URL publication (bounded interval, backoff on failure, per-publisher limits) that starts discovery runs. An explicit, rate-limited re-ingest request. | Nothing re-reads a published resource. |
| Transfer | — | Offer, accept, verify by the recipient; history kept; an operator override with a reason | None. |
| Audit | Usage records (per key, per capability) | An append-only publisher audit log of consequential operations | Usage records do not say what changed. |
| API | REST routes map to AppPort capabilities | `search.publisher.*` and `search.publication.*` capabilities and `/v1/publisher*`, `/v1/publications*` routes | None exposed. |
| CLI | Operator commands (`init`, `key`, `ingest`) | `publisher create/list/suspend`, `publish <url>` (idempotent: create, preview, challenge, verify, publish), `publish status/update/refresh/retire/reactivate/history` | None. |
| UI | Widget and capability detail | A publisher dashboard page. A publisher and ownership block on capability detail that keeps claims apart from evidence. | None. |
| Discovery integration | `search.discover`, index projection, visibility partitions | Capability detail adds the publisher and ownership evidence, read at request time from ledger records, so a rebuild is unaffected. | Detail does not name a registrant. |

### Decisions taken from the inspection

1. **One credential system.** A publisher authenticates with a Search API key whose grant names its publisher (`publisherId`) and holds `search.publish`. Every call passes through the existing `op()` path and `services.authorize`. `PublishingService.enrollPublisher` and `authenticate` remain as library primitives; the product does not use them.
2. **Drafts are not ledger records.** The ledger is the history of what was published or observed. A draft and its preview live in the publication record and touch no ledger record or index.
3. **Publishing to the catalog requires current, verified ownership of the canonical origin.** Registration alone proves nothing (an API key is not proof of a domain). Verification attaches to the primary published resource only; capabilities are never marked verified by it.
4. **URL publications are Search's observations; submitted documents are the publisher's claims.** Both are bound to the publisher by registration. A publisher has no write path to verification records or to Search's observations.
5. **A scope cannot change in place.** Visibility is part of resource identity in the ledger. Moving a published publication to another scope withdraws it from the old scope, with its history kept there, and creates a draft in the new one. *Revised during implementation:* ownership is proven for the canonical origin, not for a scope, so the current ownership carries over and the new draft can be published without a new challenge.

### Not in scope (from the brief)

Federation, cross-instance sync, Tor, MCP or A2A invocation, AppPort grants, billing, trust
or reputation scores, web provider changes, autonomous publisher agents, and crawler
expansion. Publisher-controlled signing keys are evaluated in the report; they are not
implemented unless a real verification path exists.

## 1. What was built

Nothing new ingests or indexes. Publishing writes through the paths that already existed:
a submitted document goes through `PublishingService.submitDocument` (the crawler's adapters,
reconciliation of complete documents); a URL goes through a bounded `DiscoveryService` run
(durable jobs, retries, robots, the Retriever's destination policy); the index follows the
ledger's change journal as before.

| Layer | Change |
|---|---|
| core (`ResourceLedger`) | Publisher `kind` (individual, organization) and `organizationId`. `register` (bind an observed resource to a publisher; idempotent for the holder, `FORBIDDEN` for anyone else, transactional), `transferRegistration` (explicit `from`, conditional write), `registrationHistory` (append-only `registration_events`). **Fix:** observation idempotency keys are now scoped; the same key in another scope used to replay the other scope's observation and return its resource id (found by the visibility test). Public observation ids are unchanged. |
| ingest | `PublicationService` (`publications.ts`): drafts, preview, challenges (HTTPS well-known, DNS TXT), verification, publish, change detection (`tick`), revalidation, retire/reactivate, visibility, transfer, operator actions, history, audit. An `appport` seed kind so an AppPort publication probes only AppPort discovery. |
| index | Capability detail adds a `publisher` block per provider (registration, identity, ownership check), read from the ledger at request time. Ranking untouched. |
| search (product) | `search.publish` permission; grants may name a `publisherId`; the local policy checks it. 22 AppPort capabilities and REST routes (`/v1/publisher…`, `/v1/publications…`, `/v1/admin/publishers`, `/v1/admin/publications…`). Runtime wires the service; the worker runs `publications.tick()` each pass. CLI `publisher`, `publication`, `publish …`. Dashboard `/ui/publisher`. Publisher block in the widget's capability detail. The runtime's clock now also drives the index projector and API (it was the ledger's only). |
| example | `examples/publisher` (an individual and an organization with three resources); the invoicing example can serve static files (for its ownership file). |

## 2. Data model

New collections (FeltDB, same database as the ledger):

| Collection | Key fields | Authority for |
|---|---|---|
| `publications` | `id` (`pbl_` + digest of publisher, scope, canonical URL), `publisherId`, `protocol`, `canonicalUrl`, `origin`, `host`, `scope`, `source` (`url` + adapter, or `document` + stored document id, hash, bytes), `tools?`, `state`, `resourceId?`, `ownership` (status, method, challenge, publisher, checkedAt, expiresAt, ledger verification ids, evidence), `refresh` (interval, nextAt, runId, last outcome/error, consecutive failures, manual request time), `transfer?`, `lastError?` | the publisher's intent and the workflow state. Not ledger records: drafts and previews never reach the ledger or index. |
| `publication_documents` | content-addressed submitted bodies | what the publisher submitted, each version kept |
| `publication_challenges` | `publicationId`, `publisherId`, `method`, bound `canonicalUrl`/`origin`/`host`, token and digest, status, attempts, failures, expiry | challenge lifecycle |
| `publication_refreshes` | run id, purpose, task status, content hash, lifecycle changes, error | change-detection history |
| `publisher_audit` | actor, credential, publisher, action, publication, resource, outcome (ok/denied/failed), detail | audit (append-only) |
| ledger `registration_events` | resource, action (registered/transferred), publisher, from, actor, reason, time | registration provenance |

Evidence stays where it was: an `ownership` verification on the primary resource
(`target: publisher:<id>`, method `https-well-known-token` / `dns-txt-token` / `operator`,
expiry), superseded only by a newer check. Publisher keys are rows in `search_grants` with
`publisherId`.

## 3. Ownership methods actually implemented

| Method | Implemented | Tested against |
|---|---|---|
| HTTPS well-known file | yes | a real loopback HTTP origin (the AppPort example app and a documents server); plain http accepted only on development loopback ports |
| DNS TXT | yes | a real UDP DNS server on loopback answering Node's `dns.Resolver` (`APPPORT_SEARCH_DNS_SERVERS`) |
| Endpoint-specific | **no** | would require Search to call the endpoint, which it never does |
| Signing keys | **no** | no protocol Search reads defines a verifiable signature bound to an origin |

Neither implemented method has been exercised against the public internet in this slice (the
suite is deterministic and offline). The DNS path uses the system resolver unless configured.

## 4. Lifecycle transitions

| From | Action | To | Ledger effect |
|---|---|---|---|
| — | create | draft | none |
| draft | challenge | pending-verification | none |
| pending-verification | verify ok | draft (ownership current) | none |
| draft (ownership current) | publish (document) | published | observations as publisher claims; registration; ownership verification |
| draft (ownership current) | publish (URL) | published, when the worker settles the run | Search's observation; `register`; ownership verification |
| published | ownership passes its expiry | verification-expired (derived on read) | ownership evidence expires; label lapses |
| verification-expired | verify ok | published | new ownership verification |
| published | refresh / document | published | new observations; added capabilities, removed ones retired by the publisher's source (complete documents only) |
| published | retire | retired | resource and capabilities retired, actor `publisher:<id>`, reason "publisher withdrew…" |
| retired | reactivate (ownership current) | published | same resource ids reactivated |
| any but suspended | operator suspend | suspended | resource suspended |
| suspended | operator unsuspend | published / draft | resource reactivated |
| published | visibility | old: retired; new scope: draft | withdrawn in the old scope |
| published | transfer offer → accept → recipient verifies | published (new publisher) | `transferRegistration`; old owner's ownership closed with a `failed` record; new one recorded |
| any | operator revoke-ownership | (ownership revoked) | `failed` ownership record |

A failed refresh changes nothing in the ledger except the retrieval evidence the pipeline
already records; the publication keeps its state, records the error and backs off.

## 5. Security controls

See [publishing-trust.md](../guides/publishing-trust.md) for the full table. In brief: one
authorization path (`services.authorize`, publisher attribute checked by the policy point);
publisher keys limited to `search.read` + `search.publish` and refused from foreign browser
origins (accepted from the instance's own dashboard, where the browser sets Origin = Host);
per-publication ownership checks with not-found for others and audited refusals; unpredictable,
bound, single-use, expiring, attempt-limited challenges; no cross-origin redirects; https
required outside development; first-come registration that moves only by explicit transfer;
bounded retrieval with budgets (4 requests per run, refresh ≥ 1 h, manual ≥ 10 min, backoff to
7 days, 2 runs in flight per publisher, 10 per pass, preview counted against the hourly
retrieval budget); 1 MiB documents; no publisher write path to observations or verifications.

## 6. Tests

| Suite | Tests | Covers |
|---|---|---|
| `search/test/publisher.test.ts` (new, REST + CLI + browser) | 22 | individual and organization identities; key permission limits; AppPort (URL), A2A (URL), OpenAPI (document), MCP (server.json + tools), web (URL); HTTP challenge failure, wrong token, success, replay, cross-publication, cross-publisher, expiry; DNS failure and success via a UDP DNS server; ranking unchanged; capability detail claim vs evidence; duplicate claim / takeover refused; cross-publisher isolation and audited refusals; change detection (skill added, removed skill retired with history); unavailability ≠ withdrawal with backoff; document updates, invalid and oversized documents; partial MCP list retires nothing; withdrawal and reactivation with the same ids; ownership expiry, no automatic renewal after expiry, revalidation before expiry; visibility move; transfer with provenance; operator suspend; concurrent creation and concurrent verification; durable job retries then dead letter; key create/rotate/revoke; audit; no secrets stored, no tokens in history; rebuild equivalence; CLI publisher create, publish (two runs), status, error for a non-publisher key; dashboard in Chromium; nothing invoked, no credentials sent |
| `core/test/registration.test.ts`, `identity.test.ts` | +3 | register/transfer/history; concurrent registration; scoped idempotency keys |
| `search/test/product.test.ts` | updated | the AppPort manifest lists the new capabilities and their permissions |

## 7. Real publication walkthrough and measurements

`node examples/publisher/walkthrough.mjs` (in-process Search with its real HTTP API, worker
and file storage; two loopback origins; this container):

```
[dana] publish before proving ownership: … 403 ownership of the canonical origin is not verified; …
[dana] state published; resource res_…; capabilities 2; ownership verified until …
[developer] invoice.create: registered by Dana Developer; ownership verified (https-well-known-token); capability checks: protocol
[acme] A2A agent: published, skills Plan a delivery, Track a shipment
[acme] OpenAPI (org:acme only): published, operations Get one invoice by number; List a customer's invoices
[acme] MCP server (org:acme only): published, tools stock_level, reserve_stock
[isolation] org-only API: found by Acme staff; found by a public key: 0
[acme] OpenAPI updated: List a customer's invoices [active]; Export invoices as CSV for accounting [active]; Get one invoice by number [retired]
[acme] A2A refreshed: Track a shipment, Plan a delivery, Prepare customs forms
[acme] MCP withdrawn: retired; history: 5 audit events, 2 lifecycle events, 2 observations
[search] credentials sent to publishers' origins: 0; AppPort capability calls: 0
```

| Step (loopback, one run) | ms |
|---|---|
| create draft | 47 |
| preview (AppPort discovery) | 69 |
| challenge + HTTP verify | 96–105 |
| publish from URL, until the worker settled the run (AppPort / A2A) | 196 / 177 |
| published to searchable | 44 |
| publish a submitted OpenAPI document | 54 |
| document update (with reconciliation) | 118 |
| refresh with a change detected | 385 |

Scheduler cost per worker pass (`benchmarks/publication-tick.mjs`, published publications,
none due):

| Store | 100 | 500 | 2,000 |
|---|---|---|---|
| memory | 1.4 ms | 9.6 ms | 49 ms |
| disk | 2.4 ms | 8.8 ms | — |

These are single runs on a shared container, not a capacity claim. Retrieval against real
origins adds network time; each run is bounded to 4 requests on one host.

## 8. Known limitations

- **No public-internet verification in this slice.** Both methods are tested against real
  protocol servers on loopback only. DNS behaviour with real resolvers (caching, split
  horizon, DNSSEC) is not evaluated; Search does not validate DNSSEC.
- **The scheduler pass reads all active publications** each worker pass (≈50 ms at 2,000 in
  memory). A due-time index would remove that; not needed at current scale.
- **Drafts and stored documents are not garbage-collected.** Each document version is kept;
  bounded by 100 publications per publisher, 1 MiB per document and the key's rate limit.
- **The challenge token is stored** (it must be, to revalidate). It is public by design (the
  publisher serves it) and is not returned in history.
- **Revalidation needs the original challenge's token in place.** If a publisher replaces the
  file with a newer token, revalidation fails and the publisher proves ownership again.
- **AuthBoundry deployments** must express the publisher rule (`search.publish` only when the
  resource's `publisher` attribute equals the key's publisher). The local policy implements
  it; no AuthBoundry policy for it is shipped in this slice. The existing AuthBoundry
  conformance test still passes (10/10).
- **The AppPort HTTP binding** keeps the 64 KiB body limit; documents larger than that are
  submitted over REST.
- **Operator transfer** moves the registration without the recipient's proof; the recipient's
  ownership shows as not checked until it proves it.
- **Endpoint challenges and signing keys** are not implemented (section 3).

## 9. Publishing grants no execution authority

Confirmed by design and by test: publishing records claims and ownership evidence; it mints
no grant, changes no ranking (scores identical before and after registration and ownership
in the tests), marks no capability as verified, and Search never contacts a published
capability's endpoint with credentials or invokes it (0 credentialed requests and 0 capability
calls across the publisher suite and the walkthrough). A publisher key cannot ingest, browse
or administer, and a Search key is not a credential for any published application.

## 10. Verification record

| Check | Result |
|---|---|
| Full `npm test` (all workspaces) | 229 tests: 227 pass, 0 fail, 2 skipped (opt-in AuthBoundry conformance and the live test) |
| Publisher suite repeated | 3 runs, 22/22 each |
| AuthBoundry conformance (opt-in, real server at `b41ffaa`) | 10/10 |
| Clean clone of `3e80d45`: `npm ci`, `npm test` | identical: 227 pass, 0 fail, 2 skipped |
| Clean clone: `npm run build`, `node examples/publisher/walkthrough.mjs` | full workflow reproduced: published, org isolation holds, 0 credentials sent, 0 capability calls |
