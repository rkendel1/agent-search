# Federation protocol: `appport-search-federation`, versions 1 and 2

> **Version 2 (Slice 10)** adds an identity document, per-record signatures and explicit
> version negotiation. It is specified in [signed-records.md](signed-records.md) and
> [identity.md](identity.md). Everything below still holds for version 2, except that a v2
> receiver refuses a v1-only peer unless its operator opts into legacy `quarantine` or
> `permit`. In v2 the revision is the sha256 of the record body without `updatedAt` (and,
> for a tombstone, with it); integrity is the signature.

This is the wire contract between two independently operated AppPort Search installations.
It is read-only discovery and nothing else. A record says what the originating network
recorded and checked. It grants nothing, authorizes nothing and is never evidence for the
receiver. The receiver verifies independently (see [ADR 0008](../adr/0008-federation-trust-and-provenance.md)).

Implementation: `packages/ingest/src/federation.ts`. The serving side is `FederationFeed`
and the receiving side is `FederationService`. REST routes are in `packages/search/src/http.ts`.

## Roles and credentials

- The **serving** installation (the "peer") exports its own public publications.
- The **receiving** installation pulls. Sync is pull-only: there is no push, no callback and
  no gossip.
- The peer's operator issues the receiver a **federation key** (`search.federate`):
  - The key holds that permission only, is limited to public scope, and carries no browser
    origins.
  - The key reads the feed and nothing else. With it, every other route answers 401 or 403.
- The receiver stores only the **name of an environment variable** holding the key. The
  key is sent as `Authorization: Bearer <key>`, and only on same-origin redirects. A
  redirect to another origin fails the request, so the key never reaches another origin.

## Network identity

- Every installation creates a durable network record on first use:
  - `networkId`: `net_` followed by 24 hex characters. It is random and never changes.
  - `name`: from config `networkName` or `APPPORT_SEARCH_NETWORK_NAME`. The name can change.
- A URL is **not** an identity. A receiver registers a peer by its base URL **and** the
  network id that the peer's operator gave out-of-band.
- Before every sync, the receiver reads `GET /v1/federation`. If the peer answers with
  another network id, the sync fails as `identity-mismatch` and no record is read.

## Operations

All operations are `GET`, idempotent, bounded and authenticated with a federation key.

### `GET /v1/federation`: info and compatibility

```json
{
  "protocol": "appport-search-federation",
  "version": 1,
  "versions": [1],
  "network": { "id": "net_…", "name": "Installation A", "createdAt": "…" },
  "epoch": "ep_…",
  "scope": "public",
  "operations": ["info", "changes", "publication"],
  "limits": { "maxPageSize": 100 },
  "publications": 3,
  "note": "Read-only discovery. …"
}
```

A receiver refuses the peer (`incompatible`) unless both hold:
- `protocol` matches;
- `versions` contains a version the receiver supports (version 1).

### `GET /v1/federation/changes?cursor=&limit=`: change feed

- `limit` is 1 to `maxPageSize` (default 50, maximum 100).
- With no `cursor`, the feed is read from the beginning.

```json
{
  "protocol": "appport-search-federation", "version": 1,
  "network": { "id": "net_…", "name": "…" },
  "epoch": "ep_…",
  "records": [ FederationRecord, … ],
  "cursor": "<opaque>",
  "hasMore": false,
  "servedAt": "…"
}
```

**Ordering**
- Records are ordered by `sequence` (`<ISO time>~<publication id>`).
- A publication appears once, at its latest sequence. When its exported view changes, it
  is moved to the end. A view that has not changed is not re-sequenced.

**Settle horizon**
- Only entries at least `settleMs` old are served (default 2 s).
- A writer that committed slightly out of order therefore cannot be skipped by a reader
  whose cursor has already passed it. See limitations.

**Cursor**
- The cursor is opaque base64url of `{v:1, e:<epoch>, s:<last sequence>}`.
- If the feed's epoch changed, the request answers **410** `federation.CURSOR_EXPIRED`. The
  epoch changes when the operator resets the feed, for example after a restore
  (`appport-search federation reset-feed`).
- A cursor that cannot be decoded answers **400** `federation.INVALID_CURSOR`.
- On either answer the receiver drops its cursor and reads from the start. Revisions make
  this safe (see Idempotency).

### `GET /v1/federation/publications/{id}`: one record

