# Slice 10: federation identity, signed provenance and trust continuity

Status: section 0 (inspection and design) was written before any implementation, as the brief
requires. Sections 1 to 15 at the end are the slice report, written after implementation.

Core invariant: **provenance must be independently verifiable, not merely reported by the peer
that supplied it.** This slice proves origin and integrity of what a directly registered peer
sends. It does not relay (multi-hop is Slice 11).

## 0. Inspection

### 0.1 Initial state and ancestry

| Item | Value |
|---|---|
| Branch | `claude/slice-10-federation-identity`, created from `af8d68e` (tip of `claude/slice-9-federation`) |
| Ancestry | `af8d68e` (S9 report) → `1e81105` → `6cf2213` → `c867936` → `c97f5ea` (S9) → `eb3665d`, `9ea4a55` (S8, branch `claude/slice-8-verification`) → `1947eb9` (S7 report, tip of the default branch `claude/fervent-knuth-hipw8q`) |
| Merged? | Slices 8 and 9 are **not** merged into the default branch. A dedicated branch is used because pushing Slice 10 to the default branch would carry both unmerged slices with it. |
| Tree | clean at start; Slice 9 clean clone of `1e81105`: 283 tests, 281 pass, 0 fail, 2 skipped |
| Runtime | Node 24.22.3 (`/opt/node24`), FeltDB 0.26.0, `@appport/protocol` 1.8.0, `@appport/services` 0.23.0 |

### 0.2 What exists (Slice 9), by concern

| Concern | Where | As built |
|---|---|---|
| Network identity | `ingest/src/federation.ts` `FederationFeed.network()`; FeltDB `federation_network/self` | `net_<24 hex>` random id, name, feed epoch. **No key.** Identity = an unauthenticated string the peer repeats. |
| Peer lifecycle | `FederationService.addPeer/updatePeer/setEnabled/removePeer`; `federation_peers` | networkId pinned at registration; states `new ok unavailable unauthorized incompatible identity-mismatch no-credential invalid-response disabled removed`. A removed peer **cannot be re-added** (CONFLICT on networkId). |
| Feed format | `FederationRecord`, `FeedPage`, `NetworkInfo` | protocol `appport-search-federation`, version `1`, versions `[1]`. Record revision = sha256 of JSON body without `updatedAt` (key order as built, not canonical). Tombstones for withdrawn. |
| Federation keys | `search/src/authority.ts` | an API key with only `search.federate`, public scope, no origins. This is *transport* authentication of the reader, not identity of the writer. |
| Import provenance | `#apply`: statements `federation.provenance`, `federation.publisher`, `federation.remoteVerification`; `federation_imports` | records what the peer said, with `peerId`, `networkId`, revision, receivedAt. Nothing proves the network wrote it: TLS to the base URL is the only integrity. |
| Verification ledger | `core/src/ledger.ts` `recordVerification`, append-only `verifications`; dimensions `ownership endpoint protocol capability corroboration` | B's own checks of the canonical URL (Slice 8). Remote verification is a claim, never a record. |
| Identity/association rules | `ledger.observe(..., {authority})` (Slice 9) | only in-authority strong identifiers resolve or claim; `federation-ref <net>/<id>` keeps imports separate. |
| Publisher/provider registration | `ledger.register()`, `observe({registrant})`, `transferRegistration()`; `PublishingService.register/submitDocument/update`; `PublicationService.publish` | **Gap (0.4).** |
| Surfaces | REST (`search/src/http.ts`), AppPort capabilities (`app.ts`), CLI (`cli.ts`), `/ui/federation` | operator routes use `search.admin`; `/ui/federation` same-origin operator exception (Slice 9). |
| Secrets | `search/src/config.ts`: verifier key in `<dataDir>/secrets.json` (0600) or env; `@appport/services` `SecretCustody` is host-implemented, "secret values are never FeltDB fields" | the precedent for private key custody. |
| Crypto available | `node:crypto` (Ed25519 sign/verify, JWK export, built in); `@appport/protocol` `canonicalize` (RFC 8785 JCS), `digestOf`, `sha256` | no new dependency needed. |

