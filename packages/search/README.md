# @appport/search

A standalone, self-hosted search service. It searches what this instance has recorded about agents, MCP servers, APIs and documents, with the evidence behind each result. It offers a REST API, an AppPort API, API keys, a durable worker, a TypeScript client and a drop-in search UI. It can also render a page in an isolated real browser when plain HTTP is not enough.

It runs on its own. It does not need FeltKit, EVE or other Boundry services, and it needs no model provider: search is deterministic.

**It is not a live web search.** Results come only from resources recorded in this instance's ledger by its configured sources: origins you ingest, the MCP Registry, and pages rendered on request. Every response carries a coverage note that says so.

Status: 0.1.0 release candidate, not yet published to npm. Until it is, install from a source checkout (`npm ci && npm run build`) or from `npm pack` tarballs. Node 24 or later is required (`@feltdb/core` requires it). See the [release notes](../../docs/release-notes/0.1.0.md) for what is tested and the known limitations.

## Quick start

```bash
npm install @appport/search          # from tarballs today: npm install ./appport-search-*.tgz
```

```bash
npx appport-search init
```

`init` creates `./.appport-search/`, which holds the config, a verifier key in `secrets.json` (mode 0600) and the FeltDB data. It builds the empty index and creates two keys:

- a **server key** with every permission. `init` prints it as the line `APPPORT_SEARCH_API_KEY=app_live_…` to add to `.env`;
- a **browser key** with `search.read` only, limited to the built-in UI's origin.

Each secret is printed once. Search stores only a hash.

```bash
npx appport-search start             # API + worker, http://127.0.0.1:8787
```

```bash
set -a; . ./.env; set +a
curl -s -X POST http://127.0.0.1:8787/v1/search -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY" \
  -H "content-type: application/json" -d '{"q":"weather"}'
```

To put something in it, ingest an origin or the MCP Registry. A running worker executes the ingest:

```bash
curl -s -X POST http://127.0.0.1:8787/v1/ingest -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY" \
  -H "content-type: application/json" -d '{"provider":{"id":"mcp-registry","query":"weather"}}'
```

Or, as the operator, without a key:

```bash
npx appport-search ingest https://example.com --wait 60
```

### Search UI in three lines

Create a browser key for your page's origin:

```bash
npx appport-search key create --name web --origin https://your.site
```

Then add:

```html
<div id="search"></div>
<script src="http://127.0.0.1:8787/ui/appport-search.js"></script>
<script>AppPortSearch.mount("#search", { baseUrl: "http://127.0.0.1:8787", apiKey: "app_live_…" });</script>
```

A browser key is visible to anyone who loads the page. That is why it is `search.read` only and is refused from any other origin. The widget inserts all result text with `textContent` and makes links only from `http(s)` URLs. It shows provenance chips (`source: directory`, `retrieved`, `browser-rendered`, verification labels or `unverified`), paging, loading, empty and error states, and the coverage note.

`mount(target, { baseUrl, apiKey, limit?, types?, placeholder?, onResults? })` returns `{ search(q), destroy() }`.

The service also serves a demo page at `/ui`. You paste a key there and it stays in the tab's memory.

### General web search

