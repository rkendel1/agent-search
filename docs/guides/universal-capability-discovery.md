# Universal capability discovery

One discovery API for capabilities published through AppPort, A2A, MCP and OpenAPI.

Search discovers and explains. AppPort connects and invokes. AuthBoundry, or the
application's own authority, decides what may be done. Search normalizes **discovery**, not
protocols: every capability keeps its native contract, identity and evidence, and the common
record is a projection beside them, never a replacement.

## The boundary

| | Search | AppPort | AuthBoundry / the application |
|---|---|---|---|
| Finds capabilities and explains the match | yes | no | no |
| Keeps native contracts, provenance and history | yes | no | no |
| Connects to an application or agent | **never** | yes (`@appport/client`) | no |
| Invokes a capability, calls a tool, runs an agent | **never** | yes, explicitly from your code | no |
| Issues grants, decides authority | **never** | carries a `grantRef` | yes |

A Search API key is a credential for Search only. It is never sent to a discovered endpoint
and grants nothing there. Descriptions, Agent Cards, tool metadata and documents are recorded
as data. Search never follows instructions found in them.

## Protocol support matrix

| | AppPort | A2A | MCP | OpenAPI |
|---|---|---|---|---|
| Versions | AppPort protocol 1 (`@appport/client` 1.2.0, `@appport/protocol` 1.8.0) | Agent Card 1.0 (`supportedInterfaces`) and the 0.3 shape (`url`, `additionalInterfaces`, `protocolVersion` as stated, e.g. `0.2.9`) | `server.json` and registry pages; `tools/list` results (2025-11-25 shape, including `outputSchema`, `execution`, `icons`) | 3.0 and 3.1, JSON or YAML |
| How Search learns of it | Crawl: AppPort's own public discovery (`discoverApplication`) | Crawl of an Agent Card URL, or publisher submission | Registry crawl or `server.json` submission. A `tools/list` result **only by publisher submission** for a server Search already knows | Crawl of a document URL, or publisher submission |
| Parent → capability | application `implements` capability | agent `implements` skill | server `exposes` tool (a tool from a partial page: tool `available_through` server) | API `exposes` operation |
| Native identity (`native`) | `id` = capability name, `version`, `contractDigest`, `document` = `/.well-known/appport` | `id` = skill id, `protocolVersion`, `document` = card URL, `documentVersion` = card version | `id` = tool name, `document` = the server endpoint the list came from | `id` = operationId, or `METHOD path` when there is none; `method`, `path`, `protocolVersion` = `openapi` field, `documentVersion` = `info.version` |
| Input schema | Exact, from manifest bytes AppPort verified (`capabilityDigest`) | None exists in A2A; none is invented (listed under `unknown`) | `inputSchema` as stated | Parameters plus the JSON request body, local `$ref`s resolved (bounded, cycle-safe) |
| Output schema | Exact, verified as above | None (output modes only) | `outputSchema` when stated | First 2xx JSON response; `allOf` merged for field listing |
| Auth requirements | `authorizationContract`, permissions and effect, as the application states them | Skill `securityRequirements`, else the card's; schemes verbatim | Not stated by `tools/list` (`unknown`) | Operation `security`, else the document's; schemes verbatim. An empty alternative means anonymous is allowed |
| Connection info | Origin and application id, for `@appport/client` | The card's interfaces (binding, protocol version, URL) | The server's stated remotes and transports | Servers: operation, path item, document, or the specification's default `/` (marked `serverSource: "default"`) |
| What Search verifies | The capability reference: digest checked by AppPort's client, with an expiry | Nothing. Card signatures are recorded as present, **not verified** | Nothing | Nothing |
| Retirement | When the manifest stops publishing it (`appport:` reason) | When a complete card no longer lists it (`document:` reason) | When a complete `tools/list` no longer lists it. A page with `nextCursor` never retires anything | When the complete document no longer lists it |
| Integration path in the detail | `next.path: "appport"`, with real `@appport/client` calls | `next.path: "native"`: requirements and steps as text | Same | Same |

### Not supported, deliberately

- **Connecting to anything discovered.** No MCP session, A2A message or OpenAPI request, and no availability probe of a capability's endpoint.
- **Swagger 2.0.** Rejected with a finding.
- **Remote `$ref` resolution.** A remote reference is reported, never fetched.
- **A2A extended Agent Cards.** These need authentication, so Search records only that the card declares one.
- **A2A card signature verification.** Signatures are recorded as present.
- **MCP `tools/list` by crawling.** It needs a live MCP session, so it comes only from publisher submission.
- **Embedding, LLM or semantic ranking.** Matching is deterministic term matching over the projection.
- **Confidence scores.** None exist.
- **Publisher ownership verification beyond the existing opt-in challenge.** This is Slice 7.

## One API: `search.discover`

`POST /v1/discover`, the AppPort operation `search.discover`, or `SearchClient.discover`:

```ts
const out = await client.discover({
  intent: "current weather for a location",
  types: ["capability"],
  filters: {
    protocols: ["mcp", "openapi"],   // any of
    providers: [serverId],           // parent resource ids (application, agent, MCP server, API)
    inputFields: ["location"],       // every one must be a stated top-level input field
    outputFields: ["temperature"],   // every one must be a stated top-level output field
    requiresAuth: false,             // as the source states it
    observedSince: "2026-12-01T00:00:00Z",
    status: ["active"],              // default; ["retired"] finds retired capabilities
  },
  limit: 20,
});
```

