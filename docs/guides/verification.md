# Verification: what Search checks, and what it means

Search reports four facts about a resource separately. None of them implies another.

| Fact | Who establishes it | Where you read it |
|---|---|---|
| **Publisher assertion**: a registered publisher submitted claims (a document) | The publisher | `assurance.publisherAsserted`, `evidence.publisherClaimed` |
| **Ownership**: a publisher proved control of the origin (HTTPS well-known or DNS TXT) | Search, Slice 7 | `providers[].publisher.ownership`, `/v1/publications/{id}` |
| **Independent verification**: Search retrieved the published description itself and it held up | Search's verifier | `/v1/resources/{id}/verification`, `assurance.independentlyVerified` |
| **Authorization to use it**: someone may call the capability | The application, or the authority service it uses (e.g. AuthBoundry) | Never Search |

Verified means Search retrieved the description and it held up when checked. It does not
mean that the capability works, that it is safe, or that anyone may use it. A Search API key
is never a credential for a discovered capability.

## What is checked, per protocol

Every check is one bounded discovery run: at most 4 GET requests, 1 host, depth 0, no
follow-ups, robots.txt respected, the Retriever's destination policy, size and time limits.
No credentials and no cookies are sent. Nothing is invoked.

| Protocol | Checked | Not checked |
|---|---|---|
| A2A | The public Agent Card is retrievable without credentials. It parses as A2A 0.3 or 1.x. It still describes the same agent. Its skills, interfaces and versions (fingerprinted). | The agent's endpoints (no task or message is sent). Authenticated extended cards. Card signatures (recorded as present, not verified). |
| OpenAPI | The document is retrievable without credentials. It parses as 3.0/3.1. It still describes the same API. Version, servers and operations (fingerprinted). | Operations (no API request is sent). Remote `$ref` (the contract is marked `complete: false`). Swagger 2.0 (`unverifiable`). |
| AppPort | The public discovery documents. AppPort's own reference verification of the description and each capability. The published capabilities (fingerprinted). | Any capability call or grant. |
| MCP | **Nothing.** A request is recorded as `unverifiable` (`protocol-not-inspectable`). | The tool list is reachable only through `tools/list` in a JSON-RPC session (POST, after `initialize`), often with credentials. Search's Retriever is GET-only and Search opens no sessions, so MCP tool lists stay publisher-asserted. |
| Web pages | Nothing. A page states no contract. | — |

Two verification targets are recorded:

- `<protocol>:descriptor` (method `search.verify.descriptor`): the description was retrieved,
  parsed and still identifies the same resource.
- `<protocol>:declared-consistency` (method `search.verify.declared-consistency`): what a
  registered publisher submitted as a document matches what Search retrieved from the same
  URL. This target is only recorded when both exist. A URL publication has nothing to
  compare, because the claims are Search's own crawl.

## Results

