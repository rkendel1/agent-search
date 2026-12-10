# Slice 5: capability discovery and AppPort adoption

Status: implemented on branch `claude/fervent-knuth-hipw8q`. Dates: 2026-12-09 to 2026-12-10. The report is in sections 1 to 7.

## 0. Inspection and plan

Inspected against the installed versions:
- `@appport/core` 1.14.0, `server` 1.5.1, `client` 1.2.0, `protocol` 1.8.0, `schema` 1.2.2, `authorization` 1.4.0, `services` 0.23.0;
- `@appport/transport-http` 1.1.11, added in this slice as a dev dependency;
- the Search packages as of `c57ff3e`.

A probe served a two-capability application with the real `@appport/server` and exercised it with the real client. Without any Search code, the results were:
- public discovery `reference-verified`;
- live `capabilityDigest` equal to the published one;
- with a grant: invocation succeeded;
- without a grant: `FORBIDDEN` / `GRANT_REQUIRED`;
- without the permission: `FORBIDDEN`;
- anonymous: `UNAUTHORIZED`.

### Reusable AppPort functionality (used as is)

| Need | AppPort API |
|---|---|
| Inspect what an application publishes, without connecting | `discoverApplication` (`@appport/client`): verifies references and digests against the authoritative manifest, reports `established: {publisherTrust, authorization, approval, invoked}: false`. Search's ingest already used it. |
| Identity of one capability's contract | `capabilityDigest(manifest, name, version)` and `contractDigest` (`@appport/protocol`) |
| Connect, explicitly | `AppPort.discover({ origin, transports })` (`@appport/client`) with `createHttpTransport` (`@appport/transport-http`) |
| Read the live contract | `AppPortClient.load()` (the `appport.manifest` capability) |
| Invoke | `AppPortClient.call(name, input, { invocation: { grantRef } })` |
| Authority | `delegatedAuthorityAuthorizer` with the `DelegatedAuthorityVerifier` hook. AuthBoundry implements the hook *(incorrect: AuthBoundry is a whole `Authorizer`; see [ADR 0006, Correction 1](../adr/0006-capability-discovery-and-appport-adoption.md#correction-1-2026-12-10-the-authboundry-integration))*; `MemoryDelegatedAuthority` is AppPort's local reference implementation. Refusals carry `DELEGATION_REFUSALS` reasons. |
| Serving the example application | `createApplication`, `defineCapability`, `createServer` with `publication`, `serve` |

### Existing Search functionality (kept)

- The ledger already models capabilities as their own resources with `exposes` / `implements` relationships:
  - AppPort capabilities (`capability-ref` = origin + name@version);
  - A2A skills;
  - OpenAPI operations, with input and output schemas.
- Current outgoing relationships come from each source's latest observation, and every record stays in history (`describe(at)`).
- Verification records support `expiresAt`, and evidence derivation already reports `expired`.
- `search.discover` exists, with deterministic type and protocol words. It is **extended**, not duplicated.

### Missing, and the smallest change for each

1. **AppPort capability schemas.** `discoverApplication` checks the manifest but does not return schemas. The adapter recomputes `capabilityDigest` over the manifest bytes that `discoverApplication` itself retrieved. It records `inputSchema` / `outputSchema` only when that digest matches the reference AppPort verified.
2. **Removed capabilities stay active.** After each AppPort discovery, capabilities this origin no longer publishes are retired through the ledger's lifecycle (`retire`). They are reactivated if they return. History is kept.
3. **AppPort reference checks never expire.** They now get `expiresAt`, so a stale check reads `expired`, not verified.
4. **MCP tools are not represented.** Search does not connect to MCP servers. A publisher may submit an MCP `tools/list` result (the shape from the MCP specification) for a server Search already knows. The new `mcp-tools` adapter never creates a server.
5. **The projection does not carry capability facts.** A capability facet and schema terms are added. `INDEX_FORMAT` goes to 2, which triggers an automatic rebuild.
6. **Discovery does not explain matches by field.** `discover` adds a deterministic, categorical explanation per result: name, description, schema, protocol, constraints and evidence. It adds capability filters too, and no confidence number.
7. **There is no normalized capability view.** A new read-only `search.capability` operation (`GET /v1/capabilities/:id`) returns the capability, its provider, schemas, requirements, evidence, history (`asOf`) and AppPort next steps.
8. **Developer-side helpers.** `@appport/search/appport` provides `appportTarget()` and `compareContract()`, both pure; the developer connects with AppPort's own client. Search's server never connects or invokes.
9. **The UI has no capability flow.** Capability mode is added to the existing widget.
10. **Local fixtures can't be ingested.** The retriever refuses loopback. An explicit, off-by-default operator setting allows loopback ports for local development.

### Blocked by missing upstream capabilities

- **AuthBoundry is not installed or available.** *(Incorrect: it was available and testable; see [ADR 0006, Correction 1](../adr/0006-capability-discovery-and-appport-adoption.md#correction-1-2026-12-10-the-authboundry-integration) and the [Slice 5.5 report](0006-slice-5-5-authboundry-correction.md).)* The tested authority path uses AppPort's `MemoryDelegatedAuthority` through the same `DelegatedAuthorityVerifier` hook AuthBoundry implements. Grant issuance in the example is the application operator's step, not Search's.
- **There is no standard machine-readable MCP tool document.** Tools come only from publisher submissions of `tools/list` results.

## 1. What was built

| Area | Change |
|---|---|
| Ingest: `adapters/appport.ts` | It records `inputSchema` and `outputSchema` only from manifest bytes whose AppPort `capabilityDigest` equals the reference `discoverApplication` verified. It also records `version`, `kind`, `permissions`, and the `effect` and `idempotency` the manifest states. It records the application's description and documentation. A reference check gets an `expiresAt` (7 days by default). |
| Ingest: `pipeline.ts` | After each AppPort discovery, capabilities the origin no longer publishes are retired (`appport: no longer in the application's published capabilities`). A capability that this crawler retired is reactivated when it returns. A failed retrieval retires nothing. |
| Ingest: `adapters/mcp-tools.ts`, `publishing.ts` | A publisher can submit an MCP `tools/list` result, which becomes one capability per tool. It attaches only to a server Search already knows; otherwise the answer is `NOT_FOUND` and nothing is written. |
| Index | It carries a capability facet: inputs, media types, stated auth, permissions and effect. Schema field names are searchable. It adds `discover` filters (`requiresAuth`, `effects`, `accepts`, `returns`, `capabilityKinds`) and a per-result `match` explanation. Expiry is evaluated at query time. A new read-only `capability()` view is added. `INDEX_FORMAT` moves to 2 and is rebuilt automatically. |
| Product | It adds the `search.capability` capability and `GET /v1/capabilities/:id?asOf=`, and `client.capability()`. A new subpath, `@appport/search/appport`, provides `appportTarget` and `compareContract`, both pure. It adds the `APPPORT_SEARCH_DEV_LOOPBACK_PORTS` setting, a capability mode in the UI widget, and CLI help and `init` text. The CLI fix: `ingest --wait` never started its worker, so tasks stayed pending; this bug has existed since Slice 3. |
| Example | `examples/appport-adoption/`: a real AppPort application (two releases) and a walkthrough. |
| Docs | ADR 0006, the adoption guide, and updates to the READMEs, the deployment guide and the integration guide. |

Search code added (`git diff --numstat`, src and UI only, tests excluded): about **1,050 lines**:
- index: 436;
- ingest: 252;
- product: 219;
- widget: 143.

Of those, about 213 are the AppPort-specific bridge:
- `ingest/adapters/appport.ts`: +91;
- `search/src/appport.ts`: 73;
- the reconcile in `pipeline.ts`: +49.

The rest is protocol-neutral: the capability facet, explanations, the capability view and the UI.

## 2. Exact AppPort APIs used, and versions

| Package (version) | APIs |
|---|---|
| `@appport/client` 1.2.0 | `discoverApplication` (Search's ingest); `AppPort.discover`, `AppPortClient.load`, `AppPortClient.call` (developer side, example and test) |
| `@appport/transport-http` 1.1.11 (new dev dependency) | `createHttpTransport` |
| `@appport/protocol` 1.8.0 (new direct dependency of ingest and search) | `capabilityDigest`, `canonicalize`, `contractDigest` (tests), types `AppPortManifest`, `CapabilityVersionEntry` |
| `@appport/authorization` 1.4.0 | `combineAuthorizers`, `permissionAuthorizer`, `delegatedAuthorityAuthorizer`, `MemoryDelegatedAuthority` (example application only) |
| `@appport/core` 1.14.0 | `createApplication`, `defineCapability` (example application) |
| `@appport/server` 1.5.1 | `createServer` with `publication`, `createHttpBinding`, `createNodeRequestListener` (example application) |

No AppPort API was invented. No protocol, manifest format or discovery document was added.

## 3. End-to-end evidence (`packages/search/test/adoption.test.ts`, 10 tests)

Nothing on the path is a stand-in:
- the application is `examples/appport-adoption/invoicing-app.mjs`;
- the client is `@appport/client` with `@appport/transport-http`;
- Search runs from its configuration, with only the documented development setting;
- the example records every HTTP request it receives.

| Interop step | Evidence |
|---|---|
| 1. Discoverable | `discoverApplication` → `reference-verified`, two capabilities |
| 2. Search ingests | Run `completed`. Every request Search made was a GET with no `Authorization` header, and no capability handler ran. |
| 3. Search finds the app and its capabilities | `discover("Create and send an invoice")` returns `invoice.create` first, with `match.kind: "name"`. The same query gives an identical response. `invoice.get` is a distinct resource. |
| 4. Inspect | The schemas are deep-equal to the live manifest. Required inputs, `permissions: ["invoices.write"]`, `effect: "consequential"`, the digest and a check with `expiresAt` are all present. `notChecked` is stated. |
| 5–7. AppPort client discovers, reads, compares | `AppPort.discover` + `load()`; `compareContract` → `match` for both capabilities |
| 8. Authorized invoke | With the permission and a grant from the application's authority: `{status: "sent"}`. `invoice.get` then reads it back. |
| 9. Unauthorized | The call is refused in four cases:<ul><li>no grant: `FORBIDDEN` / `GRANT_REQUIRED`;</li><li>no permission: `FORBIDDEN`;</li><li>a Search admin key: `UNAUTHORIZED`;</li><li>a revoked grant: `GRANT_REVOKED`.</li></ul> |
| 10. Search never invokes | Search's `/appport` answers `UNKNOWN_CAPABILITY` for `invoice.create`. Search publishes no capability named invoke, grant, authorize, call or proxy. `POST /v1/capabilities/:id/invoke` returns 404. Reading capabilities sent 0 requests to the application. |
| 11. Search doesn't grant | No grant path exists. Grants come only from `app.authority`, and Search's key is refused by the application. |
| 12. Changes after refresh | After release 2 is deployed, `compareContract` reports `changed` (inputSchema, description) and `missing`, and Search's record is untouched. After re-ingestion, the same capability id has `dueDate`, and `invoice.void` appears. |
| 13. History | `capability(id, {asOf})` returns the release-1 contract, and the observation count grows. |
| 14. Removed capability | `invoice.get` is `retired`, with `next.available: false` and the reason in its history, and is absent from `discover`. When release 1 returns, it is reactivated and `invoice.void` is retired. |
| 15. Private isolation | An org-scoped ingest of a second application is invisible to a public key in results, totals, every page, `capability`, `related` and provider relationships. |

The walkthrough itself runs as a subprocess in the suite (acceptance 27). The CLI path is also tested: it ingests with the development setting and is refused (`blocked-port`) without it. A browser test drives the widget's capability mode:
- the five steps are enabled, with Connect and Use code only for an available AppPort capability;
- for an A2A skill, Connect, Authorize and Use are off, with no code.

## 4. Authorization behaviour and its limits

- **Search grants nothing.** A Search key authenticates to Search only. The application answered `UNAUTHORIZED` to one.
- Search reads only public discovery documents, anonymously.
- **The application decides.** Permission comes from its own authentication. Consequential capabilities also need a delegated grant, through `delegatedAuthorityAuthorizer`.
- **Untested:** AuthBoundry. It is not available here. *(Incorrect; tested in Slice 5.5: see the [Slice 5.5 report](0006-slice-5-5-authboundry-correction.md).)* The example uses AppPort's `MemoryDelegatedAuthority` behind the same `DelegatedAuthorityVerifier` hook, so the AuthBoundry path is designed but not exercised.
- Search's own authorization (keys, scopes, `localPolicyAuthorizer`) is unchanged.

## 5. Tests

Full suite on Node 24.22.3: **179 tests, 178 pass, 0 fail, 1 skipped**. The skip is the environment-gated external CDP engine check from Slice 4.

| Package | Tests | New in this slice |
|---|---|---|
| core | 37 | — |
| retrieval | 13 | — |
| ingest | 36 | 4 (AppPort schemas and expiry; tampered and unresolved references; MCP tools; MCP tools need a known server) |
| index | 17 | 7 (`capability.test.ts`) |
| browser | 13 (1 skipped) | — |
| web | 20 | — |
| search | 43 | 11 (10 in `adoption.test.ts`, 1 in `ui.test.ts`) plus 1 updated (test 12: the manifest now lists `search.capability`) |

Acceptance mapping:
- 1–3, 7–11: adoption 1 and capability.test.ts.
- 4: ingest adapter and publishing tests (MCP server and tools).
- 5, 6: adoption "other protocols".
- 12: adoption 1 (`verified` is `protocol-verified` and the text is `selfDeclared`) and the existing ingest test "publishing is not verification".
- 13: capability.test.ts (expiry evaluated at query time).
- 14–20: adoption 2 and 3.
- 21–23: adoption 4.
- 24: adoption "private" and capability.test.ts.
- 25: the existing product, web and ui suites, unchanged except test 12's list.
- 26: adoption and product test 18.
- 27: the walkthrough subprocess, and the clean clone below.
- 28: the full suite.

Security tests:
- A publisher cannot self-verify: the existing publishing tests.
- Registration is not trust: the existing publishing tests.
- Reachability is not correctness: adoption "unreachable" checks `notChecked`.
- A description is not authorization: adoption 2.
- Stale and current are distinguishable: adoption 4.
- An unavailable endpoint stays discoverable with `connect-failure` recorded.
- Expired is not verified: capability.test.ts.
- A Search key cannot invoke, and nothing invokes without authority: adoption 2 and 3.
- Private descriptions do not leak: adoption "private".

## 6. Code reuse, measured

Method: V8 coverage while running the code. A line counts if any of it executed, **including module load**, so this indicates how much existing code was used; it does not measure effort.

**Developer side.** The application runs in another process, and the script does `AppPort.discover`, `load` and two `call`s: 4 calls, about 8 lines. AppPort code executed:
- `@appport/client`: 279 lines;
- `@appport/transport-http`: 40;
- `@appport/protocol`: about 346 in the modules on the request path (errors, names, ids, envelopes, validate, invocation, digest, publication, manifest, version). Its total, 3,360, is dominated by schema constants evaluated at load.

That is roughly **660 lines a developer does not write** for discovery, transport, envelopes, validation and error mapping. The Search side of that step is 73 lines (`compareContract`, `appportTarget`).

**Search ingest side.** Search reuses:
- `discoverApplication` (public-discovery: 99 executed lines, safe-fetch: 54);
- `capabilityDigest` and publication checks (protocol `digest`: 69, `publication`: 114).

Search adds 91 lines to map them into ledger records.

**Application side** (the example, not Search). The 120 executed lines of `invoicing-app.mjs` drive:
- `@appport/core`: 1,040 executed lines;
- `@appport/server`: 351;
- `@appport/authorization`: 168.

These cover publication, manifest, the HTTP binding, permission checks and delegated grants.

## 7. Implemented, designed, blocked, untested; risks

- **Implemented and tested:** everything in sections 1 and 3.
- **Designed, not tested:**
  - AuthBoundry as the grant authority (hook only); *(superseded by Slice 5.5)*
  - a semantic matching adapter (no interface code was written; the explanation format would carry it).
- **Blocked:**
  - AuthBoundry is not available; *(incorrect; see Slice 5.5)*
  - there is no standard MCP tool document, so tools come only from publisher submissions;
  - Connect and Use for MCP, OpenAPI and A2A: Search offers none, by design.
- **Not done:**
  - an `adopt` CLI command (help and `init` text only);
  - a capability toggle on the built-in `/ui` page (the widget option exists).
- **Risks:**
  - `APPPORT_SEARCH_DEV_LOOPBACK_PORTS` opens loopback on 80 and 443 as well as the listed ports, because the destination policy's ports are global. It is documented, logged and off by default, but a misconfigured server could reach local services.
  - Search's record lags the live application until re-ingested. `compareContract` exposes the lag; nothing refreshes automatically.
  - The 7-day expiry of an AppPort reference check is a policy choice, not an AppPort rule.
  - The retire/reactivate rule trusts that a `reference-verified`/`unresolved` discovery lists every published capability. A `malformed` or unreachable discovery retires nothing.
  - The UI chip `protocol-verified` means the reference and digest were checked, not that the capability is trustworthy. The detail view says so, but a glance at the chip could mislead.
  - The development tokens in the example are fixed strings: they are for local use only.
