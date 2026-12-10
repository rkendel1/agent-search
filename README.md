# AppPort Search

**A self-hosted search service for agents, MCP servers, APIs, capabilities and documents, where every result shows the evidence behind it.**

You run AppPort Search yourself. You tell it what to look at: websites you ingest, the public MCP Registry, publishers who register their own services, or other AppPort Search installations you federate with. It records what it finds in a durable ledger and builds a search index from that ledger. Your applications and agents then query it through a REST API, an AppPort API, a TypeScript client or a drop-in search widget.

Each result says where it came from and how much you can trust it:

- what the publisher claims;
- what Search itself observed;
- what was independently verified;
- when each of those things happened.

These facts are kept separate and are never merged into a single opaque score.

> **Status: 0.1.0 release candidate. Not yet published to npm.** Until it is published, install from source (see below). See the [release notes](docs/release-notes/0.1.0.md) for what is tested, untested and experimental, and for the known limitations.

## What it is, and what it is not

**It is:**

- **A standalone service.** One Node.js process (or several) and a local data directory. It needs no cloud account, no model provider and no other platform services. Search is deterministic.
- **Evidence-first.** Results carry provenance, verification labels and history. You can read any resource as it stood at a past time.
- **Capability discovery.** "Find me something that can create and send an invoice" returns AppPort, A2A, MCP and OpenAPI capabilities. For each one it shows its stated inputs, permissions and effects, and explains why it matched.
- **Safe to point at the internet.** Retrieval is bounded and robots-aware, with SSRF and DNS-rebinding protection. An optional isolated Chromium can render pages that need JavaScript.

**It is not:**

- **A live web search.** It searches what this installation has recorded. Every response includes a coverage note that says so. An operator can optionally enable a general web-search provider (Brave); those results are labelled as unverified leads and are never stored.
- **An execution or authorization layer.** Search never calls a capability it discovered, never connects to a discovered MCP server, and never sends credentials to a discovered endpoint. Discovery is not authorization, and authorization is not execution.

## Requirements

- **Node.js 24 or later.**
- Linux. macOS and Windows are untested and unsupported for 0.1.0; file-permission checks assume POSIX modes.
- Optional: Chromium, for the browser renderer (`init --browser`).

## Install

### From source (today)

```bash
git clone https://github.com/rkendel1/agent-search.git
```

```bash
cd agent-search && npm ci && npm run build
```

From the repository root, `npx appport-search …` now runs the CLI.

### From npm (after the 0.1.0 release)

```bash
npm install -g @appport/search
```

The global install gives you the CLI as `appport-search`. To use it from another project instead, install `@appport/search` locally and run it with `npx appport-search`.

## Quick start

**1. Initialize a data directory.**

```bash
npx appport-search init
```

`init` creates `./.appport-search/`. It holds:

- the configuration;
- a verifier key in `secrets.json` (mode 0600);
- the database.

It also creates two API keys and prints each secret **once**:

- a **server key** with every permission, printed as a line `APPPORT_SEARCH_API_KEY=app_live_…` to put in your `.env`;
- a **browser key** with read-only access, limited to the built-in UI's origin.

Search stores only a hash of each key.

**2. Start the service.**

```bash
npx appport-search start
```

This starts the HTTP API and a background worker on `http://127.0.0.1:8787`. It stops gracefully on Ctrl-C or SIGTERM.

**3. Give it something to search.** For example, ingest a website:

```bash
npx appport-search ingest https://example.com --wait 60
```

Or ingest from the MCP Registry, through the API:

```bash
set -a; . ./.env; set +a
curl -s -X POST http://127.0.0.1:8787/v1/ingest \
  -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY" -H "content-type: application/json" \
  -d '{"provider":{"id":"mcp-registry","query":"weather"}}'
```

**4. Search.**

```bash
curl -s -X POST http://127.0.0.1:8787/v1/search \
  -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY" -H "content-type: application/json" \
  -d '{"q":"weather"}'
```

A demo search page is served at `http://127.0.0.1:8787/ui`.

## Using it

### From TypeScript

```ts
import { SearchClient } from "@appport/search/client";

const search = new SearchClient({
  baseUrl: process.env.APPPORT_SEARCH_URL!,
  apiKey: process.env.APPPORT_SEARCH_API_KEY!,
});

const { results, nextCursor } = await search.query({ q: "weather", types: ["mcp_server"] });
```

