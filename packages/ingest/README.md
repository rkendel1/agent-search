# @appport/search-ingest

AppPort Search discovery and ingestion: protocol adapters (AppPort, A2A, MCP Registry, OpenAPI, llms.txt, API catalog, HTML/JSON-LD), bounded discovery rules, durable ingestion jobs on AppPort Services, and publisher registration. Discovers and describes; never invokes.

This is a building block of [AppPort Search](https://github.com/rkendel1/agent-search). Most users want
the product package, [`@appport/search`](https://www.npmjs.com/package/@appport/search), which includes
this one. Use it directly only to embed this layer in your own process.

- Node.js 24 or later. ESM only.
- Released in lockstep with the other `@appport/search*` packages: install the same version of each.
- Depends on `@appport/search-core`, `@appport/search-retrieval` at exactly the same version.
- Public API: the exports of `dist/src/index.d.ts`. Compatibility policy:
  [docs/operations/compatibility.md](https://github.com/rkendel1/agent-search/blob/HEAD/docs/operations/compatibility.md).

Apache-2.0.
