# AppPort Search

Universal, evidence-backed discovery of information, agents, capabilities and services, for software and agents.

**Status: 0.1.0 release candidate. Not yet published to npm, nothing deployed.** See [STATUS.md](STATUS.md), the [release notes](docs/release-notes/0.1.0.md) (what is tested, untested and experimental, and the known limitations) and the [changelog](CHANGELOG.md). `@appport/search` is a standalone, self-hosted search service. It provides:

- REST and AppPort APIs;
- API keys;
- a durable worker;
- an optional isolated browser;
- a CLI, a TypeScript client and a drop-in search UI;
- publisher onboarding: publisher identities, ownership proven by HTTPS file or DNS TXT record, publication of AppPort, A2A, MCP, OpenAPI and web resources, change detection and lifecycle;
- independent verification: scheduled, bounded checks of A2A, OpenAPI and AppPort descriptions, contract change history, availability history, evidence-backed relationships and an explained, bounded evidence factor in ranking. Ownership, publisher assertion, verification and authorization are reported as separate facts;
- federation between installations: signed records, operator-approved peer trust, key rotation and compromise handling.

It needs no FeltKit, EVE, Boundry services or model provider. It is not a live web search: it searches what it has recorded, with evidence. Nothing has been deployed or published.

Start here: [`packages/search/README.md`](packages/search/README.md). It covers the quick start, CLI, API and UI.

Architecture:

- [Slice 0 assessment](docs/architecture/0001-slice-0-assessment.md);
- [Slice 2 discovery pipeline](docs/architecture/0002-slice-2-discovery-pipeline.md);
- [Slice 3 standalone product and report](docs/architecture/0003-slice-3-standalone-product.md);
- [Slice 4 web search and report](docs/architecture/0004-slice-4-web-search.md);
- [Slice 5 capability discovery and AppPort adoption, and report](docs/architecture/0005-slice-5-capability-discovery.md);
- [Slice 5.5 AuthBoundry correction](docs/architecture/0006-slice-5-5-authboundry-correction.md);
- [Slice 6 universal capability discovery, and report](docs/architecture/0007-slice-6-universal-capability-discovery.md);
- [Slice 7 publisher onboarding, ownership and registration, and report](docs/architecture/0008-slice-7-publisher-onboarding.md);
- [Slice 8 verification and ecosystem intelligence, and report](docs/architecture/0009-slice-8-verification.md);
- [Slice 9 federation](docs/architecture/0010-slice-9-federation.md);
- [Slice 10 federation identity](docs/architecture/0011-slice-10-federation-identity.md);
- [Release hardening and the 0.1.0 report](docs/architecture/0012-release-hardening.md).

Operations: [configuration](docs/operations/configuration.md), [keys and identity](docs/operations/keys-and-identity.md), [backup and restore](docs/operations/backup-restore.md), [upgrade](docs/operations/upgrade.md), [compatibility](docs/operations/compatibility.md), [release checklist](docs/operations/release-checklist.md). Security reports: [SECURITY.md](SECURITY.md).

Guides: [deployment](docs/guides/deployment.md), [browser security](docs/guides/browser-security.md), [AppPort integration](docs/guides/appport-integration.md), [from a search to an AppPort call](docs/guides/appport-adoption.md) (runnable: `node examples/appport-adoption/walkthrough.mjs`), [universal capability discovery](docs/guides/universal-capability-discovery.md) (AppPort, A2A, MCP and OpenAPI through one API, with the protocol support matrix), [publishing](docs/guides/publishing.md) with its [CLI and REST reference](docs/guides/publishing-reference.md) and [ownership, security and trust model](docs/guides/publishing-trust.md) (runnable: `node examples/publisher/walkthrough.mjs`), [verification](docs/guides/verification.md), [federation between installations](docs/guides/federation.md) with its [protocol](docs/federation/protocol.md), [signed records](docs/federation/signed-records.md), [network identity and key lifecycle](docs/federation/identity.md), [peer trust and migration](docs/guides/federation-trust.md) and [security invariants](docs/federation/security.md), and the [evidence model](docs/EVIDENCE.md). Decision records are in [`docs/adr/`](docs/adr).

## Packages

| Package | State |
|---|---|
| [`@appport/search-core`](packages/core) | Resource ledger on FeltDB: durable identity, typed identifiers, observations with provenance, attributed statements, relationships, verification records, publisher registrations, lifecycle, visibility scopes. |
| [`@appport/search-retrieval`](packages/retrieval) | Safe HTTP(S) retrieval behind a network-adapter boundary: SSRF and DNS-rebinding protection, redirect, size, decompression and content-type limits, conditional requests, structured error categories. |
| [`@appport/search`](packages/search) | The product: service, worker, CLI, keys and grants, rate limits and usage records, MCP Registry provider, REST + AppPort API, TypeScript client, UI widget. |
| [`@appport/search-index`](packages/index) | Rebuildable search index projected from the ledger's change journal: generations, visibility partitions, deterministic query, discover, layered evidence. |
| [`@appport/search-browser`](packages/browser) | Isolated Chromium whose every request is answered by the Retriever. Read-only, bounded, robots-aware. |
| [`@appport/search-web`](packages/web) | General web search through a provider: a provider-neutral adapter contract (Brave adapter), a bounded gateway (timeouts, retries, rate limit, circuit breaker, transient cache), deterministic ranking, conservative dedup, and a benchmark harness. **Hosted resale is blocked pending provider authorization**; see [ADR 0005](docs/adr/0005-web-search-provider.md). |
| [`@appport/search-ingest`](packages/ingest) | Pure protocol adapters (A2A, MCP Registry, OpenAPI, AppPort, llms.txt, api-catalog, HTML/JSON-LD), the discovery pipeline (runs, budgets, robots.txt, idempotent jobs, dead letters) and the publishing service. |

All seven packages are versioned and released together (0.1.0, not yet published). `@appport/search` and its `/client` and `/appport` entry points are the stable surface. The six libraries are experimental while 0.x. See [compatibility](docs/operations/compatibility.md).

## Principles the code enforces

- **Resource ids are minted, never derived from URLs.** A hostname is a weak identifier and never merges resources.
- **Identifier uniqueness is enforced by the database** (guarded atomic transactions), so concurrent ingests cannot fork identity.
- **Ambiguity is never auto-resolved.** An observation matching two resources is kept as a conflict; merges are explicit.
- **Claims, observations and verification are separate records.** Nothing overwrites history; every view can be read as of a past time.
- **Visibility is part of every record and every query.** Private resources cannot attach to, or be seen from, another scope.
- **Discovery is not authorization, and authorization is not execution.** Nothing in this repository invokes a discovered capability,
  connects to a discovered MCP server, or sends credentials to a discovered endpoint.
- **A document cannot schedule work.** Adapters only propose follow-ups; approved rules and budgets decide.
- **A failure never creates a resource, a retry never duplicates one, and publishing never verifies one.**

## Develop

Requires **Node 24 or later** (`@feltdb/core` requires it; enforced by `engines`, `engine-strict`, `.nvmrc` and CI).

```bash
npm ci
```

```bash
npm test
```

The browser and UI tests need Chromium for `playwright-core`. CI runs `npx playwright-core install --with-deps chromium`.

Release gate (never publishes; nonzero on any failure or skipped gate):

```bash
AUTHBOUNDRY_CHECKOUT=/path/to/authboundry npm run release:check
```

Publishing (maintainer only, after approval; token from `NPM_TOKEN` or `.env.local`):

```bash
npm run publish:packages -- --dry-run
```

The live suite calls real public endpoints and is never part of `npm test`:

```bash
npm run test:live
```