- Returns the current record for an exported publication, including a tombstone.
- Answers 404 for anything not exported, so a never-public publication cannot be told apart
  from one that does not exist.

## `FederationRecord`

```json
{
  "kind": "publication",
  "id": "pbl_…",
  "sequence": "2026-12-10T07:09:49.288Z~pbl_…",
  "revision": "sha256:<hex>",
  "lifecycle": "active | suspended | retired | withdrawn",
  "network": { "id": "net_…", "name": "…" },
  "publisher": { "id": "pub_…", "name": "…", "kind": "…",
                 "ownership": { "status": "verified", "method": "http", "checkedAt": "…", "expiresAt": "…" } },
  "resource": { "id": "res_…", "type": "agent", "protocol": "a2a",
                "canonicalUrl": "https://…", "origin": "https://…", "status": "active",
                "claims": { "name": "…", "description": "…", … } },
  "capabilities": [ { "id": "res_…", "type": "capability", "status": "active", "claims": { … } } ],
  "verification": { "protocol": { "outcome": "verified", "checkedAt": "…", "fingerprint": "sha256:…" },
                    "availability": "available", "labels": ["protocol-verified"] },
  "updatedAt": "…", "publishedAt": "…", "withdrawnAt": "…"
}
```

**What is exported**
- Only publications in **public scope** that are or were published.
- Drafts, pending publications and organization-scope publications are never exported. A
  publication that was never public never gets a feed entry.

**`claims`**
- The resource's current displayed claims, bounded to 100 claims, 16 KiB per claim and half
  the record budget in total.
- Internal predicates (`retrieval*`, `http.*`, `federation.*`) are never exported. In
  particular, a receiver's imports are never re-exported.

**`verification`**
- The originating network's own checks. They are informational for the receiver.

**`revision`**
- sha256 of the record body, excluding `sequence`, `revision` and `updatedAt`.
- Equal revisions mean the same content.

**Tombstones**
- A publication that is withdrawn, deleted or no longer public is exported as
  `lifecycle: "withdrawn"`, with only `kind`, `id`, `network`, `updatedAt` and `revision`.

## Receiver obligations (normative)

A conforming receiver:

1. Pins the network id at registration and refuses a peer answering with another one.
2. Validates every record (`checkRecord`). Any of these rejects the record, with a reason:
   - unknown kind;
   - malformed ids or revision;
   - another network's id;
   - a non-http(s) canonical URL, credentials in it, or an origin that does not match it;
   - a record over 256 KiB;
   - more than 100 claims or more than 200 capabilities.

   A page over 2 MiB (retrieval's response ceiling), or a response that is not JSON, fails the
   sync without advancing the cursor. A serving installation therefore bounds each page by bytes
   as well as by count. It stops before the signed records exceed 1 MiB, always serves at least
   one record, and sets `hasMore`. Exported records are trimmed to 256 KiB, so every page stays
   under the receiver's ceiling.
3. Records an import as **its own resource**, identified by `federation-ref:
   <networkId>/<remote resource id>`, under the authority of that network only:
   - it never attaches to, claims or alters a local resource or publisher;
   - it never writes a ledger verification record from remote data.
4. Applies lifecycle (`suspended`, `retired`, `withdrawn`) to the import only, as the
   peer's lifecycle event. It treats an unavailable peer as unavailable, never as a
   retirement.
5. Advances its cursor only after a page is fully processed and recorded. It is idempotent
   by `revision`: a replayed record is `unchanged`.
6. Is bounded:
   - at most `maxPagesPerSync` pages per sync (default 5);
   - at most `maxPeersPerPass` peers per worker pass (default 10);
   - backoff on failure, from 1 minute up to 6 hours.

## Errors

| Status | Code | Meaning |
|---|---|---|
| 401 | `UNAUTHORIZED` | No key, or an unknown key |
| 403 | `FORBIDDEN` | The key lacks `search.federate` |
| 400 | `federation.INVALID_CURSOR` | The cursor cannot be decoded |
| 410 | `federation.CURSOR_EXPIRED` | The feed epoch changed; read again from the start |
| 404 | `NOT_FOUND` | Publication not exported |

## Versioning

- `versions` lists every version a server can speak.
- A new version is added alongside the existing ones. Version 1 stays served until
  operators have moved.
- Fields may be added to records within a version. Receivers ignore unknown fields.
- Removing a field or changing a field's meaning requires a new version.
