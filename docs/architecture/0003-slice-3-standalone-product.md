# Slice 3: standalone search product, browser runtime and developer onboarding

Status: implemented on branch `claude/fervent-knuth-hipw8q`. Nothing has been published to npm or deployed. Date: 2026-12-09.

## 0. Inspection: reuse, build or external

| Need | Decision | What was used |
|---|---|---|
| Capability definitions, manifest, AppPort HTTP binding | **Reuse** | `@appport/core` 1.14.0 `createApplication` / `defineCapability`; `@appport/server` 1.5.1 `createServer` + `/node` `serve` (with `fallback` for REST) |
| API keys (hash, show once, rotate, revoke) | **Reuse** | `@appport/services` 0.23.0 `apiKeys` |
| Authorization decision interface | **Reuse** | Services `ServiceAuthorizer` / `services.authorize`, with a Search policy (`localPolicyAuthorizer`) |
| Durable jobs with leases and retries | **Reuse** (from Slice 2) | Services jobs. Leases are renewed from Search's handler because the lease is a fixed 30 s. |
| Errors, principals, sessions | **Reuse** | `@appport/protocol` 1.8.0 `AppPortError`, `errors.*` |
| Storage | **Reuse** | `@feltdb/core` 0.26.0: shared file access, memory, remote |
| Search index | **Build** (`@appport/search-index`) | No index existed in the AppPort packages. It is a rebuildable projection of the ledger change journal. |
| Per-key grants: scopes, origins, permissions | **Build** (in `@appport/search`) | Services key restrictions reject extension capabilities (§6) |
| Rate limits, usage records | **Build** (small) | No equivalent in the packages. Usage records are operational data, not billing. |
| Browser | **External** | Chromium via `playwright-core` 1.63.0. Obscura was evaluated and rejected ([ADR 0003](../adr/0003-browser-runtime.md)). |
| Provider | **External** | Official MCP Registry, terms reviewed ([ADR 0001](../adr/0001-provider-selection.md)) |

## 1. What was built

| Package | Purpose |
|---|---|
| `@appport/search-core` (extended) | A transactional change journal written on observe, verify, retire/suspend/reactivate and merge. Adds `changesSince`, `listResources` and visibility helpers. |
| `@appport/search-index` (new) | Projection with generations, a format version, a cursor and a single-writer lease. Query with deterministic ranking, opaque cursors (stale cursors fail with 409) and visibility partitions. Also `discover` (deterministic intent parsing, no model), `get` with layered evidence, `related`, `rebuild` and status. |
| `@appport/search-browser` (new) | Isolated Chromium. Every request is answered from the Retriever. Forms are disabled, it is GET-only, robots.txt is checked, everything is bounded, and evidence is distinguishable. Includes the engine conformance test. |
| `@appport/search-ingest` (extended) | Lease renewal. Browser-rendered pages are recorded with `browser-html` provenance. Robots refusals distinguish a policy block from a robots disallow. |
| `@appport/search` (new) | The product: config, keys and grants, policy, rate limits and usage, provider interface plus the MCP Registry, the AppPort app, REST, the worker, the CLI, the TypeScript client, the UI widget and the demo page. |

## 2. Status: implemented and tested / designed / blocked

### Implemented and tested

Acceptance numbering follows the test names.

| # | Acceptance | Evidence |
|---|---|---|
| 1 | Install | `npm pack` tarballs installed into an empty project outside the workspace: 89 packages, no FeltKit, EVE, Boundry or model SDK in `npm ls --all`. Then `npx appport-search init` → `start` → printed curl. |
| 2, 17 | Separate API and worker processes; restarts keep state | `cli.test.ts`: `start --no-worker` + `worker` share file storage. A rebuild requested via the API runs in the worker. SIGTERM exits 0. A restart keeps keys, revocations and the index. `product.test.ts` #17 covers ledger, tasks, keys, usage and index. |
| 3 | Ingest → searchable, via REST and the client | `product.test.ts` #3 |
| 4 | Ledger updates reach the index | #4 |
| 5 | Rebuild reproduces results | #5 |
| 6 | No private leaks through query, paging, totals, get, related or rebuild | #6 |
| 7, 8 | Keys hashed at rest, scoped, revocable, rotatable; bad keys refused; per-key rate limit with `retry-after`; origin enforcement | #7/8, #8; `cli.test.ts` (CLI rotate and revoke take effect in a running server; data dir contains no secret; `secrets.json` is 0600) |
| 9, 10 | `init` prints the `.env` line, base URL, curl and UI snippet, and they work verbatim | `cli.test.ts` runs the printed curl through `sh` with `.env` loaded |
| 11 | UI | `ui.test.ts` (real Chromium): widget on a second origin with an origin-scoped key; results, provenance chips, paging, empty state; error state for an invalid key and for a key of another origin; markup and `javascript:` URLs inert; `/ui` demo page with a pasted key kept out of URL and storage |
| 12 | AppPort discovery matches what is served | #12 |
| 13–16 | Browser renders JS, refuses blocked destinations and forms, evidence is distinguishable | #13–16; `browser.test.ts` (11); conformance test |
| 18 | No model provider needed | #18: lockfile scan |
| 19 | A failing provider is observable and leaves the index untouched | #19 |
| — | Clean install on Node 24 | Fresh `git clone`, `npm ci`, full `npm test` **twice**, Node 24.22.3: 123/123 both times (core 37, retrieval 13, ingest 32, index 10, browser 12, search 19). The UI suite was also run 3 times in a row. |

