# Federation: operator guide and peer lifecycle

Two AppPort Search installations, run by different operators, can learn about each other's
published capabilities. Each installation keeps its own publishers, keys, evidence and
decisions. Federation shares **discovery, not authority**:
- nothing a peer sends changes local ownership, writes local evidence, changes
  authorization or makes anything invocable;
- every import is verified locally before it is trusted.

Design: [ADR 0008](../adr/0008-federation-trust-and-provenance.md). Wire contract:
[protocol](../federation/protocol.md).

> **Slice 10.** Peers sign their records, and you trust a peer's keys by fingerprint,
> exchanged out of band. A new peer is not synced until its key is trusted, and unsigned (v1)
> peers are refused unless you opt in. See the [peer trust guide](federation-trust.md),
> which includes migration from Slice 9.

## Concepts

| Term | Meaning |
|---|---|
| Network id | `net_…`. Created once per installation and never changes. It is the identity a peer pins. Show it with `appport-search federation info`. |
| Peer | Another installation you pull from, registered by base URL **and** network id. |
| Federation key | A key the *peer's* operator issues to you: `search.federate` only, public scope. You store it in an environment variable, never in Search. |
| Import | Your record of one remote publication. It is a separate resource, labelled with the originating network and the peer that introduced it. |
| Policy | Per peer: `new` (ignore, review, automatic), `updates` (review, automatic), `visible` (whether imports appear in search) and `require-verification` (only show imports your own check verified). |

## Setting up: A exports, B imports

On **A** (the installation whose publications B wants):

```bash
appport-search federation info
```

```bash
appport-search federation key create --name installation-b
```

Send B's operator the network id and the key over a private channel. The key is shown
once.

On **B**, put the key in the environment of the process that runs the worker:

```bash
export PEER_A_KEY=…   # in B's service environment, not in a file Search reads
```

```bash
appport-search peer add --name "Installation A" --url https://search.a.example --network-id net_… --credential-env PEER_A_KEY
```

The peer is added **disabled**, with the least permissive policy. Inspect it, then enable
it:

```bash
appport-search peer show per_…
```

```bash
appport-search peer enable per_…
```

```bash
appport-search peer sync per_…
```

After that, the worker syncs the peer on its interval (default 15 minutes; set it with
`--interval <minutes>`). The worker is the existing `start` or `worker` process; there is
no extra scheduler.

## Deciding what to show

With the default policy, new publications are held for review:

```bash
appport-search peer imports per_… --status pending-review
```

```bash
appport-search peer review imp_… approve
```

```bash
appport-search peer review imp_… reject --reason "not relevant here"
```

Approved imports are recorded, and your verifier is asked to check their canonical URL
itself. They stay out of search results until you allow it:

```bash
appport-search peer policy per_… --visible true
```

With `require-verification true` (the default), a visible import appears only once your own
check verified it. To trust A's curation enough to skip review of new publications:

```bash
appport-search peer policy per_… --new automatic
```

Updates to imports you already have are still held for review, unless you also set
`--updates automatic`. Lifecycle changes always apply: when A retires or withdraws a
publication, your import is retired too, with A as the recorded actor.

## The same tasks in the browser

Open `/ui/federation` on your installation and paste an operator key. The key stays in the
tab's memory only. The page lists:
- peers, with their state, last attempt and success, and policy (each policy field editable);
- enable/disable, sync now and remove;
- sync history, imports and configuration history;
- records held for review (approve or reject);
- rejected records, with their reasons.

An operator key is accepted from this instance's own page only on the peer and import
routes. Issuing keys, managing publishers and every other admin route still refuse browser
requests.

## REST

All routes take an operator key (`search.admin`).

