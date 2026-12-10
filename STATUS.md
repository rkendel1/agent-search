# Status

Nothing is merged to a release, published to npm or deployed. Every slice is on a
development branch of this repository. 0.1.0 is a release candidate awaiting approval to publish.

| Slice | What | Branch / commit | State |
|---|---|---|---|
| 0–1 | Assessment; resource ledger | `ea98362` | implemented, tested |
| 2 | Discovery pipeline, safe retrieval, protocol adapters | `536c22b` | implemented, tested |
| 3 | Standalone product: REST/AppPort API, keys, worker, browser, CLI, UI | `b655dbb`, `a5d1494` | implemented, tested |
| 4 | Provider-neutral web search (Brave adapter, operator-licensed) | `770232a`, `c57ff3e` | implemented, tested; live provider runs need an operator key |
| 5 / 5.5 | Capability discovery, AppPort adoption; AuthBoundry correction | `2d34f55`, `f4a7af2`, `5b0b72a` | implemented, tested; AuthBoundry conformance opt-in |
| 6 | Universal capability discovery (AppPort, A2A, MCP, OpenAPI) | `6572b16` | implemented, tested |
| 7 | Publisher onboarding, ownership, registration | `3e80d45`, `1947eb9` | implemented, tested |
| 8 | Independent verification and ecosystem intelligence | branch `claude/slice-8-verification` | implemented, tested; see [report](docs/architecture/0009-slice-8-verification.md) |
| 9 | Federated search network; identity bound to retrieval authority | branch `claude/slice-9-federation` (on top of Slice 8) | implemented, tested; see [report](docs/architecture/0010-slice-9-federation.md) |
| 10 | Federation identity, signed provenance, trust continuity; one publication identity boundary | branch `claude/slice-10-federation-identity` (on top of Slice 9) | implemented, tested; see [report](docs/architecture/0011-slice-10-federation-identity.md) |
| RH | Release hardening for 0.1.0: process-safe key custody, security-audit fixes, startup validation, storage integrity, contract snapshot, operations tests, upgrade proofs, packaging and publish tooling | branch `claude/release-hardening` (on top of Slice 10) | release candidate, **not published**; see [report](docs/architecture/0012-release-hardening.md) |

## Slice 10 at a glance

| Area | State |
|---|---|
| Persistent Ed25519 signing identity: signed, sequenced identity document; key custody file (0600, locked, atomic); fails closed without its key | implemented, tested |
| Signed records (protocol v2; RFC 8785, domain-separated, per record); version negotiation; explicit legacy policy; downgrade refusal | implemented, tested |
| Receiver pipeline: network → trust → key → verify → schema → revision/replay → policy → evidence → local verification; rejected records kept for review | implemented, tested |
| Key operations: rotate (linked), retire, compromise (unlinked successor), lost-key recovery; historical verification | implemented, tested |
| Peer trust lifecycle: fingerprint pinning or approval, key-change detection, suspend/resume/revoke, peer-key compromise, remove and re-add without duplication | implemented, tested |
| Rotation during a sync (found by the benchmark, fixed) | implemented, tested |
| Signature evidence in the existing verification ledger (`provenance`, unlabelled, no ranking); read-time classification in search | implemented, tested |
| One publication identity boundary in the ledger (origin proofs) for REST, AppPort, CLI, library, crawl, federation | implemented, tested (equivalence test) |
| CLI, REST, AppPort, `/ui/federation`, search result signature state | implemented; CLI and REST tested; UI checked once in a real browser against two installations (scratch script, no automated UI test) |
| Two installations end to end (A a separate process; in-path relay that alters and impersonates; rotation; compromise; re-add) | implemented, tested |
| Multi-hop provenance, key transparency, hardware key storage | not built (Slice 11 / non-goals) |

## Slice 9 at a glance

| Area | State |
|---|---|
| Identity bound to retrieval authority (fixes cross-origin attachment found in Slice 8) | implemented, tested; attack tests fail on Slice 8, pass now |
| Network identity, read-only export feed (`appport-search-federation` v1) with epoch-bound cursors | implemented, tested |
| Peers: pinned identity, env-var credentials, policy, pull sync on the existing worker, backoff, history | implemented, tested |
| Imports as separate resources under the peer's authority; remote evidence as labelled claims | implemented, tested |
| Independent local verification of imports; declared-consistency; `same-contract` association | implemented, tested |
| Search results and capability detail: origin, publisher, first network, introducing peer, both verification views | implemented, tested |
| CLI, REST, AppPort operations, `/ui/federation` page | implemented, tested (CLI through the real binary; UI in a real browser) |
| Two separate installations end to end (A as its own process) | implemented, tested |
| Signed records, transitive federation, push/gossip, re-adding a removed peer | not built in Slice 9 (see [ADR 0008](docs/adr/0008-federation-trust-and-provenance.md)); signed records and re-adding are Slice 10 |
| Federation between installations on the public internet | not run (not authorized) |

Federation guide: [docs/guides/federation.md](docs/guides/federation.md). Protocol:
[docs/federation/protocol.md](docs/federation/protocol.md). Security invariants:
[docs/federation/security.md](docs/federation/security.md).

## Slice 8 at a glance

| Area | State |
|---|---|
| Verification records in the existing ledger (5 outcomes, derived expiry, contract, failure, references) | implemented, tested |
| A2A card / OpenAPI document / AppPort description checks | implemented, tested against loopback fixtures from the specs' samples |
| MCP tool lists, card signatures, extended cards, remote `$ref` | **not checked**; reported as such (MCP requests are recorded `unverifiable`) |
| Scheduling, backoff, budgets, manual requests | implemented, tested |
| Scheduler cost (watermark + `inFlight` index) | implemented, measured |
| Contract change detection and history | implemented, tested |
| Associations (same-contract, shares-endpoint) with status and history | implemented, tested |
| Evidence ranking factor with explanations | implemented, tested |
| REST, AppPort, CLI, search UI | implemented, tested (browser test included) |
| Publisher dashboard verification view | not built |
| Live public-internet verification | not run (not authorized) |

Evidence model: [docs/EVIDENCE.md](docs/EVIDENCE.md). Verification guide:
[docs/guides/verification.md](docs/guides/verification.md).
