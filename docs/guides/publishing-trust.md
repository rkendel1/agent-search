# Publishing: ownership verification, security and trust

The rule this is built on: **the publisher owns its claims; Search owns its observations;
independent verification is a separate source of evidence.** Publishing never decides what is
trustworthy.

## Three kinds of record

| Record | Written by | Example | A publisher can change it? |
|---|---|---|---|
| Publisher claims | the publisher, through a submitted document | an OpenAPI document, an MCP `tools/list` | yes, by submitting a new document (the old one stays in history) |
| Search observations | Search's own retrieval (discovery runs) | the Agent Card Search read at the URL; "the URL answered 503" | no |
| Verification evidence | a check with a method, a time and an expiry | "publisher X served the token on this origin at 10:02, valid 30 days" | no. A new submission cannot overwrite it; only a new check can supersede it. |

All three are kept, with their sources, in the ledger; the capability page shows them apart.

## Ownership methods

**Implemented and tested against real protocol endpoints:**

| Method | What the publisher does | What Search checks | Proves |
|---|---|---|---|
| HTTPS well-known (`http`) | Serve `appport-search-verification=<token>` as a line of `https://<origin>/.well-known/appport-search-verification.txt` | One bounded GET through Search's retriever (public destinations only, 4 KiB, same-origin redirects only, no credentials) | control of that origin (scheme, host, port) when checked |
| DNS TXT (`dns`) | A TXT record at `_appport-search.<host>` with that value | A TXT lookup through the configured resolver (`APPPORT_SEARCH_DNS_SERVERS`, or the system's) | control of that exact host name's DNS, not of its parent or subdomains |

The tests exercise these with a real loopback HTTP origin and a real UDP DNS server answering
Node's resolver; they do not depend on external DNS or network.

**Evaluated, not implemented:**

- **Endpoint-specific challenges** (e.g. a token returned by the A2A or MCP endpoint itself).
  Search would have to call the endpoint, which it never does: discovery is not invocation.
  Not built.
- **Publisher signing keys** (signed descriptors). No protocol Search reads (AppPort, A2A,
  MCP registry, OpenAPI) defines a signature format Search could check against a key bound to
  the origin, so there is no real verification path. Not built; nothing claims it.

Plain-http origins are refused for the `http` method (anyone on the network path could answer),
except the loopback ports an operator allows for local development
(`APPPORT_SEARCH_DEV_LOOPBACK_PORTS`).

## Challenge rules

- The token is 24 random bytes (base64url), unpredictable.
- A challenge is bound to one publication, one publisher and the publication's exact
  canonical URL. It cannot be used for another publication, by another publisher, or after
  the canonical identity changes.
- It is single use: exactly one verification can succeed (a conditional write), even under
  concurrent requests. A used, expired (7 days) or exhausted (10 attempts) challenge is refused.
- At most 5 open challenges per publication; older ones are expired when a new one is issued.
- A redirect to another origin is not followed, so it cannot transfer ownership.
- A failed check records the time and reason on the challenge and in the audit log, and
  creates nothing else: no ownership, no state change beyond "pending".

## What ownership means and does not mean

Ownership is recorded as an `ownership` verification on the published resource itself
(the agent, server, API or application), with `target: publisher:<id>`, a method, evidence
(URL, final URL, status, content hash, remote address, or DNS name and match) and an expiry.

- It is **not** recorded on capabilities. A verified domain does not verify the skills,
  tools or operations it serves.
- It gives **no ranking** boost and is not a trust or reputation score.
- It **expires** after 30 days unless revalidated; revalidation re-checks the same token at
  most once a day in the last 7 days. A failed revalidation is recorded; the ownership lapses
  at its expiry (`verification-expired`).
- It can be **revoked** by the operator (e.g. the domain changed hands): a `failed` ownership
  record supersedes the verified one.
- **Transfer** is explicit: offer, accept, and a fresh proof by the recipient. The previous
  publisher's ownership is closed with a `failed` record; the registration history keeps both.

## Registration

The first publisher to publish a resource registers it. Another publisher who later proves
control of the same origin (for example after a domain takeover) still cannot publish over
it: publishing fails with "registered by another publisher; an ownership transfer is
required". The operator can transfer it after review (`search.admin.publication`, with a
reason, audited); the recipient must then prove ownership before it counts as verified.

