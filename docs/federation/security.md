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

## Not covered

- **Signed records.** Records are not signed. Integrity rests on the pinned network id, the
  credentialed TLS pull from the peer's own origin, and the receiver's independent
  verification.
- **Feed ordering against concurrent writers.** It assumes writes commit within the settle
  window (2 s). A write that commits later than that, behind a reader's cursor, is picked
  up only when that publication changes again, or after `federation reset-feed`.
- **A malicious peer serving its own content truthfully.** It can still list capabilities
  that are real but unwanted. Policy (review, hidden by default) and the operator decide.
