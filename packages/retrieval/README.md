# @appport/search-retrieval

Isolated, bounded retrieval of explicitly supplied public URLs behind a network-adapter boundary: SSRF protection, connection-time destination pinning, redirect revalidation, size and decompression limits, conditional retrieval and content hashing. Executes nothing.

This is a building block of [AppPort Search](https://github.com/rkendel1/agent-search). Most users want
the product package, [`@appport/search`](https://www.npmjs.com/package/@appport/search), which includes
this one. Use it directly only to embed this layer in your own process.

- Node.js 24 or later. ESM only.
- Released in lockstep with the other `@appport/search*` packages: install the same version of each.
- Public API: the exports of `dist/src/index.d.ts`. Compatibility policy:
  [docs/operations/compatibility.md](https://github.com/rkendel1/agent-search/blob/HEAD/docs/operations/compatibility.md).

Apache-2.0.