| | |
|---|---|
| `GET /v1/admin/federation` | This installation's network identity and feed |
| `POST /v1/admin/federation/keys` `{name}` | Issue a federation key for a peer |
| `GET /v1/admin/peers`, `POST /v1/admin/peers` | List peers; add one (`name`, `baseUrl`, `networkId`, `credentialEnv?`, `policy?`, `intervalMinutes?`, `enabled?`) |
| `GET /v1/admin/peers/{id}`, `POST /v1/admin/peers/{id}` | Inspect a peer; update it (`enabled`, `policy`, `baseUrl`, `credentialEnv`, `intervalMinutes`, `name`) |
| `POST /v1/admin/peers/{id}/sync` | Sync now |
| `GET /v1/admin/peers/{id}/syncs` | Sync history |
| `GET /v1/admin/peers/{id}/imports?status=` | That peer's imports |
| `GET /v1/admin/imports?status=` | All imports (e.g. `pending-review`, `rejected`) |
| `POST /v1/admin/imports/{id}/review` `{decision, reason?}` | Approve or reject |
| `POST /v1/admin/peers/{id}/remove` `{reason?}` | Stop federating with a peer |

## What searchers see

- Every result carries `origin: "local" | "federated"`. Filter with `filters.origin` and
  `filters.peers`.
- Federated results add a `federation` block. Capability detail (`/v1/capabilities/{id}`)
  answers, each with its evidence:
  - **who published it**: the originating network's statement, with that network's
    ownership status;
  - **which network first recorded it**, and **which peer introduced it**;
  - **whether it is verified here**: your own check, and whether it matches what the peer
    described;
  - **what the remote network reported**: its own checks, labelled as its claim;
  - **whether the remote is still available**: the peer's state and last successful sync.
- Federation does not affect ranking. An import ranks by your own evidence about it, so an
  unchecked import ranks as unverified.
- **Nothing becomes invocable because a peer listed it.** Searchers use a capability's own
  connect path, with credentials they get from its owner, exactly as for a local result.

## Peer lifecycle

```
added (disabled) ──enable──▶ new ──sync ok──▶ ok ◀───────────────┐
      ▲                        │                                  │ next sync ok
      └─────disable────────────┤                                  │
                               └─sync fails─▶ unavailable | unauthorized | no-credential |
                                              invalid-response | incompatible | identity-mismatch
                                              (backoff 1 min → 6 h; imports unchanged)
any ──remove──▶ removed (kept: configuration, history, imports withheld from search)
```

| Situation | What happens | What you do |
|---|---|---|
| Peer down, 5xx, timeouts | `unavailable`, with backoff. **Imports are not retired**; results show the last successful sync. | Nothing; it recovers on its own. |
| 401/403 | `unauthorized` | Ask the peer's operator for a new key; update the environment variable. |
| Variable missing | `no-credential`. Nothing is sent. | Set it in the worker's environment. |
| Peer answers with another network id | `identity-mismatch`. Nothing is read. | Find out why; a URL is not an identity. |
| Peer upgraded to a version you don't speak | `incompatible` | Upgrade, or wait for the peer to keep serving version 1. |
| Malformed or oversized pages | `invalid-response`. The cursor does not advance. | Report it to the peer's operator. |
| Malformed single record | The record is `rejected` (see `/ui/federation` or `peer imports --status rejected`); the rest of the page applies. | Nothing, or tell the peer. |
| The peer reset its feed (410) | The cursor is reset and the feed re-read; unchanged records are recognised by revision. | Nothing. |
| You restored *your* data from a backup | Your peers' cursors may point past your restored feed. | `appport-search federation reset-feed`. |
| You no longer want the peer | `peer remove`. Its imports are withheld from search; nothing is deleted; it cannot bring them back. | Re-adding the same network is not supported yet. |

## Security checklist

- Give a peer only a federation key (`federation key create`), never an operator or read
  key.
- Keep peer keys in the worker's environment, never on the command line or in `config.json`.
- Register peers with the network id their operator gave you, not one their server reports.
- Keep the default `require-verification true` unless you have a reason to change it.
- Federation pulls only public publications. Organization-scope data is never exported.
- Imports are never re-exported to your own peers: federation is one hop.