### Designed, not built or not verified

- **Remote FeltDB storage**: implemented, never run; no server was available.
- **AuthBoundry**: not integrated. The seam is Services' `ServiceAuthorizer`.
- **Embedding Search's capabilities in another AppPort host**: the export exists; untested.
- **Obscura behind an egress proxy**: noted only.
- **Multi-host scaling**: depends on remote FeltDB.
- **Rate limits across processes**: counters are per process; hourly budgets are durable.
- **The CI browser step** (`npx playwright-core install --with-deps chromium`): written, not yet observed in a GitHub Actions run.

### Blocked or out of scope

- **A web search provider**: none reviewed or approved.
- **Publishing and deployment**: not authorized.
- **Billing**: explicitly out of scope; usage records only.

## 3. Dependencies (exact)

| Dependency | Version | Notes |
|---|---|---|
| `@appport/core` | 1.14.0 | |
| `@appport/server` | 1.5.1 | |
| `@appport/services` | 0.23.0 | Brings `express` 4.22.3 transitively |
| `@appport/protocol` | 1.8.0 | |
| `@appport/schema` | 1.2.2 | |
| `@appport/authorization` | 1.4.0 | |
| `@feltdb/core` | 0.26.0 | Requires **Node 24+**, enforced in `engines`, `.npmrc` engine-strict, `.nvmrc` and CI |
| `playwright-core` | 1.63.0 | Chromium is provisioned separately |
| `yaml` | 2.9.1 | |

No model SDK.

## 4. Minimum integration

1. `npm install @appport/search`. Today that means from the tarballs.
2. `npx appport-search init`, then copy the printed `APPPORT_SEARCH_API_KEY=…` line into `.env`.
3. `npx appport-search start`.
4. `npx appport-search key create --name web --origin https://your.site`.
5. Paste three lines of HTML (`<div>`, `<script src>`, `AppPortSearch.mount(...)`).

Server-side alternative: three lines of TypeScript (`import`, `new SearchClient(...)`, `await search.query(...)`). There is zero application code beyond these.

## 5. End-to-end example with real evidence (2026-12-09)

Run from the tarball-installed package in an empty project, against the live MCP Registry. That was one ingest run, which made 3 requests.

```
POST /v1/ingest {"provider":{"id":"mcp-registry","query":"weather"}}
→ run run_mxgpx4ela3a7fe568ab9 running; seed https://registry.modelcontextprotocol.io/v0.1/servers?search=weather&limit=30
GET /v1/ingest/run_mxgpx4ela3a7fe568ab9
→ completed in 1.3 s; tasks succeeded 3, failed 0; budget requests 3 (registry.modelcontextprotocol.io: 3)
POST /v1/search {"q":"weather forecast","limit":3}
→ total 52, index generation 1; coverage: 81 documents = 42 mcp_server (source: directory) + 39 document (see §7)
  1. "Weather Forecast MCP"  mcp_server  https://mcp.pianam.cn/weather-mcp/mcp
     evidence: retrieved http 2026-12-09T22:47:02Z; observed availability unknown;
               publisherClaimed false; verified []; sourceKinds [directory]
GET /v1/resources/res_0mxgpx4mp00001d42b7686d0d5ecc
→ labels ["self-declared","unverified"]; identifiers mcp-endpoint + mcp-registry-name;
  every claim carries basis "declared" and source {kind: directory, id: mcp-registry:registry.modelcontextprotocol.io}
```

Search did not contact any of the discovered MCP servers. They stay "unverified", and the response says so.

## 6. Upstream findings (AppPort Services 0.23.0)

Each was verified in the installed source. They are constraints and defects, not blocked work.

1. **API-key `restrictions.capabilities` rejects extension capabilities.** `api-keys/restrictions.js` accepts only names from the built-in Services manifest. Extensions therefore cannot use per-key capability restrictions, so Search keeps its own grants ([ADR 0004](../adr/0004-authorization.md)).
2. **The job lease is a fixed 30 s** (`jobs/service.js` `LEASE_DURATION_MS = 30000`) and nothing renews it automatically. A long task loses its lease unless the handler calls `execution.renewLease()`, which Search does every 10 s.
3. **`listDueJobs` scans every job in the tenant** (`jobs/store.js` `listDue`: `find({tenantId})` then an in-memory filter, completed jobs included). Cost grows with job history. Search bounds it by giving each discovery run its own job tenant. A fix upstream would query by status and time.
4. **`@appport/services` depends on `express`** even when its HTTP routes are not used. That adds weight to library consumers. It is an observation, not a defect.

## 7. Known risks and limitations

- **Link-target stubs have no evidence of their own in result lists.** The E2E run above created 39 `document` resources. They are the targets of `has_documentation` links that registry entries claim. Nothing claims anything about them directly, so their evidence layers are empty and their title is their URL. Their origin is visible only through `GET /v1/resources/:id` (the incoming relationship). That is truthful, but unhelpful in a result list. Possible fixes for a later slice: carry the referring source into the stub's index document, or exclude unretrieved stubs from default results. This is a Slice 2 behaviour that Slice 3 surfaced.

- Per-process rate limiting (see deployment guide).
- Chromium's memory footprint: the browser is off by default and concurrency is capped.
- The MCP Registry is a preview service. Outages show up as failed ingest tasks.
- The browser's protection depends on Chromium routing every request. The conformance test is the guard, and it must pass for any engine upgrade.