## Authorization

There is one authorization path, the one every Search operation uses:

```
publisher key -> AppPort Services principal -> session permissions -> rate limit
  -> services.authorize("search.publish", { scope, publisher }) -> handler
```

- A publisher key is a Search API key whose grant names its publisher (`publisherId`) and
  holds only `search.read` and `search.publish`. `search.publish` cannot be granted without a
  publisher, and a publisher key cannot carry other permissions or browser origins. From a
  browser it works only on the instance's own dashboard (`/ui/publisher`, where the browser
  sets an Origin naming the Host); a request from any other origin gets no permissions.
- The policy decision (the local policy, or AuthBoundry in a managed deployment) checks the
  permission, the scopes and that the key's publisher is the one the request is for.
- Each publication is then checked against the acting publisher; another publisher's
  publication reads as not found, and the attempt is audited.
- A deployment that uses AuthBoundry must express the same rule (`search.publish` allowed only
  when the resource's `publisher` attribute equals the key's publisher). The local policy
  implementation is `localPolicyAuthorizer` in `packages/search/src/authority.ts`.

Publishing grants no authority over the published capabilities: Search does not mint grants
for anyone, and a Search key is not a credential for any published application.

## Abuse and failure cases

| Threat | Control |
|---|---|
| Domain takeover / impersonation | Ownership is per origin, time-limited and revalidated; registration is first-come and does not move without a transfer; the operator can revoke and suspend. |
| Challenge replay | Single-use tokens, bound to publication, publisher and canonical URL; expiry; attempt limit. |
| Duplicate claims | One registration per resource; one publication per (publisher, URL, scope). |
| Unauthorized updates | Every operation checks the acting publisher; not-found for others; audited. |
| Malicious descriptors | Parsed by the same adapters as crawled documents, as data only; text is never executed or followed as instructions. |
| Oversized documents | 1 MiB per document; 1.2 MB REST body for document routes only. |
| SSRF | All retrieval through the Retriever's destination policy (public addresses; loopback only on configured development ports); DNS challenges accept host names only. |
| Excessive polling | Refresh at most hourly (default daily), manual refresh at most every 10 minutes, backoff to 7 days on failure, at most 2 runs in flight per publisher and 10 started per worker pass; each run is limited to 4 requests on one host. |
| Visibility mistakes | Scopes a publisher may use come from its identity; the ledger and index enforce scope on every read; moving scope withdraws from the old one. |
| Credential leakage | Secrets are shown once and stored as hashes; no credential is sent to a publisher's origin; challenge tokens are not in history output. |
| Overwriting evidence | Publishers have no write path to observations or verification records. |

## Audit

Consequential operations are appended to `publisher_audit`: publisher and key creation,
rotation and revocation; publication create, document, challenge, verify (ok and failed),
publish, refresh, retire, reactivate, visibility, transfer offer/accept/complete; operator
suspend, unsuspend, revoke and transfer; worker outcomes; and every refused attempt on another
publisher's publication. A publisher reads its own through `GET /v1/publisher` and each
publication's history.

## Independent verification (Slice 8)

Ownership says who controls an origin. It says nothing about whether the published
description is accurate. Search's verifier checks that separately, by retrieving the
description itself on a schedule: A2A cards, OpenAPI documents and AppPort descriptions.
It records `passed`, `failed`, `inconclusive`, `unavailable` or `unverifiable`, with a
contract fingerprint and change history. A publisher can *request* a check of its own
resources, once per 10 minutes. It cannot write, edit or remove a verification record, and
ownership has no weight in ranking. See the [verification guide](verification.md) and the
[evidence model](../EVIDENCE.md).
