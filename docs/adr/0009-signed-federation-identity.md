# ADR 0009: Federation identity is proven by keys; signatures prove origin, never trust

Status: accepted (Slice 10, branch `claude/slice-10-federation-identity`; not merged)

## Context

In Slice 9, a receiver knew a peer by a pinned network id and a credentialed pull from the
peer's URL. The provenance of an import was *reported by the peer that supplied it*. Nothing
let the receiver check it independently later, or after the peer changed, or once records
had passed through anything other than that one TLS connection.

Slice 10's invariant: provenance must be independently verifiable, not merely reported by
the peer that supplied it. Separately, Slice 9's inspection left a publication identity
gap. Registration authority was checked in the publishing services, so the ledger itself
would accept a registrant without proof of the origin.

## Decision

1. **Network identity = network id + signed identity document.**
   - The document carries the network's Ed25519 public keys, their status and rotation
     links. It is signed by the current key and sequenced, so replays are refused.
   - Private keys live in key custody (`federation-keys.json`, mode 0600, cross-process
     locked), never in the ledger, and are never returned by any interface.
2. **Per-record signatures over canonical bytes** (RFC 8785, domain-separated), produced at
   read time with the current key. Integrity is the signature. The revision stays the Slice 9
   content digest and is used for idempotency only.
3. **Nothing is trusted because it was fetched.**
   - A first key needs the operator's fingerprint.
   - A new key needs the operator, or (only by explicit policy) a valid link from a key
     trusted now.
   - A compromised key cannot introduce its successor.
   - The receiver applies status changes (retired, lost, compromised) only from documents
     signed by a trusted key, and only toward less trust.
4. **Fail closed, never downgrade silently.**
   - Invalid, unknown-key and unsigned-in-v2 records are rejected and kept for review.
   - An unsigned (v1) peer is refused unless the operator explicitly opts into `quarantine`
     or `permit`.
   - A peer that has signed before cannot fall back to unsigned without a fresh, later opt-in.
5. **Signature evidence goes in the existing append-only verification ledger.**
   - It is a new `provenance` dimension (target `federation:signature`).
   - The dimension is unlabelled and carries no ranking signal.
   - Read-time classification (`valid-current`, `valid-historical`, `key-compromised`,
     `signed-after-compromise`, `revoked`, `key-unknown`, `legacy-unsigned`) comes from
     current trust. History is never rewritten; a later trust change only changes how
     evidence reads.
6. **One publication identity boundary, in the ledger.**
   - `observe` with a registrant, `register` and `transferRegistration` all require:
     - the registrant is a publisher acting as itself;
     - it holds a current origin proof (`origin_proofs`) for every origin it claims, or
       already holds the identifier;
     - the resource is not federation-only.
   - REST, AppPort, CLI, the library services, crawl and federation imports all reach this
     one check. The library is not an administrator bypass.
7. **No new permission model.** Key and trust operations use the existing operator authority.

## Consequences

- A receiver can re-verify any import from stored evidence: kid, fingerprint, signature,
  signed digest and receipt time. It can tell which key vouched for which bytes, and
  withhold everything a compromised key signed without deleting anything.
- Operators must exchange fingerprints out of band, once per peer and again after a
  recovery or compromise. This is deliberate: there is no certificate authority and no
  automatic trust.
- Slice 9 peers stop syncing after the upgrade until their operator acts. Their unsigned
  imports are withheld under the default `refuse` (migration: [federation-trust guide](../guides/federation-trust.md#migration-from-slice-9-version-1-unsigned)).
- Signing costs CPU on the serving side at read time; see the benchmark results.
- Multi-hop provenance (records relayed through a third network), gossip, transparency logs
  and hardware key storage are not built. The proof format (`v`, `alg`, `kid`) and the
  identity document version leave room for them.

## Alternatives rejected

- **Trust on first use.** It silently trusts whatever answers first; an operator-confirmed
  fingerprint costs one message.
- **Signing a page or batch.** A batch signature would require keeping whole pages to
  re-verify later, and lets one bad record invalidate others.
- **Storing private keys in the ledger** or as publication records: excluded by the brief and
  by the separation of evidence from secrets.
- **A single "verified" flag on imports.** It would collapse network identity, signature,
  peer trust and local verification into one claim; Search reports them separately.
