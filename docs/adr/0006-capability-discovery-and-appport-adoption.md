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
   - Authority: the application's `DelegatedAuthorityVerifier`, which AuthBoundry implements. *(Incorrect as written: see [Correction 1](#correction-1-2026-12-10-the-authboundry-integration).)*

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
- The grant shown in the example comes from AppPort's in-memory authority. AuthBoundry is not available in this environment, so the AuthBoundry path is designed through the same hook but **untested** here. *(Incorrect as written: see [Correction 1](#correction-1-2026-12-10-the-authboundry-integration).)*

## Correction 1 (2026-12-10): the AuthBoundry integration

The decision above (Search discovers; the application and its authority decide; Search never
invokes or authorizes) stands. Two statements about AuthBoundry were wrong. They are kept above,
marked, rather than rewritten.

**What was wrong.**

1. "AuthBoundry implements `DelegatedAuthorityVerifier`." It does not. AuthBoundry integrates with
   AppPort as a whole `Authorizer`: `createAuthBoundryAuthorizer` in `@authboundry/core/appport`. It
   asks AuthBoundry's decision API (`POST /_authboundry/authorize/check`) through
   `createAuthBoundryEnforcer`. AppPort's `delegatedAuthorityAuthorizer` hook is not involved.
2. "AuthBoundry is not available in this environment." It was available. It is open source, and
   `@authboundry/local` runs its native server on loopback. The AuthBoundry path could have been
   tested in Slice 5, and was not.

**What testing it showed.** These are defects in AuthBoundry, fixed there and not in Search:

- AuthBoundry 1.20.0 lent an agent "the first live delegation" anyone had granted when a request
  named no delegator. An agent's unnamed calls were allowed once anybody granted it. The decision
  did not say whose authority it used. Revoking one of two grants left the agent allowed.
- Its AppPort authorizer never passed the invocation actor as `onBehalfOf`. It also blocked
  AppPort's own `appport.manifest`, so `AppPort.discover` failed unless the application listed the
  built-ins as public capabilities.
- It pinned `@appport/core` 1.8.0 as a dependency. An application on 1.14.0 therefore got a second,
  older copy. AppPort passes the invocation context to authorizers only from 1.13.0.

**The integration model as tested.**

| Concern | Owner | How |
|---|---|---|
| Who the caller is | The application (AppPort `authenticate`) | Its own credentials. A Search API key is not one of them |
| On whose behalf, under which grant | AppPort invocation context | `invocation.actor` → AuthBoundry `onBehalfOf`; `invocation.grantRef` → the exact `delegation_id` |
| Whether it is allowed | AuthBoundry | No actor: the caller's own authority only. An actor: only that person's delegation to the caller. A named grant: exactly that grant |
| What the handler may rely on | AppPort | `context.invocation.verified` (actor and grant as AuthBoundry decided them) and `context.authorizationDecision.decisionId` |
| AppPort's framework capabilities | AuthBoundry's authorizer, by AppPort's contract | `appport.manifest` and `appport.ping` with no required permission are answered without conferring anything. There is no public-capability workaround |
| Finding the capability | Search | Public manifest only. It does not invoke, authorize, or hold credentials for the application |

**Where it is implemented and tested.**

- AuthBoundry branch `claude/fervent-knuth-hipw8q` (1.21.0, not released). It contains the
  delegation rule on every path (check route, boundary runtime, mesh, AppPort authorizer), the
  breaking-change changelog entry and upgrade note, and the reusable suite
  `conformance/appport-delegation`.
- That suite passes against `@appport/core` 1.13.0 (the oldest supported) and 1.14.0 (Search's).
  Each run uses a fresh install with a single `@appport/core` copy.
- Search's `packages/search/test/authboundry-conformance.test.ts` runs the same suite against
  Search's own installed AppPort packages. It then checks that Search discovers the
  AuthBoundry-protected application without executing or authorizing anything. It is opt-in
  (`AUTHBOUNDRY_CHECKOUT`) and is skipped with a stated reason when no AuthBoundry checkout is given.
- [Slice 5.5 report](../architecture/0006-slice-5-5-authboundry-correction.md).

**What Search changed.** Documentation, and the opt-in test. Search has no authorization code for
this: no workaround, no grant handling, and no execution bridge. The example application keeps
AppPort's `MemoryDelegatedAuthority` for the dependency-free walkthrough.