The client's methods are:

`query`, `discover`, `capability`, `get`, `related`, `ingest`, `ingestion`, `browse`, `status` and `rebuild`.

On failure they throw `SearchApiError`, with `status`, `code`, `message` and `retryAfterMs`.

### Finding capabilities by intent

```ts
const { results } = await search.discover({
  intent: "Create and send an invoice",
  types: ["capability"],
  filters: { effects: ["consequential"] },
});

results[0].match;                                    // which fields matched, and the evidence. No opaque score.
const view = await search.capability(results[0].id); // contract, stated requirements, evidence, history, next steps
```

To go on and call a capability, use the target application's own authorization. Search gives you the information to do that; it never grants the authority. The guide [From a search to an AppPort call](docs/guides/appport-adoption.md) walks the whole path. A runnable version:

```bash
node examples/appport-adoption/walkthrough.mjs
```

### A search box on your site

Create a browser key for your page's origin:

```bash
npx appport-search key create --name web --origin https://your.site
```

Then add the widget to your page:

```html
<div id="search"></div>
<script src="http://127.0.0.1:8787/ui/appport-search.js"></script>
<script>AppPortSearch.mount("#search", { baseUrl: "http://127.0.0.1:8787", apiKey: "app_live_…" });</script>
```

A browser key is visible to anyone who loads the page. That is why it is read-only and is refused from any other origin.

### Publishing your own service

If you run an API, agent or MCP server, you can register it on an installation:

1. The operator creates a publisher identity.
2. You prove that you own the domain, with an HTTPS file or a DNS TXT record.
3. You publish.

```bash
npx appport-search publisher create --name "Acme"
```

That command is run by the operator. Then, as the publisher, with the publisher key in `APPPORT_SEARCH_API_KEY`:

```bash
npx appport-search publish https://api.acme.example --protocol openapi
```

Supported protocols are AppPort, A2A, MCP, OpenAPI and plain web. Search periodically and independently re-checks what you published. It records contract changes and availability over time. Ownership is never used as a ranking signal.

See the [publishing guide](docs/guides/publishing.md). A runnable version:

```bash
node examples/publisher/walkthrough.mjs
```

### Connecting installations (federation)

Two installations can exchange discovery records. Each installation has its own network identity and Ed25519 signing key. Every record is signed. A peer is trusted only after its operator approves the peer's key fingerprint, which is exchanged out of band.

Imported records keep their provenance. They can be held for review, and they never carry authority over anything. Federation also covers key rotation, compromise and recovery.

```bash
npx appport-search federation info          # your network id, to give to the other operator
```

```bash
npx appport-search peer add --name partner --url https://search.partner.example \
  --network-id net_… --credential-env PARTNER_KEY --fingerprint sha256:…
```

See the [federation guide](docs/guides/federation.md) and [peer trust and migration](docs/guides/federation-trust.md).

### Optional: general web search

