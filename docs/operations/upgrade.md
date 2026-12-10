# Upgrading

## Procedure

1. Read [CHANGELOG.md](../../CHANGELOG.md) for the target version: breaking changes, migrations,
   new refusals at startup.
2. **Back up** the data directory offline ([backup and restore](backup-restore.md)).
3. Stop workers, then API processes.
4. Install the new version: `npm install -g @appport/search@<version>`, or update your
   deployment's dependency.
5. Start one process first and watch its log. Startup validation may now refuse a configuration
   that an earlier version accepted silently, such as an unknown `config.json` key or a
   `secrets.json` readable by other users. Fix what it names, then start the rest.
6. Check:
   - `appport-search federation identity`: same network id and current key;
   - `GET /readyz`: storage, index, worker and signing;
   - a search;
   - `appport-search peer list`: sync state.

If the index format changed, a worker rebuilds it automatically, and the old generation serves
until the new one is ready.

## Tested upgrade paths

`node scripts/upgrade-proof.mjs --from <ref>` runs the procedure end to end, and `npm run
release:check` runs it for both paths below:

1. Build the earlier commit.
2. Populate two federated installations with it.
3. Back up, upgrade in place, and check identity, keys, provenance, search, publish and
   continued sync.
4. Roll back by restoring the backup under the earlier build.

| From | Result |
|---|---|
| `b3a0d01` (Slice 10, signed federation) | data served unchanged; same identity and key; the import keeps its signature (`valid-current`); a new publication syncs signed; rollback by restore works |
| `af8d68e` (Slice 9, unsigned federation v1) | data served; the network id is kept and the first signing key is created; existing unsigned imports are **withheld** until the operator approves the peer's key, then re-read signed (`signature-upgrade`); rollback by restore works |

Upgrading from releases before Slice 9 is not tested.

## Migration from unsigned federation (Slice 9)

See [peer trust and migration](../guides/federation-trust.md#migration-from-slice-9-version-1-unsigned).

Peers start out trust-pending with `legacyUnsigned: refuse`. Their unsigned imports are kept but
not shown, until:

- you approve the peer's fingerprint, confirmed with its operator; or
- you choose `quarantine` (each record is held for review) or `permit` for a peer that is still
  on version 1.

## Rollback

Supported rollback: stop, restore the pre-upgrade backup, run the earlier version. Data written
after the upgrade is lost. Running an earlier version on data written by a later one is not
supported and not tested.
