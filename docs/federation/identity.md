# Network identity, signing keys and key lifecycle

Slice 10. Implementation: `packages/ingest/src/identity.ts` (cryptography, identity document,
key custody) and `FederationFeed` in `packages/ingest/src/federation.ts` (key operations).
Receiving side: [peer trust guide](../guides/federation-trust.md). Wire format:
[signed records](signed-records.md).

## What a network identity is

- A **network id** (`net_` + 24 hex) is created once per installation and never changes.
  It was already the pinned identity in Slice 9.
- Slice 10 binds the id to **public signing keys** through a signed **identity document**.
  Other installations recognise a network by the keys their operator approved, not by its
  URL and not by its name.
- The identity says *which installation sent a record*. It says nothing about the publisher
  of a record, the record's truth, or whether anything is safe to use.

## Cryptography

| Item | Choice |
|---|---|
| Algorithm | Ed25519, `node:crypto` (no new crypto dependency) |
| Canonical form | RFC 8785 JSON Canonicalization (`canonicalize` from `@appport/protocol`), applied after a JSON round trip; bytes are UTF-8 |
| Domain separation | every signature covers `domain + canonical JSON`; domains are `appport-search-federation/record/v1\n`, `…/identity/v1\n`, `…/rotation/v1\n`, so a signature of one kind can never be replayed as another |
| Key id (`kid`) | `ed25519:` + first 16 hex of sha256(raw 32-byte public key) |
| Fingerprint | `sha256:` + full hex of sha256(raw public key). This is what operators compare out of band. |
| Public key encoding | raw 32 bytes, base64url (JWK `x`) |
| Signature encoding | 64 bytes, base64url |

`kid` and fingerprint are derived from the key: a document whose `kid` or fingerprint does
not match its public key is refused.

## The identity document (version 1)

Served at `GET /v1/federation/identity` (federation key required) and embedded in
`GET /v1/federation` as `identity`.

```json
{
  "type": "appport-search-network-identity",
  "v": 1,
  "networkId": "net_…",
  "name": "Installation A",
  "seq": 3,
  "issuedAt": "2026-12-10T12:00:00.000Z",
  "algorithms": ["Ed25519"],
  "currentKid": "ed25519:…",
  "keys": [
    { "kid": "ed25519:aaa…", "alg": "Ed25519", "publicKey": "…", "fingerprint": "sha256:…",
      "status": "retired", "activatedAt": "…", "retiredAt": "…" },
    { "kid": "ed25519:bbb…", "alg": "Ed25519", "publicKey": "…", "fingerprint": "sha256:…",
      "status": "active", "activatedAt": "…",
      "link": { "from": "ed25519:aaa…", "at": "…", "sig": "…" } }
  ],
  "proof": { "kid": "ed25519:bbb…", "alg": "Ed25519", "sig": "…" }
}
```

A receiver accepts the document as well formed only if all of these hold (`checkIdentityDocument`):

- `type`, `v` and `networkId` match;
- `seq` is a positive integer;
- there are at most 50 keys;
- every `kid` and fingerprint is derived from its public key;
- `currentKid` names an `active` key;
- `proof.kid` equals `currentKid`, and the signature verifies over the document without `proof.sig`.

A well-formed document is *not* trusted. Whether it is trusted is the receiver's decision
(see the peer trust guide).

- `seq` increases with every change. A receiver refuses a document older than one it
  already accepted (`identity-stale`), so an old document cannot be replayed.
- `status` is one of `active`, `retired`, `lost` or `compromised`.
- `link` is the predecessor's signature over
  `{type:"appport-search-key-rotation", networkId, from, to, publicKey, at}`. Only a planned
  rotation has one.

## Key custody (where the private key lives)

- The private key is **not** a publication record and is **not** stored in the ledger. The
  ledger holds only the public identity document and the key event history
  (`federation_network.identity`, `keyEvents`).
- **Disk storage** uses `FileKeyCustody` at `<dataDir>/federation-keys.json`:
  - JSON with one PKCS#8 PEM per kid;
  - file mode `0600`;
  - written to a temporary file and then renamed;
  - serialised across processes by a lock file (`federation-keys.json.lock`, considered
    stale after 30 s), because the API server, the worker and CLI commands open the same
    data directory.
  - It lives beside `secrets.json`, the existing secret facility of the data directory, and
    is treated the same way: back it up with the data directory and never commit it.
