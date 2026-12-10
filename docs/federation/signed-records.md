# Signed records: federation protocol version 2

Version 2 of `appport-search-federation` adds signatures to the version 1 exchange in
[protocol.md](protocol.md). Operations, cursors, paging, bounds and credentials are
unchanged. Identity, keys and lifecycle are in [identity.md](identity.md).

What a valid signature proves: **the network holding that key sent exactly these bytes.**
It does not prove that the record is true, that the publisher is who the record says, that
the resource is safe, or that anything may be invoked. Those questions stay with policy and
with the receiver's own verification.

## Version negotiation

`GET /v1/federation` from a version 2 installation:

```json
{
  "protocol": "appport-search-federation",
  "version": 2,
  "versions": [2, 1],
  "network": { "id": "net_…", "name": "…" },
  "identity": { "type": "appport-search-network-identity", "v": 1, "…": "…" },
  "signing": { "algorithms": ["Ed25519"], "state": "available" },
  "operations": ["info", "identity", "changes", "publication"]
}
```

The receiver chooses version 2 if it is offered, otherwise version 1, otherwise
`incompatible`. Then, explicitly:

| Situation | Receiver outcome |
|---|---|
| v2 offered, identity checks, key trusted | `signed-accepted`: records verified one by one |
| v2 offered, `signing.state` is `unavailable` | sync stops: `signing-unavailable` (nothing is read unsigned) |
| v2 offered, key not yet trusted | `trust-pending` or `key-change-pending`: nothing is read |
| only v1 offered, peer policy `legacyUnsigned: refuse` (the default) | `unsigned-peer`: nothing is read |
| only v1 offered, policy `quarantine` | `legacy-unsigned-quarantined`: every record is held for review, marked unsigned |
| only v1 offered, policy `permit` | `legacy-unsigned-permitted`: applied per policy, marked unsigned |
| only v1 offered, but this peer has signed before | `downgrade-refused`, unless the operator set `permit` **after** the downgrade was detected (`legacyPermittedAt ≥ downgradeAt`) |
| a v2 record without a proof | that record is rejected as `unsigned-record`; it never falls back to unsigned |
| unknown `alg` or proof version | that record is rejected as `unsupported-algorithm` or `malformed` |
| `versions` has nothing this installation reads | `incompatible` |

Changing `legacyUnsigned` is recorded in the peer's trust history with who changed it and when.

## The record proof

Every record in `changes` and `publication` carries a `proof`:

```json
{
  "kind": "publication", "id": "…", "revision": "sha256:…", "sequence": "…",
  "lifecycle": "active", "network": { "id": "net_…", "name": "…" },
  "publisher": { "…": "…" }, "resource": { "…": "…" }, "capabilities": [], "verification": {},
  "updatedAt": "…",
  "proof": { "v": 1, "alg": "Ed25519", "kid": "ed25519:…", "sig": "…" }
}
```

- **Signed bytes**: the domain prefix `appport-search-federation/record/v1\n`, followed by the
  RFC 8785 canonical JSON of the record without `sequence` and without `proof.sig`, and with
  `proof: {v, alg, kid}`.
  - The signature therefore covers `kind`, `id`, `revision`, `lifecycle`, `network`,
    `publisher`, `resource`, `capabilities`, `verification` and `updatedAt`, and its own
    header (so the `kid` cannot be swapped).
  - `sequence` is a feed position. It is excluded so that a feed reset or repaging does not
    invalidate signatures.
- **Tombstones** (`lifecycle: "withdrawn"`) are signed the same way. A forged withdrawal
  fails verification.
- **When signing happens**: at read time, per record, with the current key. A re-read after a
  rotation therefore returns records signed by the new key with unchanged revisions.
- **Per record, not per batch**: each import keeps its own verifiable proof and evidence
  without retaining the page. The cost is measured in
  [benchmark results](../../benchmarks/federation/2026-12-10-signing.md).
- **`revision`**: unchanged from version 1. It is the sha256 of the JSON of the record body
  without `updatedAt` (and, for a tombstone, with it). It identifies the content for
  idempotency. Integrity comes from the signature, not from the revision.

## Receiving pipeline

For each sync (`FederationService.sync`):

1. **Identify the network**: the info `network.id` must equal the pinned id, or the sync
   stops with `identity-mismatch`.
2. **Resolve trust**: suspended or revoked peers stop here.
3. **Get the key**: check the identity document, refuse it if it is stale, and evaluate it
   against trusted keys (first trust, linked rotation, unknown key). Approved status changes
   are applied, and only toward less trust.

Then for each record (`#receive`):

4. **Verify** the proof against a key that is `trusted` here. Failure codes are
   `unsigned-record`, `malformed`, `unsupported-algorithm`, `not-canonical`, `key-unknown`,
   `key-retired`, `key-lost`, `key-compromised`, `key-revoked` and `invalid-signature`.
5. **Schema and canonical form** (`checkRecord`): the record must name the pinned network
   and stay within bounds.
6. **Revision and replay**:
   - `revision` must be the digest of the content (`revision-mismatch`).
   - The same revision is idempotent. If it was unsigned, or signed by a key no longer
     trusted, it is restated under the new signature.
   - An `updatedAt` older than the recorded revision is rejected as `replayed-or-stale`.
7. **Policy**: ignore, review or automatic; local holds; visibility.
8. **Record the result**: the import keeps its signature (kid, fingerprint, signature, signed
   digest, revision, receipt time, identity seq).
   - A **provenance** verification record is appended to the ledger (target
     `federation:signature`, method `search.verify.federation-signature`).
   - The `federation.provenance` statement carries `signature.state`
     `verified-by-this-installation` or `unsigned`.
9. **Local verification**: VerificationService checks the canonical URL independently, as
   in Slice 9.

A rejected record:

- is kept on the import as `rejection{code, reason, kid, revision, record}` (a bounded
  copy, at most 64 KB) for operator review;
- never changes the applied revision, the ledger, or search;
- still advances the cursor, so a hostile record cannot stall the feed. The genuine record
  arrives with the next change, or after `federation reset-feed` on the peer.

## Reading signatures (search)

- The signature's meaning is computed at read time from the current trust (`readSignature`):

  | State | Meaning | In results |
  |---|---|---|
  | `valid-current` | signed by a key trusted now | shown |
  | `valid-historical` | signed by a key since retired or lost; signatures made before stay valid | shown |
  | `key-compromised` | signed by a key now declared compromised | withheld |
  | `signed-after-compromise` | received after the declared compromise time | withheld |
  | `revoked` | the operator revoked trust in that key | withheld |
  | `key-unknown` | not a key trusted for that peer | withheld |
  | `legacy-unsigned` | received unsigned under an explicit legacy policy | shown unless the peer's policy is now `refuse` |

- Signature state is reported separately from:
  - network identity;
  - publisher identity (the peer's statement);
  - peer trust;
  - local verification.
  See `federation.signature` and `federation.distinctions` on `GET /v1/resources/{id}`.
- There is no single "verified" boolean.
- The `provenance` dimension carries no label and no ranking signal.
