# Peer trust: operating signed federation

For operators of a receiving installation. Background:
- [identity.md](../federation/identity.md): keys and their lifecycle;
- [signed-records.md](../federation/signed-records.md): the wire format;
- the [federation guide](federation.md): peers, policy and review, from Slice 9.

## Five different things

The CLI, the REST API and `/ui/federation` keep these apart:

| Term | Meaning | Decided by |
|---|---|---|
| **Network identity** | Which installation a record came from: a network id bound to public keys by a signed identity document. | The peer, proven by its keys |
| **Publisher identity** | Who the origin network says published the record. Ownership was proven there; it is reported here, never re-granted. | The origin network (its statement) |
| **Signing key** | The key that signed a record. A valid signature means the network sent exactly these bytes. | Cryptography |
| **Peer trust** | Your decision to accept a peer's keys, made with a fingerprint confirmed out of band. | You |
| **Verification result** | What this installation checked itself (retrieval, protocol, ownership of the canonical URL). | This installation |

A green signature is not "safe". It does not raise ranking, it does not grant a label, and
it does not override policy, review or local verification.

## Trust states

Each peer has a trust state, shown in `peer list`, `peer show`, `GET /v1/admin/peers/{id}`
(`trust`) and on `/ui/federation`.

| State | Meaning | Syncs? |
|---|---|---|
| `pending` | No key trusted yet (registered without a fingerprint, or the presented key did not match the pinned one). | No: `trust-pending` |
| `trusted` | At least one key is trusted and the peer's current key is among them. | Yes |
| `key-change-pending` | The peer presents a key you have not approved: a rotation, a recovery, a replacement after compromise, or an impostor. | No, until you decide |
| `suspended` | You suspended trust, or rejected a presented key. | No: `trust-suspended` |
| `revoked` | You revoked every key. Everything they signed is withheld from search. | No: `trust-revoked` |

## Operations

All of these use the existing operator authority (an operator key with `search.admin`, or
local CLI access to the data directory).

```bash
appport-search peer add --name A --url https://a.example --network-id net_… --fingerprint sha256:… --credential-env PEER_A_KEY
```

```bash
appport-search peer trust <peer-id> approve --fingerprint sha256:…
```

```bash
appport-search peer trust <peer-id> reject [--reason …]
```

```bash
appport-search peer trust <peer-id> suspend [--reason …]
```

```bash
appport-search peer trust <peer-id> resume
```

```bash
appport-search peer trust <peer-id> revoke [--reason …]
```

```bash
appport-search peer trust <peer-id> compromise --kid ed25519:… [--since 2026-12-01T00:00:00Z]
```

```bash
appport-search peer policy <peer-id> --legacy refuse|quarantine|permit --linked-rotations true|false
```

REST: `POST /v1/admin/peers/{id}/trust` with
`{action: approve|reject|suspend|resume|revoke|compromise, fingerprint?, kid?, since?, reason?}`.
The AppPort capability is `search.admin.peers.trust`.

### First trust

- Register with `--fingerprint` if A's operator gave it to you. The first sync trusts the
  matching key (`operator-pinned`).
- Without it, the first sync stops at `pending` and shows the presented key as a
  **candidate**. Confirm its fingerprint with A's operator out of band, then
  `approve --fingerprint`.
- A fingerprint that does not match the candidate is refused and trusts nothing.
- On first trust, the cursor resets, so anything received earlier unsigned is read again, signed.

### Planned rotation

- The peer's new key carries a `link` signed by its previous key. Your sync stops at
  `key-change-pending` with a candidate marked **linked**.
- Approve it after confirming the fingerprint. The old key becomes `retired` here, and
  records it signed stay valid (`valid-historical`).
- With `--linked-rotations true`, a valid link from a key you trust is accepted without you.
  Only a link from a currently trusted key counts. An unlinked key always needs you.

### A key you did not expect (same network id, different key)

