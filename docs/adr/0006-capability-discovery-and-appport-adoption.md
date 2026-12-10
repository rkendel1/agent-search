# ADR 0006: Capability discovery, and where Search stops

Status: **accepted.** Date: 2026-12-09.

## Context

Slice 5 makes Search the place a developer starts from to find a capability and adopt it through AppPort: Search → Discover → Understand → Connect → Authorize → Use. Several systems already own parts of that path:
- AppPort owns capability contracts, application discovery, interoperability and invocation.
- AuthBoundry owns authority, authorization and delegation.
- Search owns discovery, the ledger and the index.

The risk is that Search grows a second contract format, a second discovery protocol, an invocation proxy or a grant issuer. That would make it an execution or authorization framework.

## Decision

1. **Search describes; it does not act.**
   - Search reads public documents (GET, no credentials).
   - It records what they state, with provenance and evidence, and answers queries.
   - No Search route, capability, worker task or UI action connects to a discovered application with credentials, invokes a capability, proxies a call or issues a grant.
   - The REST API has no invoke route. Search's AppPort binding routes only `search.*` capabilities.
2. **AppPort is used, not re-implemented.**
   - Application discovery: `discoverApplication`.
   - Contract identity: `capabilityDigest`.
   - Developer connection: `AppPort.discover` with a transport.
   - Live contract: `AppPortClient.load()`.
   - Invocation: `AppPortClient.call`.
   - Authority: the application's `DelegatedAuthorityVerifier`, which AuthBoundry implements.

   Search adds no protocol. Schemas are recorded only from manifest bytes whose `capabilityDigest` equals the reference `discoverApplication` verified.
3. **One discovery API.**
   - `search.discover` is extended with per-result match explanations and capability filters, not duplicated.
   - One read-only operation is added: `search.capability` (`GET /v1/capabilities/:id`). It reshapes ledger facts about one capability (contract, stated requirements, evidence, history, next steps) without new semantics.
4. **Matching is deterministic and categorical.**
   - Results say which fields matched (name, description, schema, related), the protocols, the constraints the record states, and the evidence.
   - There is no confidence number, no embedding and no model.
   - A semantic adapter could later sit behind the same interface, but none exists today.
5. **Evidence keeps its meaning over time.**
   - An AppPort reference check expires (7 days by default). An expired check is reported as expired, never as verified, at query time.
   - A capability the application stops publishing is retired through the ledger's lifecycle, never deleted, and reactivated if it returns. Earlier contracts stay readable with `asOf`.
6. **Developer-side helpers are pure.**
   - `@appport/search/appport` exports `appportTarget()` and `compareContract()`. They take a Search record and a manifest the developer loaded.
   - A difference between Search's record and the live contract is reported, never written back. The record changes only when the origin is ingested again.
7. **Other protocols are described, not connected.**
   - MCP tools enter only as a publisher-submitted `tools/list` result for a server Search already knows.
   - OpenAPI operations and A2A skills come from their documents.
   - For these, `next.available` is `false` with a reason. Search offers no Connect or Use for them.
8. **Loopback is for development only.**
   - `APPPORT_SEARCH_DEV_LOOPBACK_PORTS` lets a local Search read local AppPort applications. It is off by default and logged when on.
   - It also makes loopback reachable on 80 and 443, because the destination policy's port list is global.

## Consequences

- A developer does more steps than a "one-click connect". Each step is done by the system that owns it, and is visible.
- Search's records can lag the live application. The comparison helper makes that visible, and re-ingestion fixes it.
- The grant shown in the example comes from AppPort's in-memory authority. AuthBoundry is not available in this environment, so the AuthBoundry path is designed through the same hook but **untested** here.
