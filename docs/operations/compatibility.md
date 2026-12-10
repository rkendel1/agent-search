# Compatibility policy and matrix

## Versioning

- All seven packages share one version and are released together. Internal dependencies are
  pinned exactly (`@appport/search-core: 0.1.0`), so a mixed set is never installed.
- Versions follow [Semantic Versioning](https://semver.org/). While the major version is **0**:
  - a **minor** release (0.x → 0.x+1) may contain breaking changes. Each one is listed under
    "Breaking" in [CHANGELOG.md](../../CHANGELOG.md), with a migration note.
  - a **patch** release (0.x.y → 0.x.y+1) never breaks the public surface below.
- From 1.0.0, breaking changes need a major release.
- Pre-releases (`0.2.0-rc.1`) are published under the `next` dist-tag, never as `latest`.

## Public surface

The public surface is what the contract test pins: `packages/search/test/contract.test.ts`
against `packages/search/test/fixtures/contract-surface.json`. A change to any of it fails the
test until the snapshot is updated deliberately and the change is classified here and in the
changelog.

| Surface | Contract | Stability |
|---|---|---|
| REST API (`/v1/…`): routes, methods, the capability each serves, which are operator-page routes | snapshot | stable |
| AppPort capabilities: names, versions, kind, effect, authorization scopes, idempotency, digests of input and output schemas | snapshot | stable |
| CLI commands (`appport-search help`) | snapshot of the help text | stable for the commands; human-readable output text may change. Scripts should use `--json`. |
| Environment variables | snapshot of the names | stable |
| Package exports (each entry point's named exports) | snapshot of the names | `@appport/search`, `/client` and `/appport` are stable. The six library packages are **experimental**: usable, but their exports may change in a minor release while 0.x. |
| Federation wire format (protocol v2 signed records) | fixed test vectors: Ed25519 key, record, canonical bytes, digest, signature | stable within protocol version 2. A change needs a new protocol version, negotiated alongside the old one. |
| Federation protocol versions | v2 (signed) served and read; v1 (unsigned) read only by explicit per-peer policy | v1 is **deprecated** |
| Data directory format (FeltDB collections) | upgrade proof from the two previous builds | forward-migrated on start; downgrade in place unsupported |
| UI pages (`/ui`, `/ui/publisher`, `/ui/federation`) and the `appport-search.js` widget | browser tests | the widget's attributes are stable; page layout is not |

Not public: anything not exported, the shapes of log lines (JSON lines, best effort), the index
format (rebuildable), and FeltDB collection layouts (internal).

## Matrix

What was actually run. Anything not in the "tested" column has not been verified.

| Component | Tested | Declared | Not tested |
|---|---|---|---|
| Node.js | 24.x (linux x64) | `>=24` (`engines`, `engine-strict`) | Node 25+, macOS, Windows |
| OS | Linux (container, x64) | — | macOS, Windows (file permission checks assume POSIX modes) |
| `@feltdb/core` | 0.26.0, file storage (shared, multi-process, one host), memory | exact pin | **remote FeltDB server storage** |
| `@appport/core` / `server` / `protocol` / `schema` / `authorization` / `client` / `services` | 1.14.0 / 1.5.1 / 1.8.0 / 1.2.2 / 1.4.0 / 1.2.0 / 0.23.0 | exact pins | other versions |
| AuthBoundry | the local checkout's server, through the conformance tests (`AUTHBOUNDRY_CHECKOUT`) | — | a deployed AuthBoundry |
| Browser | Chromium via `playwright-core` 1.63.0 | exact pin | other engines; `APPPORT_SEARCH_CDP_URL` external engines (optional test skipped without one) |
| Web search provider | Brave adapter, against a loopback fixture | `brave` | the live Brave API in CI (the live suite is separate and opt-in) |
| Federation | two installations of this version; peers running the Slice 9 (v1) and Slice 10 builds via the upgrade proof | protocol v2 (+ v1 by policy) | federation with installations of other versions |
| TypeScript consumers | `strict`, `nodenext`, against the shipped declarations | — | `skipLibCheck: false` passes for `@appport/search*`. `@appport/services` 0.23.0 ships declarations that import `express` types without depending on `@types/express`, so consumers see 7 TS7016 errors there. This is upstream; `skipLibCheck: true` avoids it. |
