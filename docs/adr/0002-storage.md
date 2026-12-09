# ADR 0002: Storage

Status: accepted (Slice 3). Date: 2026-12-09.

## Context

The ledger (Slice 1) is the authoritative state. Search adds an index, keys, grants, usage records, run ownership, worker heartbeats and rebuild requests. The product must run standalone, with durable state, and as separate API and worker processes. In-memory mode must not pass as durable.

## Decision

- **One store: FeltDB 0.26.0** (`@feltdb/core`, which requires Node 24+), shared by the ledger, AppPort Services (API keys and jobs) and the index. No second database is added.
- Three modes:
  - `file`: `createFeltDB({path, access: "shared"})` in `<dataDir>/feltdb`. Several processes on one host share it. Tested with separate API and worker processes, restarts and concurrent tests.
  - `memory`: for tests and demos. It logs a startup warning that everything is lost on exit. It is never the default.
  - `remote`: `{server: {url, token}}` for a FeltDB server. **Implemented, untested**: no server was available.
- **The index is a projection.** It is built from the ledger's transactional change journal (`changes`) and holds:
  - generations;
  - a format version;
  - a projection cursor;
  - a single-writer lease.

  It can be deleted and rebuilt at any time with identical results; the acceptance test checks this. Retirement, merges and visibility changes reach the index because they are journal entries.
- Secrets are not stored in FeltDB:
  - API-key secrets are stored only as hashes (by Services);
  - the verifier key is kept in `secrets.json` (0600) or in the environment.

## Consequences

- Scaling across hosts depends on remote FeltDB, which is unverified. Today the verified deployment is single-host, with any number of processes.
- Upgrades that change the index format rebuild automatically. Ledger format changes would need a migration; none exist yet.