### 0.3 Reuse / build / gap

| Need | Decision | Reason |
|---|---|---|
| Signature primitive | **Reuse** Ed25519 from `node:crypto` | standard (RFC 8032), deterministic, 32-byte keys, 64-byte signatures, no dependency. No new crypto framework. |
| Canonical form | **Reuse** `canonicalize` from `@appport/protocol` (RFC 8785) | already the ecosystem's digest canonicalization; deterministic across implementations. |
| Signed envelope | **Build (small)**: a detached `proof {v, alg, kid, sig}` over a domain-separated canonical payload | no invented primitive; the design is the JWS-detached idea expressed in the existing JSON wire format. |
| Private key custody | **Reuse the secrets.json pattern**: `<dataDir>/federation-keys.json`, 0600, atomic write | never a FeltDB field, never a publication record. Memory storage keeps keys in memory (ephemeral, documented). |
| Public identity state | **Extend** `federation_network/self` | one authoritative home for the identity document and key history. |
| Peer trust state | **Extend** `federation_peers` (`trust` field) | no second peer store. |
| Signature evidence | **Extend** the verification ledger: new dimension `provenance`, target `federation:signature` | the brief forbids a new store. The dimension produces no label and no ranking signal. |
| Rejected records | **Extend** `federation_imports` (rejection + bounded copy of the rejected record) | already the per-record provenance record; accepted state is untouched. |
| Trust decisions | **Reuse** `search.admin` operator authority | no new permission model. |
| Registration identity boundary | **Build** one check in `ResourceLedger` (`#registrationAuthority`) + **extend** the ledger with origin-ownership proofs (`origin_proofs`) written by the existing ownership checkers | the ledger is where every registration is created; checking there covers every entry point. |
| Version negotiation | **Extend** `NetworkInfo.versions` to `[2, 1]` | additive. |
| Second identity system, CA, TOFU, gossip | **Not built** | non-goals. |

### 0.4 Publication identity paths (inventory)

Every path that creates or changes a *registration* (the publisher → resource binding):

| Entry point | Path | Ownership proven before registering? |
|---|---|---|
| REST `POST /v1/publications/{id}/publish`, AppPort `search.publication.publish`, CLI `publication publish` | `PublicationService.publish` → `PublishingService.submitDocument({url: canonicalUrl})` → `observe({registrant, authority})` | yes, by PublicationService (current verified ownership of the canonical origin) |
| REST/AppPort/CLI publication refresh, update | `PublicationService` → `submitDocument` | yes (`#ownershipCurrent`) |
| Publication transfer | `PublicationService.#completeTransfer` → `ledger.transferRegistration` | yes, recipient proves ownership first |
| **Library** `PublishingService.register(session, …)` | `observe({registrant})`, **no authority** | **no** — any URL identifier can be claimed |
| **Library** `PublishingService.submitDocument(session, {url})` | authority origin taken from the caller's `url` | **no** — the URL is not proven in the library |
| **Library** `ResourceLedger.register(resourceId, …, publisherId)` | direct | **no** |
| **Library** `ResourceLedger.observe(…, {registrant})` | direct | **no**; any source kind may carry a registrant |
| Crawl (`DiscoveryService`) | `observe({authority: retrieved origin})`, no registrant | not a registration |
| Federation import | `observe({authority: {networkId}})`, no registrant | not a registration; must never become one |
| Provider/capability import (crawl, documents) | observe, relationships under authority | not a registration |
| Test helpers | direct ledger calls | must go through the same rule |

The product surfaces are safe only because `PublicationService` checks first: the rule lives in one
service, and the library calls under it are an implicit administrator bypass. **Decision:** move the
rule into the ledger, the one place every registration is created:

1. A registration (observe with `registrant`, `register`, `transferRegistration` to a recipient) is
   accepted only when the resource is identified, within the registrant's authority, by
   (a) the registrant's own `publisher-ref`, or (b) an origin-scoped identifier whose origin has a
   **current origin-ownership proof** for that publisher in the ledger.
2. An observation carrying a registrant must come from `source.kind = "publisher"` with
   `source.id = registrant`. Federation, crawl and operator sources can never register, so an
   internal import cannot impersonate a publisher registration.
