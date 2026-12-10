# Publishing: CLI and REST reference

All publisher operations are AppPort capabilities of the Search application
(`/.well-known/appport`) with a REST route each. They need a publisher key (`search.read` +
`search.publish`, issued for one publisher) as `Authorization: Bearer <key>`. Operator
operations need `search.admin`.

Errors are `{ "error": { "code", "message", "details"? } }` with these statuses: 400
`INVALID_INPUT`, 401 `UNAUTHORIZED`, 403 `FORBIDDEN` (including "ownership not verified"), 404
`NOT_FOUND` (including another publisher's publication: ids are never confirmed), 409
`CONFLICT` (the record changed concurrently: read and retry), 422 `search.CHALLENGE_FAILED`
(expired or exhausted challenge), 429 `RATE_LIMITED` (with `retry-after`).

## CLI

Operator (on the data directory; no key):

| Command | Does |
|---|---|
| `appport-search publisher create --name <n> [--kind individual\|organization] [--org <id>] [--scope public\|org:<id>] [--contact <c>] [--json]` | Create a publisher and its first key (secret printed once). `--scope` is where the publisher's identity is visible. |
| `appport-search publisher list [--json]` | Publishers and their publications. |
| `appport-search publication suspend\|unsuspend\|revoke-ownership <publication-id> --reason <text>` | Operator actions, audited. |

Publisher (against a running service; `APPPORT_SEARCH_API_KEY` = a publisher key; base URL
from `--url`, `APPPORT_SEARCH_URL`, or the local config):

| Command | Does |
|---|---|
| `appport-search publish <url> [--protocol p] [--document f] [--tools f] [--scope s] [--method http\|dns] [--wait s]` | Create or continue the publication, preview it, request or reuse a challenge, verify, publish. Exit 0 published, 3 waiting for you (challenge instructions printed), 2 error, 1 usage. |
| `appport-search publish status [<id>] [--json]` | All publications, or one in detail. |
| `appport-search publish update <id> --document <f>` / `--tools <f>` | Replace the submitted document or MCP tool list. |
| `appport-search publish refresh\|retire\|reactivate <id> [--reason <text>]` | Lifecycle. |
| `appport-search publish history <id>` | Audit, challenges (no tokens), refresh runs, registration and lifecycle history, observations, ownership evidence. |
| `appport-search publish keys` · `keys rotate <key-id>` · `keys revoke <key-id>` | This publisher's keys. |

## REST

| Method and path | Capability | Body / result |
|---|---|---|
| `GET /v1/publisher` | `search.publisher.get` | Publisher, allowed scopes, keys (no secrets), recent audit. |
| `POST /v1/publisher/keys` | `search.publisher.keys.create` | `{name}` → `{secret, key}` |
| `POST /v1/publisher/keys/{id}/rotate` | `search.publisher.keys.rotate` | → `{secret, key, replaced}` |
| `POST /v1/publisher/keys/{id}/revoke` | `search.publisher.keys.revoke` | → `{key}` |
| `POST /v1/publications` | `search.publication.create` | `{protocol, url, document?, tools?, scope?, endpoints?, refreshIntervalHours?}` → `{publication, existing}`. Idempotent per publisher, URL and scope. |
| `GET /v1/publications` | `search.publication.list` | `{publications}` |
| `GET /v1/publications/{id}` | `search.publication.get` | A publication view (below). |
| `GET /v1/publications/{id}/preview` | `search.publication.preview` | `{source, resources, capabilities, findings, complete}`; writes nothing. |
| `POST /v1/publications/{id}/document` | `search.publication.document` | `{document, kind?: "primary"\|"tools"}` → `{publication, recorded?}` |
| `POST /v1/publications/{id}/challenges` | `search.publication.challenge` | `{method: "http"\|"dns"}` → `{id, method, expiresAt, instructions}` |
| `POST /v1/publications/{id}/challenges/{cid}/verify` | `search.publication.verify` | → `{outcome: "verified"\|"failed", reason?, evidence, publication}` |
| `POST /v1/publications/{id}/publish` | `search.publication.publish` | → publication view (`refresh.inProgress` while a URL is being read) |
| `POST /v1/publications/{id}/refresh` | `search.publication.refresh` | URL publications; at most every 10 minutes. |
| `POST /v1/publications/{id}/retire` | `search.publication.retire` | `{reason?}` |
| `POST /v1/publications/{id}/reactivate` | `search.publication.reactivate` | `{reason?}`; needs current ownership. |
| `POST /v1/publications/{id}/visibility` | `search.publication.visibility` | `{scope}` → the publication in the new scope |
| `POST /v1/publications/{id}/transfer` | `search.publication.transfer` | `{toPublisherId}` |
| `POST /v1/publications/{id}/accept` | `search.publication.accept` | the recipient accepts; then challenge + verify completes it |
| `GET /v1/publications/{id}/history` | `search.publication.history` | `{audit, challenges, refreshes, ledger?}` |
| `POST /v1/admin/publishers` | `search.admin.publishers.create` | `{name, kind?, organizationId?, visibility?, contact?}` → `{publisher, scopes, secret, key}` |
| `GET /v1/admin/publications` | `search.admin.publishers.list` | every publication (bounded) |
| `POST /v1/admin/publications/{id}` | `search.admin.publication` | `{action: suspend\|unsuspend\|revoke-ownership\|transfer, reason, toPublisherId?}` |

Request bodies for `create` and `document` may be up to 1.2 MB over REST (documents are
limited to 1 MiB); everything else keeps the general body limit (64 KiB by default), which
also applies to the AppPort HTTP binding.

### Publication view

```json
{
  "id": "pbl_…", "publisherId": "pub_…", "protocol": "a2a",
  "canonicalUrl": "https://agents.example.com/.well-known/agent-card.json", "origin": "https://agents.example.com",
  "scope": "public", "source": { "type": "url", "adapter": "a2a-agent-card" },
  "state": "published",
  "resource": { "id": "res_…", "type": "agent", "status": "active", "name": "…", "labels": ["ownership-verified", "…"] },
  "capabilities": [{ "id": "res_…", "name": "Plan a delivery", "status": "active" }],
  "ownership": { "status": "verified", "method": "http", "checkedAt": "…", "expiresAt": "…", "note": "…" },
  "challenges": [],
  "refresh": { "applies": true, "intervalHours": 24, "inProgress": false, "lastRunAt": "…", "lastOutcome": "unchanged", "nextAt": "…", "consecutiveFailures": 0 },
  "lastError": { "at": "…", "code": "RETRIEVAL_FAILED", "message": "server-error: …" },
  "next": ["…"]
}
```

`state` is one of `draft`, `pending-verification`, `published`, `verification-expired`,
`suspended`, `retired`. `next` says what to do now, in words.

### On capability detail

`GET /v1/capabilities/{id}` (any reader key) includes, on each provider a publisher has
registered:

```json
"publisher": {
  "registered": true,
  "identity": { "id": "pub_…", "name": "Acme Corp", "kind": "organization" },
  "registeredAt": "…",
  "ownership": { "target": "publisher:pub_…", "state": "verified", "method": "https-well-known-token", "checkedAt": "…", "expiresAt": "…" },
  "note": "Registration is the publisher's claim … neither grants any authority to use it."
}
```

`ownership.state` is `verified`, `expired`, `failed` (revoked or transferred away) or
`not-checked`. It is read from the ledger at request time; it never changes the capability's
own evidence or its ranking.

## Verification (Slice 8)

| Command / route | What it does |
|---|---|
| `appport-search publish verify <publication-id\|resource-id> [--reason r]` · `POST /v1/resources/{id}/verification` `{reason?}` | Ask Search to check your own registered resource now. `429` within 10 minutes of the previous request; `403` for another publisher's resource. |
| `appport-search publish verification <id> [history\|changes\|availability\|relationships]` · `GET /v1/resources/{id}/verification[/history\|/changes\|/availability]`, `GET /v1/resources/{id}/relationships` | Read verification status, history, contract changes, availability and relationships. |

See the [verification guide](verification.md).
