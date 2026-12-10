# ADR 0007: Independent verification is evidence in the existing ledger, decided by Search, never written by publishers

Status: accepted (Slice 8, branch `claude/slice-8-verification`; not merged)

## Context

Since Slice 7, Search knows who registered a resource and whether they proved ownership of
its origin. That still does not tell a user whether the published description is real,
current or consistent. Search needs evidence it gathers itself, kept apart from ownership,
publication lifecycle, descriptions, grants and execution. It must not become a second
ledger, a second scheduler, an execution path or an authority.

## Decision

1. **One ledger.** Verification results are the ledger's existing append-only
   `verifications` records (dimension `protocol`). Slice 8 extends them with:
   - outcomes `inconclusive` and `unavailable`;
   - `protocol`, `startedAt`, `correlationId`;
   - `contract {fingerprint, version, protocolVersion, complete, items}`;
   - `failure {category, detail ≤ 2000}`;
   - `references {observations, content, run, task, verifications}`.

   `expired` is derived from `expiresAt` and is never stored. Only `verified` may carry an
   expiry. There is no `verified: true` flag anywhere.
2. **Checks reuse discovery.** A check is one bounded `DiscoveryService` run (GET-only
   Retriever, robots.txt, destination policy, AppPort Services jobs with retry and
   dead-letter). `VerificationService` only *decides* from the run's task outcome and the
   ledger. When a publication's own refresh or publish run settles, that run is evaluated,
   so a published document is not fetched twice.
3. **The verdict is Search's.** Publishers may *request* a check of their own registered
   resources: rate-limited, and carrying no evidence. They cannot write, edit, suppress or
   remove a record. Operators may request any check they can see. No API writes evidence.
4. **Honest coverage.** A2A, OpenAPI and AppPort descriptions are checked. MCP tool lists
   need a JSON-RPC POST session, so Search records them as `unverifiable` instead of opening
   sessions. Card signatures, extended cards and remote `$ref` are reported as not checked.
5. **Temporary failure is not withdrawal.** `unavailable` and `failed` back off and lower
   ranking, but never retire, delete or hide anything. Withdrawal stays a publisher or
   operator act.
6. **Relationships are associations, not merges.** `same-contract` (identical fingerprint)
   and `shares-endpoint` (same endpoint URL) are recorded per scope, with evidence, first
   and last observed times, status (current, superseded, disputed) and history.
7. **Ranking uses evidence, never ownership.** A bounded factor `clamp[0.6, 1.1]` from
   documented signals, explained on every result. Ownership, registration, duplicate
   candidates and model output have no weight.
8. **Scheduling uses the existing durable work, made cheap.** An earliest-due watermark
   (one ledger record per schedule kind) plus a hash-indexed `inFlight` field replace the
   per-pass full scan, both for publication refresh and for verification. Services' `runAt`
   was not used, because its due listing reads a tenant's whole job history. FeltDB sorted
   indexes were measured not to serve range queries.

## Consequences

- Every surface separates four facts: publisher assertion, ownership, independent
  verification, and authorization (never Search's).
- MCP remains publisher-asserted until a safe, credential-free inspection path exists.
- Contract fingerprints are location-independent, so mirrors of the same contract associate.
- A cross-origin redirect of a verified descriptor fails verification. Discovery itself
  still follows cross-origin redirects for documents; this is recorded as a known
  limitation in `docs/architecture/0009-slice-8-verification.md`.