3. Origins named in a registrant's `authority` must be proven; an unproven origin is rejected
   (`FORBIDDEN`, `identity.ORIGIN_NOT_PROVEN`), never silently narrowed. Without an authority the
   ledger uses the publisher's own namespace plus its proven origins.
4. **Compatibility:** an existing registration keeps working for its holder (updates, retire,
   reactivate). The rule gates *acquiring* a registration. Collisions stay deterministic:
   another holder → `FORBIDDEN`, nothing written.
5. Origin proofs are written only by the ownership checkers that already exist
   (`PublicationService` http/dns verification and revalidation and revocation,
   `PublishingService.verifyOwnership`). `PublishingService` gains an origin challenge that does not
   need a prior registration (the Slice 7 flow registered first and proved later, which is exactly
   the gap).

Limit, stated plainly: in-process code holding the `ResourceLedger` can write FeltDB directly;
that is the trusted computing base, like database access. The boundary makes every *API* (REST,
AppPort, CLI, the service and ledger library methods) apply one rule; it is not a sandbox against
code that deliberately forges ledger records.

### 0.5 Trust boundaries

| Boundary | Trusted side | Untrusted side | What crosses |
|---|---|---|---|
| Private key custody | the host process and `<dataDir>/federation-keys.json` (0600) | everything else: FeltDB, REST, AppPort, CLI output, UI, feed | signatures only. No interface returns key material. |
| Identity document | the receiver's operator-approved key list | the peer's endpoint (any network path, any DNS) | a self-signed document. A key fetched from an endpoint is a **candidate**, never trusted by being fetched. |
| First trust | operator, out of band (fingerprint) | the base URL | `peer add --fingerprint` or `peer trust approve --fingerprint`. No automatic TOFU. |
| Rotation | a currently trusted, non-compromised key's signed link to the successor | the successor key itself | linked rotations are shown as linked; accepting one is an operator decision unless the peer's `acceptLinkedRotations` is set. |
| Compromise | the receiver's clock (receipt time) and the operator | record timestamps (attacker-controlled) | records received after a declared compromise time are rejected or reclassified. |
| Record content | nothing: a valid signature proves only that the network's key signed these bytes | publisher, ownership, verification and capability claims inside the record | claims stay labelled peer statements. B's verification still decides. |
| Registration | ledger rule + recorded origin proofs | callers' declared identifiers and authority | registrations only within proven authority. |

What a valid signature does **not** mean: that the publisher is who it says, that the resource is
real, safe or correctly described, that B trusts or ranks it, or that anyone may invoke it.

### 0.6 Compatibility requirements (before implementation)

| Situation | Behaviour |
|---|---|
| Existing Slice 9 peers (no `trust` field) | migrated on read to trust state `pending`, `legacyUnsigned: refuse`. Sync halts until an operator approves a key fingerprint. Nothing is silently trusted. |
| Existing unsigned imports | kept, classified `legacy-unsigned`, **withheld** from search while the peer's policy is `refuse` (the migrated default) unless the operator sets `legacyUnsigned` to `quarantine` or `permit` for that peer (visible, audited, in peer history). A later signed receipt of the same revision upgrades it (signature evidence recorded, no new revision). After trust is first established the cursor is reset so every record is re-read signed. |
| Peer that advertises only v1 | `unsigned-peer` state; no records unless `legacyUnsigned` is `quarantine` (recorded, hidden) or `permit`. |
| A peer that signed before and now offers v1 or omits proofs | downgrade: refused (`downgrade-refused` / record `invalid-rejected`), whatever the legacy setting, until the operator explicitly re-permits. Never a silent fallback. |
| Old (v1) clients reading a v2 feed | records carry an additive `proof` field and the info document advertises `[2, 1]`; v1 readers ignore unknown fields. Served unchanged otherwise. |
| New clients reading old feeds | negotiate v1 → legacy rules above. |
| In-progress sync during upgrade | cursors are per peer and saved per page; the migration resets the cursor once trust is established, and re-reads are idempotent by revision. |
| Restart during transition / rotation | identity document and key file writes are ordered (key file first, atomically; then the network record), so a crash leaves either the old identity or the new one, never a document naming a key with no custody. A key file with a key the document does not name is ignored and reported. |
| Local non-federated operation | identity is created lazily on first federation use; nothing else requires a key. `search.federate` key issuance unchanged. |

