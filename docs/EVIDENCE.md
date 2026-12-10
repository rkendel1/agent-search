# Evidence model

Search reports what it knows, where the knowledge came from and how old it is. It does not
collapse that into a single trust flag. This page lists every kind of evidence Search
records, who can create it and what it does **not** mean.

## Sources of knowledge

| Kind | Created by | Stored as | Means | Does not mean |
|---|---|---|---|---|
| Observation | Search's crawler, a directory, a protocol probe, a web search provider, or a publisher's submitted document | Ledger `observations` (statements and relationships, each with a `source` and `observedAt`) | This source said this, at this time | That it is true |
| Publisher assertion | A registered publisher (Slice 7) | Observations whose source is `publisher:<id>` | The publisher says so | That Search checked it |
| Ownership | Search, from a challenge the publisher completed (HTTPS well-known or DNS TXT) | `verifications`, dimension `ownership` | The publisher controlled the origin (or host name) when checked | That the description is accurate, or any authority to use the resource |
| Protocol verification | Search's verifier (Slice 8) | `verifications`, dimension `protocol`, targets `<protocol>:descriptor` and `<protocol>:declared-consistency` | Search retrieved the description and it held up | That the capability works, is safe, or may be used |
| AppPort reference verification | Search's discovery (AppPort adapter, Slice 5) | `verifications`, targets `appport/1` and `appport/1:capability-reference` | AppPort's own discovery check passed | Any grant |
| Availability | Retrieval results and descriptor checks | `retrieval` statements; descriptor results | Search could or could not reach the description | Withdrawal (only a publisher or operator retires) |
| Association | Search's verifier | `associations` (`same-contract`, `shares-endpoint`) with status and history | Two resources share an exact contract or an endpoint | That they are the same resource; nothing is merged |
| Peer statement (Slice 9) | A federated peer: another Search installation, pulled by this one | Observations whose source is `federation:<peer>` on an import resource (`federation-ref` identifier): description claims, `federation.provenance`, `federation.publisher`, `federation.remoteVerification` | The originating network says it recorded this, who published it there, and what it checked | Anything verified here; ownership here; any grant. Never a `verifications` record |
| Duplicate candidate | Ledger, from shared weak identifiers | `duplicate_candidates` | Worth a human look | Anything more |

## Verification record fields

`id`, `resourceId`, `dimension`, `target`, `outcome` (`verified`, `failed`, `inconclusive`,
`unavailable`, `unverifiable`), `method`, `verifier {kind, id, adapter, adapterVersion}`,
`startedAt`, `checkedAt`, `recordedAt`, `expiresAt` (only on `verified`), `correlationId`,
`protocol`, `contract {fingerprint, version, protocolVersion, complete, items}`,
`failure {category, detail}`, `references {observations, content, run, task,
verifications}`, `evidence {kind, digest, ref, data}`.

Records are append-only and never edited or deleted. "Current" is the latest record per
(dimension, target). `expired` is derived at read time. Revocation, failure and recovery are
new records; history is kept.

## Labels and assurance

The index projects these labels, which can be used as filters:

- `protocol-verified`, `capability-verified`, `endpoint-verified`
- `ownership-verified`
- `verification-failed`: the latest non-consistency check failed
- `declared-mismatch`: the latest declared-consistency check failed
- `unavailable`, `unverified`
- `*-expired`

Capability views carry `assurance`:

| `state` | When |
|---|---|
| `independently-verified` | A check of its own description, or its provider's, passed and is current |
| `independently-observed` | Search recorded it itself (crawler, directory, probe), but no check has passed |
| `publisher-asserted` | Only a registered publisher's document states it |
| `peer-asserted` | Only a federated peer states it (Slice 9); `assurance.peerAsserted` is set whenever a peer contributed |
| `unknown` | Nothing is recorded beyond identity |