An operator can enable a web-search provider (Brave, using the operator's own subscription). A key with the `search.web` permission can then ask for `sources: ["web"]` or `sources: ["index", "web"]`.

Web results are labelled `provider-result` and `unverified`, and are never stored or indexed. In mixed results, verified index results always come before web results. See [General web search](docs/guides/deployment.md#general-web-search).

## CLI at a glance

| Command | Purpose |
|---|---|
| `init` | Create the data directory, configuration and the first keys |
| `start` / `worker` | Run the API with a worker, or extra workers only |
| `status` | Index generation, workers, keys, running jobs |
| `key create\|list\|revoke\|rotate` | Manage API keys. Permissions include `search.read`, `search.web`, `search.ingest`, `search.browse`, `search.publish`, `search.federate` and `search.admin` |
| `ingest <url>…` | Start a bounded discovery run as the operator |
| `rebuild` | Rebuild the index from the ledger |
| `publisher …`, `publish …`, `verify …` | Publisher onboarding and verification |
| `federation …`, `peer …` | Network identity, signing keys and peers |

Run `npx appport-search --help` for every command and option. It works before `init`.

## API at a glance

Authenticate with `Authorization: Bearer <key>` or `X-API-Key: <key>`.

| Route | Purpose |
|---|---|
| `POST /v1/search` | Keyword search over the index, and optionally the web |
| `POST /v1/discover` | Find capabilities by intent, with filters and match explanations |
| `GET /v1/capabilities/:id` | One capability: contract, requirements, evidence, history |
| `GET /v1/resources/:id` | One resource, with every claim and its source |
| `POST /v1/ingest` | Start a discovery run |
| `POST /v1/browse` | Render a page in the isolated browser (when enabled) |
| `GET /healthz`, `GET /readyz` | Liveness and readiness |
| `/.well-known/appport`, `POST /appport` | The same operations as AppPort capabilities |

The full API reference, with request bodies, permissions, errors and pagination, is in [`packages/search/README.md`](packages/search/README.md#api-reference).

## Running it for real

- **Configuration:** environment variables and `config.json`. Every setting is validated at startup, and invalid or unsafe combinations are refused. See [configuration](docs/operations/configuration.md).
- **Storage:** a local file database by default. Several processes on one host can share the same data directory. See [deployment](docs/guides/deployment.md).
- **Back up** the data directory and the federation key file **together**. See [backup and restore](docs/operations/backup-restore.md) and [network identity and signing keys](docs/operations/keys-and-identity.md).
- **Upgrade and roll back:** [upgrade guide](docs/operations/upgrade.md). Supported versions: [compatibility](docs/operations/compatibility.md).
- **Exposing it:** it listens on `127.0.0.1` by default. Put a TLS-terminating reverse proxy in front of it.

## Security

Report vulnerabilities privately. [SECURITY.md](SECURITY.md) explains how, and lists what is in scope. The design rules the code enforces include:

- Resource ids are minted, never derived from URLs. A hostname alone never merges two resources.
- Ambiguity is never resolved automatically. Conflicting observations are kept as conflicts.
- Claims, observations and verification are separate records, and history is never overwritten.
- Visibility scopes are enforced on every record and every query.
- A fetched document cannot schedule work. Only approved rules and budgets decide what is fetched.
- An invalid federation signature is never accepted as unsigned. A known peer key is never silently replaced.

More detail: [browser security model](docs/guides/browser-security.md), [publishing trust model](docs/guides/publishing-trust.md), [federation security invariants](docs/federation/security.md) and [evidence model](docs/EVIDENCE.md).

## Packages

`@appport/search` is the product, and the one most people need. It contains:

- the service;
- the CLI;
- the client, imported from `@appport/search/client`;
- AppPort helpers, imported from `@appport/search/appport`.

The other six packages are the libraries it is built from. They are released together with it, and they are experimental during 0.x.

| Package | Contents |
|---|---|
| [`@appport/search`](packages/search) | Service, worker, CLI, API keys, REST + AppPort API, TypeScript client, UI widget |
| [`@appport/search-core`](packages/core) | The resource ledger: identity, observations, claims, relationships, verification, history |
| [`@appport/search-index`](packages/index) | The rebuildable search index projected from the ledger |
| [`@appport/search-ingest`](packages/ingest) | Protocol adapters (A2A, MCP, OpenAPI, AppPort, llms.txt, HTML/JSON-LD), the discovery pipeline, publishing, federation |
| [`@appport/search-retrieval`](packages/retrieval) | Safe HTTP retrieval: SSRF protection, size, redirect and content-type limits |
| [`@appport/search-browser`](packages/browser) | Isolated, read-only Chromium rendering |
| [`@appport/search-web`](packages/web) | Provider-neutral web-search gateway (Brave adapter) |

## Contributing

```bash
npm ci && npm run build
```

```bash
npm test
```

The browser and UI tests need Chromium:

```bash
npx playwright-core install --with-deps chromium
```

The live suite calls real public endpoints, and is never part of `npm test`:

```bash
npm run test:live
```

`npm run release:check` runs the full release gate. It never publishes, and it exits nonzero on any failure. See the [release checklist](docs/operations/release-checklist.md).

Design history and decisions are in [`docs/architecture/`](docs/architecture) and [`docs/adr/`](docs/adr). Changes are listed in the [CHANGELOG](CHANGELOG.md).

## License

[Apache-2.0](LICENSE).
