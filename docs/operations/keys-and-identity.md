# Network identity and signing keys: topologies, backup and recovery

An installation's federation **network identity** is the id `net_…`, its identity document and
the key history. It lives in the database. The **private signing keys** live in key custody, a
file by default: `<dataDir>/federation-keys.json`, or `APPPORT_SEARCH_FEDERATION_KEY_FILE`.

There is exactly one authority for each:

- **The database decides which key is current.** The identity document is written with a
  version check, so two processes cannot both install a different key. A process that loses the
  creation race discards its unpublished key.
- **Custody holds private keys and is bound to one network.** The file records the `networkId`
  it belongs to. A file bound to another network is refused (`foreign`) and never used or
  overwritten.
- **Nothing regenerates silently.** A missing, mismatched, unreadable or exposed key never
  causes a new key or a new identity. The only operations that install a key are explicit
  operator commands: `federation key rotate`, `compromise` and `recover`, recorded in key history.

Filesystem permissions (0600) keep other local users from reading the key. They are not
encryption, and they do not protect against a compromised host or a root user.

## States

`federation identity` and `GET /readyz` (`checks.signing`) report one of these states:

| State | Meaning | `start` / `worker` | What to do |
|---|---|---|---|
| `available` | custody holds the current key | runs | — |
| `not-created` | no identity yet: created on first federation use | runs | — |
| `missing` | custody is readable and bound to this network but lacks the current key | runs and warns. Readiness reports it; signed federation answers 503 `federation.SIGNING_KEY_MISSING`. | Point `APPPORT_SEARCH_FEDERATION_KEY_FILE` at the file the other processes use, or restore it from backup. Only if the key is truly lost: `federation key recover --confirm` (every peer must then approve the new fingerprint). |
| `mismatch` | custody holds a *different* key under the current kid | **refuses to start** | Restore the matching key file. Never edit it by hand. |
| `foreign` | the key file belongs to another network | **refuses to start** | You are pointing at another installation's file, or restored the wrong backup. Fix the path. |
| `unavailable` | the key file is unreadable, corrupt, not a regular file, or readable by others | **refuses to start** | Follow the message (`chmod 600 …`, or restore). |

Tests: `packages/ingest/test/key-custody.test.ts` and
`packages/search/test/shared-identity.test.ts`. The second starts real processes against one
database.

## Topologies

| Topology | How keys are shared | Status |
|---|---|---|
| **Single process** (`start`) | `<dataDir>/federation-keys.json` | tested |
| **API and worker on one host, one data directory** (`start --no-worker` + `worker`) | both read the same default file. Rotation by one process is visible to the other at its next signature. | tested: concurrent start, both observe one identity, rotation seen by every process |
| **Several hosts, one remote FeltDB** | every host must point `APPPORT_SEARCH_FEDERATION_KEY_FILE` at the **same key material**: a shared read-write volume, or a copy distributed by your configuration management. A host without the current key reports `missing` and does not sign. It does not invent a key. After a rotation, distribute the updated file before the old key is needed again. | the custody rules are tested with separate files on one database. **Remote FeltDB storage itself is untested.** |
| **Independent installations** | each has its own data directory, network id and keys. They federate as peers, each pinning the other's fingerprint. | tested (two-installation e2e) |
| **A copy of an installation** (cloned data directory) | **do not run a clone alongside the original.** Both would claim the same network id and sign with the same key. To make a second installation, `init` a new data directory. | refused only when the key file is foreign; an identical clone cannot be detected by itself. This is documented, not prevented. |

## Backup

Back up the whole data directory, offline (processes stopped). That covers:

- `feltdb/` (ledger, identity document, keys' public halves and history);
- `federation-keys.json` (private keys);
- `secrets.json` (API-key verifier key);
- `config.json`.

The key file and `secrets.json` are secrets. Store the backup accordingly: encrypted at rest,
access-controlled. A backup without `federation-keys.json` restores the identity but cannot sign
(`missing`). That is recoverable only through `federation key recover`, which every peer must
then re-approve.

## Disaster recovery

| Situation | Action | Effect on peers |
|---|---|---|
| Host lost, backup available | restore the data directory, start, then `federation reset-feed` | peers re-read the feed. Same identity and key, so no re-approval. |
| Key file lost, database intact, no backup of the key | `federation key recover --confirm --reason …` | new **unlinked** key: every peer must approve the new fingerprint out of band. Records stay valid historically. |
| Key exposed or stolen | `federation key compromise --kid <kid> --confirm` | peers record the compromise. Records signed by that key after the given time are refused. The replacement needs out-of-band approval. |
| Planned rotation | `federation key rotate` | linked from the old key. Peers approve, or accept automatically if their policy says so. |
| Database lost, key file intact | restore the database from backup. **Do not `init` a new one**: a new database means a new network id, and the old key file is then `foreign`. | — |

Procedures and tests: [backup and restore](backup-restore.md), and
`packages/search/test/operations.test.ts`.