- **Memory storage** uses `MemoryKeyCustody`. The key is lost when the process exits, as
  with every other memory-mode secret.
- **Remote storage** (FeltDB server) still keeps the key file in the local data directory.
  Every process that serves the feed needs the same key file. A process without it fails
  closed (see below).
- No REST route, AppPort capability, CLI command, UI page or federation response returns
  private key material. Tests assert this (custody test 13 in
  `ingest/test/federation-signing.test.ts`; e2e 1-2 in
  `search/test/federation-identity.test.ts`).

## Restart and failure behaviour

- The first key is created on first use (the first `identity()` call): custody first, then
  the identity document, written only if no other process wrote one meanwhile (conditional
  on the stored version). Concurrent first use yields one identity; the losing process's
  orphan key is never published (custody test).
- After a restart, the same key signs (custody test "restart").
- If custody does not hold the current key, the feed **does not** create a new one:
  - `GET /v1/federation` reports `signing.state: "unavailable"`;
  - `changes` and `publication` answer `503 federation.SIGNING_KEY_MISSING`;
  - receivers stop with `signing-unavailable`.
  - Nothing is served unsigned, and no new identity appears silently.

## Key operations (serving side)

| Operation | CLI | REST (operator key) | Result |
|---|---|---|---|
| Inspect | `federation identity [--json]` | `GET /v1/admin/federation/signing` | identity document, whether custody holds the current key, held kids, key events. No private material. |
| Planned rotation | `federation key rotate` | `POST /v1/admin/federation/signing/rotate {confirm:true}` | New key, linked from the current key's signature; the old key becomes `retired` at once. Its past signatures stay valid at receivers. |
| Retire | `federation key retire --kid K` | `POST …/signing/retire {kid}` | Marks a non-current active key retired. |
| Emergency compromise | `federation key compromise --kid K --confirm [--reason]` | `POST …/signing/compromise {kid, confirm:true}` | Marks K `compromised` with `compromisedAt`. If K is current, a new key is created **without a link**: a compromised key must not introduce its own successor. Every peer must approve the new fingerprint out of band. |
| Lost-key recovery | `federation key recover --confirm [--reason]` | `POST …/signing/recover {confirm:true}` | Only when custody no longer holds the current key; refused while it is held. The old key becomes `lost` and a new **unlinked** key is issued. Peers re-approve out of band. |

Every operation:

- appends a key event (`at`, `by`, `action`, `kid`, `detail`);
- increments `seq`;
- never rewrites or deletes an earlier key, link or signature;
- needs the operator key (`search.admin`) or local CLI access to the data directory. There
  is no new permission model.

## Lost key versus compromised key

- **Lost** (the disk died, no copy): nobody can sign as you, but you cannot either.
  - Run `federation key recover --confirm`.
  - Give every peer the new fingerprint over a channel they trust.
  - Records already imported elsewhere stay valid as history (`valid-historical`).
- **Compromised** (someone else may hold it): run `federation key compromise --kid <kid> --confirm`.
  - Tell every peer's operator out of band.
  - They can declare the key compromised on their side at once
    (`peer trust <id> compromise --kid <kid> [--since <time>]`), before they see your new document.
  - Records signed by that key are withheld at those peers until your feed re-sends them
    under the approved new key. Approving an unlinked key resets their cursor, so this
    happens on the next sync.
- **Restore from backup**: restore `federation-keys.json` with the data directory. If the
  backup's identity document is older than one peers already accepted, they answer
  `identity-stale` until your installation serves a current one. Never edit the file by
  hand to change keys: use the operations above.

## First-time trust

Fetching a key from an endpoint never trusts it:

1. Installation A's operator reads the fingerprint (`federation info`, `federation identity`)
   and gives it to B's operator over a channel they already trust.
2. B registers A:
   - either with `--fingerprint` (the first matching key is trusted, `operator-pinned`);
   - or without it, in which case the first sync stops at `trust-pending` and shows the
     presented key as a candidate.
3. B's operator compares the fingerprint and runs `peer trust <id> approve --fingerprint …`.
   A wrong fingerprint is refused and trusts nothing.

Approving a key does not approve its records. Policy, review and local verification still apply.
