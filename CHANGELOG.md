# Changelog

All notable changes to the `@appport/search*` packages. The seven packages share one version.
Policy: [docs/operations/compatibility.md](docs/operations/compatibility.md).

## 0.1.0 — unreleased (release candidate)

The first published version. Earlier builds existed only as development branches (Slices 0–10).
The changes below are relative to the last of them (Slice 10, `b3a0d01`), so that operators of
those builds can upgrade. Upgrade proofs from `b3a0d01` and from `af8d68e` (Slice 9) are part of
the release gate.

### What 0.1.0 contains

A self-hosted search service, `@appport/search`, with:

- REST and AppPort APIs;
- API keys and grants;
- a durable worker, a CLI, a TypeScript client and a drop-in UI;
- an evidence-backed resource ledger;
- bounded, SSRF-safe retrieval;
- an optional isolated Chromium;
- capability discovery across AppPort, A2A, MCP and OpenAPI;
- publisher onboarding with ownership proven by HTTPS file or DNS TXT record;
- independent verification;
- opt-in general web search through the operator's own Brave subscription;
- signed federation between installations, with explicit, operator-approved peer trust.

Libraries (experimental while 0.x): `@appport/search-core`, `-retrieval`, `-web`, `-index`,
`-browser`, `-ingest`.

### Breaking (for operators of development builds)

- **Startup validation.** `config.json` is validated: types, ranges, unknown keys and secrets.
  A configuration that earlier builds accepted silently may now be refused with a message
  naming the setting. These are also refused:
  - a `secrets.json` readable by other users, unreadable or corrupt (it is never regenerated);
  - dev loopback ports on a non-loopback host;
  - browser interaction with the browser off;
  - a federation key file with memory storage;
  - a plain-http provider endpoint that is not loopback;
  - a separate `worker` on memory storage.

  See [configuration](docs/operations/configuration.md).
- **`legacyUnsigned: quarantine` now holds every unsigned record for review.** Before, it
  applied records under an automatic policy, contrary to its documentation.
- **Re-adding a removed peer is refused when the fingerprint given belongs to a key this
  installation no longer trusts** (retired, revoked, lost or compromised). Before, that key was
  trusted again. Re-add without a fingerprint, then approve the key the peer presents now.
- **Key custody is bound to its network.** A key file records the network it belongs to. A file
  from another network is refused (`federation.KEY_CUSTODY_FOREIGN`). A key file with the wrong
  key is refused (`federation.KEY_MISMATCH`), and so is one readable by others or not a regular
  file. `start` and `worker` refuse to run in those states. Existing key files are bound on first
  use.

### Security fixes

From the release security audit; each has a regression test that fails on the earlier code.

- A peer could retract the receiver's own `federation.provenance` / `publisher` /
  `remoteVerification` statements by sending, then dropping, keys with those names. Imports then
  read as local resources.
- A replayed, validly signed record older than an applied withdrawal resurrected the
  publication. It is now rejected as `replayed-or-stale`.
- A peer whose key was trusted, but from which no signed record had yet been applied, could be
  downgraded to the unsigned protocol.
- Quarantine had no effect (see Breaking).
- Re-adding a peer re-trusted a compromised key (see Breaking).
- A concurrent rename, epoch reset or dirty marker could overwrite the network record and revert
  a key rotation or compromise. All network-record writes are now conditional.
- The public federation info endpoint revealed the key file path and configuration hints when
  signing was unavailable.
- The operator-page marker, which lets an operator key be used from `/ui/federation`, could be
  set by a client on the AppPort binding. It is now a per-process server token.

### Fixed

- **A peer could stop syncing for good on large records.** Feed pages were bounded by record
  count only. 50 records of up to 256 KiB could exceed the receiver's 2 MiB response ceiling, and
  the sync then failed on the same page every time. Pages are now also bounded by bytes (1 MiB of
  signed records, at least one record per page). The documented page ceiling is corrected from
  8 MiB to the effective 2 MiB.
- **Peer sync history showed the oldest syncs once a peer had more than 2 000.** The history read
  a bounded number of records in insertion order and sorted them afterwards. At the default
  15-minute interval, after about three weeks `peer syncs` and the operator page stopped showing
  recent syncs. History is now read newest first by the database.
- **Operational history grew without bound.** Every API request writes a usage event (about 3 KB
  of store per request, measured), and every sync writes a sync record. Nothing removed them, and
  file storage is loaded into memory. They are now kept for `limits.historyRetentionDays` (default
  7, range 1–3650). The worker deletes older ones every 5 minutes, at most 10 000 of each kind
  per pass. Hourly budgets read only the last hour and are unaffected. Evidence is not pruned:
  verification, provenance, imports and audit records.

### Added

- Process-safe signing identity across processes sharing one database:
  - one authoritative key per network, never silently regenerated;
  - `signing` readiness check;
  - `APPPORT_SEARCH_FEDERATION_KEY_FILE`;
  - actionable states `missing`, `mismatch`, `foreign`, `unavailable`.
  - Docs: [keys and identity](docs/operations/keys-and-identity.md).
- File-storage integrity preflight. A data directory whose FeltDB snapshot and backup are both
  unreadable, or whose journal has no snapshot, is refused instead of being opened empty. FeltDB
  0.26.0 would discard the journal and Search would get a new network identity.
- Graceful shutdown is bounded: 30 s, exit 1 if exceeded.
- `appport-search help` and `version`, which work before `init`.
- Release tooling:
  - `npm run release:check`: every release gate, nonzero on any failure or skip;
  - `npm run pack:smoke`;
  - `scripts/upgrade-proof.mjs`;
  - `npm run publish:packages`: token from `NPM_TOKEN` or `.env.local`, never written to disk
    or logged;
  - a manual GitHub publish workflow.
- Tests:
  - public-surface contract snapshot and federation wire-format test vectors;
  - config validation;
  - operations (shutdown with work in flight, damaged storage, unreachable remote storage,
    backup and restore);
  - shared-database identity, with real processes;
  - a Chromium journey through the federation operator page.
- Docs (`docs/operations/`): configuration, keys and identity, backup and restore, upgrade,
  compatibility, release checklist. Also `SECURITY.md`.
- Package metadata (repository, license, `publishConfig`), a `LICENSE` (Apache-2.0) and a
  README in every package.