### 0.7 Design (summary; detail in `docs/federation/identity.md` and `signed-records.md`)

- Algorithm: Ed25519 only (`algorithms: ["Ed25519"]`). Unknown `alg` → `unsupported-algorithm`.
- kid: `ed25519:` + first 16 hex of sha256(raw public key). Fingerprint: `sha256:` + full hex.
- Identity document v1: `{type, v, networkId, name, seq, issuedAt, algorithms, currentKid, keys[], proof}` *(one proof, by the current key)*; each key `{kid, alg, publicKey, status active|retired|lost|compromised, activatedAt, retiredAt?, compromisedAt?, link?}`; `link` is the predecessor's signature over the rotation statement `{networkId, from, to, publicKey, at}`. The document is signed by the current key. `seq` is monotonic; a receiver ignores a lower `seq`.
- Record proof: `proof: {v: 1, alg, kid, sig}`; signed bytes = `"appport-search-federation/record/v1\n" + canonicalize(record without sequence and proof, plus proof header {v, alg, kid})`. Includes `network.id`, `id`, `revision`, `lifecycle`, `updatedAt`: alteration of any field breaks the signature. No signing time in the payload, so signatures are deterministic per (key, content). *(Corrected after implementation: `revision` keeps the Slice 9 formula, sha256 of the JSON body without `updatedAt` (with it, for a tombstone). It is an idempotency key only; integrity comes from the signature, which covers the canonical bytes.)*
- Replay and order: per import, a received record older (`updatedAt`) than the applied one is rejected as `replayed-or-stale`; same revision = duplicate (idempotent). *(Corrected after implementation: the planned `conflicting-revision` rule, equal `updatedAt` with different content, was removed. It rejected legitimate same-second changes, such as the peer's checks changing, and a signed record with a later or equal time is the peer's own later statement.)*
- Receiver pipeline: identify network → resolve trust → get trusted key → verify signature → validate schema and canonical form → revision/replay → policy → record result and provenance (ledger `provenance` verification) → VerificationService (unchanged).
- Classification (read time, from the signature evidence and the peer's current key statuses): `valid-current`, `valid-historical` (retired or lost key), `key-compromised` (received before the declared compromise), `signed-after-compromise`, `revoked`, `key-unknown`, `legacy-unsigned`; local verification separately: `verified`, `pending`, `failed`, `stale`. Hidden from search: revoked, compromised (both kinds), key-unknown, and legacy-unsigned *when the peer's policy is now `refuse` (corrected: `quarantine` only holds new records for review; an operator-approved one is shown, marked unsigned)*. Signing is not a ranking signal.
- Lost key: the installation refuses to serve signed records (`federation.SIGNING_KEY_MISSING`, 503) and never generates a key silently. `federation key recover --confirm` creates an unlinked key and marks the old one `lost`; peers must re-approve by fingerprint.
- Compromise: `federation key compromise --kid K --confirm` creates a new key that is **not** linked from K (a compromised key cannot authorize its replacement), marks K compromised at that time. Receivers see an unlinked key: sync halts until the operator approves; approval applies the compromise. A receiver can also declare a peer key compromised locally (`peer trust compromise`).

---

# Slice 10 report

## 1. State and ancestry

- Branch `claude/slice-10-federation-identity`, created from `af8d68e` (the tip of
  `claude/slice-9-federation`). Ancestry is in 0.1.
- **Why a dedicated branch:** Slices 8 and 9 are not merged into the default branch
  `claude/fervent-knuth-hipw8q`. Pushing Slice 10 there would publish both unmerged slices
  with it. Nothing was merged, published to npm or deployed.

## 2. Reuse / build / gap (as built)

The table in 0.3 held. Two changes:

- The revision formula and the replay rule were corrected; see the marked corrections in 0.7.
- The receiver gained a mid-sync identity re-read. The benchmark showed that rotating between
  two pages lost records (section 11).

| Reused | Extended | Built (small) | Not built |
|---|---|---|---|
| `node:crypto` Ed25519; `canonicalize` (RFC 8785) from `@appport/protocol`; `search.admin` operator authority; the worker and sync loop; Retriever bounds; `/ui/federation` page plumbing | `federation_network` (identity document, key events); `federation_peers` (`trust`); `federation_imports` (signature, legacy marker, rejection with code and bounded copy); verification ledger (`provenance` dimension); ledger (`origin_proofs`, registration rule); `NetworkInfo` versions `[2,1]` | `identity.ts` (canonical bytes, sign/verify, identity document check, custody); receiver trust evaluation; read-time classifier; key and trust operations on CLI, REST, AppPort and UI | CA, TOFU, gossip, multi-hop, transparency log, HSM, a new store, a new permission model |

## 3. Cryptographic design

- Ed25519 with RFC 8785 canonical JSON.
- Domain-separated signatures for records, identity documents and rotation statements.
- `kid` and fingerprint are derived from the public key.
- No signing time inside record signatures, so a signature is deterministic per key and content.
- Details: [identity.md](../federation/identity.md#cryptography). No new cryptographic code
  beyond composing these primitives.

## 4. Identity and signing protocol

- Identity document v1: signed by the current key, `seq` monotonic, at most 50 keys.
- Records: per-record `proof {v, alg, kid, sig}` produced at read time.
- Version negotiation, legacy states and the receiving pipeline:
  [signed-records.md](../federation/signed-records.md).
- The pipeline runs in the order the brief gives (network → trust → key → verify → schema →
  revision/replay → policy → record → VerificationService).

## 5. Key lifecycle and recovery

| Operation | What it does |
|---|---|
| Rotate | linked successor; the old key is retired |
| Retire | marks a non-current key retired |
| Compromise | unlinked successor; the compromised key never introduces it |
| Recover | only when custody lost the key; unlinked successor |

- Historical signatures stay valid by key status, and nothing is rewritten.
- The receiver applies the peer's declarations only from a trusted signer and only toward less
  trust. It can also declare a peer key compromised on its own (`--since`).
- Guide: [identity.md](../federation/identity.md#key-operations-serving-side) and
  [federation-trust.md](../guides/federation-trust.md).

## 6. Migration

- **Slice 9 peers** migrate on read: trust `pending`, `legacyUnsigned: refuse`,
  `acceptLinkedRotations: false`.
  - Their sync stops, and their unsigned imports are withheld. Nothing is deleted.
  - Approving the peer's key resets the cursor. Every record is re-read signed and upgraded
    in place (`signature-upgrade`; the provenance statement is restated).
  - v1-only peers need an explicit `quarantine` or `permit`, which is audited in trust history.
- **Registrations:** existing holders keep working.
  - Proofs are backfilled from verified publication ownership on verify, revalidate and publish.
  - New registrations need a current proof.
- **Signing key:** a local installation without peers creates its key lazily.
- Guide: [federation-trust.md § Migration](../guides/federation-trust.md#migration-from-slice-9-version-1-unsigned).

## 7. Publication identity paths

- The inventory in 0.4 now goes through one ledger rule (`#registrationAuthority`,
  `#mayAcquire`).
- Error codes: `identity.REGISTRANT_SOURCE`, `identity.NETWORK_REGISTRANT`,
  `identity.OTHER_PUBLISHER`, `identity.ORIGIN_NOT_PROVEN`.
- Equivalence is proven by `search/test/identity-boundary.test.ts`. With no proof:
  - REST and AppPort return the same refusal code for the same act;
  - the CLI cannot complete;
  - `PublishingService.register`, `PublishingService.submitDocument`, `ResourceLedger.observe`
    and `ResourceLedger.register` all fail with `identity.ORIGIN_NOT_PROVEN`;
  - a crawl registers nothing;
  - acting as another source is refused.
- A proof recorded through REST and one recorded through the library are the same kind of
  record (`orp_…`, one per publisher and origin).
- A held resource cannot be taken through the ledger (`FORBIDDEN: this resource is registered
  by another publisher`).
- Federation-only resources cannot be registered by anyone.
- **Observation, not changed in this slice:**
  - A crawl and a publication of the same URL can produce two resources: the crawl under the
    retrieved origin's authority, the publication under the publisher's.
  - A second publisher that proves the same origin can then register the unheld crawled
    resource. This is consistent with "proven owner of the origin", but two publishers proving
    one origin is a policy question for the operator.
- **Stated limit:** in-process code holding the ledger can still write FeltDB directly (0.4).

## 8. Security findings

| Finding | Severity | State |
|---|---|---|
| Registration authority was enforced only in `PublicationService`. The library services and the ledger API let any publisher register any URL (0.4). | high, for library and embedded use | **fixed**: one ledger rule; equivalence test |
| Rotation between two pages of a sync: later pages read as `key-unknown`, and the cursor moved past them, so records were skipped until the next change. Found by the benchmark. | medium (availability and integrity of the feed, not acceptance of bad data) | **fixed**: one identity re-read per sync before recording the page; regression test |
| After a compromise, records signed by the compromised key stayed withheld forever: nothing re-read them, and a same-revision re-receipt did not restate the signature that search reads. | medium | **fixed**: approving an unlinked key resets the cursor; a same revision under a trusted key restates the provenance statement and the import (`signature-upgrade`); e2e "compromise" |
| A legacy-to-signed upgrade did not reach search: the observation was deduplicated by revision. | medium | **fixed** by the same restatement |
| Planned `conflicting-revision` rule rejected legitimate same-second changes. | low | removed before commit (0.7 correction) |
| An in-path attacker can still make records fail (rejected, kept for review) and so delay them. | accepted | documented: it is detectable, and recovery is the peer's next change or `reset-feed`. It cannot make bad data accepted. |
| Key file on local disk; no HSM. | accepted | documented; compromise procedure tested |
| After resuming trust, the peer status still said trust was suspended (found in the browser check). | low (operator display only) | **fixed** in the report commit; assertion added to `federation-signing.test` |

## 9. Test results (working tree that became `9c452d1`)

| Package | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| core | 41 | 41 | 0 | 0 |
| retrieval | 13 | 13 | 0 | 0 |
| ingest | 96 | 96 | 0 | 0 |
| index | 20 | 20 | 0 | 0 |
| browser | 13 | 12 | 0 | 1 (external CDP engine check; runs only with `APPPORT_SEARCH_CDP_URL`) |
| web | 20 | 20 | 0 | 0 |
| search | 109 | 108 | 0 | 1 (AuthBoundry conformance, opt-in) |
| search, AuthBoundry conformance (`AUTHBOUNDRY_CHECKOUT=/home/user/authboundry`) | 10 | 10 | 0 | 0 |

- The search package's skipped test is the same AuthBoundry conformance file. It skips when
  `AUTHBOUNDRY_CHECKOUT` is not set, and it was run on its own with the variable set (last row).
- The first full search run failed one test: `product.test` listed the old capability set. The
  list and its authorization assertions were updated for the new capabilities, which are all
  `search.admin` except `search.federation.identity` (`search.federate`).
- New Slice 10 tests: `ingest/test/federation-signing.test.ts` 16/16,
  `search/test/federation-identity.test.ts` 9/9, `search/test/identity-boundary.test.ts` 3/3.
- After the browser check (section 12), one fix: resuming trust now replaces the stale
  "suspended" status detail. `ingest` federation tests 26/26 and `search` federation tests
  21/21 were re-run after it. The full suites and the clean clone were not re-run for that
  one-line change.
- **Repeats:** the federation e2e and boundary files were run several times while they were
  being fixed. The final versions were run once in isolation and once in the full suite. No
  formal flake study was done. The tests poll for trust changes because the read policy is
  cached for 1 s.

## 10. Two-installation evidence

Installation A is a separate `appport-search` process with its own data directory and key
file. Installation B is an in-process runtime. Relay P sits between them and can pass traffic
through, tamper with it or impersonate A. File: `packages/search/test/federation-identity.test.ts`.

| Brief step | Test | What it shows |
|---|---|---|
| 1-2 | `1-2: each installation has its own persistent signing identity…` | A and B have different network ids and kids. A's key is in its own custody file (mode 0600). The identity document is served only to a federation key (401 without one). No CLI or REST output contains private key material. Persistence across restarts is covered by `ingest/test/federation-signing.test.ts` (file custody), not by this e2e. |
| 3-4 | `3-4: B registers A through the network path…` | B adds A through P. Trust stays `pending` and sync refuses until the operator approves the fingerprint. A wrong fingerprint is refused. |
| 5-9 | `5-9: A publishes; B verifies the signature…` | A signed record arrives with `valid-current`. A `provenance` verification record is written. VerificationService checks the target independently. Search shows the publisher, the network, the signature and local verification as four separate facts. |
| 10-12 | `10-12: A changes the publication…` | The new revision verifies. P alters a description and keeps the signature: the import is rejected with a code and kept for review, and the accepted state does not change. `reset-feed` then recovers. |
| 13-16 | `13-16: A rotates its key…` | B sees `key-change-pending` with a linked candidate, and the operator approves it. Rotation marks the old key `retired` on A, and B records it the same way. Records signed before the rotation read `valid-historical` and stay listed. A later change arrives signed by the new kid. |
| 17 | `17: a key that is not A's…` | P serves a forged identity document (seq+1) and re-signed records. They are refused, A's key is not replaced, reject suspends the peer, and resume restores it. |
| 18-19 | `18-19: B removes and re-adds A…` | Removing A withholds its records. Re-adding A under the same id restores trust and history without duplicating imports. |
| compromise | `compromise: A declares its current key compromised…` | A runs `federation key compromise`. B records the compromise, and records signed by that key are hidden. B approves the replacement, which the compromised key did not authorize. The feed is re-read, records come back as `signature-upgrade` and `valid-current`, and the evidence names both kids. |
| 20-21 | `20-21: A goes down…` | B keeps answering searches from what it accepted. Nothing was ever invoked on A's behalf. |

Section 5's publication identity boundary has its own equivalence test,
`packages/search/test/identity-boundary.test.ts`:

- an unproven publisher is refused by REST, AppPort, the CLI, the library services and the
  ledger, with the same code;
- a proof recorded by one entry point counts for all of them;
- a collision resolves the same way everywhere;
- a federation import can never be registered.

## 11. Benchmarks

Full results: [`benchmarks/federation/2026-12-10-signing.md`](../../benchmarks/federation/2026-12-10-signing.md)
(script `benchmarks/federation-signing.mjs`). Each storage mode was run once.

| Measure | memory | disk |
|---|---|---|
| Sign / verify one record | ~57-64 µs / ~125-130 µs | same CPU cost |
| Page of 100 records signed on read | ~4.8 ms | |
| Size overhead | ~160 B per record | |
| Small: 10 records, signed vs legacy | 5.2 vs 1.8 ms/record | 10.3 vs 5.6 ms/record |
| Large: 1 000 signed records | 2.35 ms/record (Slice 9 unsigned: 1.46) | 7.8 ms/record |
| 500 invalid records under load | 0.44 ms/record, all rejected and kept | 1.6 ms/record |
| Rotation during a sync (auto and approval) | 500 applied, 0 rejected | same |
| Idle tick | ~0.007 ms | ~0.011 ms |
| RSS across the large run | 123→240 MB | 124→342 MB |

The rotation row is the run after the fix. Before the fix, 300 of 500 records were skipped as
`key-unknown` (section 8). Memory figures are cumulative within one process. No leak study was
done.

## 12. Clean clone

Fresh `git clone --branch claude/slice-10-federation-identity` at `9c452d1`, then `npm ci`
(Node v24.22.3; 0 vulnerabilities) and `npm test` (each package builds from clean, then tests):

| Package | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| core | 41 | 41 | 0 | 0 |
| retrieval | 13 | 13 | 0 | 0 |
| ingest | 96 | 96 | 0 | 0 |
| index | 20 | 20 | 0 | 0 |
| browser | 13 | 12 | 0 | 1 |
| web | 20 | 20 | 0 | 0 |
| search | 109 | 108 | 0 | 1 |
| **total** | **312** | **310** | **0** | **2** |

Exit code 0. The two skips are the opt-in checks named in section 9.

**Real-browser check of `/ui/federation`** after the clone, with Chromium, installations A and B
as CLI processes, and B's operator using only the page:

1. The page shows B's identity (seq, kid, fingerprint, custody) and the five distinctions. Page
   HTML has no private key material.
2. Add A without a fingerprint, then enable and sync. The sync fails with "no key is trusted
   yet…", and the candidate row reads "NOT linked from any key you trust".
3. Approve with a wrong fingerprint: refused ("does not match … nothing was trusted").
4. Approve with the right fingerprint: trusted. The held import shows "Held revision is signed
   with key …". Approve it.
5. A rotates over REST. B's sync reports the linked rotation, and the candidate reads "linked
   from a key you trust". Approve it: the old key shows `retired` and the new one `trusted`.
6. Suspend trust, then resume.
7. B's own "Rotate (planned)" moves its identity to seq 2: the old key `retired`, the new one
   "linked from" it.
8. In `/ui`, federated results show "Signature: valid-historical (proves the sending network,
   not safety)".

There were no page errors. Finding: after step 6 the peer status still read "trust in this peer
is suspended by the operator" while trust was `trusted`. It was fixed in the follow-up commit,
and a re-run showed "trust resumed".

## 13. Implemented vs designed-only

**Implemented and tested:**

- persistent Ed25519 identity with file and memory custody;
- signed records and identity documents, and canonical bytes;
- receiver pipeline order, rejection with kept copies, no unsigned fallback;
- rotation with a link, retire, compromise, recover;
- the five receiver trust states, fingerprint pinning, and no silent key replacement;
- read classification and `provenance` evidence, with no ranking effect;
- v2/v1 negotiation and legacy policy (`refuse`/`quarantine`/`permit`);
- CLI, REST and AppPort operations;
- the one registration boundary in the ledger;
- benchmarks.

**Implemented, checked once in a real browser, no automated UI test:** the `/ui/federation`
additions and the signature line in `/ui`. A scratch script (not committed, like Slice 9's) ran
two CLI-started installations and Chromium. The script is described in section 12.

**Designed or documented only:**

- lost-key recovery beyond `key recover` (operator procedure in `docs/guides/federation-trust.md`);
- HSM or KMS custody (the custody interface allows it; nothing is built);
- multi-hop and transitive trust (Slice 11);
- transparency log, gossip, revocation distribution;
- signing whole pages or caching signatures.

## 14. Risks

- **The key file is on local disk** (mode 0600, lock file). Anyone with host access can read
  it. Compromise is detected only when the operator declares it.
- **Remote or shared storage:** the key file is per host under `dataDir`. Two hosts sharing a
  database but not the data directory would present different keys for one network. This is
  documented, not enforced.
- **In-path delay:** an attacker between the peers can make records fail verification. Those
  records are rejected and kept for review, so they are delayed but never accepted.
- **Duplicate resources:** a crawled copy of a URL is a separate, unheld resource. A second
  publisher with a valid origin proof may register it (section 7). This is correct under the
  rule but could confuse an operator.
- **Policy cache:** trust changes reach search reads within about 1 s, not at once.
- **Signing on read** costs about 5 ms of CPU per 100-record page, synchronously. A busy feed
  under many readers would need a cache. None was added because nothing measured needs one.
- **No flake study** of the two-process e2e (section 9).

## 15. Commits and branch

Branch `claude/slice-10-federation-identity`, from `af8d68e` (Slice 9). Section 1 explains why
a dedicated branch was used.

| Commit | Content |
|---|---|
| `9c452d1` | Slice 10: identity, signing, trust, boundary, UX, tests, benchmarks, docs |
| (this commit) | Report: clean clone, browser check, resume status fix, commit list |

Nothing was merged, and no pull request was opened. Nothing was published to npm, deployed,
or pushed to any other branch or repository.
