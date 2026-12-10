# ADR 0008: Federation shares discovery, not authority

Status: accepted (Slice 9, branch `claude/slice-9-federation`; not merged)

## Context

Independently operated Search installations should be able to learn about each other's
published capabilities. Each installation has its own operators, publishers, keys, evidence
and lifecycle. If federation let one installation's records become another's facts, then:
- one compromised or careless installation could rewrite who owns what elsewhere;
- it could create evidence elsewhere;
- it could unlock invocation elsewhere.

Federation would then be a trust-propagation mechanism, which Search must never be
("publishing must never become the mechanism by which Search decides what is trustworthy").

Slice 8's inspection also found a prerequisite weakness: a retrieved document could attach
itself to an existing resource through identifiers it merely *declared*, including after a
cross-origin redirect. Imported records are untrusted documents of exactly that kind, so
this had to be closed before any import path existed.

## Decision

1. **Identity is bound to authority, in the ledger.**
   - Every observation from untrusted content carries an `authority`: the origins it was
     retrieved from, the publisher whose ownership was proven, or the network it came from.
   - Only identifiers within that authority can resolve to or claim a resource. Other
     identifiers are kept as `declaredIdentifiers`.
   - Authority-asserting relationships (`published_by`, `belongs_to`, `implements`,
     `exposes`) never reach outside the authority.
   - Publication, verification and federation runs refuse cross-origin redirects.
   - Crawler runs bind what they read to the final origin and record the redirect chain.
2. **A peer is configured, never discovered.**
   - The operator registers it with a base URL **and** a network id obtained out-of-band.
   - The network id is pinned. A peer answering as another network is refused before any
     record is read.
   - Peers are added disabled, with the least permissive policy:
     - new publications held for review;
     - updates held for review;
     - hidden from search;
     - local verification required before an import is shown.
3. **Pull only, read only.**
   - The peer's credential is a key holding only `search.federate`, limited to public scope.
   - The receiver keeps only the *name* of the environment variable holding it, and sends
     it only on same-origin redirects.
   - There is no push, gossip, callback, registry or transitive re-export.
4. **An import is a separate resource under the originating network's authority.**
   - It is identified by `federation-ref: <networkId>/<remote resource id>`, with source
     kind `federation`, basis `declared`.
   - It never attaches to, claims or modifies a local resource, a local publisher, a local
     registration or another peer's import.
   - A record naming a local URL or a local publisher id stays a separate import that
     merely *mentions* them.
5. **Remote statements are labelled claims, never evidence.**
   - What the peer says becomes statements from source `federation:<peer>`:
     - its description claims;
     - `federation.provenance`: originating network, introducing peer, remote ids,
       revision;
     - `federation.publisher`: who published it there, and their ownership status there;
     - `federation.remoteVerification`: what that network checked.
   - No ledger verification record is ever written from remote data. A faked `retrieval` or
     verification claim is dropped or kept as a plain claim.
6. **The receiver verifies independently, with the existing VerificationService.**
   - The import is enrolled. The check retrieves the canonical URL itself, under its own
     destination policy.
   - The same check is recorded on the local crawler resource for that URL, and the two are
     associated by `same-contract`.
   - A `federation:declared-consistency` result says whether what the peer described
     matches what the receiver retrieved. A mismatch is labelled `declared-mismatch`.
7. **Provenance is kept forever; authority is never transferred.**
   - Every import, sync, review decision and configuration change is recorded.
   - Removing a peer disables it and withholds its imports from search (`localHold`). It
     deletes nothing, and the peer cannot bring them back.
   - The remote lifecycle (retire, suspend, withdraw) applies to the import only.
   - An unavailable peer changes nothing in the index: unavailability is not retirement.
8. **Federation is not a ranking signal.**
   - Imports are ranked by the same evidence factor as everything else. Their evidence is
     the receiver's own checks, so an unverified import ranks as unverified.
   - Results show `origin: local|federated`, the originating network, the introducing peer,
     both verification views and the last sync.

## Consequences

- An installation can show "Alice published this on Installation A, A verified her
  ownership there, and we checked the contract ourselves on date X". It never claims "Alice
  is verified here", and never grants anything because of A.
- **Duplicates are visible.** The same capability can appear twice on the receiver: as the
  import, and as a local crawler resource from the receiver's own check. They are linked by
  `same-contract`, not merged, because merging would mix authorities.
- **Peers cannot be re-added after removal.** A removed peer keeps its network id pinned to
  its history. Re-enabling federation with the same network needs an explicit operator
  decision that is not built yet.
- **Withdrawals may lag.** The receiver learns about withdrawals only when it syncs. Until
  then the import shows its last-known state and last sync time.
- **Rejected alternatives.**
  - *Signed records* (detached JWS per record): useful for provenance across intermediaries,
    but there are no intermediaries without transitive re-export. Pinned identity plus a
    credentialed, same-origin TLS pull gives the same assurance for direct peers. Deferred.
  - *Merging imports into local resources by canonical URL*: rejected. It would let a peer
    write onto local resources.
  - *Importing remote verification as evidence*: rejected. It would make one installation's
    checks authoritative for another.
  - *Push or webhooks*: rejected. They would need inbound write endpoints, and a pull gives
    the receiver control of load and timing.