- The sync stops at `key-change-pending` with an **unlinked** candidate. The known key is
  not replaced and nothing is read.
- Ask the peer's operator. If they did not rotate, recover or replace the key,
  `reject` it (trust becomes `suspended`) and `resume` once they confirm.

### The peer's key is compromised

- When the peer's operator tells you, run `compromise --kid` at once; do not wait for
  their new identity document.
  - With `--since`, records received from that time on read `signed-after-compromise`.
  - Records received earlier read `key-compromised`. Both are withheld from search;
    nothing is deleted.
- When their unlinked replacement key appears, confirm the fingerprint and approve it. The
  cursor resets.
- Their records arrive again signed by the new key. Each matching revision is restated
  (`signature-upgrade` in the import history) and becomes visible again. The evidence of
  the old signature stays in the ledger.

### Removing and re-adding a peer

- `peer remove` keeps the configuration, trust, history and imports, and withholds the
  imports from search.
- `peer add` with the same network id **re-adds the same record**. Nothing is duplicated,
  and the cursor resets so the feed is re-read and matched by revision.
  - If the fingerprint you give matches a key trusted before, trust continues.
  - Otherwise the old keys are revoked here, and the peer waits for approval
    (`pending` or `key-change-pending`).
- Removal holds are lifted only once trust holds again.

## Why a record is accepted, quarantined or rejected

| Where to look | What it shows |
|---|---|
| `peer imports <id>` and `GET /v1/admin/peers/{id}/imports` | Status; `signature` (kid, fingerprint, receipt time) or `legacy` (unsigned, under which policy); `rejection{code, reason, kid}` plus a bounded copy of the rejected record. |
| `/ui/federation` (Rejected records) | The same, explained. Accepted state is never changed by a rejection. |
| `GET /v1/resources/{id}` (`federation.signature`) | The signature state now, why, the key's status, peer trust, and the signature evidence ids. |

Rejection codes:

- `invalid-signature`: altered, or signed by another key;
- `key-unknown`, `key-retired`, `key-lost`, `key-compromised`, `key-revoked`;
- `unsigned-record`, `malformed`, `unsupported-algorithm`, `not-canonical`;
- `schema`, `revision-mismatch`, `replayed-or-stale`.

## Migration from Slice 9 (version 1, unsigned)

- Existing peers keep their records, history and imports. On upgrade they get:
  - a trust state of `pending` (no key was ever approved);
  - `legacyUnsigned: refuse`;
  - `acceptLinkedRotations: false`.
- **Effect.** Until you act, the peer is not synced.
  - Its existing unsigned imports are withheld from search, because the policy is `refuse`.
  - Nothing is deleted.
- **If the peer upgraded too** (it serves version 2):
  1. Run `peer sync`, then `peer show`.
  2. Confirm the candidate fingerprint with its operator, then `peer trust … approve`.
  3. The cursor resets. Every record is read again, signed, and each existing import is
     upgraded in place (`signature-upgrade`), so they reappear.
- **If the peer is still version 1**, choose explicitly:
  - `--legacy quarantine`: each record is held for your review, marked unsigned;
  - `--legacy permit`: records are applied, marked unsigned. Nothing proves where they came
    from, and the choice is recorded in trust history.
- **Downgrade protection.** Once a peer has served signed records, an unsigned answer is
  refused as a downgrade. Accepting it again needs `permit` set after the downgrade was seen.
- **Local operation is unaffected.** An installation with no peers never signs anything
  until a peer reads its feed. On first use it creates its key in
  `<dataDir>/federation-keys.json`.
- **The publication identity boundary** (also Slice 10) needs a current origin proof for
  every registration.
  - Existing registrations keep working: holding the resource is enough to update it.
  - Proofs are backfilled from verified publication ownership the next time a publication is
    verified, revalidated or published.
  - A publisher registering a *new* resource on an origin needs a current proof (the
    publication challenge, or `requestOriginChallenge` in the library).
