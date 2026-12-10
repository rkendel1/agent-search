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
| `unknown` | Nothing is recorded beyond identity |

The flags `stale`, `conflicting`, `unavailable` and `latestCheckFailed` are reported alongside
the state, never folded into it.

## Who can write what

| Actor | Can | Cannot |
|---|---|---|
| Search's crawler and verifier | Record observations and protocol verifications | Grant, invoke, or send credentials |
| Publisher (publisher key) | Submit claims for its own publications; complete ownership challenges; request a check of its own resources | Write, edit or remove verification records; suppress failures; affect ranking through ownership |
| Operator (admin key) | Request any visible check; suspend publications | Write verification evidence directly through any API |
| Reader | Read what its key's scopes can see | See private resources of other scopes (`404`) |

## Ranking

See [guides/verification.md](guides/verification.md#ranking). Evidence changes scores within
`[0.6, 1.1]`. Ownership has no weight. A higher score does not mean that a resource is safe,
authorized or endorsed.
