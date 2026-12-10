# Backup and restore

The data directory is the whole state of a `file`-storage installation:

- `feltdb/`: the ledger, keys, tasks and federation state;
- `federation-keys.json`: private signing keys;
- `secrets.json`: the API-key verifier key;
- `config.json`.

The search index is a projection. It is rebuilt from the ledger if it is missing or stale, and
needs no separate backup.

## Back up (tested)

1. Stop every process that uses the data directory: `start`, `worker` and CLI commands. On
   SIGTERM:
   - the API stops taking requests;
   - the worker lets running jobs finish for up to 20 s;
   - jobs still running after that stay leased and are retried after a restart;
   - the process exits 0.

   If the whole shutdown cannot finish in 30 s, the process exits 1.
2. Copy the whole directory, preserving modes. For example:

   ```bash
   cp -a "$APPPORT_SEARCH_DATA_DIR" "/backups/appport-search-$(date +%F)"
   ```

3. Store the copy as a secret (encrypted, access-controlled). It contains private keys.

An online copy, taken while processes are writing, is **not supported and not tested**. FeltDB
writes its snapshot atomically, but a copy can still pair a snapshot with a journal from a
different moment. For `remote` storage, use the FeltDB server's own backup facility, and copy the
key file and `secrets.json` separately.

## Restore (tested)

1. Stop all processes.
2. Replace the data directory with the backup copy (`cp -a`).
3. Start. Check `appport-search federation identity` (same network id and current key) and
   `GET /readyz` (`signing: available`).
4. If this installation federates, run `appport-search federation reset-feed`. Peers' cursors
   point past what the restored state contains. A new feed epoch makes them re-read from the
   start. Re-reads are idempotent by revision.

API keys issued before the backup keep working. Keys issued after it are gone, and must be
issued again.

`packages/search/test/operations.test.ts` checks the identity, the signing key and the API keys
after a restore. It also checks that a restore without the key file keeps the identity, reports
`missing`, and generates no key.

## Damaged storage

Search refuses to open a data directory whose FeltDB snapshot and backup snapshot are both
unreadable, or whose journal has no snapshot. It reports the file and changes nothing.
Recovery:

1. Keep the damaged directory as it is, for diagnosis.
2. Restore the most recent backup as above.
3. Do **not** delete `feltdb/` and start again. That creates a new, empty database with a **new
   network identity**. The existing key file is then refused as `foreign`, and every peer sees a
   stranger.

A crash in the middle of a write leaves at most a torn final journal entry. FeltDB discards it
and keeps everything committed, and Search starts normally. A corrupt record inside the journal
is refused by FeltDB, which modifies nothing. Restore from backup.

## Rollback after an upgrade

Restore the pre-upgrade backup and run the previous version. Anything written after the upgrade
is lost. Running an older version on data written by a newer one ("downgrade in place") is not
supported and not tested. See [upgrade](upgrade.md).
