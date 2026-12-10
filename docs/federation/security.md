# Federation security invariants and test evidence

Each invariant below is enforced in code and exercised by a test that runs real HTTP. The
tests are:
- the **ingest** security tests: a hostile peer served over real HTTP, on host names that
  resolve to loopback (`packages/ingest/test/federation.test.ts`);
- the **identity** tests for the prerequisite fix
  (`packages/ingest/test/identity-authority.test.ts`);
- the **two-installation** proof: installation A is a separate `appport-search start`
  process, and B is a full runtime behind its HTTP server
  (`packages/search/test/federation.test.ts`);
- the **CLI** tests: both installations driven through the real binary
  (`packages/search/test/federation-cli.test.ts`).

Results for this branch are in the [Slice 9 report](../architecture/0010-slice-9-federation.md#7-tests-and-results).

## Invariants

| # | Invariant | Enforced in | Test |
|---|---|---|---|
| I1 | A retrieved document establishes identity only for its own origin. A declared foreign identifier never attaches to or claims an existing resource. | `core/src/ledger.ts` (authority partition), `ingest/src/pipeline.ts` (final-origin binding) | identity: "identifier collision without a redirect…", "an existing, registered resource cannot be attached to…" |
| I2 | A cross-origin redirect cannot move authority. Publication, verification and federation runs refuse it. Crawler runs bind content to the final origin and record the chain. | `retrieval/src/web.ts` (`sameOriginRedirects`), pipeline | identity: "cross-origin redirect…", "same-origin redirects and redirect chains…" |
| I3 | Only a registered, enabled peer is synced. A peer's URL is not its identity: a peer answering with another network id is refused before any record is read. | `FederationService.sync` | ingest: "unregistered, disabled and unauthorized peers…", "identity: a peer answering as another network…" |
| I4 | The receiver never sends a credential it does not hold, and never sends one off the peer's origin. | `credentialEnv` lookup, Retriever `authorization` (same-origin only) | ingest: "…a missing credential is reported, never guessed", "credentials never follow a redirect off the peer's origin" |
| I5 | A peer key reads the feed only: it cannot call any other route or write anything. | `search.federate` permission; key validation (that permission only, public scope, no origins) | e2e 15: "A cannot modify B…"; CLI: "federation info and key create on A" |
| I6 | Only public, published publications are exported. Drafts, organization scope and never-public ids do not leak. A withdrawal is a tombstone. | `FederationFeed` (`exported`, `NOT_EXPORTED`) | ingest: "export: drafts, organization publications and never-public ids do not leak…" |
| I7 | An import is its own resource under the peer's network authority. A record naming a local URL, resource or publisher changes nothing local. | `#apply` (`federation-ref`, authority `{networkId}`) | ingest: "collisions…"; e2e 4, 15 |
| I8 | A peer cannot write evidence. Remote verification, `retrieval` claims and `federation.*` claims are never recorded as verification. | `#apply`, `NOT_EXPORTED` filter on import | ingest: "collisions…" (no `verifications` on the import; faked `retrieval` dropped) |
| I9 | A peer cannot publish as another network or as a local publisher. Records naming another network are rejected; `publisher` is recorded as the peer's statement only. | `checkRecord`, `federation.publisher` statement | ingest: "malformed, oversized and hostile records…"; e2e 4 |
| I10 | A peer can retire only its own imports. Peer unavailability is never retirement. | lifecycle mapping in `#apply`; sync failure paths | ingest: "collisions…" (remote retire affects only the import); e2e 10-11, 12-13 |
| I11 | Records, pages and syncs are bounded. A malformed record is rejected with a reason. A malformed or oversized page fails the sync without advancing the cursor. | `checkRecord`, page byte limit, `maxPagesPerSync`, `maxPeersPerPass` | ingest: "malformed, oversized and hostile records…" |
| I12 | The cursor advances only after a page is recorded. Duplicates are idempotent by revision. Invalid or expired cursors resync from the start. | `sync` loop, revision check | ingest: "cursor: duplicates are idempotent, an interrupted page is re-read after restart…"; e2e "restart"; CLI (`federation reset-feed`) |
| I13 | Local policy decides: review holds records out of the ledger; ignore records nothing; hidden peers and unverified imports are kept out of results. | `#receive`, `readerPolicy`, index reader filter | ingest: "policy: review holds records…"; e2e 1-3 |
| I14 | Local verification decides. A conflict with the remote report is recorded as `declared-mismatch`, never resolved in the peer's favour. | `VerificationService.#federationConsistency` | ingest: "conflicting local and remote verification…"; e2e 5-6 |
| I15 | Nothing learned through federation becomes invocable. Search exposes no invocation path. | AppPort manifest (no execution capability) | e2e 14 |
| I16 | Removing a peer keeps its configuration, history and provenance, and withholds its imports. The peer cannot bring them back. | `removePeer` (`localHold`) | ingest: "policy…removal…"; CLI; browser UI check |
| I17 | An operator key works from a browser only on this instance's own `/ui/federation` page, and only for peer and import routes. Issuing keys and every other admin route stay refused. A marker header sent by a client is dropped. | `http.ts` (`operatorPage`, `OPERATOR_PAGE_HEADER`), `app.ts` `identify` | e2e "browser: an operator key works from B's own /ui/federation page on peer routes only" |
| I18 | No transitive re-export: an installation's feed never contains what it imported. | `FederationFeed` exports publications only | e2e 15 |

## Slice 10 invariants: identity, signatures and trust continuity

Tests:
- **signing**: `packages/ingest/test/federation-signing.test.ts`. Peer A is a real
  `FederationFeed` with its own key, served over HTTP.
- **e2e-id**: `packages/search/test/federation-identity.test.ts`. A is a separate process,
  B is a runtime, and a relay between them alters records or impersonates A.
- **boundary**: `packages/search/test/identity-boundary.test.ts` and core
  `registration.test.ts` "identity boundary…".

| # | Invariant | Enforced in | Test |
|---|---|---|---|
| S1 | A key fetched from an endpoint is never trusted by being fetched. First trust needs the operator's fingerprint. A wrong fingerprint trusts nothing. | `evaluateIdentity`, `approveKey` | signing "first trust…"; e2e-id 3-4; CLI test |
| S2 | A different key under a known network id never replaces the known key and reads nothing until the operator decides. | `evaluateIdentity` (`key-change-pending`) | signing "an impostor…"; e2e-id 17 |
| S3 | An altered publication, publisher, network, revision, tombstone or URL fails verification. It is kept for review, and accepted state is unchanged. | `#verifySignature`, `#reject` | signing "altered…"; e2e-id 10-12 (in-path relay) |
| S4 | An invalid signature never falls back to unsigned acceptance. An unsigned record in a v2 exchange is rejected. | `#verifySignature` (`unsigned-record`) | signing "downgrade…" |
| S5 | No silent downgrade. A peer that has signed cannot switch to v1 unless the operator opts in *after* the downgrade is detected. New peers refuse unsigned by default. | `#trustGate` (`signedSince`, `downgradeAt`, `legacyPermittedAt`) | signing "downgrade…", "legacy…" |
| S6 | Replay and reordering: an older revision never replaces a newer one; duplicates are idempotent; a stale identity document is refused. | `#receive` (`replayed-or-stale`), `identity-stale` | signing "replay…", "unsupported…" (identity-stale) |
| S7 | Unsupported algorithms, malformed proofs and malformed or inconsistent identity documents are refused with reasons. | `recordProof`, `checkIdentityDocument` | signing "unsupported algorithm…" |
| S8 | Planned rotation is a verifiable predecessor→successor link. A retired key's past signatures stay valid; it signs nothing new that is accepted. | `linkKey`/`verifyLink`, `classifySignature` | signing "planned rotation…", "a linked rotation…"; e2e-id 13-16; CLI test |
| S9 | A compromised key cannot authorize its replacement. Records it signed are withheld (not deleted) until re-sent under an approved key. | `declareCompromise` (unlinked), `applyDeclarations`, `readSignature`, `#upgradeSignature` | signing "compromise…"; e2e-id "compromise…" |
| S10 | Trust changes only ever lower trust when they come from the peer. Raising trust needs the operator. | `applyDeclarations` | signing "identity evaluation is pure…" |
| S11 | Remove then re-add reuses the same peer record. Nothing is duplicated, history is kept, and a new key needs approval. | `#readd` | signing "remove and re-add…"; e2e-id 18-19 |
| S12 | A valid signature does not override policy, review, visibility or local verification, and is not a ranking signal. | `#receive` order; unlabelled `provenance` dimension | signing "a valid signature does not override…"; e2e-id 5-9 |
| S13 | Private keys never appear in any output; custody is 0600, atomic and locked across processes; a missing key fails closed (503, `signing-unavailable`) and never creates a new identity. | `FileKeyCustody`, `#signer` | signing "private keys never appear…"; e2e-id 1-2, 20-21 |
| S14 | Trust decisions and evidence survive restarts of either side. | ledger records | signing "receiver restart…", custody restart; e2e-id (A restarted by CLI operations on its data dir) |
| S15 | One publication identity boundary in the ledger. REST, AppPort, CLI, library services, the ledger API, crawl and federation imports are refused identically without a current origin proof. Federation-only resources can never be registered. | `ResourceLedger.#registrationAuthority`, `#mayAcquire` | boundary (all three tests); core "identity boundary…" |
| S16 | Nothing is invoked: signed or not, discovery never becomes execution. | no invocation path | e2e-id 20-21 |

## Release-hardening invariants (0.1.0)

Each has a regression test in `packages/ingest/test/federation-audit.test.ts` or
`packages/search/test/operator-page-marker.test.ts` that fails on the pre-fix code.

| # | Invariant | Where | Test |
|---|---|---|---|
| S17 | A peer's records cannot retract or overwrite the receiver's own `federation.*` statements (provenance, publisher, remote verification). | `#apply` (`priorClaims` filtered by `NOT_EXPORTED`) | audit 1 |
| S18 | A record older than an applied withdrawal never re-activates the publication, under any update policy. | `#receive` (`replayed-or-stale` against the tombstone's `updatedAt`) | audit 2 |
| S19 | Once any key of a peer is trusted, an unsigned answer is a downgrade, even before a signed record was applied. | `#trustGate` | audit 3 |
| S20 | `legacyUnsigned: quarantine` holds every unsigned record for review, whatever the update policy. | `#receive` | audit 4; signing "legacy…" |
| S21 | Re-adding a peer never re-trusts a key this installation no longer trusts. | `#readd` | audit 5 |
| S22 | Every write of the network record is conditional, so key changes cannot be lost to a concurrent rename, epoch reset or dirty marker. | `#updateNetwork` | audit 6 |
| S23 | Public federation endpoints reveal no custody detail (paths, configuration). | `info()` | audit 7 |
| S24 | The operator-page marker is a per-process server secret, set only for matched REST routes. A client cannot assert it on any binding. | `http.ts` `operatorPageToken` | audit 8 |
| S25 | A served page is bounded by bytes as well as by count, so valid records can never exceed a receiver's response ceiling and wedge its sync. | `changes()` (`servePageBytes`) | audit 9 |
| S26 | Key custody is bound to one network. A foreign, mismatched, exposed or unreadable key file stops `start` and `worker`, and nothing regenerates a key. | `FileKeyCustody.claim`, `signingState` | key-custody; shared-identity (real processes) |

## Not covered

- **Multi-hop provenance.** A record relayed through a third network is out of scope (Slice 11).
- **Hardware key storage.** Keys are in a 0600 file. An attacker with the installation's
  file system has the key. Compromise handling (S9) is the recovery path.
- **Key transparency.** No public log of identity documents exists. Operators compare
  fingerprints out of band.
- **Feed ordering against concurrent writers.** It assumes writes commit within the settle
  window (2 s). A write that commits later than that, behind a reader's cursor, is picked
  up only when that publication changes again, or after `federation reset-feed`.
- **A malicious peer serving its own content truthfully.** It can still list capabilities
  that are real but unwanted. Policy (review, hidden by default) and the operator decide.
