# AppPort integration

> Search discovers. AppPort describes and connects capabilities. AuthBoundry authorizes. Execution happens only through an explicitly authorized capability.

Search is an AppPort application, `dev.appport.search`. Its capabilities are defined with `@appport/core` `defineCapability` and served by `@appport/server`. They are authorized through `@appport/services` with a Search-specific policy. The REST API is a thin mapping onto the same capabilities, so it works without any AppPort host, and the two surfaces cannot drift apart: REST requests go through `AppPortServer.identify` and `handleUnary`.

## Discovering Search itself

| Endpoint | What it returns |
|---|---|
| `GET /.well-known/appport` | Application descriptor and binding URLs |
| `GET /appport/public` | Public description: the capability names this instance serves |
| `GET /appport/manifest` (send a key) | Full capability manifest: name, version, description, `effect`, `authorization` (required permissions), input and output schemas |

The manifest lists exactly the capabilities this instance serves. `search.browse` appears only when the browser is enabled. The acceptance test compares the manifest with the REST routes.

| Capability | Effect | Permission |
|---|---|---|
| `search.query`, `search.discover`, `search.capability`, `search.get`, `search.related` | observation | `search.read` |
| `search.ingest` | consequential (starts network work and writes the ledger) | `search.ingest` |
| `search.ingestion.status` | observation | `search.ingest` |
| `search.browse` | consequential (fetches from the network; writes the ledger only with `record: true` + `search.ingest`) | `search.browse` |
| `search.status` | observation | `search.admin` |
| `search.rebuild` | consequential | `search.admin` |

## Invoking over the AppPort binding

```bash
curl -s -X POST http://127.0.0.1:8787/appport -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY" \
  -H "content-type: application/json" \
  -d '{"protocol":"appport/1","type":"request","requestId":"r1","capability":{"name":"search.query","version":1},"input":{"q":"weather"}}'
```

The response is an AppPort envelope (`ok`, `output` or `error`). The error codes are AppPort's (`FORBIDDEN`, `RATE_LIMITED`, `INVALID_INPUT`, …) plus the `search.*` extensions listed in the API reference.

## What Search will not do with what it finds

- **It never invokes a discovered capability.** It never connects to a discovered MCP server, and never sends credentials to an endpoint found in results. Results are descriptions with evidence, not handles.
- **It never treats a listing as permission.** A result labelled `self-declared` / `unverified` (most results) is exactly that.
- **It hands nothing on implicitly.** An agent that wants to use a discovered capability must take the description to its own AppPort host. That host connects through AppPort, and the user's authorization system (AuthBoundry, where deployed) decides whether the call may happen. Search plays no part in that decision.
- **It shows the way, and stops there (Slice 5).** `search.capability` returns what to continue with in AppPort: origin, application id, capability, version and digest. `@appport/search/appport` compares that record with a manifest the developer loaded. Connecting, authority and the call are the developer's, with `@appport/client` and the application's authority. See [the adoption guide](appport-adoption.md) and [ADR 0006](../adr/0006-capability-discovery-and-appport-adoption.md).

## Authorization inside Search

Every capability call does the following, in order:

1. Authenticate the key: an AppPort Services API key, verified by hash.
2. Apply the per-key rate limit.
3. Call `services.authorize(permission, principal, {type: "searchindex", id, attributes: {scope}})`.
4. Run the handler.

Step 3 consults the configured `ServiceAuthorizer`. The standalone runtime uses `localPolicyAuthorizer`. It allows a call when the key's grant has the permission, matches the tenant, and covers the requested visibility scope. Every decision carries `policy_version: "search-local-1"`. See [ADR 0004](../adr/0004-authorization.md).

**AuthBoundry is not integrated** in this slice. The seam is the `ServiceAuthorizer` interface that Services already defines (`authorize(request) → decision`). An AuthBoundry-backed authorizer would replace `localPolicyAuthorizer` with no change to the capabilities. That is designed, not built or tested.

Two capabilities were added in Slice 4:
- `search.query` with `sources` including `"web"` needs a second decision, `search.web`. That decision is declared as a consequential operation in the Services extension.
- `search.retrieve` needs `search.browse`.

Web results are discoveries, not authorizations: Search never calls an endpoint found in a web result.

## Embedding instead of running standalone

`createSearchApplication(deps)` is exported. It returns the AppPort application and its capability names, which `startHttp` serves. In principle a host can serve these capabilities itself. That path has **not** been tested inside another AppPort host. The supported deployment is the standalone service.