Each result carries:

- `native`: the protocol, version, native id and source document;
- `capability`: the stated inputs and outputs, auth and effect;
- `evidence`: what was verified, what is the publisher's own claim, when it was last observed, and whether it is `stale`;
- `match`: why it matched. It lists the fields that matched (`name`, `description`, `schema`, `input`, `output`, `related`) and `relatedMatches` (a provider or capability whose text matched). It also lists the constraints applied, the protocol requested and matched, and coverage, meaning the share of intent terms matched.

Ordering is stable. A cursor is bound to the index generation and the query, so pages concatenate without gaps or repeats.

## The detail: `search.capability`

`GET /v1/capabilities/{id}[?asOf=ISO]` returns one capability.

**Identity and contract**
- `native`: where it came from and when. Older records show a `derived` value.
- `contract`:
  - `inputSchema` and `outputSchema`, each with the source that stated it;
  - `inputs` and `outputs`;
  - `conflicts`: every source's value when sources disagree, and which one is shown;
  - `selection`: the rule used to choose;
  - `history`: one entry per distinct contract. A contract that changes A → B → A has three entries, and only the latest is `current`.

**Requirements and evidence**
- `requirements`: authentication, permissions, effect and security requirements, as stated. `authority` says that Search grants nothing.
- `evidence`: checks done, with expiry; `publisherClaimed`; and `notChecked`, which always states that availability is not proof that a capability works.
- `freshness`: `lastObservedAt`, `ageDays` and `stale`. The window is `staleAfterDays`, 30 by default.
- `unknown`: what no source states, such as "no input schema".

**Lifecycle**
- `history.events`: created, retired and reactivated, each with its reason and actor.
- `asOf`: the record as it was at that time, status included.

**Next steps (`next`)**
- `next.searchConnects`: always `false`.
- For AppPort: the `@appport/client` calls to make from your own code.
- For A2A, MCP and OpenAPI: `path: "native"`, with the stated `target`, `requirements` (interfaces, remotes, servers, security) and `steps` as text.
- `available: false`, with a reason, when the capability is retired, its parent is not active, or no endpoint is stated.

## Examples

Each example below comes from the specifications' own documents. They are in
`packages/ingest/test/fixtures/spec/`; the sources and licenses are in its README.

**AppPort.** The application is [`examples/appport-adoption/invoicing-app.mjs`](../../examples/appport-adoption/invoicing-app.mjs).

```json
{
  "protocol": "appport",
  "protocolVersion": "1",
  "kind": "capability",
  "id": "invoice.create",
  "version": 1,
  "document": "https://invoicing.example/.well-known/appport",
  "contractDigest": "sha256:…"
}
```

`next.path` is `"appport"`, with `AppPort.discover` → `load` → `call(…, { invocation: { grantRef } })`. The grant comes from the application's authority.

**A2A 1.0.** The specification's sample card.

```json
{
  "protocol": "a2a",
  "protocolVersion": "1.0",
  "kind": "skill",
  "id": "route-optimizer-traffic",
  "document": "https://georoute-agent.example.com/.well-known/agent-card.json",
  "documentVersion": "1.2.0"
}
```

`requirements.authentication` is `true`, because the card's `securityRequirements` apply to every skill. `unknown` lists the input schema.

**MCP.** The specification's `tools/list` example.

```json
{ "protocol": "mcp", "kind": "tool", "id": "get_weather_data", "document": "https://weather.example/mcp", "source": "tools/list" }
```

`outputFields: ["temperature", "humidity"]` matches `get_weather_data`, not `get_weather`.

**OpenAPI 3.1.** The OAI tictactoe example declares no `servers`.

```json
{ "protocol": "openapi", "protocolVersion": "3.1.0", "kind": "operation", "id": "get-board", "method": "GET", "path": "/board" }
```

Its connection URL is the specification's default server, marked `serverSource: "default"`.

## Verified versus claimed

- **Publisher-claimed** means a publisher submitted the record. It is a declaration and never verification.
- **Retrieved** means Search fetched the document itself. The content is still the publisher's text.
- **Verified** means Search, or AppPort's client acting for Search, checked something specific: for AppPort, that the capability reference matches the manifest digest. Each check has a dimension, a method and an expiry. An expired check is shown as expired; it is not silently kept.
- A description is always marked as publisher text.
- An A2A card signature is recorded as present, never as verified.
- Endpoint availability is not proof that a capability works, and the detail says so.

## Lifecycle, history and rebuilds

- **A complete document is authoritative for its source.** A capability it no longer lists is retired with a `document:` reason, and is reactivated, with the same identity, when it is listed again.
- **A partial document never retires anything.** Examples: an MCP page with `nextCursor`, an OpenAPI document cut at the operation limit, or an Agent Card whose skills were truncated.
- **Only the same actor can undo a retirement.** A crawler never reactivates a capability an operator retired, and never retires one a publisher registered.
- **Nothing is deleted.** A past contract stays in `contract.history`, and `asOf` reads any earlier state.
- **The index is a projection of the ledger.** `POST /v1/admin/rebuild` builds a new generation from the ledger, and its results and details are the same as before. A test checks this.

## Performance

Measured with [`benchmarks/capability-discovery.mjs`](../../benchmarks/capability-discovery.mjs):
in-memory store, Node 24, about 2,000 capabilities across OpenAPI, A2A and MCP. The full
figures are in the [Slice 6 report](../architecture/0007-slice-6-universal-capability-discovery.md#7-performance).
