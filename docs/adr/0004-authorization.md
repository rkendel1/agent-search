# ADR 0004: Authorization

Status: accepted (Slice 3). Date: 2026-12-09.

## Context

Developers need API keys that are:

- hashed;
- shown once;
- revocable and replaceable;
- scoped to permissions, visibility scopes and (for browser keys) origins.

Rules for the design:

- Reuse AppPort Services rather than reinvent keys.
- Discovery is not authorization, and authorization is not execution.
- REST and AppPort must share one authorization path.

## Decision

- **Keys are AppPort Services API keys** (`@appport/services` 0.23.0). Services handles creation, hashing, authentication, rotation (`rotateApiKey` returns a new id, and the old secret fails immediately) and revocation. Search never stores a secret.
- **Grants live in Search's `search_grants` collection**, keyed by the Services key id. A grant holds:
  - permissions: `search.read`, `search.web` (added in Slice 4: general web search through a provider, which costs money and has terms), `search.ingest`, `search.browse` (also covers `search.retrieve`), `search.admin`;
  - visibility scopes;
  - origins;
  - a per-key rate;
  - owner, tenant, revocation and rotation lineage.

  Rotation copies the grant to the new key and revokes the old grant.
- **Policy** is `localPolicyAuthorizer`, an implementation of Services' `ServiceAuthorizer` interface. It allows a request only when all of these hold:
  - the grant exists and is not revoked;
  - the tenant matches;
  - the permission is granted;
  - the requested scope is within the grant's scopes.

  The operator (CLI) and the jobs it enqueued are allowed as host-verified principals. Decisions carry `policy_version: "search-local-1"`.
- **Browser keys** (with origins) may hold only `search.read` and `search.web`. A request carrying an `Origin` is refused (403) unless its key was issued for that origin.
- REST routes call the AppPort server's `identify` and `handleUnary`, so every surface uses the same path: rate limit, then authorize, then handler, then usage record.

## Why grants are not Services key restrictions

Services API keys support `restrictions.capabilities`. In 0.23.0, however, that list **rejects capability names that come from a Services extension**, and Search's capabilities are such names. Per-key grants therefore live in Search. This is an upstream constraint, recorded in the Slice 3 report. If Services accepts extension capabilities later, grants can move there.

## Consequences

- AuthBoundry is not integrated. It would replace `localPolicyAuthorizer` through the same interface (designed, not built).
- Rate-limit counters are per process, in memory. Hourly budgets come from durable usage records.