The operator enables it ([deployment guide](../../docs/guides/deployment.md#general-web-search)). The developer only ever holds an AppPort Search key with `search.web`:

```ts
const out = await search.query({ q: "best approaches to durable agent memory", types: ["webpage"], limit: 10 });
for (const r of out.results) if (r.source === "web") console.log(r.provider.rank, r.title, r.url, r.labels);
const mixed = await search.query({ q: "agent memory", sources: ["index", "web"] }); // index (verified) first, web after
const page = await search.retrieve(out.results[0].url); // fetched now through Search's network boundary; nothing stored
```

### TypeScript client

```ts
import { SearchClient } from "@appport/search/client";
const search = new SearchClient({ baseUrl: process.env.APPPORT_SEARCH_URL!, apiKey: process.env.APPPORT_SEARCH_API_KEY! });
const { results, nextCursor } = await search.query({ q: "weather", types: ["mcp_server"] });
```

Methods: `query`, `discover`, `capability`, `get`, `related`, `ingest`, `ingestion`, `browse`, `status`, `rebuild`. On failure they throw `SearchApiError` with `status`, `code`, `message` and `retryAfterMs`.

### Capabilities, and continuing in AppPort

```ts
const { results } = await search.discover({ intent: "Create and send an invoice", types: ["capability"], filters: { effects: ["consequential"] } });
results[0].match;                                   // which fields matched, protocols, stated constraints, evidence; no score
const view = await search.capability(results[0].id); // contract, stated requirements, evidence, history, next steps

import { appportTarget, compareContract } from "@appport/search/appport"; // pure: connects to nothing
// Connect, authorize and call with AppPort's own packages; see docs/guides/appport-adoption.md.
```

Search never invokes a discovered capability and never grants authority. A Search key is not a credential for any other application. The [adoption guide](../../docs/guides/appport-adoption.md) walks the whole path, and `node examples/appport-adoption/walkthrough.mjs` runs it against a real local AppPort application.

## CLI reference

| Command | What it does |
|---|---|
| `init [--port n] [--host a] [--browser] [--no-key]` | Create the data dir, config and verifier key, build the index, create the server key and the UI key. Re-running overwrites nothing and creates no further keys. |
| `key create --name n [--owner o] [--permissions p,…] [--scope s]… [--origin o]… [--rpm n] [--json]` | Create a key. Permissions: `search.read` (default), `search.ingest`, `search.browse`, `search.admin`. `--origin` makes a browser key, which is `search.read` only. Scopes default to `public`. |
| `key list [--json]` | List keys: id, prefix, status, owner, permissions, scopes, origins, last use. Never secrets. |
| `key revoke <id>` | Refused from the next request, in every process. |
| `key rotate <id> [--json]` | Issue a new secret with the same grant. The old secret stops working immediately. |
| `start [--no-worker] [--port n] [--host a]` | HTTP API, plus a worker unless `--no-worker`. Stops gracefully on SIGTERM or SIGINT. |
| `worker` | Worker only: discovery jobs, index projection and rebuilds. Run any number of them against the same storage. |
| `ingest <origin>… [--registry q] [--scope s] [--wait sec]` | Start a discovery run as the operator. |
| `rebuild` | Rebuild the index from the ledger, or ask a running worker to. |
| `status [--json]` | Index generation and rebuild state, workers, keys, running runs, browser. |
| `snippet` | Print the UI embed snippet. |
| `publisher create --name n [--kind individual\|organization] [--org id] [--json]` | Create a publisher identity and its key (`search.read` + `search.publish`, for that publisher only). |
| `publisher list [--json]` | Publishers and their publications. |
| `publication suspend\|unsuspend\|revoke-ownership <id> --reason r` | Operator actions on a publication, audited. |
| `publish <url> [--protocol p] [--document f] [--method http\|dns]` | As a publisher, against a running service: draft, preview, ownership challenge, verify, publish. Idempotent. See the [publishing guide](../../docs/guides/publishing.md). |
| `publish status\|update\|refresh\|retire\|reactivate\|history\|keys …` | Manage publications and the publisher's keys. |
| `publish verify <publication-id\|resource-id> [--reason r]` · `publish verification <id> [history\|changes\|availability\|relationships]` | As a publisher: request a check of your own resource (once per 10 minutes); read verification. |
| `verify <resource-id> [status\|history\|changes\|availability\|relationships\|request] [--json]` | Operator: read a resource's verification, or request a check. |

Global: `--data-dir <dir>` (or `APPPORT_SEARCH_DATA_DIR`). An uninitialized data dir exits with status 2 and prints the `init` command to run.

## API reference

Authenticate with `Authorization: Bearer <key>` or `X-API-Key: <key>`. Every REST route invokes an AppPort capability through the same authorization path as `/appport`.

| REST | Capability | Permission |
|---|---|---|
| `POST /v1/search` `{q?, types?, filters?, limit≤50, cursor?}` · `GET /v1/search?q=&type=&limit=&cursor=` | `search.query` | `search.read` |
| `POST /v1/search` `{q, sources: ["web"] \| ["index","web"], web?: {country?, language?, includeDomains?, excludeDomains?, freshness?, safeSearch?}, limit≤50, cursor?}` (the web part returns at most the provider's per-request maximum, 20 for Brave, and says so in `sources.web.note`) · `GET /v1/search?q=&source=web` | `search.query` | `search.read` + `search.web` |
| `POST /v1/retrieve` `{url}` | `search.retrieve` | `search.browse` |
| `POST /v1/discover` `{intent, types?, filters?: {requiresAuth?, effects?, accepts?, returns?, capabilityKinds?, ...}, limit?, cursor?}`: each result has a `match` explanation | `search.discover` | `search.read` |
| `GET /v1/capabilities/:id?asOf=` | `search.capability` | `search.read` |
| `GET /v1/resources/:id` | `search.get` | `search.read` |
| `GET /v1/resources/:id/related?relationship=&direction=&limit=&cursor=` | `search.related` | `search.read` |
| `POST /v1/ingest` `{seeds?: [{kind:"origin",url}], provider?: {id:"mcp-registry",query}, visibility?}` | `search.ingest` | `search.ingest` |
| `GET /v1/ingest/:runId` | `search.ingestion.status` | `search.ingest` (own runs only) |
| `POST /v1/browse` `{url, interactions?, includeHtml?, record?, visibility?}` | `search.browse` (only when the browser is enabled) | `search.browse` (+ `search.ingest` to record) |
| `GET /v1/status` | `search.status` | `search.admin` |
| `POST /v1/admin/rebuild` | `search.rebuild` | `search.admin` |
| `GET /v1/resources/:id/verification` · `…/verification/history?limit=&dimension=` · `…/verification/changes` · `…/verification/availability` · `…/relationships` | `search.verification.get` · `.history` · `.changes` · `.availability` · `.relationships` | `search.read` |
| `GET /v1/verification/ranking` | `search.verification.ranking` | `search.read` |
| `POST /v1/resources/:id/verification` `{reason?}` | `search.verification.request` | `search.publish` (own registered resources) |
| `POST /v1/admin/resources/:id/verification` `{reason?}` | `search.admin.verification.request` | `search.admin` |
| `GET /healthz`, `GET /readyz` | — | none |
| `/.well-known/appport`, `/appport/manifest`, `/appport/public`, `POST /appport` | AppPort binding | per capability |

- **Results** carry `id` (stable, minted, never derived from a URL), `type`, `title`, `description`, `url`, `status`, `protocols`, `labels`, `score`, `matchedTerms` and `evidence`.
- **Evidence** has five layers, kept apart:
  - `indexed`: the generation and when it was indexed;
  - `retrieved`: `http`, `browser` or `submitted`, and when;
  - `observed`: what Search itself saw;
  - `publisherClaimed`: a registered publisher declared it;
  - `verified`: independent verification labels. An empty list means unverified.
- `GET /v1/resources/:id` returns every claim with its source and basis.
- **Pagination** is by opaque `cursor` / `nextCursor`. A cursor from an older index generation fails with `search.CURSOR_STALE` (409) instead of returning shifted pages.
- **Errors** use `{ "error": { "code", "message", "details?", "retryable?" } }` (AppPort error codes plus `search.*` extensions):
  - 400 `INVALID_INPUT` (schema) or `INVALID_REQUEST` (body not JSON), 401 `UNAUTHORIZED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 413 `PAYLOAD_TOO_LARGE`;
  - 409 `search.CURSOR_STALE`;
  - 429 `RATE_LIMITED` / `search.BUDGET_EXHAUSTED`, with a `retry-after` header;
  - 503 `search.UNAVAILABLE`.
- **Sources.** `sources` defaults to `["index"]`, which gives the response shape above, unchanged. It defaults to `["web"]` when `types` is only `["webpage"]`.
  - Web search must be enabled by the operator ([ADR 0005](../../docs/adr/0005-web-search-provider.md)) and needs the `search.web` permission.
  - A web or combined response has `results`, `sources` (a per-source report: `ok`, `returned`, `moreAvailable`, `category` on failure, `warnings`), `ordering`, `partial`, `notice` and `nextCursor`. There is **no `total`**, because providers do not give one.
- **Web results** have these fields:
  - `source: "web"`;
  - `provider` {`id`, `name`, `rank`, `retrievedAt`};
  - `labels: ["provider-result", "unverified"]`;
  - empty `evidence.verified`;
  - `retention.storage: "transient"`.

  Fields the provider did not supply are absent. These results are leads, not verified resources: they are never stored and never indexed.
- **Combined results** are a stable merge. Index results (the `verified` tier) come first, then web results. Each result has a `ranking` record that gives its tier, its position in its own source and its query-term coverage. Provider scores are never used for ranking.
- **`search.retrieve`** fetches one page through the same SSRF, robots and size boundaries as ingestion. It returns its title, description and text with retrieval evidence (`untrusted: true`, `stored: false`). It stores nothing.
- **Capability results** add `capability` (kind, name, version, required inputs, whether schemas were stated, stated permissions and effect, media types). `match` says which of the intent's terms matched in the name, description, schema or related resources, plus the requested protocols, each requested constraint next to what the record states, and the evidence that holds now. There is no confidence score.
- **`search.capability`** returns one capability:
  - `contract`: input and output schemas exactly as published, each with its source, or `null` when none was stated;
  - `requirements`: authentication, permissions, effect and declared authorization, as stated;
  - `evidence`: checks with their expiry, what was not checked, and availability;
  - `history`, readable `asOf` a time;
  - `next`: for AppPort capabilities, the origin, application, capability, version and digest to continue with in AppPort. Other protocols get `available: false` and a reason.

  An expired check is reported as `expired`, never as verified. A capability its application stopped publishing is `retired`, with the reason in its history.
- **Verification** (Slice 8) is described in the [verification guide](../../docs/guides/verification.md). Index results carry `ranking {relevance, factor, signals}`. Capability views carry `assurance` (independently verified, independently observed, publisher-asserted or unknown, plus flags), and each provider's protocol checks. Ownership is never a ranking signal.
- **Visibility** is enforced when results are read. A key sees only its scopes (default `public`) in results, totals, pages, `get`, `related` and rebuilds.

## More

- [Deployment guide](../../docs/guides/deployment.md): configuration, storage modes, worker scaling, health, upgrade and rebuild.
- [Browser security model](../../docs/guides/browser-security.md).
- [AppPort integration guide](../../docs/guides/appport-integration.md).
- [From a search to an AppPort call](../../docs/guides/appport-adoption.md): the adoption guide.
- [Publishing](../../docs/guides/publishing.md), its [CLI and REST reference](../../docs/guides/publishing-reference.md) and the [ownership, security and trust model](../../docs/guides/publishing-trust.md). Publisher dashboard: `/ui/publisher`.
- ADRs: [providers](../../docs/adr/0001-provider-selection.md), [storage](../../docs/adr/0002-storage.md), [browser runtime](../../docs/adr/0003-browser-runtime.md), [authorization](../../docs/adr/0004-authorization.md), [web search provider](../../docs/adr/0005-web-search-provider.md), [capability discovery and AppPort adoption](../../docs/adr/0006-capability-discovery-and-appport-adoption.md), [independent verification](../../docs/adr/0007-independent-verification.md).
- [Verification guide](../../docs/guides/verification.md) and [evidence model](../../docs/EVIDENCE.md).