| Result | Meaning | Ranking |
|---|---|---|
| `passed` | Retrieved and held up. Carries a contract fingerprint and an expiry (7 days by default). | ×1.1 while current |
| `failed` | Retrieved and did not hold up. Category is one of: `descriptor-absent` (404/410), `invalid-document`, `empty-document`, `identity-mismatch`, `cross-origin-redirect`, `appport-reference-failed`, or a retrieval category such as `too-large`. | ×0.85 |
| `inconclusive` | Could not decide: robots.txt refused (`robots`), the destination was refused, or sources conflicted (`identity-conflict`). | none |
| `unavailable` | Search could not reach the description (timeouts, 5xx after the job's retries). **This is not a withdrawal.** Only the publisher (retire) or an operator changes a resource's status. | ×0.9 |
| `unverifiable` | Search has no safe check for this protocol or version (MCP, Swagger 2.0). The schedule stops. | none |
| `expired` | Derived: it passed, but the result is older than its expiry. It is never stored. | none (the verified signal stops) |

A failed or unavailable result never deletes or retires anything, and the last pass is kept
(`lastPassedAt`).

## Change detection

Each passing check stores the observed contract: a location-independent fingerprint plus its
items (skills, interfaces, operations, versions, provider). Reformatting the document is not
a change. Adding, removing or changing an item is. `GET
/v1/resources/{id}/verification/changes` lists each fingerprint version with first and last
seen times, and every change with its added, removed and changed items.

## Scheduling, budgets and requests

- Enrolment: publishing a resource enrols it. For a URL source, the first scheduled check
  is one interval later, because the publish run itself was already evaluated. For a
  submitted document, the first check is due at once. An operator request enrols anything
  checkable.
- Interval: 24 h. On failure the interval backs off as `interval × 2^(failures−1)`, capped
  at 7 days.
- Per worker pass: at most 10 checks, 1 per host and 2 per publisher.
- Manual requests: a publisher may request a check of its own registered resources, at most
  once per 10 minutes per resource (`429` otherwise). An operator may request a check of any
  resource it can see. A request carries no evidence. The body is `{reason?}` and anything
  else is refused.
- When nothing is due, a pass reads one watermark record and stops; see the ADR for the
  measurements.

## Relationships

`GET /v1/resources/{id}/relationships` returns:

- `associations`: what Search derived itself.
  - `same-contract` (exact): the two resources' latest checks observed the identical fingerprint.
  - `shares-endpoint` (strong): their current descriptions name the same endpoint URL.
  - Each association carries its evidence (verification ids), first and last observed times,
    and status: `current`; `superseded` (the evidence no longer supports it, history kept);
    or `disputed` (the resources are registered to different publishers).
- `duplicateCandidates`: weak review candidates (shared hostname or name).
- `asserted`: relationships the documents themselves state.

Nothing is merged. Ownership, registrations and evidence stay with each resource.

## Ranking

`score = relevance × clamp[0.6, 1.1](product of signal factors)`. A capability takes the
signals of the resources that expose it. Every result carries `ranking {relevance, factor,
signals[]}` with each signal's factor, its source (`own` or a provider id) and its meaning.
`GET /v1/verification/ranking` returns the table.

Ownership verification, publisher registration, duplicate candidates and model output are
**not** signals. A higher score does not mean that a capability is safe, authorized or
endorsed.

## Surfaces

| Operation | REST | AppPort capability | Permission |
|---|---|---|---|
| Status | `GET /v1/resources/{id}/verification` | `search.verification.get` | `search.read` |
| History | `GET /v1/resources/{id}/verification/history?limit&dimension` | `search.verification.history` | `search.read` |
| Contract changes | `GET /v1/resources/{id}/verification/changes` | `search.verification.changes` | `search.read` |
| Availability | `GET /v1/resources/{id}/verification/availability` | `search.verification.availability` | `search.read` |
| Relationships | `GET /v1/resources/{id}/relationships` | `search.verification.relationships` | `search.read` |
| Ranking signals | `GET /v1/verification/ranking` | `search.verification.ranking` | `search.read` |
| Request a check (publisher) | `POST /v1/resources/{id}/verification` | `search.verification.request` | `search.publish`, own registered resource |
| Request a check (operator) | `POST /v1/admin/resources/{id}/verification` | `search.admin.verification.request` | `search.admin` |

Reads follow the key's scopes. A resource the key cannot see is `404`, including its
verification, history and relationships. A capability id is checked through the resource
that exposes it (`checkedThrough`). There is no endpoint that writes, edits or removes
verification evidence.

CLI:

```bash
appport-search verify <resource-id> [status|history|changes|availability|relationships|request] [--json]
```

```bash
appport-search publish verify <publication-id|resource-id> [--reason <text>]
```

```bash
appport-search publish verification <id> [history|changes|availability|relationships]
```

The first is the operator command and reads the data directory. The other two are publisher
commands and use `APPPORT_SEARCH_API_KEY`.

The UI's capability panel (step 2, Inspect) shows the assurance state, each provider's
protocol checks, and on request the latest results, schedule, contract versions and changes,
availability and relationships. All values are inserted as text.