The flags `stale`, `conflicting`, `unavailable` and `latestCheckFailed` are reported alongside
the state, never folded into it.

## Who can write what

| Actor | Can | Cannot |
|---|---|---|
| Search's crawler and verifier | Record observations and protocol verifications | Grant, invoke, or send credentials |
| Publisher (publisher key) | Submit claims for its own publications; complete ownership challenges; request a check of its own resources | Write, edit or remove verification records; suppress failures; affect ranking through ownership |
| Operator (admin key) | Request any visible check; suspend publications | Write verification evidence directly through any API |
| Federated peer (federation key held by the *receiver*) | Serve its own public publications to installations it gave a key to | Write anything on the receiver; attach to, claim or modify a local resource, publisher, registration or another peer's import; create verification records; retire local resources; change any peer configuration; make anything invocable |
| Reader | Read what its key's scopes can see | See private resources of other scopes (`404`) |

## Identity authority (Slice 9 prerequisite)

An observation from untrusted content carries an `authority`:
- the origin it was actually retrieved from (the final origin after redirects);
- the publisher whose ownership was proven;
- or the network a federated record came from.

Only identifiers within that authority resolve to or claim a resource. Every other
identifier is kept as `declaredIdentifiers`: visible as provenance, never identity.
Authority-asserting relationships (`published_by`, `belongs_to`, `implements`, `exposes`)
never reach outside the authority.

Publication, verification and federation retrievals refuse cross-origin redirects.

Before this rule, a document could attach itself to an existing resource just by declaring
that resource's URL. `packages/ingest/test/identity-authority.test.ts` shows the attacks
succeeding on Slice 8 and failing now.

## Federated evidence (Slice 9)

For an import, the receiver reports two views side by side and never merges them:

- **Remote** (`federation.remoteVerification`): what the originating network says it checked.
  It is shown with that network's name, and it is labelled as that network's claim.
- **Local** (`localVerification`): this installation's own descriptor check of the canonical
  URL, plus `federation:declared-consistency`. The consistency result says whether what the
  peer described matches what was retrieved. A mismatch is labelled `declared-mismatch`.

Ranking and `requireLocalVerification` use only the local view.

## Signature evidence (Slice 10)

- A third, separate view for imports: this installation's check that the originating
  network's key signed the bytes it received.
- It is stored in the same append-only verification ledger:
  - dimension `provenance`;
  - target `federation:signature`;
  - method `search.verify.federation-signature`;
  - evidence: kid, fingerprint, signature, sha256 of exactly the signed bytes, revision,
    receipt time and identity seq.
- The dimension has **no label and no ranking weight**. Signed and unsigned imports rank the
  same.
- How the evidence *reads* is decided at read time from current peer trust: `valid-current`,
  `valid-historical`, `key-compromised`, `signed-after-compromise`, `revoked`, `key-unknown`
  or `legacy-unsigned`.
  - A later trust change (a compromise, a revocation) changes the reading, and can withhold
    the import from search.
  - It never rewrites or deletes the evidence.
- A signature proves which network sent a record. It is never evidence that the record is
  true, that its publisher is who it says, or that anything is safe. See
  [signed records](federation/signed-records.md).

## Publication identity boundary (Slice 10)

- Every registration is created under one ledger rule:
  - the registrant is a publisher acting as itself;
  - it holds a current **origin proof** (collection `origin_proofs`, one per publisher and
    origin, with bounded history) for an origin of the resource, or it already holds the
    resource's identifier;
  - the resource is not federation-only.
- Origin proofs are written only by the existing ownership checks: publication HTTP/DNS
  challenges, revalidation, revocation and the library origin challenge.
- The proof is evidence of control of an origin at a time. It is not a verification label.

## Ranking

See [guides/verification.md](guides/verification.md#ranking). Evidence changes scores within
`[0.6, 1.1]`. Ownership has no weight. A higher score does not mean that a resource is safe,
authorized or endorsed.
